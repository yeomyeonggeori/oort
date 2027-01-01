import { ConsentProvider } from "@/features/aiConsent/ConsentProvider";
import { TeamExpressionsProvider } from "@/features/expressions/ExpressionsProvider";
import { useCallback, useEffect, useRef, useState, type FocusEvent } from "react";
import { Outlet, useLocation } from "react-router-dom";
import type { LoginResponse, Member } from "@momo/core/lib/api";
import {
  createRealtime,
  resolveSpikeRealtimeUrl,
  type RealtimeHandle,
  type RealtimeStatus,
} from "@/lib/realtime";
import { DecisionStageHost } from "@/features/decisionStage/DecisionStageHost";
import { SessionProvider, type SignOutOptions } from "@/app/session";
import { MainAgentProvider } from "@/features/common/DmAgentTag";
import { HiddenProvider } from "@/features/moderation/HiddenProvider";
import {
  ROUTE_REGION_DOM_ID,
  ShellNavProvider,
  useInertWhile,
  useIsMobileShell,
} from "@/app/shellNav";
import { restoreDialogOpenerFocus } from "@/design/ui/dialog";
import { restoreSettingsOpener } from "@/features/settings/settingsFocus";
import { MEMORY_SETTINGS_PATH } from "@/features/memory/memorySettingsNavigation";
import { AI_CONNECT_REENTRY_PATH } from "@/features/welcome/aiConnectReentry";
import { useInertRefWhile } from "@/app/inert";
import { useEffectiveAppearance } from "@/design/theme";
import { useEscapeLayer } from "@/design/ui/escapeLayer";
import { currentQueryClient } from "@/app/queryClient";
import { resetRouteQueries } from "@/app/retryScope";
import { RenderErrorBoundary } from "@/features/common/RenderErrorBoundary";
import { ConnectionBanner } from "@/features/common/ConnectionBanner";
import { WorkspaceSwitchErrorBanner } from "@/app/WorkspaceSwitchingScreen";
import {
  beginWorkspaceReauth,
  dismissWorkspaceSwitchError,
  requestWorkspaceSwitch,
  useWorkspaceSwitch,
} from "@/app/workspaceSwitch";
import { getCurrentSlot } from "@/lib/session";
import { ConnectionProvider } from "@/features/common/connectionModel";
import { showsConnectionBanner } from "@momo/core/features/connection/screenState";
import { QuickSwitcher } from "@/app/QuickSwitcher";
import { AppTitlebar } from "@/app/AppTitlebar";
import { DownloadButton } from "@/features/downloads/DownloadButton";
import { desktopShellProps } from "@/app/sidebarPane";
import { useSidebarCollapsePaint } from "@/app/useSidebarCollapsePaint";
import {
  applySidebarListChange,
  setSidebarCollapsed,
  useDisplayedSidebarCollapsed,
  useSidebarAutoClosed,
  useSidebarCollapsed,
} from "@/app/sidebarCollapseStore";
import { useSidebarShortcut } from "@/app/useSidebarShortcut";
import { ProjectDockSlot, ProjectPanesProvider } from "@/features/projects/useProjectPanes";
import { Sidebar } from "@/features/sidebar/Sidebar";
import { HuddleSessionProvider } from "@/features/huddles/huddleSession";
import { CreateChannelProvider } from "@/features/channels/CreateChannelProvider";
import { ChannelBrowseProvider } from "@/features/channels/ChannelBrowseProvider";
import { AddWorkspaceProvider } from "@/features/workspace/AddWorkspaceProvider";
import { AddChannelMemberProvider } from "@/features/channels/AddChannelMemberProvider";
import { ExternalAgentDoorProvider } from "@/features/hostedAgents/ExternalAgentDoor";
import { InviteReuseBand } from "@/features/hostedAgents/InviteReuseBand";
import { InviteNoticesLiveSync } from "@/features/hostedAgents/useInviteNotices";
import { useGroupDmEnabled } from "@/features/directory/groupConversations";
import { NewDmProvider } from "@/features/directory/NewDmProvider";
import { AgentProfileProvider } from "@/features/routing/AgentProfileProvider";
import { AddChannelMemberDialog } from "@/features/channels/LazyAddChannelMemberDialog";
import { MemberProfileDialog } from "@/features/directory/LazyMemberProfileDialog";
import { MemberProfileProvider } from "@/features/directory/MemberProfileProvider";
import { InboxHotkeys } from "@/features/inbox/InboxHotkeys";
import { DesktopNotifications } from "@/features/notifications/DesktopNotifications";
import { ApprovalsLiveSync } from "@/features/inbox/ApprovalsLiveSync";
import { WorkConfirmationsLiveSync } from "@/features/inbox/useWorkConfirmations";
import { ReadStateLiveSync } from "@/features/workspace/ReadStateLiveSync";
import { QuietReceiptLine } from "@/features/chat/QuietReceiptLine";
import { QuietEndsSync } from "@/features/chat/useQuietEnds";
import { LatestLinesSync } from "@/features/sidebar/LazyChannelActivity";
import { DmMembersLiveSync } from "@/features/workspace/DmMembersLiveSync";
import { WorkspaceDefaultAppearanceSync } from "@/features/workspace/WorkspaceDefaultAppearanceSync";
import { HuddleChannelListSync } from "@/features/huddles/HuddleChannelListSync";
import { HuddleHotkeys } from "@/features/huddles/HuddleHotkeys";
import { DockBadge } from "@/features/notifications/DockBadge";
import { TabTitleCount } from "@/features/notifications/TabTitleCount";
import { WorkHostNotices } from "@/features/notifications/WorkHostNotices";
import { ActivityBeat } from "@/features/presence/ActivityBeat";
import { OnlineRollCall } from "@/features/presence/OnlineRollCall";
import { LegacyAgentPortCleanup } from "@/features/welcome/harnessLogin/LegacyAgentPortCleanup";
import { RepoAttachLeftovers } from "@/features/projects/repoAttach/RepoAttachLeftovers";
import { ReminderDueWatcher } from "@/features/reminders/ReminderDueWatcher";
import { ReleaseNotesHost } from "@/features/releaseNotes/LazyReleaseNotesHost";
import { AppRunsSync } from "@/features/appRuns/AppRunsSync";
import { AgentWorkingRail } from "@/features/agents/AgentWorkingRail";
import { AgentWorkPanel } from "@/features/agents/LazyAgentWorkPanel";
import { closeWorkPanel, useWorkPanelTarget } from "@/features/agents/workLogStore";
import { AgentTurnFixture } from "@/features/agents/AgentTurnFixture";
import { agentTurnFixtureMode } from "@/features/agents/turnFixture";
import { AdeSummaryLine } from "@/features/ade/AdeSummaryLine";
import { AdeDrawer } from "@/features/ade/AdeDrawer";
import {
  closeAdeDrawer,
  useAdeDrawerOpen,
} from "@/features/ade/adeDrawerStore";
import { SurfaceGate } from "@/features/capabilities/SurfaceGate";
import { IS_TAURI } from "@/lib/env";
import { useDismissOnEntry } from "@/lib/useDismissOnEntry";
import { isDesktop } from "@/lib/tauri";
import { WallpaperLayer } from "@/design/wallpaper/WallpaperLayer";
import { isMyWorkTab } from "@momo/core/features/workbench/workTab";
import { useSessionSendLine } from "@/features/timeline/sendLine";
import { lazyScreen } from "@/features/common/lazyScreen";
import { RARE_PARTS, TALK_PARTS } from "@/app/pressedParts";
import { OFTEN_OPENED } from "@/app/screens";
import { preloadWhenIdle } from "@/lib/preloadWhenIdle";

// 데스크탑 셸에만 있는 도크라 브라우저가 받을 까닭이 없다(#8029). 데스크탑에서는 앱 안 파일이라 셸과 거의 함께 선다.
const ConnectedTerminalDock = lazyScreen(
  () => import("@/features/workbench/agent/ConnectedTerminalDock").then((m) => m.ConnectedTerminalDock),
  { waiting: null }
);
// 아무것도 그리지 않는 맥 앱의 일꾼 둘. 브라우저에는 일이 없어 받지 않는다(#8029).
const NOTHING = { frame: () => null };
const TrayStatus = lazyScreen(() => import("@/features/notifications/TrayStatus").then((m) => m.TrayStatus), NOTHING);
const RestartWorkWatch = lazyScreen(() => import("@/features/updates/localWorkSource").then((m) => m.RestartWorkWatch), NOTHING);

// =============================================================================
// Signed-in shell: owns the single realtime rail for the session and renders
// the sidebar beside whichever route is active. Settings (#1867) still mounts
// inside this frame so the connection survives, but it replaces the app
// sidebar and titlebar with its own layout.
// =============================================================================

export function AppShell({
  session,
  onLogout,
  replaceSessionMember,
}: {
  session: LoginResponse;
  onLogout: (options?: SignOutOptions) => void;
  replaceSessionMember: (member: Member) => void;
}) {
  const [realtime, setRealtime] = useState<RealtimeHandle | null>(null);
  const [connStatus, setConnStatus] = useState<RealtimeStatus>("connecting");
  const [switcherOpen, setSwitcherOpen] = useState(false);
  const workspaceSwitch = useWorkspaceSwitch();
  const switchError =
    workspaceSwitch.phase === "idle" ? workspaceSwitch.error : null;
  // 목록 열 접힘 (#1864 → #3280). 모든 탭이 공유하는 한 벌이고(「내 작업」의 세션 목록
  // 포함) 기기별로 기억한다: #1864는 저장하지 않는 셸 수명 상태로 뒀으나 #3280부터
  // 기기별 localStorage 영속 상태로 전환했다. 저장소 접근은 store가 try/catch로 감싼다.
  const sidebarPaneCollapsed = useSidebarCollapsed();
  const setSidebarPaneCollapsed = setSidebarCollapsed;
  const sidebarToggleRef = useRef<HTMLButtonElement>(null);
  const desktopToggleFocusedRef = useRef(false);
  // The route boundary resets when the user navigates: a failed channel must
  // not keep the next one from rendering.
  const shellLocation = useLocation();
  const routePath = shellLocation.pathname;
  const isSettingsSurface = routePath === "/settings";
  const wasSettingsSurface = useRef(false);

  // The pure-scroll gate (?stress=N) renders synthetic rows and must not open
  // a socket, otherwise the frame profile measures the network too.
  const stress = new URLSearchParams(location.search).has("stress");
  // 대화 옆 로컬 터미널(#2774 · #8091). 스트레스 측정은 합성 행만 재므로 붙이지 않는다.
  const localTerminal = isDesktop() && !stress;
  // 「내 작업」 격자(#2854, 시안 ①). 같은 세션·배치를 라우트가 그리므로 이
  // 동안 대화 옆에는 붙이지 않는다(세션 하나에 xterm 둘). 레일(56)은 다른 탭과 같은 노드·같은
  // 자리이고, 채널 목록 자리(목록 열 268)를 라우트의 세션 목록이 쓴다(#3280).
  const myWorkTab = isMyWorkTab(routePath, shellLocation.search, localTerminal);
  // The design capture seam (?agentwork=live|offline) seeds fixed agent turns
  // instead of watching for real ones, so the sidebar pill and the composer
  // activity line are reviewable in artifacts/design (SKILL §11). The rail is
  // swapped out, not the socket: the timeline still loads its history through
  // the ordinary path, and the turn store keeps exactly one writer.
  //
  // It exists only in a dev or `--mode design` build (turnFixture.ts), and where
  // it exists the sidebar prints a warn line naming the mode, because unlike
  // ?stress=N these fixtures are indistinguishable from the real thing on sight.
  const turnFixture = agentTurnFixtureMode();

  // ── 사이드바 서랍 (goal B6) ────────────────────────────────────────────────
  //
  // 폰 폭에서 사이드바는 열이 아니라 채널 표면을 덮는 서랍이다(tokens.css
  // `sidebar-drawer`). 상태는 여기 한 벌만 있고, 여는 컨트롤은 각 표면의 헤더가
  // `SidebarDrawerToggle`로 그린다.
  const isMobile = useIsMobileShell();
  // 「내 작업」이 폭 규칙으로 목록 열을 접어 둔 것(`autoClosed`)도 접힘이다(#3334): 세션 목록이
  // 목록 열 안에 서므로 열이 접혀야 한다. 저장된 접힘과 같은 길(`data-sidebar-collapsed`)로 칠한다.
  const sidebarAutoClosed = useSidebarAutoClosed();
  const listColumnCollapsed = sidebarPaneCollapsed || (myWorkTab && sidebarAutoClosed);
  const sidebarPaint = useSidebarCollapsePaint({
    collapsed: listColumnCollapsed,
    asDrawer: isMobile,
    setCollapsed: setSidebarPaneCollapsed,
  });
  // AI 연결 재진입(#2893)은 셸 안의 라우트지만 화면은 셸 전체를 덮는 전면 층이다
  // (body 포털). 덮인 셸은 탭 순서와 접근성 트리에서 빠진다. 언마운트하지 않는
  // 것이 요점이다: 실시간 연결·도크·서랍이 그대로 산다.
  useInertRefWhile(sidebarPaint.shellRef, routePath === AI_CONNECT_REENTRY_PATH);
  const previousMobileRef = useRef(isMobile);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const drawerOpenerRef = useRef<HTMLElement | null>(null);
  // 덮인 본문은 탭 순서에서 함께 빠진다. 이것이 초점 트랩이다 (shellNav.tsx).
  const mainRef = useInertWhile(isMobile && drawerOpen);
  // 작업 패널도 좁은 창에서는 라우트를 덮으므로 같은 규칙을 받는다. 문턱은
  // 사이드바 문턱(600px)이 아니라 tokens.css `work-panel-pane`의 900px이다:
  // 이 패널은 사이드바 옆 라우트 상자에 붙어서, 601px 창이면 라우트에 41px밖에
  // 남지 않는다. ChatShell이 작업 세션 패널에 같은 쿼리를 같은 이유로 쓴다.
  const workPanelOpen = useWorkPanelTarget() !== null;
  const [paneDrawerWidth, setPaneDrawerWidth] = useState(false);
  useEffect(() => {
    if (typeof window === "undefined" || !window.matchMedia) return;
    const query = window.matchMedia("(width < 900px)");
    const sync = () => setPaneDrawerWidth(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);
  const { threadLayout } = useEffectiveAppearance();
  const paneOverlaysRoute = paneDrawerWidth || threadLayout === "focus";
  // ADE 관제 서랍(ADR-0154 D2)도 라우트를 덮으므로 같은 규칙을 받는다. 다만
  // 문턱이 없다: 이 서랍은 어느 폭에서든 절대 위치로 덮는다(tokens.css
  // `ade-drawer` — 열고 닫을 때 라우트를 밀지 않는 것이 그 유틸리티의 존재
  // 이유다). 셸이 이 상태에서 읽는 것은 이 불리언 하나뿐이라(스토어에 사는
  // 이유는 `adeDrawerStore` 주석) 시계가 셸을 다시 그리지 않는다.
  const adeDrawerOpen = useAdeDrawerOpen();
  const routeRef = useInertWhile<HTMLDivElement>(
    (paneOverlaysRoute && workPanelOpen) || adeDrawerOpen
  );

  const openDrawer = useCallback((opener?: HTMLElement | null) => {
    drawerOpenerRef.current = opener ?? null;
    setDrawerOpen(true);
  }, []);

  const closeDrawer = useCallback(() => {
    setDrawerOpen(false);
    const opener = drawerOpenerRef.current;
    drawerOpenerRef.current = null;
    // 캐럿은 서랍을 연 컨트롤로 돌아간다. 그 컨트롤은 방금까지 `inert`였던 본문
    // 안에 있고 React는 이 커밋이 끝나야 속성을 걷으므로, 여기서 먼저 걷는다
    // (WorkPanel.onClose가 같은 순서를 지키는 이유와 같다). 아래 효과가 다시
    // 맞추면서 할 일이 없다는 것을 확인한다.
    mainRef.current?.removeAttribute("inert");
    restoreDialogOpenerFocus(opener);
  }, [mainRef]);

  // 표면을 옮기면 서랍은 할 일을 마쳤다. 채널을 고르는 것이 이 서랍의 유일한
  // 목적이므로, 고른 뒤에도 덮여 있으면 방금 연 채널을 가린 채 남는다.
  //
  // 관제 서랍도 **같은 판정**을 받는다 (design-review ADE 2단계 M2). 재료는
  // 워크스페이스 전역이라 "라우트를 옮겨도 이 목록은 여전히 참"이라고 말할 수는
  // 있지만, 참인 것과 그 자리에 있어야 하는 것은 다르다: 사이드바에서 채널을
  // 고르면(서랍은 라우트만 덮으므로 사이드바는 살아 있다) 방금 고른 그 채널이
  // 서랍 뒤에 가려진 채 열린다 — 위 서랍이 고치려던 그 결함 그대로다. 한 셸에
  // 서랍이 둘인데 규칙이 둘이면 사람은 어느 쪽도 못 배운다.
  //
  // AI 연결 재진입(#2893)은 예외다. 그 층은 표면을 옮기는 것이 아니라 잠시 덮는
  // 것이고, 닫으면 떠난 자리로 돌아온다. 들고 나는 두 번 모두 서랍을 그대로 둔다.
  const previousRoutePath = useRef(routePath);
  useEffect(() => {
    const previous = previousRoutePath.current;
    previousRoutePath.current = routePath;
    if (previous === AI_CONNECT_REENTRY_PATH || routePath === AI_CONNECT_REENTRY_PATH) return;
    setDrawerOpen(false);
    closeAdeDrawer();
  }, [routePath]);
  // 설정 전면은 이전 라우트를 언마운트하므로, 떠난 뒤에야 이전 포커스 자리
  // (같은 testid의 새 노드)로 되돌린다 (#1867 M-4).
  // 단, 설정 목차의 「기억 열기」로 기억 설정 하위 화면(`/memory/settings`)에 들어갈 때는
  // 기억 설정 첫 조절 초점을 뺏지 않고 opener도 보존한다 (#6679).
  useEffect(() => {
    if (isSettingsSurface) {
      wasSettingsSurface.current = true;
      return;
    }
    if (!wasSettingsSurface.current) return;
    wasSettingsSurface.current = false;
    if (routePath === MEMORY_SETTINGS_PATH) return;
    restoreSettingsOpener();
  }, [isSettingsSurface, routePath]);
  // 창이 넓어져 사이드바가 다시 열로 서면 서랍이라는 상태 자체가 사라진다.
  useEffect(() => {
    if (!isMobile) setDrawerOpen(false);
  }, [isMobile]);

  // Esc로 닫는다. 캡처 단계·다이얼로그 예외·「Esc는 언제나 가장 위 층의 것」이라는
  // 규칙은 전부 `design/ui/escapeLayer`에 한 벌로 있다. 이 셸이 그 리스너를 직접
  // 달고 있던 동안, 같은 문장을 적어 둔 다른 두 층(작업 패널·관제 서랍)도 각자
  // 달았고, 같은 타깃 같은 단계의 리스너는 서로를 막지 못해 한 번의 Esc가 두 층을
  // 닫았다(design-review ADE 2단계 H1 ①). 스택이 그 문장을 자료구조로 만든다.
  useEscapeLayer(drawerOpen, closeDrawer);

  // 알림이 새 입구로 들어오면(#4667) 라우트를 덮는 표면과 팔레트를 걷는다. 위의 라우트 효과는 **경로가 바뀔 때만** 서랍을
  // 닫는다 — 같은 채널의 다른 메시지로 오는 알림(`?msg=`)은 경로가 같아 서랍이 그 메시지를 덮은 채 남는다. 대화상자는
  // `design/ui/dialog.tsx` 의 Root 가 스스로 받는다(여기는 그 Root 를 쓰지 않는 팔레트와 서랍 상태만 쥔다). 작업 패널은 넓은
  // 창에서는 라우트 옆의 칸이라 걷지 않고, 라우트를 덮는 폭에서만(`paneDrawerWidth`) 걷는다.
  useDismissOnEntry(() => {
    setSwitcherOpen(false);
    if (drawerOpen) closeDrawer();
    closeAdeDrawer();
    if (paneOverlaysRoute && workPanelOpen) closeWorkPanel();
  });

  const onDesktopToggleBlur = (event: FocusEvent<HTMLButtonElement>) => {
    const next = event.relatedTarget;
    if (
      next instanceof HTMLElement &&
      next !== document.body &&
      next.getClientRects().length > 0
    ) {
      desktopToggleFocusedRef.current = false;
    }
  };

  // 폭이 서랍으로 바뀌면 타이틀바 토글이 `display: none`이 되어 포커스가
  // 고립된다. 그때만 폰 opener로 넘기고, 본문이 이미 살아 있는 포커스를
  // 갖고 있으면 빼앗지 않는다. 넓은 창으로 돌아오는 반대 왕복도 같다.
  useEffect(() => {
    const movedToDrawer = !previousMobileRef.current && isMobile;
    const returnedToDesktop = previousMobileRef.current && !isMobile;
    previousMobileRef.current = isMobile;
    const active = document.activeElement;
    const focusStranded =
      active === null ||
      active === document.body ||
      (active instanceof HTMLElement && active.getClientRects().length === 0);
    if (isMobile) {
      if (movedToDrawer && desktopToggleFocusedRef.current && focusStranded) {
        const opener = document.querySelector<HTMLButtonElement>(
          '[data-testid="open-sidebar-drawer"]'
        );
        if (opener?.getClientRects().length) opener.focus();
      }
      desktopToggleFocusedRef.current = false;
      return;
    }
    if (!returnedToDesktop || !focusStranded) return;
    sidebarToggleRef.current?.focus();
  }, [isMobile]);

  // 제목줄 단추와 ⌘B가 읽는 「접힘」은 화면에 보이는 상태다: 「내 작업」이 좁은 창에서
  // 폭 규칙으로 세션 목록을 접어 둔 것(`autoClosed`)도 접힘이다. 저장된 상태만 읽으면 그
  // 창에서 첫 번째 누름이 아무 일도 하지 않고 aria-expanded가 화면과 어긋난다.
  const displayedCollapsed = useDisplayedSidebarCollapsed(myWorkTab);
  const requestListChange = useCallback(
    (next: boolean) => {
      if (next) {
        // 목록 열 안에 있던 캐럿은 접히면서 사라진다. 닫기 전에 단추로 옮겨 <body>로 떨어지지 않게 한다.
        const active = document.activeElement;
        if (
          active instanceof HTMLElement &&
          active.closest('#sidebar-channel-pane, [data-testid="session-list"]') !== null
        ) {
          sidebarToggleRef.current?.focus();
        }
      }
      applySidebarListChange(next, sidebarPaint.requestCollapsedChange);
    },
    [sidebarPaint]
  );

  // ⌘B / Ctrl+B: 목록 열 접고 펴기 (#3280). 규칙은 `useSidebarShortcut`·`shouldToggleSidebar`.
  useSidebarShortcut({
    enabled: !isMobile && !isSettingsSurface,
    collapsed: displayedCollapsed,
    onToggle: requestListChange,
  });

  // 보내기 줄은 세션에 하나다(#6804): 셸이 쥐어 채널 화면이 내려가도(설정 · 다른 화면) 보내던 글을 이어 보낸다. 소켓의 붙음도 여기서 알린다.
  const groupDmEnabled = useGroupDmEnabled(session.member.workspaceId, !stress);
  useSessionSendLine({
    workspaceId: session.member.workspaceId,
    memberId: session.member.id,
    connected: connStatus === "connected",
    enabled: !stress,
  });

  useEffect(() => {
    if (stress) return;
    const handle = createRealtime(
      resolveSpikeRealtimeUrl(session.realtimeWebSocketUrl),
      setConnStatus,
      // 방 구독이 개인 채널로 옮겨 온 그 방의 프레임도 받는다(ADR-0177 증보 2026-11-14 D17).
      session.member.id
    );
    setRealtime(handle);
    return () => {
      handle.dispose();
      setRealtime(null);
    };
  }, [session.realtimeWebSocketUrl, session.member.id, stress]);

  useEffect(() => (stress ? undefined : preloadWhenIdle([...TALK_PARTS, ...OFTEN_OPENED, MemberProfileDialog, AddChannelMemberDialog, ...RARE_PARTS], 2_000)), [stress]);

  return (
    <SessionProvider
      value={{
        session,
        workspaceId: session.member.workspaceId,
        realtime,
        // `?agentwork=live` shoots the connected surface without a socket and
        // `?agentwork=offline` shoots the rail-down one. Both are stated
        // outright rather than left to the environment: measured against a real
        // momowebqa the socket connects, so an `offline` capture that merely
        // "let the status be" produced a fully live screen. The override reaches
        // every consumer of connStatus, including the offline banner, which is
        // why the sidebar notice says so in as many words.
        connStatus:
          turnFixture === "live"
            ? "connected"
            : turnFixture === "offline"
              ? "disconnected"
              : connStatus,
        logout: onLogout,
        replaceSessionMember,
      }}
    >
      {/* 내가 신고한 글을 가리는 목록(ADR-0241 D5). 글과 배너가 서는 모든 자리보다 바깥이어야 답이 오기 전에 한 번도 비치지 않는다. */}
      <MainAgentProvider workspaceId={session.member.workspaceId} selfId={session.member.id} enabled={!stress}>
      <HiddenProvider enabled={!stress}>
      {/* 연결 상태 모델은 앱에 하나다(#5220). 위의 connStatus(`?agentwork=` 덮어쓰기까지 거친 값)를 읽으므로
       * 세션 공급자 **안**에 서고, 쓰기 게이트(`useOffline`)와 연결 카드·띠가 모두 이 한 벌을 읽는다. */}
      <ConnectionProvider>
      <ProjectPanesProvider key={session.member.workspaceId + "/" + session.member.id} enabled={!stress}>
      {/* 허들 통화의 수명은 셸이 진다(#2764): 채널을 옮겨도 나가지 않고, 셸이 내려갈 때(로그아웃)만 함께 끝난다. */}
      <HuddleSessionProvider workspaceId={session.member.workspaceId} realtime={realtime}>
      <TeamExpressionsProvider>
      {/* app-shell is the named two-pane grid from tokens.css (sidebar --w-sidebar,
       * viewport height), so the shell needs no arbitrary grid-cols value. The
       * switcher is a portalled dialog and deliberately sits outside that grid.
       *
       * min-h-0 on <main> is load-bearing (MOMO-610): without it a grid item
       * whose overflow is visible takes its content height as its minimum, so a
       * long route — 설정 > 멤버와 초대 was the reported one — grew the row past
       * the window and the whole page scrolled, carrying the sidebar off screen.
       * With the floor at zero the route is handed the window height and has to
       * scroll its own pane. */}
      {/* 채널 만들기 is offered from three places (사이드바 헤더 +, 빈 워크스페이스,
       * ⌘K 팔레트) and all three open ONE dialog owned here, so the form has one
       * piece of state and no entry point can go stale (MOMO-614). The provider
       * wraps the switcher too, because the palette is the house keyboard path
       * to every action and this one had no seat in it. */}
      {/* 에이전트 라우팅도 같은 규칙이다(MOMO-626): 공용 멤버 프로필의 보조 액션,
       * 컴포저의 멘션 줄과 ⌘K가 하나의 다이얼로그를 연다. 진입점
       * 마다 다이얼로그를 두면 폼 상태가 세 벌이 되고 그중 하나는 낡는다. */}
      <ShellNavProvider value={{ isMobile, drawerOpen, openDrawer, closeDrawer }}>
      {/* 채널에 멤버 추가 다이얼로그도 셸에 한 벌만 있다(검수 #2): 빈 채널의
       * 멤버 추가 진입점이 이 하나를 열고, 헤더 메뉴가 생기면 그것도 같은
       * 하나를 연다. 채널 만들기와 같은 이유로 폼 상태가 여러 벌이 되지
       * 않는다. (낱말은 #1573 예약 · #1584 — 이 주석을 인용하는 짝은
       * `packages/momo-core/src/features/timeline/model.ts` 머리말이다.)
       * 채널 만들기 **바깥**에 선다(#5784): 채널을 만들면 만들기 창이
       * 이 창을 이어서 연다. */}
      <AddChannelMemberProvider>
      <CreateChannelProvider>
      {/* 채널 둘러보기 창도 셸에 한 벌만 있다(ADR-0224, #5842): 사이드바 「채널」 머리의 +와 ⌘K 가 같은 하나를 연다. */}
      <ChannelBrowseProvider>
      {/* 워크스페이스 추가도 같은 규칙이다 (검수 피드백 #4a-2). 레일의 [+]가
       * 설정으로 새던 것을 하나의 다이얼로그로 모으고, 스위처·인박스 단축키가
       * 이 모달 위에서 물러설 수 있게 열림 상태를 함께 내린다. */}
      <AddWorkspaceProvider>
        <NewDmProvider groupDmEnabled={groupDmEnabled}>
        <AgentProfileProvider>
        <MemberProfileProvider>
        <ExternalAgentDoorProvider>
          <div
            ref={sidebarPaint.shellRef}
            className="app-shell"
            data-sidebar-collapsed={
              isSettingsSurface
                ? undefined
                : sidebarPaint.trackCollapsed
                  ? ""
                  : undefined
            }
            data-work-rail={myWorkTab && !isSettingsSurface ? "" : undefined}
            data-settings-surface={isSettingsSurface ? "" : undefined}
            {...desktopShellProps(IS_TAURI, !isSettingsSurface)}
          >
            {/* 배경화면(AP-4 #4191): 창 바닥 맨 아래의 그림 한 장. 켜져 있지 않으면 보이지 않는다. */}
            <WallpaperLayer />
            {!isSettingsSurface && (
              <AppTitlebar
                collapsed={displayedCollapsed}
                controls="sidebar-channel-pane"
                onCollapsedChange={requestListChange}
                toggleRef={sidebarToggleRef}
                onToggleFocus={() => {
                  desktopToggleFocusedRef.current = true;
                }}
                onToggleBlur={onDesktopToggleBlur}
                trailing={<DownloadButton />}
              />
            )}
            {!isSettingsSurface && (
              <Sidebar
                onOpenQuickSwitcher={() => setSwitcherOpen(true)}
                channelPaneCollapsed={listColumnCollapsed}
                treeHidden={sidebarPaint.treeHidden}
                listInRoute={myWorkTab}
              />
            )}
            {/* 스크림은 사이드바 **다음**에 있어야 한다: 서랍이 열린 동안 탭이 갈
             * 수 있는 곳은 서랍과 이 버튼뿐이고(본문은 inert), DOM 순서가 곧 그
             * 순환이다. 아이콘도 글자도 없는 표면이지만 진짜 버튼인 이유는
             * 바깥을 눌러 닫는 것이 이 앱에서 유일하게 마우스로만 가능한 행동이
             * 되면 안 되기 때문이다. Presence 호스트는 Sidebar 가 같은 순서로
             * 그린다. */}
            {/* `app-pane`(DS2-6 #2718): 본문은 창 바닥 위에 떠 있는 판 하나다(시안
             * A `.a-main`, 인셋 8 · 반경 18 · rest). 폰 폭에서는 판이 창 자체다. */}
            <main ref={mainRef} className="app-pane flex min-h-0 min-w-0 flex-col">
              {/* 실시간이 죽었다는 사실은 채널만의 사실이 아니다 (goal B8 B2):
               * 인박스도 활동도 갱신이 멈추고, 조용한 하루와 구별되지 않는다.
               * 그래서 이 줄은 라우트 위, 셸 안에 한 벌만 있다. */}
              {/* 연결을 말하는 자리는 한 곳이다(#5220): 목록 열이 보이면 사이드바 아래 연결 카드가, 서랍이거나
               * 목록 열이 접혔으면 이 띠가 같은 문장·같은 단추로 말한다. 가르는 규칙은 코어의 한 함수고,
               * 사이드바가 같은 입력으로 반대쪽 답을 읽는다. */}
              {!isSettingsSurface &&
                showsConnectionBanner({ asDrawer: isMobile, listCollapsed: listColumnCollapsed }) && (
                  <ConnectionBanner />
                )}
              {switchError && (
                <WorkspaceSwitchErrorBanner
                  error={switchError}
                  onRetry={() =>
                    requestWorkspaceSwitch({
                      targetSlot: switchError.targetSlot,
                      targetLabel: switchError.targetLabel,
                      fromSlot: getCurrentSlot(),
                      fromSession: session,
                    })
                  }
                  onReauth={() =>
                    beginWorkspaceReauth({
                      targetSlot: switchError.targetSlot,
                      targetLabel: switchError.targetLabel,
                      fromSlot: getCurrentSlot(),
                      fromSession: session,
                    })
                  }
                  onDismiss={dismissWorkspaceSwitchError}
                />
              )}
              {/* 두 번 쓰인 초대(#8079, 시안 A). 연결이 끊긴 것과 공간을 못 옮긴 것 다음이고 관제 요약보다 앞이다: 앞의 둘이 서 있으면
               * 확인하기도 닿지 않을 수 있고, 관제는 읽을거리다. 설정에서는 이웃 띠처럼 비켜 서고(맥 앱의 창 단추 자리다) 나오면 다시 선다. */}
              {!stress && !isSettingsSurface && <InviteReuseBand />}
              {/* ADE 관제 요약 한 줄 (ADR-0154 D2, 이슈 1135). 연결 배너와 같은
               * 자리에 있고 이유도 같다: 재료의 절반이 워크스페이스 전역이라
               * 채널 헤더에 두면 지금 보고 있는 방 밖의 작업이 화면에서 사라진다.
               * 살아 있는 작업이 없으면 이 컴포넌트는 아무것도 그리지 않는다 —
               * 빈 자리도 남기지 않는다(근거는 코어 `adeSummarySegments` 주석).
               * `?stress=N`은 합성 행만 그리는 순수 스크롤 측정이라 소켓도 REST도
               * 없다: 여기서 원장을 부르면 그 측정이 네트워크까지 재게 된다. */}
              {/* #2780: 관제는 온라인 호스트가 있을 때만 선다(SurfaceGate). */}
              {!stress && !isSettingsSurface && (
                <SurfaceGate surface="ade">
                  <AdeSummaryLine />
                </SurfaceGate>
              )}
              {/* 라우트 하나가 던져도 사이드바·⌘K·설정·로그아웃은 살아 있어야
               * 한다. 앱 루트 경계만 있으면 채팅에서 난 오류가 셸을 통째로
               * 지워 사용자가 다른 화면으로 갈 길까지 사라진다. 실패는 그것을
               * 소유한 표면 안에 머문다. */}
              {/* `relative`는 폰 폭에서 작업 패널이 라우트를 덮을 때 필요한
               * 앵커다(tokens.css `work-panel-pane`). 채팅 표면은 자기 안에 같은
               * 앵커를 이미 갖고 있으므로 스레드·작업 세션 패널의 자리는 그대로다. */}
              <div className="relative flex min-h-0 min-w-0 flex-1">
                {/* `tabIndex={-1}`은 탭 순서에 자리를 만들지 않는다. 층이 닫힐 때
                 * 캐럿이 돌아갈 컨트롤이 사라져 있으면(관제 요약 줄은 작업이 0이
                 * 되면 DOM에서 빠진다) 그 층이 여기로 캐럿을 놓는다 — <body>로
                 * 떨어뜨리는 대신(shellNav `ROUTE_REGION_DOM_ID`). */}
                {/* `route-region`은 `min-w-0`을 대신한다(tokens.css): 같은 축을
                 * 두 곳에서 적으면 순서가 이기고, 이 상자에는 위쪽 상한(내용에
                 * 밀리지 않는다)과 아래쪽 바닥(작업 패널이 컴포저를 바닥 아래로
                 * 밀지 못한다, #1413)이 함께 필요하다. */}
                <div
                  ref={routeRef}
                  id={ROUTE_REGION_DOM_ID}
                  tabIndex={-1}
                  className="route-region flex min-h-0 flex-1"
                >
                  <RenderErrorBoundary
                    resetKey={routePath}
                    title="이 화면을 열지 못했어요"
                    message="서버에서 받은 내용을 읽지 못했어요. 다른 화면은 그대로 쓸 수 있어요."
                    retryLabel="다시 시도"
                    onRetry={() => resetRouteQueries(currentQueryClient())}
                  >
                    {stress ? <Outlet /> : (
                      <ConsentProvider key={session.member.workspaceId + "/" + session.member.id} viewer={session.member}>
                        <Outlet />
                      </ConsentProvider>
                    )}
                  </RenderErrorBoundary>
                </div>
                {/* 작업 패널(goal WEB-WP1)은 라우트 옆에 한 벌만 있다. 진입점이
                 * 대화 활동 줄과 에이전트 허브 둘이라 어느 한 라우트 안에 두면
                 * 다른 쪽에서 열 수 없고, 두 벌을 두면 같은 run에 대해 두 로그가
                 * 생긴다. */}
                {!stress && !isSettingsSurface && <AgentWorkPanel />}
                {/* 조용히 하기를 바꾼 뒤의 한 줄. 사이드바에서도 대화 머리에서도 여기 하나가 말한다(#4344). */}
                {!stress && <QuietReceiptLine />}
                {/* 관제 서랍은 라우트 상자를 덮는다(tokens.css `ade-drawer`).
                 * 작업 패널과 형제인 것이 요점이다: 카드를 누르면 서랍이 닫히고
                 * 그 자리에 패널이 서므로 둘이 겹쳐 있는 순간이 없다. */}
                {!stress && adeDrawerOpen && !isSettingsSurface && (
                  <SurfaceGate surface="ade">
                    <AdeDrawer />
                  </SurfaceGate>
                )}
              </div>
            </main>
            {/* 로컬 터미널(#2774 · #8091, ADR-0190 D1): 데스크탑 셸에서만. 브라우저 탭에는 로컬 PTY가 없으므로 판도,
             * ⌃` 키도 없다. 본문 판의 형제로 서서 자리와 크기를 스스로 셸에 건다(`DockFrame`): 열고 끌고 키워도 이 셸은
             * 다시 그려지지 않는다. */}
            <ProjectDockSlot localTerminal={localTerminal}>{localTerminal && !myWorkTab && <ConnectedTerminalDock />}</ProjectDockSlot>
          </div>
          {/* Global keyboard paths that must work from any route (R-1 §2). */}
          <DecisionStageHost />
          <InboxHotkeys />
          {/* Renders nothing; watches the rail so a mention or an approval
           * request reaches the OS while the window is in the background
           * (MOMO-607). */}
          {!stress && <DesktopNotifications />}
          {/* 새 승인 카드가 올라오면 처리할 일 목록을 바로 다시 읽는다(#3738). */}
          {!stress && <ApprovalsLiveSync />}
          {/* 내 확인을 기다리는 업무가 생기거나 끝나면 인박스의 줄과 수를 바로 다시 읽는다(#8202). */}
          {!stress && <WorkConfirmationsLiveSync />}
          {/* 내가 받은 초대 알림(들어왔어요 · 두 번 쓰였어요)을 바로 다시 읽는다(#8079). */}
          {!stress && <InviteNoticesLiveSync />}
          {/* 나를 부른 새 글이 오면 읽음 투영(독 배지·메뉴 막대 점·탭 제목의 수)을 바로 다시 읽는다(#5660). */}
          {!stress && <ReadStateLiveSync />}
          {/* 늘 듣는 방의 마지막 글을 적어 둔다: 채널 줄의 작은 카드가 읽는다(#4276). 아무것도 그리지 않는다. */}
          {!stress && <LatestLinesSync />}
          {/* 조용히 하기가 끝나는 때에 채널 목록을 다시 읽는다(#4344). 아무것도 그리지 않는다. */}
          {!stress && <QuietEndsSync workspaceId={session.member.workspaceId} />}
          <WorkspaceDefaultAppearanceSync workspaceId={session.member.workspaceId} />
          {/* 사이드바 줄의 「통화 중」 표지를 개인 채널의 허들 신호로 다시 읽는다(#2766). */}
          {!stress && <HuddleChannelListSync />}
          {/* DM 참여자가 바뀌었다는 신호가 오면 대화 목록(열어 둔 대화면 명부 · 에이전트 자리도)을 다시 읽는다(#8126). */}
          {!stress && <DmMembersLiveSync />}
          {/* ⌘/Ctrl+Shift+H 시작 · 참가 · 나가기, ⌘/Ctrl+Shift+Space 마이크(#2766). 아무것도 그리지 않는다. */}
          <HuddleHotkeys />
          {!stress && <DockBadge />}
          {/* 메뉴 막대 아이콘(#5193): 독 배지와 같은 수에 실행 중인 작업을 얹어 셸에 보내고, 메뉴에서 고른 것을 받아 간다. 아무것도 그리지 않는다. */}
          {!stress && isDesktop() && <TrayStatus />}
          {!stress && <TabTitleCount />}
          {!stress && <WorkHostNotices />}
          {/* 업데이트 뒤 다시 시작할지 물을 때 끊길 이 맥의 작업 세션 원장을 건넨다(#5661). 새 판을 받는 동안과 묻는 화면이 떠 있을 때만 읽는다. 아무것도 그리지 않는다. */}
          {!stress && isDesktop() && <RestartWorkWatch />}
          {/* 출석부에 세어진다(ADR-0160 ②, #4692). 아무것도 그리지 않고 받는 것도 없다. */}
          {!stress && <OnlineRollCall />}
          {/* 이 창을 쓰는 동안 서버가 폰 푸시를 늦추게 하는 신호(ADR-0206 D4, #4508). 아무것도 그리지 않는다. */}
          {!stress && <ActivityBeat />}
          {!stress && <LegacyAgentPortCleanup />}
          {!stress && <RepoAttachLeftovers />}
          {!stress && <ReminderDueWatcher />}
          {/* 업데이트 뒤 처음 열 때 「업데이트 소식」을 한 번 보인다(#4937). 데스크탑 셸만 앱 버전을 안다. */}
          {!stress && <ReleaseNotesHost />}
          {/* 앱이 꺼진 횟수를 앞에 올 때 보낸다(#8174). 맥 앱에서만 일하고 아무것도 그리지 않는다. */}
          {!stress && <AppRunsSync workspaceId={session.member.workspaceId} />}
          {/* Renders nothing; watches every agent's progress channel so the
           * sidebar badge and the composer line describe the same turn
           * (MOMO-613). Exactly one writer to the turn store is ever mounted. */}
          {!stress && turnFixture === null && <AgentWorkingRail />}
          {turnFixture !== null && <AgentTurnFixture mode={turnFixture} />}
          <QuickSwitcher
            open={switcherOpen}
            onOpenChange={setSwitcherOpen}
            // ⌘B와 같은 능력(#3299): 접을 목록 열이 있는 화면에서만 명령이 선다.
            sidebarList={
              !isMobile && !isSettingsSurface
                ? {
                    collapsed: displayedCollapsed,
                    onToggle: () => {
                      requestListChange(!displayedCollapsed);
                      return !displayedCollapsed;
                    },
                  }
                : undefined
            }
          />
        </ExternalAgentDoorProvider>
        </MemberProfileProvider>
        </AgentProfileProvider>
        </NewDmProvider>
      </AddWorkspaceProvider>
      </ChannelBrowseProvider>
      </CreateChannelProvider>
      </AddChannelMemberProvider>
      </ShellNavProvider>
      </TeamExpressionsProvider>
      </HuddleSessionProvider>
      </ProjectPanesProvider>
      </ConnectionProvider>
      </HiddenProvider>
      </MainAgentProvider>
    </SessionProvider>
  );
}
