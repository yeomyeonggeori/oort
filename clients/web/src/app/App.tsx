import { lazy, Suspense, useCallback, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { HashRouter, Navigate, Route, Routes } from "react-router-dom";
import { GithubReturnLanding } from "@/features/github/GithubReturnLanding";
import { GithubHandoffPage } from "@/features/github/GithubHandoffPage";
import { GithubPublicReturn } from "@/features/github/GithubPublicReturn";
import { isGithubHandoffPath } from "@/features/github/handoff";
import { githubReturnFromSearch } from "@momo/core/features/github/model";
import { currentQueryClient } from "@/app/queryClient";
import { SessionProvider, useRestoredSession } from "@/app/session";
import { ConnectionProvider } from "@/features/common/connectionModel";
import {
  createRealtime,
  resolveSpikeRealtimeUrl,
  type RealtimeHandle,
  type RealtimeStatus,
} from "@/lib/realtime";
import { startUpdateWatch } from "@/features/updates/store";
import { localWorkSource } from "@/features/updates/localWorkSource";
import { ConnectPage } from "@/features/auth/ConnectPage";
import { ClaimPage } from "@/features/auth/ClaimPage";
import { isClaimPath } from "@/features/auth/claimPath";
import { OwnerOnboarding } from "@/features/onboarding/OwnerOnboarding";
import { useSeedWorkspaceRejudge } from "@/features/onboarding/seedWorkspace";
import {
  finishOwnerOnboardingInvite,
  ownerOnboardingShouldMount,
  subscribeOwnerOnboarding,
} from "@/features/onboarding/ownerOnboardingStore";
import { AppShell } from "@/app/AppShell";
import { RestoringScreen } from "@/app/RestoringScreen";
import { WorkspaceSwitchingScreen } from "@/app/WorkspaceSwitchingScreen";
import {
  cancelSlowWorkspaceSwitch,
  cancelWorkspaceReauth,
  completeWorkspaceReauth,
  useWorkspaceSwitch,
} from "@/app/workspaceSwitch";
import { Skeleton } from "@/features/common/States";
import { RenderErrorBoundary } from "@/features/common/RenderErrorBoundary";
import { ChannelRoute } from "@/features/channels/ChannelRoute";
import { InboxRoute } from "@/features/inbox/InboxRoute";
import { DraftsRoute } from "@/features/drafts/DraftsRoute";
import { ScheduledRoute } from "@/features/scheduled/ScheduledRoute";
import { ActivityRoute } from "@/features/activity/ActivityRoute";
import { DirectoryRoute } from "@/features/directory/DirectoryRoute";
import { SettingsRoute } from "@/features/settings/SettingsRoute";
import { AgentHubRoute } from "@/features/agentHub/AgentHubRoute";
import { AiHubRoute } from "@/features/aiHub/AiHubRoute";
import { MemoryBrowserRoute } from "@/features/memory/MemoryBrowserRoute";
import { MemorySettingsRoute } from "@/features/memory/MemorySettingsRoute";
import { WorkstreamListRoute } from "@/features/workstreams/WorkstreamListRoute";
import { WorkstreamDetailRoute } from "@/features/workstreams/WorkstreamDetailRoute";
import { SearchRoute } from "@/features/search/SearchRoute";
import { isSurfaceProvided } from "@momo/core/features/capabilities/serverSurfaces";
import { SurfaceUnavailableRoute } from "@/features/capabilities/SurfaceUnavailable";
import { forgetQuota } from "@momo/core/features/settings/quotaModel";
import { forgetUsage } from "@momo/core/features/settings/usageModel";
import { resetAdeDrawer } from "@/features/ade/adeDrawerStore";
import { WorkRoute } from "@/features/workTab/WorkRoute";
import { WorkItemDetailRoute } from "@/features/workItems/WorkItemDetailRoute";
import { WORK_ITEMS_LEDGER_ENABLED } from "@momo/core/features/workItems/model";
import { OAuthConsentRoute } from "@/features/hostedAgents/OAuthConsentRoute";
import { isOauthConsentPath } from "@/features/hostedAgents/oauthConsentPath";
import { CliConsentRoute } from "@/features/cliLogin/CliConsentRoute";
import { isCliConsentPath } from "@/features/cliLogin/cliConsentPath";
import { restoreSession, type LoginResponse, type Member } from "@momo/core/lib/api";
import { SessionNotice } from "@/app/SessionNotice";
import { rowOf, slotScopedName } from "@momo/core/lib/accountSet";
import { getAccountLedger, hasPersistedSession, getCurrentSlot } from "@/lib/session";
import { clearSessionNotices } from "@/lib/sessionNotice";
import { FirstAgentStage } from "@/features/welcome/FirstAgentStage";
import { OnboardingFlow } from "@/features/welcome/OnboardingFlow";
import { markOnboardingSeenOnThisDevice } from "@/features/welcome/onboardingFlowStore";
import { readFirstAgentCapturePoseFromLocation } from "@/features/welcome/firstAgent";
import { AiConnectReentryRoute } from "@/features/welcome/AiConnectReentryRoute";
import { takeFirstAgentResumeHash } from "@/features/welcome/firstAgentStore";
import {
  decideFirstRunForSession,
  snapshotFirstRun,
  subscribeFirstRun,
} from "@/features/welcome/firstRunGate";

const DESIGN_GALLERY_ENABLED =
  import.meta.env.MODE === "design" ||
  import.meta.env.VITE_DESIGN_GALLERY === "1";

const DesignGalleryPage = DESIGN_GALLERY_ENABLED
  ? lazy(() => import("@/design/Gallery").then((mod) => ({ default: mod.Gallery })))
  : null;

// 작업 공간 격자 하네스(#2773). 갤러리와 같은 문(design 모드)으로만 열린다.
const WorkbenchHarnessPage = DESIGN_GALLERY_ENABLED
  ? lazy(() =>
      import("@/features/workbench/WorkbenchHarness").then((mod) => ({
        default: mod.WorkbenchHarness,
      }))
    )
  : null;

// 로컬 터미널 도크 하네스(#2774). 같은 문(design 모드)으로만 열린다.
const LocalTerminalHarnessPage = DESIGN_GALLERY_ENABLED
  ? lazy(() =>
      import("@/features/workbench/local/LocalTerminalHarness").then((mod) => ({
        default: mod.LocalTerminalHarness,
      }))
    )
  : null;

function DesignGalleryRoute() {
  if (!DesignGalleryPage || !WorkbenchHarnessPage || !LocalTerminalHarnessPage) return null;
  return (
    <>
      <Route
        path="design"
        element={
          <Suspense fallback={<Skeleton ready={false} rows={4} className="p-6" />}>
            <DesignGalleryPage />
          </Suspense>
        }
      />
      <Route
        path="design/workbench"
        element={
          <Suspense fallback={<Skeleton ready={false} rows={4} className="p-6" />}>
            <WorkbenchHarnessPage />
          </Suspense>
        }
      />
      <Route
        path="design/local-terminal"
        element={
          <Suspense fallback={<Skeleton ready={false} rows={4} className="p-6" />}>
            <LocalTerminalHarnessPage />
          </Suspense>
        }
      />
    </>
  );
}

function FirstRunSession({
  session,
  replaceSessionMember,
  children,
}: {
  session: LoginResponse;
  replaceSessionMember: (member: Member) => void;
  children: ReactNode;
}) {
  const [realtime, setRealtime] = useState<RealtimeHandle | null>(null);
  const [connStatus, setConnStatus] = useState<RealtimeStatus>("connecting");
  useEffect(() => {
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
  }, [session.realtimeWebSocketUrl, session.member.id]);

  return (
    <SessionProvider
      value={{
        session,
        workspaceId: session.member.workspaceId,
        realtime,
        connStatus,
        logout: () => undefined,
        replaceSessionMember,
      }}
    >
      {/* 첫 실행 화면의 쓰기 게이트(`useOffline`)도 같은 연결 상태 모델을 읽는다(#5220). 셸과 같은 입력을 넣는 한 벌이다. */}
      <ConnectionProvider>
        <HashRouter useTransitions={false}>{children}</HashRouter>
      </ConnectionProvider>
    </SessionProvider>
  );
}

// HashRouter, not BrowserRouter: the Tauri release build loads the bundle from
// `tauri://localhost` with no server to rewrite deep paths, so the same routes
// have to resolve identically in both runtimes (ADR-0133 "one codebase").
export function App() {
  const { status, session, signIn, signOut, replaceSessionMember } =
    useRestoredSession();
  const workspaceSwitch = useWorkspaceSwitch();
  // 로그인 화면 위 「서버에 닿지 못했어요」의 다시 시도(#5221): 저장된 로그인으로 복원을 한 번 더 시도한다. 회전은 한 번에 하나만
  // 날아간다(`rotationInFlight`)라서 처음 시도가 아직 끝나지 않았어도 같은 요청에 합류한다.
  const retryRestore = useCallback(async () => {
    const restored = await restoreSession();
    if (restored) signIn(restored);
    else if (!hasPersistedSession()) clearSessionNotices({ keepServerSwitch: true });
  }, [signIn]);
  const [firstRunTick, setFirstRunTick] = useState(0);
  // GitHub 에서 돌아온 주소의 단어(`?githubApp=`·`?githubInstall=`)는 첫 렌더에 한 번만 읽어 붙든다.
  // 로그인 안 된 브라우저의 착지가 읽은 뒤 주소에서 지우기 때문이다(#4220). 로그인된 브라우저는 이
  // 값을 쓰지 않고 `GithubReturnLanding` 이 주소를 직접 읽는다: 웹 동작은 그대로다. 세션이 한 번이라도
  // 서면 붙든 단어를 버린다: 그 단어는 이미 GitHub 알림 화면의 것이고, 나중에 로그아웃해도 이 착지가
  // 다시 서면 안 된다.
  const [publicGithubReturn, setPublicGithubReturn] = useState(() => githubReturnFromSearch(window.location.search));
  useSyncExternalStore(subscribeFirstRun, snapshotFirstRun, snapshotFirstRun);
  useSyncExternalStore(
    subscribeOwnerOnboarding,
    ownerOnboardingShouldMount,
    ownerOnboardingShouldMount
  );

  const capturePose = readFirstAgentCapturePoseFromLocation();
  // 시드 이름·@demo 그대로인 소유자는 S1을 다시 받는다(#3696).
  useSeedWorkspaceRejudge(session?.member ?? null);
  const firstRun = session
    ? decideFirstRunForSession({
        workspaceId: session.member.workspaceId,
      })
    : null;

  useEffect(() => {
    const onHash = () => setFirstRunTick((n) => n + 1);
    window.addEventListener("hashchange", onHash);
    // 뒤로 가기로 재진입 주소(#/ai-connect)에 돌아오는 경우도 받는다(#2870).
    window.addEventListener("popstate", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
  }, []);

  // Above the signed-in/anonymous split on purpose (MOMO-606): someone stuck on
  // the connect screen is the reader most likely to need the build that fixes
  // why they are stuck. No-op in a browser tab. The automatic restart after an
  // install waits for local work on this Mac to end (#5661): `localWorkSource`.
  useEffect(() => startUpdateWatch({ localWork: localWorkSource }), []);

  useEffect(() => {
    if (session && isClaimPath(window.location.pathname)) {
      window.history.replaceState(null, "", "/");
    }
  }, [session]);

  useEffect(() => {
    if (session) setPublicGithubReturn(null);
  }, [session]);

  // 온보딩이 넘긴 첫 대화 주소는 앱이 처음 설 때 쓴다(#6725). 가입 직후에는 그때 게이트가
  // 「킥오프 홀드」라서(킥오프가 그 채널에서 돈다) 「앱」만 기다리지 않는다.
  useEffect(() => {
    if (firstRun === null || firstRun === "first-agent") return;
    const resumeHash = takeFirstAgentResumeHash();
    if (resumeHash) window.location.hash = resumeHash;
  }, [firstRun, firstRunTick]);

  // 이미 들어와 있던 세션이 앱을 열면 이 기기에 「본 것」 표지를 남긴다(#6725). 앱만 새 판으로
  // 바뀐 사람이 나중에 다시 로그인해도 온보딩이 서지 않게. 온보딩이 서 있는 동안에는 찍지
  // 않는다(그때는 온보딩이 끝날 때 찍는다). 이 표지는 게이트가 읽지 않는다.
  const shellShown =
    session !== null &&
    status === "signed-in" &&
    workspaceSwitch.phase === "idle" &&
    capturePose === null &&
    firstRun !== null &&
    firstRun !== "first-agent" &&
    !ownerOnboardingShouldMount();
  useEffect(() => {
    if (shellShown) markOnboardingSeenOnThisDevice();
  }, [shellShown]);

  // GitHub 앱 만들기의 브라우저 쪽 문(#4220)도 HashRouter 밖의 실경로다. 데스크탑이 시스템 브라우저로
  // 여는 `/github/handoff#<payload>` 는 세션과 무관한 공개 페이지라서 복원을 기다리지도, 로그인을
  // 요구하지도 않는다(handoff.ts).
  if (isGithubHandoffPath(window.location.pathname)) {
    return <GithubHandoffPage />;
  }

  // OAuth resource-owner consent 는 HashRouter 밖의 실경로다(#1369). provider
  // 리다이렉트가 `/oauth/consent?request=...` 로 떨어뜨리는데, 그 쿼리는 해시가
  // 아니라 진짜 쿼리 문자열에 있어 `<Routes>` 가 잡지 못한다(oauthConsentPath.ts).
  // 그래서 세션 게이트보다 먼저 여기서 갈라진다: 이 화면은 자기 로딩/로그인/본문을
  // 직접 든다.
  if (isOauthConsentPath(window.location.pathname)) {
    return (
      <OAuthConsentRoute status={status} session={session} onLoggedIn={signIn} />
    );
  }

  // oort CLI 브라우저 로그인 동의(#4700)도 같은 이유로 HashRouter 밖의 실경로다:
  // 서버의 authorize 가 `/oauth/cli?request=...` 로 넘긴다(cliConsentPath.ts).
  if (isCliConsentPath(window.location.pathname)) {
    return <CliConsentRoute status={status} session={session} onLoggedIn={signIn} />;
  }

  if (workspaceSwitch.phase === "switching") {
    // ADR-0227 D4 ② · Acceptance #4: 전환이 시작되는 첫 프레임부터 앞 워크스페이스의
    // 대화·초안·이름을 화면과 DOM에서 즉시 비우고 뼈대를 보여 준다.
    return (
      <WorkspaceSwitchingScreen
        targetSlot={workspaceSwitch.targetSlot}
        targetLabel={workspaceSwitch.targetLabel}
        slow={workspaceSwitch.slow}
        onReturnPrevious={cancelSlowWorkspaceSwitch}
      />
    );
  }

  if (workspaceSwitch.phase === "reauth") {
    // ADR-0227 D7 · D8: 만료(reauth) 타일의 「다시 로그인」은 기존 로그인 화면(ConnectPage)으로
    // 연결해 계정 더하기(addAccount) 흐름으로 그 칸을 복구한다. 지금 계정은 성공 전까지 그대로다(I-8).
    return (
      <ConnectPage
        onLoggedIn={signIn}
        reauth={{
          serverBase: workspaceSwitch.serverBase,
          workspaceId: workspaceSwitch.workspaceId,
          workspaceName: rowOf(getAccountLedger(), workspaceSwitch.targetSlot)?.workspaceName,
          onCancel: cancelWorkspaceReauth,
          onCompleted: completeWorkspaceReauth,
        }}
      />
    );
  }

  if (status === "restoring") {
    // Height-preserving bars with the oort loader laid over them (#3961); the
    // reasoning, and why the old "not a spinner or a splash" no longer holds, is
    // in RestoringScreen.
    return <RestoringScreen />;
  }

  if (isClaimPath(window.location.pathname) && !session) {
    return <ClaimPage onLoggedIn={signIn} />;
  }

  if (!session) {
    // GitHub 에서 돌아왔는데 이 브라우저는 로그인돼 있지 않다(데스크탑이 시작한 일이 시스템 브라우저에서
    // 끝난 경우, #4220). 로그인 화면 대신 결과 한 문장과 「oort 앱으로 돌아가세요」를 말한다.
    if (publicGithubReturn !== null) {
      return <GithubPublicReturn returned={publicGithubReturn} />;
    }
    // `#/design` 은 세션 없이 열려야 한다. ConnectPage 는 react-router 를
    // import 하지 않아, 이 HashRouter 는 오늘 로그인 화면과 같다.
    // gallery.test.tsx 가 src/features/auth 의 react-router import 0건을 잰다.
    if (DESIGN_GALLERY_ENABLED) {
      return (
        <HashRouter useTransitions={false}>
          <Routes>
            {DesignGalleryRoute()}
            <Route path="*" element={<ConnectPage onLoggedIn={signIn} />} />
          </Routes>
        </HashRouter>
      );
    }
    return <ConnectPage onLoggedIn={signIn} sessionNotice={<SessionNotice onRetryRestore={retryRestore} />} />;
  }

  // 들어온 뒤의 온보딩(단계 목록)이 앱보다 앞에 선다(#6725). 앱은 그 다음에 처음 보이고,
  // ADR-0181 킥오프는 그때 웰컴 채널에서 돈다. The phone link is not a stage:
  // it is a card in the first-conversation channel (#2818, ADR-0193 D7).
  const bumpFirstRun = () => setFirstRunTick((n) => n + 1);

  if (ownerOnboardingShouldMount()) {
    return (
      <OwnerOnboarding
        session={session}
        replaceSessionMember={replaceSessionMember}
        onFinished={() => {
          finishOwnerOnboardingInvite();
          bumpFirstRun();
        }}
      />
    );
  }

  // AI·에이전트 화면에서 다시 연 AI 연결(#2870)은 여기서 갈라지지
  // 않는다. 셸 안의 라우트(`ai-connect`)라 셸이 내려가지 않는다(#2893).
  if (capturePose !== null || firstRun === "first-agent") {
    return (
      <FirstRunSession
        session={session}
        replaceSessionMember={replaceSessionMember}
      >
        {firstRun === "first-agent" ? (
          <OnboardingFlow onLeave={bumpFirstRun} />
        ) : (
          // 캡처 자세(design 모드)만: 흐름을 지나지 않고 장 하나를 그대로 세운다. 멈춘 장도 쓰지 않는다.
          <FirstAgentStage onContinue={bumpFirstRun} mode="onboarding" />
        )}
      </FirstRunSession>
    );
  }

  return (
    <HashRouter useTransitions={false}>
      {/* GitHub 에서 돌아오는 문(#3955): 주소의 단어 하나를 꺼내 GitHub 알림 화면으로 보낸다. */}
      <GithubReturnLanding />
      <Routes>
        {/* 라우트 실패는 AppShell 안쪽 경계가 받는다. 여기까지 올라온 것은 셸
         * 자체가 서지 못한 경우뿐이라 사이드바도 설정도 남지 않는다. 그래서 이
         * 폴백의 행동은 새로고침이 아니라 입력을 바꾸는 것이어야 한다 — 같은
         * 주소로 다시 열면 방금 무너진 그 상태로 돌아올 뿐이고, 서버를 다시 고를
         * 길은 연결 화면에만 있다. */}
        <Route
          element={
            <RenderErrorBoundary
              title="oort를 열지 못했습니다"
              // 이 행동은 화면 이동이 아니라 로그아웃이다(서버 refresh token
              // 폐기 + 캐시 비우기). 그렇게 말하지 않으면 사용자는 돌아왔을 때
              // 왜 다시 로그인해야 하는지 모른다.
              message="이 서버에서 받은 내용을 읽지 못했습니다. 로그아웃하면 연결 화면에서 서버 주소를 다시 고를 수 있습니다."
              retryLabel="로그아웃하고 연결 화면 열기"
              onRetry={() => {
                // The cache that goes is the leaving account's (ADR-0227 D5).
                const leaving = currentQueryClient();
                const leavingKey = slotScopedName(session.member.workspaceId, getCurrentSlot());
                signOut();
                leaving.clear();
                forgetUsage(leavingKey);
                forgetQuota(leavingKey);
                resetAdeDrawer();
              }}
            >
              <AppShell
                session={session}
                replaceSessionMember={replaceSessionMember}
                onLogout={(options) => {
                  // Cached workspace data belongs to the session that is ending,
                  // so it goes with it: no roster, channel or read-state row from
                  // the previous member survives into the next login.
                  const leaving = currentQueryClient();
                  const leavingKey = slotScopedName(session.member.workspaceId, getCurrentSlot());
                  signOut(options);
                  leaving.clear();
                  // The 사용량 fallbacks live outside the query cache (they have
                  // to outlive the failing query), so they are cleared by hand
                  // here: the cost ledger and the provider quota gauges alike.
                  forgetUsage(leavingKey);
                  forgetQuota(leavingKey);
                  // 관제 서랍의 열림 상태도 모듈 스코프라 세션보다 오래 산다
                  // (design-review ADE 2단계 M1). 열어 둔 채 로그아웃하면 다음
                  // 사람이 로그인하자마자 라우트가 inert인 채 덮여 있는 화면을
                  // 받는다 — 자기가 열지 않은 서랍에.
                  resetAdeDrawer();
                }}
              />
            </RenderErrorBoundary>
          }
        >
          {/* `/` 와 `/c/:channelId` 는 같은 라우트 컴포넌트(`ChannelRoute`)를 쓴다(#6377):
              로그인 직후 `/` 로 첫 채널이 선 상태에서 같은 채널을 눌러 `/c/:channelId` 로 옮길 때
              라우트 컴포넌트가 바뀌어 `ChatShell` 이 언마운트·재마운트되고 글·반응·고정을 한 번 더 읽는 일을 막는다. */}
          <Route index element={<ChannelRoute />} />
          <Route path="c/:channelId" element={<ChannelRoute />} />
          <Route path="inbox" element={<InboxRoute />} />
          <Route path="drafts" element={<DraftsRoute />} />
          <Route path="scheduled" element={<ScheduledRoute />} />
          <Route path="activity" element={<ActivityRoute />} />
          <Route path="directory" element={<DirectoryRoute />} />
          <Route path="agents" element={<AgentHubRoute />} />
          {/* AI 허브(AIH-3, #3393). `ai-connect`는 이웃 세그먼트라 겹치지 않는다. */}
          <Route path="ai/*" element={<AiHubRoute />} />
          {/* 기억 브라우저(ADR-0196 D12 V4, #3170). 주소가 기억 하나를 가리켜야 해서
              (제안 카드의 「기억 보기」) 설정의 한 절이 아니라 자기 라우트다. 서버가
              팀 기억을 싣지 않아도 주소는 남겨 두고 이유를 말한다. */}
          <Route
            path="memory"
            element={
              isSurfaceProvided("teamMemory") ? (
                <MemoryBrowserRoute />
              ) : (
                <SurfaceUnavailableRoute surface="teamMemory" />
              )
            }
          />
          <Route
            path="memory/settings"
            element={
              isSurfaceProvided("teamMemory") ? (
                <MemorySettingsRoute />
              ) : (
                <SurfaceUnavailableRoute surface="teamMemory" />
              )
            }
          />
          {/* 「내 작업」·「팀 작업」·작업 콘솔이 한 라우트를 나눠 쓴다(#2854). 콘솔은
              WorkRoute 안에서 여전히 SurfaceRoute(#2780) 뒤에 선다. */}
          <Route path="work" element={<WorkRoute />} />
          {/* 업무 상세(#7270). 서버 몫이 착륙해 기능 표시가 켜질 때만 주소가 선다. */}
          {WORK_ITEMS_LEDGER_ENABLED && <Route path="work/:number" element={<WorkItemDetailRoute />} />}
          {/* 메시지 검색 (goal B12 H5). 서버가 이미 싣고 있는 경로 위에 선다. */}
          <Route
            path="search"
            element={
              isSurfaceProvided("messageSearch") ? (
                <SearchRoute />
              ) : (
                <SurfaceUnavailableRoute surface="messageSearch" />
              )
            }
          />
          {/* 작업 흐름 (MOMO-677). Two routes, not a pane inside one channel:
              the detail has to be linkable on its own, because handing a
              stopped goal to someone else is the entire point of the surface
              and "여기 좀 이어받아 줘" travels as a URL.

              라우트는 **남긴다**(goal B12). 이 서버가 작업 흐름을 싣지 않아도
              그 주소를 북마크했거나 링크로 받은 사람은 존재하고, 그 사람을 `/`로
              튕겨내면 화면은 아무 말도 하지 않은 채 다른 곳에 데려다 놓는다.
              주소는 그대로 열리고, 열린 자리에서 못 하는 이유를 말한다. */}
          <Route
            path="workstreams"
            element={
              isSurfaceProvided("workstreams") ? (
                <WorkstreamListRoute />
              ) : (
                <SurfaceUnavailableRoute surface="workstreams" />
              )
            }
          />
          <Route
            path="workstreams/:workstreamId"
            element={
              isSurfaceProvided("workstreams") ? (
                <WorkstreamDetailRoute />
              ) : (
                <SurfaceUnavailableRoute surface="workstreams" />
              )
            }
          />
          <Route path="settings" element={<SettingsRoute />} />
          {/* AI 연결 재진입(#2870). 셸 안의 라우트라 열고 닫아도 셸이 다시
              마운트되지 않는다(#2893). 화면은 전면 층으로 포털된다. */}
          <Route path="ai-connect" element={<AiConnectReentryRoute />} />
          {DesignGalleryRoute()}
          <Route path="*" element={<Navigate to="/" replace />} />
        </Route>
      </Routes>
    </HashRouter>
  );
}
