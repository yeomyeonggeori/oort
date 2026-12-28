import {
  entryAriaLabel,
  type MailboxEntry,
} from '@momo/core/features/inbox/mailbox';
import {
  approvalOpensOnCard,
  relativeLabel,
  type FeedItem,
} from '@momo/core/features/inbox/model';
import type {TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {
  mailboxSourceLine,
  SOURCE_DM_NAMES_MAX,
} from '@momo/core/features/inbox/source';
import {
  AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS,
  AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  channelLabelParts,
  dmCompany,
  dmCounterpart,
  dmFace,
  idKey,
  labelSpoken,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {uuidEq, type Channel} from '@momo/core/lib/api';
import type {LocaleService} from '@momo/core/i18n/context';

import {
  feedChannelSource,
  type FeedLeadSpec,
  type FeedPreviewOutcome,
} from '../../design/feedRowParts';
import type {FeedBadgeKind} from '../../design/icons/feedRowIcons';
import {NO_WORDS} from '../moderation/maskInbox';

type FormatMessage = LocaleService['formatMessage'];

export interface FeedRowPresentation {
  title: string;
  /** 이름 뒤에 이름표로 서는 에이전트들(#8126, ADR-0217 증보 3). 사람과 에이전트가 함께 있는 DM 에만 있다. */
  together?: {channelId: string; agentIds: readonly string[]};
  source: string;
  time: string;
  preview: string;
  previewOutcome?: FeedPreviewOutcome;
  previewLines: 1 | 2;
  lead: FeedLeadSpec;
  badge?: FeedBadgeKind;
  unread: boolean;
  chevron: boolean;
  accessibilityLabel: string;
}

/** 신고한 글의 줄은 얼굴 자리에 깃발이 선다(ADR-0241 D5). 이름과 말은 `maskInbox`가 이미 비웠다. */
export const HIDDEN_LEAD: FeedLeadSpec = {kind: 'tile', icon: 'hidden', tone: 'neutral'};

function firstInitial(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  return Array.from(trimmed)[0] ?? '';
}

/**
 * DM 2가지(1:1 상대/나 · 그룹 DM)의 제목 · 출처 · 미리보기 · 얼굴을 정한다(#7511 AC3).
 *
 * - 1:1 DM: 마지막 글이 누구 것이든 제목은 상대 이름(`channelLabel`), 출처는 「DM」.
 *   내 글에만 `inbox.mailbox.previewMine`(「나: …」)을 붙이고 상대 글에는 붙이지 않는다.
 * - 그룹 DM: 제목은 이름 최대 2개 + 남은 인원 수(`inbox.row.dmGroupTitle`),
 *   미리보기에는 글쓴이(`inbox.row.previewAuthor` · 내 글이면 `inbox.mailbox.previewMine`).
 * - 에이전트가 함께 있는 DM(#8126): 제목과 얼굴은 사람의 것이고 에이전트는 이름표(`together`)로 선다. 누가 쓴 글인지는 그룹처럼 미리보기가 말한다.
 */
export function formatDmGroupTitle(
  names: readonly string[],
  formatMessage: FormatMessage,
): string {
  if (names.length <= SOURCE_DM_NAMES_MAX) return names.join(', ');
  return formatMessage('inbox.row.dmGroupTitle', {
    names: names.slice(0, SOURCE_DM_NAMES_MAX).join(', '),
    count: names.length - SOURCE_DM_NAMES_MAX,
  });
}

function isGroupDmEntry(entry: MailboxEntry, channel: Channel | undefined): boolean {
  if (entry.kind !== 'dm') return false;
  if (entry.source.kind === 'place' && entry.source.place.kind === 'dm') {
    if (entry.source.place.names.length > 1) return true;
  }
  return channel !== undefined && channel.kind === 'dm' && (channel.memberIds ?? []).length > 2;
}

export function mailboxRowView(input: {
  entry: MailboxEntry;
  formatMessage: FormatMessage;
  directory: Directory;
  channel?: Channel;
  selfMemberId: string;
}): FeedRowPresentation {
  const {entry, formatMessage, directory, channel, selfMemberId} = input;
  // 가린 DM 줄은 제목에 사람 이름이 서지 않는다. 어느 대화인지는 다른 줄처럼 출처가 말한다(웹과 같다).
  const dm = entry.kind === 'dm' && !entry.hidden;
  const isServerPath = entry.itemId !== undefined;
  const isMine =
    entry.actorMemberId !== undefined && uuidEq(entry.actorMemberId, selfMemberId);
  const groupDm = isGroupDmEntry(entry, channel);
  const dmNames =
    entry.source.kind === 'place' && entry.source.place.kind === 'dm'
      ? entry.source.place.names
      : [];
  const company = channel ? dmCompany(channel, directory, selfMemberId) : null;
  const seated = dm && channel && company !== null && company.peopleIds.length > 0 && company.agents.length > 0 ? company.agents : null;

  let title: string;
  if (dm) {
    title =
      groupDm && dmNames.length > 1
        ? formatDmGroupTitle(dmNames, formatMessage)
        : seated !== null && dmNames[0] !== undefined
          ? dmNames[0]
          : entry.channelLabel;
  } else {
    title = entry.actor;
  }

  let source: string;
  if (dm) {
    source = feedChannelSource({
      channel: {kind: 'dm'},
      formatMessage,
      requester: entry.requester,
    });
  } else if (entry.kind === 'task') {
    const hasPlace = channel !== undefined || entry.channelLabel.trim() !== '';
    const expressionSet = entry.task !== undefined && approvalOpensOnCard(entry.task);
    if (hasPlace) {
      // 에이전트를 부르는 요청은 어느 대화에 들이는지가 물음의 반이다(#8126).
      const place = entry.task?.agentCall?.place ?? feedChannelSource({
        channel,
        fallbackChannelName: entry.channelLabel,
        formatMessage,
      });
      source = formatMessage(
        expressionSet ? 'inbox.row.sourceExpressionSet' : 'inbox.row.sourceApproval',
        {channel: place},
      );
    } else {
      source = formatMessage(
        expressionSet
          ? 'inbox.row.sourceExpressionSetUnknown'
          : 'inbox.row.sourceApprovalUnknown',
      );
    }
  } else {
    source = mailboxSourceLine(entry.source, formatMessage, entry.requester);
  }

  let preview = entry.preview;
  if (dm) {
    if (isMine) {
      // 구 서버 후퇴 경로(`dmEntry`)는 이미 `previewMine`을 붙였고, 서버 경로는 원문만 싣는다.
      preview = isServerPath
        ? formatMessage('inbox.mailbox.previewMine', {text: entry.preview})
        : entry.preview;
    } else if (groupDm) {
      preview = formatMessage('inbox.row.previewAuthor', {
        author: entry.actor,
        text: entry.preview,
      });
    }
  }

  let lead: FeedLeadSpec;
  if (entry.hidden) {
    lead = HIDDEN_LEAD;
  } else if (entry.kind === 'task') {
    if (entry.task?.agentCall !== undefined && entry.actorMemberId !== undefined) {
      lead = {kind: 'member', directory, memberId: entry.actorMemberId};
    } else if (entry.task !== undefined && approvalOpensOnCard(entry.task)) {
      lead = {kind: 'tile', icon: 'expression', tone: 'neutral'};
    } else {
      lead = {
        kind: 'tile',
        icon: 'approval',
        tone: entry.task?.pending === false ? 'neutral' : 'warn',
      };
    }
  } else if (groupDm && !(company?.peopleIds.length === 1)) {
    const otherIds = company !== null && company.peopleIds.length > 0 ? company.peopleIds : (channel?.memberIds ?? []).filter(
      id => idKey(id) !== idKey(selfMemberId),
    );
    lead = {
      kind: 'group',
      directory,
      memberIds: otherIds.slice(0, 2),
      fallbackInitials: dmNames.slice(0, 2).map(firstInitial),
    };
  } else if (entry.kind === 'dm') {
    const face = channel ? dmFace(channel, directory, selfMemberId) : null;
    if (face !== null) {
      lead = {kind: 'member', directory, memberId: face.id};
    } else if (company === null && !isMine && entry.actorMemberId !== undefined) {
      lead = {kind: 'member', directory, memberId: entry.actorMemberId};
    } else {
      lead = {
        kind: 'fallback',
        isAgent: entry.actorIsAgent,
        initial: firstInitial(title),
      };
    }
  } else if (entry.actorMemberId !== undefined) {
    lead = {kind: 'member', directory, memberId: entry.actorMemberId};
  } else {
    lead = {
      kind: 'fallback',
      isAgent: entry.actorIsAgent,
      initial: firstInitial(entry.actor),
    };
  }

  const badge: FeedBadgeKind | undefined =
    entry.kind === 'mention'
      ? 'mention'
      : entry.kind === 'reply'
        ? 'reply'
        : entry.kind === 'thread'
          ? 'thread'
          : undefined;

  // 낭독의 표식은 제목이 부르는 이름의 것이다: 사람의 이름 앞에 마지막으로 쓴 에이전트의 표식이 붙지 않는다(#8126).
  const named = dm && channel ? dmCounterpart(channel, directory, selfMemberId) : null;
  const rowIsAgent =
    named !== null
      ? named.kind === 'agent'
      : dm && company !== null
        ? company.peopleIds.length === 0
        : entry.actorIsAgent;
  const spokenActor = rowIsAgent
    ? formatMessage('inbox.row.agentActorAria', {name: title})
    : seated !== null && channel
      ? labelSpoken(formatMessage, channelLabelParts(formatMessage, channel, directory, selfMemberId), directory, title)
      : title;

  // 폰은 서버 · 대체 경로 모두 줄별 안 읽은 수 알약을 쓰지 않으므로(Q7 가 · AC5) 낭독도 점과 일치시킨다.
  // 에이전트 줄은 낭독에 에이전트 표식을 실어 사람과 구분한다(#7512).
  const accessibilityLabel = entryAriaLabel(
    formatMessage,
    {...entry, actor: spokenActor, preview, unreadCount: 0},
    source,
  );

  return {
    title,
    ...(seated !== null && channel ? {together: {channelId: channel.id, agentIds: seated.map(agent => agent.id)}} : {}),
    source,
    time: entry.timeLabel,
    preview,
    previewLines: 1,
    lead,
    badge,
    unread: entry.unread,
    chevron: false,
    accessibilityLabel,
  };
}

export function teamMemoryNoticeRowView(input: {
  notice: TeamMemoryAdminNotice;
  agentName?: string;
  /** `agentName`이 실제 에이전트 멤버인지. 실제 에이전트일 때만 낭독에 에이전트 표식을 붙인다(#7512). */
  agentIsAgent?: boolean;
  nowMs: number;
  formatMessage: FormatMessage;
}): FeedRowPresentation {
  const {notice, agentName, agentIsAgent, nowMs, formatMessage} = input;
  const unread = notice.readAtMs === null;
  const trimmedAgentName = agentName?.trim() ?? '';
  const usesAgentName =
    notice.kind === 'teammate_call_enabled' && trimmedAgentName !== '';
  const title = usesAgentName
    ? trimmedAgentName
    : formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.sender);
  // 묶음(처리할 일 · 끝난 일) 안의 줄이므로 출처에는 종류만 남긴다(R10 · R11 · #7512).
  const source = formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.title);
  const preview =
    notice.kind === 'teammate_call_enabled'
      ? formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.teammateCallPreview)
      : formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.rolloutPreview);
  const time = relativeLabel(formatMessage, notice.createdAtMs, nowMs);
  const spokenActor =
    usesAgentName && agentIsAgent !== false
      ? formatMessage('inbox.row.agentActorAria', {name: title})
      : title;
  const accessibilityLabel = formatMessage('inbox.mailbox.ariaLabel', {
    unread: unread ? 'one' : 'none',
    count: 0,
    showKind: 'no',
    kind: '',
    source,
    actor: spokenActor,
    time,
    preview,
  });

  return {
    title,
    source,
    time,
    preview,
    previewLines: 2,
    lead: {kind: 'tile', icon: 'teamMemory', tone: 'agent'},
    unread,
    chevron: true,
    accessibilityLabel,
  };
}

function approvalDecisionLabel(
  item: FeedItem,
  formatMessage: FormatMessage,
): string | null {
  if (item.kind !== 'approval' || item.pending) return null;
  switch (item.approvalStatus) {
    case 'approved':
      return formatMessage('inbox.row.decisionApproved');
    case 'rejected':
      return formatMessage('inbox.row.decisionRejected');
    case 'expired':
      return formatMessage('inbox.row.decisionExpired');
    case 'cancelled':
      return formatMessage('inbox.row.decisionCancelled');
    default:
      return item.outcome;
  }
}

function approvalExecutionLabel(item: FeedItem): string | null {
  if (
    item.kind !== 'approval' ||
    item.pending ||
    item.approvalStatus !== 'approved'
  ) {
    return null;
  }
  return item.outcome;
}

function runBadgeFor(item: FeedItem): FeedBadgeKind {
  if (item.pending) {
    return item.outcomeTone === 'warn' ? 'warn' : 'running';
  }
  switch (item.outcomeTone) {
    case 'ok':
      return 'done';
    case 'danger':
      return 'failed';
    case 'warn':
      return 'warn';
    case 'muted':
      return 'cancelled';
  }
}

export function feedItemRowView(input: {
  item: FeedItem;
  formatMessage: FormatMessage;
  directory: Directory;
}): FeedRowPresentation {
  const {item, formatMessage, directory} = input;
  const title = item.actor;

  let source: string;
  let lead: FeedLeadSpec;
  let badge: FeedBadgeKind | undefined;
  let preview: string;
  let previewOutcome: FeedPreviewOutcome | undefined;

  if (item.kind === 'approval') {
    const expressionSet = approvalOpensOnCard(item);
    const hasPlace = item.channelLabel.trim() !== '';
    source = hasPlace
      ? formatMessage(
          expressionSet ? 'inbox.row.sourceExpressionSet' : 'inbox.row.sourceApproval',
          {channel: feedChannelSource({fallbackChannelName: item.channelLabel, formatMessage})},
        )
      : formatMessage(
          expressionSet
            ? 'inbox.row.sourceExpressionSetUnknown'
            : 'inbox.row.sourceApprovalUnknown',
        );
    lead = expressionSet
      ? {kind: 'tile', icon: 'expression', tone: 'neutral'}
      : {kind: 'tile', icon: 'approval', tone: item.pending ? 'warn' : 'neutral'};
    if (item.hidden) lead = HIDDEN_LEAD;
    const basePreview = item.detail ? `${item.predicate} · ${item.detail}` : item.predicate;
    if (!item.pending) {
      const decision = approvalDecisionLabel(item, formatMessage);
      const execution = approvalExecutionLabel(item);
      // 결정 결과(승인함 · 거부함 · 만료됨 · 취소됨)를 실행 상태 · 요청보다 먼저 세워
      // 한 줄 줄임표에서도 결과를 바로 읽을 수 있게 한다(#7512).
      preview = [decision, execution, basePreview].filter(Boolean).join(' · ');
    } else {
      preview = item.outcome ? [basePreview, item.outcome].filter(Boolean).join(' → ') : basePreview;
    }
  } else if (item.kind === 'run') {
    source = formatMessage('inbox.row.sourceAgent', {
      channel: feedChannelSource({fallbackChannelName: item.channelLabel, formatMessage}),
    });
    lead =
      item.actorMemberId !== undefined
        ? {kind: 'member', directory, memberId: item.actorMemberId}
        : {kind: 'fallback', isAgent: true, initial: firstInitial(title)};
    badge = runBadgeFor(item);
    const basePreview = item.detail ? `${item.predicate} · ${item.detail}` : item.predicate;
    if (item.outcome !== null) {
      // 작업 결과(완료 · 실패 · 취소 · 응답 없음 등)를 미리보기 맨 앞에 두고 색으로 구분해
      // 작은 폭(375pt)과 큰 글자(AX5) 줄임표에서도 결과가 잘리지 않게 한다(#7512).
      preview = `${item.outcome} · ${basePreview}`;
      previewOutcome = {label: item.outcome, tone: item.outcomeTone};
    } else {
      preview = basePreview;
    }
  } else {
    source = feedChannelSource({fallbackChannelName: item.channelLabel, formatMessage});
    lead = item.hidden
      ? HIDDEN_LEAD
      : item.actorMemberId !== undefined
        ? {kind: 'member', directory, memberId: item.actorMemberId}
        : {kind: 'fallback', isAgent: item.actorIsAgent, initial: firstInitial(title)};
    badge = 'mention';
    preview = item.detail ?? item.predicate;
  }

  const unread = item.kind === 'mention' || item.pending;
  const spokenTitle =
    item.actorIsAgent || item.kind === 'run'
      ? formatMessage('inbox.row.agentActorAria', {name: title})
      : title;
  const decision = approvalDecisionLabel(item, formatMessage);
  const execution = approvalExecutionLabel(item);
  const executionAria =
    execution !== null
      ? formatMessage('inbox.row.executionStatusAria', {status: execution})
      : null;
  const spokenParts =
    item.kind === 'approval' && !item.pending
      ? [
          decision,
          `${spokenTitle} ${item.predicate}`,
          executionAria,
          item.channelLabel,
          item.reason,
        ]
      : item.kind === 'run' && item.outcome !== null
        ? [
            item.outcome,
            `${spokenTitle} ${item.predicate}`,
            item.detail ?? null,
            item.channelLabel,
            item.reason,
          ]
        : [
            `${spokenTitle} ${item.predicate}`,
            item.outcome,
            item.channelLabel,
            item.reason,
          ];
  const accessibilityLabel = spokenParts
    .flatMap(part => part?.trim() || [])
    .join('. ');

  return {
    title,
    source,
    time: item.timeLabel,
    preview: preview || NO_WORDS,
    previewOutcome,
    previewLines: 1,
    lead,
    badge,
    unread,
    chevron: false,
    accessibilityLabel,
  };
}
