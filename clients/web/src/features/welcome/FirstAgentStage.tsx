import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import {
  AppWindow,
  ArrowLeft,
  Laptop,
  Lock,
  RefreshCw,
  ServerOff,
  ShieldAlert,
  SquareTerminal,
} from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { HostToolLogin } from "@momo/core/features/auth/callReadiness";
import {
  INSTALL_ONLY_TOOL_IDS,
  LOCAL_HARNESS_IDS,
  LOCAL_TOOL_NAME,
  type LocalHarnessId,
  type LocalToolProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  PERSONAL_AGENT_KEYS,
  PERSONAL_HARNESS_WIRE,
} from "@momo/core/features/ai/harnessCard";
import {
  INSTALL_ONLY_STATUS_KEYS,
  INSTALL_ONLY_TOOL_SPECS,
  MY_TOOLS_INSTALL_ONLY_COMMON_KEYS,
  MY_TOOLS_RESCAN_KEYS,
  installOnlyToolView,
} from "@momo/core/features/ai/localTools";
import { firstMentionDraft } from "@momo/core/features/hostedAgents/firstMention";
import {
  HARNESS_INSTALL_URL,
  HARNESS_LABEL,
} from "@momo/core/features/onboarding/aiConnect";
import { defaultAgentHandle } from "@momo/core/features/onboarding/subscriptionRegister";
import { onboardingDots } from "@momo/core/features/onboarding/guide";
import {
  LOCAL_AGENT_STAGE_KEYS,
  installOnlyChipTone,
  localAgentHarnessRow,
  localAgentRowActionAria,
  memberCanConnectPersonalAgent,
  resolveLocalAgentStageView,
  type LocalAgentStageView,
} from "@momo/core/features/onboarding/localAgentStage";
import { fetchWorkspace, resolveServerBaseUrl } from "@momo/core/features/settings/api";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import { useSession } from "@/app/session";
import { titlebarDragProps } from "@/app/sidebarPane";
import { Button } from "@/design/ui/button";
import { Card } from "@/design/ui/card";
import {
  createPersonalAgentPort,
  type PersonalAgentPort,
} from "@/features/aiHub/tools/personalAgentPort";
import {
  useLocalToolsWatch,
  type LocalToolsWatchFixture,
} from "@/features/aiHub/tools/useLocalToolsWatch";
import { OnboardingSlideTransition } from "@/features/auth/OnboardingSlideTransition";
import { seedComposerText } from "@/features/chat/draftStore";
import { InlineBanner } from "@/features/common/States";
import { OnboardingDots } from "@/features/onboarding/guide/OnboardingDots";
import { OnboardingFrame } from "@/features/onboarding/guide/OnboardingFrame";
import {
  memberFor,
  rosterQueryKey,
  useDirectory,
  workspaceIdentityKey,
} from "@/features/workspace/useWorkspace";
import { loadBrowserMirror } from "@/features/workbench/local/localSessions";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { desktopPty, detectLocalHarnesses, isDesktop, openExternalUrl } from "@/lib/tauri";
import { AgentConnectView, type ToolLink } from "./AgentConnectView";
import { CONNECT_TOOL_NAME } from "./connectToolName";
import {
  aiConnectReturnHash,
  leaveAiConnectReentry,
  type AiConnectReentryFrom,
} from "./aiConnectReentry";
import {
  FIRST_AGENT_HEADING_ID,
  readFirstAgentCapturePoseFromLocation,
  type FirstAgentCapturePose,
} from "./firstAgent";
import {
  markFirstAgentFocusTarget,
  setFirstAgentResumeHash,
  writeFirstAgentMarker,
} from "./firstAgentStore";
import { createConnectRun, enablePersonalAgent, type ConnectRunDeps } from "./harnessLogin/connectRun";
import { createLoginController } from "./harnessLogin/loginController";
import {
  HarnessLoginDialog,
  type HarnessLoginFixture,
} from "./harnessLogin/HarnessLoginDialog";
import {
  useOnboardingCallReadiness,
  useOnboardingOffline,
} from "./useOnboardingCallReadiness";
import { OnboardingReadinessCard } from "./OnboardingReadinessCard";
import { useOnboardingFlowSlot } from "./onboardingFlowSlot";
import { PersonalAgentAliasDialog } from "./PersonalAgentAliasDialog";
import { useWelcomeChannelId, welcomeChannelHash } from "./useWelcomeChannel";

// Reading this as: onboarding (첫 실행 「내 컴퓨터의 에이전트」, #6616 · 시안 12 L1 ·
// ADR-0228 로2) for internal team users on web+Tauri, density 6/10, motion 1/10.
//
// 팀 AI 연결(공간 주인의 `TeamAiStage`)과 완전히 분리해 운영자 · 초대받은 멤버 누구나
// 이 컴퓨터의 도구 넷(`claude` · `codex` · `grok` · `antigravity`)을 확인하고, 앞 둘은
// 공식 로그인 창과 별칭 등록 창을 거쳐 개인 에이전트로 연결한다.
//
// - 관리자 전용 API(`hosted-agent-connections` · `provider/link`) 호출 0건.
// - 뒤 두 도구(`grok` · `antigravity`)는 설치 여부만 확인하고 로그인 명령 · 로그인 단추 0.
// - 도구를 찾기만 해서는 멤버를 만들지 않고, 별칭 등록을 확인한 뒤에만 1 늘어난다.
// - 들어온 뒤 온보딩의 틀 안(#8091)에서는 창 대신 `AgentConnectView`가 선다: 고른 도구를 「계속」 한 번으로
//   차례로 잇고, 로그인은 오른쪽에 떠 있는 진짜 터미널에서 돈다. 질의 · 판정 · 등록 길은 이 파일의 것을 함께 쓴다.
// - 브라우저 · 막아 둔 서버 · 권한 부족 · 설치 0개 네 경우를 서로 다른 표식으로 가른다.

function captureFixture(pose: FirstAgentCapturePose | null): {
  view?: LocalAgentStageView;
  watch?: LocalToolsWatchFixture;
  login?: HarnessLoginFixture | null;
} | null {
  if (pose === null) return null;
  const twoFound: LocalToolProbe[] = [
    { id: "claude", installed: true, auth: "needs_login" },
    { id: "codex", installed: true, auth: "logged_in" },
    { id: "grok", installed: false, auth: "unknown" },
    { id: "antigravity", installed: false, auth: "unknown" },
  ];
  const zeroFound: LocalToolProbe[] = [
    { id: "claude", installed: false, auth: "unknown" },
    { id: "codex", installed: false, auth: "unknown" },
    { id: "grok", installed: false, auth: "unknown" },
    { id: "antigravity", installed: false, auth: "unknown" },
  ];
  switch (pose) {
    case "web":
      return { view: "browser" };
    case "server-off":
    case "sub-unavailable":
      return { view: "server-blocked" };
    case "non-admin":
      return { view: "forbidden" };
    case "sub-install":
      return { view: "empty", watch: { probes: zeroFound } };
    case "sub-probing":
      return { view: "tools", watch: { probes: null } };
    case "login-waiting":
      return {
        view: "tools",
        watch: { probes: twoFound },
        login: { status: { phase: "waiting" } },
      };
    case "login-connected":
      return {
        view: "tools",
        watch: { probes: twoFound },
        login: { status: { phase: "connected" } },
      };
    case "login-failed":
      return {
        view: "tools",
        watch: { probes: twoFound },
        login: { status: { phase: "failed", reason: "timeout" } },
      };
    default:
      return { view: "tools", watch: { probes: twoFound } };
  }
}

export function FirstAgentStage({
  onContinue,
  onSkip,
  mode = "onboarding",
  reentryFrom = "agents",
  port: portOverride,
}: {
  onContinue: () => void;
  /** 「지금은 건너뛰기」를 따로 받는 자리(#6725, 온보딩 단계 목록). 없으면 `onContinue`가 받는다. */
  onSkip?: () => void;
  /**
   * `reentry`(#2870 · #6616): 건너뛴 뒤 ⌘K · 에이전트 화면에서 다시 연 같은 단계.
   * first-run 표지를 쓰지 않고, 진행 점 대신 [뒤로]를 두고, 닫으면 출발지로 돌아간다.
   */
  mode?: "onboarding" | "reentry";
  reentryFrom?: AiConnectReentryFrom;
  /** 시험이 개인 에이전트 포트를 주입하는 자리. 없으면 워크스페이스 기본 포트를 쓴다. */
  port?: PersonalAgentPort;
}) {
  const reentry = mode === "reentry";
  // 들어온 뒤 온보딩 틀 안(#6816): 머리 줄 · 진행 점 · 「건너뛰기」 · 「계속」을 틀이 그린다.
  // 이 장은 그 단추가 눌렸을 때 돌 자기 손만 틀에 맡긴다(같은 단추가 두 벌 서지 않게).
  const flowSlot = useOnboardingFlowSlot();
  const framed = flowSlot !== null && !reentry;
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const queryClient = useQueryClient();
  const offline = useOnboardingOffline();
  const desktop = isDesktop();
  const pose = readFirstAgentCapturePoseFromLocation();
  const capture = captureFixture(pose);

  const [serverRefused, setServerRefused] = useState(false);
  const [forbiddenRefused, setForbiddenRefused] = useState(false);
  const [loginFor, setLoginFor] = useState<LocalHarnessId | null>(() =>
    capture?.login ? "claude" : null
  );
  const [aliasFor, setAliasFor] = useState<LocalHarnessId | null>(null);
  const [activeReadinessHarness, setActiveReadinessHarness] = useState<LocalHarnessId | null>(null);
  const [folderWaitStartedAt, setFolderWaitStartedAt] = useState<number | null>(null);
  const [guideOpenFailed, setGuideOpenFailed] = useState(false);

  const headingRef = useRef<HTMLHeadingElement>(null);
  const rowRefs = useRef<Partial<Record<LocalHarnessId, HTMLLIElement | null>>>({});
  const actionRefs = useRef<Partial<Record<LocalHarnessId, HTMLButtonElement | null>>>({});
  const continueButtonRef = useRef<HTMLButtonElement>(null);
  const aliasReturnRef = useRef<
    | { kind: "opener"; harness: LocalHarnessId; element: HTMLButtonElement | null }
    | { kind: "connected"; harness: LocalHarnessId }
    | null
  >(null);

  const { directory } = useDirectory(workspaceId);
  const self = memberFor(directory, session.member.id);
  const canConnectPersonal = memberCanConnectPersonalAgent(self ?? session.member);
  const isAdmin = self?.role === "owner" || self?.role === "admin";

  const workspace = useQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
    enabled: pose === null && desktop,
  });

  const workspaceBlocked =
    workspace.data !== undefined && workspace.data.subscriptionAgentsEnabled === false;

  const port = useMemo(
    () => portOverride ?? createPersonalAgentPort(workspaceId),
    [portOverride, workspaceId]
  );
  const personalKey = useMemo(
    () => ["ai", "personal-agents", workspaceId] as const,
    [workspaceId]
  );
  const personal = useQuery({
    queryKey: personalKey,
    queryFn: () => port.list(),
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
    enabled: pose === null && desktop && !workspaceBlocked && canConnectPersonal && !serverRefused,
  });

  const serverBlocked =
    serverRefused || workspaceBlocked || personal.data?.state === "unavailable";
  const personalForbidden = forbiddenRefused || personal.data?.state === "forbidden";
  const canScanTools =
    pose === null && desktop && !serverBlocked && canConnectPersonal && !personalForbidden;

  const watch = useLocalToolsWatch({
    enabled: canScanTools,
    fixture: capture?.watch ?? null,
  });
  const forceRescanTools = watch.forceRescanAll;

  const handleExternalRecheck = useCallback(() => {
    void queryClient.cancelQueries({ queryKey: personalKey }, { silent: true, revert: false });
    return Promise.all([
      forceRescanTools(),
      queryClient.invalidateQueries({ queryKey: personalKey }),
    ]).then(() => undefined);
  }, [forceRescanTools, personalKey, queryClient]);

  const [pollingHosts, setPollingHosts] = useState(false);
  const [cardHasPrimaryAction, setCardHasPrimaryAction] = useState(false);
  const readinessState = useOnboardingCallReadiness({
    workspaceId,
    selfId: session.member.id,
    desktop,
    enabled: canScanTools,
    isAdmin,
    pollingHosts,
    offline,
    onRecheck: handleExternalRecheck,
  });

  const view: LocalAgentStageView =
    capture?.view ??
    resolveLocalAgentStageView({
      isDesktop: desktop,
      canConnectPersonal,
      personalForbidden,
      serverBlocked,
      probes: watch.probes,
      scanning: watch.scanning,
    });

  const prevViewRef = useRef(view);
  useEffect(() => {
    if (prevViewRef.current === view) return;
    prevViewRef.current = view;
    headingRef.current?.focus();
  }, [view]);

  const prevAliasForRef = useRef<LocalHarnessId | null>(aliasFor);
  useEffect(() => {
    const prev = prevAliasForRef.current;
    prevAliasForRef.current = aliasFor;
    if (prev === null || aliasFor !== null) return;
    const intent = aliasReturnRef.current;
    aliasReturnRef.current = null;
    if (intent === null) return;
    if (intent.kind === "connected") {
      const row = rowRefs.current[intent.harness];
      if (row?.isConnected) {
        row.focus();
      } else if (continueButtonRef.current) {
        continueButtonRef.current.focus();
      } else {
        flowSlot?.focusPrimary();
      }
      return;
    }
    const opener = intent.element?.isConnected
      ? intent.element
      : actionRefs.current[intent.harness];
    if (opener?.isConnected) {
      opener.focus();
    }
  }, [aliasFor, flowSlot]);

  const welcomeChannelId = useWelcomeChannelId(workspaceId);

  const dots =
    reentry || self == null
      ? null
      : onboardingDots(self.role === "owner" ? "claim" : "invite", "ai-connect");

  const closeLogin = useCallback(() => setLoginFor(null), []);
  const closeAlias = useCallback(() => setAliasFor(null), []);

  const personalAgents = useMemo(
    () => (personal.data?.state === "ok" && !personal.isError ? personal.data.agents : []),
    [personal.data, personal.isError]
  );

  // MA9 High 4: 서버 목록에서 켜진(`enabled: true`) 별칭을 직접 확인한 경우에만 연결 별칭으로 인정한다.
  // 별칭 생성 직후 서버가 빈 목록을 돌려주면 로컬 별칭을 살려 두지 않는다.
  const connectedHandleFor = (harness: LocalHarnessId): string | null => {
    if (personal.isError || personal.data?.state !== "ok") return null;
    const wire = PERSONAL_HARNESS_WIRE[harness];
    const fromServer = personalAgents.find((agent) => agent.harness === wire);
    return fromServer?.enabled ? fromServer.handle : null;
  };

  const localToolLoginFor = (harness: LocalHarnessId): HostToolLogin => {
    const pill = watch.pill(harness);
    if (pill === "ready") return "logged_in";
    if (pill === "login" || pill === "install") return "login_required";
    return "unknown";
  };

  const personalPending =
    offline || readinessState.offlineOrRechecking || personal.isFetching || personal.isPaused;

  const readinessForHarness = (harness: LocalHarnessId) => {
    const base = readinessState.readinessFor(harness, {
      localToolLogin: localToolLoginFor(harness),
    });
    if (!personalPending || !base.progress.ready) return base;
    return {
      readiness: { ...base.readiness, ready: false },
      progress: {
        ...base.progress,
        ready: false,
        remainingCount: Math.max(1, base.progress.remainingCount),
      },
    };
  };

  const handleAliasConnected = useCallback(
    (harness: LocalHarnessId) => {
      aliasReturnRef.current = { kind: "connected", harness };
      setActiveReadinessHarness(harness);
      void queryClient.invalidateQueries({ queryKey: personalKey });
      void queryClient.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
      void readinessState.recheckAll();
    },
    [personalKey, queryClient, readinessState, workspaceId]
  );

  // 틀 안의 연결(#8091). 순서는 `connectRun`이 들고, 손(셸 상태 명령 · 로그인 칸 · 별칭 · 다시 읽기)은
  // 이 장이 이미 쓰던 것을 넘긴다. 순서는 한 번만 만들고 손은 늘 지금 것을 부른다.
  const memberHandle = session.member.handle;
  const connectDeps: ConnectRunDeps = {
    detect: detectLocalHarnesses,
    createLogin: (harness) =>
      createLoginController(harness, "browser", {
        pty: desktopPty,
        loadMirror: loadBrowserMirror,
        detect: detectLocalHarnesses,
      }),
    isEnabled: async (harness) => {
      const listed = await port.list();
      const wire = PERSONAL_HARNESS_WIRE[harness];
      return listed.state === "ok" && listed.agents.some((agent) => agent.harness === wire && agent.enabled);
    },
    enable: async (harness) => {
      try {
        return await enablePersonalAgent(port, harness, defaultAgentHandle(harness, memberHandle));
      } finally {
        // 멈춘 뒤에 늦게 켜졌어도 목록은 서버의 것을 보인다.
        void queryClient.invalidateQueries({ queryKey: personalKey });
        void queryClient.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
      }
    },
    settle: () => readinessState.recheckAll(),
    pinSession: () => {
      const stamp = sessionStamp();
      const server = resolveServerBaseUrl();
      return () => isCurrentSession(stamp) && resolveServerBaseUrl() === server;
    },
    onStopped: (reason) => {
      if (reason === "server-blocked") setServerRefused(true);
      else setForbiddenRefused(true);
    },
  };
  const connectDepsRef = useRef(connectDeps);
  connectDepsRef.current = connectDeps;
  const [connectRun] = useState(() =>
    createConnectRun({
      detect: () => connectDepsRef.current.detect(),
      createLogin: (harness) => connectDepsRef.current.createLogin(harness),
      isEnabled: (harness) => connectDepsRef.current.isEnabled(harness),
      enable: (harness) => connectDepsRef.current.enable(harness),
      settle: (harness) => connectDepsRef.current.settle(harness),
      pinSession: () => connectDepsRef.current.pinSession(),
      onStopped: (reason) => connectDepsRef.current.onStopped(reason),
    })
  );
  // 장을 떠나거나 계정 · 공간이 바뀌면 로그인 칸을 끝낸다.
  useEffect(() => () => connectRun.cancel(), [connectRun, session.member.id, workspaceId]);
  const runState = useSyncExternalStore(connectRun.subscribe, connectRun.getState, connectRun.getState);
  const codexStep = runState.steps.codex;
  const dedicatedLogin = codexStep?.kind === "login" ? codexStep.controller : null;
  const openCodexLogin = () => {
    if (connectRun.getState().active || offline || connectedHandleFor("codex") === null ||
        readinessForHarness("codex").progress.currentStep !== "tool_login") return;
    const workHostCodex = readinessState.beginCodexLogin?.();
    if (!workHostCodex) return;
    connectRun.loginCodex(createLoginController("codex", "browser", {
      pty: desktopPty,
      loadMirror: loadBrowserMirror,
      detect: detectLocalHarnesses,
      workHostCodex,
    }));
  };
  const [connectHasPrimary, setConnectHasPrimary] = useState(false);

  const handleOpenGuide = useCallback(async (url: string) => {
    setGuideOpenFailed(false);
    const opened = await openExternalUrl(url);
    if (!opened) setGuideOpenFailed(true);
  }, []);

  const closeReentry = useCallback(() => {
    leaveAiConnectReentry(aiConnectReturnHash(reentryFrom));
    onContinue();
  }, [onContinue, reentryFrom]);

  const handleSkip = useCallback(() => {
    if (reentry) {
      closeReentry();
      return;
    }
    setFirstAgentResumeHash(welcomeChannelHash(welcomeChannelId));
    writeFirstAgentMarker(workspaceId, "skipped");
    (onSkip ?? onContinue)();
  }, [closeReentry, onContinue, onSkip, reentry, welcomeChannelId, workspaceId]);

  const serverSeedHandle = useMemo(() => {
    if (activeReadinessHarness !== null) {
      const wire = PERSONAL_HARNESS_WIRE[activeReadinessHarness];
      const active = personalAgents.find((agent) => agent.harness === wire && agent.enabled);
      if (active && active.handle !== "") return active.handle;
    }
    const anyEnabled = personalAgents.find((agent) => agent.enabled && agent.handle !== "");
    return anyEnabled?.handle ?? null;
  }, [activeReadinessHarness, personalAgents]);

  const handleContinue = useCallback(() => {
    if (reentry) {
      closeReentry();
      return;
    }
    if (welcomeChannelId !== "" && serverSeedHandle !== null) {
      seedComposerText(workspaceId, welcomeChannelId, firstMentionDraft(serverSeedHandle));
      markFirstAgentFocusTarget();
    }
    setFirstAgentResumeHash(welcomeChannelHash(welcomeChannelId));
    writeFirstAgentMarker(workspaceId, "done");
    onContinue();
  }, [closeReentry, onContinue, reentry, serverSeedHandle, welcomeChannelId, workspaceId]);

  // 도구를 잇는 화면은 틀의 단추를 스스로 맡는다(`AgentConnectView`). 나머지 네 경우는 이 장이 맡는다.
  const connects = framed && (view === "tools" || view === "empty");

  // AgentConnectView handles this in the frame. The reopened screen uses
  // the same controller inside the existing dialog.
  useEffect(() => {
    if (connects || !dedicatedLogin) return;
    const onReturn = () => {
      if (document.visibilityState !== "hidden") connectRun.returned();
    };
    window.addEventListener("focus", onReturn);
    document.addEventListener("visibilitychange", onReturn);
    return () => {
      window.removeEventListener("focus", onReturn);
      document.removeEventListener("visibilitychange", onReturn);
    };
  }, [connects, dedicatedLogin, connectRun]);

  // 틀 안이면 틀의 「계속」 · 「지금은 건너뛰기」가 이 장의 손을 부른다(#6816).
  useEffect(() => {
    if (!framed || connects || flowSlot === null) return;
    flowSlot.setStepActions({ primary: handleContinue, skip: handleSkip });
    return () => flowSlot.setStepActions(null);
  }, [connects, flowSlot, framed, handleContinue, handleSkip]);

  // 끝 장의 「연결됨 · @이름」 칩은 남은 걸음이 0개(ready === true)이고 도구 로그인이 유효한
  // 개인 에이전트만 보고하며, 준비가 풀리면 즉시 null을 알려 끝 장에서도 내린다(D24 · #7463 MA9).
  const activeReadinessHandle =
    activeReadinessHarness !== null ? connectedHandleFor(activeReadinessHarness) : null;
  const activeReadinessData =
    activeReadinessHarness !== null && activeReadinessHandle !== null
      ? readinessForHarness(activeReadinessHarness)
      : null;

  const shouldPollHosts =
    activeReadinessData !== null &&
    !activeReadinessData.progress.ready &&
    (activeReadinessData.progress.currentStep === "no_question_folder" ||
      activeReadinessData.progress.currentStep === "host_offline");
  useEffect(() => {
    setPollingHosts(shouldPollHosts);
  }, [shouldPollHosts]);

  // 걸음 카드가 닫혀 있으면 카드 주 단추는 없다.
  const effectiveCardHasPrimary =
    connectHasPrimary || (activeReadinessData !== null && cardHasPrimaryAction);
  useEffect(() => {
    if (!framed || flowSlot === null) return;
    flowSlot.setPrimaryDeemphasized?.(effectiveCardHasPrimary);
    return () => flowSlot.setPrimaryDeemphasized?.(false);
  }, [effectiveCardHasPrimary, flowSlot, framed]);

  const readyConnectedForFlow: { handle: string; harness: LocalHarnessId } | null = (() => {
    if (personalPending || personal.isError || personal.data?.state !== "ok") return null;
    for (const id of LOCAL_HARNESS_IDS) {
      const pill = watch.pill(id);
      if (id === "codex") {
        if (pill === "checking" || pill === "install") continue;
      } else if (pill !== "ready") {
        continue;
      }
      const handle = connectedHandleFor(id);
      if (handle && readinessForHarness(id).progress.ready) return { handle, harness: id };
    }
    return null;
  })();
  useEffect(() => {
    if (!framed || flowSlot === null) return;
    flowSlot.reportConnected(
      readyConnectedForFlow?.handle ?? null,
      readyConnectedForFlow
        ? { harness: readyConnectedForFlow.harness, isAdmin, port, codexAttempt: readinessState.codexAttempt }
        : undefined
    );
  }, [readyConnectedForFlow, flowSlot, framed, isAdmin, port, readinessState.codexAttempt]);

  const HeaderIcon = view === "browser" ? AppWindow : Laptop;

  const emptyStateCopy =
    view === "browser"
      ? {
          testId: "local-agent-state-browser",
          titleKey: LOCAL_AGENT_STAGE_KEYS.browserTitle,
          detailKey: LOCAL_AGENT_STAGE_KEYS.browserDetail,
          icon: <Laptop className="size-4" aria-hidden="true" />,
          agentTile: true,
        }
      : view === "server-blocked"
        ? {
            testId: "local-agent-state-server-blocked",
            titleKey: LOCAL_AGENT_STAGE_KEYS.serverBlockedTitle,
            detailKey: LOCAL_AGENT_STAGE_KEYS.serverBlockedDetail,
            icon: <ServerOff className="size-4" aria-hidden="true" />,
            agentTile: false,
          }
        : view === "forbidden"
          ? {
              testId: "local-agent-state-forbidden",
              titleKey: LOCAL_AGENT_STAGE_KEYS.forbiddenTitle,
              detailKey: LOCAL_AGENT_STAGE_KEYS.forbiddenDetail,
              icon: <ShieldAlert className="size-4" aria-hidden="true" />,
              agentTile: false,
            }
          : null;

  const StageShell = framed ? FlowStageShell : OnboardingFrame;

  const banners = (
    <>
      {offline && (
        <InlineBanner
          tone="neutral"
          message={formatMessage(LOCAL_AGENT_STAGE_KEYS.offlineNote)}
          testId="local-agent-offline"
        />
      )}

      {readinessState.signatureRequired === false && (
        <InlineBanner
          tone="neutral"
          message={formatMessage(LOCAL_AGENT_STAGE_KEYS.serverNotAcceptingBanner)}
          testId="local-agent-server-not-accepting"
        />
      )}

      {personal.data?.state === "error" && !offline && (
        <InlineBanner
          message={formatMessage(PERSONAL_AGENT_KEYS.loadFailed)}
          actionLabel={formatMessage(PERSONAL_AGENT_KEYS.retry)}
          onAction={() => {
            void personal.refetch();
          }}
          testId="local-agent-personal-error"
        />
      )}
    </>
  );

  const renderReadinessCard = (hands: { onLater?: () => void; onOpenToolLogin: () => void; scene?: boolean }) =>
    activeReadinessHarness === null || activeReadinessHandle === null || activeReadinessData === null ? null : (
      <OnboardingReadinessCard
        harness={activeReadinessHarness}
        handle={activeReadinessHandle}
        workspaceId={workspaceId}
        memberId={session.member.id}
        offline={offline}
        readiness={activeReadinessData.readiness}
        progress={activeReadinessData.progress}
        signingState={readinessState.signingState}
        deviceLocal={readinessState.deviceLocal}
        deviceKeys={readinessState.deviceKeys}
        localHost={readinessState.localHost}
        folderWaitStartedAt={folderWaitStartedAt}
        onHostRegistered={() => setFolderWaitStartedAt(Date.now())}
        onSettleHost={readinessState.settleHost}
        onRecheck={readinessState.recheckCard}
        onLater={hands.onLater}
        scene={hands.scene}
        reading={readinessState.reading}
        canCheckToolProfile={isAdmin}
        onOpenToolLogin={activeReadinessHarness === "claude"
          ? hands.onOpenToolLogin
          : readinessState.beginCodexLogin ? openCodexLogin : undefined}
        onPrimaryActionChange={setCardHasPrimaryAction}
      />
    );

  const aliasDialog = (
    <PersonalAgentAliasDialog
      toolName={aliasFor === null ? "" : (connects ? CONNECT_TOOL_NAME : LOCAL_TOOL_NAME)[aliasFor]}
      harness={aliasFor}
      memberHandle={session.member.handle}
      port={port}
      offline={offline}
      onClose={closeAlias}
      onConnected={() => {
        if (aliasFor === null) return;
        handleAliasConnected(aliasFor);
        // 막혔던 도구의 이름을 정했다. 같은 순서로 이어서 마친다.
        if (connects) connectRun.retry(aliasFor);
      }}
      onServerBlocked={() => {
        aliasReturnRef.current = null;
        setServerRefused(true);
      }}
      onForbidden={() => {
        aliasReturnRef.current = null;
        setForbiddenRefused(true);
      }}
    />
  );

  if (connects) {
    const reading = personalPending || readinessState.reading || watch.scanning;
    const linkOf = (id: LocalHarnessId): ToolLink => {
      if (connectedHandleFor(id) === null) return personal.isFetching ? "settling" : "none";
      const pill = watch.pill(id);
      const loggedIn = id === "codex" ? pill !== "checking" && pill !== "install" : pill === "ready";
      if (loggedIn && readinessForHarness(id).progress.ready) return "ready";
      return reading ? "settling" : "steps";
    };
    const rowOf = (id: LocalHarnessId) => {
      const handle = connectedHandleFor(id);
      return localAgentHarnessRow({
        pill: watch.pill(id),
        connectedHandle: handle,
        readiness: handle !== null ? readinessForHarness(id).progress : null,
        hostReportedLogin: id === "codex",
      });
    };
    return (
      <>
        <AgentConnectView
          run={connectRun}
          probes={watch.probes}
          scanFailed={!watch.scanning && watch.probes === null}
          onRescan={watch.rescanAll}
          offline={offline}
          still={capture !== null}
          linkOf={linkOf}
          rowStateOf={(id) => rowOf(id).state}
          remainingOf={(id) => readinessForHarness(id).progress.remainingCount}
          banners={banners}
          renderSteps={(id) =>
            activeReadinessHarness === id
              ? renderReadinessCard({ scene: true, onOpenToolLogin: () => connectRun.retry("claude") })
              : null
          }
          onFocusTool={setActiveReadinessHarness}
          onPrimaryAction={setConnectHasPrimary}
          onChooseAlias={(id) => {
            aliasReturnRef.current = null;
            setAliasFor(id);
          }}
          onOpenGuide={(url) => void handleOpenGuide(url)}
          guideOpenFailed={guideOpenFailed}
          onContinue={handleContinue}
          onSkip={handleSkip}
        />
        {aliasDialog}
      </>
    );
  }

  return (
    <StageShell
      top={
        <header
          className="onboarding-step-chrome"
          data-testid="onboarding-step-chrome"
          {...titlebarDragProps(desktop)}
        >
          {reentry ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="tap-target"
              data-testid="ai-connect-reentry-back"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={closeReentry}
            >
              <ArrowLeft aria-hidden="true" />
              {formatMessage(LOCAL_AGENT_STAGE_KEYS.back)}
            </Button>
          ) : (
            <span />
          )}
          <OnboardingDots dots={dots} />
          <span aria-hidden="true" />
        </header>
      }
    >
      <OnboardingSlideTransition transitionKey={view} className="flex w-full justify-center">
        <section
          className="local-agent-stage"
          data-testid="first-agent-stage"
          data-view={view}
          data-mode={mode}
          aria-labelledby={FIRST_AGENT_HEADING_ID}
        >
          <div className="local-agent-head">
            <p className="local-agent-eyebrow" data-testid="local-agent-eyebrow">
              {formatMessage(
                reentry ? LOCAL_AGENT_STAGE_KEYS.reentryEyebrow : LOCAL_AGENT_STAGE_KEYS.eyebrow
              )}
            </p>
            <div className="local-agent-title-row">
              <HeaderIcon className="local-agent-title-icon" aria-hidden="true" />
              <h1
                id={FIRST_AGENT_HEADING_ID}
                ref={headingRef}
                tabIndex={-1}
                className="local-agent-title"
                data-testid={FIRST_AGENT_HEADING_ID}
              >
                {formatMessage(LOCAL_AGENT_STAGE_KEYS.title)}
              </h1>
            </div>
          </div>

          <div className="local-agent-body">
            {emptyStateCopy !== null ? (
              <Card data-testid={emptyStateCopy.testId}>
                <div className="local-agent-empty">
                  <span
                    className={
                      emptyStateCopy.agentTile
                        ? "local-agent-tile local-agent-tile-agent"
                        : "local-agent-tile"
                    }
                    aria-hidden="true"
                  >
                    {emptyStateCopy.icon}
                  </span>
                  <p className="local-agent-empty-title">
                    {formatMessage(emptyStateCopy.titleKey)}
                  </p>
                  <p className="local-agent-empty-detail">
                    {formatMessage(emptyStateCopy.detailKey)}
                  </p>
                  {!framed && (
                    <Button
                      ref={continueButtonRef}
                      type="button"
                      variant={effectiveCardHasPrimary ? "secondary" : "default"}
                      size="sm"
                      className="tap-target"
                      onClick={handleContinue}
                      data-testid="first-agent-continue"
                    >
                      {formatMessage(LOCAL_AGENT_STAGE_KEYS.continue)}
                    </Button>
                  )}
                </div>
              </Card>
            ) : (
              <div
                className="flex min-w-0 flex-col gap-4"
                data-testid={
                  view === "empty" ? "local-agent-state-empty" : "local-agent-state-tools"
                }
              >
                <div className="local-agent-hero">
                  <span
                    className="local-agent-tile local-agent-tile-agent"
                    aria-hidden="true"
                  >
                    <Laptop className="size-4" aria-hidden="true" />
                  </span>
                  <div className="local-agent-hero-text">
                    <p className="local-agent-hero-title">
                      {formatMessage(LOCAL_AGENT_STAGE_KEYS.heroTitle)}
                    </p>
                    <p className="local-agent-sub">
                      {formatMessage(LOCAL_AGENT_STAGE_KEYS.heroDetail)}
                    </p>
                  </div>
                </div>

                {banners}

                <div className="local-agent-section-head">
                  <h2 className="local-agent-section-title">
                    {formatMessage(LOCAL_AGENT_STAGE_KEYS.toolsHeading)}
                  </h2>
                  <Button
                    type="button"
                    variant="secondary"
                    size="sm"
                    busy={watch.scanning}
                    onClick={watch.rescanAll}
                    data-testid="local-agent-rescan"
                  >
                    {!watch.scanning && (
                      <RefreshCw className="size-3 shrink-0" aria-hidden="true" />
                    )}
                    {formatMessage(
                      watch.scanning ? MY_TOOLS_RESCAN_KEYS.scanning : MY_TOOLS_RESCAN_KEYS.button
                    )}
                  </Button>
                </div>

                <Card className="overflow-hidden p-0" data-testid="local-agent-tool-list">
                  <ul
                    className="divide-y divide-line"
                    aria-label={formatMessage(LOCAL_AGENT_STAGE_KEYS.toolsHeading)}
                  >
                    {LOCAL_HARNESS_IDS.map((id) => {
                      const handle = connectedHandleFor(id);
                      const rowReadiness =
                        handle !== null ? readinessForHarness(id).progress : null;
                      const row = localAgentHarnessRow({
                        pill: watch.pill(id),
                        connectedHandle: handle,
                        readiness: rowReadiness,
                        hostReportedLogin: id === "codex",
                      });
                      const statusText =
                        "values" in row.status && row.status.values !== undefined
                          ? formatMessage(row.status.key, row.status.values)
                          : formatMessage(row.status.key);
                      const actionLabel =
                        row.actionKey !== null ? formatMessage(row.actionKey) : null;
                      const actionAria =
                        actionLabel !== null
                          ? localAgentRowActionAria(HARNESS_LABEL[id], actionLabel)
                          : null;
                      return (
                        <li
                          key={id}
                          ref={(node) => {
                            rowRefs.current[id] = node;
                          }}
                          tabIndex={-1}
                          className="local-agent-row focus-visible:focus-ring"
                          data-testid={`local-agent-tool-${id}`}
                          data-row-state={row.state}
                        >
                          <span className="local-agent-tile" aria-hidden="true">
                            <SquareTerminal className="size-4" aria-hidden="true" />
                          </span>
                          <div className="local-agent-row-main">
                            <span className="local-agent-row-name">{HARNESS_LABEL[id]}</span>
                            <span
                              className="local-agent-chip"
                              data-tone={row.tone}
                              data-testid={`local-agent-chip-${id}`}
                            >
                              {statusText}
                            </span>
                          </div>
                          {row.action !== null &&
                            !(row.action === "resume" && activeReadinessHarness === id) &&
                            actionLabel !== null &&
                            actionAria !== null && (
                            <div className="local-agent-row-action">
                              <Button
                                ref={(node) => {
                                  actionRefs.current[id] = node;
                                }}
                                type="button"
                                variant="secondary"
                                size="sm"
                                disabled={row.action === "connect" && offline}
                                aria-label={formatMessage(actionAria.key, actionAria.values)}
                                onClick={(event) => {
                                  if (row.action === "install") {
                                    void handleOpenGuide(HARNESS_INSTALL_URL[id]);
                                  } else if (row.action === "login") {
                                    setLoginFor(id);
                                  } else if (row.action === "recheck") {
                                    watch.recheck(id);
                                  } else if (row.action === "connect") {
                                    aliasReturnRef.current = {
                                      kind: "opener",
                                      harness: id,
                                      element: event.currentTarget,
                                    };
                                    setAliasFor(id);
                                  } else if (row.action === "resume") {
                                    setActiveReadinessHarness(id);
                                    void readinessState.recheckAll();
                                  }
                                }}
                                data-testid={`local-agent-action-${id}`}
                                data-action={row.action}
                                data-guide-url={
                                  row.action === "install" ? HARNESS_INSTALL_URL[id] : undefined
                                }
                              >
                                {actionLabel}
                              </Button>
                            </div>
                          )}
                        </li>
                      );
                    })}

                    {INSTALL_ONLY_TOOL_IDS.map((id) => {
                      const spec = INSTALL_ONLY_TOOL_SPECS[id];
                      const installView = installOnlyToolView(watch.probeOf(id), watch.scanning);
                      const toolName = LOCAL_TOOL_NAME[id];
                      const guideLabel = formatMessage(spec.guideLabelKey);
                      const guideAria = localAgentRowActionAria(toolName, guideLabel);
                      return (
                        <li
                          key={id}
                          className="local-agent-row"
                          data-testid={`local-agent-tool-${id}`}
                          data-install={installView}
                        >
                          <span className="local-agent-tile" aria-hidden="true">
                            <SquareTerminal className="size-4" aria-hidden="true" />
                          </span>
                          <div className="local-agent-row-main">
                            <span className="local-agent-row-name">{toolName}</span>
                            <span
                              className="local-agent-chip"
                              data-tone={installOnlyChipTone(installView)}
                              data-testid={`local-agent-chip-${id}`}
                            >
                              {formatMessage(INSTALL_ONLY_STATUS_KEYS[installView])}
                            </span>
                            <p
                              className="local-agent-row-detail"
                              data-testid={`local-agent-detail-${id}`}
                            >
                              {formatMessage(spec.detailKey)}
                            </p>
                          </div>
                          <div className="local-agent-row-action">
                            <Button
                              type="button"
                              variant="secondary"
                              size="sm"
                              aria-label={formatMessage(guideAria.key, guideAria.values)}
                              onClick={() => void handleOpenGuide(spec.guideUrl)}
                              data-testid={`local-agent-guide-${id}`}
                              data-guide-url={spec.guideUrl}
                            >
                              {guideLabel}
                            </Button>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </Card>

                {activeReadinessHarness !== null &&
                  activeReadinessHandle !== null &&
                  activeReadinessData !== null &&
                  renderReadinessCard({
                    onLater: () => setActiveReadinessHarness(null),
                    onOpenToolLogin: () => setLoginFor("claude"),
                  })}

                {view === "empty" && (
                  <p className="local-agent-sub" data-testid="local-agent-empty-hint">
                    {formatMessage(LOCAL_AGENT_STAGE_KEYS.emptyHint)}
                  </p>
                )}

                {guideOpenFailed && (
                  <p
                    className="break-keep text-meta text-danger"
                    role="alert"
                    data-testid="local-agent-guide-open-failed"
                  >
                    {formatMessage(MY_TOOLS_INSTALL_ONLY_COMMON_KEYS.openFailed)}
                  </p>
                )}

                <div className="local-agent-note" data-testid="local-agent-privacy-note">
                  <Lock className="local-agent-note-icon" aria-hidden="true" />
                  <p className="local-agent-note-text">
                    {formatMessage(LOCAL_AGENT_STAGE_KEYS.privacyNote)}
                  </p>
                </div>

                <p className="local-agent-sub" data-testid="local-agent-login-help">
                  {formatMessage(LOCAL_AGENT_STAGE_KEYS.loginHelp)}
                </p>

                {!framed && (
                  <div className="local-agent-foot">
                    <Button
                      type="button"
                      variant="ghost"
                      size="sm"
                      className="tap-target"
                      onClick={handleSkip}
                      data-testid="first-agent-skip"
                    >
                      {formatMessage(
                        reentry ? LOCAL_AGENT_STAGE_KEYS.close : LOCAL_AGENT_STAGE_KEYS.skip
                      )}
                    </Button>
                    <Button
                      ref={continueButtonRef}
                      type="button"
                      variant={effectiveCardHasPrimary ? "secondary" : "default"}
                      size="sm"
                      className="tap-target"
                      onClick={handleContinue}
                      data-testid="first-agent-continue"
                    >
                      {formatMessage(LOCAL_AGENT_STAGE_KEYS.continue)}
                    </Button>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </OnboardingSlideTransition>

      <HarnessLoginDialog
        harness={dedicatedLogin ? "codex" : loginFor}
        controller={dedicatedLogin}
        onClose={dedicatedLogin ? connectRun.cancel : closeLogin}
        onConnected={watch.recheck}
        onFallbackStarted={watch.startLoginWatch}
        fixture={capture?.login ?? null}
      />

      {aliasDialog}
    </StageShell>
  );
}

/** 틀 안의 장(#6816): 바닥 · 머리 줄은 틀이 그리므로 내용만 세운다. */
function FlowStageShell({ children }: { top?: ReactNode; children: ReactNode }) {
  return <>{children}</>;
}
