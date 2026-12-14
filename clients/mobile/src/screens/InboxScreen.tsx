import type {PlainMessageKey} from '@momo/core/i18n/keys';
import type {TeamMemoryAdminNotice} from '@momo/core/features/inbox/serverInbox';
import {AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS} from '@momo/core/features/memory/agentGrantsCopyKeys';
import {memberFor} from '@momo/core/features/workspace/directory';
import {
  isSurfaceProvided,
  serverSurface,
  type SurfaceId,
} from '@momo/core/features/capabilities/serverSurfaces';
import {CONNECTION_KEYS} from '@momo/core/features/connection/copyKeys';
import {
  entryAriaLabel,
  filterMailbox,
  mailboxCounts,
  mailboxFilterLabelKey,
  type MailboxEntry,
  type MailboxFilter,
} from '@momo/core/features/inbox/mailbox';
import {mailboxSourceLine} from '@momo/core/features/inbox/source';
import {
  agentsFeedPartial,
  approvalOpensOnCard,
  availableInboxFilters,
  filterLabelKey,
  parseFilter,
  relativeLabel,
  type FeedItem,
  type InboxFilter,
} from '@momo/core/features/inbox/model';
import type {DecisionOutcome} from '@momo/core/features/timeline/approvalDecision';
import {focusManager, useMutation} from '@tanstack/react-query';
import React, {useCallback, useEffect, useMemo, useRef, useState} from 'react';
import {
  AccessibilityInfo,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import {
  EmptyState,
  ErrorState,
  LoadingState,
  NoticeBlock,
  Screen,
  ScreenHeader,
  TapRow,
} from '../design/atoms';
import {PULL_FILL, usePullRefresh} from '../design/refresh';
import {ds2Radius, font, line, radius, SAFE_GUTTER, space, TOUCH_TARGET, type Palette} from '../design/tokens';
import {useStyles} from '../design/theme';
import {useFormatMessage} from '../i18n/useFormatMessage';
import {SET_ID, SET_WORD} from '../features/expressions/setWords';
import {
  ApprovalDecision,
  decisionReceiptCopy,
} from '../features/inbox/ApprovalDecision';
import {ShellConnectionStrip} from '../features/connection/ShellConnectionStrip';
import {APPROVAL_OFFLINE_KEY, useOnline} from '../features/inbox/useOnline';
import {usePhoneNeedsMe} from '../features/inbox/useNeedsMe';
import {
  useInvalidateMailbox,
  useMailbox,
  useMarkInboxItemRead,
  useMarkTeamMemoryNoticeRead,
} from '../features/inbox/useMailbox';
import {
  canShowTeamMemoryNoticeEntry,
  filterVisibleTeamMemoryNotices,
} from '../features/memory/agentGrantsPhoneModel';
import {useDirectory} from '../features/workspace/queries';
import {useNow} from '../lib/useNow';
import {
  useAgentFeed,
  useInvalidateApprovals,
  useInvalidateInboxLedgers,
  useMarkRead,
  useMentions,
  useNeedsAction,
  type Feed,
} from '../features/inbox/useInbox';
import {PauseBanner} from '../features/profile/PauseBanner';
import {haptics} from '../lib/haptics';
import {useTabBarClearance} from '../shell/ShellChrome';
import {useSession} from '../session/useSession';

// =============================================================================
// 인박스 — "무엇이 나를 기다리는가".
//
// ## The honest shape of this screen on THIS server
//
// ADR-0137 D5 names 승인 as one of v0's two axes, and this screen is where it
// lands. Whether it lands TODAY is not this file's opinion:
// `@momo/core/features/capabilities/serverSurfaces` is the one place that judges
// which surfaces this server carries, and everything below is gated on
// `isSurfaceProvided('approvals')`.
//
// While that judgement is false, `availableInboxFilters` removes two of the
// three tabs and what remains is 멘션. Two consequences are stated on the screen
// rather than hidden:
//
//   * with one filter left there is no tab bar. One tab is not a choice, and
//     drawing it would suggest the other two are somewhere nearby.
//   * a short notice says, in the words `serverSurface('approvals')` already
//     carries, that this server does not record approval decisions yet, and what
//     to do instead. An empty "결정 대기" list would have read as "결정할 것이
//     없다" — a claim we cannot make.
//
// The code for all three feeds is present and gated. When those routes land, the
// change is one `provided: false` in the core's table and this screen grows its
// tabs back with no edit here. That is what that table is for.
//
// ## 결정은 여기서 한다 (goal M-AP1)
//
// 이 화면은 승인을 **목록으로 보여주기만 하고 결정은 못 하는** 상태로 출하됐다.
// 이유는 취향이 아니라 검증 불가였다: 결정 엔드포인트가 이 서버에 없어서 되돌릴
// 수 없는 컨트롤을 한 번도 눌러보지 못한 채 내보내야 했다. 서버가 그 경로를
// 실었으므로(#979) 그 보류를 푼다.
//
// 결정에 필요한 사실 — 누가, 무엇을, 언제까지, 되돌릴 수 있는지 — 은 이미 이 행에
// 전부 있다. 그래서 결정도 여기서 한다. 컨트롤은 `ApprovalDecision`이고, 그것은
// 잠금화면 알림이 이미 쓰는 core의 `decideApproval`을 그대로 부른다 — 두 번째
// 구현이 아니라 두 번째 호출자다(`src/push/notifications.ts:133`).
//
// 세 갈래로만 붙는다:
//
//   * `결정 대기` 탭의 **대기 중** 승인 행 → 컨트롤. `approvalId`는 core가 대기
//     행에만 싣는다(`features/inbox/model.ts:152`), 그래서 이미 끝난 결정에는
//     컨트롤이 붙을 자리 자체가 없다.
//   * 같은 행이 `에이전트` 탭에 있을 때 → 컨트롤 없이 어디서 결정하는지 한 줄.
//     그 탭은 "내 에이전트가 무엇을 했는가"의 기록이지 결정하는 자리가 아니다.
//   * 서버가 승인을 아직 안 실었을 때 → 예전 그대로, 데스크톱에서 하라고 말한다.
//
// 오프라인이면 버튼을 그대로 두지 않는다. 15초 뒤 실패로 반박당할 컨트롤이고,
// 말없이 치우면 무엇이 사라졌는지 알 수 없다 — 자리는 지키고 이유를 말한다.
// =============================================================================

/**
 * 각 탭이 서 있는 표면. 미제공을 말하려면 **무엇이** 미제공인지 이름을 댈 수 있어야
 * 한다 (3R N-A, 웹 `InboxRoute`의 같은 표와 같은 값).
 *
 * 멘션이 `null`인 것은 빠뜨린 것이 아니다: 그 탭은 read-state 투영과 메시지 읽기
 * 위에 서 있고 둘 다 어느 서버에나 있다. 이름 댈 표면이 없는 탭은 미제공이 될 수
 * 없으므로 접을 곳도 없다.
 */
const PANEL_SURFACE: Record<InboxFilter, SurfaceId | null> = {
  'needs-action': 'approvals',
  mentions: null,
  agents: 'agentRunHistory',
};

const EMPTY_KEYS: Record<InboxFilter, {headlineKey: PlainMessageKey; detailKey: PlainMessageKey}> = {
  'needs-action': {
    headlineKey: 'inbox.empty.phoneTaskHeadline',
    detailKey: 'inbox.empty.taskDetail',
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

/**
 * 폰의 칩 = 메일함 보기 셋(전체·안 읽음·DM·스레드, 웹과 같은 core 모델) + 지금까지의
 * 원장 보기(결정 대기·멘션·에이전트). 폰 1차는 「목록 + 이동」이라, 메일함 보기의
 * 줄은 눌러서 그 대화로 간다(대화를 여는 것이 읽음 광고다). 결정 컨트롤과 멘션
 * 읽음 처리는 원장 보기에 그대로 있다 — 두 번째 구현을 만들지 않는다.
 */
type MailboxView = Extract<
  MailboxFilter,
  'all' | 'unread' | 'reply' | 'dm' | 'thread'
>;
const MAILBOX_VIEWS: readonly MailboxView[] = [
  'all',
  'unread',
  'reply',
  'dm',
  'thread',
];
/** 「답글」은 서버 투영에만 있는 종류다. 구 서버에서는 언제나 빈 칩이라 세우지 않는다. */
function mailboxViewsFor(source: string): readonly MailboxView[] {
  return source === 'server'
    ? MAILBOX_VIEWS
    : MAILBOX_VIEWS.filter(view => view !== 'reply');
}
type Tab = MailboxView | InboxFilter;

function isMailboxView(tab: Tab): tab is MailboxView {
  return (MAILBOX_VIEWS as readonly string[]).includes(tab);
}

function tabLabelKey(tab: Tab) {
  return isMailboxView(tab) ? mailboxFilterLabelKey(tab) : filterLabelKey(tab);
}

function mailboxEmptyKeys(
  view: MailboxView,
  source: string,
): {headlineKey: PlainMessageKey; detailKey: PlainMessageKey} {
  switch (view) {
    case 'all':
      return {
        headlineKey: 'inbox.empty.allHeadline',
        detailKey:
          'inbox.empty.allDetail',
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
        detailKey:
          'inbox.empty.replyDetail',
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

export default function InboxScreen({
  active = true,
  onOpenConversation,
  onOpenTeamMemoryGrants,
}: {
  /**
   * 지금 이 탭이 보이는가 (goal RN-B4d / #1020).
   *
   * 이 화면은 언마운트되지 않는다 — `AppShell` 이 탭을 `display:'none'` 으로 숨기고
   * 마운트는 유지한다(그래야 탭 전환이 즉시다). 그 대가로 **탭을 여는 것이 마운트가
   * 아니고**, react-query 가 재조회를 걸 계기가 사라진다. 그래서 「보이게 되었다」를
   * prop 으로 받아 그 순간에 원장을 다시 읽는다.
   *
   * 리얼타임 무효화(`AgentWorkingRail`)가 이미 대부분을 덮지만 이것이 남아야 하는
   * 이유가 있다: 백그라운드 정책이 소켓을 세워 둔 동안 도착한 것, 그리고 이 화면이
   * 처음 마운트되기 전에 일어난 것. 그 둘은 레일이 볼 수 없고, 사람이 탭을 여는 그
   * 순간이 「지금 결정할 일이 없습니다」가 참인지 물어보기 가장 좋은 때다.
   *
   * 기본값 `true`: 이 화면을 단독으로 마운트하는 테스트·표면에서 「보이지 않는다」가
   * 조용한 기본값이 되면, 재조회가 사라진 것을 아무도 알아채지 못한다.
   */
  active?: boolean;
  onOpenConversation: (
    channelId: string,
    title: string,
    anchor?: {messageId: string; seq: number},
  ) => void;
  /** 팀 기억 관리자 알림 줄을 눌렀을 때 허용 목록 페이지를 연다(#7411). */
  onOpenTeamMemoryGrants?: () => void;
}): React.JSX.Element {
  // 셸 안의 탭이면 바닥 위에 투명하게 서고, 목록 끝을 탭바만큼 비운다(ADR-0189 D1).
  const clearance = useTabBarClearance();
  const styles = useStyles(buildStyles);
  const {member, workspaceId} = useSession();
  const directoryQuery = useDirectory(workspaceId);
  const viewerRole = memberFor(directoryQuery.directory, member.id)?.role;
  const nowMs = useNow();

  const availableFilters = useMemo(
    () => availableInboxFilters(surface => isSurfaceProvided(surface)),
    [],
  );
  const [tab, setTab] = useState<Tab>('all');
  const mailboxActive = isMailboxView(tab);
  // 원장 보기에서만 쓰는 값. 메일함 보기일 때는 첫 원장 탭으로 둔다(훅 호출은 항상 같다).
  const filter: InboxFilter = isMailboxView(tab)
    ? parseFilter(null, availableFilters)
    : tab;
  const approvals = serverSurface('approvals');
  const approvalsProvided = isSurfaceProvided('approvals');
  // 반쪽 원장 고지 (3R N-B). 판정은 core의 한 벌이고 웹이 같은 것을 쓴다.
  const runHistoryMissing = agentsFeedPartial(surface =>
    isSurfaceProvided(surface),
  );
  const runHistory = serverSurface('agentRunHistory');

  // 배선은 `useOnline` 이 든다 — 승인 컨트롤이 서는 화면이 둘이 됐고, 같은
  // 컨트롤이 화면마다 다른 오프라인 결을 가지면 그것은 어휘 분열이다.
  const online = useOnline();
  const formatMessage = useFormatMessage();

  // 필터 칩의 수는 탭 알약과 **같은 합**의 두 몫이다(#3342): 결정 대기 + 멘션 = 알약.
  // 칩이 자기 수를 따로 세면 알약은 3, 칩 둘은 2와 2를 말하게 된다.
  const needsMe = usePhoneNeedsMe();
  // 서버 경로는 읽어 온 쪽만 알 수 있어 종류별 수를 지어내지 않는다.
  const chipCount = (value: Tab): number =>
    isMailboxView(value)
      ? mailbox.source === 'server'
        ? 0
        : mailboxCount[value]
      : value === 'needs-action'
        ? needsMe.approvals
        : value === 'mentions'
          ? needsMe.mentions
          : 0;

  // All three are mounted; `enabled` decides which ones actually fetch. Same
  // shape as the web route, so a tab switch is instant on a warm cache instead
  // of remounting a hook tree.
  // 결정 대기 원장은 항상 읽는다: 「전체」 목록의 처리할 일과 이 탭이 같은 쿼리를 쓰고,
  // 탭을 옮길 때마다 관찰자가 켜졌다 꺼지면 없는 경로(404)를 다시 묻게 된다.
  const needsAction = useNeedsAction(approvalsProvided);
  const mentions = useMentions(!mailboxActive && filter === 'mentions');
  const agentFeed = useAgentFeed(!mailboxActive && filter === 'agents', member.id);
  const mailbox = useMailbox(mailboxActive, isMailboxView(tab) ? tab : 'all');
  const tabs = useMemo<Tab[]>(
    () => [...mailboxViewsFor(mailbox.source), ...availableFilters],
    [mailbox.source, availableFilters],
  );
  const markItemRead = useMarkInboxItemRead();
  const markTeamMemoryNoticeRead = useMarkTeamMemoryNoticeRead();
  const mailboxCount = useMemo(
    () => mailboxCounts(mailbox.entries),
    [mailbox.entries],
  );
  const mailboxShown = useMemo(
    () => (mailboxActive ? filterMailbox(mailbox.entries, tab) : []),
    [mailbox.entries, mailboxActive, tab],
  );
  const canShowTeamMemoryEntry = canShowTeamMemoryNoticeEntry({
    teamMemoryProvided: isSurfaceProvided('teamMemory'),
    directoryReady: !directoryQuery.isPending,
    role: viewerRole,
    hasHandler: onOpenTeamMemoryGrants !== undefined,
  });
  const visibleTeamMemoryNotices = useMemo(
    () =>
      mailboxActive
        ? filterVisibleTeamMemoryNotices(
            mailbox.teamMemoryNotices,
            tab,
            canShowTeamMemoryEntry,
          )
        : [],
    [mailboxActive, mailbox.teamMemoryNotices, tab, canShowTeamMemoryEntry],
  );

  const feed: Feed =
    filter === 'needs-action' ? needsAction : filter === 'agents' ? agentFeed : mentions;
  const panelSurface = PANEL_SURFACE[filter];

  // 당겨서 새로고침 (goal RN-B4b / #1026). 각 탭은 이미 자기를 다시 읽는 법을
  // 알고 있으므로(`feed.refetch` = 무효화), 당김은 그것을 부르는 새 입구일 뿐이다 —
  // 탭을 바꾸면 대상도 함께 바뀐다.
  //
  // 실패하면 그 한 줄(`notice`)이 목록 위에 남는다(#3992): 캐시된 항목이 있으면 실패해도 화면 어디에도 흔적이
  // 없어서, 눈을 돌린 사람이 놓치기 쉽다. 탭을 옮기면(`resetKey`) 다른 목록의 일이라 거두고, 탭이 숨으면(`active`) 거둔다.
  const {refreshControl, scrollProps, notice} = usePullRefresh(
    mailboxActive ? mailbox.refetch : feed.refetch,
    'inbox-refresh',
    {active, resetKey: tab},
  );

  // 탭이 열리는 순간 원장을 다시 읽는다 (#1020). `active` 가 거짓→참으로 바뀔 때만
  // 돈다: 참인 채로 다시 그려지는 것(필터 전환, 결정 한 번)은 여는 것이 아니다.
  //
  // 두 경우에는 묻지 않는다. 둘 다 「다시 묻는 것이 답을 바꾸지 못한다」이다:
  //
  //   * **이미 묻고 있는 중**(`isLoading`) — 첫 조회가 날아가고 있다면 낡은 것은
  //     아무것도 없다. 여기서 무효화하면 같은 답을 두 번 받으러 가는 왕복이 하나
  //     늘 뿐이고, 폰에서 그 왕복은 라디오를 켠다.
  //   * **서버가 그 경로를 모른다고 답했다**(`absent`) — 404/405/501 은 두 번 물어도
  //     같은 답이 온다. `retryUnlessAbsent` 가 그래서 재시도를 끄는 것이고, 탭을
  //     열 때마다 그 판정을 뒤집으면 그 결정이 무의미해진다.
  const invalidateLedgers = useInvalidateInboxLedgers();
  const feedStateRef = useRef({isLoading: feed.isLoading, absent: feed.absent});
  feedStateRef.current = {isLoading: feed.isLoading, absent: feed.absent};

  // 서버 목록(「전체」·DM·답글·스레드 칩)은 서버가 아는 읽음을 **받아 둔** 값이다 (#5331). 채널 읽음 위치로 읽은 것은
  // 점이 그 위치와 합쳐져(`serverEntry`의 `lastReadSeq`) 목록이 낡아도 맞는다. 그러나 다른 기기가 항목 하나만 읽음으로
  // 누른 것(채널 위치는 안 움직인다)과 새로 생긴 항목은 목록을 다시 읽어야만 온다 — 이 숨은 탭의 쿼리는 그럴 계기가
  // 없었다(탭을 여는 것은 마운트가 아니고, 폰은 `refetchOnWindowFocus`를 꺼 두었다). 그래서 탭이 보이게 되는 순간과 앱이
  // 앞으로 돌아오는 순간에 서버 답으로 맞춘다. 첫 조회가 나는 중이면 그 조회에 합쳐지고(첫 조회는 끊기지 않는다),
  // 서버 투영이 아닌 경로(구 서버 조합)는 쿼리가 꺼져 있어서 무효화가 아무것도 다시 읽지 않는다.
  const refreshMailbox = useInvalidateMailbox();

  const wasActiveRef = useRef(false);
  useEffect(() => {
    if (!active) {
      wasActiveRef.current = false;
      return;
    }
    if (wasActiveRef.current) return;
    wasActiveRef.current = true;
    void refreshMailbox();
    if (feedStateRef.current.isLoading || feedStateRef.current.absent) return;
    invalidateLedgers();
  }, [active, invalidateLedgers, refreshMailbox]);

  // `focusManager`는 `installReactQueryBridges`가 앱 상태에 이어 둔다(앞으로 = 포커스).
  useEffect(() => {
    if (!active) return undefined;
    return focusManager.subscribe(focused => {
      if (focused) void refreshMailbox();
    });
  }, [active, refreshMailbox]);

  const markRead = useMarkRead();
  const marking = useMutation({
    // 멘션 하나를 치운 것은 채널을 연 것이 아니다 (ADR-0178 D6). 이 광고가
    // `explicit_open` 을 들면 데스크탑에서 건 「여기부터 안 읽음」이 그 방을 한
    // 번도 안 연 사람의 손에서 지워진다.
    mutationFn: ({channelId, seq}: {channelId: string; seq: number}) =>
      markRead(channelId, seq, 'inbox_mention'),
  });

  const onRowPress = useCallback(
    (item: FeedItem) => {
      onOpenConversation(item.channelId, item.channelLabel);
    },
    [onOpenConversation],
  );

  // 결정이 기록되면 그 행은 대기 목록에서 사라진다. 사라지는 것만으로는 무엇이
  // 됐는지 알 수 없으므로, 원장이 답한 그대로 한 줄을 남기고 목록을 다시 읽는다.
  //
  // ## 영수증은 결정한 그 행 자리에 (2R H3/M6)
  //
  // 1R은 화면 맨 위 한 칸에 적었다. 두 가지가 틀렸다: 목록을 내려 결정한 사람의
  // 눈은 그 행에 있는데 답은 화면 위쪽에 뜨고, 두 번째 결정이 첫 번째 영수증을
  // 덮어써서 무엇이 어떻게 됐는지 하나가 사라졌다. 그래서 영수증은 **승인 id로
  // 키를 잡아** 그 행 자리에 그린다. 그 행이 원장 재조회로 목록에서 빠지면
  // 영수증만 남으므로, 갈 곳 없는 영수증은 위쪽 알림으로 올려 보낸다 — 사라지는
  // 것과 답을 못 본 것은 다르다.
  const invalidateApprovals = useInvalidateApprovals();
  const [receipts, setReceipts] = useState<{id: string; note: string}[]>([]);
  const onDecided = useCallback(
    (approvalId: string, outcome: DecisionOutcome) => {
      const note = decisionReceiptCopy(outcome, formatMessage);
      setReceipts(previous => [
        ...previous.filter(entry => entry.id !== approvalId),
        {id: approvalId, note},
      ]);
      // 결과도 말해 준다 (2R H3). 무장은 알리고 결과는 알리지 않으면, 화면을 보지
      // 않는 사람에게는 되돌릴 수 없는 행동이 소리 없이 끝난 것이 된다.
      AccessibilityInfo.announceForAccessibility(note);
      invalidateApprovals();
    },
    [formatMessage, invalidateApprovals],
  );
  const dismissReceipt = useCallback((approvalId: string) => {
    setReceipts(previous => previous.filter(entry => entry.id !== approvalId));
  }, []);

  // 목록에 아직 남아 있는 행의 영수증은 그 행이 그린다. 여기 남는 것은 행이
  // 사라진 뒤의 영수증뿐이다.
  const visibleApprovalIds = useMemo(
    () => new Set(feed.items.map(item => item.approvalId).filter(Boolean)),
    [feed.items],
  );
  const orphanReceipts = receipts.filter(
    entry => !visibleApprovalIds.has(entry.id),
  );

  // 한 행에 결정 컨트롤을 붙일지, 대신 무슨 말을 할지. 판정이 행 안이 아니라
  // 여기 있는 이유: 어느 탭인지·서버가 승인을 싣는지·지금 연결돼 있는지는 전부
  // 화면이 아는 사실이고, 행은 자기 항목만 안다.
  const renderDecision = useCallback(
    (item: FeedItem): React.ReactNode => {
      if (item.kind !== 'approval' || !item.pending) return null;
      // 서버가 승인 결정을 아직 기록하지 않는다면 예전 문장 그대로. 없는 경로에
      // 컨트롤을 세우는 것이 이 화면이 원래 거절했던 바로 그 일이다.
      if (!approvalsProvided) {
        return (
          <Text style={styles.managed} testID={`decision-elsewhere-${item.key}`}>
            {formatMessage('inbox.approval.phoneDecideOnDesktop')}
          </Text>
        );
      }
      // `approvalId`는 core가 대기 행에만 싣는다. 없으면 결정할 대상이 없다는
      // 뜻이므로 컨트롤도 없다.
      if (item.approvalId === undefined) return null;
      // 이모티콘 세트의 두 카드(계획 카드·세트 카드)는 받은함에서 승인·거부로 결정하지 않는다(ADR-0218 §12 L2.5·보안 검수 R2-H1, planner 11-07 #5463):
      // 계획 카드의 「이대로 만들기」는 썸네일·고지를 본 채로, 세트 카드는 칸을 고른 채로만 결정된다. 줄에는 「열기」 하나만 서고, 누르면 그 대화의 그 카드로
      // 간다. 열기는 결정이 아니라 이동이라 어느 탭에서도 연결이 끊겨도 선다(웹 받은함과 같은 순서: 결정 없음 → 열기 → 오프라인 → 결정).
      if (approvalOpensOnCard(item)) {
        return (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('inbox.approval.open')}
            onPress={() =>
              onOpenConversation(
                item.channelId,
                item.channelLabel,
                item.messageId !== undefined && item.seq !== undefined
                  ? {messageId: item.messageId, seq: item.seq}
                  : undefined,
              )
            }
            style={({pressed}) => [styles.openButton, pressed && styles.openPressed]}
            testID={SET_ID.inboxOpen(item.key)}>
            <Text style={styles.openLabel}>{formatMessage('inbox.approval.open')}</Text>
          </Pressable>
        );
      }
      if (filter !== 'needs-action') {
        return (
          <Text style={styles.managed} testID={`decision-elsewhere-${item.key}`}>
            {formatMessage('inbox.approval.phoneDecideInTab')}
          </Text>
        );
      }
      // 이 행에서 방금 결정했다면 컨트롤 자리에 그 답을 둔다. 같은 행에 컨트롤과
      // 영수증이 함께 있으면 이미 끝난 결정을 다시 누를 수 있다는 뜻이 된다.
      const receipt = receipts.find(entry => entry.id === item.approvalId);
      if (receipt) {
        return (
          <Text style={styles.receipt} testID={`decision-receipt-${item.key}`}>
            {receipt.note}
          </Text>
        );
      }
      if (!online) {
        return (
          <Text style={styles.managed} testID={`decision-offline-${item.key}`}>
            {formatMessage(APPROVAL_OFFLINE_KEY)}
          </Text>
        );
      }
      return (
        <ApprovalDecision
          approvalId={item.approvalId}
          execution={item.execution ?? null}
          deadlinePassed={item.deadlinePassed}
          onSettled={outcome => onDecided(item.approvalId as string, outcome)}
          testIDPrefix={`inbox-approval-${item.approvalId}`}
        />
      );
    },
    [approvalsProvided, filter, formatMessage, onDecided, onOpenConversation, online, receipts, styles],
  );

  return (
    <Screen onCanvas={clearance > 0}>
      <ScreenHeader title={formatMessage('inbox.route.title')} />

      {/* 알림이 멈춰 있으면 그 사실이 이 화면 맨 위에 한 줄로 선다(ADR-0204 D3, #3923). */}
      <PauseBanner
        workspaceId={member.workspaceId}
        selfId={member.id}
        active={active}
      />

      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        accessibilityRole="tablist"
        accessibilityLabel={formatMessage('inbox.filter.tabsLabel')}
        style={styles.tabsScroll}
        contentContainerStyle={styles.tabs}>
        {tabs.map(value => (
          <Pressable
            key={value}
            accessibilityRole="tab"
            accessibilityState={{selected: value === tab}}
            accessibilityLabel={
              chipCount(value) > 0
                ? formatMessage('inbox.filter.tabWithCount', {
                    label: formatMessage(tabLabelKey(value)),
                    count: chipCount(value),
                  })
                : formatMessage(tabLabelKey(value))
            }
            onPress={() => {
              // 이미 고른 칩을 다시 누르는 것은 값이 넘어가는 것이 아니다.
              if (value !== tab) haptics.selection();
              setTab(value);
            }}
            style={({pressed}) => [
              styles.tab,
              value === tab && styles.tabActive,
              pressed && styles.pressed,
            ]}
            testID={`inbox-tab-${value}`}>
            <View style={styles.tabInner}>
              <Text
                style={[styles.tabLabel, value === tab && styles.tabLabelActive]}>
                {formatMessage(tabLabelKey(value))}
              </Text>
              {chipCount(value) > 0 ? (
                <View style={styles.tabCount} testID={`inbox-tab-count-${value}`}>
                  <Text
                    style={styles.tabCountLabel}
                    importantForAccessibility="no"
                    accessibilityElementsHidden>
                    {chipCount(value) > 99 ? '99+' : String(chipCount(value))}
                  </Text>
                </View>
              ) : null}
            </View>
          </Pressable>
        ))}
      </ScrollView>

      {!approvalsProvided ? (
        <NoticeBlock
          headline={approvals.absentReason}
          detail={approvals.fallback}
          testID="approvals-absent"
        />
      ) : null}

      {orphanReceipts.map(entry => (
        <NoticeBlock
          key={entry.id}
          headline={entry.note}
          onDismiss={() => dismissReceipt(entry.id)}
          testID="inbox-decision-note"
        />
      ))}

      {/* 셸 띠(#5222): 기기 오프라인·서버에 닿지 못함이면 홈·에이전트와 같은 문장·같은 단추로 여기서도 말한다. */}
      <ShellConnectionStrip />

      {/* 기기가 오프라인이면 띠가 「오프라인이에요」를 말하고, 이 줄은 **무엇이 얼마나 낡았는지**만 말한다(감사 문서 §6.2 P3).
          같은 원인을 두 줄이 되풀이하지 않는다. */}
      {!online ? (
        <NoticeBlock
          headline={
            (mailboxActive ? mailbox.updatedAtMs : feed.updatedAtMs) > 0
              ? formatMessage(CONNECTION_KEYS.lastSynced, {
                  relativeTime: relativeLabel(
                    formatMessage,
                    mailboxActive ? mailbox.updatedAtMs : feed.updatedAtMs,
                    Date.now(),
                  ),
                })
              : formatMessage(CONNECTION_KEYS.neverSynced)
          }
          testID="inbox-offline"
        />
      ) : null}

      {/* 반쪽인 채로 조용한 것과 조용한 것은 다르다 (3R N-B). 목록은 그대로 둔다 —
          있는 절반을 감추는 것은 반대 방향의 같은 거짓말이다. */}
      {!mailboxActive && filter === 'agents' && runHistoryMissing ? (
        <NoticeBlock
          headline={runHistory.absentReason}
          detail={formatMessage('inbox.approval.phoneRecordedOnly')}
          testID="inbox-agents-partial"
        />
      ) : null}

      {notice}

      {mailboxActive ? (
        // 로딩·오류는 **이 칩에 보일 줄**이 없을 때만 말한다. 전체 항목 수(`entries`)로 가르면 서버 경로가
        // 합쳐 둔 승인이 다른 칩(DM·스레드)의 로딩·오류를 가린다 — 그 칩은 승인을 담지 않는다(#5116).
        mailbox.isLoading && mailboxShown.length === 0 && visibleTeamMemoryNotices.length === 0 ? (
          <LoadingState label={formatMessage('inbox.route.phoneLoading')} testID="inbox-loading" />
        ) : mailbox.error && mailboxShown.length === 0 && visibleTeamMemoryNotices.length === 0 ? (
          <ErrorState
            headline={formatMessage('inbox.route.phoneLoadFailed')}
            onRetry={mailbox.refetch}
            testID="inbox-error"
          />
        ) : mailboxShown.length === 0 && visibleTeamMemoryNotices.length === 0 ? (
          <EmptyState
            headline={formatMessage(mailboxEmptyKeys(tab as MailboxView, mailbox.source).headlineKey)}
            detail={formatMessage(mailboxEmptyKeys(tab as MailboxView, mailbox.source).detailKey)}
            refreshControl={refreshControl}
            scrollProps={scrollProps}
            testID="inbox-empty"
          />
        ) : (
          <FlatList
            data={mailboxShown}
            keyExtractor={entry => entry.key}
            ListHeaderComponent={
              visibleTeamMemoryNotices.length > 0 ? (
                <>
                  {visibleTeamMemoryNotices.map(item => (
                    <TeamMemoryNoticeRow
                      key={item.id}
                      notice={item}
                      agentName={
                        item.agentMemberId !== undefined
                          ? memberFor(directoryQuery.directory, item.agentMemberId)?.displayName
                          : undefined
                      }
                      nowMs={nowMs}
                      onPress={() => {
                        markTeamMemoryNoticeRead(item);
                        onOpenTeamMemoryGrants?.();
                      }}
                    />
                  ))}
                </>
              ) : null
            }
            renderItem={({item}) => (
              <MailboxRow
                entry={item}
                onPress={() => {
                  markItemRead(item);
                  onOpenConversation(item.channelId, item.channelLabel);
                }}
              />
            )}
            onEndReached={mailbox.hasMore ? mailbox.fetchMore : undefined}
            onEndReachedThreshold={0.5}
            ListFooterComponent={
              <>
                {mailbox.capped ? (
                  <Text style={styles.capped} testID="inbox-capped">
                    {formatMessage('inbox.route.phonePartialLoad')}
                  </Text>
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
            contentContainerStyle={[styles.listContent, {paddingBottom: space.lg + clearance}]}
            refreshControl={refreshControl}
            {...scrollProps}
            testID="inbox-list"
          />
        )
      ) : feed.isLoading && feed.items.length === 0 ? (
        <LoadingState label={formatMessage('inbox.route.phoneLoading')} testID="inbox-loading" />
      ) : panelSurface !== null && feed.absent && feed.items.length === 0 ? (
        // 서버가 "그런 경로 없다"고 **직접 답한** 경우다 (3R N-A). 오류가 아니므로
        // 붉게 그리지 않고, 다시 시도할 것이 없으므로 재시도를 주지 않는다 —
        // 그 버튼은 영영 같은 답을 받는다.
        <NoticeBlock
          headline={serverSurface(panelSurface).absentReason}
          detail={serverSurface(panelSurface).fallback}
          testID="inbox-unavailable"
        />
      ) : feed.error && feed.items.length === 0 ? (
        <ErrorState
          headline={formatMessage('inbox.route.phoneLoadFailed')}
          onRetry={feed.refetch}
          testID="inbox-error"
        />
      ) : feed.items.length === 0 ? (
        <EmptyState
          headline={formatMessage(EMPTY_KEYS[filter].headlineKey)}
          detail={formatMessage(EMPTY_KEYS[filter].detailKey)}
          refreshControl={refreshControl}
          scrollProps={scrollProps}
          testID="inbox-empty"
        />
      ) : (
        <FlatList
          data={feed.items}
          keyExtractor={item => item.key}
          renderItem={({item}) => (
            <FeedRow
              item={item}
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
              decision={renderDecision(item)}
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

/**
 * 메일함의 한 줄 (#3663): 보낸 이 · 시각 / 출처 / 미리보기 · 안 읽음 점.
 * 문장은 core가 지었다 — 이 컴포넌트는 그리기만 한다. 출처 한 줄(#5696)은 웹과 같은 코어 판정
 * (`mailboxSourceLine`)이고 한 줄로 접혀 줄 높이가 출처에 따라 달라지지 않는다. 안 읽음은 점만이 아니라
 * 굵은 보낸 이와 접근성 레이블의 「안 읽음」으로도 말한다.
 */
function MailboxRow({
  entry,
  onPress,
}: {
  entry: MailboxEntry;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const sourceLine = mailboxSourceLine(entry.source, formatMessage);
  return (
    <View style={styles.rowShell} testID={`mailbox-row-${entry.key}`}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={entryAriaLabel(formatMessage, entry, sourceLine)}
        onPress={onPress}
        style={({pressed}) => [styles.mailRow, pressed && styles.pressed]}>
        <View style={styles.rowHead}>
          <Text
            style={[
              entry.actorIsAgent ? styles.actorAgent : styles.actor,
              styles.mailActor,
              entry.unread ? styles.mailUnreadActor : styles.mailReadActor,
            ]}
            numberOfLines={1}>
            {entry.actor}
          </Text>
          <Text style={styles.time}>{entry.timeLabel}</Text>
        </View>
        <Text
          style={styles.mailSource}
          numberOfLines={1}
          testID={`mailbox-source-${entry.key}`}>
          {sourceLine}
        </Text>
        <View style={styles.mailPreviewLine}>
          <Text
            style={[styles.mailPreview, entry.unread && styles.mailPreviewUnread]}
            numberOfLines={2}>
            {entry.preview}
          </Text>
          {entry.unread ? (
            <View style={styles.unreadDot} testID={`mailbox-unread-${entry.key}`} />
          ) : null}
        </View>
      </Pressable>
    </View>
  );
}

/**
 * 팀 기억 관리자 알림 줄 (장면 G6 ①, #7411).
 * 워크스페이스 관리자에게만 보이며, 누르면 읽음 처리 후 허용 목록 페이지를 연다.
 * 팀원 호출 알림의 인라인 거두기 단추는 폰 범위 밖이라 두지 않는다.
 */
function TeamMemoryNoticeRow({
  notice,
  agentName,
  nowMs,
  onPress,
}: {
  notice: TeamMemoryAdminNotice;
  agentName?: string;
  nowMs: number;
  onPress: () => void;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const formatMessage = useFormatMessage();
  const unread = notice.readAtMs === null;
  const sender =
    notice.kind === 'teammate_call_enabled' && agentName !== undefined
      ? agentName
      : formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.sender);
  const isAgentSender = notice.kind === 'teammate_call_enabled' && agentName !== undefined;
  const sourceLine = formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.source);
  const preview =
    notice.kind === 'teammate_call_enabled'
      ? formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.teammateCallPreview)
      : formatMessage(AGENT_TEAM_MEMORY_GRANT_NOTICE_KEYS.rolloutPreview);
  const timeLabel = relativeLabel(formatMessage, notice.createdAtMs, nowMs);
  const ariaLabel = formatMessage('inbox.mailbox.ariaLabel', {
    unread: unread ? 'one' : 'none',
    count: 0,
    showKind: 'no',
    kind: '',
    source: sourceLine,
    actor: sender,
    time: timeLabel,
    preview,
  });

  return (
    <View style={styles.rowShell} testID={`team-memory-notice-row-${notice.id}`}>
      <TapRow
        accessibilityLabel={ariaLabel}
        onPress={onPress}
        testID={`team-memory-notice-press-${notice.id}`}>
        <View style={styles.mailRowContent}>
          <View style={styles.rowHead}>
            <Text
              lineBreakStrategyIOS="hangul-word"
              style={[
                isAgentSender ? styles.actorAgent : styles.actor,
                styles.mailActor,
                unread ? styles.mailUnreadActor : styles.mailReadActor,
              ]}
              numberOfLines={1}>
              {sender}
            </Text>
            <Text style={styles.time}>{timeLabel}</Text>
          </View>
          <Text
            lineBreakStrategyIOS="hangul-word"
            style={styles.mailSource}
            numberOfLines={1}
            testID={`team-memory-notice-source-${notice.id}`}>
            {sourceLine}
          </Text>
          <View style={styles.mailPreviewLine}>
            <Text
              lineBreakStrategyIOS="hangul-word"
              style={[styles.mailPreview, unread && styles.mailPreviewUnread]}
              numberOfLines={2}
              testID={`team-memory-notice-preview-${notice.id}`}>
              {preview}
            </Text>
            {unread ? (
              <View style={styles.unreadDot} testID={`team-memory-notice-unread-${notice.id}`} />
            ) : null}
          </View>
        </View>
      </TapRow>
    </View>
  );
}

/**
 * One row = one sentence, and the core wrote all of it.
 *
 * `actor` is a separate field from `predicate` on purpose (see `FeedItem`): the
 * agent identity colour applies to the actor token alone, and a Korean subject
 * particle after an arbitrary handle would have to be guessed. So the two are
 * rendered as two `Text` runs in one line rather than concatenated.
 */
function FeedRow({
  item,
  busy,
  onPress,
  onMarkRead,
  decision,
}: {
  item: FeedItem;
  busy: boolean;
  onPress: () => void;
  onMarkRead?: () => void;
  /**
   * 결정 컨트롤(또는 그 자리에 놓일 한 문장). 행이 짓지 않고 받아 온다 — 무엇을
   * 붙일지는 탭·서버 제공 여부·연결 상태가 정하고, 그 셋 다 행이 모르는 것이다.
   *
   * 행 본문 **바깥**에 놓인다. Pressable 안의 Pressable은 iOS에서 바깥쪽이 탭을
   * 삼키기도 하고, 무엇보다 이 컨트롤을 누르는 것은 대화를 여는 것과 다른 일이다.
   */
  decision?: React.ReactNode;
}): React.JSX.Element {
  const formatMessage = useFormatMessage();
  const styles = useStyles(buildStyles);
  return (
    <View style={styles.rowShell} testID={`feed-row-${item.key}`}>
      <View style={styles.row}>
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${item.actor} ${item.predicate}. ${item.channelLabel}. ${item.reason}`}
          onPress={onPress}
          style={({pressed}) => [styles.rowBody, pressed && styles.pressed]}>
          <View style={styles.rowHead}>
            <Text style={styles.sentence} numberOfLines={2}>
              <Text style={item.actorIsAgent ? styles.actorAgent : styles.actor}>
                {item.actor}
              </Text>
              <Text style={styles.predicate}> {item.predicate}</Text>
            </Text>
            {item.timeLabel !== '' ? (
              <Text style={styles.time}>{item.timeLabel}</Text>
            ) : null}
          </View>

          {item.detail ? (
            <Text style={styles.detail} numberOfLines={3} ellipsizeMode="tail">
              {item.detail}
            </Text>
          ) : null}

          <View style={styles.metaLine}>
            <Text style={styles.channel} numberOfLines={1}>
              {item.channelLabel}
            </Text>
            {item.outcome ? (
              <Text style={[styles.outcome, outcomeStyle(styles, item.outcomeTone)]}>
                → {item.outcome}
              </Text>
            ) : null}
            {item.note ? <Text style={styles.note}>{item.note}</Text> : null}
          </View>

          {item.managedBy ? (
            <Text style={styles.managed}>{formatMessage('inbox.approval.phoneManagedBy', {name: item.managedBy})}</Text>
          ) : null}
        </Pressable>

        {onMarkRead ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={formatMessage('inbox.mention.phoneMarkReadAccessible', {channel: item.channelLabel})}
            disabled={busy}
            onPress={onMarkRead}
            style={({pressed}) => [styles.markRead, pressed && styles.pressed]}
            testID={`mark-read-${item.key}`}>
            <Text style={styles.markReadLabel}>{busy ? '…' : formatMessage('inbox.mention.phoneMarkRead')}</Text>
          </Pressable>
        ) : null}
      </View>

      {decision ? <View style={styles.decision}>{decision}</View> : null}
    </View>
  );
}

/**
 * 결말 한 낱말의 잉크. 스타일시트를 **인자로** 받는다 (U2).
 *
 * 이 함수는 컴포넌트가 아니라서 훅을 부를 수 없고, 모듈 상수 `styles` 를 닫아
 * 잡던 옛 모양은 스킴이 둘이 된 순간 「언제나 다크의 그 색」을 뜻하게 된다.
 * 고르는 일은 부르는 쪽(`FeedRow`)이 이미 하고 있으므로, 고른 것을 넘긴다.
 */
function outcomeStyle(
  styles: ReturnType<typeof buildStyles>,
  tone: FeedItem['outcomeTone'],
) {
  if (tone === 'ok') return styles.outcomeOk;
  if (tone === 'danger') return styles.outcomeDanger;
  if (tone === 'warn') return styles.outcomeWarn;
  return styles.outcomeMuted;
}

const buildStyles = (color: Palette) => StyleSheet.create({
  tabsScroll: {flexGrow: 0},
  tabs: {
    flexDirection: 'row',
    gap: space.sm,
    paddingHorizontal: SAFE_GUTTER,
    paddingVertical: space.sm,
  },
  mailRow: {
    minHeight: TOUCH_TARGET,
    paddingHorizontal: SAFE_GUTTER,
    paddingVertical: space.md,
    gap: space.xs,
  },
  mailRowContent: {
    flex: 1,
    gap: space.xs,
  },
  mailActor: {flex: 1, fontSize: font.label},
  // 출처 줄(#5696)은 「어디서 온 글인가」를 말하는 둘째 줄이라 둘째 등급 글자색이다(셋째 등급은 본문 AA를 노리지 않는다:
  // 밝게 3.76 · 어둡게 3.89 → textMuted 밝게 5.25~6.61 · 어둡게 6.14~7.25). 크기·한 줄 말줄임은 그대로다.
  mailSource: {fontSize: font.meta, color: color.textMuted, flexShrink: 1},
  mailUnreadActor: {fontWeight: '700'},
  // 읽은 항목은 목록에 남되 한 단계 물러선다(점 없음 + 굵기 + 접근성 문장으로도 말한다).
  mailReadActor: {color: color.textMuted},
  loadMore: {
    minHeight: TOUCH_TARGET,
    alignItems: 'center',
    justifyContent: 'center',
  },
  loadMoreLabel: {fontSize: font.label, color: color.textMuted},
  mailPreviewLine: {flexDirection: 'row', alignItems: 'center', gap: space.sm},
  mailPreview: {flex: 1, fontSize: font.label, color: color.textMuted, lineHeight: line.label},
  mailPreviewUnread: {color: color.text},
  unreadDot: {width: 8, height: 8, borderRadius: ds2Radius.pill, backgroundColor: color.accent},
  capped: {
    fontSize: font.meta,
    color: color.textFaint,
    paddingHorizontal: SAFE_GUTTER,
    paddingVertical: space.md,
  },
  tab: {
    minHeight: TOUCH_TARGET,
    justifyContent: 'center',
    paddingHorizontal: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.border,
  },
  tabActive: {backgroundColor: color.surface, borderColor: color.accent},
  tabInner: {flexDirection: 'row', alignItems: 'center', gap: space.xs},
  // 탭바 알약과 같은 잉크 알약 — 같은 수를 같은 모양으로 말한다.
  tabCount: {
    minWidth: 18,
    height: 18,
    paddingHorizontal: space.xs,
    borderRadius: ds2Radius.badge,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.primary,
  },
  tabCountLabel: {fontSize: font.caption, fontWeight: '700', color: color.onPrimary},
  tabLabel: {fontSize: font.label, color: color.textMuted},
  tabLabelActive: {color: color.text, fontWeight: '600'},
  listContent: {paddingBottom: space.lg, ...PULL_FILL},
  rowShell: {
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: color.border,
  },
  row: {flexDirection: 'row', alignItems: 'flex-start'},
  decision: {paddingHorizontal: SAFE_GUTTER},
  rowBody: {
    flex: 1,
    minHeight: TOUCH_TARGET,
    paddingHorizontal: SAFE_GUTTER,
    paddingVertical: space.md,
    gap: space.xs,
  },
  rowHead: {flexDirection: 'row', alignItems: 'flex-start', gap: space.sm},
  sentence: {flex: 1, fontSize: font.label, lineHeight: 20},
  actor: {color: color.text, fontWeight: '600'},
  actorAgent: {color: color.agent, fontWeight: '600'},
  predicate: {color: color.text},
  time: {fontSize: font.meta, color: color.textFaint},
  detail: {
    fontSize: font.meta,
    color: color.textMuted,
    lineHeight: 18,
    paddingLeft: space.sm,
    borderLeftWidth: 2,
    borderLeftColor: color.border,
  },
  metaLine: {flexDirection: 'row', alignItems: 'center', gap: space.sm, flexWrap: 'wrap'},
  channel: {fontSize: font.meta, color: color.textFaint, flexShrink: 1},
  outcome: {fontSize: font.meta, fontWeight: '600'},
  outcomeOk: {color: color.ok},
  outcomeDanger: {color: color.danger},
  outcomeWarn: {color: color.warn},
  outcomeMuted: {color: color.textFaint},
  note: {fontSize: font.meta, color: color.warn},
  managed: {fontSize: font.meta, color: color.textFaint},
  receipt: {fontSize: font.meta, color: color.text, paddingBottom: space.md},
  // 받은함 줄의 「열기」(이모티콘 세트의 두 카드): 알약, 누름 면은 엄지 바닥 이상이다.
  openButton: {
    minHeight: TOUCH_TARGET,
    alignSelf: 'flex-start',
    alignItems: SET_WORD.center,
    justifyContent: SET_WORD.center,
    paddingHorizontal: space.lg,
    borderRadius: radius.pill,
    backgroundColor: color.surfaceMuted,
  },
  openPressed: {backgroundColor: color.surfacePressed},
  openLabel: {fontSize: font.label, fontWeight: '600', color: color.text},
  markRead: {
    minWidth: TOUCH_TARGET,
    minHeight: TOUCH_TARGET,
    marginTop: space.sm,
    marginRight: space.sm,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: radius.sm,
    borderWidth: 1,
    borderColor: color.border,
  },
  markReadLabel: {fontSize: font.meta, color: color.accentText, fontWeight: '600'},
  pressed: {backgroundColor: color.surfacePressed},
});
