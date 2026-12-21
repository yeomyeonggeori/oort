import {useMemo} from 'react';
import type {Member, MembershipRole} from '@momo/core/lib/api';
import {relativeLabel} from '@momo/core/features/inbox/model';
import {
  projectSignalInboxItems,
  signalAddressActionPolicy,
  type ProjectedSignalInboxItem,
  type ServerInboxSignalItem,
  type SignalEscalationKind,
} from '@momo/core/features/inbox/signalInbox';
import type {VisibleChannelFact} from '@momo/core/features/webhooks/readonlyStatus';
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
  /** 출처 채널 id(현재 채널 멤버십 확인용, #7471). */
  channelId?: string;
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
  /** 세부 에스컬레이션 사유(실패 등 출처 문구 구분용). */
  escalation?: SignalEscalationKind;
  /** 사람 관리자 자격 + 채널 접근권이 모두 확인된 경우에만 true. */
  canManageAddress?: boolean;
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
  /** R14 주소가 멈춤: 「자동 실행 다시 켜기」(관리자만 노출). */
  onResumeAutomation?: () => void;
}

const EMPTY_SIGNALS: readonly InboxSignalItem[] = [];

export interface MobileInboxSignalHandlers {
  onClaim?: (item: ProjectedSignalInboxItem) => void;
  onOpen?: (item: ProjectedSignalInboxItem) => void;
  onOpenPr?: (item: ProjectedSignalInboxItem) => void;
  onViewAddress?: (item: ProjectedSignalInboxItem) => void;
  onResumeAutomation?: (item: ProjectedSignalInboxItem) => void;
}

export interface UseInboxSignalsInput {
  serverSignals?: readonly ServerInboxSignalItem[];
  viewerMemberId?: string;
  viewerRole?: MembershipRole;
  viewerMemberKind?: Member['kind'] | null;
  rosterReady?: boolean;
  rosterError?: unknown;
  accessibleChannels?: readonly VisibleChannelFact[];
  channelsReady?: boolean;
  /** 서버가 신호 인수 API를 지원하는지 여부(기본 false, #7997). */
  handoffApiAvailable?: boolean;
  nowMs?: number;
  handlers?: MobileInboxSignalHandlers;
}

/**
 * 코어 `projectSignalInboxItems` 결과를 폰 `InboxSignalItem`으로 옮긴다(#7471).
 * 15분 초과 미수령 · 실패 · 멈춤의 중복 제거(신호당 1건)와 비관리자 · 채널 접근 경계는 코어 판정을 따른다.
 */
export function toMobileInboxSignals(
  projected: readonly ProjectedSignalInboxItem[],
  handlers: MobileInboxSignalHandlers = {},
): InboxSignalItem[] {
  return projected.map(item => ({
    id: item.signalId,
    kind: item.uiKind,
    escalation: item.escalation,
    title: item.title,
    channelId: item.channelId,
    channelName: item.channelName,
    preview: item.summary,
    atMs: item.atMs,
    unread: item.unread,
    settled: item.settled,
    canManageAddress: item.addressPolicy.canOpenAddress,
    onPress: handlers.onOpen ? () => handlers.onOpen?.(item) : undefined,
    onClaim:
      item.canClaim && handlers.onClaim ? () => handlers.onClaim?.(item) : undefined,
    onOpen: handlers.onOpen ? () => handlers.onOpen?.(item) : undefined,
    onOpenPr: item.prUrl !== null && handlers.onOpenPr ? () => handlers.onOpenPr?.(item) : undefined,
    onViewAddress:
      item.addressPolicy.canOpenAddress && handlers.onViewAddress
        ? () => handlers.onViewAddress?.(item)
        : undefined,
    onResumeAutomation:
      item.addressPolicy.canResumeAutomation && handlers.onResumeAutomation
        ? () => handlers.onResumeAutomation?.(item)
        : undefined,
  }));
}

/**
 * #7471 신호 줄 단일 연결점.
 * `serverSignals`가 없으면 빈 목록을 돌려 가짜 네트워크 호출을 막고,
 * 주어지면 코어 투영(`projectSignalInboxItems`)으로 담당 사람 몫이자 현재 접근 가능한 채널의 신호만 반환한다.
 */
export function useInboxSignals(input?: UseInboxSignalsInput): readonly InboxSignalItem[] {
  const serverSignals = input?.serverSignals;
  const viewerMemberId = input?.viewerMemberId;
  const viewerRole = input?.viewerRole;
  const viewerMemberKind = input?.viewerMemberKind;
  const rosterReady = input?.rosterReady ?? false;
  const rosterError = input?.rosterError;
  const accessibleChannels = input?.accessibleChannels;
  const channelsReady = input?.channelsReady ?? false;
  const handoffApiAvailable = input?.handoffApiAvailable ?? false;
  const nowMs = input?.nowMs ?? Date.now();
  const handlers = input?.handlers;

  return useMemo(() => {
    if (!serverSignals || serverSignals.length === 0) return EMPTY_SIGNALS;
    const projected = projectSignalInboxItems(serverSignals, {
      viewerMemberId,
      viewerRole,
      viewerMemberKind,
      rosterReady,
      rosterError,
      accessibleChannels,
      channelsReady,
      handoffApiAvailable,
      nowMs,
    });
    if (projected.length === 0) return EMPTY_SIGNALS;
    return toMobileInboxSignals(projected, handlers);
  }, [
    serverSignals,
    viewerMemberId,
    viewerRole,
    viewerMemberKind,
    rosterReady,
    rosterError,
    accessibleChannels,
    channelsReady,
    handoffApiAvailable,
    nowMs,
    handlers,
  ]);
}

export interface CanActOnSignalAddressOptions {
  memberKind?: Member['kind'] | null;
  hasChannelAccess?: boolean;
  rosterReady?: boolean;
  rosterError?: unknown;
}

/**
 * R14 「주소가 멈춤」의 「주소 보기」 · 「자동 실행 다시 켜기」 조작 권한.
 * 사람(`human`) 소유자·관리자이면서 채널 접근과 명부 확인이 모두 통과한 경우에만 허용하고,
 * 비관리자 · 에이전트 · 채널 이탈 · 미확인 명부에서는 0개다.
 */
export function canActOnSignalAddress(
  role: MembershipRole | undefined,
  options?: CanActOnSignalAddressOptions,
): boolean {
  return signalAddressActionPolicy({
    role,
    memberKind:
      options !== undefined && 'memberKind' in options ? options.memberKind : 'human',
    hasChannelAccess: options?.hasChannelAccess ?? true,
    rosterReady: options?.rosterReady ?? true,
    rosterError: options?.rosterError,
  }).canOpenAddress;
}

/**
 * S11 신호 출처 문자열.
 * 묶음 머리(「처리할 일」)가 위에 서므로 출처 앞에 묶음 제목을 반복하지 않는다.
 */
export function signalSourceText(
  kind: InboxSignalKind,
  channelName: string,
  formatMessage: FormatMessage,
  escalation?: SignalEscalationKind,
): string {
  const normalized = channelName.trim().replace(/^#/, '');
  const channel =
    normalized === ''
      ? formatMessage('inbox.source.channelUnknown')
      : normalized;
  if (escalation === 'failed') {
    return formatMessage('inbox.signal.sourceFailed', {channel});
  }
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
  const source = signalSourceText(
    signal.kind,
    signal.channelName,
    formatMessage,
    signal.escalation,
  );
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
