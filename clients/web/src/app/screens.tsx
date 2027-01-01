import { createPortal } from "react-dom";
import { quickSwitcherPart } from "@/app/quickSwitcherPart";
import { RestoringScreen } from "@/app/RestoringScreen";
import { lazyScreen } from "@/features/common/lazyScreen";
import { QuickAskConversation } from "@/features/quickAsk/LazyQuickAskConversation";
import { TeamExpressionsPanel } from "@/features/expressions/LazyTeamExpressionsPanel";

// 로그인 화면을 뺀 모든 화면 (#8029). 여기 있는 것은 첫 묶음에 실리지 않는다: 다른 파일이 이 화면들을 정적으로 가져오면
// 다시 실리고, 그때 `gates/gate-boot-bundle.mjs`가 붉어진다.

/** 셸 자체를 받는 동안은 세션을 되살리는 화면이 그대로 이어진다. */
const FULL = { waiting: <RestoringScreen /> };

export const ChannelRoute = lazyScreen(() => import("@/features/channels/ChannelRoute").then((m) => m.ChannelRoute));
// 셸 안에서만 서는 두 화면이라 로그인 화면이 기다리지 않는다(#8029). 셸과 함께 받으므로 처음 설 때도 뼈대가 없다: 공간을 옮기는 화면은 첫
// 프레임부터 앞 공간의 글을 가려야 한다(ADR-0227 D4 ②).
export const WorkspaceSwitchingScreen = lazyScreen(
  () => import("@/app/WorkspaceSwitchingScreen").then((m) => m.WorkspaceSwitchingScreen),
  FULL
);
export const SurfaceUnavailableRoute = lazyScreen(() => import("@/features/capabilities/SurfaceUnavailable").then((m) => m.SurfaceUnavailableRoute));
// 셸이 서는 순간 첫 채널도 설 수 있게 함께 받는다.
export const AppShell = lazyScreen(
  () =>
    Promise.all([
      import("@/app/AppShell"),
      ChannelRoute.preload(),
      WorkspaceSwitchingScreen.preload(),
      SurfaceUnavailableRoute.preload(),
    ]).then(([m]) => m.AppShell),
  FULL
);
export const FirstRunScreens = lazyScreen(() => import("@/app/FirstRunScreens").then((m) => m.FirstRunScreens), FULL);
export const OwnerOnboarding = lazyScreen(() => import("@/features/onboarding/OwnerOnboarding").then((m) => m.OwnerOnboarding), FULL);
export const ClaimPage = lazyScreen(() => import("@/features/auth/ClaimPage").then((m) => m.ClaimPage), FULL);

export const InboxRoute = lazyScreen(() => import("@/features/inbox/InboxRoute").then((m) => m.InboxRoute));
export const GroupDraftRoute = lazyScreen(() => import("@/features/chat/GroupDraftRoute").then((m) => m.GroupDraftRoute));
export const DraftsRoute = lazyScreen(() => import("@/features/drafts/DraftsRoute").then((m) => m.DraftsRoute));
export const ScheduledRoute = lazyScreen(() => import("@/features/scheduled/ScheduledRoute").then((m) => m.ScheduledRoute));
export const ActivityRoute = lazyScreen(() => import("@/features/activity/ActivityRoute").then((m) => m.ActivityRoute));
export const DirectoryRoute = lazyScreen(() => import("@/features/directory/DirectoryRoute").then((m) => m.DirectoryRoute));
export const SettingsRoute = lazyScreen(() => import("@/features/settings/SettingsRoute").then((m) => m.SettingsRoute));
export const AgentHubRoute = lazyScreen(() => import("@/features/agentHub/AgentHubRoute").then((m) => m.AgentHubRoute));
export const AiHubRoute = lazyScreen(() => import("@/features/aiHub/AiHubRoute").then((m) => m.AiHubRoute));
export const MemoryBrowserRoute = lazyScreen(() => import("@/features/memory/MemoryBrowserRoute").then((m) => m.MemoryBrowserRoute));
export const MemorySettingsRoute = lazyScreen(() => import("@/features/memory/MemorySettingsRoute").then((m) => m.MemorySettingsRoute));
export const WorkstreamListRoute = lazyScreen(() => import("@/features/workstreams/WorkstreamListRoute").then((m) => m.WorkstreamListRoute));
export const WorkstreamDetailRoute = lazyScreen(() => import("@/features/workstreams/WorkstreamDetailRoute").then((m) => m.WorkstreamDetailRoute));
export const SearchRoute = lazyScreen(() => import("@/features/search/SearchRoute").then((m) => m.SearchRoute));
export const WorkRoute = lazyScreen(() => import("@/features/workTab/WorkRoute").then((m) => m.WorkRoute));
export const WorkItemDetailRoute = lazyScreen(() => import("@/features/workItems/WorkItemDetailRoute").then((m) => m.WorkItemDetailRoute));
// 이 라우트가 서 있는 동안 셸은 inert다(AppShell). 뼈대와 실패도 셸 밖의 같은 전면 층에 서야 누를 수 있다.
export const AiConnectReentryRoute = lazyScreen(
  () => import("@/features/welcome/AiConnectReentryRoute").then((m) => m.AiConnectReentryRoute),
  { frame: (content) => createPortal(<div className="layer-overlay-surface fixed inset-0 overflow-y-auto bg-pane">{content}</div>, document.body) }
);

// HashRouter 밖의 실경로(브라우저에서 한 번 여는 페이지).
export const OAuthConsentRoute = lazyScreen(() => import("@/features/hostedAgents/OAuthConsentRoute").then((m) => m.OAuthConsentRoute));
export const CliConsentRoute = lazyScreen(() => import("@/features/cliLogin/CliConsentRoute").then((m) => m.CliConsentRoute));
export const GithubHandoffPage = lazyScreen(() => import("@/features/github/GithubHandoffPage").then((m) => m.GithubHandoffPage));

/** 로그인 화면이 떠 있는 동안 받아 둘 것: 들어온 다음 화면. */
export const AFTER_SIGN_IN = [AppShell, FirstRunScreens];

/** 채널이 선 뒤 한가할 때 차례로 받아 둘 것: 하루에 여러 번 여는 화면. ⌘K는 누르자마자 글자를 치는 자리라 맨 먼저다. 가끔 여는 큰 화면(AI · 기억 · 내 작업)은 열 때 받는다. */
export const OFTEN_OPENED = [quickSwitcherPart, QuickAskConversation, InboxRoute, SearchRoute, ActivityRoute, DirectoryRoute, TeamExpressionsPanel, SettingsRoute];
