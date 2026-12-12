import { sendNotice, type SendEntry } from "@momo/core/features/connection/sendQueue";
import type { SendFailReason } from "@momo/core/features/connection/sendVerdict";
import type { SendFailureKind } from "@momo/core/features/connection/sendFailure";
import { SEND_QUIET_MS } from "@momo/core/features/connection/thresholds";
import type { PlainMessageKey } from "@momo/core/i18n/keys";
import type { PendingMessage } from "@momo/core/features/timeline/model";
import { SEND_MARK_PLACE } from "@momo/core/features/timeline/sendMarkPlace";
import { SEND_SLOW_MS } from "./sendSlow";

// =============================================================================
// 글 오른쪽의 보내기 표시 — 시계 · 차오르는 점 · 실패 아이콘 둘의 때와 자리 (#6852, 보내기 시안 12-10 3판 W-1 ~ W-12).
//
// 글 하나가 5분 동안 겪는 일에서 글 옆의 표시는 세 번만 바뀐다(1.5초 · 10초 · 실패). 언제 · 몇 번 다시 보내는지는 코어 줄
// (`sendQueue.ts`)이 정하고, 이 파일은 그 기록(`SendEntry`)을 표시 하나로 접고 표시가 글 옆에 들어가는지를 셈한다. 순수하다:
// 시계 · 배치 · 타이머가 없다(재는 일은 `useSendMarkPlacement.ts`).
//
// 자리(단위 px, owner 확정 2026-12-11):
//   - 시계 · 점 · 실패 아이콘은 모두 **글의 오른쪽**. 글 끝 ↔ 첫 아이콘 16, 아이콘 사이 28(가운데끼리 44). 다시 보내기(거절된 글은 연필)가
//     글 쪽, 지우기가 바깥쪽. 세로는 마지막 글줄의 가운데.
//   - 누르는 면: 넓은 창 24 × 24(글 끝 ↔ 면 12 · 면 사이 20), 600 미만 44 × 44(글 끝 ↔ 면 2 · 맞닿음). 아이콘은 면의 한가운데.
//   - 시계 16은 다시 보내기 아이콘이 설 바로 그 자리(가운데가 같다). 점은 시계 오른쪽으로 4, 점 3 · 점 사이 2(셋의 폭 13).
//   - 글의 마지막 줄 끝에서 줄 안쪽 끝까지(줄의 오른쪽 여백 16 포함) 남은 자리가 시계 + 점은 49, 아이콘 둘은 넓은 창 80 · 좁은 창 90 이상이면
//     글 옆에 선다. 모자라면 그 표시는 **글의 마지막 줄 아래, 오른쪽 끝**에 선다. 왼쪽 칸 · 시각 옆에 서는 갈래는 없다.
// =============================================================================

/**
 * 표시의 치수(px). 값은 시안 3판의 간격 표이고, 아이콘 · 글 끝과의 틈 · 누르는 면은 코어 `SEND_MARK_PLACE`(폰과 한 값, #7051)다. CSS(`tokens.css`의
 * `[data-send-layer]` · 말풍선 꼴의 `.bubble-send-slot`)가 같은 값을 쓴다.
 */
export const SEND_MARK = {
  /** 실패 아이콘 · 시계. */
  icon: SEND_MARK_PLACE.icon,
  /** 글 끝(말풍선 꼴은 말풍선) ↔ 첫 아이콘(시계). */
  fromText: SEND_MARK_PLACE.fromBubble,
  /** 아이콘 사이의 보이는 틈. */
  iconGap: SEND_MARK_PLACE.iconGap,
  /** 누르는 면: 넓은 창. */
  hitWide: SEND_MARK_PLACE.hitWide,
  /** 누르는 면: 600 미만(`--tap-target`). */
  hitNarrow: SEND_MARK_PLACE.hit,
  /** 시계 ↔ 점. */
  dotsGap: 4,
  /** 점 한 개의 지름. */
  dot: 3,
  /** 점 사이. */
  dotGap: 2,
} as const;

/** 점 셋의 폭(13). */
export const SEND_DOTS_WIDTH = 3 * SEND_MARK.dot + 2 * SEND_MARK.dotGap;
/** 시계 + 점이 글 옆에 서는 데 드는 자리(49 = 16 + 16 + 4 + 13). */
export const SEND_PENDING_ROOM = SEND_MARK.fromText + SEND_MARK.icon + SEND_MARK.dotsGap + SEND_DOTS_WIDTH;

/**
 * 아이콘 둘이 글 옆에 서는 데 드는 자리. 넓은 창 80(아이콘 끝까지 76 + 면이 아이콘 밖으로 나온 4), 좁은 창 90(면 2 + 44 + 44).
 */
export function sendActionsRoom(narrow: boolean): number {
  const hit = narrow ? SEND_MARK.hitNarrow : SEND_MARK.hitWide;
  const lead = SEND_MARK.fromText - (hit - SEND_MARK.icon) / 2;
  return lead + 2 * hit + (SEND_MARK.iconGap + SEND_MARK.icon - hit);
}

/** 기다리는 글 · 실패한 글 옆의 표시. */
export type SendMarkState =
  /** 0 ~ 1.5초: 확정된 글과 같은 모양. */
  | "none"
  /** 1.5초부터: 시계 하나. 10초를 넘어도 첫 요청이 아직 답을 기다리거나 앞 글 뒤에 줄 서 있으면 시계만. */
  | "clock"
  /** 10초부터, 코어가 「다시 보내는 중」이라고 한 글: 시계 + 차오르는 점. */
  | "dots"
  /** 기기가 꺼져 있다: 시계만(점 0). 풍선 · 낭독은 「연결되면 보낼게요」. */
  | "offline"
  /** 실패, 다시 보낼 수 있다: 다시 보내기 + 지우기. */
  | "failed"
  /** 실패, 거절(다시 보내도 같은 답): 연필(입력창으로) + 지우기. */
  | "rejected";

/** 표시가 실패 아이콘 둘인가. */
export function isFailMark(state: SendMarkState): boolean {
  return state === "failed" || state === "rejected";
}

/** 표시가 시계(점이 있든 없든)인가. */
export function isClockMark(state: SendMarkState): boolean {
  return state === "clock" || state === "dots" || state === "offline";
}

/**
 * 표시 하나로 접는다. 시작은 줄의 이번 5분이 시작된 때(`firstSentAt` — 손으로 다시 보냈으면 그때)이고, 줄이 모르는 행이면 보낸 때다.
 * 거절은 상태 낱말(이유 문구의 갈래)이 아니라 코어 줄의 단계(`rejected`)로만 가른다: 5xx 세 번으로 실패한 글은 서버에 들어갔을 수 있어
 * 같은 열쇠로 다시 보내는 글이다.
 */
export function sendMarkOf(
  row: Pick<PendingMessage, "status" | "createdAtMs">,
  entry: SendEntry | undefined,
  now: number,
  deviceOnline: boolean | null
): SendMarkState {
  if (row.status === "failed") return entry?.stage === "rejected" ? "rejected" : "failed";
  const start = entry?.firstSentAt ?? row.createdAtMs;
  if (!(now - start >= SEND_SLOW_MS)) return "none";
  if (deviceOnline === false) return "offline";
  if (entry === undefined) return "clock";
  return sendNotice(entry, now, deviceOnline) === "retrying" ? "dots" : "clock";
}

/** 다음에 표시가 바뀔 수 있는 때(1.5초 · 10초). 그 뒤의 바뀜은 줄의 사건이 알린다. 더 없으면 `null`. */
export function nextSendMarkAt(
  row: Pick<PendingMessage, "status" | "createdAtMs">,
  entry: SendEntry | undefined,
  now: number
): number | null {
  if (row.status === "failed") return null;
  const start = entry?.firstSentAt ?? row.createdAtMs;
  if (!Number.isFinite(start)) return null;
  for (const at of [start + SEND_SLOW_MS, start + SEND_QUIET_MS]) if (at > now) return at;
  return null;
}

/**
 * 다른 창의 요청이 나가 있는 글인가(#6920). 코어 줄 기록의 값(`inFlightElsewhere`) 그대로다 — 화면이 표지의 수명을 셈하지 않는다. 이 글의
 * 지우기는 꺼진 모양이다(코어가 지우기를 거절한다). 요청이 끝나면 값이 꺼지고 다시 켜진다.
 */
export function discardBlockedElsewhere(entry: SendEntry | undefined): boolean {
  return entry?.inFlightElsewhere === true;
}

/**
 * 기다리는 글을 줄의 메뉴에서 지울 수 있나: 10초가 지난 뒤 메뉴에 서고(`offered`), 요청이 날아가 있는 동안에는(이 창이든 다른 창이든,
 * #6920) 눌리지 않는다(`enabled`).
 */
export function waitingDiscardable(entry: SendEntry | undefined, now: number): { offered: boolean; enabled: boolean } {
  if (entry === undefined) return { offered: false, enabled: false };
  const active = entry.stage === "queued" || entry.stage === "sending" || entry.stage === "waiting";
  if (!active || now - entry.firstSentAt < SEND_QUIET_MS) return { offered: false, enabled: false };
  return { offered: true, enabled: entry.stage !== "sending" && !discardBlockedElsewhere(entry) };
}

/** 좁은 창의 잇단 실패 줄 판정에 드는 한 항목. 대기 줄이 아닌 항목(확정된 글 · 날짜 · 안 읽음 줄)은 `id: null`이다. */
export interface SendStackItem {
  readonly id: string | null;
  /** 실패한 대기 줄인가(`isFailedRow`). */
  readonly failed: boolean;
  /** 이름 줄(묶음의 머리)인가. */
  readonly startsGroup: boolean;
}

/**
 * 이 줄이 좁은 창에서 위 여백 +10을 받는가(#6852 예외 ②, 시안 3판): 자기가 실패한 이어지는 줄이고, 바로 위 항목이 실패한 대기 줄이다.
 * 이름 줄은 받지 않는다(그 위가 실패한 줄이어도). 혼자 실패한 줄도 그대로다. 바로 위의 이름 줄이 실패했으면 그 아래 첫 이어지는 줄부터 받는다.
 */
export function stacksOnFailedAbove(aboveFailed: boolean, item: Pick<SendStackItem, "failed" | "startsGroup">): boolean {
  return aboveFailed && item.failed && !item.startsGroup;
}

/** 목록에서 위 여백 +10을 받는 대기 줄의 열쇠들(대화 화면 · 시험대가 같은 판정을 읽는다). 바로 위가 대기 줄이 아니면 끊긴다. */
export function stackedFailedIds(items: Iterable<SendStackItem>): Set<string> {
  const out = new Set<string>();
  let aboveFailed = false;
  for (const item of items) {
    if (item.id !== null && stacksOnFailedAbove(aboveFailed, item)) out.add(item.id);
    aboveFailed = item.id !== null && item.failed;
  }
  return out;
}

/**
 * 표시가 글 옆에 들어가는가. `room`은 글의 마지막 줄 끝에서 줄 안쪽 끝까지(줄의 오른쪽 여백 포함), `null`이면 잴 글줄이 없다(첨부만 보낸 글 ·
 * 코드 블록 · 큰 이모지로 끝나는 글) — 그때는 글 아래다.
 */
export function sendMarkFitsBeside(room: number | null, state: SendMarkState, narrow: boolean): boolean {
  if (room === null) return false;
  const need = isFailMark(state) ? sendActionsRoom(narrow) : SEND_PENDING_ROOM;
  return room >= need;
}

/** 이유 여덟의 완결된 문장(사전 키). 상태 코드 · 서버 원문은 어느 문장에도 없다. 폰(#6838)과 같은 키다. */
export const SEND_REASON_KEYS: Readonly<Record<SendFailReason, PlainMessageKey>> = {
  offline: "timeline.send.reasonOffline",
  server: "timeline.send.reasonServer",
  busy: "timeline.send.reasonBusy",
  serverError: "timeline.send.reasonServerError",
  forbidden: "timeline.send.reasonForbidden",
  notFound: "timeline.send.reasonNotFound",
  rejected: "timeline.send.reasonRejected",
  unknown: "timeline.send.reasonUnknown",
};

/**
 * 실패한 글의 이유 문장 키. 줄의 이유(여덟)가 먼저이고, 줄이 모르는 행이면 남겨 둔 원인 한 줄(셋)로, 그것도 없으면 「알 수 없음」이다.
 */
export function sendReasonKey(reason: SendFailReason | null | undefined, kind: SendFailureKind | null): PlainMessageKey {
  if (reason !== null && reason !== undefined) return SEND_REASON_KEYS[reason];
  if (kind !== null) return SEND_REASON_KEYS[kind];
  return SEND_REASON_KEYS.unknown;
}
