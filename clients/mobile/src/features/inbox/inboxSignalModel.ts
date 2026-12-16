import type {MembershipRole} from '@momo/core/lib/api';
import {relativeLabel} from '@momo/core/features/inbox/model';
import {isTeamMemoryAdminRole} from '@momo/core/features/memory/agentGrantsModel';
import type {LocaleService} from '@momo/core/i18n/context';

import type {FeedLeadSpec} from '../../design/feedRowParts';
import type {FeedRowPresentation} from './inboxRowModel';

// =============================================================================
// #7471 신호 줄 단일 연결점 (IFS-2 · #7512, S11 · R12 ~ R14).
//
// 신호 처리·서버 적재 로직은 #7471의 몫이라 여기서는 재구현하지 않는다.
// 인박스 화면(`InboxScreen`)은 이 모듈의 한 지점(`useInboxSignals` · `signals` prop)만
// 통해 S11 신호 3종을 받아 `FeedListRow` 공용 틀에 그린다.
// =============================================================================

type FormatMessage = LocaleService['formatMessage'];

export type InboxSignalKind = 'unclaimed' | 'review_waiting' | 'address_paused';

export interface InboxSignalItem {
  id: string;
  kind: InboxSignalKind;
  /** 줄 제목(웹훅 이름 또는 에이전트 표시 이름). */
  title: string;
  /** 출처의 채널 이름(앞 `#` 없이 또는 그대로 — 출처에 묶음 제목을 반복하지 않는다). */
  channelName: string;
  /** 본문 미리보기 한 줄. */
  preview: string;
  /** 정렬·시각 표시 기준 타임스탬프(ms). */
  atMs: number;
  /** 안 읽음 여부. */
  unread: boolean;
  /** 처리 완료 여부. true면 처리할 일 칩의 「끝난 일」에 선다. */
  settled?: boolean;
  /** 줄 본문 탭 동작. */
  onPress?: () => void;
  /** R12 안 집힌 신호: 「내가 맡을게요」. */
  onClaim?: () => void;
  /** R12 안 집힌 신호: 「신호 열기」. */
  onOpen?: () => void;
  /** R13 확인 기다림: 「PR 열기」. */
  onOpenPr?: () => void;
  /** R14 주소가 멈춤: 「주소 보기」(관리자만 노출). */
  onViewAddress?: () => void;
}

const EMPTY_SIGNALS: readonly InboxSignalItem[] = [];

/**
 * #7471이 착륙하면 이 훅 한 곳에서만 신호 원천 쿼리를 연결한다.
 * 그 전까지는 빈 목록을 돌려주어 가짜 네트워크 호출이나 신호 로직 재구현을 막는다.
 */
export function useInboxSignals(): readonly InboxSignalItem[] {
  return EMPTY_SIGNALS;
}

/**
 * R14 「주소가 멈춤」의 「주소 보기」 조작 권한.
 * 소유자·관리자만 주소를 조작할 수 있고, 비관리자(member · guest · 미확인)에게는 0개다.
 */
export function canActOnSignalAddress(role: MembershipRole | undefined): boolean {
  return isTeamMemoryAdminRole(role);
}

/**
 * S11 신호 3종의 출처 문자열.
 * 묶음 머리(「처리할 일」)가 위에 서므로 출처 앞에 묶음 제목을 반복하지 않는다.
 */
export function signalSourceText(
  kind: InboxSignalKind,
  channelName: string,
  formatMessage: FormatMessage,
): string {
  const normalized = channelName.trim().replace(/^#/, '');
  const channel =
    normalized === ''
      ? formatMessage('inbox.source.channelUnknown')
      : normalized;
  switch (kind) {
    case 'unclaimed':
      return formatMessage('inbox.signal.sourceUnclaimed', {channel});
    case 'review_waiting':
      return formatMessage('inbox.signal.sourceReviewWaiting', {channel});
    case 'address_paused':
      return formatMessage('inbox.signal.sourceAddressPaused', {channel});
  }
}

export function signalRowView(input: {
  signal: InboxSignalItem;
  nowMs: number;
  formatMessage: FormatMessage;
}): FeedRowPresentation {
  const {signal, nowMs, formatMessage} = input;
  const source = signalSourceText(signal.kind, signal.channelName, formatMessage);
  const time = relativeLabel(formatMessage, signal.atMs, nowMs);
  const settled = signal.settled === true;

  let lead: FeedLeadSpec;
  if (signal.kind === 'review_waiting') {
    lead = {kind: 'tile', icon: 'pullRequest', tone: settled ? 'neutral' : 'ok'};
  } else if (signal.kind === 'address_paused') {
    lead = {kind: 'tile', icon: 'signal', tone: settled ? 'neutral' : 'warn'};
  } else {
    lead = {kind: 'tile', icon: 'signal', tone: settled ? 'neutral' : 'signal'};
  }

  const unread = !settled && signal.unread;
  const accessibilityLabel = formatMessage('inbox.mailbox.ariaLabel', {
    unread: unread ? 'one' : 'none',
    count: 0,
    showKind: 'no',
    kind: '',
    source,
    actor: signal.title,
    time,
    preview: signal.preview,
  });

  return {
    title: signal.title,
    source,
    time,
    preview: signal.preview,
    previewLines: 1,
    lead,
    unread,
    chevron: false,
    accessibilityLabel,
  };
}
