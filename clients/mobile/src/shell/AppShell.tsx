import {ConsentProvider} from '../features/aiConsent/ConsentProvider';
import {ExpressionProvider} from '../features/expressions/ExpressionProvider';
import {BAND} from '../features/huddle/HuddleBand';
import {
  HuddleHost,
  huddleBandClearance,
  huddleTopHostShown,
} from '../features/huddle/HuddleHost';
import {HuddleRoot} from '../features/huddle/HuddleRoot';
import {useOptionalHuddleCall} from '../features/huddle/huddleCallSession';
import {CONV} from '../features/conversation/convDesign';
import type {JoinPrefill} from '@momo/core/features/auth/deepLink';
import type {Member} from '@momo/core/lib/api';
import {canCreateChannelNow} from '@momo/core/features/channels/model';
import {memberFor} from '@momo/core/features/workspace/directory';
import type {WorkRequestOpen} from '@momo/core/features/timeline/commandSuggest';
import React, {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import {AccessibilityInfo, Animated, findNodeHandle, Keyboard, StyleSheet, useWindowDimensions, View} from 'react-native';
import {LiquidGlassAllowed} from '../design/glass';
import {TopBandInsetProvider, TopBandSurfaceScope} from '../design/topBandInset';
import {EASE_OUT, TAB_FADE_MS} from '../design/motion';
import {useReduceMotionRef} from '../lib/useReduceMotion';
import type {Palette} from '../design/tokens';
import {setMobileWorkspaceDefaultAppearance, useStyles} from '../design/theme';
import {AgentWorkingRail} from '../features/agents/AgentWorkingRail';
import {ApprovalsLiveSync} from '../features/inbox/ApprovalsLiveSync';
import {OnlineRollCall} from '../features/presence/OnlineRollCall';
import {ShellStripAnnouncer} from '../features/connection/ShellStripAnnouncer';
import {usePhoneNeedsMe} from '../features/inbox/useNeedsMe';
import {useWorkHosts} from '../features/agents/queries';
import {WorkLiveSync} from '../features/workItems/WorkLiveSync';
import {DmMembersLiveSync} from '../features/workspace/DmMembersLiveSync';
import {InviteNoticesLiveSync} from '../features/hostedAgents/useInviteNotices';
import {useDirectory, useWorkspaceIdentity} from '../features/workspace/queries';
import {isDefaultIdentity} from '@momo/core/features/workspace/avatar';
import {useLaunchSeat} from '../boot/launch';
import {EdgeSwipeBack, useLayerTrack} from '../nav/EdgeSwipeBack';
import {ShareSheetTouchShield} from '../lib/ShareSheetTouchShield';
import {
  INITIAL_NAV,
  navReducer,
  workConsoleAvailable,
  type ConversationAnchor,
  type OpenAgent,
  type OpenChannelPreview,
  type OpenHostedConnection,
  type Tab,
  type WorkspacePage,
} from '../nav/state';
import {DeviceKeyLinkGate} from '../features/deviceKey/DeviceKeyLinkSheet';
import {NotificationPrimerGate} from '../features/onboarding/NotificationPrimer';
import {
  LiveActivityProvider,
  useLiveActivityTapRouting,
} from '../liveActivity/LiveActivityProvider';
import PushPresentationSync from '../push/PushPresentationSync';
import PushProvider from '../push/PushProvider';
import {useNotificationTapRouting} from '../push/useNotificationTapRouting';
import {useOpenLinkRouting} from '../deeplink/useOpenLinkRouting';
import {usePushStuckNotice} from '../push/usePushStuckNotice';
import {RealtimeProvider} from '../realtime/RealtimeProvider';
import AgentDetailScreen from '../screens/AgentDetailScreen';
import AgentsScreen from '../screens/AgentsScreen';
import ChannelBrowseScreen from '../screens/ChannelBrowseScreen';
import ChannelPreviewScreen from '../screens/ChannelPreviewScreen';
import ConversationScreen from '../screens/ConversationScreen';
import HostedConnectionDetailScreen from '../screens/HostedConnectionDetailScreen';
import HostedConnectionsScreen from '../screens/HostedConnectionsScreen';
import AppDetailScreen from '../screens/AppDetailScreen';
import AppsScreen from '../screens/AppsScreen';
import IncomingAddressDetailScreen from '../screens/IncomingAddressDetailScreen';
import IncomingAddressesScreen from '../screens/IncomingAddressesScreen';
import OutgoingNotificationDetailScreen from '../screens/OutgoingNotificationDetailScreen';
import OutgoingNotificationsScreen from '../screens/OutgoingNotificationsScreen';
import InboxScreen from '../screens/InboxScreen';
import SearchScreen from '../screens/SearchScreen';
import {recentsScope, rememberConversation} from '../features/search/searchRecents';
import SettingsScreen from '../screens/SettingsScreen';
import TeamMemoryGrantsScreen from '../screens/TeamMemoryGrantsScreen';
import {RELEASE_NOTES_SETTINGS_PAGE} from '@momo/core/features/releaseNotes/model';
import {isWorkspaceOperator} from '@momo/core/features/settings/model';
import type {SettingsPageName} from '../features/profile/SettingsPage';
import {ReleaseNotesLaunchHost} from '../features/releaseNotes/ReleaseNotesSheet';
import {InviteLinkSheet, useInviteLink} from '../features/invite/InviteLinkSheet';
import {AppRunsSync} from '../features/appRuns/useAppRuns';
import SidebarScreen from '../screens/SidebarScreen';
import {createHomeDock, HomeDockHost, HomeDockProvider, HomeMenuHost, useHomeDockShown} from './HomeDock';
import WorkJobsScreen from '../screens/WorkJobsScreen';
import WorkItemsScreen from '../screens/WorkItemsScreen';
import WorkSessionDetailScreen from '../screens/WorkSessionDetailScreen';
import WorkItemDetailScreen from '../screens/WorkItemDetailScreen';
import {SessionProvider, useSession} from '../session/useSession';
import {sameServer, useAccounts} from '../session/accounts';
import {copyAccountFace} from '../storage/secureSession';
import {AskDesks} from '../features/quickAsk/AskDesks';
import {askDoor} from '../features/quickAsk/askSay';
import {QuickAskLayer} from '../features/quickAsk/QuickAskLayer';
import {useQuickAsk} from '../features/quickAsk/useQuickAsk';
import {MainAgentContext} from '../features/agents/DmAgentTag';
import {useChosenAskAgent} from '../features/quickAsk/askAgentStore';
import {useSummonAgent} from '../features/quickAsk/useSummonAgent';
import {useWorkTab} from '../features/workItems/useWorkItems';
import {HiddenProvider} from '../features/moderation/HiddenProvider';
import {WorkspacePages} from '../features/workspace/add/WorkspacePages';
import {WorkspaceSheet} from '../features/workspace/WorkspaceSheet';
import {AiSheet} from './AiSheet';
import {AskMacSheet} from './AskMacSheet';
import {haptics} from '../lib/haptics';
import type {HarnessKey} from '../features/work/ask/model';
import {DelegateWorkSheet, type DelegatePrefill} from './DelegateWorkSheet';
import {NewChannelSheet} from './NewChannelSheet';
import {ChannelMemberAddSheet, type ChannelMemberAddTarget} from './ChannelMemberAddSheet';
import {NewConversationPage} from '../features/conversation/NewConversationPage';
import {NewMessageSheet} from './NewMessageSheet';
import {PlusMenu, type PlusMenuItem} from './PlusMenu';
import {
  barSlots,
  Canvas,
  BottomChrome,
  coveredProps,
  ShellBottomBar,
  summonCenter,
  TabBarClearanceProvider,
} from './ShellChrome';

// =============================================================================
// The signed-in tree: the tabs on a gradient canvas, a centred pill tab bar
// with a small + beside it, and the surfaces that cover them (ADR-0189 D1,
// DS2-2 #2714; the + and its menu are DS2-2b #2750).
//
// `SessionProvider` is mounted here rather than in `App.tsx` so that everything
// below can take a signed-in member for granted. The gate above has already
// decided; re-checking for null on five screens would be five chances to decide
// differently.
//
// Tab screens stay MOUNTED while a conversation is open, and the conversation is
// drawn over them with `position: absolute` rather than by swapping the tree.
// That is a deliberate choice about scroll position: a sidebar that unmounts
// loses where the person had scrolled to, and coming back from a conversation to
// the top of a 40-channel list is the kind of small wrongness that makes an app
// feel borrowed. It costs one extra mounted subtree.
//
// ## …but a tab is not mounted until it is first opened (goal RN-A1)
//
// "Stays mounted" is about not LOSING a position, and a tab nobody has opened
// has no position to lose. The 내 업무 and search tabs and the two layers that used
// to be tabs (에이전트 · 작업 — now opened from the + menu) cost real requests on
// mount, and firing those on launch would spend a phone's radio on a screen the
// person may never open. So the set of places that have been visited is
// tracked and each is rendered from its first visit onward: mounting is
// deferred, never undone.
//
// The 인박스 badge is 「나에게 필요한 일」 (#3342): core `needsMe` over the
// approvals this person can decide plus the read-state projection's unread
// mentions (`useNeedsMe`). The 홈 dot is the same projection's 「anything unread」.
// Both sources are caches the screens already hold, so neither costs a request
// the sidebar and inbox would not have made, and neither can disagree with them.
// =============================================================================

/** 계정 목록이 그릴 이름 · 영문 이름 · 그림의 사본(#4289). 다른 계정을 보는 동안에는 서버에 물을 수 없다. */
function AccountFaceSync({workspaceId}: {workspaceId: string}): null {
  const {name, slug, avatarUrl} = useWorkspaceIdentity(workspaceId);
  useEffect(() => {
    if (name !== undefined) copyAccountFace(workspaceId, {name, slug: slug ?? null, iconUrl: avatarUrl ?? null});
  }, [workspaceId, name, slug, avatarUrl]);
  return null;
}

function WorkspaceDefaultAppearanceSync({workspaceId}: {workspaceId: string}): null {
  const identity = useWorkspaceIdentity(workspaceId);
  useEffect(() => {
    setMobileWorkspaceDefaultAppearance(workspaceId, identity.defaultAppearance);
  }, [workspaceId, identity.defaultAppearance]);
  useEffect(() => {
    return () => {
      setMobileWorkspaceDefaultAppearance(null, undefined);
    };
  }, []);
  return null;
}

export default function AppShell({
  member,
  initialNav,
}: {
  member: Member;
  /** 시험 · 캡처 하네스만 — 앱은 늘 기본값(홈)에서 시작한다. */
  initialNav?: typeof INITIAL_NAV;
}): React.JSX.Element {
  // `RealtimeProvider` sits INSIDE the session and ABOVE the screens: it needs a
  // session to know which websocket address login returned, and it must outlive
  // any one conversation — a socket rebuilt per screen would throw away the
  // recovery offset that lets a resubscribe replay the gap instead of cold
  // starting (ADR-0137 D4).
  return (
    // `PushProvider` is inside the session and outside the realtime socket. It
    // needs the signed-in workspace, and it must not be torn down when the
    // socket reconnects — losing the notification-response listener mid-session
    // would drop an approval tapped from the lock screen with nothing to show
    // for it (goal RN-N1).
    <SessionProvider member={member}>
      <PushProvider>
        <LiveActivityProvider>
          <RealtimeProvider>
            <ExpressionProvider>
              {/* 허들 통화 하나의 수명은 셸이 진다(#2768). 통화 런타임이 없는 판(1단계)에서는 아무것도 그리지 않는다. */}
              <HuddleRoot>
                {/* 내가 신고한 글을 가리는 재료(ADR-0241). 화면은 없다. */}
                <HiddenProvider>
                  <Shell initialNav={initialNav} />
                </HiddenProvider>
              </HuddleRoot>
            </ExpressionProvider>
            {/* iOS 공유 시트가 떠 있는 동안(과 막 걷힌 직후) 뒤 화면으로 새는 터치를 삼킨다 — 시트를 닫는 탭이 시트 뒤의 줄·단추를 누르지 않게(#5207). 평소엔 아무것도 그리지 않는다. */}
            <ShareSheetTouchShield />
            {/* M3 알림 미리 안내(#2820). 권한이 아직 안 물어졌을 때만 셸 위에 선다. */}
            <NotificationPrimerGate />
            {/* QR 연결 직후 기기 키 등록과 맥 승인 대기(#3026). M3 뒤에 선다. */}
            <DeviceKeyLinkGate />
            {/* 알림 확장에게 건네는 것: 설정 둘, 채널 이름(#4316). 화면은 없다. */}
            <PushPresentationSync />
            {/* 로그인된 워크스페이스 기본 모양 동기화(ADR-0174 증보 W, #7478). 화면은 없다. */}
            <WorkspaceDefaultAppearanceSync workspaceId={member.workspaceId} />
            <AccountFaceSync workspaceId={member.workspaceId} />
            {/* 앱이 앞에 올 때 끝난 몫을 보내거나 버린다(#8174, ADR-0238). 화면은 없다. */}
            <AppRunsSync workspaceId={member.workspaceId} />
          </RealtimeProvider>
        </LiveActivityProvider>
      </PushProvider>
    </SessionProvider>
  );
}

/** + 가 연 것: 메뉴, 또는 그 메뉴가 넘긴 무거운 시트. */
type CreateStep = 'menu' | 'dm' | 'channel' | null;

/** 한 번 열린 뒤로 마운트된 채 남는 자리들. 탭과, 탭이던 두 층. */
type Place = Tab | 'agentList' | 'workList';

/**
 * 세션 화면 판정(`workConsoleAvailable`)이 맥이 켜지고 꺼지는 것을 다시 보는 주기 (#5593). 웹
 * `WORK_HOST_PRESENCE_POLL_MS`(60초, heartbeat 90초 창보다 짧다)와 같은 값이다 — 같은 판정은 같은 박자로 바뀐다.
 * 앱이 뒤로 가면 react-query 의 인터벌은 멈춘다(`query/queryClient.ts` 의 `focusManager`).
 */
export const WORK_HOST_PRESENCE_POLL_MS = 60_000;

/**
 * 셸 본체. 앱은 `AppShell`이 프로바이더 셋 안에서 세운다.
 *
 * 내보내는 이유는 **캡처 하네스** 하나다(`measure/surfaces.tsx`의 `shell-*`):
 * 셸 크롬(탭바·+·메뉴·시트)은 탭과 메뉴가 열린 판을 시안 옆에 나란히 놓아야
 * 확인되고, 시뮬레이터에서 그 판을 손으로 만들 수 없다. 시작값들은 그 판을 고르는
 * 것이고, 앱은 기본값(홈, 메뉴·시트 닫힘)만 쓴다.
 */
export function Shell({
  initialNav = INITIAL_NAV,
  initialCreate = null,
}: {
  initialNav?: typeof INITIAL_NAV;
  /** 처음부터 열어 둘 + 메뉴나 그 뒤의 시트. */
  initialCreate?: CreateStep;
} = {}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const [nav, dispatch] = useReducer(navReducer, initialNav);
  // + 가 여는 것: 메뉴, 또는 메뉴에서 고른 무거운 시트 하나. 한 번에 하나만 선다.
  const [create, setCreate] = useState<CreateStep>(initialCreate);
  const closeCreate = useCallback(() => setCreate(null), []);
  // 하단 줄의 부르기 칸(#8125 · #8126)이 여는 「시키기」 층. 시킨 일은 층이 아니라 셸이 든다: 닫아도 계속하고, 다시 열면 그 일이 선다.
  const quickAsk = useQuickAsk();
  /** 열려 있으면 선 자리. 시킨 일이 없으면 `agent` 가 `null` 이고 고른 에이전트 앞에 선다. */
  const [asking, setAsking] = useState<{agent: string | null} | null>(null);
  const summonButtonRef = useRef<View>(null);
  const closeAsk = useCallback(() => {
    setAsking(null);
    const handle = findNodeHandle(summonButtonRef.current);
    if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
  }, []);
  const openAsk = useCallback(() => {
    Keyboard.dismiss();
    setCreate(null);
    setAsking({agent: askDoor(quickAsk.book)});
  }, [quickAsk.book]);
  // 결정의 답을 기다리지 않고 닫았는데 그 답에 다시 볼 수 없는 연결 코드가 실려 왔다: 그 카드로 층을 다시 세운다. 만들기 시트에 쓰던 것이 있으면 그 시트가
  // 닫힌 뒤다.
  const raised = useSyncExternalStore(quickAsk.book.subscribe, () => quickAsk.book.read().raise);
  useEffect(() => {
    if (raised === null || asking !== null || (create !== null && create !== 'menu')) return;
    Keyboard.dismiss();
    setCreate(null);
    setAsking({agent: raised});
    quickAsk.book.write({raise: null});
  }, [raised, asking, create, quickAsk.book]);
  const {member, workspaceId} = useSession();
  const groupDmEnabled = useWorkspaceIdentity(workspaceId).groupDmEnabled === true;
  const [chosen] = useChosenAskAgent(workspaceId, member.id);
  const summon = useSummonAgent(quickAsk.book, openAsk, chosen);
  const screen = useWindowDimensions();
  const work = useWorkTab();
  // 서버가 업무를 껐거나 내가 게스트면 「내 업무」로 가는 길은 홈이다. 그리기 전에 옮긴다 — 칸 없는 탭이 한 번도 보이지 않게.
  if (nav.tab === 'work' && work === 'off') dispatch({type: 'workTabGone'});
  // + 메뉴가 바깥 누름·escape로 실행 없이 닫히면 VoiceOver 초점을 + 로 되돌린다(#7514 IFS-4).
  const plusButtonRef = useRef<View>(null);
  const wasMenuOpenRef = useRef(false);
  const menuPickedRef = useRef(false);
  const menuTabRef = useRef<Tab>(nav.tab);
  // 채널을 만든 직후 잇는 「멤버 추가」 시트(#5784, 공개·비공개). 새 채널 시트가 iOS 에서 다 내려간 뒤 새 채널로 들어가고 그 위에 선다.
  const [addMembersTo, setAddMembersTo] = useState<ChannelMemberAddTarget | null>(null);
  const closeAddMembers = useCallback(() => setAddMembersTo(null), []);
  // 「작업 맡기기」 시트(#3588). `create` 와 따로 둔다: 진입점이 에이전트·채널을 미리
  // 정해 넘기고, `CreateStep` 은 캡처 하네스의 시작값으로도 쓰이는 닫힌 집합이다.
  const [delegate, setDelegate] = useState<DelegatePrefill | null>(null);
  const closeDelegate = useCallback(() => setDelegate(null), []);
  // 「내 맥에 보내기」 시트(#3597). 맥이 꺼져 있을 때 사람이 누르면 N8 시트로 넘어간다.
  const [askMac, setAskMac] = useState(false);
  // 「개인 에이전트」 줄이 고른 하네스. 일반 입구로 열면 없다.
  const [askHarness, setAskHarness] = useState<HarnessKey | undefined>(undefined);
  // 도우미의 「작업 요청 열기」 카드가 미리 채운 글(#4972). 그 카드로 열 때만 있고, 다른 입구로 열면
  // 늘 없다 — 지난 카드의 글이 다음 시트에 남지 않는다.
  const [askPrompt, setAskPrompt] = useState<string | undefined>(undefined);
  // 「AI」 시트(N10 #3598). + 메뉴의 AI 줄이 연다. 줄을 고르면 닫히고 그 줄의 시트·목록이 선다.
  const [ai, setAi] = useState(false);
  const closeAi = useCallback(() => setAi(false), []);
  const closeAskMac = useCallback(() => {
    setAskMac(false);
    setAskPrompt(undefined);
  }, []);
  // 대화 안의 도우미 카드가 「작업 요청」 시트를 미리 채워 연다(#4972). 하네스가 정해지지 않았거나 이
  // 맥이 못 고르는 도구면 시트의 평소 기본값이 이긴다.
  const onAskMacFromConversation = useCallback((prefill: WorkRequestOpen) => {
    setAskHarness(prefill.harness ?? undefined);
    setAskPrompt(prefill.prompt);
    setAskMac(true);
  }, []);
  const onDelegateWork = useCallback(
    (prefill: DelegatePrefill) => setDelegate(prefill),
    [],
  );
  const directoryQuery = useDirectory(workspaceId);
  // 채널 만들기는 소유자·관리자만(ADR-0128). 명단이 오기 전에는 행을 세우지 않는다 —
  // 세웠다가 거두는 것이 한 박자 늦게 서는 것보다 나쁘다(core `canCreateChannelNow`).
  const canCreateChannel = canCreateChannelNow(
    !directoryQuery.isPending,
    memberFor(directoryQuery.directory, member.id)?.role,
  );
  // 탭 배지의 출처는 이 한 줄이다(#3342): 인박스 알약 = core `needsMe` 합, 홈 점 = 안 읽음.
  const needsMe = usePhoneNeedsMe();
  // 세션 화면의 문은 웹과 같은 판정으로 선다(#5593): 이 워크스페이스에 지금 온라인인 호스트가 있는가. 판정을 묻는 문은
  // 작업 목록 층 안에만 있다(줄·시트의 「내 에이전트 세션 화면」) — 보낸 직후와 알림 입구는 묻지 않는다. 그래서 등록기는
  // 그 층이 열려 있는 동안에만 읽는다: 대화를 열 때마다 아무도 안 볼 등록기를 부르는 것은 폰에서 라디오다(`useAdeControl`
  // 의 같은 규칙, 요청 예산 시험). 닫혀 있어도 다른 화면이 읽어 둔 목록(캐시)으로 판정은 선다.
  const hostsQuery = useWorkHosts(workspaceId, nav.workList, WORK_HOST_PRESENCE_POLL_MS);
  const workConsole = workConsoleAvailable(hostsQuery.data);
  // 알림 본문 탭 → 대화 하나 (#2569). 못 가면 그 이유 한 문장을 대화 목록에 둔다.
  // 지금의 자리를 함께 건넨다: 답을 기다리는 탭은 사람이 다른 곳을 고르면 접힌다.
  const tapRouting = useNotificationTapRouting(dispatch, {
    tab: nav.tab,
    conversation: nav.conversation,
  });
  const liveActivityTap = useLiveActivityTapRouting(dispatch, {
    tab: nav.tab,
    conversation: nav.conversation,
  });
  // 웹의 「앱에서 열기」가 부른 대화 (#8092).
  const {notice: openLinkNotice, dismissNotice: dismissOpenLinkNotice} = useOpenLinkRouting(dispatch);
  const {notice: pushNotice, dismissNotice: dismissPushNotice} = tapRouting;
  const {
    notice: liveActivityNotice,
    dismissNotice: dismissLiveActivityNotice,
  } = liveActivityTap;
  const {notice: pushStuckNotice, dismissNotice: dismissPushStuckNotice} = usePushStuckNotice();
  const combinedNotificationNotice = openLinkNotice ?? liveActivityNotice ?? pushNotice ?? pushStuckNotice;
  const dismissCombinedNotificationNotice = useCallback(() => {
    dismissOpenLinkNotice();
    dismissLiveActivityNotice();
    dismissPushNotice();
    dismissPushStuckNotice();
  }, [dismissOpenLinkNotice, dismissLiveActivityNotice, dismissPushNotice, dismissPushStuckNotice]);
  // 홈 왼쪽 위 로고가 여는 워크스페이스 시트와 그 시트가 여는 장(#4289).
  const {accounts, canAdd} = useAccounts();
  const [workspaces, setWorkspaces] = useState(false);
  const onOpenWorkspaces = useCallback(() => {
    haptics.light();
    setWorkspaces(true);
  }, []);
  const closeWorkspaces = useCallback(() => setWorkspaces(false), []);
  const openWorkspacePage = useCallback((page: WorkspacePage) => dispatch({type: 'openWorkspacePage', page}), []);
  // 로그인된 폰에 온 초대 링크(ADR-0243 D9). 더 넣을 수 있으면 참여하는 장으로 바로 가고, 아니면 어느 화면에서든 그 위에 로그아웃하고 넘어가라는 안내 시트가 선다.
  // 다른 서버의 초대는 함께 들 수 없다(I-15). 로그인이 하나면 그 시트로 넘어가고(ADR-0227 D8), 둘 이상이면 로그아웃 하나로는 넘어가지 못하니 참여하는 장이 모두 로그아웃하는 방법을 말한다.
  const joinFromLink = useCallback(
    ({serverUrl, inviteCode}: JoinPrefill): boolean => {
      if (sameServer(serverUrl) ? !canAdd : accounts.length < 2) return false;
      openWorkspacePage({kind: 'join', serverUrl, inviteCode});
      return true;
    },
    [accounts.length, canAdd, openWorkspacePage],
  );
  const inviteLink = useInviteLink(joinFromLink);

  const onOpenConversation = useCallback(
    (
      channelId: string,
      title: string,
      anchor?: ConversationAnchor,
    ) => {
      dispatch({
        type: 'openConversation',
        conversation: anchor
          ? {channelId, title, anchor}
          : {channelId, title},
      });
    },
    [],
  );

  const onBack = useCallback(() => dispatch({type: 'back'}), []);
  const onChannelLeft = useCallback(
    (channelId: string) => dispatch({type: 'channelLeft', channelId}),
    [],
  );
  // 1:1 대화에서 나간 영수증(ADR-0177 증보 2026-11-14 D21 「대화에서 나갔어요.」). 홈 목록 위의 고지(알림 탭 영수증과 같은 `NoticeBlock`)로
  // 서고, 사람이 닫을 때까지 남는다(타이머로 걷지 않는다 - 걷힐 때 목록이 손가락 밑에서 움직이지 않게). 사이드바 행 시트와 대화 화면의 ⋮ 시트·
  // 정보 페이지가 같은 자리에 세운다.
  const [dmLeftReceipt, setDmLeftReceipt] = useState<string | null>(null);
  const dismissDmLeftReceipt = useCallback(() => setDmLeftReceipt(null), []);
  const onOpenSearch = useCallback(
    (initialQuery?: string) => dispatch({type: 'openSearch', initialQuery}),
    [],
  );
  const onExitSearch = useCallback(() => dispatch({type: 'closeSearch'}), []);
  // 탭 하나를 고른다. + 메뉴가 열려 있었다면 함께 접는다.
  const coveredRef = useRef(false);
  const [projectMenu, setProjectMenu] = useState<(() => void) | null>(null);
  const offerProjectMenu = useCallback((open: (() => void) | null) => setProjectMenu(() => open), []);
  const [homeTap, setHomeTap] = useState(0);
  const [homeDock] = useState(createHomeDock);
  const atHome = nav.tab === 'home';
  // 찾기는 홈의 줄을 함께 쓴다(#8126): 보는 동안 홈이 새 글을 듣고, 줄에서 한 일의 결과도 같은 자리에서 말한다.
  const homeRowsShown = atHome || nav.tab === 'search';
  const docked = useHomeDockShown(homeDock) && homeRowsShown;
  const selectTab = useCallback((tab: Tab) => {
    setCreate(null);
    // 홈에서 홈을 다시 누른 것이다. 대화 안의 하단 줄에서 누른 홈은 돌아가는 것이라 세지 않는다.
    if (tab === 'home' && atHome && !coveredRef.current) setHomeTap(count => count + 1);
    dispatch({type: 'selectTab', tab});
  }, [atHome]);
  // 새 홈의 두 문(#8126): 빈 「멤버」 칸의 「새 대화 시작」(＋ 메뉴와 같은 시트) · 답할 것 카드의 「N건 더」.
  const onStartDm = useCallback(() => setCreate('dm'), []);
  const onOpenInbox = useCallback(() => selectTab('inbox'), [selectTab]);
  const onOpenAgentList = useCallback(
    () => dispatch({type: 'openAgentList'}),
    [],
  );
  // 「채널 둘러보기」 페이지(#5846): 홈의 채널 칸 · 찾기의 「참여하지 않은 공개 채널」이 연다. 옛 서버의 홈에서는 「채널」 섹션 ⋯ 메뉴 · 이름 검색 묶음이다.
  const onOpenChannelBrowse = useCallback(
    (initialQuery?: string) => dispatch({type: 'openChannelBrowse', initialQuery}),
    [],
  );
  const onOpenChannelPreview = useCallback(
    (preview: OpenChannelPreview) => dispatch({type: 'openChannelPreview', preview}),
    [],
  );
  const onOpenChannelFromBrowse = useCallback(
    (channelId: string, title: string) =>
      dispatch({type: 'openChannelFromBrowse', conversation: {channelId, title}}),
    [],
  );
  // 설정을 처음 어느 장으로 여는가(#4937). 보통은 첫 장이고, 「업데이트 소식」 시트의 「자세히 보기」만 소식 장으로 연다.
  // 설정은 닫히면 언마운트되고 `initialPage` 는 마운트 때 한 번만 읽히므로, 다른 입구는 열기 전에 첫 장으로 되돌린다.
  // `undefined` 가 첫 장이다(`SettingsPage` 의 기본값): 직접 문구 장부가 낱말 하나짜리 문자열을 문구로 세므로 이름을 다시 적지 않는다.
  const [settingsEntry, setSettingsEntry] = useState<SettingsPageName | undefined>(undefined);
  // 이미 열려 있는 설정의 안쪽 장 위에서도 「설정 열기」가 설정으로 데려가게, 그때만 새 방문으로 센다(`key`).
  const [settingsVisit, setSettingsVisit] = useState(0);
  // 홈 머리의 내 얼굴 → 「설정」 페이지(층, #4457).
  const onOpenSettings = useCallback(() => {
    setSettingsEntry(undefined);
    dispatch({type: 'openSettings'});
  }, []);
  const openConsent = useCallback(() => {
    setSettingsEntry('aiConsent');
    dispatch({type: 'openSettingsFromConversation'});
    setSettingsVisit(visit => visit + 1);
  }, []);
  // 인박스 알림 줄 → 「팀 기억 허용」 모달 페이지(#7411).
  const [fromAgentAsk, setFromAgentAsk] = useState(false);
  const onOpenTeamMemoryGrants = useCallback((fromAsk = false) => {
    setFromAgentAsk(fromAsk);
    dispatch({type: 'openTeamMemoryGrants'});
  }, []);
  // 대화 안의 내 프로필 시트의 「설정 열기」(#4319). 설정 층은 대화 층 **밑**에 그려지므로 대화와 그 밑의 층을 걷고 연다(`navReducer`).
  const onOpenSettingsFromConversation = useCallback(() => {
    setSettingsEntry(undefined);
    dispatch({type: 'openSettingsFromConversation'});
  }, []);
  // 「초대를 받았어요」 시트의 「설정 열기」(ADR-0243 D9). 이 시트만은 설정이 열려 있을 때도 그 위에 선다.
  const onOpenSettingsFromInvite = useCallback(() => {
    onOpenSettingsFromConversation();
    setSettingsVisit(visit => visit + 1);
  }, [onOpenSettingsFromConversation]);
  // 「업데이트 소식」 시트의 「자세히 보기」(#4937): 소식 장으로 연다. 시트가 뜬 뒤 알림 탭으로 층이 생겼어도 설정이 그 밑에
  // 가려지지 않게 층을 모두 걷는 쪽의 동작(위)을 쓰고, 그 직후 처음 열 장만 소식 장으로 바꾼다(같은 렌더에 묶여 뒤의 값이 이긴다).
  const onOpenReleaseNotes = useCallback(() => {
    onOpenSettingsFromConversation();
    setSettingsEntry(RELEASE_NOTES_SETTINGS_PAGE);
  }, [onOpenSettingsFromConversation]);
  const onOpenAgent = useCallback(
    (agent: OpenAgent) => dispatch({type: 'openAgent', agent}),
    [],
  );
  const onOpenWorkSession = useCallback(
    (sessionId: string) =>
      dispatch({type: 'openWorkSession', workSession: {sessionId}}),
    [],
  );
  // 보낸 직후 그 세션으로(#5593): 「내 맥에 보내기」 시트와 대화의 개인 에이전트 부르기. 판정(`workConsole`)을 묻지 않는다 —
  // 보내기가 성공했다는 것이 곧 온라인인 내 맥이 있다는 서버의 답이다(꺼져 있으면 409 `work_host_offline`). 층을 걷고
  // 작업 목록 위에 연다(`enterWorkSession`): 대화에서 불렀어도 세션 화면이 대화 밑에 깔리지 않는다.
  const onEnterWorkSession = useCallback(
    (sessionId: string) =>
      dispatch({type: 'enterWorkSession', workSession: {sessionId}}),
    [],
  );
  const onOpenWorkList = useCallback(
    () => dispatch({type: 'openWorkList'}),
    [],
  );
  const onOpenMyWork = useCallback(() => dispatch({type: 'openMyWork'}), []);
  const onOpenWorkItem = useCallback((number: number) => dispatch({type: 'openWorkItem', workItem: {number}}), []);
  const onOpenHostedList = useCallback(
    () => dispatch({type: 'openHostedList'}),
    [],
  );
  const onOpenApps = useCallback(() => dispatch({type: 'openAppsList'}), []);
  const onOpenApp = useCallback(
    (pluginId: string, name: string) =>
      dispatch({type: 'openApp', pluginId, name}),
    [],
  );
  const onOpenIncomingAddresses = useCallback(
    () => dispatch({type: 'openIncomingAddressesList'}),
    [],
  );
  const onOpenIncomingAddress = useCallback(
    (installationId: string) =>
      dispatch({type: 'openIncomingAddress', installationId}),
    [],
  );
  const onOpenOutgoingNotifications = useCallback(
    () => dispatch({type: 'openOutgoingNotificationsList'}),
    [],
  );
  const onOpenOutgoingNotification = useCallback(
    (subscriptionId: string) =>
      dispatch({type: 'openOutgoingNotification', subscriptionId}),
    [],
  );
  // 공간이나 계정이 바뀌면 렌더 시점부터 외부 연결 주소·알림 층을 즉시 가리고
  // 뒤이어 nav 상태도 비워 전환 프레임의 앞 기록 노출을 막는다(#7473).
  const sessionScopeKey = `${workspaceId}|${member.id}`;
  const [activeExternalWebhooksScope, setActiveExternalWebhooksScope] =
    useState(sessionScopeKey);
  const externalWebhooksScopeMatches =
    activeExternalWebhooksScope === sessionScopeKey;
  useEffect(() => {
    if (activeExternalWebhooksScope !== sessionScopeKey) {
      setActiveExternalWebhooksScope(sessionScopeKey);
      dispatch({type: 'closeExternalWebhooks'});
    }
  }, [activeExternalWebhooksScope, sessionScopeKey]);
  const onOpenHostedConnection = useCallback(
    (connection: OpenHostedConnection) =>
      dispatch({type: 'openHostedConnection', connection}),
    [],
  );

  // 열린 대화를 이 기기의 「최근 연 대화」에 남긴다(#5365). 목록·검색·알림 어느 문으로 열든 대화 층 하나로 모이는 자리다.
  const openedChannelId = nav.conversation?.channelId ?? null;
  useEffect(() => {
    if (openedChannelId !== null) {
      rememberConversation(recentsScope(workspaceId, member.id), openedChannelId);
    }
  }, [openedChannelId, workspaceId, member.id]);

  // Which places have ever been open. A ref rather than state: it is derived
  // from `nav` and is only ever read during the render that already follows the
  // change, so putting it in state would be a second render for a value the
  // first one could already see.
  const visited = useRef<Set<Place>>(new Set<Place>([initialNav.tab]));
  visited.current.add(nav.tab);
  if (nav.agentList) visited.current.add('agentList');
  if (nav.workList) visited.current.add('workList');

  // + 메뉴의 행. 순서는 Buzz 의 무게 순서(가장 자주 → 드물게)가 아니라 이 제품의
  // 동사 순서다: 사람에게 말하기, 방 만들기, 에이전트 부르기, 에이전트의 일 보기.
  // 「채널 둘러보기」는 없다 — 서버가 참여하지 않은 공개 채널을 내주지도, 스스로
  // 들어가게 하지도 않는다(PR #2750 「남은 일」).
  const plusItems = useMemo<PlusMenuItem[]>(() => {
    const items: PlusMenuItem[] = [
      {
        key: 'dm',
        icon: 'dm',
        labelKey: groupDmEnabled ? 'memberList.groupDm.title' : 'sidebar.newDm.title',
        hintKey: groupDmEnabled ? 'sidebar.newDm.findRecipient' : 'sidebar.plus.newDmHint',
        onPress: () => {
          menuPickedRef.current = true;
          setCreate('dm');
        },
      },
    ];
    if (canCreateChannel) {
      items.push({
        key: 'channel',
        icon: 'channel',
        labelKey: 'channels.create.phoneTitle',
        hintKey: 'sidebar.plus.newChannelHint',
        onPress: () => {
          menuPickedRef.current = true;
          setCreate('channel');
        },
      });
    }
    // 에이전트 부르기 · 작업 맡기기 · 내 맥에 물어보기는 「AI」 시트 하나로 모였다(N10 #3598).
    // 4번째 탭은 없다(ADR-0189 D1) — 이 한 줄이 시트를 연다. 시트가 열리는 누름 한 번에
    // 햅틱 한 번(`lib/haptics.ts`).
    items.push({
      key: 'ai',
      icon: 'agent',
      labelKey: 'sidebar.ai.title',
      hintKey: 'sidebar.plus.aiHint',
      onPress: () => {
        menuPickedRef.current = true;
        haptics.light();
        setAi(true);
      },
    });
    // ADR-0202 D3·D6 (#3842): 「작업」은 어느 에이전트에게든 맡긴 일의 결과 화면이다. 호스팅
    // 에이전트(그록봇)·팀 AI의 일은 코드 실행 호스트 없이도 생기므로, 이 문은 더 이상 호스트
    // 유무(`workConsoleAvailable`)로 접지 않는다(웹 사이드바 「작업」 줄과 같다). 호스트가
    // 필요한 것은 세션 상세(`openWorkSession`)뿐이고 그 문은 아래에서 그대로 접힌다.
    // 「내 업무」는 여기 없다: 하단 줄의 제 칸이 연다(#8126).
    items.push({
      key: 'work',
      icon: 'work',
      labelKey: 'sidebar.plus.work',
      hintKey: 'sidebar.plus.workHint',
      onPress: () => {
        menuPickedRef.current = true;
        dispatch({type: 'openWorkList'});
      },
    });
    return items;
  }, [canCreateChannel, groupDmEnabled]);
  // 셸 위에 층이 하나라도 서 있는가. 크롬과 탭 판은 그 밑에 그려지고(트리 순서), 보조기술
  // 에서도 숨는다(`ShellChrome` 의 `coveredProps` — 크롬, 아래 `tabBody` — 탭 판, #5546).
  const covered =
    (create === 'dm' && groupDmEnabled) ||
    nav.conversation !== null ||
    nav.agentList ||
    nav.agent !== null ||
    nav.workList ||
    nav.workSession !== null ||
    nav.workItem !== null ||
    nav.hosted !== null ||
    nav.apps !== null ||
    nav.incomingAddresses !== null ||
    nav.outgoingNotifications !== null ||
    nav.settings ||
    nav.channelBrowse !== null ||
    nav.channelPreview !== null ||
    nav.teamMemoryGrants ||
    nav.workspacePage !== null;
  coveredRef.current = covered;
  // 앱을 켠 혜성이 앉을 자리(#8097): 부르기 칸의 얼굴이 코메토이고, 줄의 칸이 다 정해졌고, 아무것도 덮지 않았을 때만이다. 「시키기」 층이 뛰어나오는 자리와 같다.
  const summonSlots = barSlots(work, summon !== null);
  const summonAt = summonCenter(screen.width, screen.height, summonSlots);
  const cometto = summon !== null && summon !== 'pending' && isDefaultIdentity(summon.agent);
  useLaunchSeat(cometto && work !== 'pending' && !covered && asking === null ? summonAt : null);
  // 설정 위에 다른 층이 얹히면(알림 입구 등) 설정은 더 이상 VoiceOver 의 모달 경계가 아니다.
  const settingsOnTop =
    nav.settings &&
    nav.conversation === null &&
    !nav.agentList &&
    nav.agent === null &&
    !nav.workList &&
    nav.workSession === null &&
    nav.workItem === null &&
    nav.hosted === null &&
    nav.apps === null &&
    nav.incomingAddresses === null &&
    nav.outgoingNotifications === null &&
    nav.channelBrowse === null &&
    nav.channelPreview === null &&
    !nav.teamMemoryGrants;
  const teamMemoryGrantsOnTop =
    nav.teamMemoryGrants &&
    nav.conversation === null &&
    !nav.agentList &&
    nav.agent === null &&
    !nav.workList &&
    nav.workSession === null &&
    nav.workItem === null &&
    nav.hosted === null &&
    nav.apps === null &&
    nav.incomingAddresses === null &&
    nav.outgoingNotifications === null &&
    nav.channelBrowse === null &&
    nav.channelPreview === null;
  // 대화 밑에 탭 판 말고 다른 층(작업 목록·작업 상세·에이전트 목록·에이전트 상세 등)이 깔려 있는가 (#5546). 그 층들은 탭 판처럼 따로
  // 숨기지 않으므로 이때는 대화 판이 VoiceOver 의 모달 경계다 — 작업 상세 위의 대화(#1292)와 같은 이유. 탭 위에 바로 연 대화는 그대로
  // 모달이 아니다: 그 밑의 탭 판과 크롬은 `covered` 한 쌍이 뺀다.
  const layerUnderConversation =
    nav.agentList ||
    nav.agent !== null ||
    nav.workList ||
    nav.workSession !== null ||
    nav.workItem !== null ||
    nav.hosted !== null ||
    nav.apps !== null ||
    nav.incomingAddresses !== null ||
    nav.outgoingNotifications !== null ||
    nav.settings ||
    nav.channelBrowse !== null ||
    nav.channelPreview !== null ||
    nav.teamMemoryGrants;
  // 메뉴가 열린 채 다른 길(알림 탭 등)로 층이 서면 메뉴를 **접는다**. 숨기기만 하면
  // 층이 닫힐 때 아무도 부르지 않은 메뉴가 다시 뜬다(design-review L1).
  useEffect(() => {
    if (covered) setCreate(open => (open === 'menu' ? null : open));
  }, [covered]);

  // + 메뉴가 바깥 누름·VoiceOver escape로 실행 없이 닫히면 초점을 + 로 돌려놓는다(#7514).
  const menuOpen = create === 'menu' && !covered;
  useEffect(() => {
    if (wasMenuOpenRef.current && !menuOpen) {
      const picked = menuPickedRef.current;
      menuPickedRef.current = false;
      if (!picked && create === null && !ai && !covered && nav.tab === menuTabRef.current) {
        const handle = findNodeHandle(plusButtonRef.current);
        if (handle !== null) AccessibilityInfo.setAccessibilityFocus(handle);
      }
    } else if (menuOpen) {
      menuPickedRef.current = false;
      menuTabRef.current = nav.tab;
    }
    wasMenuOpenRef.current = menuOpen;
  }, [menuOpen, create, ai, covered, nav.tab]);

  // 하단 줄이 대화 층을 따라 내려가고 올라온다(#8126).
  const conversationTrack = useLayerTrack(nav.conversation !== null);

  const huddle = useOptionalHuddleCall();
  const [headerHeights, setHeaderHeights] = useState<Record<string, number>>({});
  const onSurfaceHeaderHeight = useCallback((surfaceId: string, height: number) => {
    setHeaderHeights(prev => (prev[surfaceId] === height ? prev : {...prev, [surfaceId]: height}));
  }, []);
  const [bandHeight, setBandHeight] = useState<number>(BAND.height);
  const activeSurface = activeHuddleSurface(nav);
  const activeHeaderHeight = headerHeights[activeSurface] ?? CONV.headHeight;
  const bandShown = huddleTopHostShown(huddle, openedChannelId);
  const bandClearance = huddleBandClearance(bandShown, bandHeight);

  return (
    <ConsentProvider key={sessionScopeKey} workspaceId={workspaceId} id={member.id}
      role={memberFor(directoryQuery.directory, member.id)?.role} openSettings={openConsent}>
    <MainAgentContext.Provider value={chosen}>
    <TopBandInsetProvider
      activeSurface={activeSurface}
      clearance={bandClearance}
      onHeaderHeight={onSurfaceHeaderHeight}>
    <Canvas>
      {/* Renders nothing. Mounted in the SHELL rather than in either surface
          that reads it (goal RN-T2), because the value of a 작업 중 badge is
          telling you an agent is working somewhere you are NOT looking — a rail
          that only ran while the agent list was open could never light a row
          you had not already opened. It detaches itself when the background
          policy parks the socket; see the file's own note on why. */}
      <AgentWorkingRail />
      {/* Renders nothing. 승인 카드가 올라오면 승인 원장을 바로 다시 읽는다(#5125): 홈 「작업 중」 카드·에이전트 탭이
          원장을 따라 제때 바뀐다. 구독은 위 레일이 이미 가진 채널 구독을 나눠 쓴다. */}
      <ApprovalsLiveSync />
      {/* Renders nothing. 프로젝트의 업무가 바뀌었다는 신호(번호와 id뿐)가 오면 내 확인 차례 · 내 업무 · 열린 상세를 서버에 다시 묻는다(#8202). */}
      <WorkLiveSync />
      {/* Renders nothing. DM 참여자가 바뀌었다는 신호가 오면 대화 목록을 다시 읽는다(#8126). */}
      <DmMembersLiveSync />
      {/* Renders nothing. 내가 초대한 에이전트가 들어왔다는 신호가 오면 초대 알림과 명부를 다시 읽는다(#8079 · #8126). */}
      <InviteNoticesLiveSync />
      {/* Renders nothing and receives nothing. 이 폰이 작업공간 출석부에 세어져서 동료의 점에 「온라인」으로
          보이게 한다(ADR-0160 ②, #4692). 구독 하나이고 소켓을 따라 오르내린다. */}
      <OnlineRollCall />
      {/* 그리는 것이 없다. 시킨 일을 층이 닫힌 뒤에도, 다른 화면에서도 지켜본다(#8126). 하단 줄과 층이 같은 사실을 읽는다. */}
      <AskDesks key={`desks-${quickAsk.book.scope}`} book={quickAsk.book} directory={quickAsk.directory} openChannelId={nav.conversation?.channelId ?? null} />
      {/* Renders nothing. 셸 띠(홈·받은함·에이전트)가 서는 순간 VoiceOver 가 한 번 읽는다(#5262). 띠는 화면마다 서고 숨은 탭도 마운트돼 있어서
          낭독은 띠 안이 아니라 셸에 하나만 둔다 - 띠마다 달면 한 번 끊김이 두세 번 들린다. */}
      <ShellStripAnnouncer />
      {/* 탭 화면은 바닥 위에 투명하게 선다. 목록 끝은 탭바 밑에 숨지 않도록 시안의
          140 만큼 비운다(`useTabBarClearance`).

          층이 서 있는 동안 탭 판은 보조기술에서 숨는다(#5546) — 크롬과 같은 `coveredProps` 한 쌍(iOS `accessibilityElementsHidden`,
          Android `no-hide-descendants`)이다. 층은 셸을 덮는 불투명한 판이라 눈에는 판만 보이는데, 탭 위에 바로 연 대화는 모달이 아니어서(아래
          `layerUnderConversation`) 안 빼면 낭독이 판 뒤의 홈 목록 행·업데이트 단추·내 얼굴에 닿는다. 숨김은 언마운트가 아니다 — 층이 걷히면
          (`covered` 가 거짓) 펼치는 것이 없어져 같은 자리 그대로 낭독에 돌아온다. */}
      <TabBarClearanceProvider>
        <HomeDockProvider value={homeDock}>
        {/* 켜 둔 채 iOS의 글자 크기를 바꾸면 내용이 그대로인 글은 처음 잰 상자에 남아 잘린다(#8126). 탭 화면만 새 배율로 다시 세운다: 대화 층은 이미 맞고, 쓰던 글을 잃지 않게 건드리지 않는다. */}
        <View key={`text-${screen.fontScale}`} style={styles.tabBody} {...coveredProps(covered)} testID="shell-tab-body">
          <TabPane active={nav.tab === 'home'}>
            <TopBandSurfaceScope surfaceId="tab:home">
              <SidebarScreen
                active={nav.tab === 'home'}
                visible={nav.tab === 'home' && !covered}
                rowsVisible={homeRowsShown && !covered}
                homeTap={homeTap}
                offerProjectMenu={offerProjectMenu}
                onOpenWorkItem={onOpenWorkItem}
                openChannelId={nav.conversation?.channelId ?? null}
                onOpenConversation={onOpenConversation}
                onOpenSearch={onOpenSearch}
                onOpenChannelBrowse={onOpenChannelBrowse}
                onOpenWorkList={onOpenWorkList}
                onStartDm={onStartDm}
                onOpenInbox={onOpenInbox}
                onOpenSettings={onOpenSettings}
                onOpenWorkspaces={onOpenWorkspaces}
                onChannelLeft={onChannelLeft}
                onDmLeftReceipt={setDmLeftReceipt}
                dmLeftReceipt={dmLeftReceipt}
                onDismissDmLeftReceipt={dismissDmLeftReceipt}
                notificationNotice={combinedNotificationNotice}
                onDismissNotificationNotice={dismissCombinedNotificationNotice}
              />
            </TopBandSurfaceScope>
          </TabPane>
          {/* 「내 업무」(#8202 · #8126). 처음 열 때 서고, 그 뒤로는 숨어도 마운트된 채라 굴린 자리를 지킨다. 업무 하나와 그 대화는 아래에서 층으로 선다. */}
          {work !== 'off' && visited.current.has('work') ? (
            <TabPane active={nav.tab === 'work'} fadeOnMount>
              <TopBandSurfaceScope surfaceId="tab:work">
                <WorkItemsScreen active={nav.tab === 'work' && !covered} onOpenItem={onOpenWorkItem} />
              </TopBandSurfaceScope>
            </TabPane>
          ) : null}
          <TabPane active={nav.tab === 'inbox'}>
            <TopBandSurfaceScope surfaceId="tab:inbox">
              {/* 숨김은 언마운트가 아니다 (goal RN-B4d / #1020). 탭을 여는 것이 마운트가
                  아니므로 react-query 에는 재조회를 걸 계기가 없고, 그래서 승인이
                  도착해도 인박스는 「지금 결정할 일이 없습니다」를 유지했다. 보이게 된
                  그 순간을 화면에 말해 준다. */}
              <InboxScreen
                active={nav.tab === 'inbox'}
                visible={nav.tab === 'inbox' && !covered}
                reportsAsked={nav.reportsAsked}
                onOpenConversation={onOpenConversation}
                onOpenTeamMemoryGrants={onOpenTeamMemoryGrants}
                onOpenWorkItem={onOpenWorkItem}
                onOpenMyWork={onOpenMyWork}
              />
            </TopBandSurfaceScope>
          </TabPane>
          {visited.current.has('search') ? (
            <TabPane active={nav.tab === 'search'} fadeOnMount>
              <TopBandSurfaceScope surfaceId="tab:search">
                {/* 씨앗이 바뀌면 새로 세운다: 검색 화면은 자기 입력을 들고 있어서,
                    사이드바가 넘긴 새 검색어는 새 화면으로만 들어간다. */}
                <SearchScreen
                  key={nav.searchSeed?.seq ?? 0}
                  initialQuery={nav.searchSeed?.initialQuery ?? ''}
                  active={nav.tab === 'search'}
                  visible={nav.tab === 'search' && !covered}
                  onOpenResult={onOpenConversation}
                  onOpenChannelBrowse={onOpenChannelBrowse}
                  onExit={onExitSearch}
                />
              </TopBandSurfaceScope>
            </TabPane>
          ) : null}
        </View>
        </HomeDockProvider>
      </TabBarClearanceProvider>
      {/* 홈과 찾기의 줄을 꾹 누른 메뉴. 두 판이 함께 써서 어느 판에도 속하지 않는다(`HomeDock`). */}
      <HomeMenuHost dock={homeDock} />

      <BottomChrome track={conversationTrack} over={nav.conversation !== null && !layerUnderConversation} covered={covered}>
      <HomeDockHost dock={homeDock} active={homeRowsShown} covered={covered} />
      <ShellBottomBar
        // 검색은 칸이 없다: 홈의 찾기 단추에서 온 것이라 홈이 골라져 있고, 홈을 누르면 돌아온다.
        current={nav.tab === 'search' ? 'home' : nav.tab}
        inboxCount={needsMe.total}
        homeUnread={needsMe.homeUnread}
        onSelect={selectTab}
        projectPlus={atHome && projectMenu !== null}
        onPlus={atHome && projectMenu ? projectMenu : () => setCreate(open => (open === 'menu' ? null : 'menu'))}
        plusOpen={create === 'menu'}
        plusRef={plusButtonRef}
        work={work}
        summon={summon}
        summonRef={summonButtonRef}
        docked={docked}
        covered={covered}
      />
      </BottomChrome>
      {/* 메뉴는 크롬 바로 뒤, 층들 앞에 그린다: 탭바 위에 떠야 하고, 층이 열리는
          순간(행을 고른 순간)에는 이미 닫혀 있다. */}
      {create === 'menu' && !covered ? (
        <PlusMenu items={plusItems} slots={summonSlots.length} onClose={closeCreate} />
      ) : null}

      {/* 「설정」 — 홈 머리의 내 얼굴이 여는 전체 화면(#4457). 층 중 가장 아래라 다른 층보다 먼저
          그린다(트리 순서가 쌓임 순서다): 설정 위에 얹히는 길이 생겨도 그 층이 위에 선다. 닫힐 때는
          언마운트한다 — 안쪽 장·스크롤은 다시 열 때 처음부터다. 모달 페이지처럼 아래에서 올라오고(`enter="rise"`,
          동작 줄이기면 즉시) 머리의 X 는 내려가며 닫는다(`useLayerClose`) — 대화 층(아래, #6150)과 이 층 말고는 움직임 없이 선다. */}
      {nav.settings ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={settingsOnTop}
          style={styles.overlay}
          onBack={onBack}
          enter="rise"
          testID="settings-pane">
          <SettingsScreen key={settingsVisit} onBack={onBack} initialPage={settingsEntry} onOpenTeamMemoryGrants={onOpenTeamMemoryGrants} />
        </EdgeSwipeBack>
      ) : null}

      {/* 「팀 기억 허용」 — 인박스 관리자 알림 줄이 여는 모달 페이지(#7411, 장면 G6 ②). */}
      {nav.teamMemoryGrants ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={teamMemoryGrantsOnTop}
          style={styles.overlay}
          onBack={onBack}
          enter="rise"
          testID="team-memory-grants-pane">
          <TeamMemoryGrantsScreen onClose={onBack} fromAsk={fromAgentAsk} />
        </EdgeSwipeBack>
      ) : null}

      {/* 워크스페이스의 장(#4289): 추가 · 초대로 참여 · 다시 로그인 · 멤버 초대. 여는 길이 모두 층을 걷고 하나만 세워서 이 위에도 아래에도 다른 층이 없다. */}
      {nav.workspacePage ? (
        <EdgeSwipeBack
          key={nav.workspacePage.seq}
          accessibilityViewIsModal
          style={styles.overlay}
          onBack={onBack}
          enter="push"
          testID="workspace-page-pane">
          <WorkspacePages page={nav.workspacePage.page} onBack={onBack} />
        </EdgeSwipeBack>
      ) : null}

      {/* 탭이던 두 층 (ADR-0189 D1). + 메뉴가 열고, 한 번 열린 뒤로는 닫혀도
          마운트된 채 남는다 — 탭일 때와 같은 이유(스크롤 자리)로. */}
      {visited.current.has('workList') ? (
        <EdgeSwipeBack
          // 목록이 **맨 위**일 때만 모달 경계다. 시트의 「#채널에서 보기」는 세션 없이 대화를 이 목록 위에 열고, 그 대화의 작성자
          // 얼굴은 에이전트 상세를 연다 — 그때도 목록이 모달이면 iOS 는 형제인 위 층을 통째로 낭독에서 뺀다(#5546).
          accessibilityViewIsModal={nav.workList && nav.workSession === null && nav.agent === null && nav.conversation === null}
          style={[styles.overlay, !nav.workList && styles.hidden]}
          onBack={onBack}
          testID="work-list-pane">
          <TopBandSurfaceScope surfaceId="layer:workList">
            {/* ADR-0202 D6: 결과 중심 「작업」 한 화면(내 것 / 팀 전체). 옛 팀 보드 판
                (`TeamBoardScreen`)은 코드로 남는다. */}
            <WorkJobsScreen
              active={nav.workList && nav.workSession === null}
              onOpenConversation={onOpenConversation}
              onOpenAgentSession={workConsole ? onOpenWorkSession : undefined}
              onBack={onBack}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {visited.current.has('agentList') ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={
            nav.agentList && nav.agent === null && nav.hosted === null
          }
          style={[styles.overlay, !nav.agentList && styles.hidden]}
          onBack={onBack}
          testID="agent-list-pane">
          <TopBandSurfaceScope surfaceId="layer:agentList">
            <AgentsScreen
              active={nav.agentList && nav.agent === null && nav.hosted === null}
              onOpenAgent={onOpenAgent}
              onOpenHostedList={onOpenHostedList}
              onBack={onBack}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* One agent sits UNDER the conversation it opens, and stays mounted
          behind it: coming back from an agent's DM must land on that agent
          rather than two steps out. */}
      {nav.agent ? (
        <EdgeSwipeBack
          // 위에 대화가 없으면 이 판이 맨 위다 — 밑의 에이전트 목록(그리고 작업 목록)을 낭독에서 뺀다(#5546). 위에 설 수 있는 층은
          // 대화뿐이다(작업 상세·호스티드·앱은 에이전트와 배타적, `navReducer`). 작업 상세 판과 같은 모양이다.
          accessibilityViewIsModal={nav.conversation === null}
          style={styles.overlay}
          onBack={onBack}
          testID="agent-detail-pane">
          <TopBandSurfaceScope surfaceId="layer:agent">
            <AgentDetailScreen
              agent={nav.agent}
              onBack={onBack}
              onOpenConversation={onOpenConversation}
              onDelegateWork={onDelegateWork}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* The 작업 detail is a phone-native push over its list. A conversation
          opened from it sits above this layer, so one back returns here and a
          second back returns to the workspace-wide list. */}
      {nav.workSession ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.conversation === null}
          style={styles.overlay}
          onBack={onBack}
          testID="work-detail-pane">
          <TopBandSurfaceScope surfaceId="layer:workSession">
            <WorkSessionDetailScreen
              active={nav.conversation === null}
              sessionId={nav.workSession.sessionId}
              permissionLanding={nav.workSession.permission}
              onBack={onBack}
              onOpenConversation={onOpenConversation}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* 업무 하나(#8202) — 「내 업무」 탭 위, 또는 알림이 연 자리 위. 바닥은 탭 판과 같은 그라데이션이다. */}
      {nav.workItem ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.conversation === null}
          style={styles.overlay}
          onBack={onBack}
          testID="work-item-pane">
          <TopBandSurfaceScope surfaceId="layer:workItem">
            <Canvas>
              <WorkItemDetailScreen key={nav.workItem.number} active={nav.conversation === null} number={nav.workItem.number} onBack={onBack} />
            </Canvas>
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* 호스티드 연결 관전 (goal HAP-UX3). 목록은 에이전트 목록 위에 뜨고, 상세는
          그 목록 위에 뜬다. 목록은 상세가 열려 있는 동안에도 마운트된 채 밑에 남아,
          뒤로가기가 상세를 벗기면 리마운트 없이 드러난다. */}
      {nav.hosted ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.hosted.kind === 'list'}
          style={styles.overlay}
          onBack={onBack}
          testID="hosted-list-pane">
          <TopBandSurfaceScope surfaceId="layer:hostedList">
            <HostedConnectionsScreen
              active={nav.hosted.kind === 'list'}
              onBack={onBack}
              onOpenConnection={onOpenHostedConnection}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {nav.hosted?.kind === 'detail' ? (
        <EdgeSwipeBack
          accessibilityViewIsModal
          style={styles.overlay}
          onBack={onBack}
          testID="hosted-detail-pane">
          <TopBandSurfaceScope surfaceId="layer:hostedDetail">
            <HostedConnectionDetailScreen
              connection={nav.hosted.connection}
              onBack={onBack}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* 「앱」 읽기 (U-4 #3951). 목록 위에 상세가 뜨고, 목록은 상세가 열려 있는 동안에도 마운트된 채 밑에
          남아 뒤로가 리마운트 없이 드러난다(호스티드 연결 층과 같은 모양). 설치·허용은 이 층에 없다. */}
      {nav.apps ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.apps.kind === 'list'}
          style={styles.overlay}
          onBack={onBack}
          testID="apps-list-pane">
          <TopBandSurfaceScope surfaceId="layer:appsList">
            <AppsScreen
              active={nav.apps.kind === 'list'}
              onBack={onBack}
              onOpenApp={onOpenApp}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {nav.apps?.kind === 'detail' ? (
        <EdgeSwipeBack
          accessibilityViewIsModal
          style={styles.overlay}
          onBack={onBack}
          testID="apps-detail-pane">
          <TopBandSurfaceScope surfaceId="layer:appsDetail">
            <AppDetailScreen
              pluginId={nav.apps.pluginId}
              name={nav.apps.name}
              onBack={onBack}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* 「받는 주소」 읽기 전용 층(wh-U6 #7473). 소유자·관리자 전용, 쓰기·복사 0개. */}
      {externalWebhooksScopeMatches && nav.incomingAddresses ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.incomingAddresses.kind === 'list'}
          style={styles.overlay}
          onBack={onBack}
          testID="incoming-addresses-pane">
          <TopBandSurfaceScope surfaceId="layer:incomingAddressesList">
            <IncomingAddressesScreen
              active={nav.incomingAddresses.kind === 'list'}
              onBack={onBack}
              onOpenAddress={onOpenIncomingAddress}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {externalWebhooksScopeMatches && nav.incomingAddresses?.kind === 'detail' ? (
        <EdgeSwipeBack
          accessibilityViewIsModal
          style={styles.overlay}
          onBack={onBack}
          testID="incoming-address-detail-pane">
          <TopBandSurfaceScope surfaceId="layer:incomingAddressDetail">
            <IncomingAddressDetailScreen
              installationId={nav.incomingAddresses.installationId}
              onBack={onBack}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* 「보내는 알림」 읽기 전용 층(wh-U6 #7473). 소유자·관리자 전용, 쓰기·복사 0개. */}
      {externalWebhooksScopeMatches && nav.outgoingNotifications ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.outgoingNotifications.kind === 'list'}
          style={styles.overlay}
          onBack={onBack}
          testID="outgoing-notifications-pane">
          <TopBandSurfaceScope surfaceId="layer:outgoingNotificationsList">
            <OutgoingNotificationsScreen
              active={nav.outgoingNotifications.kind === 'list'}
              onBack={onBack}
              onOpenNotification={onOpenOutgoingNotification}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {externalWebhooksScopeMatches && nav.outgoingNotifications?.kind === 'detail' ? (
        <EdgeSwipeBack
          accessibilityViewIsModal
          style={styles.overlay}
          onBack={onBack}
          testID="outgoing-notification-detail-pane">
          <TopBandSurfaceScope surfaceId="layer:outgoingNotificationDetail">
            <OutgoingNotificationDetailScreen
              subscriptionId={nav.outgoingNotifications.subscriptionId}
              onBack={onBack}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {/* 「채널 둘러보기」(#5846). 닫히면 언마운트한다 — 열 때마다 다시 읽는다. 대화는 이 층을 걷고 열린다(`openChannelFromBrowse`). */}
      {nav.channelBrowse ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.conversation === null && nav.channelPreview === null}
          style={styles.overlay}
          onBack={onBack}
          testID="channel-browse-pane">
          <ChannelBrowseScreen
            key={nav.channelBrowse.seq}
            initialQuery={nav.channelBrowse.initialQuery}
            onClose={onBack}
            onOpenChannel={onOpenChannelFromBrowse}
            onPreview={onOpenChannelPreview}
          />
        </EdgeSwipeBack>
      ) : null}

      {/* 「채널 미리 보기」(#5847): 둘러보기 위의 층. 참여하면 `openChannelFromBrowse` 가 둘 다 걷고 그 대화를 연다. */}
      {nav.channelPreview ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={nav.conversation === null}
          style={styles.overlay}
          onBack={onBack}
          testID="channel-preview-pane">
          <ChannelPreviewScreen
            key={nav.channelPreview.channelId}
            channel={nav.channelPreview}
            onClose={onBack}
            onOpenChannel={onOpenChannelFromBrowse}
          />
        </EdgeSwipeBack>
      ) : null}

      {/* ## 좌측 엣지에서 밀면 닫힌다 (goal RN-U2)
          화면 좌측 가장자리를 오른쪽으로 밀면 이전 화면으로 돌아간다.

          래퍼가 여기 있는 것은 **움직여야 하는 것이 오버레이 자신**이기 때문이다.
          이 뷰가 셸을 덮는 불투명한 판이므로, 이것이 오른쪽으로 밀려나야 밑에
          있던 탭 화면이 드러난다. 안쪽(예: `Screen`)을 움직이면 이 판의 배경색이
          제자리에 남아 아무것도 드러나지 않는다.

          탭 전환에는 걸지 않는다 — 탭은 push 가 아니라 나란한 곳이고, 그 사이를
          스와이프로 잇는 것은 이 피드백이 요청한 것이 아니다.

          ## 오른쪽에서 밀려 들어오고, ‹ 는 오른쪽으로 물러난다 (#6150, 시안 1 P4)
          채널 · DM 모두 같다(`enter="push"`, 240ms · 180ms, 동작 줄이기면 0). 알림을 눌러 들어온 대화는 밀려 들어오지 않고 처음부터
          자리에 선다(`enterStill`) — 앱 밖에서 오는 새 입구다. 판은 다른 대화를 열어도 마운트된 채 새 대화를 그리므로, 대화가 바뀌면
          (`enterKey` = 채널 id) 들어옴을 다시 돌린다: 대화 안에서 다른 DM 으로 건너가면 새 대화가 밀려 들어온다.
          뒤로는 지금처럼 한 겹이다 — 앞 대화로 돌아가는 쌓임은 없다. */}
      {nav.conversation ? (
        <EdgeSwipeBack
          accessibilityViewIsModal={layerUnderConversation}
          style={styles.overlay}
          onBack={onBack}
          enter="push"
          enterStill={
            nav.conversation.notification !== undefined ||
            nav.conversation.liveActivityRun !== undefined
          }
          enterKey={nav.conversation.channelId}
          track={conversationTrack}
          testID="conversation-pane">
          <TopBandSurfaceScope surfaceId="layer:conversation">
            <ConversationScreen
              onOpenWorkItem={onOpenWorkItem}
              groupDmEnabled={groupDmEnabled}
              shellCovered={addMembersTo !== null || create !== null || asking !== null || ai || askMac ||
                delegate !== null || workspaces || inviteLink.server !== null}
              channelId={nav.conversation.channelId}
              title={nav.conversation.title}
              anchor={nav.conversation.anchor}
              notification={nav.conversation.notification}
              liveActivityRun={nav.conversation.liveActivityRun}
              onBack={onBack}
              // ADE 관제 목록의 카드가 자기 채널로 확대되는 길 (이슈 1137). 셸의
              // 같은 액션이라 뒤로가기는 여전히 한 겹씩 벗겨진다.
              onOpenConversation={onOpenConversation}
              onOpenAgent={onOpenAgent}
              onDelegateWork={onDelegateWork}
              onAskMac={onAskMacFromConversation}
              // 대화의 이 길은 개인 에이전트를 부른 직후 그 세션으로 가는 것 하나다(`usePersonalAgentCall`) — 보낸 직후와 같다.
              onOpenWorkSession={onEnterWorkSession}
              onOpenWorkList={onOpenWorkList}
              onOpenSettings={onOpenSettingsFromConversation}
              // 대화 안 검색의 「모든 대화에서 ›」(#5384): 같은 말로 검색 탭을 연다.
              onOpenSearch={onOpenSearch}
              onDmLeftReceipt={setDmLeftReceipt}
              onOpenMemberAdd={setAddMembersTo}
            />
          </TopBandSurfaceScope>
        </EdgeSwipeBack>
      ) : null}

      {create === 'dm' && groupDmEnabled ? (
        <NewConversationPage onOpenConversation={onOpenConversation} onClose={closeCreate} />
      ) : create === 'dm' ? (
        <NewMessageSheet
          onOpenConversation={onOpenConversation}
          onClose={closeCreate}
        />
      ) : null}
      {create === 'channel' ? (
        <NewChannelSheet
          onOpenConversation={onOpenConversation}
          onCreated={setAddMembersTo}
          onClose={closeCreate}
        />
      ) : null}
      {addMembersTo ? (
        <ChannelMemberAddSheet target={addMembersTo} onClose={closeAddMembers} />
      ) : null}
      {ai ? (
        <AiSheet
          onClose={closeAi}
          onDelegate={() => {
            setAi(false);
            setDelegate({});
          }}
          onOpenAgentList={() => {
            setAi(false);
            onOpenAgentList();
          }}
          onOpenApps={() => {
            setAi(false);
            onOpenApps();
          }}
          onOpenIncomingAddresses={() => {
            setAi(false);
            onOpenIncomingAddresses();
          }}
          onOpenOutgoingNotifications={() => {
            setAi(false);
            onOpenOutgoingNotifications();
          }}
          onAskMac={harness => {
            setAi(false);
            setAskHarness(harness);
            setAskPrompt(undefined);
            setAskMac(true);
          }}
        />
      ) : null}
      {askMac ? (
        <AskMacSheet
          initialHarness={askHarness}
          initialPrompt={askPrompt}
          onClose={closeAskMac}
          onUseAgent={() => {
            closeAskMac();
            setDelegate({});
          }}
          onOpenSession={onEnterWorkSession}
          onOpenWorkList={() => dispatch({type: 'openWorkList'})}
        />
      ) : null}
      {delegate !== null ? (
        <DelegateWorkSheet
          prefill={delegate}
          boardAvailable
          onClose={closeDelegate}
          // 접수되면 작업 보드로 간다. 보드는 닫혀 있던 사람에게도 한 번에 보이도록 층을
          // 새로 연다(`openWorkList`는 열린 대화·에이전트 층을 걷는다).
          onSubmitted={() => dispatch({type: 'openWorkList'})}
        />
      ) : null}
      {/* 통화 띠 · 통화 화면 · 소리 나갈 곳 시트(#2768, 시안 19 U4). 허들 공급자가 없거나 런타임이 없으면 아무것도 그리지 않는다. */}
      <HuddleHost
        openChannelId={openedChannelId}
        selfMemberId={member.id}
        directory={directoryQuery.directory}
        onOpenChannel={onOpenConversation}
        headerHeight={activeHeaderHeight}
        onBandHeightChange={setBandHeight}
      />
      {workspaces ? (
        <WorkspaceSheet
          canInvite={isWorkspaceOperator(memberFor(directoryQuery.directory, member.id)?.role)}
          onAdd={() => openWorkspacePage({kind: 'add'})}
          onInvite={() => openWorkspacePage({kind: 'invite'})}
          onSignIn={({workspaceId: place, workspaceName, slug}) => openWorkspacePage({kind: 'signIn', workspaceId: place, name: workspaceName, slug})}
          onClose={closeWorkspaces}
        />
      ) : null}
      {inviteLink.server !== null ? (
        <InviteLinkSheet
          server={inviteLink.server}
          onClose={inviteLink.close}
          onOpenSettings={onOpenSettingsFromInvite}
        />
      ) : null}
      {/* 업데이트 뒤 처음 열 때 「업데이트 소식」을 한 번 올린다(#4937). 셸이 한가할 때만(층·다른 시트가 없을 때) 선다. */}
      <ReleaseNotesLaunchHost
        idle={!covered && create === null && asking === null && !ai && !askMac && delegate === null && !workspaces && !inviteLink.met}
        onOpenDetails={onOpenReleaseNotes}
      />
      {/* 「시키기」 층(#8126). 맨 끝에 그려 하단 줄도 통화 띠도 그 뒤에서 함께 흐려진다. 사람이나 워크스페이스가 바뀌면 새로 선다. */}
      {asking !== null ? (
        <QuickAskLayer
          key={quickAsk.book.scope}
          quickAsk={quickAsk}
          door={asking.agent}
          from={summonAt}
          onOpenConversation={onOpenConversation}
          onClose={closeAsk}
        />
      ) : null}
    </Canvas>
    </TopBandInsetProvider>
    </MainAgentContext.Provider>
    </ConsentProvider>
  );
}

/** 셸에서 지금 맨 위에 서 있는 화면의 이름 — 그 화면의 측정된 머리 높이를 통화 띠에 넘긴다(#2768 H1). */
export function activeHuddleSurface(nav: typeof INITIAL_NAV): string {
  if (nav.conversation !== null) return 'layer:conversation';
  if (nav.channelPreview !== null) return 'layer:channelPreview';
  if (nav.channelBrowse !== null) return 'layer:channelBrowse';
  if (nav.apps !== null) return nav.apps.kind === 'detail' ? 'layer:appsDetail' : 'layer:appsList';
  if (nav.incomingAddresses !== null) {
    return nav.incomingAddresses.kind === 'detail'
      ? 'layer:incomingAddressDetail'
      : 'layer:incomingAddressesList';
  }
  if (nav.outgoingNotifications !== null) {
    return nav.outgoingNotifications.kind === 'detail'
      ? 'layer:outgoingNotificationDetail'
      : 'layer:outgoingNotificationsList';
  }
  if (nav.hosted !== null) return nav.hosted.kind === 'detail' ? 'layer:hostedDetail' : 'layer:hostedList';
  if (nav.workSession !== null) return 'layer:workSession';
  if (nav.workItem !== null) return 'layer:workItem';
  if (nav.agent !== null) return 'layer:agent';
  if (nav.agentList) return 'layer:agentList';
  if (nav.workList) return 'layer:workList';
  if (nav.workspacePage !== null) return 'layer:workspacePage';
  if (nav.teamMemoryGrants) return 'layer:teamMemoryGrants';
  if (nav.settings) return 'layer:settings';
  return `tab:${nav.tab}`;
}

/**
 * 탭 화면 하나의 칸. 보이는 칸은 `flex: 1`, 숨은 칸은 `display: none` — 언마운트가 아니다
 * (스크롤 자리 보존, 위 머리 주석).
 *
 * ## 탭이 바뀔 때의 움직임 (#3580)
 *
 * 새로 보이는 칸은 **불투명도만** 0 → 1 로 150ms(`EASE_OUT`) 드러난다. 이동·확대 없음:
 * 탭은 위계가 아니라 나란한 곳이고, 하루 수백 번 보는 전환에 깊이를 암시하는 슬라이드는
 * 값을 치른다(emil `animate-expo` §1). 선택이 어디로 옮겨갔는지는 탭바의 캡슐이 말한다.
 * 나가는 칸은 즉시 사라진다 — 둘을 동시에 그리면 비용과 겹침이 생긴다.
 *
 * - 첫 그림은 움직이지 않는다(앱 시작에 홈이 페이드인하지 않게). 처음 열릴 때 마운트되는
 *   검색 칸만 `fadeOnMount` 로 같은 페이드를 탄다.
 * - 도중에 다른 탭을 눌러도 입력을 잠그지 않는다: 값은 다시 열릴 때 0 에서 출발한다.
 * - 동작 줄이기: 페이드 없이 바로 1.
 * - 불투명도를 층 안쪽이 아니라 **칸**에 건다. 탭바의 `GlassView` 는 조상에 알파가 낮으면
 *   효과를 못 그리므로(`glass.tsx`), 이 칸은 탭바의 조상이 아니라 형제다.
 *
 * `useLayoutEffect` 인 이유: `display` 가 바뀐 그 그림이 불투명도 1 로 한 번 그려지고
 * 나서 0 으로 내려가면 깜빡임이 된다. 그리기 전에 0 을 세운다.
 */
export function TabPane({
  active,
  fadeOnMount = false,
  children,
}: {
  active: boolean;
  fadeOnMount?: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const styles = useStyles(buildStyles);
  const reduceMotion = useReduceMotionRef();
  const opacity = useRef(new Animated.Value(1)).current;
  const wasActive = useRef(fadeOnMount ? false : active);
  useLayoutEffect(() => {
    const opened = active && !wasActive.current;
    wasActive.current = active;
    if (!opened) return;
    if (reduceMotion.current) {
      opacity.setValue(1);
      return;
    }
    opacity.setValue(0);
    Animated.timing(opacity, {
      toValue: 1,
      duration: TAB_FADE_MS,
      easing: EASE_OUT,
      useNativeDriver: true,
    }).start();
  }, [active, opacity, reduceMotion]);
  return (
    <Animated.View
      style={[active ? styles.visible : styles.hidden, {opacity}]}
      testID={active ? 'tab-pane-active' : undefined}>
      {/* 페이드되는 조상 안의 유리는 리퀴드가 될 수 없다(`LiquidGlassAllowed`). */}
      <LiquidGlassAllowed.Provider value={false}>{children}</LiquidGlassAllowed.Provider>
    </Animated.View>
  );
}

const buildStyles = (color: Palette) => StyleSheet.create({
  tabBody: {flex: 1},
  // `display: none` rather than unmounting: see the header note on scroll
  // position. The hidden subtree keeps its state and does no layout work.
  visible: {flex: 1},
  hidden: {display: 'none'},
  overlay: {
    position: 'absolute',
    top: 0,
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: color.bg,
  },
});
