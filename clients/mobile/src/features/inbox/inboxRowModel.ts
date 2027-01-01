import type {AgentInviteNotice} from '@momo/core/features/hostedAgents/inviteNotices';
import {
  entryAriaLabel,
  type MailboxEntry,
} from '@momo/core/features/inbox/mailbox';
import {
  actorToken,
  approvalOpensOnCard,
  relativeLabel,
  type ActorNames,
  type FeedItem,
} from '@momo/core/features/inbox/model';
import type {TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {dmRowSource, dmRowWords} from '@momo/core/features/inbox/agentTalks';
import {mailboxSource, mailboxSourceLine, type MailboxPlace} from '@momo/core/features/inbox/source';
import {
  AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS,
  AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS,
} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {
  channelLabelParts,
  groupDmFaces,
  isGroupDm,
  dmCompany,
  dmCounterpart,
  dmFace,
  idKey,
  memberFor,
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

/** 가린 글의 줄은 얼굴 자리에 표시(깃발 · 금지 표시)가 선다(ADR-0241 D5). 이름과 말은 `maskInbox`가 이미 비웠다. */
export const hiddenLead = (mark: 'blocked' | undefined): FeedLeadSpec =>
  mark === 'blocked' ? {kind: 'tile', icon: 'blocked', tone: 'danger'} : {kind: 'tile', icon: 'hidden', tone: 'neutral'};

function firstInitial(text: string): string {
  const trimmed = text.trim();
  if (trimmed === '') return '';
  return Array.from(trimmed)[0] ?? '';
}

function isGroupDmEntry(entry: MailboxEntry, channel: Channel | undefined): boolean {
  return entry.kind === 'dm' && channel !== undefined && isGroupDm(channel);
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
  const isMine =
    entry.actorMemberId !== undefined && uuidEq(entry.actorMemberId, selfMemberId);
  const groupDm = isGroupDmEntry(entry, channel);
  const dmNames =
    entry.source.kind === 'place' && entry.source.place.kind === 'dm'
      ? entry.source.place.names
      : [];
  const company = channel ? dmCompany(channel, directory, selfMemberId) : null;

  // DM의 이름 · 낭독 · 누가 쓴 글인지는 웹과 같은 코어 함수가 정한다(#7511 AC3, #8126).
  const words = dm ? dmRowWords({entry, channel, directory, selfMemberId, formatMessage}) : null;
  const group = dm && groupDm && channel?.isGroup === true ? channel : null;
  const title = group ? channelLabelParts(formatMessage, group, directory, selfMemberId).text : words?.title ?? entry.actor;

  let source: string;
  if (dm) {
    source = dmRowSource(formatMessage, entry.requester);
  } else if (entry.kind === 'task') {
    const hasPlace = channel !== undefined || entry.channelLabel.trim() !== '';
    const expressionSet = entry.task !== undefined && approvalOpensOnCard(entry.task);
    const agentCallPlace = entry.hidden ? undefined : entry.task?.agentCall?.place;
    if (agentCallPlace !== undefined) {
      source = [formatMessage('timeline.ask.needsReply'), agentCallPlace].filter(Boolean).join(' · ');
    } else if (hasPlace) {
      const place = feedChannelSource({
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

  const preview = words === null ? entry.preview : words.preview;

  let lead: FeedLeadSpec;
  if (entry.hidden) {
    lead = hiddenLead(entry.hiddenMark);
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
  } else if (group) {
    const ids = groupDmFaces(group, directory, selfMemberId).map(face => face.id);
    lead = ids.length === 1
      ? {kind: 'member', directory, memberId: ids[0]!}
      : {kind: 'group', directory, memberIds: ids};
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
  const spokenActor = group ? title : rowIsAgent
    ? formatMessage('inbox.row.agentActorAria', {name: title})
    : (words?.spoken ?? title);

  // 폰은 서버 · 대체 경로 모두 줄별 안 읽은 수 알약을 쓰지 않으므로(Q7 가 · AC5) 낭독도 점과 일치시킨다.
  // 에이전트 줄은 낭독에 에이전트 표식을 실어 사람과 구분한다(#7512).
  const accessibilityLabel = entryAriaLabel(
    formatMessage,
    {...entry, actor: spokenActor, preview, unreadCount: 0},
    source,
  );

  return {
    title,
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
  const usesAgentName = trimmedAgentName !== '';
  const title = usesAgentName
    ? trimmedAgentName
    : formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.sender);
  // 묶음(처리할 일 · 끝난 일) 안의 줄이므로 출처에는 종류만 남긴다(R10 · R11 · #7512).
  const source = notice.kind === 'agent_default_reading' ? formatMessage('memoryGrantsAdmin.page.title') : formatMessage(AGENT_TEAM_MEMORY_GRANT_SCREEN_KEYS.title);
  const preview = notice.kind === 'teammate_call_enabled'
    ? formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.teammateCallPreview)
    : notice.summaryLine;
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

/** 승인한 뒤의 실행 상태. 실행 소식이 없으면 코어가 결정(「승인함」)까지만 말하므로, 같은 말을 두 번 세우지 않는다. */
function approvalExecutionLabel(item: FeedItem, formatMessage: FormatMessage): string | null {
  if (
    item.kind !== 'approval' ||
    item.pending ||
    item.approvalStatus !== 'approved' ||
    item.outcome === approvalDecisionLabel(item, formatMessage)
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
  /** 줄이 온 대화. DM이면 이름 앞에 #을 붙이지 않고 「DM」이라고 한다(#8126). */
  channel?: Channel;
}): FeedRowPresentation {
  const {item, formatMessage, directory, channel} = input;
  const title = item.actor;
  const place = feedChannelSource({channel, fallbackChannelName: item.channelLabel, formatMessage});

  let source: string;
  let lead: FeedLeadSpec;
  let badge: FeedBadgeKind | undefined;
  let preview: string;
  let previewOutcome: FeedPreviewOutcome | undefined;

  if (item.kind === 'approval') {
    const expressionSet = approvalOpensOnCard(item);
    const agentCallPlace = item.hidden ? undefined : item.agentCall?.place;
    const hasPlace = item.channelLabel.trim() !== '';
    source =
      agentCallPlace !== undefined
        ? [formatMessage('timeline.ask.needsReply'), agentCallPlace].filter(Boolean).join(' · ')
        : hasPlace
          ? formatMessage(
              expressionSet ? 'inbox.row.sourceExpressionSet' : 'inbox.row.sourceApproval',
              {channel: place},
            )
          : formatMessage(
              expressionSet
                ? 'inbox.row.sourceExpressionSetUnknown'
                : 'inbox.row.sourceApprovalUnknown',
            );
    lead =
      !item.hidden && item.agentCall !== undefined && item.actorMemberId !== undefined
        ? {kind: 'member', directory, memberId: item.actorMemberId}
        : expressionSet
          ? {kind: 'tile', icon: 'expression', tone: 'neutral'}
          : {kind: 'tile', icon: 'approval', tone: item.pending ? 'warn' : 'neutral'};
    if (item.hidden) lead = hiddenLead(item.hiddenMark);
    const basePreview = item.detail ? `${item.predicate} · ${item.detail}` : item.predicate;
    if (!item.pending) {
      const decision = approvalDecisionLabel(item, formatMessage);
      const execution = approvalExecutionLabel(item, formatMessage);
      // 결정 결과(승인함 · 거부함 · 만료됨 · 취소됨)를 실행 상태 · 요청보다 먼저 세워
      // 한 줄 줄임표에서도 결과를 바로 읽을 수 있게 한다(#7512).
      preview = [decision, execution, basePreview].filter(Boolean).join(' · ');
    } else {
      preview = item.outcome ? [basePreview, item.outcome].filter(Boolean).join(' → ') : basePreview;
    }
  } else if (item.kind === 'run') {
    source = formatMessage('inbox.row.sourceAgent', {channel: place});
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
    source = place;
    lead = item.hidden
      ? hiddenLead(item.hiddenMark)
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
  const execution = approvalExecutionLabel(item, formatMessage);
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

/** 초대를 받고 들어온 에이전트 줄(#8079 · #8126). 웹 `InboxRoute.tsx`와 같은 말과 출처를 쓴다. */
export function agentArrivalRowView(input: {
  notice: AgentInviteNotice;
  formatMessage: FormatMessage;
  directory: Directory;
  actorFor: (memberId: string) => ActorNames;
  placeFor: (channelId: string) => MailboxPlace;
  nowMs: number;
}): FeedRowPresentation {
  const {notice, formatMessage, directory, actorFor, placeFor, nowMs} = input;
  const title = actorToken(actorFor(notice.agentMemberId));
  const source = mailboxSourceLine(
    mailboxSource('mention', placeFor(notice.channelId), false),
    formatMessage,
  );
  const time = relativeLabel(formatMessage, notice.createdAtMs, nowMs);
  const preview = formatMessage('hostedAgents.invite.enteredNotice');
  const unread = !notice.read;
  const member = memberFor(directory, notice.agentMemberId);
  const lead: FeedLeadSpec =
    member !== null
      ? {kind: 'member', directory, memberId: notice.agentMemberId}
      : {kind: 'fallback', isAgent: true, initial: firstInitial(title)};
  const spokenActor = formatMessage('inbox.row.agentActorAria', {name: title});
  const accessibilityLabel = formatMessage('inbox.mailbox.ariaLabel', {
    unread: unread ? 'one' : 'none',
    count: unread ? 1 : 0,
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
    previewLines: 1,
    lead,
    unread,
    chevron: false,
    accessibilityLabel,
  };
}
