import { describe, expect, it } from "vitest";
import {
  EMPTY_SEND_QUEUE,
  discardSend,
  dueSends,
  enqueueSend,
  expireSends,
  markSending,
  pendingStatusOf,
  pullSends,
  restoreDecision,
  sendNotice,
  sendRetryDelayMs,
  settleSend,
  type SendQueue,
} from "./sendQueue";

// 보내기 줄의 순수한 모형(#6720). 숫자는 글자 그대로 단정한다.

const T0 = 1_800_000_000_000;
const one = (key: string, channelId = "c1", after?: string) => ({ clientMsgId: key, channelId, ...(after ? { after } : {}) });
const stageOf = (queue: SendQueue, key: string) => queue.entries.find((entry) => entry.clientMsgId === key)?.stage;

describe("간격의 사다리", () => {
  it("0.5 · 1 · 2 · 4 · 8 · 16 · 30 · 30초, ±20%", () => {
    expect([1, 2, 3, 4, 5, 6, 7, 8, 20].map((n) => sendRetryDelayMs(n, 0.5))).toEqual([
      500, 1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000, 30_000,
    ]);
    expect(sendRetryDelayMs(1, 0)).toBe(400);
    expect(sendRetryDelayMs(1, 0.999_999)).toBe(600);
    expect(sendRetryDelayMs(7, 0)).toBe(24_000);
    expect(sendRetryDelayMs(7, 0.999_999)).toBe(36_000);
  });
});

describe("한 대화에 한 줄", () => {
  it("앞 글이 보내는 중 · 기다리는 중이면 뒤 글은 나가지 않는다. 채널이 다르면 따로다", () => {
    let q = enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0);
    q = enqueueSend(q, one("b"), T0);
    q = enqueueSend(q, one("x", "c2"), T0);
    expect(dueSends(q, T0, true)).toEqual(["a", "x"]);
    q = markSending(q, "a", T0);
    expect(dueSends(q, T0, true)).toEqual(["x"]);
    q = settleSend(q, "a", { ok: false, verdict: { action: "retry", reason: "server" } }, T0, 0).queue;
    expect(stageOf(q, "a")).toBe("waiting");
    expect(dueSends(q, T0 + 399, true)).toEqual(["x"]);
    expect(dueSends(q, T0 + 400, true)).toEqual(["a", "x"]);
  });

  it("기기가 꺼져 있으면 아무것도 내지 않는다", () => {
    const q = enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0);
    expect(dueSends(q, T0, false)).toEqual([]);
    expect(dueSends(q, T0, null)).toEqual(["a"]);
  });

  it("거절된 앞 글은 줄에서 빠져 뒤 글이 나간다", () => {
    let q = enqueueSend(enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0), one("b"), T0);
    q = markSending(q, "a", T0);
    q = settleSend(q, "a", { ok: false, verdict: { action: "reject", reason: "forbidden" } }, T0, 0).queue;
    expect(stageOf(q, "a")).toBe("rejected");
    expect(dueSends(q, T0, true)).toEqual(["b"]);
  });
});

describe("5분 · 신호 · 지우기", () => {
  it("5분이 되면 실패로 바뀌고 같은 채널에 줄 선 뒤 글도 함께 실패한다", () => {
    let q = enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0);
    q = enqueueSend(q, one("b"), T0 + 60_000);
    q = markSending(q, "a", T0);
    q = settleSend(q, "a", { ok: false, verdict: { action: "retry", reason: "server" } }, T0, 0).queue;
    expect(expireSends(q, T0 + 299_999)).toBe(q);
    const expired = expireSends(q, T0 + 300_000);
    expect([stageOf(expired, "a"), stageOf(expired, "b")]).toEqual(["failed", "failed"]);
  });

  it("신호는 서버가 말한 기다림을 줄이지 않고, 당긴 시도 사이에 2초 틈을 둔다", () => {
    let q = enqueueSend(enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0), one("z", "c2"), T0);
    q = markSending(q, "a", T0);
    q = settleSend(q, "a", { ok: false, verdict: { action: "retryAfter", waitMs: 3_000 } }, T0, 0).queue;
    // z는 여섯 번 실패해 다음 간격이 24초다.
    for (let i = 0; i < 6; i += 1) {
      q = markSending(q, "z", T0);
      q = settleSend(q, "z", { ok: false, verdict: { action: "retry", reason: "server" } }, T0, 0).queue;
    }
    expect(q.entries[1]?.nextAt).toBe(T0 + 12_800);
    const pulled = pullSends(q, T0 + 100);
    expect(pulled.entries.map((entry) => entry.nextAt)).toEqual([T0 + 3_000, T0 + 100]);
    let again = markSending(pulled, "z", T0 + 100);
    again = settleSend(again, "z", { ok: false, verdict: { action: "retry", reason: "server" } }, T0 + 100, 0).queue;
    expect(pullSends(again, T0 + 2_099)).toBe(again);
    expect(pullSends(again, T0 + 2_100).entries[1]?.nextAt).toBe(T0 + 2_100);
  });

  it("기다리는 중 · 실패는 지우고, 보내는 중은 지우지 않는다", () => {
    let q = enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0);
    q = markSending(q, "a", T0);
    expect(discardSend(q, "a")).toMatchObject({ discarded: false, refused: "sending" });
    q = settleSend(q, "a", { ok: false, verdict: { action: "retry", reason: "server" } }, T0, 0).queue;
    expect(discardSend(q, "a")).toMatchObject({ discarded: true, queue: { entries: [] } });
    expect(discardSend(q, "nope")).toMatchObject({ discarded: false, refused: "gone" });
  });
});

describe("대기 줄 · 되살리기 · 글 한 줄", () => {
  it("대기 줄의 status는 두 값 그대로다", () => {
    expect(["queued", "sending", "waiting", "failed", "rejected"].map((s) => pendingStatusOf(s as never))).toEqual([
      "sending",
      "sending",
      "sending",
      "failed",
      "failed",
    ]);
  });

  it("5분 안이고 날아갈 글이면 이어 보내고, 아니면 실패 줄(옛 꼴 포함)", () => {
    const mark = { firstSentAt: T0, attempts: 1, serverErrors: 0, state: "active" as const, reason: null, owner: "t", aliveAt: T0 };
    expect(restoreDecision({ send: mark }, T0 + 299_999)).toBe("resume");
    expect(restoreDecision({ send: mark }, T0 + 300_000)).toBe("failed");
    expect(restoreDecision({ send: { ...mark, state: "rejected" } }, T0)).toBe("failed");
    expect(restoreDecision({}, T0)).toBe("failed");
  });

  it("10초 동안은 말이 없고, 그 뒤 사실대로 한 줄", () => {
    let q = enqueueSend(EMPTY_SEND_QUEUE, one("a"), T0);
    q = markSending(q, "a", T0);
    const entry = () => q.entries[0];
    expect(sendNotice(entry(), T0 + 9_999, true)).toBeNull();
    expect(sendNotice(entry(), T0 + 10_000, true)).toBe("sending");
    expect(sendNotice(entry(), T0 + 10_000, false)).toBe("waitingOnline");
    q = settleSend(q, "a", { ok: false, verdict: { action: "retry", reason: "server" } }, T0 + 10_000, 0).queue;
    expect(sendNotice(entry(), T0 + 10_000, true)).toBe("retrying");
  });
});
