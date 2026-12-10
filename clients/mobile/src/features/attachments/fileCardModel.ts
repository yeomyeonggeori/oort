import type {LocaleService} from '@momo/core/i18n/context';
import {NetworkError} from '@momo/core/lib/http';

import type {SaveRoute} from './saveAttachment';

// =============================================================================
// 사진이 아닌 파일 카드의 순수 상태 모델 (#6675, QA 시안 12-09 Q2 ① ~ ④).
//
// 장면 네 개가 전부다:
//   ① idle         아직 받지 않음 — 줄 글 「내려받기」, 누르면 받기 시작
//   ② downloading  받는 중 — 진행률(%) + 막대
//   ③ ready        받았어요 — 「열기」(주) · 「공유」 · 「파일에 저장」(또는 큰 사진은 「사진에 저장」)
//                  시스템 창을 닫거나 취소해도 이 장면을 지킨다. 안쪽 동작이 실패해도 ① 로 돌아가지 않고
//                  카드 안에 까닭과 「다시」를 보인다.
//   ④ failed       받기 실패 — 까닭과 「다시」. 조용히 ① 로 돌아가는 길 0.
// =============================================================================

export type DownloadFailureReason =
  | 'offline'
  | 'auth'
  | 'unavailable'
  | 'storage'
  | 'download';

export type ActionFailureReason =
  | 'open_failed'
  | 'no_app'
  | 'share_failed'
  | 'save_files_failed'
  | 'save_photos_failed';

export type ReadyActionNotice =
  | {readonly kind: 'opening'}
  | {readonly kind: 'sharing'}
  | {readonly kind: 'saving'}
  | {readonly kind: 'saved'; readonly route: SaveRoute}
  | {readonly kind: 'photos_denied'}
  | {
      readonly kind: 'failed';
      readonly action: 'open' | 'share' | 'save';
      readonly reason: ActionFailureReason;
    };

export type FileCardState =
  | {readonly phase: 'idle'}
  | {readonly phase: 'downloading'; readonly progress: number | null}
  | {readonly phase: 'ready'; readonly uri: string; readonly notice: ReadyActionNotice | null}
  | {readonly phase: 'failed'; readonly reason: DownloadFailureReason};

export const IDLE_FILE_CARD_STATE: FileCardState = {phase: 'idle'};

type FormatMessage = LocaleService['formatMessage'];

/** 진행률(0..1) → 0..100 정수. 알 수 없으면 `null`. */
export function downloadProgressPercent(progress: number | null): number | null {
  if (progress === null || !Number.isFinite(progress)) return null;
  return Math.max(0, Math.min(100, Math.round(progress * 100)));
}

/** 내려받기 예외를 사람이 읽을 까닭 다섯 가지로 분류한다(서버 원문·상태 코드는 노출하지 않는다). */
export function classifyDownloadFailure(
  error: unknown,
  deviceOnline: boolean | null,
): DownloadFailureReason {
  if (deviceOnline === false) return 'offline';
  if (error instanceof NetworkError) return 'offline';
  const message = error instanceof Error ? error.message : String(error ?? '');
  if (/(?:status(?: code)?\s*[:=]?\s*401|http\s*401|unauthori[sz]ed)/i.test(message)) {
    return 'auth';
  }
  if (/(?:status(?: code)?\s*[:=]?\s*(?:403|404|410)|http\s*(?:403|404|410)|forbidden|not\s*found|\bgone\b)/i.test(message)) {
    return 'unavailable';
  }
  if (/(?:enospc|no\s+space|disk\s+full|out\s+of\s+space|insufficient\s+storage)/i.test(message)) {
    return 'storage';
  }
  if (/(?:network|offline|timed?\s*out|econn|internet|connection|host\s+unreachable|dns)/i.test(message)) {
    return 'offline';
  }
  return 'download';
}

export function downloadFailureMessageKey(
  reason: DownloadFailureReason,
):
  | 'mobile.fileCard.failOffline'
  | 'mobile.fileCard.failAuth'
  | 'mobile.fileCard.failUnavailable'
  | 'mobile.fileCard.failStorage'
  | 'mobile.fileCard.failDownload' {
  switch (reason) {
    case 'offline':
      return 'mobile.fileCard.failOffline';
    case 'auth':
      return 'mobile.fileCard.failAuth';
    case 'unavailable':
      return 'mobile.fileCard.failUnavailable';
    case 'storage':
      return 'mobile.fileCard.failStorage';
    case 'download':
      return 'mobile.fileCard.failDownload';
  }
}

export function actionFailureMessageKey(
  reason: ActionFailureReason,
):
  | 'mobile.fileCard.failOpen'
  | 'mobile.fileCard.failNoApp'
  | 'mobile.fileCard.failShare'
  | 'mobile.fileCard.failSaveFiles'
  | 'mobile.fileCard.failSavePhotos' {
  switch (reason) {
    case 'open_failed':
      return 'mobile.fileCard.failOpen';
    case 'no_app':
      return 'mobile.fileCard.failNoApp';
    case 'share_failed':
      return 'mobile.fileCard.failShare';
    case 'save_files_failed':
      return 'mobile.fileCard.failSaveFiles';
    case 'save_photos_failed':
      return 'mobile.fileCard.failSavePhotos';
  }
}

/** 카드가 지금 진행 중인 작업(다운로드 또는 열기·공유·저장)을 들고 있는가. */
export function isFileCardBusy(state: FileCardState): boolean {
  if (state.phase === 'downloading') return true;
  if (state.phase === 'ready' && state.notice !== null) {
    return (
      state.notice.kind === 'opening' ||
      state.notice.kind === 'sharing' ||
      state.notice.kind === 'saving'
    );
  }
  return false;
}

/** 카드 머리 `<Pressable>` 의 낭독 이름 — 눈에 보이는 줄 글과 실제 탭 동작이 일치한다. */
export function fileCardHeaderAria(
  formatMessage: FormatMessage,
  {
    label,
    meta,
    state,
  }: {
    label: string;
    meta: string;
    state: FileCardState;
  },
): string {
  switch (state.phase) {
    case 'idle':
      return formatMessage('mobile.fileCard.ariaIdle', {label, meta});
    case 'downloading':
      return formatMessage('mobile.fileCard.ariaDownloading', {label, meta});
    case 'ready':
      return formatMessage('mobile.fileCard.ariaReady', {label, meta});
    case 'failed':
      return formatMessage('mobile.fileCard.ariaFailed', {
        label,
        meta,
        reason: formatMessage(downloadFailureMessageKey(state.reason)),
      });
  }
}
