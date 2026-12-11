import { describe, expect, it } from "vitest";
import type { SendEntry, SendStage } from "@momo/core/features/connection/sendQueue";
import { SEND_QUIET_MS } from "@momo/core/features/connection/thresholds";
import {
  SEND_DOTS_WIDTH,
  SEND_PENDING_ROOM,
  SEND_REASON_KEYS,
  nextSendMarkAt,
  sendActionsRoom,
  sendMarkFitsBeside,
  sendMarkOf,
  sendReasonKey,
  waitingDiscardable,
} from "./sendMark";
import { SEND_SLOW_MS } from "./sendSlow";

// =============================================================================
// 글 옆 표시의 때와 들어가는 자리 (#6852). 순수 셈이라 시계 · 배치 없이 잰다. 자리 자체(px)는 `PendingRow.sendMarks.browser.test.ts`가 잰다.
// =============================================================================

const T0 = 1_800_000_000_000;

function entry(stage: SendStage, over: Partial<SendEntry> = {}): SendEntry {
  return {
    clientMsgId: "k",
    channelId: "c",
    stage,
    firstSentAt: T0,
    attempts: 1,
    serverErrors: 0,
    lastAttemptAt: null,
    lastPullAt: null,
    pulls: 0,
    nextAt: null,
    serverWait: false,
    reason: null,
    ...over,
  } as SendEntry;
}

const sending = { status: "sending" as const, createdAtMs: T0 };
const failed = { status: "failed" as const, createdAtMs: T0 };

describe("표시의 때 (W-1 ~ W-5)", () => {
  it("0 ~ 1.5초는 표시 없음, 1.5초부터 시계, 10초부터 코어가 「다시 보내는 중」이라 한 글에만 점", () => {
    const retrying = entry("waiting", { attempts: 3 });
    expect(sendMarkOf(sending, retrying, T0 + SEND_SLOW_MS - 1, true)).toBe("none");
    expect(sendMarkOf(sending, retrying, T0 + SEND_SLOW_MS, true)).toBe("clock");
    expect(sendMarkOf(sending, retrying, T0 + SEND_QUIET_MS - 1, true)).toBe("clock");
    expect(sendMarkOf(sending, retrying, T0 + SEND_QUIET_MS, true)).toBe("dots");
    // 첫 요청이 아직 답을 기다리는 글 · 앞 글 뒤에 줄 선 글은 10초가 지나도 시계만(점은 맨 앞의 다시 보내는 글에만, W-5).
    expect(sendMarkOf(sending, entry("sending", { attempts: 1 }), T0 + 60_000, true)).toBe("clock");
    expect(sendMarkOf(sending, entry("queued", { attempts: 0 }), T0 + 60_000, true)).toBe("clock");
  });

  it("기기가 오프라인이면 시계만(점 0) — 5분 시계는 줄이 센다", () => {
    expect(sendMarkOf(sending, entry("waiting", { attempts: 3 }), T0 + 60_000, false)).toBe("offline");
    expect(sendMarkOf(sending, entry("waiting", { attempts: 3 }), T0 + 1_000, false)).toBe("none");
    // 모르면(null) 오프라인이라 하지 않는다.
    expect(sendMarkOf(sending, entry("waiting", { attempts: 3 }), T0 + 60_000, null)).toBe("dots");
  });

  it("손으로 다시 보내면 줄의 새 5분(`firstSentAt`)부터 다시 센다", () => {
    const resent = entry("sending", { firstSentAt: T0 + 400_000 });
    expect(sendMarkOf(sending, resent, T0 + 400_000 + 1_000, true)).toBe("none");
    expect(nextSendMarkAt(sending, resent, T0 + 400_000 + 1_000)).toBe(T0 + 400_000 + SEND_SLOW_MS);
    expect(nextSendMarkAt(sending, resent, T0 + 400_000 + SEND_SLOW_MS)).toBe(T0 + 400_000 + SEND_QUIET_MS);
    expect(nextSendMarkAt(sending, resent, T0 + 400_000 + SEND_QUIET_MS)).toBeNull();
  });

  it("실패는 코어의 거절 판정으로만 가른다: 거절 단계는 연필, 5xx 세 번 · 5분은 다시 보내기", () => {
    expect(sendMarkOf(failed, entry("rejected", { reason: "forbidden" }), T0, true)).toBe("rejected");
    expect(sendMarkOf(failed, entry("failed", { reason: "serverError" }), T0, true)).toBe("failed");
    expect(sendMarkOf(failed, entry("failed", { reason: "server" }), T0, true)).toBe("failed");
    // 줄이 모르는 실패 행은 다시 보내기다(거절 여부를 모른다).
    expect(sendMarkOf(failed, undefined, T0, true)).toBe("failed");
    expect(nextSendMarkAt(failed, entry("failed"), T0)).toBeNull();
  });
});

describe("기다리는 글의 지우기 (메뉴)", () => {
  it("10초 뒤부터 메뉴에 서고, 요청이 날아가 있는 동안은 눌리지 않는다", () => {
    expect(waitingDiscardable(entry("waiting"), T0 + SEND_QUIET_MS - 1)).toEqual({ offered: false, enabled: false });
    expect(waitingDiscardable(entry("waiting"), T0 + SEND_QUIET_MS)).toEqual({ offered: true, enabled: true });
    expect(waitingDiscardable(entry("queued"), T0 + SEND_QUIET_MS)).toEqual({ offered: true, enabled: true });
    expect(waitingDiscardable(entry("sending"), T0 + SEND_QUIET_MS)).toEqual({ offered: true, enabled: false });
    expect(waitingDiscardable(entry("failed"), T0 + SEND_QUIET_MS)).toEqual({ offered: false, enabled: false });
    expect(waitingDiscardable(undefined, T0 + SEND_QUIET_MS)).toEqual({ offered: false, enabled: false });
  });
});

describe("글 옆에 들어가는 자리 (owner 확정 2026-12-11)", () => {
  it("시계 + 점은 49, 아이콘 둘은 넓은 창 80 · 좁은 창 90", () => {
    expect(SEND_DOTS_WIDTH).toBe(13);
    expect(SEND_PENDING_ROOM).toBe(49);
    expect(sendActionsRoom(false)).toBe(80);
    expect(sendActionsRoom(true)).toBe(90);
  });

  it("표시마다 따진다: 경계에서 옆 · 아래가 갈리고, 잴 글줄이 없으면 글 아래다", () => {
    expect(sendMarkFitsBeside(49, "clock", false)).toBe(true);
    expect(sendMarkFitsBeside(48.9, "dots", true)).toBe(false);
    expect(sendMarkFitsBeside(80, "failed", false)).toBe(true);
    expect(sendMarkFitsBeside(79.9, "rejected", false)).toBe(false);
    expect(sendMarkFitsBeside(89.9, "failed", true)).toBe(false);
    expect(sendMarkFitsBeside(90, "failed", true)).toBe(true);
    expect(sendMarkFitsBeside(null, "clock", false)).toBe(false);
  });
});

describe("이유 문장의 키", () => {
  it("줄의 이유 여덟이 먼저, 없으면 원인 한 줄 셋, 그것도 없으면 알 수 없음", () => {
    expect(new Set(Object.values(SEND_REASON_KEYS)).size).toBe(8);
    expect(sendReasonKey("forbidden", "server")).toBe("timeline.send.reasonForbidden");
    expect(sendReasonKey(null, "offline")).toBe("timeline.send.reasonOffline");
    expect(sendReasonKey(undefined, null)).toBe("timeline.send.reasonUnknown");
  });
});
