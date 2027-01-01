import { describe, expect, it, vi } from "vitest";
import { createLocaleService, loadMessageCatalog, resolveLocaleContext } from "../../i18n";
import { ApiError, type JsonRequest, type MembershipRole } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import { WireShapeError } from "../../lib/wire";
import { startSendQueue, type SendRunnerEvent } from "../connection/sendQueueRunner";
import type { PendingMessage } from "../timeline/model";
import { consentApi, consentsFromWire, type AiConsents, type ConsentRead, type Recipient } from "./api";
import { consentActions, deviceChoice, scheduleTime } from "./actions";
import { consentModel, replyNotes } from "./model";
import { prepareConsentSend, targetsFor, type CanResume } from "./send";

const ko = createLocaleService({
  ...resolveLocaleContext("ko-KR", { languages: ["ko-KR"], timeZone: "UTC" }),
  catalog: await loadMessageCatalog("ko-KR"),
});
const token = "2026-12-31T02:00:00.000123Z";
const router: Recipient = {
  key: "company:openrouter", label: "OpenRouter", agents: [], companyUnknown: false,
  allowed: null, decidedAt: token, noticeVersion: 2,
};
const other = { ...router, key: "company:anthropic", label: "Anthropic", decidedAt: null };
const agent = { memberId: "hidden", name: "졸리" };
const external = { ...router, key: "connection:1", label: "바깥 연결", companyUnknown: true, agents: [agent] };
const local = { ...router, key: "local", label: "local", noticeVersion: null };
const removed = { ...external, key: "connection:2", allowed: true };
const initial: AiConsents = {
  mode: "asking", onAt: "2027-01-08T00:00:00Z", answeredCount: 0,
  recipients: [router, other, local, external], disconnected: [removed],
  unavailable: [0, 1, null].map(slot => ({ slot, label: "unknown" })),
};
const saved: AiConsents = { ...initial, recipients: [{ ...router, allowed: true }, other, local, external] };
const off = consentsFromWire({ ...initial, mode: "off", onAt: null });
const choice = { key: router.key, allowed: true };
const context = { server: "example.org" };
const targets = [router];
const model = (data: ConsentRead = initial, role: MembershipRole = "member") => consentModel(data, ko, { ...context, role });
const required = new ApiError(409, "", "ai_consent_required");
const stale = new ApiError(409, "", "ai_consent_stale");

function setup() {
  const ask = vi.fn<JsonRequest>().mockResolvedValue(saved);
  const api = consentApi("space", ask);
  const isCurrent = vi.fn(() => true);
  const actions = consentActions(api, ko, isCurrent);
  const items = new Map<string, string>();
  const store = { getItem: (key: string) => items.get(key), setItem: (key: string, value: string) => items.set(key, value) };
  const device = deviceChoice(store, context.server, "space", "me");
  const post = vi.fn<(rows: readonly PendingMessage[], canResume: CanResume) => Promise<void>>().mockResolvedValue(undefined);
  const ports = { ...context, device, actions, post };
  return { ask, api, actions, store, device, isCurrent, post, ports };
}

describe("self API", () => {
  it("keeps only contract fields and preserves opaque decision times even after a notice change", async () => {
    const { ask, api } = setup();
    const row = { ...router, extra: true, agents: [{ ...agent, extra: true }] };
    ask.mockResolvedValueOnce({ ...initial, recipients: [row, other], unknown: 1, disconnected: undefined, unavailable: undefined });
    const query = api.query("me");
    expect(query).toMatchObject({ queryKey: ["ai-consents", "space", "me"], freshOnly: true, retry: false });
    const data = await query.queryFn();
    expect(ask).toHaveBeenCalledWith("/v1/workspaces/space/members/me/ai-consents");
    expect(data).toEqual({ ...initial, recipients: [{ ...router, agents: [agent] }, other], disconnected: [], unavailable: [] });
    const dirty = { ...choice, memberId: "never" };
    await api.answer(data, "settings", "ko", [dirty, { key: other.key, allowed: false }]);
    expect(ask.mock.calls[1]).toEqual(["/v1/workspaces/space/members/me/ai-consents", {
      method: "PUT", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ surface: "settings", locale: "ko", choices: [
        { key: router.key, noticeVersion: 2, allowed: true, expectedAt: token },
        { key: other.key, noticeVersion: 2, allowed: false, expectedAt: null },
      ] }),
    }]);
  });
  it("rejects a missing token, conflicting keys or unknown mode instead of assuming off", () => {
    for (const data of [{ ...initial, mode: "later" }, { ...initial, recipients: [router, router] },
      { ...initial, recipients: [{ ...router, decidedAt: undefined }] }]) {
      expect(() => consentsFromWire(data)).toThrow(WireShapeError);
    }
  });
  it("only the self GET 404 selects the old server", async () => {
    const { ask, api } = setup();
    const error = new ApiError(404, "");
    ask.mockRejectedValue(error);
    expect(await api.read()).toEqual({ mode: "missing" });
    await expect(api.answer(initial, "settings", "ko", [choice])).rejects.toBe(error);
    await expect(api.schedule(initial.onAt!)).rejects.toBe(error);
  });
  it.each([401, 403, 429, 500, 503, 0])("propagates read failure %i", async status => {
    const { ask, api } = setup();
    const error = status ? new ApiError(status, "") : new NetworkError("unreachable", 1);
    ask.mockRejectedValue(error);
    await expect(api.read()).rejects.toBe(error);
  });
  it("does not send local, absent, duplicate, empty, off or disconnected grants", async () => {
    const { ask, api } = setup();
    for (const edits of [[], [choice, choice], ...[local.key, removed.key, "none"].map(key => [{ key, allowed: true }])]) {
      await expect(api.answer(initial, "settings", "ko", edits)).rejects.toThrow();
    }
    await expect(api.answer(off, "settings", "ko", [choice])).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    await api.answer(initial, "settings", "ko", [{ key: removed.key, allowed: false }]);
    expect(ask).toHaveBeenCalledOnce();
  });
});

describe("one model for all placements", () => {
  it("asks only for explicitly targeted destinations and never grants on Enter", () => {
    const view = model();
    expect(view.composer({ targets: [] })).toBeNull();
    expect(view.composer({ targets: [local] })).toBeNull();
    expect(view.composer({ targets: [removed] })).toMatchObject({ kind: "refresh" });
    expect(view.composer({ targets })).toMatchObject({
      place: "aboveComposer", enterAllows: false, line: "OpenRouter로 보내요.", team: "팀의 답에도 내 글을 써요.",
      router: "OpenRouter가 다른 AI 회사로 넘겨요.", choices: [choice], effective: view.effective,
    });
    expect(view.composer({ targets: [external] })?.line).toBe("졸리에게 보내요. 받는 회사는 확인하지 못했어요.");
    expect(view.composer({ targets: [other], agent: "코메토", changed: true })?.line)
      .toBe("코메토에게 쓴 글은 이제 Anthropic으로 보내요.");
    expect(view.composer({ targets, via: "영" })?.line).toBe("영 님 컴퓨터를 거쳐 OpenRouter로 보내요.");
    expect(view.composer({ targets, agent: "코메토" })?.line).toBe("코메토에게 쓴 글은 OpenRouter로 보내요.");
  });
  it("lists all called recipients once, asks again on explicit request after a refusal", () => {
    const view = model({ ...saved, recipients: [...saved.recipients.slice(0, 1), { ...other, allowed: false }] });
    expect(view.inbox).toBeNull();
    expect(view.join).toBeNull();
    expect(view.composer({ targets })).toBeNull();
    expect(view.composer({ targets: [router, router, other], channel: true })).toMatchObject({
      line: "부탁한 글과 답에 필요한 대화를 OpenRouter, Anthropic으로 보내요.",
      choices: [{ key: other.key, allowed: true }], multiple: expect.any(String),
    });
  });
  it("shows only unanswered places once, including after enforcement", () => {
    const view = model({ ...saved, mode: "on" });
    expect(view.effective).toBeNull();
    expect(view.inbox).toMatchObject({ place: "firstTask", dismissible: false });
    expect(view.join).toMatchObject({ place: "aboveJoin", checked: false, recipients: [
      { key: other.key, noticeVersion: 2 }, { key: external.key, noticeVersion: 2 },
    ] });
    expect(view.inbox?.line).toEqual(view.join?.line);
  });
  it("distinguishes local, disconnected and unreadable slots, with no disclosure of votes", () => {
    const settings = model().settings;
    expect(settings.title).toBe("AI와 내 글");
    expect(settings.rows[0].toggle?.checked).toBe(false);
    expect(settings.rows[2]).toMatchObject({ label: "우리 서버", toggle: null });
    expect(settings.rows[4]).toMatchObject({ agents: ["졸리"], toggle: { checked: true, disableOnly: true } });
    expect(settings.unavailable.every(item => item.hint === null && !("toggle" in item))).toBe(true);
    expect(settings.schedule).toBeNull();
    expect(settings.withdraw).toBe("이미 만들던 답은 끝까지 갈 수 있고 이미 보낸 글과 답은 그대로 남아요");
    const admin = model(initial, "admin");
    expect(admin.effective).toContain("2027");
    expect(admin.settings.unavailable.map(item => item.hint)).toEqual(["기본 키", "예비 키 1번", null]);
    expect(admin.settings.schedule).toEqual({ label: "적용일 앞당기기", answered: "답한 사람 0명", onAt: initial.onAt });
    expect(model(off, "owner").settings.schedule?.label).toBe("적용일 정하기");
    expect(model({ ...initial, mode: "on" }, "owner").settings.schedule).toBeNull();
  });
  it("places only positive integral counts under replies", () => {
    for (const n of [undefined, null, 0, -1, 1.5, NaN]) expect(replyNotes(ko, n)).toBeNull();
    expect(replyNotes(ko, 1)).toEqual({ place: "belowReply", lines: ["글 1개는 빼고 봤어요"] });
    expect(replyNotes(ko, null, true)?.lines).toEqual(["우리 서버에서 답해요"]);
  });
});

describe("changing an answer", () => {
  it("shows the optimistic switch synchronously then restores the old value on failure", async () => {
    const { ask, actions } = setup();
    ask.mockRejectedValue(new ApiError(500, ""));
    const states: boolean[] = [];
    const result = actions.toggle(initial, choice, pending => {
      states.push(consentModel(initial, ko, { ...context, pending }).settings.rows[0].toggle!.checked);
    });
    expect(states).toEqual([true]);
    expect(await result).toMatchObject({ kind: "failed", message: "못 바꿨어요. 다시 눌러 주세요" });
    expect(states).toEqual([true, false]);
  });
  it("stale reads again without a second PUT", async () => {
    const { ask, actions } = setup();
    ask.mockRejectedValueOnce(stale);
    const result = await actions.toggle(initial, choice, vi.fn());
    expect(result).toMatchObject({ kind: "review", data: saved });
    expect(ask.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["PUT", "GET"]);
  });
  it("does not keep denied data after a stale refresh", async () => {
    const { ask, actions } = setup();
    ask.mockRejectedValueOnce(stale).mockRejectedValueOnce(new ApiError(403, ""));
    expect(await actions.toggle(initial, choice, vi.fn())).toMatchObject({ kind: "denied", status: 403 });
  });
  it("reads the phase again when not started and never migrates a device choice", async () => {
    const { ask, actions } = setup();
    ask.mockRejectedValueOnce(new ApiError(409, "", "ai_consent_not_started")).mockResolvedValueOnce(off);
    expect(await actions.toggle(initial, choice, vi.fn())).toMatchObject({ kind: "device", data: off });
    expect(ask).toHaveBeenCalledTimes(2);
  });
  it("records only unanswered recipients in one inbox decision", async () => {
    const { ask, actions } = setup();
    await actions.inbox(saved, false);
    expect(JSON.parse(String(ask.mock.calls[0][1]?.body))).toMatchObject({
      surface: "inbox", choices: [{ key: other.key, allowed: false }, { key: external.key, allowed: false }],
    });
  });
  it("uses UTC day boundaries and allows only earlier dates or retries", async () => {
    const { ask, actions } = setup();
    const now = Date.parse("2026-12-31T23:59:59Z");
    const tomorrow = now + 1000;
    expect(scheduleTime(off, tomorrow - 1, now)).toBeNull();
    expect(scheduleTime(off, now + 90 * 86400000, now)).not.toBeNull();
    expect(scheduleTime(off, now + 90 * 86400000 + 1, now)).toBeNull();
    expect(scheduleTime(initial, Date.parse(initial.onAt!) + 1, now)).toBeNull();
    expect(scheduleTime(initial, Date.parse(initial.onAt!), now)).not.toBeNull();
    expect(scheduleTime({ ...saved, mode: "on" }, tomorrow, now)).toBeNull();
    expect(await actions.schedule(initial, tomorrow, now)).toMatchObject({ kind: "saved", data: saved });
    expect(ask).toHaveBeenCalledWith("/v1/workspaces/space/ai-consents/schedule", {
      method: "PUT", headers: { "Content-Type": "application/json" }, body: '{"onAt":"2027-01-01T00:00:00.000Z"}',
    });
    ask.mockRejectedValueOnce(stale);
    expect(await actions.schedule(off, tomorrow, now)).toMatchObject({ kind: "review" });
  });
});

const row: PendingMessage = {
  clientMsgId: "same", channelId: "room", authorMemberId: "me", body: "  first\n", createdAtMs: 1,
  sinceSeq: null, status: "sending", replyToId: "quote", rootId: "thread", suppressUnfurl: true,
  attachments: [{ id: "photo", name: "one.jpg", mime: "image/jpeg", sizeBytes: 45 }],
};
const tail = { ...row, clientMsgId: "second", body: "next", after: row.clientMsgId };
const submission = {
  draft: { text: "  first\nnext", attachments: row.attachments, quote: { id: "quote", snippet: "original" }, rootId: "thread" },
  rows: [row, tail],
};

function prepare(ports: ReturnType<typeof setup>["ports"], data: ConsentRead = initial) {
  return prepareConsentSend(submission, data, { targets }, ko, ports);
}

function prompt(ports: ReturnType<typeof setup>["ports"]) {
  const plan = prepare(ports);
  if (plan.kind !== "ask") throw new Error("Expected a consent card");
  return plan;
}

describe("one consent before a whole submission", () => {
  it("does nothing on cancel, even for a late button press", async () => {
    const { ports, post, ask } = setup();
    const plan = prompt(ports);
    expect(plan.cancel().submission).toBe(submission);
    expect((await plan.allowAndSend()).kind).toBe("cancelled");
    expect(ask).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
  });
  it("PUT failure never posts and keeps the entire draft", async () => {
    const { ports, ask, post } = setup();
    ask.mockRejectedValueOnce(new ApiError(429, ""));
    const result = await prompt(ports).allowAndSend();
    expect(post).not.toHaveBeenCalled();
    expect(result).toMatchObject({ kind: "paused", change: { kind: "failed" }, submission });
  });
  it("waits for one PUT, then passes the unchanged keyed batch only once", async () => {
    const { ports, post, ask } = setup();
    const plan = prompt(ports);
    const result = plan.allowAndSend();
    expect(plan.allowAndSend()).toBe(result);
    expect(post).not.toHaveBeenCalled();
    expect(await result).toMatchObject({ kind: "sent", data: saved, receipt: "OpenRouter로 보냈어요" });
    expect(ask).toHaveBeenCalledOnce();
    expect(ask.mock.calls[0][1]?.body).toContain('"surface":"composer"');
    expect(post).toHaveBeenCalledOnce();
    expect(post.mock.calls[0][0]).toBe(submission.rows);
  });
  it("rechecks the session, exact recipients and answers on reconnect", async () => {
    const { ports, post, isCurrent } = setup();
    await prompt(ports).allowAndSend();
    const resume = post.mock.calls[0][1];
    expect(resume(saved, { targets })).toBe(true);
    expect(resume(saved, { targets: [other] })).toBe(false);
    expect(resume(initial, { targets })).toBe(false);
    expect(resume({ ...saved, recipients: [{ ...router, allowed: true, decidedAt: "new" }] }, { targets })).toBe(false);
    isCurrent.mockReturnValue(false);
    expect(resume(saved, { targets })).toBe(false);
  });
  it("holds every part if another target changed while approving", async () => {
    const { ports, ask, post } = setup();
    ask.mockResolvedValueOnce({ ...saved, recipients: [{ ...other, allowed: true }] });
    const plan = prepareConsentSend(submission, saved, { targets: [router, other] }, ko, ports);
    if (plan.kind !== "ask") throw new Error("Expected consent");
    expect(await plan.allowAndSend()).toMatchObject({ kind: "refresh", submission });
    expect(post).not.toHaveBeenCalled();
  });
  it("keeps the grant after a send failure and retries the very same rows", async () => {
    const { ports, post, ask } = setup();
    post.mockRejectedValueOnce(new NetworkError("unreachable", 1));
    const result = await prompt(ports).allowAndSend();
    if (result.kind !== "sendFailed") throw new Error("Expected a send failure");
    expect(result.submission.draft).toBe(submission.draft);
    expect(result.data).toEqual(saved);
    const retry = prepareConsentSend(result.submission, result.data, { targets }, ko, ports);
    if (retry.kind !== "ready") throw new Error("Unexpected second prompt");
    expect(await retry.send()).toMatchObject({ kind: "sent", receipt: null });
    expect(ask).toHaveBeenCalledOnce();
    expect(post.mock.calls[1][0]).toBe(post.mock.calls[0][0]);
  });
  it("409 restores the complete editor without a failure mark and reopens the card", async () => {
    const { ports, post } = setup();
    post.mockRejectedValueOnce(required);
    const plan = prepare(ports, saved);
    if (plan.kind !== "ready") throw new Error("Expected a previously allowed target");
    const result = await plan.send();
    expect(result).toMatchObject({ kind: "required", showFailure: false, openCard: true, submission });
    if (result.kind === "required") {
      expect(result.submission.draft).toBe(submission.draft);
      expect(result.submission.rows[0].clientMsgId).toBe("same");
      await prepareRetry(result.submission);
    }
    async function prepareRetry(restored: { draft: typeof submission.draft; rows: readonly PendingMessage[] }) {
      const retry = prepareConsentSend(restored, initial, { targets }, ko, ports);
      if (retry.kind !== "ask") throw new Error("Expected a reopened card");
      await retry.allowAndSend();
      expect(post.mock.calls[1][0]).toBe(submission.rows);
    }
  });
  it.each([new ApiError(409, "", "different"), new ApiError(500, "", "ai_consent_required")])(
    "does not hide unrelated failures", async error => {
      const { ports, post } = setup();
      post.mockRejectedValueOnce(error);
      expect(await prompt(ports).allowAndSend()).toMatchObject({ kind: "sendFailed", showFailure: true });
    });
  it("never posts automatically after stale or an account switch", async () => {
    const { ports, post, ask, isCurrent } = setup();
    ask.mockRejectedValueOnce(stale);
    expect(await prompt(ports).allowAndSend()).toMatchObject({ kind: "paused", change: { kind: "review" } });
    const send = prompt(ports).allowAndSend();
    isCurrent.mockReturnValue(false);
    expect(await send).toMatchObject({ kind: "paused", change: { kind: "expired" } });
    expect(post).not.toHaveBeenCalled();
  });
  it("isolates local answers by origin, workspace and person without migrating on activation", async () => {
    const { ports, ask, device, store } = setup();
    expect(device.read()).toBe(false);
    device.write(true);
    expect(device.read()).toBe(true);
    for (const [server, space, me] of [["other", "space", "me"], [context.server, "new", "me"], [context.server, "space", "you"]]) {
      expect(deviceChoice(store, server, space, me).read()).toBe(false);
    }
    device.write(false);
    expect(model(off).inbox).toBeNull();
    expect(model(off).settings.device?.checked).toBe(false);
    const plan = prepare(ports, off);
    if (plan.kind !== "ready") throw new Error("Unexpected off prompt");
    await plan.send();
    const legacy = prepare(ports, { mode: "missing" });
    if (legacy.kind !== "ask") throw new Error("Missing device notice");
    expect(legacy.card.line).toContain(context.server);
    await legacy.allowAndSend();
    expect(device.read()).toBe(true);
    expect(prepare(ports, { mode: "missing" }).kind).toBe("ready");
    expect(prepare(ports).kind).toBe("ask");
    expect(ask).not.toHaveBeenCalled();
  });
  it("holds the whole chain at the queue boundary, with no failed event or orphan follower", async () => {
    const events: SendRunnerEvent[] = [];
    const onConsentRequired = vi.fn();
    const post = vi.fn().mockRejectedValueOnce(required).mockResolvedValue(undefined);
    const runner = startSendQueue({
      ownerId: "one", now: () => 1, random: () => 0, deviceOnline: () => true, post,
      setTimer: () => null, clearTimer: () => {}, subscribeRestOutcome: () => () => {},
      onEvent: event => events.push(event), onConsentRequired,
    });
    runner.send(row);
    runner.send(tail);
    runner.send({ ...row, clientMsgId: "another" });
    await Promise.resolve();
    await Promise.resolve();
    expect(post.mock.calls.map(([pending]) => pending.clientMsgId)).toEqual(["same", "another"]);
    expect(onConsentRequired).toHaveBeenCalledWith([row, tail], required);
    expect(events.filter(event => event.type === "failed")).toEqual([]);
    expect(events.filter(event => event.type === "dropped")).toHaveLength(2);
    expect(runner.queue().entries).toEqual([]);
    runner.stop();
  });
});

it("에이전트가 없는 바깥 연결은 인박스에 보이지 않고 답에도 들어가지 않아요", async () => {
  const alone = { ...external, agents: [] };
  const data = { ...initial, recipients: [alone, router] };
  expect(model({ ...data, recipients: [alone] }).inbox).toBeNull();
  expect(model(data).inbox?.recipients).toEqual([{ key: router.key, noticeVersion: 2 }]);
  expect(model(data).settings.rows.map(row => row.key)).toContain(alone.key);
  const { actions, ask } = setup();
  await actions.inbox(data, true);
  expect(JSON.parse(String(ask.mock.calls[0][1]?.body)).choices).toEqual([
    { key: router.key, noticeVersion: 2, allowed: true, expectedAt: token },
  ]);
});

it("빈 명부는 건너뛰고 칸이 없는 명부만 다시 확인해요", () => {
  const member = { id: "bot", displayName: "코메토" };
  const empty = { ...member, aiConsentTargets: [] };
  expect(targetsFor([empty], false)).toEqual([]);
  expect(targetsFor([empty], true)).toEqual([]);
  expect(targetsFor([empty, member], false)).toBeUndefined();
  expect(targetsFor([member], true)).toEqual([{ key: member.id }]);
  expect(targetsFor([empty, { ...member, aiConsentTargets: [{ key: router.key }] }], false))
    .toEqual([{ key: router.key, name: member.displayName }]);
});
