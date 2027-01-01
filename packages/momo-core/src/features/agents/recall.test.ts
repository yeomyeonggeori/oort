import { afterEach, describe, expect, it, vi } from "vitest";
import { agentRunProgressFromWire, ApiError, type AgentRunProgress } from "../../lib/api";
import { installCoreHost, resetCoreHost, type SessionPort } from "../../runtime/host";
import { recallAgentRun, RecallRefusedError, recallRefused, recallSent, recallTarget, recallView, servesRecall } from "./recall";

// 「다시 부르기」 (#8092). 두 칸을 어떻게 읽고, 언제 단추를 세우고, 서버의 거절을 무엇으로 말하는가. 화면은 웹과 폰이 따로 시험한다.

const NOW = 1_800_000_000_000;
const SEC = 1_000;
const WS = "00000000-0000-7000-8000-000000000001";
const RUN = "0199aa11-2222-7000-8000-0000000000b1";
const OTHER = "0199aa11-2222-7000-8000-0000000000b2";
const AGENT = "00000000-0000-7000-8000-000000000301";
const read = (extra: Record<string, unknown> = {}): AgentRunProgress =>
  agentRunProgressFromWire({
    id: RUN, channelId: "00000000-0000-7000-8000-000000000201", agentMemberId: AGENT, triggerMessageId: "m", status: "queued", phase: "queued",
    leaseState: "none", stepCount: 0, createdAtMs: NOW - 200 * SEC, updatedAtMs: NOW, ...extra,
  });
const two = (extra: Record<string, unknown>) => {
  const { canRecall, recallAtMs } = read(extra);
  return { ...(canRecall === undefined ? {} : { canRecall }), ...(recallAtMs === undefined ? {} : { recallAtMs }) };
};

describe("두 칸 읽기", () => {
  it("모양이 다르면 없는 것이고, 그 줄의 다른 칸은 그대로 읽힌다", () => {
    expect(two({ canRecall: true })).toEqual({ canRecall: true });
    expect(two({ recallAtMs: NOW })).toEqual({ recallAtMs: NOW });
    for (const canRecall of [false, "true", 1, null, {}]) expect(two({ canRecall }), String(canRecall)).toEqual({});
    for (const recallAtMs of ["soon", null, -1, 1.5, Number.NaN, []]) expect(two({ recallAtMs }), String(recallAtMs)).toEqual({});
    // 함께 오면 지금 되는 쪽이다.
    expect(two({ canRecall: true, recallAtMs: NOW + SEC })).toEqual({ canRecall: true });
  });

  it("한 줄에라도 실려 오면 새 길을 아는 서버다", () => {
    expect([servesRecall([]), servesRecall([read()]), servesRecall([read(), read({ recallAtMs: NOW })])]).toEqual([false, false, true]);
  });
});

describe("지금 단추를 세울까", () => {
  const view = (extra: Record<string, unknown>, answer: Parameters<typeof recallView>[1] = null, nowMs = NOW) => recallView(read(extra), answer, nowMs);

  it("서버가 지금 된다고 하면 서고, 그때부터라고 하면 그때 한 번 다시 그린다. 둘 다 없으면 없다", () => {
    expect(view({ canRecall: true })).toEqual({ offer: true, redrawAtMs: null });
    expect(view({ recallAtMs: NOW + 5 * SEC })).toEqual({ offer: false, redrawAtMs: NOW + 5 * SEC });
    expect(view({ recallAtMs: NOW + 5 * SEC }, null, NOW + 5 * SEC)).toEqual({ offer: true, redrawAtMs: null });
    expect(view({})).toEqual({ offer: false, redrawAtMs: null });
  });

  it("가져간 뒤에는 칸이 남아 있어도 서지 않는다", () => {
    for (const phase of ["claimed", "running", "succeeded"]) expect(view({ phase, status: "running", canRecall: true }).offer, phase).toBe(false);
  });

  it("방금 보냈으면 아직 「지금 됨」이라는 앞의 답보다 그것이 먼저다. 다음 때가 되면 말이 걷히고 단추가 돌아온다", () => {
    const sent = recallSent(RUN, { waitMs: 60 * SEC }, NOW);
    expect(view({ canRecall: true }, sent)).toEqual({ offer: false, note: { key: "timeline.agentRail.sent", failed: false }, redrawAtMs: NOW + 60 * SEC });
    expect(view({ canRecall: true }, sent, NOW + 60 * SEC)).toEqual({ offer: true, redrawAtMs: null });
    // 서버가 더 뒤를 말하면 말이 먼저 걷히고, 단추는 그때 선다.
    expect(view({ recallAtMs: NOW + 90 * SEC }, sent).redrawAtMs).toBe(NOW + 60 * SEC);
    expect(view({ recallAtMs: NOW + 90 * SEC }, sent, NOW + 60 * SEC)).toEqual({ offer: false, redrawAtMs: NOW + 90 * SEC });
    // 한도는 비서마다 하나다: 같은 비서의 다른 부름에도 쉬지만, 하지 않은 말을 하지는 않는다.
    expect(recallView(read({ id: OTHER, canRecall: true }), sent, NOW)).toEqual({ offer: false, redrawAtMs: NOW + 60 * SEC });
  });

  it("거절: 이르면 그 시각까지 걷고, 그사이 가져간 것은 말이 없고, 닿을 길이 없으면 걷고 말하고, 그 밖은 다시 누를 수 있다", () => {
    const refused = (status: number, code?: string, waitMs?: number) =>
      view({ canRecall: true }, recallRefused(RUN, new RecallRefusedError(status, "x", code, waitMs), NOW));
    expect(refused(429, "recall_too_soon", 40 * SEC)).toEqual({ offer: false, note: { key: "timeline.agentRail.retry", failed: false }, redrawAtMs: NOW + 40 * SEC });
    expect(refused(409, "run_not_waiting")).toEqual({ offer: false, redrawAtMs: NOW + 30 * SEC });
    for (const [status, code] of [[409, "agent_not_reachable"], [403, "forbidden"], [404, undefined]] as const) {
      expect(refused(status, code), String(status)).toEqual({ offer: false, note: { key: "chat.dmAgents.notCallable", failed: true }, redrawAtMs: NOW + 30 * SEC });
    }
    const again = { offer: true, note: { key: "chat.dmAgents.callFailed", failed: true }, redrawAtMs: null };
    expect(refused(503)).toEqual(again);
    expect(view({ canRecall: true }, recallRefused(RUN, new Error("network"), NOW))).toEqual(again);
    // 그 부름에 대한 거절은 다른 부름의 단추를 걷지 않는다.
    const taken = recallRefused(RUN, new RecallRefusedError(409, "x", "run_not_waiting"), NOW);
    expect(recallView(read({ id: OTHER, canRecall: true }), taken, NOW).offer).toBe(true);
  });

  it("줄이 동료의 부름을 말해도 내가 다시 부를 수 있는 것은 내 부름이다", () => {
    const lead = { memberId: AGENT, runId: RUN };
    const mine = read({ id: OTHER, canRecall: true });
    expect(recallTarget([read(), mine], lead)).toBe(mine);
    expect(recallTarget([read({ recallAtMs: NOW }), mine], lead)?.id).toBe(RUN);
    expect(recallTarget([read(), { ...mine, agentMemberId: WS }], lead)?.id).toBe(RUN);
    expect(recallTarget([], lead)).toBeUndefined();
  });
});

describe("보내기", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCoreHost();
  });
  function answer(status: number, body: unknown, headers: Record<string, string> = {}) {
    const none = () => {};
    const session: SessionPort = {
      getAccessToken: () => ["a", "b"].join("-"), getRefreshToken: () => null, getPersistedSession: () => null,
      applyLogin: none, applyRotation: none, markAuthExpired: none, clearSession: none,
    };
    installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
    const send = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) =>
      new Response(body === null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } }));
    vi.stubGlobal("fetch", send);
    return send;
  }
  const refusal = () => recallAgentRun(WS, RUN).then(() => null, (error: unknown) => error as RecallRefusedError);

  it("본문 없이 한 번 보내고, 두 시각의 간격만 돌려준다", async () => {
    const send = answer(202, { requestedAtMs: 5_000, nextAllowedAtMs: 65_000 });
    await expect(recallAgentRun(WS, RUN)).resolves.toEqual({ waitMs: 60_000 });
    expect(send).toHaveBeenCalledTimes(1);
    expect([String(send.mock.calls[0]?.[0]), send.mock.calls[0]?.[1]?.method, send.mock.calls[0]?.[1]?.body])
      .toEqual([`https://oort.test/v1/workspaces/${WS}/agent-runs/${RUN}/recall`, "POST", undefined]);
  });

  it("거절의 까닭과 기다릴 시간을 가른다", async () => {
    answer(409, { error: { message: "x", code: "run_not_waiting" }, phase: "claimed" });
    expect(await refusal()).toMatchObject({ status: 409, code: "run_not_waiting", waitMs: undefined });
    answer(429, { error: { message: "x", code: "recall_too_soon" }, retryAfterSeconds: 41 });
    expect(await refusal()).toMatchObject({ status: 429, waitMs: 41_000 });
    answer(429, { error: { message: "x", code: "recall_too_soon" } }, { "Retry-After": "12" });
    expect(await refusal()).toMatchObject({ waitMs: 12_000 });
    answer(503, { error: { message: "x" } }, { "Retry-After": "1" });
    const busy = await refusal();
    expect(busy).toBeInstanceOf(ApiError);
    expect(recallRefused(RUN, busy, NOW).kind).toBe("failed");
    // 깨우는 길이 모두 꺼진 설치는 본문 없는 404다.
    answer(404, null);
    expect(recallRefused(RUN, await refusal(), NOW).kind).toBe("unreachable");
  });
});
