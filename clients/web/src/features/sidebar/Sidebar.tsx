import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { AnimatePresence, usePresence, useReducedMotion } from "motion/react";
import { useLocation, useNavigate } from "react-router-dom";
import {
  Archive,
  Hash,
  Lock,
  FolderPlus,
  Plus,
  Search,
  X,
} from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { uuidEq, type Channel, type RosterMember } from "@momo/core/lib/api";
import { fetchWorkspace } from "@momo/core/features/settings/api";
import { useSession } from "@/app/session";
import { beginWorkspaceReauth, requestWorkspaceSwitch } from "@/app/workspaceSwitch";
import { LeaveWorkspaceDialog } from "@/features/settings/LazyLeaveWorkspaceDialog";
import { rememberSettingsOpener } from "@/features/settings/settingsFocus";
import type { WorkspaceTileMenuActions } from "./WorkspaceTileMenu";
import { copyTileServerAddress, leaveFromTile, signOutOfWorkspace, tileFocusTarget } from "./workspaceTileActions";
import { useIdleWorkspaceStates } from "./useIdleWorkspaceStates";
import {
  getCurrentSlot,
  getRailAccountsSnapshot,
  subscribeSession,
  updateLedgerWorkspaceCopy,
} from "@/lib/session";
import { isSidebarTreeInert } from "@/app/sidebarPane";
import { useInertWhile, useShellNav } from "@/app/shellNav";
import { useApprovalWaits } from "@/features/inbox/useInbox";
import {
  agentTurnsInChannel,
  applyApprovalWaits,
  useAgentWorkingSignals,
  type AgentWorkingSignal,
} from "@/features/agents/agentWorkingSignal";
import { AgentTurnBadge as AgentTurnStatusBadge } from "@/features/agents/AgentTurnBadge";
import { assistantDeadline } from "@momo/core/features/agents/assistantStatus";
import { activityRail } from "@momo/core/features/agents/activityRail";
import { useAgentLivenessLookup } from "@/features/agents/useAgentLiveness";
import { useRerenderAt } from "@/features/agents/useRerenderAt";
import { turnSummary } from "@/features/agents/turnCopy";
import { agentCoverage } from "@momo/core/features/agents/agentRail";
import { agentTurnFixtureMode } from "@/features/agents/turnFixture";
import {
  channelLabel,
  channelLabelParts,
  dmFace,
  dmPeer,
  memberFor,
  memberNameParts,
  unreadFor,
  useChannels,
  useDirectory,
  workspaceIdentityKey,
  useReadStates,
  type Directory,
} from "@/features/workspace/useWorkspace";
import {
  readPhaseMayDim,
  rowEmphasis,
} from "@momo/core/features/sidebar/rowEmphasis";
import {
  canCreateChannelNow,
  DM_CLOSE_FAILURE_KEY,
  dmCloseButtonRef,
} from "@momo/core/features/channels/model";
import {
  useCreateChannelOpen,
  useOpenCreateChannel,
} from "@/features/channels/useCreateChannel";
import {
  useChannelBrowseOpen,
  useOpenChannelBrowse,
} from "@/features/channels/useChannelBrowse";
import { canBrowseChannelsNow } from "@momo/core/features/channels/browse";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/design/ui/dropdown-menu";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { EmptyInvite, InlineBanner, Skeleton } from "@/features/common/States";
import { LoadFailureLine, LoadFailureNote } from "@/features/common/LoadFailureBox";
import { loadCauseOf } from "@/features/common/loadFailure";
import { CONNECTION_KEYS } from "@momo/core/features/connection/copyKeys";
import { UpdateButton } from "@/features/updates/LazyUpdateButton";
import { ProjectSection } from "@/features/projects/ProjectSection";
import { SidebarRow, SidebarSection } from "./SidebarRow";
import { sidebarRowLabel } from "./sidebarRowLabel";
import { SidebarRowContextMenu } from "./SidebarRowContextMenu";
import { openChannelId } from "./openChannel";
import { OpenInApp } from "@/features/getApp/OpenInApp";
import { roveSidebarRows } from "./sidebarRoving";
import { askTarget } from "@momo/core/features/quickAsk/model";
import { useChosenAskAgent } from "@/features/quickAsk/askAgentStore";
import { Avatar } from "@/features/timeline/MessageRow";
import { WorkspaceRail, type RailDestination } from "./WorkspaceRail";
import { AttentionDot } from "./AttentionBadge";
import { useAskingChannels } from "@/features/agents/useChannelAsks";
import { SidebarDestinations } from "./SidebarDestinations";
import { destinationMarks } from "./sidebarBadge";
import { destinationActive } from "./sidebarDestinationsModel";
import { setSidebarBodySlot } from "./sidebarBodySlot";
import { workspaceRailTile } from "./workspaceRailModel";
import { ComettoMark } from "@/design/brand/ComettoMark";
import { ProfileCard } from "./ProfileCard";
import { PauseBanner } from "./PauseBanner";
import { awaitsTake } from "@momo/core/features/inbox/workArrivals";
import { useNeedsMe } from "@/features/inbox/useNeedsMe";
import { useWorkConfirmations } from "@/features/inbox/useWorkConfirmations";
import {
  isWorkPath,
  workViewOf,
  type WorkView,
} from "@momo/core/features/workbench/workTab";
import { sectionUnreadTotals, sidebarSectionListId } from "./sidebarSectionModel";
import {
  sidebarUnreadCounts,
  unreadChannelsInOrder,
} from "./sidebarUnread";
import { useSidebarPrefs } from "./useSidebarPrefs";
import {
  SectionDeleteConfirmDialog,
  SectionNameDialog,
  SidebarSectionMenu,
} from "./SidebarSectionDialogs";
import {
  deriveSidebarSections,
  SECTION_CREATE_TITLE_KEY,
  sidebarEmptySectionHintKey,
  sidebarSectionCapRef,
  SIDEBAR_DMS_ALL_CLOSED_HINT_KEY,
  SIDEBAR_PREFS_LOAD_RETRY_KEY,
  SIDEBAR_STARRED_TOUCH_HINT_KEY,
} from "@momo/core/features/sidebar/sidebarSections";
import { useSidebarDrag, type SidebarDropAction } from "./sidebarDnd";
import {
  neighborSidebarChannelRowId,
  scheduleSidebarChannelRowFocus,
} from "./sidebarRowFocus";
import {
  indexFallbackChannelId,
  readProjectionPhase,
  reopenDmOnDevice,
} from "./sidebarDmClosure";
import {
  dmShownNow,
  useDmClosureActions,
  useDmLedgerMigration,
  useDmVisibility,
} from "./useDmVisibility";
import { DmClosedMenu } from "./DmClosedList";
import { ChannelActivityCard } from "./LazyChannelActivity";
import { DmLeaveHost, DmLeaveReceiptRow } from "./DmLeaveHost";
import { requestDmLeave, useDmLeaveStore } from "./dmLeaveStore";
import { findSidebarChannelRow } from "./sidebarRowFocus";
import { dmLeaveMode, dmLeaveOffered } from "@momo/core/features/channels/dmLeave";
import { dmCloseOffered } from "@momo/core/features/sidebar/dmVisibility";
import { rosterLoaded } from "@momo/core/features/sidebar/goneDm";
import { myAgentsWithoutDm, SidebarAgentDmRow } from "./SidebarAgentDmRow";
import { useHoverNone } from "@/features/emoji/useHoverNone";
import {
  setSidebarSectionCollapsed,
  useSidebarSectionsCollapsed,
} from "./sidebarSectionPreference";
import { ConnectionCard } from "./ConnectionCard";
import { useArchivedChannels, useChannelArchiveSwitch } from "@/features/channels/useChannelArchive";
import { HuddleBar } from "@/features/huddles/HuddleBar";
import { HuddleSidebarGlyph } from "@/features/huddles/HuddleSidebarGlyph";
import { showsConnectionCard } from "@momo/core/features/connection/screenState";
import { Button } from "@/design/ui/button";
import { IconButton } from "@/design/ui/icon-button";
import type { DialogFocusTarget } from "@/design/ui/dialog";
import { cn } from "@/design/lib/cn";
import { DRAWER_SCRIM_MOTION } from "@/design/motion";
import { MOVE_UNREAD_CHANNEL_SHORTCUT } from "@/app/keyboardShortcuts";
import { globalShortcutsHeld } from "@/app/globalShortcutHold";
import { ShortcutHelpDialog } from "@/app/ShortcutHelpDialog";
import { ChannelBrowseDialog, CreateChannelDialog, NewDmDialog } from "@/features/channels/LazyChannelDialogs";
import { warmOn } from "@/lib/lazyPart";
import { useOpenNewDm } from "@/features/directory/useNewDm";
import { useOpenDm } from "@/features/directory/useOpenDm";
import { mayActOnLiveness } from "@momo/core/features/agents/liveness";
import { draftLabelChannel, draftPath, useGroupConversations } from "@/features/directory/groupConversations";
import { DmRowFace, DmStatusText, GroupDmFaces } from "./DmAvatar";
import { Tooltip } from "@/design/ui/tooltip";

// =============================================================================
// Sidebar (R-1 §1): workspace header, the two global surfaces (인박스 / 활동),
// the member directory, channels, DMs, and the settings entry. Real momowebqa
// data throughout: the unread numbers come from the server read-state
// projection (P7), never from a local count, so they match on every device.
//
// 멤버 sits with the global surfaces rather than above the channel list: it is a
// place you go, not a thing you are subscribed to. Starting a DM has its own door
// next to the DMs a person already has (#3662): the + on the 다이렉트 메시지
// header (and ⌘⇧K) opens the 새 다이렉트 메시지 picker, which goes to the
// existing DM or creates one (parity G-3/G-4).
// =============================================================================

/**
 * Turn pill on a channel row (R-1 §1, mac AgentWorkingChannelBadge). It says
 * the state in words and carries no digits: the cell to its right is an unread
 * count, and a second unlabelled number on the same row is a second count to
 * anyone reading quickly. Who and how many is in the accessible name; the
 * per-turn clocks are in the composer, which has the width for them.
 *
 * 내가 답할 물음이 있으면 낱말 대신 점 하나가 선다(#8066, 시안 W1): 이 줄에서는 답할 수 없으므로 「승인 필요」라고 말하지 않는다.
 * 무엇인지는 접근성 이름과 툴팁이 말한다. 남의 결정을 기다리는 것은 이 줄에 서지 않는다.
 */
function AgentTurnBadge({
  turns,
  asking,
  directory,
  live,
}: {
  turns: AgentWorkingSignal[];
  /** 내가 답할 물음이 있다(#8066). */
  asking: boolean;
  directory: Directory;
  /** The realtime rail is connected, so this state is confirmed, not remembered. */
  live: boolean;
}) {
  const formatMessage = useFormatMessage();
  const fallbackName = formatMessage("directory.profile.kindAgent");
  const nameFor = (memberId: string) => memberNameParts(directory, memberId, fallbackName);
  const livenessFor = useAgentLivenessLookup(turns.map(turn => turn.memberId));
  const now = Date.now();
  const deadline = Math.min(...turns.map(turn => assistantDeadline(turn, now) ?? Infinity));
  useRerenderAt(Number.isFinite(deadline) ? deadline : null);
  if (asking) {
    const label = turnSummary(turns, nameFor, formatMessage);
    return (
      <span className="flex shrink-0 items-center" title={label} data-testid="channel-ask">
        <span className="sr-only">{label}</span>
        <AttentionDot tone="amber" testId="channel-ask-dot" />
      </span>
    );
  }
  // 남의 결정을 기다리는 턴은 이 줄에서 내가 할 일이 아니다: 도는 일만 말한다.
  const rail = activityRail(turns.filter(turn => turn.state !== "awaiting_approval"), nameFor, now, { formatMessage, livenessFor });
  if (!rail) return null;
  return (
    <AgentTurnStatusBadge
      state={rail.lead.active ? "working" : "queued"}
      status={rail.lead.status?.kind}
      text={rail.lead.word}
      label={rail.label}
      live={live}
      testId="agent-turn-badge"
    />
  );
}

/** 「보관됨」 구역을 펼쳤다는 표시(접힘 원장의 열쇠). */
const ARCHIVED_OPEN_KEY = "archived-open";
const NO_TURNS: readonly AgentWorkingSignal[] = [];

export function Sidebar({
  onOpenQuickSwitcher,
  channelPaneCollapsed,
  treeHidden,
  listInRoute = false,
}: {
  onOpenQuickSwitcher: () => void;
  channelPaneCollapsed: boolean;
  treeHidden: boolean;
  /**
   * 데스크탑 「내 작업」 격자(#2854, 시안 ①): 목록 열(268)을 이 사이드바의 채널 트리가 아니라
   * 라우트의 세션 목록이 쓴다. 채널 목록은 언마운트하지 않고 숨긴다(스크롤·펼친 섹션이
   * 남는다). **레일(56)은 숨기지도 바꾸지도 않는다**(#3280): 모든 탭에서 같은 노드다.
   */
  listInRoute?: boolean;
}) {
  const { session, workspaceId, connStatus, logout } = useSession();
  // 레일 타일 메뉴의 「워크스페이스 나가기」 확인 창(#7173). 지금 타일에만 서는 항목이다.
  const [leaveTile, setLeaveTile] = useState<{ slot: number; name: string } | null>(null);
  const navigate = useNavigate();
  const navRef = useRef<HTMLDivElement>(null);
  // 「업무」 한 줄(ADR-0202 D6, #8081). 선택은 `/work`의 어느 보기든 「업무」다. 옛 팀 작업 탭은 목록
  // 열을 팀 세션 목록으로 바꿨지만(#3334), 이제 팀은 「작업」 화면의 필터라 목록 열은 채널이다.
  // (`SidebarTeamSessions`는 코드로 남는다: D6 「숨김 = 진입점만」.)
  const workLocation = useLocation();
  const currentWorkView: WorkView | null =
    isWorkPath(workLocation.pathname) ? workViewOf(workLocation.search) : null;
  // 목적지 선택(#3334): 펼침의 목록 열과 접힘의 레일 아이콘이 같은 판정을 읽는다.
  const { pathname } = workLocation;
  const destActive = destinationActive(pathname, currentWorkView, workLocation.search);
  const railActive: RailDestination | null = destActive.inbox
    ? "inbox"
    : destActive.work
      ? "work"
      : destActive.directory
        ? "directory"
        : destActive.ai
          ? "ai"
          : destActive.chat
            ? "chat"
            : null;
  // 「나에게 필요한 일」 단일 출처(#3337): 승인+응답 필요 칸+안 읽은 멘션.
  const needsMeState = useNeedsMe();
  const { rows: confirmations, arrivals } = useWorkConfirmations();

  // 폰에서 이 사이드바는 서랍이다 (goal B6). 닫혀 있는 동안에는 화면 밖으로
  // 밀려 있을 뿐 DOM에는 남아 있으므로(스크롤 위치와 마운트를 지킨다), 탭 순서와
  // 접근성 트리에서는 `inert`로 빠져야 한다. 데스크톱 접힘(#1864)도 같다: 폭 0
  // 열 안의 검색·행·프로필로 Tab이 들어가면 안 된다. 접힘 전환이 끝나면
  // `hidden`이 트리를 페인트/기하에서 빼 0폭 overflow 상자의 가로 스크롤을
  // 남기지 않는다. 펼침은 hidden을 먼저 걷고 다음 프레임에 폭을 연다.
  const { isMobile, drawerOpen, closeDrawer } = useShellNav();
  const asDrawer = isMobile;
  // 닫힌 폰 서랍은 통째로 빠진다. 데스크탑 접힘은 목록 열만 빠진다(#3280): 레일은 접힌
  // 동안에도 탭 순서에 남는 입구다.
  const drawerRef = useInertWhile<HTMLDivElement>(
    isSidebarTreeInert({ asDrawer, drawerOpen, collapsed: false })
  );
  const listPaneRef = useInertWhile<HTMLDivElement>(
    !asDrawer && channelPaneCollapsed
  );
  const closeRef = useRef<HTMLButtonElement>(null);
  const collapsedSections = useSidebarSectionsCollapsed();

  // 열리면 캐럿이 서랍 안으로 들어간다. 첫 정거장은 닫기 버튼이다: 잘못 열었을
  // 때 되돌리는 길이 첫 번째여야 하고, 그 다음이 검색과 채널 목록이다.
  useEffect(() => {
    if (asDrawer && drawerOpen) closeRef.current?.focus();
  }, [asDrawer, drawerOpen]);

  const channelsQuery = useChannels(workspaceId);
  const archivedChannels = useArchivedChannels(workspaceId).channels;
  const archiveSwitch = useChannelArchiveSwitch(workspaceId, archivedChannels.length > 0);
  const directoryQuery = useDirectory(workspaceId);
  const readStates = useReadStates(workspaceId);
  const { channels, dms } = channelsQuery.groups;
  const formatMessage = useFormatMessage();

  // 레일이 그리는 이름은 워크스페이스의 것이다 (검수 피드백 #4a-1). 소스는 이미
  // 있는 GET /v1/workspaces/{ws} 이고, 설정 > 워크스페이스가 쓰는 것과 같은
  // 쿼리 키라 캐시를 나눠 써 중복 페치가 없다. 그전엔 이 자리에 selfName(사용자
  // 표시명)이 꽂혀 있어 현재 워크스페이스 타일이 사용자 이니셜을 그렸다.
  const workspaceQuery = useQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });

  // 기기 장부의 워크스페이스 이름 사본을 최신 서버 응답으로 맞춘다(ADR-0227 D1 · 시안 5 K1).
  const railAccounts = useSyncExternalStore(
    subscribeSession,
    getRailAccountsSnapshot,
    getRailAccountsSnapshot
  );
  // 쉬는 워크스페이스의 안 읽은 표시(ADR-0227 D10 · #7200): 레일 타일의 배지와 낭독 이름이 읽는다.
  const idleStateOf = useIdleWorkspaceStates();
  const resolvedWorkspaceName = workspaceQuery.data?.name;
  useEffect(() => {
    if (!resolvedWorkspaceName) return;
    updateLedgerWorkspaceCopy(getCurrentSlot(), workspaceId, {
      workspaceName: resolvedWorkspaceName,
    });
  }, [resolvedWorkspaceName, workspaceId]);

  const wsTile = workspaceRailTile(
    formatMessage,
    {
      name: workspaceQuery.data?.name,
      isPending: workspaceQuery.isPending,
      isError: workspaceQuery.isError,
    },
    workspaceId
  );

  const selfMember = memberFor(directoryQuery.directory, session.member.id);
  // 「찾거나 시키기」 문(#8125)의 이름과 얼굴. 명부가 오기 전에는 시킬 수 있다고 보고 이름을 바꾸지 않는다.
  const [chosenAskAgent] = useChosenAskAgent(workspaceId, session.member.id);
  const ask = askTarget(directoryQuery.directory.members, session.member.id, chosenAskAgent);
  const noOneToAsk = ask.kind === "none" && !directoryQuery.isPending;
  const selfName = selfMember?.displayName ?? session.member.displayName;
  // 에이전트 생존 경고(경고색)는 다시 깨울 수 있는 사람에게만 경고다(코어 `livenessToneFor`).
  const viewerMayAct = mayActOnLiveness(selfMember?.role);

  // 프로필(#3574): 펼친 동안은 목록 끝의 한 줄, ⌘B 접힘에서만 레일의 아바타. 같은 컴포넌트가
  // 한 번에 한 곳에만 선다(둘이 함께 마운트되면 메뉴·다이얼로그가 둘이 된다).
  const railCollapsed = channelPaneCollapsed && !asDrawer;
  const profileCard = (compact: boolean) => (
    <ProfileCard
      compact={compact}
      leaveDrawer={asDrawer ? closeDrawer : undefined}
      workspaceId={workspaceId}
      selfMemberId={session.member.id}
      selfMember={selfMember}
      selfName={selfName}
      workspaceName={wsTile.loading ? undefined : wsTile.label}
      connected={connStatus === "connected"}
    />
  );

  // No clock in the sidebar at all: the pill is a word, so nothing here ticks.
  // Staleness is still checked, from the render's own clock, and the rail's 15s
  // sweep re-publishes the store, which is what re-renders this list.
  const turnSignals = useAgentWorkingSignals();
  // 승인 원장이 레일보다 이긴다(#3738): 사람을 기다리는 카드가 있으면 그 턴은 「작업 중」이 아니다.
  const approvalWaits = useApprovalWaits();
  const railLive = connStatus === "connected";
  const nowMs = Date.now();
  // 내가 답할 물음이 있는 대화(#8066): 줄에는 말 대신 점만 선다. 답은 그 대화의 입력창 위에서 하고, 수는 인박스 하나가 센다.
  const askingChannels = useAskingChannels();

  // What the subscription cap left out (agentRail MAX_AGENT_SUBSCRIPTIONS).
  // Same pure function and the same inputs the rail subscribes with, so the two
  // cannot disagree about which rows are actually being watched.
  const uncovered = useMemo(
    () => agentCoverage([...channels, ...dms], directoryQuery.directory.members).uncovered,
    [channels, dms, directoryQuery.directory.members]
  );

  // The capture seam (?agentwork=), if this build has one at all. The turns on
  // screen are then fabricated, so the surface says so rather than passing for
  // real agent activity (the ?stress= path renames the channel header for the
  // same reason).
  const fixtureMode = agentTurnFixtureMode();

  // Only an owner/admin can create one (ChannelRoutes.requireWorkspaceAdmin),
  // so a plain member is told who can instead of being handed a + that always
  // ends in 403. That is the dead end this ticket removes, not a new one.
  // 명부가 도착하기 전에는 아직 아무것도 내밀지 않는다 (R2 M5); 그동안 헤더의
  // 액션 자리는 아래에서 같은 크기의 빈 칸이 지킨다.
  const openCreateChannel = useOpenCreateChannel();
  const openNewDm = useOpenNewDm();
  const conversations = useGroupConversations();
  const createChannelOpen = useCreateChannelOpen();
  const newChannelRef = useRef<HTMLButtonElement>(null);
  const rosterSettled = !directoryQuery.isPending;
  const canCreate = canCreateChannelNow(rosterSettled, selfMember?.role);
  // 채널 둘러보기의 문(ADR-0224 화면 ①, #5842): 정식 멤버 모두에게 같은 + 가 선다. 만들 수 있는 사람에게는 「채널 둘러보기」
  // 「새 채널 만들기」 두 줄의 메뉴이고, 일반 멤버는 줄이 하나라 바로 둘러보기가 열린다. 게스트에게는 서지 않는다(D8).
  // 셸 밖(창이 없는 화면)에서는 둘러보기 문이 없고 + 는 예전대로 만들기다.
  const openChannelBrowse = useOpenChannelBrowse();
  const channelBrowseOpen = useChannelBrowseOpen();
  const canBrowse =
    openChannelBrowse !== null && canBrowseChannelsNow(rosterSettled, selfMember?.role);
  const [channelAddMenuOpen, setChannelAddMenuOpen] = useState(false);

  // 지금 읽고 있는 채널 (goal B8 H10). ChatShell이 커서를 올리는 PUT은 왕복이
  // 걸리고 실패할 수도 있으므로, 그 사이 사이드바는 화면에 떠 있는 그 채널에
  // "새 메시지 1"을 붙인다. 읽고 있는 것은 읽은 것이다. 나머지 행은 그대로
  // 서버가 세고(P7), 이 규칙은 오직 열려 있는 한 행에만 적용된다.
  //
  // (#3963: 아래 「닫은 DM」 판정이 이 값을 먼저 읽어서 위로 올렸다.) 인덱스 라우트가 여는 대화는
  // `ChatShell` 과 **같은 함수**가 고른다: 채널이 없는 멤버의 첫 DM 을 닫았을 때 `/` 가 그 DM 을
  // 도로 열면 닫기가 무반응이 된다(design-review R1 H1).
  //
  // 이 기기의 사이드바에서 닫은 DM (#3963, `sidebarDmClosure.ts`). 규칙과 근거는 그 파일 머리말에
  // 있다: 새 메시지가 오면 다시 나타나고, 열려 있는 DM 은 닫은 것이 아니며, 투영이 오는 중이면
  // 숨김을 유지하고 못 읽었으면 보인다. 걸러내는 자리는 파생 **앞**이라 ⌥↑↓ 순회와 접힌 머리의
  // 합산이 보이는 행만 센다. 에이전트 구독(`agentCoverage`)과 ⌘K 목록은 닫은 DM 도 그대로 든다 -
  // 닫는 것은 목록의 진열이지 대화의 존재가 아니다.
  const readPhase = readProjectionPhase(readStates);
  // 서버에 닫지 못했다는 말은 DM 구역 안에서 한 번 한다(되돌린 행이 다시 서 있는 이유). 다음 닫기가 지운다.
  const [dmCloseFailed, setDmCloseFailed] = useState(false);
  const [openDmMenu, setOpenDmMenu] = useState(false);
  const routePath = useLocation().pathname;
  const rosterReady = rosterLoaded(directoryQuery);
  // 사이드바 조직화 (ADR-0177 / BT-4 #1932). 별표·섹션 배치는 DM 보임 판정(코어 `dmVisibility` 4번)의 입력이라 여기서 먼저 읽는다.
  const sidebarPrefs = useSidebarPrefs(workspaceId);
  // DM 이 서는가는 **코어 함수 하나**(`dmVisibility`, ADR-0177 증보 D8)가 정하고, 이 훅이 입력(읽음 투영의 닫힘·읽을 seq, 명부, 별표,
  // 첫 페인트 사본, 옛 서버의 원장)을 모아 준다. `ChatShell` 의 인덱스 폴백이 **같은 훅**을 부른다: 둘이 다르면 사이드바는 숨기는데
  // 본문은 연다(design-review #3963 R1 H1). 걸러내는 자리는 파생 **앞**이라 ⌥↑↓ 순회와 접힌 머리의 합산이 보이는 행만 센다.
  // 에이전트 구독(`agentCoverage`)과 ⌘K 목록은 닫은 DM 도 그대로 든다 - 닫는 것은 목록의 진열이지 대화의 존재가 아니다.
  const dmVisibility = useDmVisibility({
    workspaceId,
    dms,
    directory: directoryQuery.directory,
    selfMemberId: session.member.id,
    rosterReady,
    readStates,
    prefs: sidebarPrefs.status === "ready" ? sidebarPrefs.prefs : undefined,
  });
  // 옛 원장의 숨은 항목을 서버로 옮긴다(D12). 서버가 닫기를 기억할 때만, (기기, 워크스페이스)마다 한 번.
  useDmLedgerMigration({
    workspaceId,
    mode: dmVisibility.mode,
    phase: dmVisibility.phase,
    rows: readStates.data,
  });
  const dmClosure = useDmClosureActions({
    workspaceId,
    mode: dmVisibility.mode,
    byChannel: readStates.byChannel,
  });
  // 1:1 「대화 나가기」(ADR-0177 증보 2026-11-14 D21, #5825). 내밀지 말지는 투영이 하한 칸을 싣는가(옛 서버 판별)와 이 워크스페이스의
  // 접힘(`dmLeaveMode`)이 정하고, 접힘은 이 저장소의 판이 바뀌어 다시 읽힌다. 끝난 뒤의 영수증도 여기서 온다.
  const { receipts: allLeaveReceipts } = useDmLeaveStore();
  const leaveMode = dmLeaveMode({ workspaceId, rows: readStates.data });
  const leaveReceipts = useMemo(
    () => allLeaveReceipts.filter((receipt) => uuidEq(receipt.workspaceId, workspaceId)),
    [allLeaveReceipts, workspaceId]
  );
  const receiptFor = (channelId: string) => leaveReceipts.find((receipt) => uuidEq(receipt.channelId, channelId));
  const openId = openChannelId(
    routePath,
    indexFallbackChannelId({
      channels,
      dms,
      shown: (channelId) => dmVisibility.verdictOf(channelId).state === "shown",
    })
  );
  const openInApp = (placement: "row" | "rail") => (
    <OpenInApp placement={placement} workspaceId={workspaceId} channelId={openId} leaveDrawer={asDrawer ? closeDrawer : undefined} />
  );
  // 닫기는 행마다 `dmCloseOffered`(코어) 가 정한다(호버 X 와 메뉴 항목이 같은 함수를 읽는다): **읽음 투영이 준비된 뒤에만**(닫을
  // 때 `seenSeq` 로 서버의 최신 seq 를 적는데, 투영이 오기 전에는 그 기준이 없다), **안 읽은 메시지(멘션 포함)가 없을 때만**(소유자
  // 결정 2026-10-17), **별표·섹션 DM 이 아닐 때만**(ADR-0177 D7). 읽고 나면 다시 보인다.
  // 나간 대화의 영수증이 서 있는 동안은 그 대화가 자리를 지킨다: 줄 대신 영수증이 같은 자리·같은 높이에 선다(`DmLeaveReceiptRow`).
  const shownDms = useMemo(
    () =>
      dms.filter(
        (channel) =>
          dmShownNow(dmVisibility.verdictOf(channel.id), channel.id, openId) ||
          leaveReceipts.some((receipt) => uuidEq(receipt.channelId, channel.id))
      ),
    [dms, dmVisibility, openId, leaveReceipts]
  );
  // 아직 대화가 없는 내 개인 에이전트(#8124): 같은 구역에 서고 누르면 바로 대화가 열린다. 명부와 채널 목록이 온 뒤에만 고른다.
  const agentsWithoutDm = useMemo(
    () =>
      rosterReady && !channelsQuery.isLoading && !channelsQuery.error
        ? myAgentsWithoutDm(directoryQuery.directory.members, dms, directoryQuery.directory, session.member.id)
        : [],
    [rosterReady, channelsQuery.isLoading, channelsQuery.error, directoryQuery.directory, dms, session.member.id]
  );
  const agentDm = useOpenDm();
  const openAgentDm = (member: RosterMember) =>
    // 줄이 보통의 DM 줄로 바뀌므로 캐럿을 그 줄로 잇는다.
    void agentDm.openDm(member, (channel) => scheduleSidebarChannelRowFocus(channel.id));
  // 「⋯ › 숨긴 대화」 목록(D11): 내가 닫았거나 상대가 나간 DM. 지금 열려 있는 DM 은 보이는 대화라 넣지 않는다.
  const closedListItems = useMemo(
    () =>
      dmVisibility.closedList
        .filter(({ channel }) => openId === null || !uuidEq(channel.id, openId))
        .map(({ channel, reason }) => ({
          id: channel.id,
          reason,
          name: channelLabel(formatMessage, channel, directoryQuery.directory, session.member.id, {
            rosterReady,
            selfName,
          }),
        })),
    [formatMessage, dmVisibility.closedList, openId, directoryQuery.directory, session.member.id, rosterReady, selfName]
  );
  // 명부·읽음 투영이 **한 번도 못 온 채 실패했을 때** 사람에게 이유를 말한다(design-review #4252 H2·M1): 전자는 상대가 있는 DM
  // 도 「불러오는 중」으로 남고, 후자는 접어야 할 나간 멤버 DM 이 도로 보인다. 말은 영향을 받는 DM 구역에만 선다(영향받는 DM 이
  // 없으면 말할 일도 없다). 폰은 명부 실패를 목록 실패로, 읽음 실패를 고지로 이미 말한다.
  const rosterFailed = !rosterReady && directoryQuery.isError === true;
  const dmNamesStuck = useMemo(
    () =>
      rosterFailed &&
      dms.some(
        (channel) =>
          channelLabelParts(formatMessage, channel, directoryQuery.directory, session.member.id, {
            rosterReady,
            selfName,
          }).kind === "pending"
      ),
    [formatMessage, rosterFailed, dms, directoryQuery.directory, session.member.id, rosterReady, selfName]
  );
  const goneUnfoldedByReadFailure = useMemo(
    () =>
      readPhase === "error" &&
      rosterReady &&
      dms.some(
        (channel) =>
          channelLabelParts(formatMessage, channel, directoryQuery.directory, session.member.id, {
            rosterReady,
            selfName,
          }).kind === "gone"
      ),
    [formatMessage, readPhase, rosterReady, dms, directoryQuery.directory, session.member.id, selfName]
  );
  // 닫아 둔 DM 이 **열리는** 순간(주소 · ⌘K · 새 DM · 「숨긴 대화」)이 곧 다시 연다는 뜻이다(ADR-0177 D8). 다시 열지 않으면 사람이
  // 일부러 연 대화가 다른 곳으로 옮겨 가는 순간 도로 사라진다. 서버가 닫기를 기억하면 `DELETE` 를 보내고(**닫은 적이 있을 때만**:
  // 나간 상대의 DM 은 연다고 아무것도 쓰지 않는다 - 열려 있는 동안만 보인다), 옛 서버에서는 원장 항목을 지운다.
  //
  // **주소가 정한 열림만** 다시 연다(#4142): `/` 의 폴백이 고른 대화는 사람이 연 것이 아니다. 투영을 못 읽은 동안(`error`)에는 닫은 DM 이
  // 폴백 후보가 되는데, 그걸 「열림」으로 세면 일시 오류 한 번에 닫힘이 영구히 지워져 닫은 DM 이 오류가 풀린 뒤에도 돌아온다.
  // 서버 갈래는 투영이 **준비된 뒤**에 열림 하나당 한 번만 보낸다: 다른 기기가 지금 보는 DM 을 닫았다고 그 닫기를 되돌리지 않는다.
  const explicitOpenId = openChannelId(routePath, null);
  const handledOpenRef = useRef<string | null>(null);
  const { mode: dmClosureMode, phase: dmReadPhase } = dmVisibility;
  const reopenDm = dmClosure.reopen;
  useEffect(() => {
    if (explicitOpenId === null) {
      handledOpenRef.current = null;
      return;
    }
    if (dmClosureMode !== "server") reopenDmOnDevice(workspaceId, explicitOpenId);
    if (dmReadPhase !== "ready") return;
    const key = `${workspaceId}:${explicitOpenId}`.toLowerCase();
    if (handledOpenRef.current === key) return;
    handledOpenRef.current = key;
    if (dmClosureMode === "server") void reopenDm(explicitOpenId);
  }, [explicitOpenId, workspaceId, dmClosureMode, dmReadPhase, reopenDm]);

  // 사이드바 조직화 (ADR-0177 / BT-4 #1932). 부트스트랩 GET 이 도착하기 전에는
  // 배치가 비어 있고, 그때 파생은 오늘까지의 두 섹션과 정확히 같은 것을 돌려준다
  // - 그래서 로딩 중에도 목록이 흔들리지 않는다.
  const derived = useMemo(
    () =>
      deriveSidebarSections({
        prefs: sidebarPrefs.prefs,
        channels,
        dms: shownDms,
      }),
    [sidebarPrefs.prefs, channels, shownDms]
  );
  // 캐스트 없음 (design-review #1932 N-2): 기본 두 섹션이 언제나 있다는 것은
  // 코어의 계약이고, 이제 **타입이** 그렇게 말한다.
  const renderedSections = derived.sections;
  const starredSection = derived.starred;
  const baseChannelSection = derived.base;
  const customSections = derived.custom;
  const dmSection = derived.dms;

  // 터치 표면에는 배치의 문(행 컨텍스트 메뉴)이 없다 - BT-1 이 서랍 스크롤과의
  // 충돌 때문에 의도적으로 닫아 둔 자리다. 그런데 만들기·이름 바꾸기·삭제는
  // 열려 있었다: 만들 수는 있는데 쓸 수 없는 그릇이고, 화면은 쓸 수 있다고
  // 말했다(design-review #1932 H-1). 배치를 줄 수 없는 표면에서는 섹션 편집
  // 자체를 내밀지 않는다. 로밍해 온 섹션은 그대로 그린다 - 읽는 것은 언제나
  // 참이고, 그 채널들을 여는 것이 폰에서 이 섹션이 하는 일이다.
  const touchSurface = useHoverNone();
  const canEditSections = sidebarPrefs.canEdit && !touchSurface;
  // 행 메뉴의 「섹션으로 이동」이 내미는 목적지들. 코어가 정한 차례 그대로다.
  const sectionChoices = useMemo(
    () => customSections.map((section) => ({ id: section.id, label: section.title })),
    [customSections]
  );

  // 끌어다 놓기 (BT-5 #1933). 문이 서는 조건은 편집 문과 **같은 하나**다
  // (`canEditSections`): 배치를 못 읽은 상태에서도, 터치 표면에서도 손잡이가
  // 없다. 떨어진 결과는 전부 위 훅의 변경 함수로 되돌아가므로 저장 경로는
  // 하나로 남는다(ADR-0177 D2 디바운스·롤백·배너를 그대로 탄다).
  const onSidebarDrop = useCallback(
    (action: SidebarDropAction) => {
      if (action.type === "place") {
        sidebarPrefs.moveChannel(action.channelId, action.sectionId);
        // **행을 옮기는 액션은 캐럿을 데리고 간다** — 이 규칙의 넷째 문
        // (design-review R2-1). 행 메뉴의 셋은 R1 에서 닫혔는데 드롭만 남아
        // 있었다: 실측으로 링크의 mousedown 이 캐럿을 끌리는 행으로 옮기고,
        // 그 행이 옮겨가면서 캐럿이 `<body>` 에 떨어졌다 — **끌지 않은 다른
        // 행에 캐럿이 있었어도** 같았다. 정본은 행 메뉴와 같은 모듈이다.
        scheduleSidebarChannelRowFocus(action.channelId);
      } else if (action.type === "star") {
        sidebarPrefs.toggleStar(action.channelId);
        scheduleSidebarChannelRowFocus(action.channelId);
      } else {
        // 섹션 차례는 행을 옮기지 않는다 — 옮겨 가는 것은 머리글이고, 머리글은
        // 정거장이 아니다(접기 버튼이 자기 자리에 그대로 남는다). 넘길 캐럿이
        // 없으므로 여기서는 부르지 않는다.
        sidebarPrefs.reorderSection(action.sectionId, action.targetId);
      }
    },
    [sidebarPrefs]
  );
  const drag = useSidebarDrag({
    enabled: canEditSections,
    onDrop: onSidebarDrop,
  });

  // 섹션 CRUD 의 열림 상태. 다이얼로그는 사이드바 트리 **밖에** 산다 - 섹션을
  // 지우는 다이얼로그가 그 섹션의 서브트리 안에 있으면 확인을 누르는 순간 자기가
  // 함께 언마운트된다(#1937 H-1 이 채널 나가기에서 치른 값).
  const [nameDialog, setNameDialog] = useState<{
    mode: "create" | "rename";
    sectionId: string | null;
    name: string;
    opener: DialogFocusTarget | null;
  } | null>(null);
  const [deleteDialog, setDeleteDialog] = useState<{
    sectionId: string;
    name: string;
    opener: DialogFocusTarget | null;
  } | null>(null);
  // 메뉴가 열려 있는 섹션. 그동안 그 헤더의 호버 클러스터를 붙들어 둔다.
  const [openSectionMenu, setOpenSectionMenu] = useState<string | null>(null);
  const newSectionRef = useRef<HTMLButtonElement>(null);

  // ⌥↑/⌥↓: jump between channels that actually have unread (P11 / Slack
  // grammar). Ordering follows the rendered list so the traversal is visible -
  // 커스텀 섹션이 생기면 순회도 그 차례로 함께 옮겨간다(ADR-0177 D4 통합).
  const ordered = useMemo(
    () => renderedSections.flatMap((section) => section.channels),
    [renderedSections]
  );

  const unreadCountFor = useCallback(
    (channel: Channel) =>
      sidebarUnreadCounts(
        channel.id,
        openId,
        unreadFor(readStates.byChannel, channel.id)
      ),
    [openId, readStates.byChannel]
  );

  // 행이 보여 주는 안 읽음과 메뉴가 내놓는 「읽음 처리」는 같은 사실이어야 한다
  // (BT-1 / #1929). 배지를 0으로 접는 그 규칙 — 읽고 있는 채널은 읽은 것이다
  // (`openChannel.ts`) — 을 메뉴도 함께 읽는다. 배지가 없는 행이 「읽음 처리」를
  // 내놓으면 둘 중 하나는 거짓말이다.
  const readStateFor = useCallback(
    (channel: Channel) => {
      if (openId !== null && uuidEq(channel.id, openId)) return null;
      return unreadFor(readStates.byChannel, channel.id);
    },
    [openId, readStates.byChannel]
  );

  const unreadChannels = useMemo(
    () =>
      unreadChannelsInOrder(ordered, openId, (id) =>
        unreadFor(readStates.byChannel, id)
      ),
    [ordered, openId, readStates.byChannel]
  );
  // 「업무」의 점(#8081 · #8126): 업무 안에 내가 답할 것이 있다 — 확인할 차례, 받지 않은 업무, 채널 줄의 점과 같은 승인 물음, 이 기기의 응답 필요
  // 칸. 인박스가 이미 읽은 값이라 새로 묻지 않는다. 「프로젝트에 들어왔어요」는 답할 것이 아니라서 켜지 않는다.
  const workAsk = askingChannels.size > 0 || needsMeState.panes > 0 || confirmations.length > 0 || arrivals.some(awaitsTake);
  // 목적지 표지(#3338): 접힌 레일 아이콘과 펼친 목록 열의 줄이 **같은 함수**로 푼다.
  const railMarks = useMemo(
    () =>
      destinationMarks({
        needsMe: needsMeState,
        unreadChannels: unreadChannels.length,
        workAsk,
      }),
    [needsMeState, unreadChannels.length, workAsk]
  );
  // ⌥↓ walks this list even when a section is folded. The collapsed header
  // therefore carries the same aggregate the keyboard already visits (M-2).
  //
  // 커스텀 섹션도 같은 자를 쓴다: 접힌 헤더가 이고 있는 수는 그 섹션이 **실제로
  // 그리는 행들**의 합이어야 하고, 배치가 그 목록을 바꾼다.
  const unreadBySection = useMemo(() => {
    const totals = new Map<
      string,
      { unreadCount: number; mentionCount: number }
    >();
    for (const section of renderedSections) {
      totals.set(
        section.id,
        sectionUnreadTotals(section.channels.map(unreadCountFor))
      );
    }
    return totals;
  }, [renderedSections, unreadCountFor]);
  const sectionUnread = useCallback(
    (id: string) =>
      unreadBySection.get(id) ?? { unreadCount: 0, mentionCount: 0 },
    [unreadBySection]
  );

  useEffect(() => {
    function onKeyDown(event: KeyboardEvent) {
      // 한 번만 보이는 값이 떠 있는 동안은 이동하지 않는다(`globalShortcutHold`).
      if (globalShortcutsHeld()) return;
      if (!MOVE_UNREAD_CHANNEL_SHORTCUT.matches(event)) return;
      if (unreadChannels.length === 0) return;
      event.preventDefault();
      const current = window.location.hash.replace(/^#/, "");
      const index = unreadChannels.findIndex((c) =>
        current.toLowerCase().endsWith(c.id.toLowerCase())
      );
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next =
        index < 0
          ? unreadChannels[event.key === "ArrowDown" ? 0 : unreadChannels.length - 1]
          : unreadChannels[
              (index + step + unreadChannels.length) % unreadChannels.length
            ];
      navigate(`/c/${next.id}`);
    }
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [unreadChannels, navigate]);

  /**
   * Roving arrow traversal across every row in the sidebar.
   *
   * 규칙과 그 **경계**는 `sidebarRoving.ts` 가 갖는다. 경계가 정본에 있어야
   * 하는 이유는 그 파일 머리말에 있다 — 요약하면, 행이 연 컨텍스트 메뉴는
   * 포털이라 DOM 으로는 밖에 있는데 React 트리로는 여기 자손이라, 메뉴 안에서
   * 누른 ↓ 가 여기까지 올라와 메뉴를 지우고 캐럿을 남의 행으로 옮겼다
   * (design-review #1937 B-1 실측).
   */
  const onNavKeyDown = useCallback((event: React.KeyboardEvent) => {
    roveSidebarRows(navRef.current, event);
  }, []);

  /**
   * DM 을 닫는다 (#3963, ADR-0177 D7). 호버 X 와 행 메뉴의 「목록에서 숨기기」가 이 한 길을 지난다. 서버가 닫기를 기억하면 서버에 쓰고(그
   * 기기에서 닫으면 모든 기기에서 닫힌다), 옛 서버에서는 이 기기의 원장에 쓴다.
   *
   * 순서가 일이다. ①이웃 행은 **지우기 전에** 잡는다(지운 뒤에는 DOM 에서 자리를 못 찾는다) ②닫을 때의 최신 seq(`seenSeq`: 화면이
   * 본 seq)를 적는다 ③지금 보고 있는 DM 이면 `/` 로 착지한다(채널 나가기와 같은 착지: 보고 있던 대화가 사라진 자리에 머물지 않는다)
   * ④다음 프레임에 캐럿을 이웃 행으로 넘긴다 - 이 행의 트리거가 함께 언마운트되므로 Radix 의 닫힘 복귀가 돌려줄 곳이 없고, 그대로
   * 두면 캐럿은 `<body>` 에 떨어진다(`sidebarRowFocus.ts`, design-review #1933 H-1 과 같은 구멍).
   */
  const closeDmRow = (channel: Channel) => {
    const neighborId =
      navRef.current === null
        ? null
        : neighborSidebarChannelRowId(navRef.current, channel.id);
    setDmCloseFailed(false);
    void dmClosure
      .close(channel.id, unreadFor(readStates.byChannel, channel.id)?.latestSeq ?? 0)
      .then((ok) => {
        if (!ok) setDmCloseFailed(true);
      });
    if (openId !== null && uuidEq(openId, channel.id)) navigate("/");
    if (neighborId !== null) scheduleSidebarChannelRowFocus(neighborId);
  };

  /** 「숨긴 대화」 목록의 「다시 열기」: 서버에 닫힘이 있으면 풀고, 그 대화를 연다. 나간 상대의 DM 은 쓰는 것 없이 연다(D8). */
  const reopenClosedDm = (item: { id: string }) => {
    void dmClosure.reopen(item.id);
    navigate(`/c/${item.id}`);
  };

  /**
   * 한 채널 행. `options.inStarredSection` 은 이 행이 **파생 「별표」 섹션에**
   * 그려지고 있다는 뜻이고, 그때는 끌 수 없다 (BT-5 #1933).
   *
   * 판정은 「눌러서 아무 일도 없는 문은 문이 아니다」다: 별표 섹션이 렌더 순위를
   * 먼저 가져가므로(코어 `deriveSidebarSections`), 별표 붙은 행을 다른 섹션에
   * 떨어뜨려도 payload 의 배치만 바뀌고 **화면에서는 아무 일도 일어나지 않는다**.
   * 사람은 그것을 실패로 읽는다. 배치를 바꾸고 싶으면 별표를 떼거나, 행 메뉴의
   * 「섹션으로 이동」 라디오를 쓴다 - 그 무리는 별표 행에도 그대로 서 있고 지금
   * 배치가 체크로 들린다.
   */
  function rowFor(
    channel: Channel,
    options: { inStarredSection?: boolean } = {}
  ) {
    const leaveReceipt = receiptFor(channel.id);
    if (leaveReceipt !== undefined) {
      return <DmLeaveReceiptRow key={channel.id} receipt={leaveReceipt} paneRef={listPaneRef} />;
    }
    const counts = unreadCountFor(channel);
    const closeOffered =
      channel.kind === "dm" &&
      dmCloseOffered({
        phase: readPhase,
        unreadCount: counts.unreadCount,
        mentionCount: counts.mentionCount,
        // 별표했거나 커스텀 섹션에 넣은 DM 에는 닫기를 내밀지 않는다(D7). 웹은 DM 에 별표 문을 열지 않으므로(`channelActionAvailability`)
        // 이 값은 다른 클라이언트가 적은 배치에서만 참이 된다.
        starredOrSectioned:
          sidebarPrefs.isStarred(channel.id) || sidebarPrefs.sectionIdFor(channel.id) !== null,
      });
    // A DM row is named after a person, and this workspace holds two members
    // called 김인턴, so the row carries the handle whenever the name alone does
    // not decide which one it is. 이름은 어느 표면에서나 같은 한 함수(channelLabelParts)가
    // 정한다 - 상대를 못 찾아도 「다이렉트 메시지」가 아니라 「나간 멤버」 등이다(#3675).
    const label = sidebarRowLabel({
      formatMessage,
      channel,
      shownDms,
      directory: directoryQuery.directory,
      selfMemberId: session.member.id,
      rosterReady,
      selfName,
    });
    const peer =
      channel.kind === "dm"
        ? dmPeer(channel, directoryQuery.directory, session.member.id)
        : null;
    // 줄의 얼굴 · 점 · 숨은 상태 글의 주인. 에이전트가 함께 있는 대화도 그 사람이고, 나가기 · 닫기의 판정은 `peer`다(#8126).
    const face =
      channel.kind === "dm" ? dmFace(channel, directoryQuery.directory, session.member.id) : null;
    // 「대화 나가기」: 사람끼리의 1:1 · 새 서버 · 투영 준비(D20·D21). 안 읽음·별표와 무관하다(확인 창이 있어서). 터치에는 줄 메뉴가 없다.
    const leaveOffered =
      channel.kind === "dm" &&
      !touchSurface &&
      dmLeaveOffered({
        mode: leaveMode,
        phase: readPhase,
        channel,
        directory: directoryQuery.directory,
        selfMemberId: session.member.id,
      });
    const rowTurns = applyApprovalWaits(
      agentTurnsInChannel(turnSignals, channel.id, nowMs),
      channel.id,
      approvalWaits,
      nowMs
    );
    const currentSectionId = sidebarPrefs.sectionIdFor(channel.id);
    const canDragRow =
      canEditSections &&
      channel.kind !== "dm" &&
      options.inStarredSection !== true;
    return (
      <SidebarRow
        key={channel.id}
        to={`/c/${channel.id}`}
        dragProps={
          canDragRow
            ? drag.dragProps({
                kind: "channel",
                channelId: channel.id,
                sectionId: currentSectionId,
              })
            : undefined
        }
        icon={
          conversations && channel.kind === "dm" && channel.isGroup === true ? (
            <GroupDmFaces channel={channel} directory={directoryQuery.directory} selfId={session.member.id} place="list" />
          ) : channel.kind === "dm" ? (
            <DmRowFace
              member={face}
              nowMs={nowMs}
              viewerMayAct={viewerMayAct}
              turns={railLive ? rowTurns : NO_TURNS}
            />
          ) : channel.kind === "private" ? (
            <Lock className="size-4" />
          ) : (
            <Hash className="size-4" />
          )
        }
        label={label.text}
        handle={label.handle}
        spoken={label.spoken}
        agent={label.isAgent}
        dim={
          rowEmphasis({
            unreadCount: counts.unreadCount,
            mentionCount: counts.mentionCount,
            muted: channel.muted,
            tracksRead: true,
            mayDim: readPhaseMayDim(readPhase),
            selected: openId !== null && uuidEq(channel.id, openId),
          }).dim
        }
        quiet={channel.muted}
        iconKind={channel.kind === "dm" ? "avatar" : "glyph"}
        // 호버 X 는 포인터 표면의 문이다: 터치에는 호버가 없고, 그 표면의 길은 (아직) 없다 -
        // 폰 길게 누르기 메뉴는 BT-1 이 서랍 스크롤과의 충돌로 닫아 둔 자리다.
        onClose={
          closeOffered && !touchSurface ? () => closeDmRow(channel) : undefined
        }
        closeLabel={
          channel.kind === "dm"
            ? formatMessage("channels.menu.dmCloseAria", dmCloseButtonRef(label.spoken ?? label.text).values)
            : undefined
        }
        unreadCount={counts.unreadCount}
        mentionCount={counts.mentionCount}
        trailing={
          <>
            {/* DM 상대의 상태(자리 비움·방해 금지, 에이전트의 생존 판정)는 아바타 모서리의 점이 눈에
                말하고, 이 숨은 글이 접근 가능한 이름에 이어 말한다 (#3964). 글자 라벨(「꺼짐」)은 행에서
                뺐다: 낱말은 툴팁과 이 글, 프로필 카드·멤버 목록의 칩이 갖는다. */}
            {channel.kind === "dm" ? (
              <DmStatusText
                member={face}
                mayAct={viewerMayAct}
                nowMs={nowMs}
              />
            ) : null}
            <AgentTurnBadge
              turns={rowTurns}
              asking={askingChannels.has(channel.id.toLowerCase())}
              directory={directoryQuery.directory}
              live={railLive}
            />
            {/* 통화 중인 채널 · DM의 표지는 안 읽음 알약 앞에 선다(#2766, 시안 19 U2). */}
            <HuddleSidebarGlyph channel={channel} />
          </>
        }
        testId="channel-item"
        dataAttrs={{ "data-channel-id": channel.id }}
        // 행에서 바로 조작하는 문 (BT-1 / #1929). 트리거는 링크를 감싸는
        // block 상자이고 탭 정거장이 아니라, 로빙 tabindex 도 ⌥↑↓ 순회도
        // 정거장이 늘지 않는다.
        wrapLink={(link) => (
          <SidebarRowContextMenu
            workspaceId={workspaceId}
            channel={channel}
            title={label.text}
            selfMemberId={session.member.id}
            selfRole={selfMember?.role}
            readState={readStateFor(channel)}
            sections={canEditSections ? sectionChoices : undefined}
            currentSectionId={currentSectionId}
            onMoveToSection={
              canEditSections
                ? (sectionId) => sidebarPrefs.moveChannel(channel.id, sectionId)
                : undefined
            }
            starred={sidebarPrefs.isStarred(channel.id)}
            onToggleStar={
              canEditSections
                ? () => sidebarPrefs.toggleStar(channel.id)
                : undefined
            }
            onCloseDm={closeOffered ? () => closeDmRow(channel) : undefined}
            onLeaveDm={
              leaveOffered
                ? () =>
                    requestDmLeave({
                      workspaceId,
                      channelId: channel.id,
                      name: peer?.displayName ?? label.text,
                      via: "row",
                      opener: navRef.current === null ? null : findSidebarChannelRow(navRef.current, channel.id),
                      observedSeq: null,
                      rootIds: [],
                    })
                : undefined
            }
          >
            {link}
          </SidebarRowContextMenu>
        )}
      />
    );
  }

  /** 채널 카드(#4276)가 읽는 것. 줄이 이미 그리고 있는 사실만 건넨다. */
  const activityInputFor = (channelId: string) => {
    const channel = ordered.find((known) => uuidEq(known.id, channelId));
    if (channel === undefined || channel.kind === "dm") return null;
    return {
      channel,
      turns: railLive
        ? applyApprovalWaits(agentTurnsInChannel(turnSignals, channel.id, nowMs), channel.id, approvalWaits, nowMs)
        : NO_TURNS,
      counts: unreadCountFor(channel),
      readState: unreadFor(readStates.byChannel, channel.id),
    };
  };

  const tileMenu: WorkspaceTileMenuActions = {
    copyAddress: copyTileServerAddress,
    openSettings: (slot) => {
      if (slot !== railAccounts.currentSlot) {
        // 쉬는 타일(#7188): 그 칸으로 전환하고, 전환이 끝났을 때만 설정을 연다(실패면 전환 배너 그대로).
        const name = railAccounts.accounts.find((account) => account.slot === slot)?.workspaceName ?? "";
        requestWorkspaceSwitch({ targetSlot: slot, targetLabel: name, fromSlot: railAccounts.currentSlot, fromSession: session, thenRoute: "/settings?section=workspace" });
        return;
      }
      rememberSettingsOpener(document.querySelector<HTMLElement>('[data-testid="workspace-current"]'));
      navigate("/settings?section=workspace");
    },
    signOut: (slot) => {
      signOutOfWorkspace(slot, { session, logoutCurrent: () => logout() });
    },
    leave: (slot, name) => setLeaveTile({ slot, name }),
    reauth: (slot, name) => {
      beginWorkspaceReauth({ targetSlot: slot, targetLabel: name, fromSlot: railAccounts.currentSlot, fromSession: session });
    },
  };

  return (
    <>
      <div
        ref={drawerRef}
        id="sidebar-drawer"
        className={cn("sidebar-drawer flex h-full", asDrawer && drawerOpen && "shadow-lg")}
        data-open={asDrawer && drawerOpen ? "" : undefined}
        data-testid="sidebar"
        data-overlay-layer={asDrawer ? "surface" : undefined}
      >
        {/* 하나의 레일 (#3280): 모든 탭·접힘에서 같은 노드다. 프로필은 아래에 선다. */}
        <WorkspaceRail
          workspace={{
            name: workspaceQuery.data?.name,
            isPending: workspaceQuery.isPending,
            isError: workspaceQuery.isError,
          }}
          workspaceId={workspaceId}
          avatarUrl={workspaceQuery.data?.avatarUrl}
          accounts={railAccounts.accounts}
          currentSlot={railAccounts.currentSlot}
          onSelectSlot={(targetSlot, targetLabel, viaKeyboard) => {
            requestWorkspaceSwitch({
              targetSlot,
              targetLabel,
              fromSlot: railAccounts.currentSlot,
              fromSession: session,
              focusTarget: viaKeyboard,
            });
          }}
          active={railActive}
          collapsed={railCollapsed}
          onFindOrAsk={onOpenQuickSwitcher}
          askFace={ask.kind === "ready" ? <Avatar member={ask.agent} className="size-control-sm" faceSize={28} /> : undefined}
          marks={railMarks}
          tileMenu={tileMenu}
          idleStateOf={idleStateOf}
          footer={
            <div className="safe-area-bottom flex shrink-0 flex-col items-center gap-2">
              {/* 「업데이트」의 접은 모양(접힌 사이드바에서도 새 버전 알림이 보이도록 둠): 접힘(⌘B)에서만, 아바타 위.
                  레일은 위(목적지)와 아래(아바타)에 붙어 있고 그 사이 빈 칸이 이 자리를 받으므로 뜨고 질 때 아무것도 움직이지 않는다. */}
              {railCollapsed && <UpdateButton placement="rail" />}
              {railCollapsed && openInApp("rail")}
              {/* 접힘(⌘B)에서만 프로필이 레일에 아바타로 선다. 펼친 동안은 목록 끝의 한 줄이다(#3574). */}
              {railCollapsed && profileCard(true)}
            </div>
          }
        />

        <div
          ref={listPaneRef}
          id="sidebar-channel-pane"
          hidden={treeHidden}
          data-sidebar-channel-pane
          data-testid="sidebar-channel-pane"
          className="sidebar-list flex h-full w-full min-w-0 flex-col"
        >
          {/* 워크스페이스 머리 (DS2-6, 시안 A `.a-ws`). 로고 자리는 코메토 배지다
              (#2732, docs/brand). 이름은 레일 타일과 같은 쿼리에서 온다: 도착하기
              전에는 아무 글자도 세우지 않는다(#4a-1, workspaceRailModel). */}
          <div className="sidebar-ws" data-testid="sidebar-workspace-header">
            <span className="sidebar-ws-logo">
              <ComettoMark className="size-full object-cover" />
            </span>
            <span
              className="sidebar-ws-name"
              aria-busy={wsTile.loading || undefined}
              data-testid="sidebar-workspace-name"
            >
              {wsTile.loading ? null : wsTile.label}
            </span>
            {/* 폰에서만 서는 닫기 (goal B6). 넓은 창에서 사이드바는 닫히는 것이
                아니라 그냥 거기 있으므로, 이 버튼은 그때 아무 일도 하지 않는다. */}
            <IconButton
              ref={closeRef}
              size="md"
              onClick={closeDrawer}
              label={formatMessage("sidebar.action.closeChannelList")}
              tooltipSide="bottom"
              tooltipClassName="mobile-only"
              data-testid="close-sidebar-drawer"
              className="mobile-only tap-target rounded-md text-ink-muted"
            >
              <X className="size-4" aria-hidden="true" />
            </IconButton>
          </div>
          <div className="flex items-center">
            {/* 데스크톱 접기 토글은 타이틀바에 한 자리만 산다 (#1864). 여기 두면
                접는 순간 입구가 사라진다.

                검색 입구는 시안 A `.a-search`다: 36 · 반경 12 · 유리 + rest.
                유리는 흰 면이라 띠(노을띠) 위에서도 원래 글자 역할을 쓴다. */}
            <button
              type="button"
              className="tap-target glass band-surface sidebar-search min-w-0 flex-1 text-left press focus-visible:focus-ring"
              onClick={onOpenQuickSwitcher}
              data-testid="open-quick-switcher"
            >
              <Search className="size-4 shrink-0" aria-hidden="true" />
              <span className="min-w-0 truncate">{formatMessage(noOneToAsk ? "sidebar.action.searchAndNavigate" : "quickAsk.box.label")}</span>
              {/* 폰에는 ⌘ 키가 없다 (goal B6). 누를 수 없는 단축키를 컨트롤에
                  적어 두면 그만큼의 폭을 쓰면서 아무것도 알려주지 않는다.

                  #1384: 이 앱의 키 힌트 표기는 한 벌이고(코어 `composerCopy.ts`
                  의 「키보드 힌트의 표기법」) 이 자리가 이미 그 표기다 —
                  `wide-only` · `text-meta` · `text-ink-muted` · 테두리 없는 산문.
                  동사가 없는 이유는 이 조각을 담은 버튼의 이름이 곧 동사라서다
                  ("검색과 이동"). 힌트 줄에서는 `<키>로 <동사>`로 적는다. */}
              <kbd className="wide-only sidebar-kbd">⌘K</kbd>
            </button>
          </div>

          {fixtureMode !== null && (
            <p
              className="px-2 py-1 text-meta text-warn"
              data-testid="agent-fixture-notice"
            >
              {formatMessage(
                fixtureMode === "live"
                  ? "sidebar.fixture.liveNotice"
                  : "sidebar.fixture.offlineNotice"
              )}
            </p>
          )}

          <div
            ref={navRef}
            onKeyDown={onNavKeyDown}
            // 목록에서 무언가를 골랐으면 서랍은 할 일을 마쳤다. 라우트가 바뀌는
            // 경우는 셸이 이미 닫지만(AppShell의 routePath 효과), **이미 열려 있는
            // 채널**을 다시 고르면 주소가 그대로라 그 효과는 돌지 않는다. 그때도
            // 사람이 한 일은 "이 채널을 보겠다"이므로 서랍은 비켜야 한다.
            onClick={(event) => {
              if (!asDrawer || !drawerOpen) return;
              if ((event.target as Element).closest("a")) closeDrawer();
            }}
            className="sidebar-list-root sidebar-list-cue"
            data-testid="sidebar-list-root"
          >
            {/* 고정 머리(#3334): 목적지 줄은 **모든 탭에서 같은 노드·같은 자리**다. 본문만 바뀐다
                (아래). 머리 높이가 창을 넘으면 머리가 스스로 스크롤하고, 낮은 창(높이 780 이하)에서는
                열 전체가 한 번에 스크롤한다(`sidebar-list-root`·`-head`·`-body`). */}
            <div
              className="sidebar-list-head"
              data-testid="sidebar-list-head"
            >
              <SidebarDestinations
                active={destActive}
                needsMe={needsMeState}
                workAsk={workAsk}
                unreadChannels={unreadChannels.length}
              />
            </div>

            {/* 본문 자리 둘(#3334, ADR-0202 D6): 하나만 보인다. 채널 목록은 언마운트하지 않고 숨긴다
                (스크롤·펼친 섹션이 남는다). 터미널 격자의 세션 목록은 라우트가 이 자리에 포털로
                그린다(`sidebarBodySlot`). */}
            <div
              ref={setSidebarBodySlot}
              hidden={!listInRoute}
              className="sidebar-list-body flex flex-col"
              data-testid="sidebar-body-slot"
            />
            <div
              hidden={listInRoute}
              // `overscroll-contain` (goal B9): 채널 목록 끝에서 계속 미는 손가락이
              // 서랍 바깥으로 넘어가지 않는다 — 덮인 표면이 함께 움직이면 서랍이 종이
              // 한 장이 아니라 창처럼 느껴진다. 타임라인이 같은 이유로 같은 것을 쓴다.
              // 낮은 창(높이 780 이하)에서는 스스로 밀리지 않는다: 바깥 열 하나만 민다(#8119).
              className="sidebar-list-body overscroll-contain overflow-y-auto [@media(height<=780px)]:overflow-y-visible"
              data-testid="channel-list"
            >
            <nav aria-label={formatMessage("sidebar.navigation.channelsAndMessages")}>
              {/* 배치에 대해 사이드바가 하는 말은 **한 번에 하나**다.
 
                  · 읽기 실패(design-review #1932 B-1): 배치를 한 번도 못 읽었다.
                    이 문장이 없던 동안 화면은 「섹션이 아직 없다」와 똑같이 생겼고,
                    그 위의 편집 하나가 서버의 배치를 통째로 지웠다. 편집 문은 위에서
                    이미 닫혔으므로 여기 남는 일은 **무슨 일인지 말하고 되돌아갈 길을
                    주는 것**이고, 「채널 목록을 불러오지 못했어요」 줄·상자(#5242)와 같은 배너·같은
                    액션 문법이다.
                  · 저장 실패: 되돌린 뒤라 화면은 이미 서버가 준 배치이고, 이 문장이
                    없으면 방금 만든 섹션이 조용히 사라진 것으로만 보인다.
 
                  둘을 겹쳐 세우지 않는 이유: 읽지 못한 상태에서 훅이 쓰기를 거절할
                  때 그 사유가 곧 읽기 실패라, 배너 둘이 같은 문장을 두 번 말하게
                  된다. 읽기 실패가 더 근본이므로 그것이 이긴다. */}
              {sidebarPrefs.loadError ? (
                <InlineBanner
                  message={formatMessage(sidebarPrefs.loadError.key, sidebarPrefs.loadError.values as never)}
                  actionLabel={formatMessage(SIDEBAR_PREFS_LOAD_RETRY_KEY)}
                  onAction={sidebarPrefs.retryLoad}
                  testId="sidebar-prefs-load-error"
                />
              ) : sidebarPrefs.error ? (
                <InlineBanner
                  message={formatMessage(sidebarPrefs.error.key, sidebarPrefs.error.values as never)}
                  actionLabel={formatMessage("notifications.banner.dismiss")}
                  onAction={sidebarPrefs.dismissError}
                  testId="sidebar-prefs-error"
                />
              ) : null}

              {/* 「별표」는 **파생**이다 (ADR-0177 D5 / BT-5 #1933): payload 에 이
                  섹션은 없고 `starredChannelIds` 뿐이며, 코어가 그것을 목록으로
                  조립한다. 맨 위에 서고, 비면 코어가 아예 내놓지 않는다 - 빈 그릇을
                  그리지 않는 판정이 표면이 아니라 파생에 있어야 웹과 폰이 같은 수의
                  섹션을 센다(`DerivedSidebarSections.sections` 머리말).

                  이름 바꾸기도 삭제도 차례 바꾸기도 없다(기본 섹션 문법), 그래서
                  ⋮ 가 없다. 대신 드롭은 받는다 - 여기 떨어뜨리는 것은 배치가 아니라
                  별표를 붙이는 일이고, 그 뜻은 `resolveSidebarDrop` 이 갖는다. */}
              {starredSection.channels.length > 0 && (
                <SidebarSection
                  title={formatMessage(starredSection.titleKey)}
                  sectionId={starredSection.id}
                  collapsed={collapsedSections[starredSection.id] === true}
                  onCollapsedChange={(next) =>
                    setSidebarSectionCollapsed(starredSection.id, next)
                  }
                  unreadCount={sectionUnread(starredSection.id).unreadCount}
                  mentionCount={sectionUnread(starredSection.id).mentionCount}
                  dropProps={drag.dropProps({ kind: "starred", sectionId: null })}
                >
                  {starredSection.channels.map((channel) =>
                    rowFor(channel, { inStarredSection: true })
                  )}
                  {/* 터치에는 **떼는 문이 없다**, 그리고 그 사실을 말한다
                      (design-review R1 M-1). 별표는 로밍하므로 넓은 화면에서 붙인
                      것이 폰 서랍에 그려지는데, 그 표면에는 행 메뉴도 드래그도 없다.
                      빈 커스텀 섹션이 터치에서 하는 말과 같은 문법·같은 자리다 -
                      표면이 자기 문에 대해 참말을 한다(BT-4 H-1 규율). */}
                  {touchSurface && (
                    <li className="px-2 py-1 text-meta text-ink-muted">
                      {formatMessage(SIDEBAR_STARRED_TOUCH_HINT_KEY)}
                    </li>
                  )}
                </SidebarSection>
              )}

              <ProjectSection />
              <SidebarSection
                title={formatMessage(baseChannelSection.titleKey)}
                sectionId={baseChannelSection.id}
                collapsed={collapsedSections[baseChannelSection.id] === true}
                onCollapsedChange={(next) =>
                  setSidebarSectionCollapsed(baseChannelSection.id, next)
                }
                dropProps={drag.dropProps({ kind: "channels", sectionId: null })}
                overlayOpen={
                  createChannelOpen ||
                  channelBrowseOpen ||
                  channelAddMenuOpen ||
                  nameDialog?.mode === "create" ||
                  openSectionMenu === baseChannelSection.id
                }
                unreadCount={sectionUnread(baseChannelSection.id).unreadCount}
                mentionCount={sectionUnread(baseChannelSection.id).mentionCount}
                wrapList={false}
                action={
                  <>
                    {canBrowse && canCreate ? (
                      /* 두 줄 메뉴. 고른 창은 한 프레임 뒤에 연다: 메뉴가 먼저 캐럿을 + 로 돌려놓아야 창이 「무엇이 나를
                         열었나」로 + 를 잡고, Esc 로 닫을 때 그리로 돌아간다(⌘K 가 폼을 여는 것과 같은 까닭). */
                      <DropdownMenu onOpenChange={setChannelAddMenuOpen}>
                        <Tooltip label={formatMessage("channels.browse.menuLabel")} side="bottom">
                          <DropdownMenuTrigger asChild>
                            <IconButton
                              {...warmOn(ChannelBrowseDialog, CreateChannelDialog)}
                              ref={newChannelRef}
                              size="sm"
                              label={formatMessage("channels.browse.menuLabel")}
                              tooltip={false}
                              data-testid="new-channel"
                              data-section-action=""
                              className="tap-target rounded-sm text-ink-muted"
                            >
                              <Plus className="size-4" aria-hidden="true" />
                            </IconButton>
                          </DropdownMenuTrigger>
                        </Tooltip>
                        <DropdownMenuContent align="end" data-testid="new-channel-menu">
                          <DropdownMenuItem
                            data-testid="new-channel-browse"
                            onSelect={() =>
                              requestAnimationFrame(() =>
                                openChannelBrowse?.({ opener: newChannelRef.current })
                              )
                            }
                          >
                            {formatMessage("channels.browse.title")}
                          </DropdownMenuItem>
                          <DropdownMenuItem
                            data-testid="new-channel-create"
                            onSelect={() =>
                              requestAnimationFrame(() => openCreateChannel(newChannelRef.current))
                            }
                          >
                            {formatMessage("channels.browse.menuCreate")}
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    ) : canBrowse ? (
                      <IconButton
                        {...warmOn(ChannelBrowseDialog, CreateChannelDialog)}
                        ref={newChannelRef}
                        size="sm"
                        onClick={() => openChannelBrowse?.({ opener: newChannelRef.current })}
                        label={formatMessage("channels.browse.title")}
                        tooltipSide="bottom"
                        data-testid="new-channel"
                        data-section-action=""
                        className="tap-target rounded-sm text-ink-muted"
                      >
                        <Plus className="size-4" aria-hidden="true" />
                      </IconButton>
                    ) : canCreate ? (
                    /* size-control-sm(28px): WCAG 2.2 최소 타깃 24px에 딱 걸치던
                       크기를 하우스 컨트롤 높이로 올린다. 사이드바의 아이콘 버튼
                       셋(+ · 새 DM)이 같은 규격이다. 설정은 프로필 카드 행으로
                       이사했다. */
                    <IconButton
                      {...warmOn(ChannelBrowseDialog, CreateChannelDialog)}
                      ref={newChannelRef}
                      size="sm"
                      onClick={() => openCreateChannel(newChannelRef.current)}
                      label={formatMessage("channels.browse.menuCreate")}
                      tooltipSide="bottom"
                      data-testid="new-channel"
                      data-section-action=""
                      className="tap-target rounded-sm text-ink-muted"
                    >
                      <Plus className="size-4" aria-hidden="true" />
                    </IconButton>
                    ) : rosterSettled ? null : (
                      /* 명부를 기다리는 동안 자리만 지킨다. 호버 클러스터가 열렸을
                         때만 마운트되므로 rest 헤더 높이는 흔들리지 않는다. */
                      <span aria-hidden="true" className="block size-control-sm" />
                    )}
                    {/* 섹션을 만드는 문은 여기 하나다 (ADR-0177 D4). 채널을 만드는
                        +와 나란히 서지만 다른 일이다: +는 워크스페이스에 방을
                        만들고, 이것은 **내 사이드바**를 정리한다. 그래서 권한을
                        묻지 않는다 - 섹션은 멤버 소유라 누구나 만들 수 있다(D1).

                        **문이 서는 조건은 `canEditSections` 하나다**(B-1/H-1):
                        배치를 읽지 못한 동안에도, 배치를 줄 수 없는 표면에서도 이
                        문은 없다. 상한(50)은 다르다 - 그때는 문을 지우지 않고
                        비활성으로 남기고 **사유를 이름으로 든다**(M-3). 사라진 문과
                        아직 못 찾은 문을 사람은 구분하지 못한다. */}
                    {canEditSections && (
                      <IconButton
                        ref={newSectionRef}
                        size="sm"
                        disabled={!sidebarPrefs.canCreate}
                        onClick={() =>
                          setNameDialog({
                            mode: "create",
                            sectionId: null,
                            name: "",
                            opener: newSectionRef.current,
                          })
                        }
                        label={
                          sidebarPrefs.canCreate
                            ? formatMessage(SECTION_CREATE_TITLE_KEY)
                            : formatMessage(sidebarSectionCapRef().key, sidebarSectionCapRef().values)
                        }
                        tooltipSide="bottom"
                        data-testid="new-section"
                        data-section-action=""
                        className="tap-target rounded-sm text-ink-muted"
                      >
                        <FolderPlus className="size-4" aria-hidden="true" />
                      </IconButton>
                    )}
                  </>
                }
              >
                <Skeleton ready={!channelsQuery.isLoading} rows={4}>
                  {/* 읽기 실패(#5242, #5221 후속): 사이드바는 받아 둔 채널이 있든 없든 **한 줄**로만 말한다(#5307 L1, 검수 5b). 받아 둔 채널이 하나도
                      없을 때 본문(`ChatShell`의 `chat-channels-error`)이 원인 상자로 이미 말하는데, 사이드바가 같은 상자를 또 세우면 한 사건을 두 목소리가
                      두 번 말하고 낭독(`alert`)도 두 번이 된다. 그래서 본문이 상자일 때 사이드바는 한 줄이고, 그 한 줄은 회색 띠 + 상태 알림(`status`)이라
                      낭독은 본문의 `alert` 한 번이다. 받아 둔 채널이 있으면 본문은 말하지 않고 목록은 그대로 두고 이 한 줄만 위에 선다. 240px 서랍의 위쪽을
                      상자가 밀어내지도 않는다.

                      회색 띠 위라 「다시 시도」 알약은 시트 위 문법을 받는다(#5306): 보조 채움은 시트와 같은 색(밝은 스킴 1.009:1)이라 알약이 사라지고 글자만
                      남았다. 아래 빈 상태 「채널 만들기」가 쓰는 한 벌(`band-surface bg-surface shadow-sm`)이다. */}
                  {channelsQuery.error && (
                    <LoadFailureLine
                      titleKey={CONNECTION_KEYS.loadChannelListTitle}
                      onRetry={() => void channelsQuery.refetch()}
                      tone="neutral"
                      testId="channels-error-line"
                    />
                  )}
                  {/* 빈 상태는 한 줄 + 액션 하나다 (SKILL §5). R-1에서는 그 액션을
                      본문 하나로 몰고 여기에는 "+ 또는 ⌘K로 만듭니다."라고만 썼는데,
                      좁은 창이나 스크롤된 상태에서는 그 본문 버튼이 화면 밖일 수
                      있고, 서술형 문장은 지시가 아니며, 문장 첫머리의 +는 글머리표로
                      읽혔다(R2 M6). 그래서 액션을 여기에도 두되 outline이다: 액센트
                      하나는 본문에만 있어 200px 간격으로 primary 둘이 다투지 않고,
                      여기 있는 것은 같은 일로 가는 조용한 두 번째 문이다.
                      만들 수 없는 멤버에게는 여전히 이 목록이 비었다는 사실뿐이고,
                      누가 만들 수 있는지는 본문이 한 번만 말한다. */}
                  {!channelsQuery.isLoading &&
                    !channelsQuery.error &&
                    channels.length === 0 && (
                      <EmptyInvite
                        headline={formatMessage("sidebar.channels.empty")}
                        actions={
                          canCreate ? (
                            <Button
                              variant="secondary"
                              size="sm"
                              {...warmOn(CreateChannelDialog)}
                              onClick={() => openCreateChannel()}
                              data-testid="sidebar-create-channel"
                            >
                              {formatMessage("inbox.workspaceAction.channelCreate")}
                            </Button>
                          ) : undefined
                        }
                        testId="channels-empty"
                      />
                    )}
                  <ul
                    id={sidebarSectionListId(baseChannelSection.id)}
                    className="sidebar-stack"
                  >
                    {baseChannelSection.channels.map((channel) => rowFor(channel))}
                  </ul>
                </Skeleton>
              </SidebarSection>

              {/* 커스텀 섹션 (ADR-0177 D1/D4). 기본 「채널」과 DM 사이에 서는 이유는
                  코어의 `deriveSidebarSections` 머리말에 있다 - 섹션 하나를 만들
                  때 목록의 대부분이 아래로 밀리지 않게. 접기·unread 집계·호버
                  액션·⌥↑↓ 는 기본 섹션과 **같은 기계**를 탄다: 이 루프가 넘기는
                  프롭이 위 SidebarSection 이 받는 것과 한 벌이다. */}
              {customSections.map((section) => (
                <SidebarSection
                  key={section.id}
                  title={section.title}
                  sectionId={section.id}
                  collapsed={collapsedSections[section.id] === true}
                  onCollapsedChange={(next) =>
                    setSidebarSectionCollapsed(section.id, next)
                  }
                  overlayOpen={
                    openSectionMenu === section.id ||
                    nameDialog?.sectionId === section.id ||
                    deleteDialog?.sectionId === section.id
                  }
                  unreadCount={sectionUnread(section.id).unreadCount}
                  mentionCount={sectionUnread(section.id).mentionCount}
                  wrapList={false}
                  // 커스텀 섹션은 **둘 다** 한다: 채널을 받고(배치), 자기가 끌려
                  // 가면 차례가 바뀐다. 두 뜻이 한 구역에 겹치는 것이 아니라
                  // 「무엇이 떨어졌는가」가 가른다(`resolveSidebarDrop`).
                  dropProps={drag.dropProps({
                    kind: "custom",
                    sectionId: section.id,
                  })}
                  headerDragProps={
                    canEditSections
                      ? drag.dragProps({ kind: "section", sectionId: section.id })
                      : undefined
                  }
                  action={
                    canEditSections ? (
                    <SidebarSectionMenu
                      sectionId={section.id}
                      title={section.title}
                      order={{
                        canUp: sidebarPrefs.canMoveSection(section.id, -1),
                        canDown: sidebarPrefs.canMoveSection(section.id, 1),
                        onMove: (delta) =>
                          sidebarPrefs.moveSection(section.id, delta),
                      }}
                      onOpenChange={(open) =>
                        setOpenSectionMenu(open ? section.id : null)
                      }
                      onRename={(opener) =>
                        setNameDialog({
                          mode: "rename",
                          sectionId: section.id,
                          name: section.title,
                          opener,
                        })
                      }
                      onDelete={(opener) =>
                        setDeleteDialog({
                          sectionId: section.id,
                          name: section.title,
                          opener,
                        })
                      }
                    />
                    ) : undefined
                  }
                >
                  {/* **로딩은 빈 상태가 아니다** (design-review #1932 H-2). 채널
                      목록이 오는 동안 이 자리는 「비었다」고 말했고, 바로 스무 줄
                      위에서 기본 섹션은 같은 프레임에 스켈레톤을 그리고 있었다.
                      실제로 채널을 가진 섹션이 「여기로 옮기세요」라고 말하면
                      사람은 이미 있는 배치를 다시 만든다. 답이 위에 있으므로 그것을
                      쓴다 - 커스텀 섹션은 보통 짧으니 두 줄. */}
                  <Skeleton ready={!channelsQuery.isLoading} rows={2}>
                    <ul
                      id={sidebarSectionListId(section.id)}
                      className="sidebar-stack"
                    >
                      {/* 빈 섹션은 만든 직후의 정상 상태다. 한 줄이 없으면 방금 만든
                          섹션이 고장난 것처럼 보인다. 낱말은 **표면마다 다르다**(H-1):
                          터치에는 우클릭이 없으므로 그 문장은 없는 동작을 지시한다.
                          채널 목록 자체가 실패했으면 아무 말도 하지 않는다 - 그 사실은
                          기본 섹션의 배너가 이미 한 번 말했고, 섹션마다 되풀이하면 한
                          번의 실패가 N개의 문장이 된다. */}
                      {!channelsQuery.isLoading &&
                        !channelsQuery.error &&
                        section.channels.length === 0 && (
                          <li className="px-2 py-1 text-meta text-ink-muted">
                            {formatMessage(sidebarEmptySectionHintKey(!touchSurface))}
                          </li>
                        )}
                      {section.channels.map((channel) => rowFor(channel))}
                    </ul>
                  </Skeleton>
                </SidebarSection>
              ))}

              {/* DM 구획은 DM이 0개여도 선다(#3662): 머리의 +가 새 DM의 문이고, 문이 없는 빈
                  워크스페이스에서 DM을 시작할 길이 ⌘⇧K뿐이면 안 된다. 로딩 중에는 스켈레톤이
                  이미 위에서 한 번 말했으므로 빈 안내는 목록이 도착한 뒤에만 선다. */}
              <SidebarSection
                title={formatMessage(dmSection.titleKey)}
                sectionId={dmSection.id}
                collapsed={collapsedSections[dmSection.id] === true}
                onCollapsedChange={(next) =>
                  setSidebarSectionCollapsed(dmSection.id, next)
                }
                unreadCount={sectionUnread(dmSection.id).unreadCount}
                mentionCount={sectionUnread(dmSection.id).mentionCount}
                overlayOpen={openDmMenu}
                action={
                  <>
                    {/* 「⋯ › 숨긴 대화」(ADR-0177 D11): 숨긴 대화와 나간 멤버와의 대화를 다시 열 문. 닫은 대화가 없으면 문이 서지 않는다. */}
                    <DmClosedMenu
                      items={closedListItems}
                      onOpenChange={setOpenDmMenu}
                      onReopen={reopenClosedDm}
                    />
                    <IconButton
                      size="sm"
                      label={formatMessage(conversations ? "memberList.groupDm.title" : "sidebar.dms.newAction")}
                      tooltip={formatMessage(conversations ? "memberList.groupDm.shortcut" : "sidebar.dms.newShortcut")}
                      tooltipSide="bottom"
                      data-testid="new-dm"
                      data-section-action=""
                      {...warmOn(NewDmDialog)}
                      onClick={(event) => openNewDm(event.currentTarget)}
                      className="tap-target rounded-sm text-ink-muted"
                    >
                      <Plus className="size-4" aria-hidden="true" />
                    </IconButton>
                  </>
                }
              >
                {/* 명부를 못 받으면 DM 이름이 전부 「불러오는 중」으로 남는다. 이유와 다시 시도를 구역 안에서 말한다(#4252). 결과(대화 이름을 알 수
                    없다)가 제목이고 원인(오프라인 / 서버에 닿지 못함)이 뒤에 붙는다(#5279 A). 사이드바 시트 위라 알약은 시트 위 문법을 받는다(#5306). */}
                {dmNamesStuck && (
                  <li>
                    <LoadFailureNote
                      titleKey={CONNECTION_KEYS.loadDmNamesTitle}
                      cause={loadCauseOf(directoryQuery.error)}
                      onRetry={() => void directoryQuery.refetch()}
                      separator={false}
                      // 배너 첫 글자가 행의 아바타 왼쪽 끝(아이콘 칸 10 - 번짐 3 = 7)과 거의 같은 자에서 시작한다: 이 간격표의 가장 가까운 칸이 2(8px)다.
                      className="px-2"
                      testId="roster-error"
                    />
                  </li>
                )}
                {/* 안 읽음 표시를 못 받으면 나간 멤버와의 대화를 숨길 근거가 없어 도로 보인다(안 읽은 것이 있는지 모를 때 숨기는
                    쪽이 최악이다). 그 이유를 말한다(#4252). 목록은 그대로 보이므로 조용한 상태 알림(`status`)이다. */}
                {goneUnfoldedByReadFailure && (
                  <li>
                    <LoadFailureNote
                      tone="neutral"
                      titleKey={CONNECTION_KEYS.loadReadMarkersTitle}
                      cause={loadCauseOf(readStates.error)}
                      onRetry={() => void readStates.refetch()}
                      separator={false}
                      className="px-2"
                      testId="read-state-error"
                    />
                  </li>
                )}
                {/* 서버에 닫지 못했다: 되돌려진 대화가 다시 서 있는 이유를 구역 안에서 말한다. */}
                {dmCloseFailed && (
                  <li>
                    <InlineBanner
                      tone="neutral"
                      message={formatMessage(DM_CLOSE_FAILURE_KEY)}
                      actionLabel={formatMessage("sidebar.action.acknowledge")}
                      onAction={() => setDmCloseFailed(false)}
                      separator={false}
                      className="px-2"
                      testId="dm-close-error"
                    />
                  </li>
                )}
                {conversations?.entries.map(({ draft }) => {
                  const room = draftLabelChannel(draft, workspaceId, session.member.id);
                  const label = channelLabelParts(formatMessage, room, directoryQuery.directory, session.member.id);
                  return <SidebarRow key={room.id} to={draftPath(draft)} label={label.text} iconKind="avatar"
                    icon={<GroupDmFaces channel={room} directory={directoryQuery.directory} selfId={session.member.id} place="list" />}
                    testId="group-dm-draft" />;
                })}
                {dmSection.channels.map((channel) => rowFor(channel))}
                {agentsWithoutDm.map((member) => (
                  <SidebarAgentDmRow
                    key={member.id}
                    member={member}
                    directory={directoryQuery.directory}
                    dim={readPhaseMayDim(readPhase)}
                    opening={agentDm.pendingMemberId === member.id}
                    failed={agentDm.error !== null && uuidEq(member.id, agentDm.error.memberId)}
                    nowMs={nowMs}
                    viewerMayAct={viewerMayAct}
                    onOpen={openAgentDm}
                  />
                ))}
                {/* 재설치 직후처럼 마지막 투영의 사본이 없으면 닫은 대화를 가리지 못한다: 투영이 올 때까지 판정을 미룬다(ADR-0177 D8, 골격).
                    목록이 한 번 비었다 채워지는 깜빡임보다 두 줄의 골격이 조용하다. */}
                {dmVisibility.anyPending && dmSection.channels.length === 0 && (
                  <li data-testid="dm-section-pending">
                    <Skeleton ready={false} rows={2} />
                  </li>
                )}
                {!conversations?.entries.length && dmSection.channels.length === 0 &&
                  agentsWithoutDm.length === 0 &&
                  !channelsQuery.isLoading &&
                  !channelsQuery.error &&
                  !dmVisibility.anyPending && (
                    <li
                      className="px-2 py-1 text-meta text-ink-muted"
                      data-testid="dm-section-empty"
                    >
                      {/* 닫은 대화가 있으면 「아직 대화가 없습니다」는 거짓이다(#3963). */}
                      {closedListItems.length > 0
                        ? formatMessage(SIDEBAR_DMS_ALL_CLOSED_HINT_KEY)
                        : formatMessage("sidebar.dms.emptyHint")}
                    </li>
                  )}
              </SidebarSection>

              {/* 보관된 채널 (ADR-0229 R20, #8100). 하나라도 있고 이 서버가 보관을 켜 두었을 때만 맨 아래에 접힌 채로 선다. 접힘 원장은 「접힘」만 적으므로
                  처음부터 접혀 있는 이 구역은 「펼침」을 자기 열쇠로 적는다. */}
              {archivedChannels.length > 0 && archiveSwitch !== "off" && archiveSwitch !== "checking" && (
                <SidebarSection
                  title={formatMessage("channels.archive.section")}
                  sectionId="archived"
                  collapsed={collapsedSections[ARCHIVED_OPEN_KEY] !== true}
                  onCollapsedChange={(next) => setSidebarSectionCollapsed(ARCHIVED_OPEN_KEY, !next)}
                >
                  {archivedChannels.map((channel) => (
                    <SidebarRow
                      key={channel.id}
                      to={`/c/${channel.id}`}
                      icon={<Archive className="size-4" />}
                      label={channel.name ?? ""}
                      dim
                      testId="archived-channel-item"
                      dataAttrs={{ "data-channel-id": channel.id }}
                    />
                  ))}
                </SidebarSection>
              )}

              {/* The turn pill covers a bounded number of (channel, agent) pairs.
                  Past that bound a row's empty trailing cell means "not watched",
                  which looks exactly like "quiet" and is not the same fact, so the
                  list names the gap instead of leaving the reader to assume the
                  friendlier reading (SKILL §9). Renders nothing until the cap
                  actually cuts, which no workspace this size reaches. */}
              {uncovered.length > 0 && (
                <p
                  className="px-4 py-2 text-meta text-ink-muted"
                  data-testid="agent-coverage-notice"
                  title={formatMessage("sidebar.agentCoverage.hiddenTitle", {
                    names: uncovered.map((c) => c.name ?? c.id).join(", "),
                  })}
                >
                  {formatMessage("sidebar.agentCoverage.hiddenDetail")}
                </p>
              )}
            </nav>
            </div>
          </div>

          {/* The identity row ("who I am"). Two DIFFERENT facts appear around it and
              ADR-0160 keeps them apart (guard 6, 6b design-review H1):
              • the presence badge (③) on the avatar: the declared status
                (auto/away/dnd) as a ROUND badge, the universally read presence spot;
              • the connection indicator (①) is a BAR, only when the rail is unhealthy,
                and it lives in the rail footer (#3280), not on this row.
              UX-D4 (#1756) made the whole row the profile-card trigger: status radios,
              the rail's 워크스페이스 추가, and settings live in that card. The collapse
              control lives on the titlebar (#1864). */}
          {/* #3574: 목록 끝에 이어지는 한 줄. 띠도 구분선도 없이 목록 행과 같은 안쪽 여백으로
              서고, 도움말은 같은 줄 끝의 조용한 아이콘이다. 접힘(⌘B)에서는 이 줄 대신 레일의
              아바타가 같은 메뉴를 연다(위 footer). */}
          {/* 홈 인디케이터 위로 물러나는 안전 영역은 프로필 줄과 그 위 멈춤 줄이 **함께** 진다. */}
          <div className="safe-area-bottom">
            {/* 알림이 멈춰 있으면 그 사실이 프로필 줄 **위** 한 줄로 선다(ADR-0204 D3, #3923). 카드가 뜨고
                지는 것이 프로필 줄을 움직이면 안 된다(#4107, owner 0.1.32 실기): 프로필 줄은 사이드바 맨
                아래에 붙어 있고 줄이 그 위로 쌓이므로, 목록이 그만큼 줄 뿐 프로필 줄의 자리는 같다.
                프로필 카드는 전체가 버튼이라 그 안에 단추를 둘 수 없어 형제로 둔다. 접힘(⌘B)에서는 이 줄
                대신 레일의 아바타만 있어 서지 않는다. */}
            {!railCollapsed && (
              <PauseBanner
                workspaceId={workspaceId}
                selfMemberId={session.member.id}
                selfMember={selfMember}
              />
            )}
            {/* 연결이 끊겼거나 다시 붙는 중이면 프로필 줄 바로 위 한 장(#5220, #5201 결정 ①, Buzz 방식). 정상이면
                카드 자체가 없고, 말하는 자리는 한 곳이라 서랍이거나 목록 열이 접혔을 때는 서지 않는다 — 그때는
                셸의 위쪽 띠가 같은 문장으로 말한다(`showsConnectionCard`·`showsConnectionBanner`는 서로의 여집합이다).
                뜨고 지는 것이 프로필 줄을 움직이지 않는 이유는 알림 멈춤 줄과 같다(위, #4107). */}
            {showsConnectionCard({ asDrawer, listCollapsed: channelPaneCollapsed }) && <ConnectionCard />}
            {/* 통화 중이면 프로필 줄 바로 위에 떠 있는 허들 줄(#2764, 시안 3 S11). 통화는 셸이 쥐고 있어 접힘(⌘B)에서
                줄이 서지 않아도 이어진다. */}
            {!railCollapsed && <HuddleBar />}
            {/* 「업데이트」 한 줄(#8126 물음 ③ C): 새 버전이 있는 동안만 프로필 바로 위에 선다. 프로필 줄 안에 있던 때는 내 이름을
                밀어냈다(97 가운데 40만 보임). 위에 쌓이므로 뜨고 져도 프로필 줄의 자리는 같다. 접힘에서는 레일 아바타 위의 접은 모양이 대신 선다. */}
            {!railCollapsed && <UpdateButton />}
            {/* 웹의 「앱에서 열기」(#8092): 내 이름 바로 위에 늘 선다. 떴다 지는 줄(멈춤 · 연결 · 통화)은 모두 이 위에 쌓인다. */}
            {!railCollapsed && openInApp("row")}
            <div
              className="flex items-center gap-1 pt-2"
              data-testid="sidebar-profile-foot"
            >
              {!railCollapsed && profileCard(false)}
              <ShortcutHelpDialog />
            </div>
          </div>
        </div>

        {/* 섹션 다이얼로그는 목록 **밖에** 산다. 안에 두면 삭제 확인이 자기가 지우는
            섹션의 서브트리 안에 있게 되고, 확인을 누르는 순간 함께 언마운트된다 -
            #1937 H-1 이 채널 나가기에서 정확히 그 값을 치렀다. */}
        <SectionNameDialog
          mode={nameDialog?.mode ?? "create"}
          open={nameDialog !== null}
          initialName={nameDialog?.name ?? ""}
          opener={nameDialog?.opener ?? null}
          onOpenChange={(next) => {
            if (!next) setNameDialog(null);
          }}
          onSubmit={(name) => {
            if (nameDialog?.mode === "rename" && nameDialog.sectionId) {
              sidebarPrefs.renameSection(nameDialog.sectionId, name);
            } else {
              sidebarPrefs.createSection(name);
            }
          }}
        />
        {!touchSurface && !treeHidden && (
          <ChannelActivityCard
            paneRef={listPaneRef}
            directory={directoryQuery.directory}
            selfMemberId={session.member.id}
            inputFor={activityInputFor}
          />
        )}
        <DmLeaveHost
          workspaceId={workspaceId}
          selfMemberId={session.member.id}
          readRows={readStates.data}
          openId={openId}
          navRef={navRef}
        />
        <SectionDeleteConfirmDialog
          open={deleteDialog !== null}
          name={deleteDialog?.name ?? ""}
          opener={deleteDialog?.opener ?? null}
          onOpenChange={(next) => {
            if (!next) setDeleteDialog(null);
          }}
          onConfirm={() => {
            if (deleteDialog) sidebarPrefs.deleteSection(deleteDialog.sectionId);
          }}
        />
      </div>
      <SidebarDrawerScrimLayer open={asDrawer && drawerOpen} onClose={closeDrawer} />
      <LeaveWorkspaceDialog
        open={leaveTile !== null}
        onOpenChange={(next) => {
          if (!next) setLeaveTile(null);
        }}
        workspaceId={workspaceId}
        workspaceName={leaveTile?.name}
        opener={leaveTile ? tileFocusTarget(leaveTile.slot) : null}
        body={formatMessage("workspace.rail.leaveBody")}
        send={leaveTile ? () => leaveFromTile(leaveTile.slot, workspaceId) : undefined}
        onLeft={() => {
          if (leaveTile) signOutOfWorkspace(leaveTile.slot, { session, logoutCurrent: () => logout() });
        }}
      />
    </>
  );
}

export function SidebarDrawerScrimLayer({
  open,
  onClose,
}: {
  open: boolean;
  onClose: () => void;
}) {
  return (
    <AnimatePresence>
      {open ? (
        // 스크림은 서랍 **다음**에 있다: 서랍이 열린 동안 탭이 갈 수 있는 곳은
        // 서랍과 이 버튼뿐이고(본문은 inert), DOM 순서가 곧 그 순환이다.
        <SidebarDrawerScrim key="sidebar-scrim" onClose={onClose} />
      ) : null}
    </AnimatePresence>
  );
}

export function SidebarDrawerScrim({ onClose }: { onClose: () => void }) {
  const formatMessage = useFormatMessage();
  const [isPresent, safeToRemove] = usePresence();
  const reduceMotion = useReducedMotion();
  const ref = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isPresent) return;
    if (reduceMotion) {
      ref.current?.setAttribute("data-exit-path", "reduce");
      safeToRemove();
      return;
    }
    const node = ref.current;
    if (!node) {
      safeToRemove();
      return;
    }
    node.setAttribute("data-exit-path", "timeout");
    const raw = getComputedStyle(node).animationDuration;
    const parsed = Number.parseFloat(raw);
    const duration =
      Number.isFinite(parsed) && parsed > 0
        ? raw.includes("ms")
          ? parsed
          : parsed * 1000
        : 0;
    const onEnd = (event: AnimationEvent) => {
      if (event.target !== node) return;
      safeToRemove();
    };
    node.addEventListener("animationend", onEnd);
    const fallback = window.setTimeout(() => safeToRemove(), duration);
    return () => {
      node.removeEventListener("animationend", onEnd);
      window.clearTimeout(fallback);
    };
  }, [isPresent, reduceMotion, safeToRemove]);

  return (
    <button
      ref={ref}
      type="button"
      className={cn("sidebar-scrim scrim-blur scrim-press", DRAWER_SCRIM_MOTION)}
      data-state={isPresent ? "open" : "closed"}
      onClick={onClose}
      aria-label={formatMessage("sidebar.action.closeChannelList")}
      data-testid="sidebar-scrim"
      data-overlay-layer="scrim"
    />
  );
}
