import {
  isChannelMediaSurfaceEnabled,
  resetChannelMediaSurface,
  settleChannelMediaError,
} from '@momo/core/features/attachments/channelMedia';
import type {Channel} from '@momo/core/lib/api';
import {useCallback, useSyncExternalStore} from 'react';
import {subscribeAttachmentContentForgotten} from './content';

// =============================================================================
// 대화 「사진 · 동영상」 표면 열쇠의 반응형 다리 (#7678, ADR-0151 증보 11 VD11).
//
// 판정과 저장은 코어(`isChannelMediaSurfaceEnabled` · `settleChannelMediaError`)가 그대로 쥔다.
// 이 파일은 404 · 405 · 501로 워크스페이스가 접혔을 때 마운트된 두 문(⋮ 시트 · 대화 정보)과
// 대화 화면이 즉시 다시 그려지도록 구독만 얹는다. 403 · 429 · 5xx · 연결 실패는 코어 판정대로
// 표면 열쇠를 끄지 않는다.
// =============================================================================

const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

// 로그아웃 · 계정 전환 · 세션 정리 시 코어에 기억된 표면 접기도 함께 비운다.
subscribeAttachmentContentForgotten(() => {
  resetChannelMediaSurface();
  notify();
});

/** 이 워크스페이스에서 「사진 · 동영상」 표면 열쇠가 켜져 있는가(코어 판정 구독). */
export function useChannelMediaSurfaceEnabled(workspaceId: string): boolean {
  const getSnapshot = useCallback(
    () => isChannelMediaSurfaceEnabled(workspaceId),
    [workspaceId],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

/**
 * 목록 요청 실패를 코어 표면 열쇠에 반영하고, 404 · 405 · 501로 접혔으면 화면에 알린다.
 * 403 · 429 · 5xx · 연결 실패는 열쇠를 끄지 않고 `true`를 돌려준다.
 */
export function reportChannelMediaError(workspaceId: string, error: unknown): boolean {
  const before = isChannelMediaSurfaceEnabled(workspaceId);
  const after = settleChannelMediaError(workspaceId, error);
  if (before !== after) notify();
  return after;
}

/** 시험 · 세션 전환에서 표면 접기를 초기화하고 구독자에게 알린다. */
export function resetChannelMediaSurfaceStore(workspaceId?: string): void {
  resetChannelMediaSurface(workspaceId);
  notify();
}

/**
 * 이 대화에 「사진 · 동영상」 문 두 곳을 세울 수 있는가.
 * 보관된 대화(`archivedAtMs !== undefined`)와 서버가 길을 모르거나 꺼 둔 경우(`!surfaceEnabled`)에는
 * 두 곳 모두 숨긴다(시안 11 X12 · ADR-0151 증보 11 VD11).
 */
export function canOfferChannelMedia(
  channel: Pick<Channel, 'archivedAtMs'> | null,
  surfaceEnabled: boolean,
): boolean {
  return channel !== null && channel.archivedAtMs === undefined && surfaceEnabled;
}
