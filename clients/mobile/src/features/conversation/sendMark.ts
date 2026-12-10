import type {SendEntry} from '@momo/core/features/connection/sendQueue';
import {sendNotice} from '@momo/core/features/connection/sendQueue';
import type {SendFailReason} from '@momo/core/features/connection/sendVerdict';
import {SEND_QUIET_MS} from '@momo/core/features/connection/thresholds';
import type {PendingMessage} from '@momo/core/features/timeline/model';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import {space} from '../../design/tokens';
import {ROW_FACE} from './rowFace';
import {SEND_SLOW_MS} from './sendSlow';

// =============================================================================
// 내 말풍선 왼쪽의 보내기 표시 — 시계 · 차오르는 점 · 실패 아이콘 둘의 자리와 때 (#6838, 보내기 시안 12-10 3판 P-1 ~ P-9 · 자리 ① ~ ③).
//
// 글 하나가 5분 동안 겪는 일에서 말풍선 옆의 표시는 세 번만 바뀐다(1.5초 · 10초 · 실패). 언제 · 몇 번 다시 보내는지는 코어 줄
// (`sendQueue.ts`)이 정하고, 이 파일은 그 기록(`SendEntry`)을 표시 하나로 접고 표시의 자리를 셈한다. 순수하다: 시계 · 배치 · 타이머가 없다.
//
// 자리(단위 pt, owner 확정 2026-12-11):
//   - 누르는 자리 44 정사각, 아이콘 16은 그 한가운데. 말풍선 ↔ 누르는 자리 2, 누르는 자리끼리 맞닿음 → 말풍선 ↔ 첫 아이콘 16, 아이콘 사이 28.
//   - 다시 보내기(거절된 글은 연필)가 말풍선 쪽, 지우기가 바깥쪽. 세로는 마지막 글줄의 가운데.
//   - 시계 12. 시각이 있는 줄은 시각 왼쪽 6, 시각이 없는 줄은 다시 보내기 아이콘이 설 바로 그 자리(가운데가 같다 — 말풍선에서 18).
//   - 점 3 · 점 사이 2(셋의 폭 13), 시계 바깥쪽(왼쪽)으로 4.
//   - 옆자리가 90(2 + 44 + 44)보다 좁으면 누르는 자리만 말풍선 쪽으로 밀리고 아이콘은 그 자리 그대로다. 밀린 누르는 자리가 말풍선의 안쪽
//     여백을 넘어 글자 위까지 가야 하면(폭 320의 가장 긴 말풍선) 아이콘 둘이 말풍선 아래 오른쪽으로 내려간다.
// =============================================================================

/** 표시의 치수. 값은 시안 3판의 간격 표다. */
export const SEND_MARK = {
  /** 실패 아이콘(다시 보내기 · 연필 · 지우기). */
  icon: 16,
  /** 누르는 자리 한 변(`TOUCH_TARGET`과 같은 44). */
  hit: 44,
  /** 말풍선 ↔ 첫 누르는 자리. */
  hitGap: 2,
  /** 말풍선 ↔ 옆 칸(`MessageBody` `edgeLine` 의 간격). 옆 칸의 오른쪽 끝이 말풍선에서 이만큼 떨어져 있다. */
  sideGap: space.xs,
  /** 시계. */
  clock: 12,
  /** 시각 ↔ 시계. */
  clockTimeGap: 6,
  /** 점 한 개의 지름. */
  dot: 3,
  /** 점 사이. */
  dotGap: 2,
  /** 시계 ↔ 점. */
  dotsGap: 4,
} as const;

/** 점 셋의 폭(13). */
export const SEND_DOTS_WIDTH = 3 * SEND_MARK.dot + 2 * SEND_MARK.dotGap;
/**
 * 시계와 점이 차지하는 폭(29). 점이 서지 않는 동안에도 이 폭을 차지한다: 시각 · 시계 · 점(69)이 옆자리에 한 줄로 안 들어가 시계가 시각 윗줄로
 * 올라가는 판정이 시계가 설 때 이미 정해져서, 10초에 점이 서도 시계가 줄을 옮기지 않는다.
 */
export const SEND_MARK_WIDTH = SEND_DOTS_WIDTH + SEND_MARK.dotsGap + SEND_MARK.clock;
/** 말풍선 ↔ 첫 아이콘(16). */
export const SEND_ICON_FROM_BUBBLE = SEND_MARK.hitGap + (SEND_MARK.hit - SEND_MARK.icon) / 2;
/** 아이콘 사이의 보이는 틈(28). 가운데끼리는 누르는 자리 한 변(44)이다. */
export const SEND_ICON_GAP = SEND_MARK.hit - SEND_MARK.icon;
/** 아이콘 둘이 말풍선 옆에 기준 꼴로 서는 데 드는 자리(90). */
export const SEND_ACTIONS_ROOM = SEND_MARK.hitGap + 2 * SEND_MARK.hit;

/**
 * 말풍선 옆에 쓸 수 있는 자리: 옆 칸의 폭 + 말풍선과의 간격 + 줄 그릇의 안쪽 여백(10). 줄 그릇의 바깥 여백(6)은 쓰지 않는다 — 누르는 자리가
 * 줄 그릇 안에 다 들어온다. 가장 긴 말풍선(화면 폭의 72%) 옆에서 폭 393 · 375 · 320이 88 · 83 · 67.6이다.
 */
export function sendSideRoom(slotWidth: number): number {
  return slotWidth + SEND_MARK.sideGap + ROW_FACE.inner;
}

export interface SendActionsPlacement {
  /** 아이콘 둘이 말풍선 아래 오른쪽으로 내려간다(이때만 줄이 44 + 2 늘어난다). */
  readonly below: boolean;
  /** 누르는 자리가 말풍선 쪽으로 밀린 거리. 아이콘은 밀리지 않는다(누르는 자리 안에서 거꾸로 이만큼 옮겨 선다). */
  readonly shift: number;
}

/**
 * 옆자리(`sendSideRoom`)에 아이콘 둘이 어떻게 서나. 모자라는 만큼 누르는 자리만 말풍선 쪽으로 민다. 밀린 다시 보내기의 누르는 자리가
 * 말풍선의 안쪽 여백(`bubblePadX`)까지만 겹치면 옆에 서고(폭 393은 닿기만, 375는 5 겹침), 그보다 깊으면 글자 위라 아래로 내려간다(폭 320).
 */
export function sendActionsPlacement(room: number, bubblePadX: number): SendActionsPlacement {
  const shift = Math.max(0, SEND_ACTIONS_ROOM - room);
  if (shift - SEND_MARK.hitGap > bubblePadX) return {below: true, shift: 0};
  return {below: false, shift};
}

/** 말풍선 아래 끝에서 마지막 글줄의 가운데까지(한 줄 말풍선이면 말풍선의 한가운데). 큰 글씨에서는 줄 높이가 배율만큼 커진다. */
export function lastLineCenterFromBottom(bubblePadY: number, lineHeight: number, fontScale: number): number {
  return bubblePadY + (lineHeight * Math.max(fontScale, 1)) / 2;
}

/** 시각이 없는 줄의 시계가 옆 칸 오른쪽 끝에서 떨어진 거리(14): 시계의 가운데가 다시 보내기 아이콘의 가운데와 같다. */
export const SEND_UNTIMED_CLOCK_RIGHT =
  SEND_ICON_FROM_BUBBLE + SEND_MARK.icon / 2 - SEND_MARK.clock / 2 - SEND_MARK.sideGap;

/** 기다리는 글 옆의 표시. */
export type SendMark =
  /** 0 ~ 1.5초: 확정된 글과 같은 모양. */
  | 'none'
  /** 1.5초부터: 시계 하나. 10초를 넘어도 첫 요청이 아직 답을 기다리거나 앞 글 뒤에 줄 서 있으면 시계만. */
  | 'clock'
  /** 10초부터, 코어가 「다시 보내는 중」이라고 한 글: 시계 + 차오르는 점. */
  | 'dots'
  /** 기기가 꺼져 있다: 시계만(점 0). 낭독은 「연결되면 보낼게요」. */
  | 'offline';

/**
 * 표시 하나로 접는다. 시작은 줄의 이번 5분이 시작된 때(`firstSentAt` — 손으로 다시 보냈으면 그때)이고, 줄이 모르는 행이면 보낸 때다.
 * 실패한 글은 `none`이다(실패는 아이콘 둘이 말한다).
 */
export function sendMarkOf(
  row: Pick<PendingMessage, 'status' | 'createdAtMs'>,
  entry: SendEntry | undefined,
  now: number,
  deviceOnline: boolean | null,
): SendMark {
  if (row.status === 'failed') return 'none';
  const start = entry?.firstSentAt ?? row.createdAtMs;
  if (now - start < SEND_SLOW_MS) return 'none';
  if (deviceOnline === false) return 'offline';
  if (entry === undefined) return 'clock';
  return sendNotice(entry, now, deviceOnline) === 'retrying' ? 'dots' : 'clock';
}

/** 다음에 표시가 바뀔 수 있는 때(1.5초 · 10초). 그 뒤의 바뀜은 줄의 사건이 알린다. 더 없으면 `null`. */
export function nextSendMarkAt(
  row: Pick<PendingMessage, 'status' | 'createdAtMs'>,
  entry: SendEntry | undefined,
  now: number,
): number | null {
  if (row.status === 'failed') return null;
  const start = entry?.firstSentAt ?? row.createdAtMs;
  for (const at of [start + SEND_SLOW_MS, start + SEND_QUIET_MS]) if (at > now) return at;
  return null;
}

/** 기다리는 글을 길게 눌러 지울 수 있는 때: 10초가 지난 뒤, 요청이 날아가 있지 않을 때. */
export function waitingDiscardable(entry: SendEntry | undefined, now: number): {offered: boolean; enabled: boolean} {
  if (entry === undefined) return {offered: false, enabled: false};
  const active = entry.stage === 'queued' || entry.stage === 'sending' || entry.stage === 'waiting';
  if (!active || now - entry.firstSentAt < SEND_QUIET_MS) return {offered: false, enabled: false};
  return {offered: true, enabled: entry.stage !== 'sending'};
}

/** 실패한 글의 사실(코어 줄의 기록). 연필은 `rejected`(거절 판정 — 403 · 404 · 그 밖의 4xx)에만 선다. */
export interface SendFailure {
  readonly reason: SendFailReason | null;
  readonly rejected: boolean;
}

/** 이유 여덟의 완결된 문장(사전 키). 상태 코드 · 서버 원문은 어느 문장에도 없다. */
export const SEND_REASON_KEYS: Readonly<Record<SendFailReason, PlainMessageKey>> = {
  offline: 'timeline.send.reasonOffline',
  server: 'timeline.send.reasonServer',
  busy: 'timeline.send.reasonBusy',
  serverError: 'timeline.send.reasonServerError',
  forbidden: 'timeline.send.reasonForbidden',
  notFound: 'timeline.send.reasonNotFound',
  rejected: 'timeline.send.reasonRejected',
  unknown: 'timeline.send.reasonUnknown',
};
