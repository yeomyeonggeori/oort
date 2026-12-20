// =============================================================================
// 한 대화의 사진 · 동영상 목록 모델 (ADR-0151 증보 11, #6370).
//
// 폰 「사진 · 동영상」 페이지가 쓸 순수 도메인 조각이다(화면 · 저장 없음).
//   1. 쪽 이어 받기 병합(`mergeChannelMediaPages`) — `attachment.id` 기준 중복 제거, 첫 쪽 `total` · `totalCapped` 보존.
//   2. 날짜 머리 묶기(`groupChannelMediaByDay`) — 대화 타임라인과 같은 로컬 달력 경계(`dayKey`)와 라벨(`dayDividerSegments`).
//   3. 영상 길이 표기(`channelMediaVideoDuration` · `formatVideoDuration`) — 선언이 유효한 `video/*`만 「0:42」 꼴.
//   4. 셈 상한 문구(`formatChannelMediaTotal`) — 5,000에서 멈추면(`totalCapped`) 사전 키로 「5,000개 이상」 꼴.
//   5. 표면 열쇠(`isChannelMediaAbsent` · `isChannelMediaSurfaceEnabled` · `settleChannelMediaError`) —
//      이 길은 켜져 있을 때 스스로 404를 내지 않는다(VD11: 비멤버 · 보관된 채널은 403, 잘못된 인자 · 커서는 400).
//      404 · 405 · 501만 「없음」으로 접고, 401 · 403 · 429 · 5xx · 네트워크 실패는 표면 열쇠를 끄지 않는다.
// =============================================================================

import type { LocaleService } from "../../i18n/context";
import type { MessageKey } from "../../i18n/generated/messages";
import {
  CHANNEL_MEDIA_LIMIT_DEFAULT,
  CHANNEL_MEDIA_LIMIT_MAX,
  CHANNEL_MEDIA_TOTAL_CAP,
  channelMediaPageFromWire,
  listChannelMedia,
  type ChannelMediaItem,
  type ChannelMediaMessage,
  type ChannelMediaPage,
  type ListChannelMediaOptions,
  type MessageAttachment,
} from "../../lib/api";
import { serverSaysAbsent } from "../capabilities/serverSurfaces";
import {
  dayDividerLabel,
  dayDividerSegments,
  dividerText,
  type DividerSegment,
} from "../timeline/divider";
import { dayKey } from "../timeline/model";
import { attachmentMediaOf, formatVideoDuration, isVideoAttachment } from "./model";

export {
  CHANNEL_MEDIA_LIMIT_DEFAULT,
  CHANNEL_MEDIA_LIMIT_MAX,
  CHANNEL_MEDIA_TOTAL_CAP,
  channelMediaPageFromWire,
  formatVideoDuration,
  listChannelMedia,
};
export type {
  ChannelMediaItem,
  ChannelMediaMessage,
  ChannelMediaPage,
  ListChannelMediaOptions,
};

// ---- 사전 키와 셈 표기 (ADR-0151 증보 11 VD8) ---------------------------------

export type ChannelMediaKey = Extract<MessageKey, `attachments.mediaList.${string}`>;

export const CHANNEL_MEDIA_COPY = {
  /** 상한 아래의 정확한 개수(예: 「12개」, 「12 items」). */
  totalCount: "attachments.mediaList.totalCount",
  /** 셈이 5,000에서 멈췄을 때(예: 「5,000개 이상」, 「5,000+ items」). */
  totalCapped: "attachments.mediaList.totalCapped",
} as const satisfies Record<string, ChannelMediaKey>;

/**
 * 첫 쪽이 실어 온 전체 개수를 화면 문장으로 만든다.
 *
 * `totalCapped`가 참이면 상한 문구(「5,000개 이상」 꼴)를 쓰고, 거짓이면 정확한 개수(「5,000개」 꼴)를 쓴다.
 * 숫자 크기가 아니라 서버가 돌려준 `totalCapped` 불리언이 분기를 정한다(정확히 5,000개는 상한 도달이 아니다).
 * 개수가 아직 없으면(`null` · `undefined`) `null`.
 */
export function formatChannelMediaTotal(
  formatMessage: LocaleService["formatMessage"],
  total: number | null | undefined,
  totalCapped: boolean | undefined = false
): string | null {
  if (total === null || total === undefined || !Number.isFinite(total) || total < 0) {
    return null;
  }
  const count = Math.trunc(total);
  return totalCapped === true
    ? formatMessage(CHANNEL_MEDIA_COPY.totalCapped, { count })
    : formatMessage(CHANNEL_MEDIA_COPY.totalCount, { count });
}

// ---- 쪽 이어 받기 병합 (ADR-0151 증보 11 VD6 · VD8) ---------------------------

export interface ChannelMediaFeed {
  /** 최신 글 순번 내림차순을 지킨 채 중복을 걸러 낸 줄 목록. */
  items: ChannelMediaItem[];
  /** 마지막으로 받은 쪽의 `nextCursor`. 더 받을 쪽이 없으면 `null`. */
  nextCursor: string | null;
  /** 첫 쪽이 실어 온 전체 개수. 아직 없거나 첫 쪽에 빠졌으면 `null`. */
  total: number | null;
  /** 첫 쪽이 실어 온 상한 도달 여부. */
  totalCapped: boolean;
}

/**
 * 커서로 이어 받은 여러 쪽을 한 목록으로 합친다.
 *
 * - 중복 판정은 `attachment.id`(대소문자 무관) 기준이다. 같은 글(`message.id`)에 붙은 여러 첨부가 쪽 경계에
 *   걸쳐 나뉘어 와도 하나도 빠지지 않는다.
 * - 경계 중복이나 다시 읽기로 같은 첨부가 두 쪽에 걸쳐 오면 먼저 받은 줄을 남기고 뒤의 중복만 건너뛴다.
 * - `total`과 `totalCapped`는 첫 쪽에만 실리므로(`VD8`) 둘째 쪽 이후의 생략으로 덮어쓰지 않고 첫 쪽의 값을 유지한다.
 */
export function mergeChannelMediaPages(pages: readonly ChannelMediaPage[]): ChannelMediaFeed {
  if (pages.length === 0) {
    return { items: [], nextCursor: null, total: null, totalCapped: false };
  }
  const seen = new Set<string>();
  const items: ChannelMediaItem[] = [];
  for (const page of pages) {
    for (const item of page.items) {
      const key = item.attachment.id.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  const first = pages[0];
  const last = pages[pages.length - 1];
  return {
    items,
    nextCursor: last.nextCursor,
    total: first.total ?? null,
    totalCapped: first.totalCapped === true,
  };
}

// ---- 날짜 머리로 묶기 ---------------------------------------------------------

export interface ChannelMediaDayGroup {
  /** 로컬 날짜 키(`timeline/model`의 `dayKey`, 예: `"2026-12-5"`). 목록의 안정적인 key다. */
  dayKey: string;
  /** 묶음의 대표 시각(첫 줄의 `message.createdAtMs`). */
  atMs: number;
  /** 화면에 보이는 날짜 머리 조각(숫자만 `figure`, `timeline/divider`와 같은 규칙). */
  segments: DividerSegment[];
  /** 화면에 보이는 날짜 머리 한 줄(예: 「오늘」, 「어제」, 「8월 5일」, 「2025년 12월 31일」). */
  title: string;
  /** 보조기술이 읽는 날짜 라벨(언제나 절대 날짜를 함께 말한다). */
  accessibleLabel: string;
  /** 이 날짜에 속한 줄들(입력 차례 유지). */
  items: ChannelMediaItem[];
}

/**
 * 받은 미디어 줄들을 로컬 달력 날짜 머리별로 묶는다.
 *
 * 대화 타임라인(`timeline/model` · `timeline/divider`)과 같은 자정 경계(`dayKey`)와 라벨 규칙
 * (`오늘` · `어제` · 올해는 `M월 D일` · 다른 해는 `YYYY년 M월 D일`)을 쓴다.
 * 같은 날짜가 두 쪽에 걸쳐 이어져도 하나의 날짜 머리 아래로 합쳐지며, 각 묶음 안의 차례는 입력 차례를 유지한다.
 */
export function groupChannelMediaByDay(
  formatMessage: LocaleService["formatMessage"],
  items: readonly ChannelMediaItem[],
  nowMs: number = Date.now()
): ChannelMediaDayGroup[] {
  const groups = new Map<string, ChannelMediaDayGroup>();
  for (const item of items) {
    const key = dayKey(item.message.createdAtMs);
    const existing = groups.get(key);
    if (existing !== undefined) {
      existing.items.push(item);
      continue;
    }
    const atMs = item.message.createdAtMs;
    const segments = dayDividerSegments(formatMessage, atMs, nowMs);
    groups.set(key, {
      dayKey: key,
      atMs,
      segments,
      title: dividerText(segments),
      accessibleLabel: dayDividerLabel(formatMessage, atMs, nowMs),
      items: [item],
    });
  }
  return [...groups.values()];
}

// ---- 영상 길이 표기 -----------------------------------------------------------

/**
 * 미디어 목록 타일에 붙일 영상 길이 표기(예: 「0:42」, 한 시간 이상 「1:01:01」).
 *
 * 선언 종류가 `video/*`이고 범위 검사를 통과한 영상 요약(`attachmentMediaOf`)이 있을 때만 돌려준다.
 * 사진이나 길이를 모르는 영상(선언 없는 옛 영상 · 웹 업로드)은 `null`이다 — 모르는 길이를 「0:00」으로 지어내지 않는다.
 */
export function channelMediaVideoDuration(
  attachment: Pick<MessageAttachment, "mime" | "media"> | null | undefined
): string | null {
  if (attachment === null || attachment === undefined) return null;
  if (!isVideoAttachment(attachment)) return null;
  const media = attachmentMediaOf(attachment);
  return media === null ? null : formatVideoDuration(media.durationMs);
}

// ---- 표면 열쇠 (ADR-0151 증보 11 VD11) ----------------------------------------
//
// 이 길은 켜져 있을 때 스스로 404를 내지 않는다(비멤버 · 보관된 채널 · 없는 채널 id는 403, 잘못된 인자 · 커서는 400).
// 운영자가 `MOMO_ATTACHMENT_LIST`를 끄거나 이 길이 없는 옛 서버면 404 · 405 · 501이 오고, 그 셋만 표면 열쇠를 「없음」(꺼짐)으로
// 접는다. 네트워크 장애 · 5xx · 401 · 403 · 429는 기능 유무에 대한 진술이 아니므로 표면 열쇠를 끄지 않는다.

/** 이 오류가 「서버가 사진 · 동영상 목록 길을 모르거나 꺼 뒀다」(404 · 405 · 501)는 답인가. */
export function isChannelMediaAbsent(error: unknown): boolean {
  return serverSaysAbsent(error);
}

/** 이번 실행에서 404 · 405 · 501로 접힌 워크스페이스 집합(소문자 id). */
const foldedAbsentWorkspaces = new Set<string>();

/**
 * 이 워크스페이스에서 「사진 · 동영상」 표면 열쇠가 켜져 있는가.
 *
 * 기본은 켜짐(`true`)이다. 이미 404 · 405 · 501로 접혔거나, 함께 넘긴 `error`가 404 · 405 · 501이면 꺼짐(`false`)이다.
 */
export function isChannelMediaSurfaceEnabled(workspaceId: string, error?: unknown): boolean {
  if (foldedAbsentWorkspaces.has(workspaceId.toLowerCase())) return false;
  if (error !== undefined && isChannelMediaAbsent(error)) return false;
  return true;
}

/**
 * 목록 요청 실패를 표면 열쇠에 반영한다.
 *
 * 404 · 405 · 501이면 이 워크스페이스의 표면 열쇠를 끄고 `false`를 돌려준다.
 * 그 밖의 실패(400 · 401 · 403 · 429 · 5xx · 네트워크)는 열쇠를 건드리지 않고 현재 켜짐 여부를 돌려준다.
 */
export function settleChannelMediaError(workspaceId: string, error: unknown): boolean {
  if (isChannelMediaAbsent(error)) {
    foldedAbsentWorkspaces.add(workspaceId.toLowerCase());
    return false;
  }
  return isChannelMediaSurfaceEnabled(workspaceId);
}

/** 세션 전환 · 로그아웃 · 시험에서 기억한 표면 접기를 지운다. `workspaceId`를 생략하면 전부 지운다. */
export function resetChannelMediaSurface(workspaceId?: string): void {
  if (workspaceId === undefined) {
    foldedAbsentWorkspaces.clear();
  } else {
    foldedAbsentWorkspaces.delete(workspaceId.toLowerCase());
  }
}
