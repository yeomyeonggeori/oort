import {ConsentTask} from '../features/aiConsent/TeamConsent';
import {useConsent} from '../features/aiConsent/ConsentProvider';
import {isCurrentSession, sessionStamp} from '@momo/core/lib/sessionStamp';
import {decideHostedAgentSeat} from '@momo/core/features/hostedAgents/api';
import {projectQueryKeys} from '@momo/core/features/projects/api';
import {seatWords, type HostedSeatInboxRow} from '@momo/core/features/inbox/serverInbox';
import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {ServerWorkArrival, TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {idKey, memberFor, type Directory} from '@momo/core/features/workspace/directory';
import {uuidEq, type Channel} from '@momo/core/lib/api';
import {
  isSurfaceProvided,
  serverSurface,
  type SurfaceId,
} from '@momo/core/features/capabilities/serverSurfaces';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {
  filterMailbox,
  mailboxFilterLabelKey,
  type MailboxEntry,
} from '@momo/core/features/inbox/mailbox';
import {approvalRowControl} from '@momo/core/features/approvals/canDecide';
import {
  agentsFeedPartial,
  availableInboxFilters,
  filterLabelKey,
  parseFilter,
  relativeLabel,
  type FeedItem,
  type InboxFilter,
} from '@momo/core/features/inbox/model';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {focusManager, useIsMutating, useMutation, useQueryClient} from '@tanstack/react-query';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  FlatList,
  Image,
  Keyboard,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
  type RefreshControlProps,
} from 'react-native';
import {
  BAR_CONTROL_MAX_SCALE,
  ErrorState,
  LoadingState,
  NoticeBlock,
  OutlineButton,
  PrimaryButton,
  Screen,
  Sentence,
} from '../design/atoms';
import {
  FeedChip,
  FeedChipRow,
  FeedListRow,
  FeedSectionHeader,
  FeedWell,
} from '../design/feedRowParts';
import {GroupLabel} from '../design/sheetParts';
import {CONV_ICONS, SHELL_ICONS} from '../design/icons';
import {formatRenotifyClockLabel} from '@momo/core/features/timeline/mentionRenotify';
import {useLocaleService} from '../i18n/useLocaleService';
import {PULL_FILL, usePullRefresh, withPullScroll, type PullScrollProps} from '../design/refresh';
import {TopBandSpacer, useReportHeaderHeight} from '../design/topBandInset';
import {
  FEED_ROW,
  font,
  line,
  SAFE_GUTTER,
  SHEET,
  space,
  TOUCH_TARGET,
  type Palette,
} from '../design/tokens';
import {useStyles} from '../design/theme';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {InboxAsk} from '../features/inbox/InboxAsk';
import {useDecisionGuard} from '../features/inbox/useDecisionGuard';
import {SET_ID} from '../features/expressions/setWords';
import {
  ApprovalDecision,
  decisionReceiptCopy,
} from '../features/inbox/ApprovalDecision';
import {
  findAgentArrivalLineBounded,
  mergeWithAgentArrivals,
  visibleAgentArrivals,
  type AgentInviteNotice,
} from '@momo/core/features/hostedAgents/inviteNotices';
import {
  agentArrivalRowView,
  feedItemRowView,
  hiddenLead,
  mailboxRowView,
  teamMemoryNoticeRowView,
} from '../features/inbox/inboxRowModel';
import {
  inboxChipCount,
  inboxTabsFor,
  isMailboxViewTab,
  keepPlaces,
  partitionMessagesByDay,
  partitionTodoItems,
  withAskRecords,
  type AskRecord,
  sliceDoneTodoItems,
  todoCountOf,
  todosAbove,
  TODO_ALL_PREVIEW_CAP,
  TODO_DONE_PAGE_SIZE,
  type InboxTab,
  type InboxTodoEntry,
  type MailboxView,
} from '../features/inbox/inboxSections';
import {hasAccessibleSignalChannel} from '@momo/core/features/inbox/signalInbox';
import {
  claimSignalHandoff,
  resumeSignalAutomation,
} from '@momo/core/features/inbox/signalInboxApi';
import {
  canActOnSignalAddress,
  signalRowView,
  useInboxSignals,
  type InboxSignalItem,
  type MobileInboxSignalHandlers,
} from '../features/inbox/inboxSignalModel';
import {ShellConnectionStrip} from '../features/connection/ShellConnectionStrip';
import {useConnectionGates} from '../features/connection/useConnectionGates';
import {APPROVAL_OFFLINE_KEY, useOnline} from '../features/inbox/useOnline';
import {agentDefaultAsk} from '@momo/core/features/inbox/needsMe';
import {AgentDefaultAsk, useAgentAsk} from '../features/memory/AgentDefaultAsk';
import {usePhoneNeedsMe} from '../features/inbox/useNeedsMe';
import {useWorkArrivals} from '../features/inbox/useWorkArrivals';
import {useWorkConfirmations} from '../features/inbox/useWorkConfirmations';
import {WorkArrivalRow} from '../features/inbox/WorkArrivalRow';
import {WorkConfirmRow} from '../features/inbox/WorkConfirmRow';
import {
  useInvalidateMailbox,
  useMailbox,
  useMarkInboxItemRead,
  useMarkTeamMemoryNoticeRead,
  type MentionRenotifyMailboxView,
} from '../features/inbox/useMailbox';
import {
  canShowTeamMemoryNoticeEntry,
  filterVisibleTeamMemoryNotices,
} from '../features/memory/agentGrantsPhoneModel';
import {useChannels, useDirectory} from '../features/workspace/queries';
import {useMaskedMailbox} from '../features/moderation/maskInbox';
import {ReportsDesk} from '../features/moderation/ReportsDesk';
import {useOpenReports} from '../features/moderation/useOpenReports';
import {seeProject} from '../features/workItems/useProjectSeen';
import {useNow} from '../lib/useNow';
import {
  useAgentArrivals,
  useInvalidateInviteNotices,
  useReadInviteNotices,
} from '../features/hostedAgents/useInviteNotices';
import {
  useAgentFeed,
  useFeedContext,
  useInvalidateApprovals,
  useInvalidateInboxLedgers,
  useMarkRead,
  useMentions,
  useNeedsAction,
  useSettledApprovals,
  type Feed,
} from '../features/inbox/useInbox';
import {PauseBanner} from '../features/profile/PauseBanner';
import {haptics} from '../lib/haptics';
import {useTabBarClearance} from '../shell/ShellChrome';
import {useSession} from '../session/useSession';

// =============================================================================
// 인박스 — "무엇이 나를 기다리는가" (P1-A · IFS-2 · #7512).
//
// 한 목록에서 처리할 일(승인 · 팀 기억 알림 · #7471 신호)을 맨 위 바탕 묶음에 모으고,
// 메시지는 「오늘」과 「어제 · 이전」 날짜 묶음으로 읽는다.
// 칩 8개는 전체 → 안 읽음 → 처리할 일 → 멘션 → DM → 스레드 → 답글 → 에이전트 순이고,
// 「결정 대기」 칩은 따로 남지 않는다.
// =============================================================================

const PANEL_SURFACE: Record<InboxFilter, SurfaceId | null> = {
  'needs-action': 'approvals',
  mentions: null,
  agents: 'agentRunHistory',
};

/** 제목만으로 다 말한 칩에는 작은 글이 없다. */
interface EmptyKeys {headlineKey: PlainMessageKey; detailKey?: PlainMessageKey}
const EMPTY_KEYS: Record<InboxFilter, EmptyKeys> = {
  'needs-action': {
    headlineKey: 'inbox.empty.taskHeadline',
  },
  mentions: {
    headlineKey: 'inbox.empty.mentionComposedHeadline',
    detailKey: 'inbox.empty.phoneMentionDetail',
  },
  agents: {
    headlineKey: 'inbox.empty.phoneAgentHeadline',
    detailKey: 'inbox.empty.phoneAgentDetail',
  },
};

function tabLabelKey(tab: InboxTab): PlainMessageKey {
  if (tab === 'needs-action') return 'inbox.mailbox.filterTask';
  if (tab === 'reports') return 'moderation.desk.tab';
  return isMailboxViewTab(tab) ? mailboxFilterLabelKey(tab) : filterLabelKey(tab);
}

function mailboxEmptyKeys(
  view: MailboxView,
  source: string,
): EmptyKeys {
  switch (view) {
    case 'all':
      return {
        headlineKey: 'inbox.empty.allHeadline',
      };
    case 'unread':
      return {
        headlineKey: 'inbox.empty.unreadHeadline',
        detailKey:
          source === 'server'
            ? 'inbox.empty.unreadServerDetail'
            : 'inbox.empty.unreadComposedDetail',
      };
    case 'reply':
      return {
        headlineKey: 'inbox.empty.replyHeadline',
        detailKey: 'inbox.empty.replyDetail',
      };
    case 'dm':
      return {
        headlineKey: 'inbox.empty.dmHeadline',
        detailKey: 'inbox.empty.dmDetail',
      };
    case 'thread':
      return {
        headlineKey: 'inbox.empty.threadServerHeadline',
        detailKey: 'inbox.empty.threadServerDetail',
      };
  }
}

type MailboxListBlock =
  | {
      kind: 'todo-well';
      key: string;
      totalCount: number;
      items: readonly InboxTodoEntry[];
      showSeeAll: boolean;
    }
  | {kind: 'memory-reading'; key: string; notice: TeamMemoryAdminNotice}
  | {kind: 'quiet-messages'; key: string}
  | {kind: 'day-header'; key: string; section: 'today' | 'earlier'; label: string}
  | {kind: 'message'; key: string; entry: MailboxEntry}
  | {kind: 'agent-arrival'; key: string; notice: AgentInviteNotice};

type TodoTabBlock =
  | {
      kind: 'active';
      key: string;
      items: readonly InboxTodoEntry[];
    }
  | {
      kind: 'done';
      key: string;
      items: readonly InboxTodoEntry[];
      totalCount: number;
      hasMore: boolean;
    };

function SeatTodo({row, directory, above, blocked, onResult, onExpand}: {
  onExpand?: () => void;
  row: HostedSeatInboxRow;
  directory: Directory;
  above: string;
  blocked: boolean;
  onResult: (text: string, settled: boolean) => boolean;
}) {
  const {workspaceId, member} = useSession();
  const client = useQueryClient();
  const t = useFormatMessage();
  const [reviewing, setReviewing] = useState(false);
  const guard = useDecisionGuard([above, reviewing, blocked].join('|'));
  const styles = useStyles(buildStyles);
  const account = sessionStamp();
  const mutationKey = ['seat-decision', account.epoch, workspaceId, member.id, row.seatRequestId];
  const sending = useIsMutating({mutationKey}) > 0;
  const decision = useMutation({
    mutationKey, retry: false, networkMode: 'always',
    mutationFn: (approve: boolean) => decideHostedAgentSeat(workspaceId, row, approve),
    onSuccess: async key => {
      if (!isCurrentSession(account) || !onResult(t(key), key === 'hostedAgents.entry.statusApproved' || key === 'hostedAgents.entry.statusDeclined')) return;
      await Promise.all([
        client.invalidateQueries({queryKey: projectQueryKeys.confirmations(workspaceId)}),
        client.invalidateQueries({queryKey: ['inbox', workspaceId]}),
      ]);
    },
  });
  const {owner, asks, channel, agent, read, callers, risk} = seatWords(row, t);
  return (
    <InboxAsk testID={`seat-row-${row.seatRequestId}`} directory={directory} viewer={member.id}
      actorId={row.requester.memberId} actor={owner} source={channel} question={asks} value={read}
      details={[agent, callers, risk].filter(Boolean).join(' · ')} time={relativeLabel(t, row.requestedAtMs, Date.now())}
      review onAsking={setReviewing} blocked={blocked} onExpand={onExpand}
      actions={(
        <View style={styles.signalActions} onLayout={guard.onLayout} onTouchStart={guard.onTouchStart}>
          {[false, true].map(approve => {
            const Action = approve ? PrimaryButton : OutlineButton;
            const disabled = blocked || sending || (approve && !row.read);
            return (
              <Action key={String(approve)} testID={`seat-${approve ? 'approve' : 'reject'}-${row.seatRequestId}`}
                label={t(approve ? 'timeline.approval.approve' : 'timeline.approval.reject')}
                accessibilityLabel={t(approve ? 'inbox.approval.approveSubject' : 'inbox.approval.rejectSubject', {subject: `${agent} · ${channel}`})}
                busyLabel={t('common.state.sending')} busy={sending && decision.variables === approve}
                disabled={disabled}
                onPress={() => {
                  if (guard.ready() && !disabled && !client.isMutating({mutationKey}) && isCurrentSession(account)) decision.mutate(approve);
                }}
              />
            );
          })}
        </View>
      )}
    />
  );
}

export default function InboxScreen({
  active = true,
  visible = active,
  onOpenConversation,
  onOpenTeamMemoryGrants,
  onOpenWorkItem,
  onOpenMyWork,
  signals,
  initialTab = 'all',
  reportsAsked = 0,
  initialConfirmApprovalId,
}: {
  active?: boolean;
  /** 인박스가 앞에 있고 그 위에 다른 화면이 서 있지 않다. 온 업무의 줄은 보이는 동안만 자리를 지킨다. */
  visible?: boolean;
  onOpenConversation: (
    channelId: string,
    title: string,
    anchor?: {messageId: string; seq?: number | null; origin?: 'renotify'},
  ) => void;
  /** 팀 기억 관리자 알림 줄을 눌렀을 때 허용 목록 페이지를 연다(#7411). */
  onOpenTeamMemoryGrants?: (fromAsk?: boolean) => void;
  onOpenWorkItem?: (number: number) => void;
  onOpenMyWork?: () => void;
  /** #7471 신호 줄 단일 연결점(미지정 시 `useInboxSignals()`를 읽는다). */
  signals?: readonly InboxSignalItem[];
  /** 캡처 하네스 · 시험용 초기 칩 선택. 앱 기본값은 `'all'`. */
  initialTab?: InboxTab;
  /** 신고 알림을 누를 때마다 오른다(`NavState.reportsAsked`). 오르면 「신고」를 연다. */
  reportsAsked?: number;
  /** 캡처 하네스 전용: 승인 확인 단계가 열린 장면을 촬영할 때만 사용한다. */
  initialConfirmApprovalId?: string;
}): React.JSX.Element {
  const clearance = useTabBarClearance();
  const {height: windowHeight, width: windowWidth} = useWindowDimensions();
  const styles = useStyles(buildStyles);
  const {member, workspaceId} = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const channelsQuery = useChannels(workspaceId);
  const allChannels = useMemo(
    () => [...channelsQuery.groups.channels, ...channelsQuery.groups.dms],
    [channelsQuery.groups],
  );
  const viewerMember = memberFor(directoryQuery.directory, member.id);
  const viewerRole = viewerMember?.role;
  const viewerMemberKind =
    member.kind === 'human' ? viewerMember?.kind : member.kind;
  const rosterReady = !directoryQuery.isPending && !directoryQuery.isError;
  const rosterError = directoryQuery.error;
  const channelsReady = !channelsQuery.isPending && !channelsQuery.isError;
  const accessibleChannels = useMemo(
    () => channelsQuery.data ?? [],
    [channelsQuery.data],
  );
  const canManageSignalAddress = canActOnSignalAddress(viewerRole, {
    memberKind: viewerMemberKind,
    hasChannelAccess: channelsReady,
    rosterReady,
    rosterError,
  });
  const nowMs = useNow();

  const availableFilters = useMemo(
    () => availableInboxFilters(surface => isSurfaceProvided(surface)),
    [],
  );
  const [picked, setTab] = useState<InboxTab>(initialTab);
  const reports = useOpenReports();
  // 처리함을 볼 수 없게 되면(권한이 내려갔다) 「전체」로 돌아온다. 아직 모르는 동안에는 그대로 둔다.
  const tab: InboxTab = picked === 'reports' && reports.desk === 'none' ? 'all' : picked;
  const deskOpen = tab === 'reports';
  useEffect(() => {
    if (reportsAsked > 0) setTab('reports');
  }, [reportsAsked]);
  const [doneVisibleLimit, setDoneVisibleLimit] = useState(TODO_DONE_PAGE_SIZE);
  const mailboxListRef = useRef<FlatList<MailboxListBlock>>(null);
  const todoListRef = useRef<FlatList<TodoTabBlock>>(null);
  const scrollOffsetRef = useRef(0);
  const confirmScrollOffsetsRef = useRef<Map<string, number>>(new Map());
  useEffect(() => {
    scrollOffsetRef.current = 0;
    confirmScrollOffsetsRef.current.clear();
    if (tab !== 'needs-action') {
      setDoneVisibleLimit(TODO_DONE_PAGE_SIZE);
    }
  }, [tab]);
  // 처리함도 승인 · 멘션 · 에이전트의 원장이 아니다. 메일함은 「답글」 칩이 서 있게 받아 둔다.
  const mailboxActive = deskOpen || isMailboxViewTab(tab);
  const filter: InboxFilter = deskOpen || isMailboxViewTab(tab)
    ? parseFilter(null, availableFilters)
    : tab;
  const approvals = serverSurface('approvals');
  const approvalsProvided = isSurfaceProvided('approvals');
  const runHistoryMissing = agentsFeedPartial(surface =>
    isSurfaceProvided(surface),
  );
  const runHistory = serverSurface('agentRunHistory');

  const online = useOnline();
  const connectionGates = useConnectionGates();
  const canReachServer = online && connectionGates.canSend;
  const locale = useLocaleService();
  const formatMessage = useFormatMessage();
  const needsMe = usePhoneNeedsMe();
  const confirmations = useWorkConfirmations(visible);
  const refetchConfirmations = confirmations.refetch;
  // 내 확인 차례와 나에게 온 업무는 할 일이 섞이는 칩에 선다.
  const workHere = tab === 'all' || tab === 'unread' || tab === 'needs-action';
  const arrivals = useWorkArrivals(confirmations.arrivals, confirmations.readAt, visible && workHere);

  const needsAction = useNeedsAction(approvalsProvided);
  const settledApprovals = useSettledApprovals(
    !mailboxActive &&
      filter === 'needs-action' &&
      approvalsProvided &&
      !needsAction.isLoading &&
      !needsAction.absent &&
      !needsAction.error,
  );
  const mentions = useMentions(!mailboxActive && filter === 'mentions');
  const agentFeed = useAgentFeed(!mailboxActive && filter === 'agents', member.id);
  const mailbox = useMaskedMailbox(
    useMailbox(
      mailboxActive || filter === 'needs-action' || filter === 'mentions',
      isMailboxViewTab(tab) ? tab : filter === 'mentions' ? 'mention' : 'all',
      tab,
      active,
      visible,
    ),
  );
  const feedContext = useFeedContext();
  const agentArrivals = useAgentArrivals();
  const readInviteNotices = useReadInviteNotices();
  const refreshInviteNotices = useInvalidateInviteNotices();
  const signalHandlers = useMemo<MobileInboxSignalHandlers>(
    () => ({
      onClaim: item => {
        void claimSignalHandoff(workspaceId, item.signalId)
          .then(() => {
            void mailbox.refetch();
            void refetchConfirmations();
            onOpenConversation(item.channelId, item.messageId);
          })
          .catch(() => {});
      },
      onOpen: item => {
        onOpenConversation(item.channelId, item.messageId);
      },
      onOpenPr: item => {
        if (item.prUrl) {
          void Linking.openURL(item.prUrl).catch(() => {});
        }
      },
      onResumeAutomation: item => {
        if (
          !item.addressPolicy.canResumeAutomation ||
          !canActOnSignalAddress(viewerRole, {
            memberKind: viewerMemberKind,
            hasChannelAccess: hasAccessibleSignalChannel(
              accessibleChannels,
              channelsReady,
              item.channelId,
            ),
            rosterReady,
            rosterError,
          })
        ) {
          return;
        }
        void resumeSignalAutomation(workspaceId, item.installationId)
          .then(() => Promise.all([mailbox.refetch(), refetchConfirmations()]))
          .catch(() => {});
      },
    }),
    [
      workspaceId,
      mailbox,
      refetchConfirmations,
      onOpenConversation,
      viewerRole,
      viewerMemberKind,
      accessibleChannels,
      channelsReady,
      rosterReady,
      rosterError,
    ],
  );
  const hookSignals = useInboxSignals({
    serverSignals: mailbox.signalItems,
    viewerMemberId: member.id,
    viewerRole,
    viewerMemberKind,
    rosterReady,
    rosterError,
    accessibleChannels,
    channelsReady,
    nowMs,
    handlers: signalHandlers,
  });
  const signalItems = useMemo(() => {
    if (signals === undefined) return hookSignals;
    return signals.filter(
      signal =>
        signal.channelId === undefined ||
        hasAccessibleSignalChannel(accessibleChannels, channelsReady, signal.channelId),
    );
  }, [signals, hookSignals, accessibleChannels, channelsReady]);

  const tabs = useMemo<InboxTab[]>(
    () => inboxTabsFor({source: mailbox.source, availableFilters, reports: deskOpen || reports.desk === 'reports'}),
    [mailbox.source, availableFilters, deskOpen, reports.desk],
  );
  const hasTodoChip = availableFilters.includes('needs-action');
  const markItemRead = useMarkInboxItemRead();
  const markTeamMemoryNoticeRead = useMarkTeamMemoryNoticeRead();
  const mailboxShown = useMemo(
    () => (isMailboxViewTab(tab) ? filterMailbox(mailbox.entries, tab) : []),
    [mailbox.entries, tab],
  );
  const visibleMentionRenotify = canReachServer ? (mailbox.mentionRenotify ?? null) : null;
  const openMentionRenotify = useCallback(
    (view: MentionRenotifyMailboxView) => {
      markItemRead(view.entry);
      onOpenConversation(view.renotify.channelId, view.entry.channelLabel, {
        messageId: view.renotify.messageId,
        seq: view.entry.seq ?? null,
        origin: 'renotify',
      });
    },
    [markItemRead, onOpenConversation],
  );
  const canShowTeamMemoryEntry = canShowTeamMemoryNoticeEntry({
    teamMemoryProvided: isSurfaceProvided('teamMemory'),
    directoryReady: !directoryQuery.isPending,
    role: viewerRole,
    hasHandler: onOpenTeamMemoryGrants !== undefined,
  });
  const memoryAsk = useAgentAsk(workspaceId, member.id, agentDefaultAsk(confirmations.notices)?.id);
  const showAsk = canShowTeamMemoryEntry && (tab === 'all' || tab === 'needs-action') && memoryAsk.visible;
  const keyTitle = tab === 'all' || tab === 'needs-action' ? needsMe.keyCard?.title : undefined;
  const consent = useConsent();
  const showConsent = (tab === 'all' || tab === 'needs-action') && !!consent?.view?.inbox;
  const hasCards = showConsent || showAsk || !!keyTitle;
  const cardCount = Number(showConsent) + (showAsk && !memoryAsk.conflict && memoryAsk.seq === undefined ? 1 : 0) + (keyTitle ? 1 : 0);
  const visibleTeamMemoryNotices = useMemo(
    () =>
      filterVisibleTeamMemoryNotices(
        mailbox.teamMemoryNotices,
        tab,
        canShowTeamMemoryEntry,
      ),
    [mailbox.teamMemoryNotices, tab, canShowTeamMemoryEntry],
  );

  // 「전체」·「안 읽음」에서 처리할 일 묶음(승인 · 팀 기억 · 신호)과 메시지 줄을 분리한다.
  const mailboxTaskByKey = useMemo(() => {
    const map = new Map<string, MailboxEntry>();
    for (const entry of mailboxShown) {
      if (entry.kind === 'task') map.set(entry.key, entry);
    }
    return map;
  }, [mailboxShown]);

  const scope = `${workspaceId}|${member.id}`;
  const [pickedAsk, pickAsk] = useState<string>();
  const [records, setRecords] = useState<{scope: string; history: AskRecord[]; visit: Set<string>}>(
    () => ({scope, history: [], visit: new Set()}),
  );
  const listHeight = useRef(0);
  const [listFloor, setListFloor] = useState(0);
  // 끝까지 내린 채 카드가 줄어도 OS가 굴림 양을 줄이지 않게 한다. 폭이 달라지면 다시 잰다.
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    listHeight.current = height;
  }, []);
  useEffect(() => {
    pickAsk(undefined);
    listHeight.current = 0;
    setListFloor(0);
    setRecords(previous => ({scope, history: previous.scope === scope ? previous.history : [], visit: new Set()}));
  }, [tab, visible, scope]);
  useEffect(() => { listHeight.current = 0; setListFloor(0); }, [windowWidth]);
  const remember = useCallback((key: string, note: string, position: number, action?: string, atMs?: number) => {
    setListFloor(listHeight.current);
    const record: AskRecord = {
      kind: 'ask-record', key, position, settled: true, atMs: atMs ?? Date.now(),
      note: [note, action].filter(Boolean).join(' · '),
    };
    setRecords(previous => previous.scope !== scope ? previous : {
      scope, history: [record, ...previous.history.filter(row => row.key !== key)].slice(0, 200),
      visit: new Set(previous.visit).add(key),
    });
    AccessibilityInfo.announceForAccessibility(note);
  }, [scope]);
  const placeRecords = useCallback((partition: ReturnType<typeof partitionTodoItems>) =>
    records.scope === scope ? withAskRecords(partition, records.history, records.visit) : partition, [scope, records]);

  const mailboxTodoPartition = useMemo(() => {
    if (tab !== 'all' && tab !== 'unread') {
      return {active: [] as InboxTodoEntry[], settled: [] as InboxTodoEntry[]};
    }
    const approvalItems = mailboxShown
      .filter(entry => entry.kind === 'task' && entry.task !== undefined)
      .map(entry => entry.task as FeedItem);
    const filteredSignals =
      tab === 'unread'
        ? signalItems.filter(signal => !signal.settled && signal.unread)
        : signalItems.filter(signal => !signal.settled);
    return placeRecords(partitionTodoItems({
      approvals: approvalItems,
      mailboxTaskByKey,
      teamMemoryNotices: visibleTeamMemoryNotices.filter(item => item.kind !== 'agent_default_reading'),
      signals: filteredSignals,
      seats: confirmations.seats,
      confirmations: confirmations.rows,
      arrivals: arrivals.shown,
      splitReadTeamMemoryAsDone: false,
    }));
  }, [placeRecords, tab, mailboxShown, mailboxTaskByKey, visibleTeamMemoryNotices, signalItems, confirmations.seats, confirmations.rows, arrivals.shown]);

  // 답하는 동안에는 줄의 자리를 지킨다(#8202). 그 사이 온 줄은 아래에 서고 수만 바뀌며, 답하거나 취소하면 새것부터의 차례로 돌아간다.
  const [asking, setAsking] = useState<{count: number; places: readonly string[]} | null>(null);
  const places = asking?.places ?? null;
  const mailboxTodo = useMemo(() => {
    const all = keepPlaces(mailboxTodoPartition.active, places);
    return {all, shown: tab === 'all' ? all.slice(0, TODO_ALL_PREVIEW_CAP) : all};
  }, [mailboxTodoPartition.active, places, tab]);

  const visibleAgentArrivalNotices = useMemo(
    () =>
      visibleAgentArrivals(agentArrivals, {
        filter: tab,
        hasMore: mailbox.hasMore,
        oldestEntryAtMs: mailbox.entries.at(-1)?.atMs,
      }),
    [agentArrivals, tab, mailbox.hasMore, mailbox.entries],
  );

  const mailboxMessages = useMemo(
    () =>
      mergeWithAgentArrivals(
        mailboxShown
          .filter(entry => entry.kind !== 'task')
          .map(entry => ({kind: 'message' as const, key: entry.key, atMs: entry.atMs, entry})),
        visibleAgentArrivalNotices.map(notice => ({
          kind: 'agent-arrival' as const,
          key: `arrival:${notice.id}`,
          atMs: notice.createdAtMs,
          notice,
        })),
      ),
    [mailboxShown, visibleAgentArrivalNotices],
  );

  const dayGroups = useMemo(
    () => (tab === 'all' ? partitionMessagesByDay(mailboxMessages, nowMs) : null),
    [tab, mailboxMessages, nowMs],
  );

  const mailboxBlocks = useMemo<MailboxListBlock[]>(() => {
    if (!mailboxActive) return [];
    const blocks: MailboxListBlock[] = [];
    const hasTodo = hasCards || mailboxTodo.all.length > 0;
    const todoCount = todoCountOf(mailboxTodo.all) + cardCount;
    const reading = visibleTeamMemoryNotices.filter(item => item.kind === 'agent_default_reading')
      .map(item => ({kind: 'memory-reading' as const, key: item.id, notice: item}));

    const pushMessageItem = (item: (typeof mailboxMessages)[number]) => {
      if (item.kind === 'agent-arrival') {
        blocks.push({kind: 'agent-arrival', key: item.key, notice: item.notice});
      } else {
        blocks.push({kind: 'message', key: item.entry.key, entry: item.entry});
      }
    };

    if (tab === 'all') {
      if (hasTodo) {
        blocks.push({
          kind: 'todo-well',
          key: 'section:todo',
          totalCount: todoCount,
          items: mailboxTodo.shown,
          showSeeAll: hasTodoChip,
        });
      }
      blocks.push(...reading);
      const today = dayGroups?.today ?? [];
      const earlier = dayGroups?.earlier ?? [];
      if (hasTodo && !reading.length && today.length === 0 && earlier.length === 0) {
        blocks.push({kind: 'quiet-messages', key: 'section:quiet'});
      }
      if (today.length > 0) {
        blocks.push({
          kind: 'day-header',
          key: 'section:today',
          section: 'today',
          label: formatMessage('inbox.section.today'),
        });
        for (const item of today) pushMessageItem(item);
      }
      if (earlier.length > 0) {
        blocks.push({
          kind: 'day-header',
          key: 'section:earlier',
          section: 'earlier',
          label: formatMessage('inbox.section.earlier'),
        });
        for (const item of earlier) pushMessageItem(item);
      }
      return blocks;
    }

    if (tab === 'unread' && hasTodo) {
      blocks.push({
        kind: 'todo-well',
        key: 'section:todo',
        totalCount: todoCount,
        items: mailboxTodo.shown,
        showSeeAll: hasTodoChip,
      });
    }
    blocks.push(...reading);
    for (const item of mailboxMessages) pushMessageItem(item);
    return blocks;
  }, [
    mailboxActive,
    hasCards,
    cardCount,
    visibleTeamMemoryNotices,
    mailboxTodo,
    tab,
    hasTodoChip,
    dayGroups,
    formatMessage,
    mailboxMessages,
  ]);

  // 「처리할 일」 칩: 같은 이름의 묶음(승인 대기 · 안 읽은 팀 기억 · 활성 신호) / 끝난 일 분리.
  const todoTabPartition = useMemo(() => {
    if (mailboxActive || filter !== 'needs-action') {
      return {active: [] as InboxTodoEntry[], settled: [] as InboxTodoEntry[]};
    }
    return placeRecords(partitionTodoItems({
      approvals: [...needsAction.items, ...settledApprovals.items],
      teamMemoryNotices: visibleTeamMemoryNotices.filter(item => item.kind !== 'agent_default_reading'),
      signals: signalItems,
      seats: confirmations.seats,
      confirmations: confirmations.rows,
      arrivals: arrivals.shown,
      splitReadTeamMemoryAsDone: true,
    }));
  }, [
    placeRecords,
    mailboxActive,
    filter,
    needsAction.items,
    settledApprovals.items,
    visibleTeamMemoryNotices,
    signalItems,
    confirmations.seats,
    confirmations.rows,
    arrivals.shown,
  ]);

  const todoTabActive = useMemo(() => keepPlaces(todoTabPartition.active, places), [todoTabPartition.active, places]);
  const placesRef = useRef<readonly InboxTodoEntry[]>([]);
  placesRef.current = mailboxActive ? mailboxTodo.all : todoTabActive;
  const onAsking = useCallback((on: boolean) => {
    const now = placesRef.current.map(todo => todo.key);
    setAsking(was => {
      const count = (was?.count ?? 0) + (on ? 1 : -1);
      return count <= 0 ? null : {count, places: on ? now : (was?.places ?? now)};
    });
  }, []);

  const todoTabBlocks = useMemo<TodoTabBlock[]>(() => {
    const blocks: TodoTabBlock[] = [];
    if (hasCards || todoTabActive.length > 0) {
      blocks.push({kind: 'active', key: 'todo:active', items: todoTabActive});
    }
    if (todoTabPartition.settled.length > 0) {
      const doneSlice = sliceDoneTodoItems(todoTabPartition.settled, doneVisibleLimit);
      blocks.push({
        kind: 'done',
        key: 'todo:done',
        items: doneSlice.visible,
        totalCount: todoTabPartition.settled.length,
        hasMore: doneSlice.hasMore,
      });
    }
    return blocks;
  }, [hasCards, todoTabActive, todoTabPartition.settled, doneVisibleLimit]);

  const feed: Feed =
    filter === 'needs-action' ? needsAction : filter === 'agents' ? agentFeed : mentions;
  const filteredMentionItems = useMemo(() => {
    if (filter !== 'mentions') return feed.items;
    const exclusion = visibleMentionRenotify ?? mailbox.mentionRenotifyExclusion ?? null;
    const suppressedChannels = mailbox.suppressedChannelIds;
    const mailboxAccessibleChannels = mailbox.accessibleChannelIds;
    if (
      exclusion === null &&
      (suppressedChannels === undefined || suppressedChannels.size === 0) &&
      mailboxAccessibleChannels == null
    ) {
      return feed.items;
    }
    const target = exclusion?.renotify ?? null;
    const suppressChannel =
      exclusion !== null &&
      'suppressChannel' in exclusion &&
      exclusion.suppressChannel === true;
    return feed.items.filter(item => {
      const chKey = idKey(item.channelId);
      if (suppressedChannels !== undefined && suppressedChannels.has(chKey)) {
        return false;
      }
      if (mailboxAccessibleChannels != null && !mailboxAccessibleChannels.has(chKey)) {
        return false;
      }
      if (target !== null) {
        const itemMessageId =
          item.messageId ??
          (item.key.startsWith('mention:') ? item.key.slice('mention:'.length) : undefined);
        if (itemMessageId !== undefined && uuidEq(itemMessageId, target.messageId)) {
          return false;
        }
        if (suppressChannel && uuidEq(item.channelId, target.channelId)) {
          return false;
        }
      }
      return true;
    });
  }, [
    filter,
    feed.items,
    visibleMentionRenotify,
    mailbox.mentionRenotifyExclusion,
    mailbox.suppressedChannelIds,
    mailbox.accessibleChannelIds,
  ]);
  const panelSurface = PANEL_SURFACE[filter];
  const syncedAtMs = deskOpen ? reports.dataUpdatedAt : mailboxActive ? mailbox.updatedAtMs : feed.updatedAtMs;

  // 당겨서 새로고침 (goal RN-B4b / #1026). 각 탭은 이미 자기를 다시 읽는 법을 알고 있다.
  // 처리할 일 탭은 승인 원장 + 서버 `/inbox` 첫 쪽(팀 기억 · 신호), 멘션 탭은 상단 「다시 알림」을 함께 갱신한다.
  const refetchDesk = reports.refresh;
  const refetchCurrent = useCallback(() => {
    if (deskOpen) return refetchDesk();
    if (mailboxActive) return Promise.all([mailbox.refetch(), refetchConfirmations(), refreshInviteNotices()]);
    if (filter === 'needs-action') {
      return Promise.all([
        needsAction.refetch(),
        settledApprovals.refetch(),
        mailbox.refetch(),
        refetchConfirmations(),
      ]);
    }
    if (filter === 'mentions' && mailbox.source !== 'composed') {
      return Promise.all([feed.refetch(), mailbox.refetch()]);
    }
    return feed.refetch();
  }, [deskOpen, refetchDesk, mailboxActive, filter, mailbox, needsAction, settledApprovals, feed, refetchConfirmations, refreshInviteNotices]);

  const {refreshControl, scrollProps: pullScrollProps, notice} = usePullRefresh(
    refetchCurrent,
    'inbox-refresh',
    {active, resetKey: tab},
  );
  // 목록은 당김의 `onScroll`과 스크롤 위치 기록을 `withPullScroll`로 합친 `scrollProps`를 그대로 펼친다.
  const scrollProps = useMemo(
    () =>
      withPullScroll(event => {
        scrollOffsetRef.current = Math.max(0, event.nativeEvent.contentOffset.y);
      }, pullScrollProps),
    [pullScrollProps],
  );

  const invalidateLedgers = useInvalidateInboxLedgers();
  const feedStateRef = useRef({isLoading: feed.isLoading, absent: feed.absent});
  feedStateRef.current = {isLoading: feed.isLoading, absent: feed.absent};
  const refreshMailbox = useInvalidateMailbox();

  const wasActiveRef = useRef(false);
  const wasVisibleRef = useRef(visible);
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    // 인박스를 덮고 있던 대화에서 돌아오면 보이지 않는 사이 온 새 글도 바로 맞춘다(#8126).
    if (!wasVisible && visible && active && wasActiveRef.current) {
      void refreshMailbox();
      void refreshInviteNotices();
    }
  }, [visible, active, refreshMailbox, refreshInviteNotices]);

  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    if (wasActiveRef.current) return;
    wasActiveRef.current = true;
    void refreshMailbox();
    void refetchConfirmations();
    void refreshInviteNotices();
    if (feedStateRef.current.isLoading || feedStateRef.current.absent) return;
    invalidateLedgers();
  }, [active, invalidateLedgers, refetchConfirmations, refreshInviteNotices, refreshMailbox]);

  useEffect(() => {
    if (!active) return undefined;
    return focusManager.subscribe(focused => {
      if (focused) {
        void refreshMailbox();
        void refreshInviteNotices();
      }
    });
  }, [active, refreshInviteNotices, refreshMailbox]);

  const markRead = useMarkRead();
  const marking = useMutation({
    mutationFn: ({channelId, seq}: {channelId: string; seq: number}) =>
      markRead(channelId, seq, 'inbox_mention'),
  });

  const onRowPress = useCallback(
    (item: FeedItem) => {
      onOpenConversation(item.channelId, item.channelLabel);
    },
    [onOpenConversation],
  );

  const invalidateApprovals = useInvalidateApprovals();
  const [receipts, setReceipts] = useState<{id: string; note: string; title?: string}[]>([]);
  /** 마지막으로 연 물음. 답하면 비운다: 그 사이 다른 물음을 열었으면 새 영수증이 그 자리를 빼앗지 않는다. */
  const askingRef = useRef<string | null>(null);
  /** 쓰다 만 수정 요청의 까닭(`stepId` → 글). 칩을 옮겼다 와도 남고, 정해지면 버린다. */
  const reasonsRef = useRef(new Map<string, string>());
  const stopAsking = useCallback((id: string) => {
    if (askingRef.current === id) askingRef.current = null;
  }, []);
  const onDecided = useCallback(
    (approvalId: string, outcome: DecisionOutcome, position: number, action?: string) => {
      stopAsking(approvalId);
      confirmScrollOffsetsRef.current.delete(approvalId);
      const note = decisionReceiptCopy(outcome, formatMessage);
      if (outcome.status && outcome.status !== 'pending') {
        remember(`approval:${approvalId}`, note, position, action, outcome.decidedAtMs);
      } else {
        // 결과가 없는 응답은 끝난 일로 옮기지 않는다. 원장이 알려 줄 때까지 보낸 사실만 남긴다.
        setReceipts(previous => [...previous.filter(entry => entry.id !== approvalId), {id: approvalId, note}]);
        AccessibilityInfo.announceForAccessibility(note);
      }
      invalidateApprovals();
    },
    [formatMessage, invalidateApprovals, stopAsking, remember],
  );
  const onConfirmed = useCallback(
    (stepId: string, note: string, title: string) => {
      stopAsking(stepId);
      reasonsRef.current.delete(stepId);
      setReceipts(previous => [...previous.filter(entry => entry.id !== stepId), {id: stepId, note, title}]);
      AccessibilityInfo.announceForAccessibility([title, note].join(', '));
      void refetchConfirmations();
    },
    [refetchConfirmations, stopAsking],
  );
  // 업무에 답하는 물음이 서면 단추 줄까지 보이게 올린다(#8202). 자판이 서 있으면 그 위로, 아니면 아래 막대 위로.
  const revealAnswer = useCallback(
    (stepId: string, bottom: number) => {
      askingRef.current = stepId;
      const keyboardTop = Keyboard.isVisible() ? Keyboard.metrics()?.screenY : undefined;
      const hidden = bottom + space.sm - (keyboardTop ?? windowHeight - clearance);
      if (hidden <= 0) return;
      const activeList = mailboxActive ? mailboxListRef.current : todoListRef.current;
      activeList?.scrollToOffset({offset: scrollOffsetRef.current + hidden, animated: true});
    },
    [clearance, mailboxActive, windowHeight],
  );
  const onConfirmOpen = useCallback((approvalId: string) => {
    askingRef.current = approvalId;
    confirmScrollOffsetsRef.current.set(approvalId, scrollOffsetRef.current);
  }, []);
  const onConfirmCancel = useCallback(
    (approvalId: string, collapsedHeight: number) => {
      stopAsking(approvalId);
      const savedOffset = confirmScrollOffsetsRef.current.get(approvalId);
      confirmScrollOffsetsRef.current.delete(approvalId);
      const currentOffset = scrollOffsetRef.current;
      const targetOffset =
        savedOffset !== undefined
          ? savedOffset
          : collapsedHeight > 0
            ? Math.max(0, currentOffset - collapsedHeight)
            : undefined;
      if (targetOffset !== undefined && targetOffset < currentOffset) {
        scrollOffsetRef.current = targetOffset;
        const activeList = mailboxActive ? mailboxListRef.current : todoListRef.current;
        activeList?.scrollToOffset({offset: targetOffset, animated: false});
      }
    },
    [mailboxActive, stopAsking],
  );

  // 현재 보이는 탭의 승인 줄에 묶인 영수증은 줄 자리에, 줄이 사라졌으면 목록 맨 위의 알림으로 올린다.
  const visibleApprovalIds = useMemo(() => {
    const ids = new Set<string>();
    if (tab === 'all' || tab === 'unread') {
      for (const todo of mailboxTodo.shown) {
        if (todo.kind === 'approval' && todo.item.approvalId !== undefined) {
          ids.add(todo.item.approvalId);
        }
        if (todo.kind === 'work-confirm') ids.add(todo.row.stepId);
      }
      return ids;
    }
    if (!mailboxActive) {
      for (const item of feed.items) {
        if (item.approvalId !== undefined) ids.add(item.approvalId);
      }
      if (tab === 'needs-action') for (const row of confirmations.rows) ids.add(row.stepId);
    }
    return ids;
  }, [tab, mailboxActive, mailboxTodo.shown, feed.items, confirmations.rows]);

  // 마지막 하나만 선다. 목록 안에 서서 함께 움직이고, 그 위에서 당겨도 새로고침된다. 목록이 없는 자리(읽는 중 · 못 읽음)에서는 그 위에 선다.
  const orphanReceipt = receipts.filter(entry => !visibleApprovalIds.has(entry.id)).at(-1);
  const receiptNotice = orphanReceipt === undefined ? null : (
    <NoticeBlock
      headline={orphanReceipt.note}
      detail={orphanReceipt.title}
      // 가려져 있던 앞의 것이 다시 서지 않게 함께 치운다.
      onDismiss={() => setReceipts(previous => previous.filter(entry => visibleApprovalIds.has(entry.id)))}
      testID="inbox-decision-note"
    />
  );
  // 업무의 답만 알림으로 올린다. 승인 목록은 보던 자리를 지킨다.
  const orphanId = orphanReceipt?.id;
  useEffect(() => {
    if (orphanId === undefined || orphanReceipt?.title === undefined || askingRef.current !== null) return;
    const activeList = mailboxActive ? mailboxListRef.current : todoListRef.current;
    activeList?.scrollToOffset({offset: 0, animated: true});
  }, [orphanId, orphanReceipt?.title, mailboxActive]);
  /** 묶음 머리의 수. 마지막으로 받은 줄이 「받았어요」를 말하는 동안에는 0이라 적지 않는다. */
  const headCount = (title: PlainMessageKey, count: number) =>
    count === 0 ? {} : {count, headerAccessibilityLabel: formatMessage('inbox.section.headerWithCount', {title: formatMessage(title), count})};
  const underReceipt = (state: React.JSX.Element | null) => (
    <>
      {receiptNotice}
      {state}
    </>
  );

  // 한 승인 행의 결정 컨트롤. 전체(all) · 안 읽음(unread) · 처리할 일(needs-action) 양쪽에서
  // 확인 1회 뒤 요청 1회(취소 시 0회)로 동작하고, 에이전트 탭에서는 안내 문장만 세운다.
  const renderDecision = useCallback(
    (item: FeedItem, allowInlineDecision: boolean, position = 0, place?: string): React.ReactNode => {
      if (item.kind !== 'approval' || !item.pending) return null;
      // 무엇을 허락하는지 가려진 채로는 정하지 않는다(ADR-0241 D5). 대화에서 펼친 다음에 정한다.
      if (item.hidden) return null;
      const baseControl = approvalRowControl(item, {offline: false, viewerId: member.id});
      if (baseControl.kind === 'none') return null;
      if (!approvalsProvided) {
        return (
          <Sentence style={styles.managed} testID={`decision-elsewhere-${item.key}`}>
            {formatMessage('inbox.approval.phoneDecideOnDesktop')}
          </Sentence>
        );
      }
      if (baseControl.kind === 'open') {
        return (
          <View style={styles.openWrap}>
            <OutlineButton
              label={formatMessage('timeline.requestBundle.openDecision')}
              onPress={() =>
                onOpenConversation(
                  item.channelId,
                  item.channelLabel,
                  item.messageId !== undefined && item.seq !== undefined
                    ? {messageId: item.messageId, seq: item.seq}
                    : undefined,
                )
              }
              testID={SET_ID.inboxOpen(item.key)}
            />
          </View>
        );
      }
      if (!allowInlineDecision) {
        return (
          <Sentence style={styles.managed} testID={`decision-elsewhere-${item.key}`}>
            {formatMessage('inbox.approval.phoneDecideInTab')}
          </Sentence>
        );
      }
      if (baseControl.kind !== 'decide') return null;
      const approvalId = baseControl.approvalId;
      const sent = receipts.find(entry => entry.id === approvalId);
      if (sent) return <Sentence style={styles.receipt}>{sent.note}</Sentence>;
      const control = approvalRowControl(item, {offline: !online, viewerId: member.id});
      if (control.kind === 'offline') {
        return (
          <Sentence style={styles.managed} testID={`decision-offline-${item.key}`}>
            {formatMessage(APPROVAL_OFFLINE_KEY)}
          </Sentence>
        );
      }
      if (control.kind !== 'decide') return null;
      return (
        <ApprovalDecision
          approvalId={control.approvalId}
          execution={item.execution ?? null}
          deadlinePassed={item.deadlinePassed}
          lead={null}
          shape="request"
          arrivalPlace={place}
          confirmBeforeCommit={initialConfirmApprovalId === approvalId || item.execution != null}
          initialConfirm={
            initialConfirmApprovalId === approvalId ? 'approve' : null
          }
          onConfirmOpen={() => onConfirmOpen(approvalId)}
          onConfirmCancel={collapsedHeight => onConfirmCancel(approvalId, collapsedHeight)}
          onAsking={onAsking}
          onSettled={outcome => onDecided(approvalId, outcome, position, item.approvalAction)}
          testIDPrefix={`inbox-approval-${approvalId}`}
        />
      );
    },
    [
      approvalsProvided,
      formatMessage,
      initialConfirmApprovalId,
      member.id,
      onAsking,
      onConfirmCancel,
      onConfirmOpen,
      onDecided,
      receipts,
      onOpenConversation,
      online,
      styles,
    ],
  );

  // 초대를 받고 들어온 에이전트 줄: 누르면 도착 줄을 찾고 떠날 때 읽음으로 적는다(웹 `InboxRoute.tsx`와 같은 규칙, #8079 · #8126).
  const openingAgentArrivalRef = useRef(false);
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const openAgentArrival = useCallback(
    async (notice: AgentInviteNotice) => {
      if (openingAgentArrivalRef.current) return;
      openingAgentArrivalRef.current = true;
      const line = await findAgentArrivalLineBounded(workspaceId, notice);
      openingAgentArrivalRef.current = false;
      // 떠날 때 적는다: 먼저 적으면 「안 읽음」 탭에서 누른 줄이 손 밑에서 사라진 채 기다린다.
      if (!notice.read && online) void readInviteNotices([notice.id]).catch(() => undefined);
      if (!mountedRef.current) return;
      onOpenConversation(
        notice.channelId,
        feedContext.labelFor(notice.channelId),
        line === null ? undefined : {messageId: line.id, seq: line.seq},
      );
    },
    [feedContext, onOpenConversation, online, readInviteNotices, workspaceId],
  );

  const client = useQueryClient();
  const openArrival = useCallback(
    (row: ServerWorkArrival) => {
      if (row.kind !== 'joined') return onOpenWorkItem?.(row.number);
      // 폰에는 프로젝트 화면이 없다. 열어 본 것으로 치고 「내 업무」를 연다. 알리는 답은 기다리지 않는다.
      seeProject(client, workspaceId, row.projectId);
      onOpenMyWork?.();
    },
    [client, onOpenMyWork, onOpenWorkItem, workspaceId],
  );

  const seatScope = scope;
  const currentSeatScope = useRef(seatScope);
  currentSeatScope.current = seatScope;
  const [seatNote, setSeatNote] = useState<{scope: string; text: string} | null>(null);
  const renderTodoEntry = useCallback(
    (todo: InboxTodoEntry, mode: 'mailbox' | 'ledger', above: string, position: number, onExpand?: () => void) => {
      if (todo.kind === 'ask-record') {
        return (
          <View key={todo.key} style={styles.askRecord} testID={`decision-receipt-${todo.key}`}>
            <Sentence style={styles.receipt} testID={todo.key.startsWith('seat:') ? 'seat-note' : undefined}>
              {todo.note}{' · '}{relativeLabel(formatMessage, todo.atMs, nowMs)}
            </Sentence>
          </View>
        );
      }
      if (todo.kind === 'seat') {
        return (
          <SeatTodo key={todo.key + (onExpand ? '-line' : '-card')} onExpand={onExpand} row={todo.row} above={above} directory={directoryQuery.directory}
            blocked={!online || !connectionGates.canDecide || confirmations.isError}
            onResult={(text, settled) => {
              if (currentSeatScope.current !== seatScope) return false;
              if (settled) {
                setSeatNote(null);
                remember(todo.key, text, position, formatMessage('hostedAgents.entry.request'));
              } else setSeatNote({scope: seatScope, text});
              return true;
            }}
          />
        );
      }
      if (todo.kind === 'team-memory') {
        const noticeItem = todo.notice;
        const agentMember =
          noticeItem.agentMemberId !== undefined
            ? memberFor(directoryQuery.directory, noticeItem.agentMemberId)
            : null;
        return (
          <TeamMemoryNoticeRow
            key={todo.key}
            notice={noticeItem}
            agentName={agentMember?.displayName}
            agentIsAgent={agentMember?.kind === 'agent'}
            nowMs={nowMs}
            onPress={() => {
              markTeamMemoryNoticeRead(noticeItem);
              onOpenTeamMemoryGrants?.();
            }}
          />
        );
      }
      if (todo.kind === 'work-confirm') {
        const {stepId} = todo.row;
        return (
          <WorkConfirmRow
            key={todo.key}
            row={todo.row}
            nowMs={nowMs}
            online={online}
            receipt={receipts.find(entry => entry.id === stepId)?.note}
            onSettled={note => onConfirmed(stepId, note, todo.row.title)}
            onReveal={bottom => revealAnswer(stepId, bottom)}
            onCancel={() => stopAsking(stepId)}
            onAsking={onAsking}
            draft={reasonsRef.current.get(stepId)}
            onDraft={reason => reasonsRef.current.set(stepId, reason)}
          />
        );
      }
      if (todo.kind === 'work-arrival') {
        return (
          <WorkArrivalRow key={todo.key} stand={todo.stand} above={above} directory={directoryQuery.directory} onOpen={openArrival} onTake={arrivals.take} />
        );
      }
      if (todo.kind === 'signal') {
        const canManageThisSignal =
          canManageSignalAddress &&
          (todo.signal.canManageAddress ?? true) &&
          (todo.signal.channelId === undefined ||
            hasAccessibleSignalChannel(
              accessibleChannels,
              channelsReady,
              todo.signal.channelId,
            ));
        return (
          <SignalRow
            key={todo.key}
            signal={todo.signal}
            canManageAddress={canManageThisSignal}
            nowMs={nowMs}
          />
        );
      }
      const item = todo.item;
      if (!todo.settled && !item.hidden && !todo.mailboxEntry?.hidden) {
        const directory = directoryQuery.directory;
        const channel = allChannels.find(candidate => uuidEq(candidate.id, item.channelId));
        const source = feedItemRowView({item, formatMessage, directory, channel}).source;
        const question = item.agentCall?.question ?? (item.approvalAction
          ? formatMessage('timeline.requestBundle.ask', {action: item.approvalAction}) : item.predicate);
        const prefix = mode === 'mailbox' ? 'mailbox' : 'feed';
        return (
          <InboxAsk key={todo.key + (onExpand ? '-line' : '-card')} directory={directory} viewer={member.id} actor={item.actor}
            actorId={item.actorMemberId} item={item} question={question} source={source}
            value={item.agentCall?.scope ?? item.detail}
            details={item.agentCall?.place}
            time={item.timeLabel} testID={`${prefix}-row-${todo.key}`} sourceID={`${prefix}-source-${todo.key}`}
            titleID={`${prefix}-title-${todo.key}`} previewID={`${prefix}-preview-${todo.key}`} onExpand={onExpand} onAsking={onAsking}
            review={approvalsProvided && initialConfirmApprovalId !== item.approvalId &&
              approvalRowControl(item, {offline: !online, viewerId: member.id}).kind === 'decide'}
            onOpen={() => {
              if (todo.mailboxEntry) markItemRead(todo.mailboxEntry);
              onOpenConversation(item.channelId, item.channelLabel, item.messageId ? {messageId: item.messageId, seq: item.seq} : undefined);
            }}
            actions={expanded => renderDecision(item, true, position, [above, expanded].join('|'))}
          />
        );
      }
      // 끝난 일과 가린 글은 기존 표시를 지킨다.
      if (mode === 'mailbox' && todo.mailboxEntry !== undefined) {
        const entry = todo.mailboxEntry;
        return (
          <MailboxRow
            key={todo.key}
            entry={entry}
            directory={directoryQuery.directory}
            channel={allChannels.find(candidate => uuidEq(candidate.id, entry.channelId))}
            selfMemberId={member.id}
            decision={null}
            onPress={() => {
              markItemRead(entry);
              onOpenConversation(entry.channelId, entry.channelLabel);
            }}
          />
        );
      }
      return (
        <FeedRow
          key={todo.key}
          item={todo.item}
          directory={directoryQuery.directory}
          channel={allChannels.find(candidate => uuidEq(candidate.id, todo.item.channelId))}
          busy={false}
          onPress={() => onRowPress(todo.item)}
          decision={null}
        />
      );
    },
    [
      accessibleChannels,
      allChannels,
      arrivals.take,
      connectionGates.canDecide,
      confirmations.isError,
      seatScope,
      styles.askRecord,
      styles.receipt,
      remember,
      formatMessage,
      approvalsProvided,
      initialConfirmApprovalId,
      canManageSignalAddress,
      channelsReady,
      directoryQuery.directory,
      markItemRead,
      markTeamMemoryNoticeRead,
      member.id,
      nowMs,
      onAsking,
      onConfirmed,
      onOpenConversation,
      onOpenTeamMemoryGrants,
      onRowPress,
      online,
      openArrival,
      receipts,
      renderDecision,
      revealAnswer,
      stopAsking,
    ],
  );

  const renderTodos = (items: readonly InboxTodoEntry[], mode: 'mailbox' | 'ledger') => {
    const above = todosAbove(items, id => receipts.find(entry => entry.id === id)?.note);
    // 정해진 말이 목록 맨 위에 서면 목록이 스스로 맨 위로 올라가, 줄이 모두 움직인다.
    const asks = items.filter(todo => todo.kind === 'seat' || (todo.kind === 'approval' && !todo.settled && !todo.item.hidden && !todo.mailboxEntry?.hidden));
    const first = asks.find(todo => todo.key === pickedAsk) ?? asks[0];
    return items.map((todo, at) => renderTodoEntry(todo, mode, [orphanId, above[at]].join('|'), at,
      todo === first ? undefined : () => pickAsk(todo.key)));
  };

  const keyCard = keyTitle ? (
    <FeedListRow
      testID="inbox-key-expiry"
      lead={{kind: 'tile', icon: 'key', tone: 'neutral'}}
      strong
      title={keyTitle}
      titleLines={0}
      accessibilityLabel={keyTitle}
    />
  ) : null;
  const consentCard = showConsent ? <ConsentTask offline={!canReachServer} /> : null;
  const askCard = showAsk ? (
    <AgentDefaultAsk ask={memoryAsk} directory={directoryQuery.directory} offline={!canReachServer}
      choose={() => onOpenTeamMemoryGrants?.(true)} />
  ) : null;
  const onHeaderLayout = useReportHeaderHeight(SHEET.headerRow);
  const mailboxHasRows = mailboxBlocks.length > 0 || visibleMentionRenotify !== null;
  const todoTabHasRows = todoTabBlocks.length > 0;
  // 아직 모르거나 읽지 못한 것을 「비어 있어요」라고 하지 않는다(#8202).
  const confirmsPending = workHere && confirmations.isPending && online;
  const confirmsFailed = workHere && confirmations.isError;

  return (
    <Screen onCanvas={clearance > 0}>
      <View style={styles.header} onLayout={onHeaderLayout}>
        <Text
          accessibilityRole="header"
          ellipsizeMode="tail"
          maxFontSizeMultiplier={BAR_CONTROL_MAX_SCALE}
          numberOfLines={1}
          style={styles.largeTitle}
          testID="header-title">
          {formatMessage('inbox.route.title')}
        </Text>
      </View>
      <TopBandSpacer />

      {/* 알림이 멈춰 있으면 그 사실이 이 화면 맨 위에 한 줄로 선다(ADR-0204 D3, #3923). */}
      <PauseBanner
        workspaceId={member.workspaceId}
        selfId={member.id}
        active={active}
      />

      <FeedChipRow
        scrollable
        accessibilityLabel={formatMessage('inbox.filter.tabsLabel')}
        testID="inbox-chip-row">
        {tabs.map(value => {
          const count = inboxChipCount(value, needsMe);
          const label = formatMessage(tabLabelKey(value));
          return (
            <FeedChip
              key={value}
              label={label}
              count={count}
              selected={value === tab}
              accessibilityRole="tab"
              accessibilityLabel={
                count > 0
                  ? formatMessage('inbox.filter.tabWithCount', {label, count})
                  : label
              }
              onPress={() => {
                if (value !== tab) haptics.selection();
                setTab(value);
              }}
              testID={`inbox-tab-${value}`}
              countTestID={`inbox-tab-count-${value}`}
            />
          );
        })}
      </FeedChipRow>

      {!approvalsProvided ? (
        <NoticeBlock
          headline={approvals.absentReason}
          detail={approvals.fallback}
          testID="approvals-absent"
        />
      ) : null}

      <ShellConnectionStrip />
      {seatNote?.scope === seatScope && workHere ? (
        <NoticeBlock headline={seatNote.text} testID="seat-note" onDismiss={() => setSeatNote(null)} />
      ) : null}

      {!online ? (
        <NoticeBlock
          headline={
            syncedAtMs > 0
              ? formatMessage(CONNECTION_KEYS.lastSynced, {
                  relativeTime: relativeLabel(formatMessage, syncedAtMs, Date.now()),
                })
              : formatMessage(CONNECTION_KEYS.neverSynced)
          }
          testID="inbox-offline"
        />
      ) : null}

      {!mailboxActive && filter === 'agents' && runHistoryMissing ? (
        <NoticeBlock
          headline={runHistory.absentReason}
          detail={formatMessage('inbox.approval.phoneRecordedOnly')}
          testID="inbox-agents-partial"
        />
      ) : null}

      {notice}

      {deskOpen ? (
        <ReportsDesk visible={visible} clearance={clearance} pull={pullScrollProps} refreshControl={refreshControl} />
      ) : mailboxActive ? (
        // 로딩·오류는 **이 칩에 보일 줄**이 없을 때만 말한다. 전체 항목 수(`entries`)로 가르면 서버 경로가
        // 합쳐 둔 승인이 다른 칩(DM·스레드)의 로딩·오류를 가린다 — 그 칩은 승인을 담지 않는다(#5116).
        (mailbox.isLoading || confirmsPending) && !mailboxHasRows ? underReceipt(
          <LoadingState label={formatMessage('inbox.route.phoneLoading')} testID="inbox-loading" />,
        ) : (mailbox.error || confirmsFailed) && !mailboxHasRows ? underReceipt(
          <ErrorState
            headline={formatMessage('inbox.route.phoneLoadFailed')}
            onRetry={refetchCurrent}
            testID="inbox-error"
          />,
        ) : !mailboxHasRows ? (
          <InboxEmptyState
            receipt={receiptNotice}
            keys={mailboxEmptyKeys(tab as MailboxView, mailbox.source)}
            refreshControl={refreshControl}
            scrollProps={scrollProps}
            testID="inbox-empty"
          />
        ) : (
          <FlatList
            ref={mailboxListRef}
            data={mailboxBlocks}
            keyExtractor={block => block.key}
            ListHeaderComponent={underReceipt(
              visibleMentionRenotify !== null ? (
                <MentionRenotifySection
                  view={visibleMentionRenotify}
                  directory={directoryQuery.directory}
                  nowMs={nowMs}
                  locale={locale}
                  onPress={() => openMentionRenotify(visibleMentionRenotify)}
                />
              ) : null,
            )}
            renderItem={({item: block}) => {
              if (block.kind === 'memory-reading') {
                const item = block.notice;
                const agent = item.agentMemberId ? memberFor(directoryQuery.directory, item.agentMemberId) : null;
                return <TeamMemoryNoticeRow notice={item} agentName={agent?.displayName} agentIsAgent={agent?.kind === 'agent'}
                  nowMs={nowMs} onPress={() => {markTeamMemoryNoticeRead(item); onOpenTeamMemoryGrants?.();}} />;
              }
              if (block.kind === 'todo-well') {
                return (
                  <View testID="inbox-section-todo">
                    <FeedSectionHeader
                      title={formatMessage('inbox.mailbox.filterTask')}
                      {...headCount('inbox.mailbox.filterTask', block.totalCount)}
                      actionLabel={block.showSeeAll ? formatMessage('inbox.section.seeAll') : undefined}
                      onActionPress={
                        block.showSeeAll
                          ? () => {
                              haptics.selection();
                              setTab('needs-action');
                            }
                          : undefined
                      }
                      testID="inbox-section-todo-header"
                      countTestID="inbox-section-todo-count"
                      actionTestID="inbox-todo-see-all"
                    />
                    <FeedWell variant="elevated" testID="inbox-todo-well">
                      {consentCard}
                      {keyCard}
                      {askCard}
                      {renderTodos(block.items, 'mailbox')}
                    </FeedWell>
                  </View>
                );
              }
              if (block.kind === 'quiet-messages') {
                return (
                  <View style={styles.quiet} testID="inbox-quiet-messages">
                    <Image
                      source={SHELL_ICONS.inbox}
                      style={styles.quietIcon}
                      accessibilityElementsHidden
                    />
                    <Sentence style={styles.quietText}>
                      {formatMessage('inbox.section.quietMessages')}
                    </Sentence>
                  </View>
                );
              }
              if (block.kind === 'day-header') {
                return (
                  <FeedSectionHeader
                    title={block.label}
                    testID={`inbox-section-${block.section}`}
                  />
                );
              }
              if (block.kind === 'agent-arrival') {
                return (
                  <AgentArrivalRow
                    notice={block.notice}
                    directory={directoryQuery.directory}
                    actorFor={feedContext.actorFor}
                    placeFor={feedContext.placeFor}
                    nowMs={nowMs}
                    onPress={() => {
                      void openAgentArrival(block.notice);
                    }}
                  />
                );
              }
              return (
                <MailboxRow
                  entry={block.entry}
                  directory={directoryQuery.directory}
                  channel={allChannels.find(candidate => uuidEq(candidate.id, block.entry.channelId))}
                  selfMemberId={member.id}
                  onPress={() => {
                    markItemRead(block.entry);
                    onOpenConversation(block.entry.channelId, block.entry.channelLabel);
                  }}
                />
              );
            }}
            onEndReached={mailbox.hasMore ? mailbox.fetchMore : undefined}
            onEndReachedThreshold={0.5}
            ListFooterComponent={
              <>
                {mailbox.capped ? (
                  <Sentence style={styles.capped} testID="inbox-capped">
                    {formatMessage('inbox.route.phonePartialLoad')}
                  </Sentence>
                ) : null}
                {mailbox.hasMore ? (
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={formatMessage('inbox.route.phoneLoadMoreAccessible')}
                    accessibilityState={{busy: mailbox.isFetchingMore}}
                    disabled={mailbox.isFetchingMore}
                    onPress={mailbox.fetchMore}
                    style={({pressed}) => [styles.loadMore, pressed && styles.pressed]}
                    testID="inbox-load-more">
                    <Text style={styles.loadMoreLabel}>{formatMessage('inbox.route.phoneLoadMore')}</Text>
                  </Pressable>
                ) : null}
              </>
            }
            onContentSizeChange={onContentSizeChange}
            maintainVisibleContentPosition={{minIndexForVisible: 0}}
            contentContainerStyle={[styles.listContent, {minHeight: listFloor, paddingBottom: space.lg + clearance}]}
            // 수정 요청의 까닭을 쓰는 칸이 자판 뒤로 숨지 않고, 보내기를 한 번에 누른다.
            automaticallyAdjustKeyboardInsets
            keyboardShouldPersistTaps="handled"
            refreshControl={refreshControl}
            {...scrollProps}
            testID="inbox-list"
          />
        )
      ) : filter === 'needs-action' ? (
        (needsAction.isLoading || confirmsPending) && !todoTabHasRows ? underReceipt(
          <LoadingState label={formatMessage('inbox.route.phoneLoading')} testID="inbox-loading" />,
        ) : panelSurface !== null && needsAction.absent && !todoTabHasRows ? underReceipt(
          <NoticeBlock
            headline={serverSurface(panelSurface).absentReason}
            detail={serverSurface(panelSurface).fallback}
            testID="inbox-unavailable"
          />,
        ) : (needsAction.error || confirmsFailed) && !todoTabHasRows ? underReceipt(
          <ErrorState
            headline={formatMessage('inbox.route.phoneLoadFailed')}
            onRetry={refetchCurrent}
            testID="inbox-error"
          />,
        ) : !todoTabHasRows ? (
          <InboxEmptyState
            receipt={receiptNotice}
            keys={EMPTY_KEYS['needs-action']}
            refreshControl={refreshControl}
            scrollProps={scrollProps}
            testID="inbox-empty"
          />
        ) : (
          <FlatList
            ref={todoListRef}
            data={todoTabBlocks}
            ListHeaderComponent={receiptNotice}
            keyExtractor={block => block.key}
            renderItem={({item: block}) =>
              block.kind === 'active' ? (
                <View testID="inbox-section-active-todo">
                  <FeedSectionHeader
                    title={formatMessage('inbox.section.activeTodo')}
                    {...headCount('inbox.section.activeTodo', todoCountOf(block.items) + cardCount)}
                    testID="inbox-section-active-todo-header"
                    countTestID="inbox-section-active-todo-count"
                  />
                  <FeedWell variant="elevated" testID="inbox-active-todo-well">
                    {consentCard}
                    {keyCard}
                    {askCard}
                    {renderTodos(block.items, 'ledger')}
                  </FeedWell>
                </View>
              ) : (
                <View testID="inbox-section-done-todo">
                  <FeedSectionHeader title={formatMessage('inbox.section.doneTodo')} />
                  <FeedWell variant="flat" testID="inbox-done-todo-well">
                    {renderTodos(block.items, 'ledger')}
                    {block.hasMore ? (
                      <Pressable
                        accessibilityRole="button"
                        accessibilityLabel={formatMessage('inbox.route.phoneLoadMore')}
                        onPress={() =>
                          setDoneVisibleLimit(limit => limit + TODO_DONE_PAGE_SIZE)
                        }
                        style={({pressed}) => [styles.doneLoadMore, pressed && styles.pressed]}
                        testID="inbox-done-todo-load-more">
                        <Text style={styles.doneLoadMoreLabel}>
                          {formatMessage('inbox.route.phoneLoadMore')}
                        </Text>
                      </Pressable>
                    ) : null}
                  </FeedWell>
                </View>
              )
            }
            onContentSizeChange={onContentSizeChange}
            maintainVisibleContentPosition={{minIndexForVisible: 0}}
            contentContainerStyle={[styles.listContent, {minHeight: listFloor, paddingBottom: space.lg + clearance}]}
            // 수정 요청의 까닭을 쓰는 칸이 자판 뒤로 숨지 않고, 보내기를 한 번에 누른다.
            automaticallyAdjustKeyboardInsets
            keyboardShouldPersistTaps="handled"
            refreshControl={refreshControl}
            {...scrollProps}
            testID="inbox-list"
          />
        )
      ) : feed.isLoading && feed.items.length === 0 && (filter !== 'mentions' || visibleMentionRenotify === null) ? underReceipt(
        <LoadingState label={formatMessage('inbox.route.phoneLoading')} testID="inbox-loading" />,
      ) : panelSurface !== null && feed.absent && feed.items.length === 0 ? underReceipt(
        <NoticeBlock
          headline={serverSurface(panelSurface).absentReason}
          detail={serverSurface(panelSurface).fallback}
          testID="inbox-unavailable"
        />,
      ) : feed.error && feed.items.length === 0 && (filter !== 'mentions' || visibleMentionRenotify === null) ? underReceipt(
        <ErrorState
          headline={formatMessage('inbox.route.phoneLoadFailed')}
          onRetry={feed.refetch}
          testID="inbox-error"
        />,
      ) : filteredMentionItems.length === 0 && (filter !== 'mentions' || visibleMentionRenotify === null) ? (
        <InboxEmptyState
          receipt={receiptNotice}
          keys={EMPTY_KEYS[filter]}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="inbox-empty"
        />
      ) : (
        <FlatList
          data={filteredMentionItems}
          keyExtractor={item => item.key}
          ListHeaderComponent={underReceipt(
            filter === 'mentions' && visibleMentionRenotify !== null ? (
              <MentionRenotifySection
                view={visibleMentionRenotify}
                directory={directoryQuery.directory}
                nowMs={nowMs}
                locale={locale}
                onPress={() => openMentionRenotify(visibleMentionRenotify)}
              />
            ) : null,
          )}
          renderItem={({item}) => (
            <FeedRow
              item={item}
              directory={directoryQuery.directory}
              channel={allChannels.find(candidate => uuidEq(candidate.id, item.channelId))}
              busy={
                marking.isPending &&
                marking.variables?.channelId === item.channelId &&
                marking.variables?.seq === item.seq
              }
              onPress={() => onRowPress(item)}
              onMarkRead={
                item.kind === 'mention' && item.seq !== undefined
                  ? () =>
                      marking.mutate({channelId: item.channelId, seq: item.seq as number})
                  : undefined
              }
              decision={renderDecision(item, false)}
            />
          )}
          contentContainerStyle={[styles.listContent, {paddingBottom: space.lg + clearance}]}
          refreshControl={refreshControl}
          {...scrollProps}
          testID="inbox-list"
        />
      )}
    </Screen>
  );
}

/** P1-A3 빈 상태(시안 `.empty`): 56pt 타일 · 17/22 제목 · 13/18 설명, 당겨서 새로고침 유지. */
function InboxEmptyState({
  receipt,
  keys,
  refreshControl,
  scrollProps,
  testID,
}: {
  /** 방금 정해진 것. 맨 위에 서고 함께 당겨진다. */
  receipt: React.ReactNode;
  keys: EmptyKeys;
  refreshControl: React.ReactElement<RefreshControlProps>;
  scrollProps: PullScrollProps;
  testID?: string;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  return (
    <ScrollView
      alwaysBounceVertical
      contentContainerStyle={PULL_FILL}
      refreshControl={refreshControl}
      {...scrollProps}
      testID={testID}>
      {receipt}
      <View style={styles.empty}>
        <View style={styles.emptyTile} accessibilityElementsHidden>
          <Image
            source={SHELL_ICONS.inbox}
            style={styles.emptyTileIcon}
            accessibilityElementsHidden
          />
        </View>
        <Sentence style={styles.emptyHeadline}>{formatMessage(keys.headlineKey)}</Sentence>
        {keys.detailKey === undefined ? null : <Sentence style={styles.emptyDetail}>{formatMessage(keys.detailKey)}</Sentence>}
      </View>
    </ScrollView>
  );
}

/**
 * 메일함의 한 줄 (#3663 · #7511 · #7512): 공용 `FeedListRow` 로 얼굴 44 · 이름 · 출처 · 시각 /
 * 미리보기 · 안 읽음 점을 그린다. 「전체」의 승인 줄에는 인라인 결정 컨트롤(`decision`)을 붙인다.
 */
function MailboxRow({
  entry,
  directory,
  channel,
  selfMemberId,
  decision,
  onPress,
}: {
  entry: MailboxEntry;
  directory: Directory;
  channel?: Channel;
  selfMemberId: string;
  decision?: React.ReactNode;
  onPress: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const view = mailboxRowView({
    entry,
    formatMessage,
    directory,
    channel,
    selfMemberId,
  });

  const agentCallScope = entry.hidden ? undefined : entry.task?.agentCall?.scope;
  const footnote =
    entry.task && (agentCallScope || entry.task.note || entry.task.managedBy) ? (
      <View style={styles.footnoteGroup}>
        {agentCallScope ? <Sentence style={styles.scope}>{agentCallScope}</Sentence> : null}
        {entry.task.note ? <Sentence style={styles.note}>{entry.task.note}</Sentence> : null}
        {entry.task.managedBy ? (
          <Sentence style={styles.managed}>
            {formatMessage('inbox.approval.phoneManagedBy', {name: entry.task.managedBy})}
          </Sentence>
        ) : null}
      </View>
    ) : undefined;

  return (
    <View testID={`mailbox-row-${entry.key}`}>
      <FeedListRow
        lead={view.lead}
        badge={view.badge}
        title={view.title}
        source={view.source}
        time={view.time}
        preview={view.preview}
        previewLines={view.previewLines}
        unread={view.unread}
        chevron={view.chevron}
        footnote={footnote}
        actions={decision}
        onPress={onPress}
        accessibilityLabel={view.accessibilityLabel}
        titleTestID={`mailbox-title-${entry.key}`}
        sourceTestID={`mailbox-source-${entry.key}`}
        previewTestID={`mailbox-preview-${entry.key}`}
        unreadTestID={`mailbox-unread-${entry.key}`}
      />
    </View>
  );
}

function AgentArrivalRow({
  notice,
  directory,
  actorFor,
  placeFor,
  nowMs,
  onPress,
}: {
  notice: AgentInviteNotice;
  directory: Directory;
  actorFor: ReturnType<typeof useFeedContext>['actorFor'];
  placeFor: ReturnType<typeof useFeedContext>['placeFor'];
  nowMs: number;
  onPress: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const view = agentArrivalRowView({
    notice,
    formatMessage,
    directory,
    actorFor,
    placeFor,
    nowMs,
  });

  return (
    <View testID={`mailbox-row-arrival-${notice.id}`}>
      <FeedListRow
        lead={view.lead}
        title={view.title}
        source={view.source}
        time={view.time}
        preview={view.preview}
        previewLines={view.previewLines}
        unread={view.unread}
        chevron={view.chevron}
        onPress={onPress}
        accessibilityLabel={view.accessibilityLabel}
        titleTestID={`mailbox-title-arrival-${notice.id}`}
        sourceTestID={`mailbox-source-arrival-${notice.id}`}
        previewTestID={`mailbox-preview-arrival-${notice.id}`}
        unreadTestID={`mailbox-unread-arrival-${notice.id}`}
      />
    </View>
  );
}

/**
 * 받은편지함 맨 위 「다시 알림」 묶음 한 줄 (A2 #7509 · 시안 R3-a/b).
 * 개수 숫자 없음, 칩·탭·앱 배지 수 변화 0, 줄 안 단추 없이 줄 전체를 누르면 원문으로 이동한다.
 */
const RENOTIFY_ROW_BADGE = 'renotify' as const;

function MentionRenotifySection({
  view,
  directory,
  nowMs,
  locale,
  onPress,
}: {
  view: MentionRenotifyMailboxView;
  directory: Directory;
  nowMs: number;
  locale: ReturnType<typeof useLocaleService>;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const {renotify, entry} = view;
  const sectionTitle = locale.formatMessage('inbox.renotify.sectionTitle');
  const sourceText = locale.formatMessage('inbox.renotify.sourceMention', {
    channel: entry.channelLabel,
  });
  const clock = formatRenotifyClockLabel(locale, renotify.requestedAtMs, nowMs);
  // 다시 부른 사람이 곧 쓴 사람이다: 신고한 글이면 때만 남는다(ADR-0241 D5).
  const metaText = entry.hidden ? clock : locale.formatMessage('inbox.renotify.metaLine', {name: entry.actor, time: clock});
  const lead = entry.hidden
    ? hiddenLead(entry.hiddenMark)
    : entry.actorMemberId !== undefined
      ? ({kind: 'member', directory, memberId: entry.actorMemberId} as const)
      : ({
          kind: 'fallback',
          isAgent: entry.actorIsAgent,
          initial: Array.from(entry.actor.trim())[0] ?? '',
        } as const);
  return (
    <View style={styles.renotifySection} testID="inbox-renotify-section">
      <View style={styles.renotifyHeader}>
        <GroupLabel>{sectionTitle}</GroupLabel>
      </View>
      <FeedWell>
        <FeedListRow
          lead={lead}
          badge={RENOTIFY_ROW_BADGE}
          title={entry.actor}
          source={sourceText}
          time={entry.timeLabel}
          preview={entry.preview}
          previewLines={2}
          unread
          onPress={onPress}
          footnote={
            <View style={styles.renotifyMeta}>
              <Image
                source={CONV_ICONS.bell}
                style={styles.renotifyMetaIcon}
                accessibilityElementsHidden
              />
              <Text style={styles.renotifyMetaText} numberOfLines={2}>
                {metaText}
              </Text>
            </View>
          }
          accessibilityLabel={locale.formatMessage('inbox.renotify.rowAriaLabel', {
            section: sectionTitle,
            actor: entry.actor,
            source: sourceText,
            time: entry.timeLabel,
            preview: entry.preview,
            meta: metaText,
          })}
          testID="inbox-renotify-row"
          unreadTestID="inbox-renotify-unread"
        />
      </FeedWell>
    </View>
  );
}

/**
 * 팀 기억 관리자 알림 줄 (장면 G6 ①, #7411 · #7511 · #7512).
 * 워크스페이스 관리자에게만 보이며, 누르면 읽음 처리 후 허용 목록 페이지를 연다.
 */
function TeamMemoryNoticeRow({
  notice,
  agentName,
  agentIsAgent,
  nowMs,
  onPress,
}: {
  notice: TeamMemoryAdminNotice;
  agentName?: string;
  agentIsAgent?: boolean;
  nowMs: number;
  onPress: () => void;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const view = teamMemoryNoticeRowView({
    notice,
    agentName,
    agentIsAgent,
    nowMs,
    formatMessage,
  });
  return (
    <View testID={`team-memory-notice-row-${notice.id}`}>
      <FeedListRow
        lead={view.lead}
        title={view.title}
        source={view.source}
        time={view.time}
        preview={view.preview}
        previewLines={view.previewLines}
        unread={view.unread}
        chevron={view.chevron}
        onPress={onPress}
        accessibilityLabel={view.accessibilityLabel}
        testID={`team-memory-notice-press-${notice.id}`}
        sourceTestID={`team-memory-notice-source-${notice.id}`}
        previewTestID={`team-memory-notice-preview-${notice.id}`}
        unreadTestID={`team-memory-notice-unread-${notice.id}`}
      />
    </View>
  );
}

/**
 * #7471 S11 신호 줄 3종(R12 안 집힌 신호 · R13 확인 기다림 · R14 주소가 멈춤).
 * 비관리자에게 주소 조작은 0개이며 관리자 안내만 표시한다(AC6).
 */
function SignalRow({
  signal,
  canManageAddress,
  nowMs,
}: {
  signal: InboxSignalItem;
  canManageAddress: boolean;
  nowMs: number;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const view = signalRowView({signal, nowMs, formatMessage});

  let actions: React.ReactNode = null;
  let footnote: React.ReactNode = null;

  if (!signal.settled) {
    if (signal.kind === 'unclaimed') {
      actions = (
        <View style={styles.signalActions} testID={`inbox-signal-actions-${signal.id}`}>
          <OutlineButton
            size="small"
            onCard
            label={formatMessage('inbox.signal.open')}
            onPress={() => signal.onOpen?.()}
            testID={`inbox-signal-open-${signal.id}`}
          />
          {signal.onOpenPr !== undefined && (
            <OutlineButton
              size="small"
              onCard
              label={formatMessage('inbox.signal.openPr')}
              onPress={() => signal.onOpenPr?.()}
              testID={`inbox-signal-open-pr-${signal.id}`}
            />
          )}
          <PrimaryButton
            size="small"
            label={formatMessage('inbox.signal.claim')}
            onPress={() => signal.onClaim?.()}
            testID={`inbox-signal-claim-${signal.id}`}
          />
        </View>
      );
    } else if (signal.kind === 'review_waiting') {
      actions = (
        <View style={styles.signalActions} testID={`inbox-signal-actions-${signal.id}`}>
          <PrimaryButton
            size="small"
            label={formatMessage('inbox.signal.openPr')}
            onPress={() => signal.onOpenPr?.()}
            testID={`inbox-signal-open-pr-${signal.id}`}
          />
        </View>
      );
    } else if (signal.kind === 'address_paused') {
      if (canManageAddress) {
        actions = (
          <View style={styles.signalActions} testID={`inbox-signal-actions-${signal.id}`}>
            <OutlineButton
              size="small"
              onCard
              label={formatMessage('inbox.signal.viewAddress')}
              onPress={() => signal.onViewAddress?.()}
              testID={`inbox-signal-view-address-${signal.id}`}
            />
            {signal.onResumeAutomation !== undefined && (
              <OutlineButton
                size="small"
                onCard
                label={formatMessage('inbox.signal.resumeAutomation')}
                onPress={() => signal.onResumeAutomation?.()}
                testID={`inbox-signal-resume-${signal.id}`}
              />
            )}
          </View>
        );
      } else {
        footnote = (
          <Sentence
            style={styles.managed}
            testID={`inbox-signal-admin-only-${signal.id}`}>
            {formatMessage('inbox.signal.adminOnlyNotice')}
          </Sentence>
        );
      }
    }
  }

  return (
    <View testID={`inbox-signal-row-${signal.id}`}>
      <FeedListRow
        lead={view.lead}
        title={view.title}
        source={view.source}
        time={view.time}
        preview={view.preview}
        previewLines={view.previewLines}
        unread={view.unread}
        chevron={view.chevron}
        footnote={footnote}
        actions={actions}
        onPress={signal.onPress}
        accessibilityLabel={view.accessibilityLabel}
        titleTestID={`inbox-signal-title-${signal.id}`}
        sourceTestID={`inbox-signal-source-${signal.id}`}
        previewTestID={`inbox-signal-preview-${signal.id}`}
        unreadTestID={`inbox-signal-unread-${signal.id}`}
      />
    </View>
  );
}

/**
 * 원장 보기(처리할 일 · 멘션 · 에이전트)의 한 줄 (#7511 · #7512).
 */
function FeedRow({
  item,
  directory,
  channel,
  busy,
  onPress,
  onMarkRead,
  decision,
}: {
  item: FeedItem;
  directory: Directory;
  channel?: Channel;
  busy: boolean;
  onPress: () => void;
  onMarkRead?: () => void;
  decision?: React.ReactNode;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  const view = feedItemRowView({item, formatMessage, directory, channel});

  const agentCallScope = item.hidden ? undefined : item.agentCall?.scope;
  const footnote =
    agentCallScope || item.note || item.managedBy ? (
      <View style={styles.footnoteGroup}>
        {agentCallScope ? <Sentence style={styles.scope}>{agentCallScope}</Sentence> : null}
        {item.note ? <Sentence style={styles.note}>{item.note}</Sentence> : null}
        {item.managedBy ? (
          <Sentence style={styles.managed}>
            {formatMessage('inbox.approval.phoneManagedBy', {name: item.managedBy})}
          </Sentence>
        ) : null}
      </View>
    ) : undefined;

  const trailingAction = onMarkRead ? (
    <OutlineButton
      size="small"
      label={formatMessage('inbox.mention.phoneMarkRead')}
      accessibilityLabel={formatMessage('inbox.mention.phoneMarkReadAccessible', {channel: item.channelLabel})}
      busy={busy}
      onPress={onMarkRead}
      testID={`mark-read-${item.key}`}
    />
  ) : undefined;

  return (
    <View testID={`feed-row-${item.key}`}>
      <FeedListRow
        lead={view.lead}
        badge={view.badge}
        title={view.title}
        source={view.source}
        time={view.time}
        preview={view.preview}
        previewOutcome={view.previewOutcome}
        previewLines={view.previewLines}
        unread={view.unread}
        chevron={view.chevron}
        footnote={footnote}
        actions={decision}
        trailingAction={trailingAction}
        onPress={onPress}
        accessibilityLabel={view.accessibilityLabel}
        sourceTestID={`feed-source-${item.key}`}
        previewTestID={`feed-preview-${item.key}`}
        previewOutcomeTestID={view.previewOutcome ? `feed-outcome-${item.key}` : undefined}
      />
    </View>
  );
}

const buildStyles = (color: Palette) =>
  StyleSheet.create({
    header: {
      flexDirection: 'row',
      alignItems: 'center',
      paddingTop: space.sm,
      paddingHorizontal: FEED_ROW.padX,
      minHeight: SHEET.headerRow,
    },
    largeTitle: {
      flex: 1,
      minWidth: 0,
      fontSize: font.display,
      lineHeight: line.display,
      fontWeight: '700',
      letterSpacing: FEED_ROW.largeTitleTracking,
      color: color.text,
    },
    quiet: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.sm,
      paddingVertical: FEED_ROW.padY,
      paddingHorizontal: FEED_ROW.padX,
    },
    quietIcon: {
      width: FEED_ROW.quietIcon,
      height: FEED_ROW.quietIcon,
      tintColor: color.icon,
    },
    quietText: {
      flex: 1,
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
    },
    empty: {
      alignItems: 'center',
      paddingTop: FEED_ROW.emptyPadTop,
      paddingHorizontal: FEED_ROW.emptyPadX,
      gap: space.sm,
    },
    emptyTile: {
      width: FEED_ROW.emptyTileSize,
      height: FEED_ROW.emptyTileSize,
      borderRadius: FEED_ROW.emptyTileRadius,
      backgroundColor: color.surface,
      boxShadow: color.elevationRest,
      alignItems: 'center',
      justifyContent: 'center',
    },
    emptyTileIcon: {
      width: FEED_ROW.emptyTileIcon,
      height: FEED_ROW.emptyTileIcon,
      tintColor: color.icon,
    },
    emptyHeadline: {
      marginTop: space.sm,
      fontSize: font.heading,
      lineHeight: line.heading,
      fontWeight: '600',
      color: color.text,
      textAlign: 'center',
    },
    emptyDetail: {
      fontSize: font.label,
      lineHeight: line.label,
      color: color.textMuted,
      textAlign: 'center',
      maxWidth: FEED_ROW.emptyMaxWidth,
    },
    loadMore: {
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
    },
    loadMoreLabel: {fontSize: font.label, color: color.textMuted},
    doneLoadMore: {
      minHeight: TOUCH_TARGET,
      alignItems: 'center',
      justifyContent: 'center',
      paddingHorizontal: FEED_ROW.cardPad,
      paddingVertical: space.xs,
    },
    doneLoadMoreLabel: {
      fontSize: font.label,
      lineHeight: line.label,
      fontWeight: '600',
      color: color.textMuted,
    },
    capped: {
      fontSize: font.meta,
      color: color.textFaint,
      paddingHorizontal: SAFE_GUTTER,
      paddingVertical: space.md,
    },
    listContent: {paddingBottom: space.lg, ...PULL_FILL},
    footnoteGroup: {gap: space.xs},
    note: {fontSize: font.meta, color: color.warn},
    // 허락하기 전에 읽어야 하는 말이라 흐린 글자를 쓰지 않는다.
    scope: {fontSize: font.meta, color: color.textMuted},
    managed: {fontSize: font.meta, color: color.textFaint},
    receipt: {fontSize: font.meta, color: color.text, paddingBottom: space.md},
    openWrap: {alignSelf: 'flex-start'},
    askRecord: {minHeight: TOUCH_TARGET, justifyContent: 'center', padding: space.md},
    signalActions: {
      width: '100%',
      flexShrink: 1,
      minWidth: 0,
      flexDirection: 'row',
      flexWrap: 'wrap',
      gap: FEED_ROW.actionsGap,
    },
    pressed: {backgroundColor: color.surfacePressed},
    renotifySection: {paddingBottom: space.md},
    renotifyHeader: {paddingHorizontal: SAFE_GUTTER, paddingTop: space.xs, paddingBottom: space.xs},
    renotifyMeta: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: space.xs,
    },
    renotifyMetaIcon: {
      width: 12,
      height: 12,
      tintColor: color.textMuted,
    },
    renotifyMetaText: {
      flex: 1,
      fontSize: font.meta,
      color: color.textMuted,
    },
  });
