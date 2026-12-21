// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createDeferred } from "@momo/core/testkit";
import { nextSessionEpoch } from "@momo/core/lib/sessionStamp";
import { installCoreHost, resetCoreHost } from "@momo/core/runtime/host";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { MemoryBrowserRoute } from "./MemoryBrowserRoute";
import { CH, ITEM, ME, MSG_A, OTHER_CH, WS, byTestId, click, item, mount, settings, unmount, waitUntil } from "./memoryTestKit";

const T1 = "00000000-0000-7000-8000-000000000901", T2 = "00000000-0000-7000-8000-000000000902", T3 = "00000000-0000-7000-8000-000000000903";
const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status, headers: { "content-type": "application/json" } });
const topic = (over: Record<string, unknown> = {}) => ({ id: T1, channelId: CH, depth: 0, name: "결제 재시도 정책", path: ["결제 재시도 정책"], itemCount: 300, summary: "재시도 간격을 통일해요.", latestItemAtMs: 1_800_000_000_000, evidence: [{ itemId: ITEM, messageId: MSG_A, channelId: CH, seq: 41 }], ...over });
const tick = () => act(async () => { await new Promise((r) => setTimeout(r, 20)); });
let memberId = ME;
beforeEach(() => {
  memberId = ME;
  const noop = () => {};
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session: { getAccessToken: () => "tok-a", getRefreshToken: () => null, applyLogin: noop, applyRotation: noop, markAuthExpired: noop, clearSession: noop, getPersistedSession: () => ({ refreshToken: "rt", realtimeWebSocketUrl: "wss://oort.test/rt", member: { id: memberId, workspaceId: WS, kind: "human", displayName: "한지후", handle: "jihu" } }) } });
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
});
afterEach(() => { unmount(); vi.unstubAllGlobals(); resetCoreHost(); });
async function open(topicsFn: (url: URL, call: number) => Promise<Response> | Response, o: { route?: string; mobile?: boolean; en?: boolean; items?: unknown[]; s?: Parameters<typeof settings>[0]; n?: Record<string, unknown>; ascii?: boolean; role?: "owner" | "admin" | "member" | "guest"; operator?: boolean } = {}) {
  unmount();
  let calls = 0;
  const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
    const u = new URL(typeof input === "string" ? input : input.toString());
    if (u.pathname.endsWith("/memory/topics")) return topicsFn(u, ++calls);
    if (u.pathname.endsWith("/memory/items")) return json({ items: o.items ?? [item(o.ascii ? { body: "Queue doubled" } : {})] });
    if (u.pathname.endsWith("/memory/settings")) return json(settings(o.s));
    if (u.pathname.endsWith("/memory/notice")) return json({ enabled: true, paused: false, sending: true, resetEpoch: 0, summary: { configured: true }, embeddings: { model: "local", location: "local", sentToProvider: false }, sends: [], neverSends: [], ...o.n });
    if (u.pathname.endsWith("/provider/link")) return o.operator ? json({ provider: "openai", configured: true }) : json({ error: { message: "operator required" } }, 403);
    if (u.pathname.endsWith("/channels")) return json({ channels: [{ id: CH, workspaceId: WS, kind: "public", name: o.ascii ? "billing-dev" : "결제-개발", muted: false }, { id: OTHER_CH, workspaceId: WS, kind: "private", name: o.ascii ? "private-ops" : "비공개-정산", muted: false }] });
    return json({ error: { message: "not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  const locale = await koreanLocale();
  if (o.en) await locale.setPreference("en-US");
  return { ...mount(<LocaleProvider locale={locale}><MemoryBrowserRoute /></LocaleProvider>, { route: o.route ?? "/memory", mobile: o.mobile === true, role: o.role }), fetchMock };
}

describe("기억 목록 채널별 주제와 빈 상태 (#7903)", () => {
  it("채널 진입 빈 첫 쪽 이어 읽기·하한 수·중복 차단·상세 단추 없음·끝까지 빈 목록 대조", async () => {
    const { host, fetchMock } = await open((u) => json(!u.searchParams.get("cursor") ? { topics: [], nextCursor: "c1" } : u.searchParams.get("cursor") === "c1" ? { topics: [topic()], nextCursor: "c2" } : { topics: [topic()] }), { route: `/memory?channel=${CH}` });
    await waitUntil(() => byTestId(host, "memory-topic-row") !== null, "channel topic");
    expect(fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/memory/topics")).every((u) => u.includes(`/channels/${CH}/memory/topics`))).toBe(true);
    expect(byTestId(host, "memory-topic-count")?.textContent).toContain("300개 이상");
    expect(byTestId(host, "memory-topic-row")!.querySelectorAll("button, a")).toHaveLength(0);
    click(byTestId(host, "memory-topics-more"));
    await waitUntil(() => byTestId(host, "memory-topics-more") === null, "same page deduped");
    expect(host.querySelectorAll('[data-testid="memory-topic-row"]')).toHaveLength(1);
    let emptyCalls = 0;
    const e = await open((u) => { emptyCalls += 1; return json(u.searchParams.get("cursor") ? { topics: [] } : { topics: [], nextCursor: "e1" }); }, { route: `/memory?channel=${CH}` });
    await waitUntil(() => byTestId(e.host, "memory-browser-row") !== null && emptyCalls >= 2, "all-empty");
    await tick();
    expect(e.host.querySelectorAll('[data-testid="memory-topic-row"]')).toHaveLength(0);
  });

  it("전체 진입 허용 범위·404 폴백·기억 꺼짐·요약 없음·실패 재시도 구분", async () => {
    const ws = await open(() => json({ channels: [{ channelId: CH, topics: [topic({ summary: undefined })] }] }));
    await waitUntil(() => byTestId(ws.host, "memory-topic-group") !== null, "workspace topics");
    expect(ws.host.textContent).toContain("# 결제-개발");
    expect(ws.host.textContent).not.toContain("비공개-정산");
    expect(byTestId(ws.host, "memory-topic-summary")).toBeNull();
    let off404Calls = 0;
    const off404 = await open(() => { off404Calls += 1; return json({ error: { message: "off" } }, 404); });
    await waitUntil(() => byTestId(off404.host, "memory-browser-row") !== null && off404Calls >= 1, "404");
    await tick();
    expect(byTestId(off404.host, "memory-topics-error")).toBeNull();
    expect(byTestId(off404.host, "memory-topics-denied")).toBeNull();
    const memOff = await open(() => json({ channels: [] }), { items: [], s: { workspace: { enabled: false, paused: false, resetEpoch: 0 } } });
    await waitUntil(() => byTestId(memOff.host, "memory-topics-off") !== null, "off");
    expect(byTestId(memOff.host, "memory-topics-no-summary")).toBeNull();
    const noSum = await open(() => json({ channels: [] }), { items: [], n: { summary: { configured: false } } });
    await waitUntil(() => byTestId(noSum.host, "memory-topics-no-summary") !== null, "no summary");
    expect(byTestId(noSum.host, "memory-topics-off")).toBeNull();
    const err = await open((_, c) => (c === 1 ? json({ error: { message: "err" } }, 500) : json({ channels: [{ channelId: CH, topics: [topic()] }] })));
    await waitUntil(() => byTestId(err.host, "memory-topics-error") !== null, "500");
    click(byTestId(err.host, "memory-topics-error")?.querySelector("button") ?? null);
    await waitUntil(() => byTestId(err.host, "memory-topic-row") !== null, "retry");
  });

  it("채널·계정 전환 및 권한 회수(403) 응답 역전에도 앞선 제목과 수는 0개다", async () => {
    const slowA = createDeferred<Response>(), fastB = createDeferred<Response>();
    const { host } = await open((u) => (u.pathname.includes(CH) ? slowA.promise : fastB.promise), { route: `/memory?channel=${CH}` });
    await waitUntil(() => byTestId(host, "memory-browser-filter-channel")?.textContent?.includes("결제-개발") === true, "channels");
    act(() => { byTestId(host, "memory-browser-filter-channel")!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    act(() => { [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) => el.dataset.value === OTHER_CH)!.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    fastB.resolve(json({ topics: [topic({ id: T2, channelId: OTHER_CH, name: "새 채널 주제", itemCount: 2 })] }));
    await waitUntil(() => host.textContent?.includes("새 채널 주제") === true, "ch B");
    slowA.resolve(json({ topics: [topic({ id: T1, channelId: CH, name: "앞선 비공개 제목", itemCount: 77 })] }));
    await tick();
    expect(host.textContent).not.toContain("앞선 비공개 제목");
    expect(host.textContent).not.toContain("77");
    const slow200 = createDeferred<Response>();
    const rev = await open((_, c) => (c === 1 ? slow200.promise : json({ error: { message: "revoked" } }, 403)), { route: `/memory?channel=${OTHER_CH}` });
    click(byTestId(rev.host, "memory-browser-view-timeline"));
    click(byTestId(rev.host, "memory-browser-view-list"));
    await waitUntil(() => byTestId(rev.host, "memory-topics-denied") !== null, "403");
    slow200.resolve(json({ topics: [topic({ id: T3, channelId: OTHER_CH, name: "회수된 비공개 주제", itemCount: 99 })] }));
    await tick();
    expect(rev.host.textContent).not.toContain("회수된 비공개 주제");
    expect(rev.host.textContent).not.toContain("99");
    const slowAcct = createDeferred<Response>();
    const acct = await open(() => slowAcct.promise, { route: `/memory?channel=${CH}` });
    memberId = "00000000-0000-7000-8000-000000000199";
    nextSessionEpoch();
    slowAcct.resolve(json({ topics: [topic({ name: "이전 계정 주제", itemCount: 55 })] }));
    await tick();
    expect(acct.host.textContent).not.toContain("이전 계정 주제");
    expect(acct.host.textContent).not.toContain("55");
  });

  it("좁은·넓은 폭, 키보드 Escape 초점 복귀, 영어 무-한글과 7개 언어 사전 키를 확인한다", async () => {
    const narrow = await open(() => json({ channels: [{ channelId: CH, topics: [topic({ name: "Release plan", summary: "Ship weekly." })] }] }), { mobile: true, en: true, ascii: true });
    await waitUntil(() => byTestId(narrow.host, "memory-topic-row") !== null, "en narrow");
    expect(narrow.host.innerHTML).not.toMatch(/\p{Script=Hangul}/u);
    const box = byTestId<HTMLButtonElement>(narrow.host, "memory-browser-filter-channel")!;
    act(() => { box.focus(); box.dispatchEvent(new MouseEvent("click", { bubbles: true })); });
    act(() => { document.querySelector<HTMLElement>('[role="listbox"]')?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await waitUntil(() => document.activeElement === box, "focus returned");
    for (const loc of ["ko-KR", "en-US", "ja-JP", "zh-Hans", "zh-Hant", "es-419", "fr-FR"]) {
      const m = JSON.parse(readFileSync(resolve(process.cwd(), `../../packages/momo-core/src/i18n/catalogs/${loc}/memory.json`), "utf8")) as Record<string, string>;
      for (const k of [
        "memory.topics.heading",
        "memory.topics.itemCount",
        "memory.topics.failed",
        "memory.topics.denied",
        "memory.topics.deniedAll",
        "memory.topics.offHeadline",
        "memory.topics.pausedHeadline",
        "memory.topics.channelExcludedHeadline",
        "memory.topics.channelPausedHeadline",
        "memory.topics.noSummaryHeadline",
      ]) expect(m[k]?.trim(), `${loc}:${k}`).toBeTruthy();
      expect(m["memory.topics.deniedAll"], `${loc}:deniedAll`).not.toBe(m["memory.topics.denied"]);
      expect(m["memory.topics.deniedAll"], `${loc}:noChannel`).not.toMatch(/이 채널|this channel|このチャンネル|此频道|此頻道|este canal|ce canal/i);
      expect(m["memory.topics.noSummaryHeadline"], `${loc}:noBelow`).not.toMatch(/아래에서|below|下に|下方|abajo|ci-dessous/i);
      const offHeadlines = new Set([
        m["memory.topics.offHeadline"],
        m["memory.topics.pausedHeadline"],
        m["memory.topics.channelExcludedHeadline"],
        m["memory.topics.channelPausedHeadline"],
      ]);
      expect(offHeadlines.size, `${loc}:distinctOffHeadlines`).toBe(4);
    }
  });

  it("요약 AI 없음: 문장 하나·운영자만 AI 고르기 문·기억 0건이면 기존 빈 상태 유지 (#7969)", async () => {
    const op = await open(() => json({ channels: [] }), { items: [], n: { summary: { configured: false } }, operator: true });
    await waitUntil(() => byTestId(op.host, "memory-topics-pick-ai") !== null, "operator pick ai");
    const box = byTestId(op.host, "memory-topics-no-summary")!;
    expect(box.querySelectorAll("p")).toHaveLength(1);
    expect(box.textContent).toContain("요약 AI를 정하기 전에는 주제를 만들지 않아요.");
    expect(box.textContent).not.toContain("아래에서 볼 수 있어요");
    const pick = byTestId<HTMLAnchorElement>(op.host, "memory-topics-pick-ai")!;
    expect(pick.textContent).toBe("AI 고르기");
    expect(pick.getAttribute("href")).toBe("/ai/team-keys");
    expect(byTestId(op.host, "memory-browser-empty")).not.toBeNull();

    const nonOp = await open(() => json({ channels: [] }), { items: [item()], n: { summary: { configured: false } }, operator: false });
    await waitUntil(() => byTestId(nonOp.host, "memory-topics-no-summary") !== null && byTestId(nonOp.host, "memory-browser-row") !== null, "non-operator no summary");
    await tick();
    expect(byTestId(nonOp.host, "memory-topics-pick-ai")).toBeNull();
  });

  it("꺼짐·멈춤·채널 제외·채널 멈춤 까닭 구분, 중복 세부 글 제거, 권한별 설정 단추 제어 (#7969)", async () => {
    const adminOff = await open(() => json({ channels: [] }), { items: [], role: "admin", s: { workspace: { enabled: false, paused: false, resetEpoch: 0 } } });
    await waitUntil(() => byTestId(adminOff.host, "memory-topics-off") !== null, "admin off");
    const adminOffBox = byTestId(adminOff.host, "memory-topics-off")!;
    expect(adminOffBox.dataset.offReason).toBe("workspaceOff");
    expect(adminOffBox.querySelectorAll("p")).toHaveLength(1);
    expect(adminOffBox.textContent).toContain("팀 기억이 꺼져 있어요.");
    expect(adminOffBox.textContent).not.toContain("설정 › 기억에서");
    expect(byTestId<HTMLAnchorElement>(adminOff.host, "memory-topics-off-settings")?.getAttribute("href")).toBe("/memory/settings");

    const memberOff = await open(() => json({ channels: [] }), { items: [], role: "member", s: { workspace: { enabled: false, paused: false, resetEpoch: 0 } } });
    await waitUntil(() => byTestId(memberOff.host, "memory-topics-off") !== null, "member off");
    expect(byTestId(memberOff.host, "memory-topics-off-settings")).toBeNull();

    const guestOff = await open(() => json({ channels: [] }), { items: [], role: "guest", s: { workspace: { enabled: false, paused: false, resetEpoch: 0 } } });
    await waitUntil(() => byTestId(guestOff.host, "memory-topics-off") !== null, "guest off");
    expect(byTestId(guestOff.host, "memory-topics-off-settings")).toBeNull();

    const ownerPaused = await open(() => json({ channels: [] }), { items: [], role: "owner", s: { workspace: { enabled: true, paused: true, resetEpoch: 0 } } });
    await waitUntil(() => byTestId(ownerPaused.host, "memory-topics-off") !== null, "owner paused");
    expect(byTestId(ownerPaused.host, "memory-topics-off")?.textContent).toContain("팀 기억이 잠시 멈춰 있어요.");
    expect(byTestId(ownerPaused.host, "memory-topics-off")?.dataset.offReason).toBe("workspacePaused");
    expect(byTestId(ownerPaused.host, "memory-topics-off-settings")).not.toBeNull();

    const chExcluded = await open(() => json({ topics: [] }), { route: `/memory?channel=${CH}`, items: [], role: "admin", s: { channels: [{ channelId: CH, excluded: true, paused: false }] } });
    await waitUntil(() => byTestId(chExcluded.host, "memory-topics-off") !== null, "channel excluded");
    const chExcludedBox = byTestId(chExcluded.host, "memory-topics-off")!;
    expect(chExcludedBox.dataset.offReason).toBe("channelExcluded");
    expect(chExcludedBox.querySelectorAll("p")).toHaveLength(1);
    expect(chExcludedBox.textContent).toContain("이 채널은 기억에서 빠져 있어요.");
    expect(byTestId(chExcluded.host, "memory-topics-off-settings")).toBeNull();

    const chPaused = await open(() => json({ topics: [] }), { route: `/memory?channel=${CH}`, items: [], role: "admin", s: { channels: [{ channelId: CH, excluded: false, paused: true }] } });
    await waitUntil(() => byTestId(chPaused.host, "memory-topics-off") !== null, "channel paused");
    const chPausedBox = byTestId(chPaused.host, "memory-topics-off")!;
    expect(chPausedBox.dataset.offReason).toBe("channelPaused");
    expect(chPausedBox.querySelectorAll("p")).toHaveLength(1);
    expect(chPausedBox.textContent).toContain("이 채널의 기억이 잠시 멈춰 있어요.");
    expect(byTestId(chPaused.host, "memory-topics-off-settings")).toBeNull();
  });

  it("개수 문장의 숫자에만 고정폭(font-mono · data-numeric)을 주고 문장 전체 font-mono는 없다 (#7969)", async () => {
    const ko = await open(() => json({ channels: [{ channelId: CH, topics: [topic({ itemCount: 300 })] }] }));
    await waitUntil(() => byTestId(ko.host, "memory-topic-count") !== null, "ko count");
    const koCount = byTestId(ko.host, "memory-topic-count")!;
    const koNum = byTestId(ko.host, "memory-topic-count-number")!;
    expect(koCount.textContent).toBe("확인된 기억 300개 이상");
    expect(koCount.className.split(/\s+/)).not.toContain("font-mono");
    expect(koCount.hasAttribute("data-numeric")).toBe(false);
    expect(koNum.textContent).toBe("300");
    expect(koNum.className.split(/\s+/)).toContain("font-mono");
    expect(koNum.hasAttribute("data-numeric")).toBe(true);

    const en = await open(() => json({ channels: [{ channelId: CH, topics: [topic({ name: "Billing", itemCount: 300 })] }] }), { en: true, ascii: true });
    await waitUntil(() => byTestId(en.host, "memory-topic-count") !== null, "en count");
    const enCount = byTestId(en.host, "memory-topic-count")!;
    const enNum = byTestId(en.host, "memory-topic-count-number")!;
    expect(enCount.textContent).toBe("At least 300 confirmed memories");
    expect(enCount.className.split(/\s+/)).not.toContain("font-mono");
    expect(enNum.textContent).toBe("300");
    expect(enNum.className.split(/\s+/)).toContain("font-mono");
    expect(enNum.hasAttribute("data-numeric")).toBe(true);
  });

  it("주제 0건 · 404 대기 중 별도 뼈대를 띄우지 않아 목록이 밀려 올라오지 않고, 전체 보기 403은 이 채널을 말하지 않는다 (#7969)", async () => {
    const pending404 = createDeferred<Response>();
    const v404 = await open(() => pending404.promise);
    await waitUntil(() => byTestId(v404.host, "memory-browser-row") !== null, "items ready while 404 pending");
    expect(byTestId(v404.host, "memory-topics-loading")).toBeNull();
    expect(byTestId(v404.host, "memory-browser-list")!.querySelectorAll('[data-testid="skeleton"]')).toHaveLength(0);
    pending404.resolve(json({ error: { message: "off" } }, 404));
    await tick();
    expect(byTestId(v404.host, "memory-topics-loading")).toBeNull();
    expect(byTestId(v404.host, "memory-browser-row")).not.toBeNull();

    const pendingEmpty = createDeferred<Response>();
    const vEmpty = await open(() => pendingEmpty.promise);
    await waitUntil(() => byTestId(vEmpty.host, "memory-browser-row") !== null, "items ready while empty pending");
    expect(byTestId(vEmpty.host, "memory-topics-loading")).toBeNull();
    expect(byTestId(vEmpty.host, "memory-browser-list")!.querySelectorAll('[data-testid="skeleton"]')).toHaveLength(0);
    pendingEmpty.resolve(json({ channels: [] }));
    await tick();
    expect(byTestId(vEmpty.host, "memory-topics-loading")).toBeNull();
    expect(vEmpty.host.querySelectorAll('[data-testid="memory-topic-row"]')).toHaveLength(0);

    const deniedAll = await open(() => json({ error: { message: "forbidden" } }, 403));
    await waitUntil(() => byTestId(deniedAll.host, "memory-topics-denied") !== null, "denied all");
    expect(byTestId(deniedAll.host, "memory-topics-denied")?.textContent).toBe("주제를 볼 수 없어요.");
    expect(byTestId(deniedAll.host, "memory-topics-denied")?.textContent).not.toContain("이 채널");

    const deniedCh = await open(() => json({ error: { message: "forbidden" } }, 403), { route: `/memory?channel=${CH}` });
    await waitUntil(() => byTestId(deniedCh.host, "memory-topics-denied") !== null, "denied ch");
    expect(byTestId(deniedCh.host, "memory-topics-denied")?.textContent).toBe("이 채널의 주제를 볼 수 없어요.");
  });
});
