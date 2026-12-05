import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowLeft, CircleAlert } from "lucide-react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ApiError, uuidEq } from "@momo/core/lib/api";
import {
  FIRST_MENTION_AGENT_BADGE,
  firstMentionDraft,
  previewHintedAgent,
} from "@momo/core/features/hostedAgents/firstMention";
import { fetchProviderLink, fetchWorkspace } from "@momo/core/features/settings/api";
import { expressionForState, type GuideState } from "@momo/core/features/onboarding/guide";
import { onboardingDots } from "@momo/core/features/onboarding/guide";
import type {
  LocalHarnessId,
  LocalHarnessProbe,
} from "@momo/core/features/hostedAgents/detect";
import {
  AI_CONNECT_BACK_KEY,
  AI_CONNECT_BOUNDARY_NOTE_KEY,
  AI_CONNECT_CLOSE_KEY,
  AI_CONNECT_CONTINUE_KEY,
  AI_CONNECT_DESKTOP_ONLY_NOTE_KEY,
  AI_CONNECT_LIST_ERROR_KEY,
  AI_CONNECT_OFFLINE_KEY,
  AI_CONNECT_PROBING_KEY,
  AI_CONNECT_NON_ADMIN_DETAIL_KEY,
  AI_CONNECT_NON_ADMIN_LINE_KEY,
  AI_CONNECT_QUESTION_KEY,
  AI_CONNECT_QUESTION_DETAIL_KEY,
  AI_CONNECT_REENTRY_KEY,
  AI_CONNECT_SERVER_OFF_NOTE_KEY,
  AI_CONNECT_SKIP_KEY,
  AI_CONNECT_SKIPPED_KEY,
  GROK_NOT_INSTALLED_PILL_KEY,
  JOIN_BACK_KEY,
  JOIN_CAP_DETAIL_KEY,
  JOIN_CLAUDE_PAUSED_KEY,
  PERSONAL_ENABLING_KEY,
  JOIN_JOINED_PERSONAL_DETAIL_KEY,
  PERSONAL_UNAVAILABLE_DETAIL_KEY,
  PERSONAL_UNAVAILABLE_KEY,
  JOIN_CAP_KEY,
  JOIN_CREATING_KEY,
  JOIN_ERROR_KEY,
  JOIN_JOINED_DETAIL_KEY,
  JOIN_OFF_KEY,
  JOIN_RECHECK_KEY,
  JOIN_RETRY_KEY,
  SUBSCRIPTION_HARNESS_WIRE,
  aiConnectFoundKey,
  aiConnectRows,
  CLAUDE_PAUSED_DETAIL_KEY,
  classifyJoinConflict,
  isSubscriptionRow,
  joinConnectDetailKey,
  joinConnectKey,
  joinJoinedMessage,
  joinWaitingKey,
  primaryActionKey,
  subscriptionAgentIdentity,
  subscriptionConnectPlan,
  subscriptionRowSelectable,
  subscriptionSurface,
  type AiConnectRowId,
  type SubscriptionConnectPlan,
  type SubscriptionSurface,
} from "@momo/core/features/onboarding/aiConnect";
import { cn } from "@/design/lib/cn";
import { useSession } from "@/app/session";
import { createPersonalAgentPort, PersonalAgentError } from "@/features/aiHub/tools/personalAgentPort";
import { PERSONAL_HARNESS_WIRE, personalAgentErrorLine } from "@momo/core/features/ai/harnessCard";
import { Button } from "@/design/ui/button";
import { InlineBanner, Skeleton } from "@/features/common/States";
import { useOffline } from "@/features/common/useOffline";
import { OnboardingSlideTransition } from "@/features/auth/OnboardingSlideTransition";
import { titlebarDragProps } from "@/app/sidebarPane";
import { IS_TAURI, SUBSCRIPTION_AGENTS_BUILD_FLAG } from "@/lib/env";
import { absoluteApiBase } from "@/lib/serverBase";
import { TruncatingName } from "@/features/hostedAgents/TruncatingName";
import { HostedAgentWizard } from "@/features/hostedAgents/HostedAgentWizard";
import { OneTimeSecretCard } from "@/features/hostedAgents/OneTimeSecretCard";
import { hostedListQuery } from "@/features/hostedAgents/hostedCredentialScope";
import { useHostedAgentProbe } from "@/features/hostedAgents/useHostedAgentProbe";
import type { HostedWizardLaunch } from "@/features/hostedAgents/hostedWizardLaunch";
import {
  createHostedConnection,
  getHostedConnection,
  regenerateHostedPairing,
} from "@momo/core/features/hostedAgents/api";
import {
  HOSTED_AUTH_MODE,
  hostedFailureMessage,
  parseHostedConnection,
  parsePairingIssuance,
  type HostedAgentConnection,
} from "@momo/core/features/hostedAgents/model";
import { GROK_HOSTED_AGENT_ID } from "@momo/core/features/hostedAgents/detect";
import {
  agentPortEndpoint,
  PAIRING_REVEAL_HEADLINE,
  PAIRING_REVEAL_SCOPE_NOTE,
  PAIRING_REVEAL_WARNING,
} from "@momo/core/features/hostedAgents/presets";
import { seedComposerText } from "@/features/chat/draftStore";
import { elapsedLabel, useTickingNow } from "@/features/agents/agentWorkingSignal";
import { Avatar } from "@/features/timeline/MessageRow";
import {
  memberFor,
  rosterQueryKey,
  useChannels,
  useDirectory,
  workspaceIdentityKey,
} from "@/features/workspace/useWorkspace";
import { KomettoGuide } from "@/features/onboarding/guide/KomettoGuide";
import { OnboardingDots } from "@/features/onboarding/guide/OnboardingDots";
import {
  ONBOARDING_ACTION_CLASS,
  OnboardingFrame,
} from "@/features/onboarding/guide/OnboardingFrame";
import { isDefaultWelcomeChannel } from "./welcomeKickoff";
import { CohostedModelLogin } from "@/features/settings/ModelLoginPanel";
import { AiConnectList } from "./AiConnectList";
import { HarnessLoginDialog, type HarnessLoginFixture } from "./harnessLogin/HarnessLoginDialog";
import { SubscriptionConnectBlock } from "./SubscriptionConnectBlock";
import { useLocalHarnessWatch } from "./useLocalHarnessWatch";
import {
  AI_CONNECT_SETTINGS_HASH,
  aiConnectReturnHash,
  leaveAiConnectReentry,
  type AiConnectReentryFrom,
} from "./aiConnectReentry";
import {
  DETECT_INITIAL_MS,
  FIRST_AGENT_AI_HREF,
  FIRST_AGENT_CHANNEL_PENDING_KEY,
  FIRST_AGENT_ERROR_REASON_ID,
  FIRST_AGENT_HEADING_ID,
  FIRST_AGENT_LIST_ERROR_KEY,
  FIRST_AGENT_OFFLINE_REASON_ID,
  FIRST_AGENT_RECHECKING_KEY,
  FIRST_AGENT_REENTRY_HREF,
  FIRST_AGENT_REENTRY_LABEL_KEY,
  FIRST_AGENT_RETRY_LABEL_KEY,
  firstAgentCaptureAgent,
  firstAgentCaptureDetected,
  firstAgentCaptureSecret,
  firstAgentCaptureSubscription,
  firstAgentCard,
  firstAgentDetectingDetail,
  isHostedDetected,
  nextDetectDelayMs,
  readFirstAgentCapturePoseFromLocation,
  shouldAutoPass,
  type FirstAgentCapturePose,
  type FirstAgentStep,
} from "./firstAgent";
import {
  markFirstAgentFocusTarget,
  setFirstAgentResumeHash,
  writeFirstAgentMarker,
  dismissFirstAgentDeferred,
} from "./firstAgentStore";
import { BlockedReason } from "@/features/common/BlockedReason";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import type { JoinWaitingSubject } from "@momo/core/features/onboarding/aiConnect";
import type { PlainMessageKey } from "@momo/core/i18n";

/** 합류 실패 문장: 사전의 문장이면 키, 서버·다른 모듈이 지어 온 글이면 그 글. */
type JoinFailure = { key: PlainMessageKey; raw?: undefined } | { raw: string; key?: undefined };

// Reading this as: onboarding (D4 AI 연결, #2814) for internal team users on
// web+Tauri, density 6/10, motion 2/10 (line-slide between steps, kometto
// crossfade; reduced-motion off).

// =============================================================================
// D4 「누구의 AI로 생각할까요?」 (ADR-0193 D2·D4·D6·D11, 시안 D4).
//
// 한 화면이 네 모양을 산다: 목록 → (구독) 연결 명령 ① → 감지 대기 ② → 합류 ③.
// 감지 계약은 #2216 그대로다: Agent Port 연결 값 발급 → 서버 status 로만 감지,
// 2초 → 30초 백오프, 5분 상한. 구독 줄로 합류하는 연결만 `owner_only` +
// `subscriptionHarness`를 싣는다(#2815). 연결 값은 이 컴포넌트 상태에만 산다.
// =============================================================================

function stepFromPose(pose: FirstAgentCapturePose | null): FirstAgentStep {
  switch (pose) {
    case "one-time":
      return "issuing";
    case "detecting":
    case "sub-waiting":
      return "detecting";
    case "cap-exceeded":
    case "sub-cap":
      return "cap-exceeded";
    case "done":
    case "sub-joined":
      return "mention";
    case "sub-connect":
      return "connect";
    case "skipped":
      return "skipped";
    default:
      return "cards";
  }
}

const CAPTURE_SUB_POSES = new Set<FirstAgentCapturePose>([
  "sub-connect",
  "sub-waiting",
  "sub-cap",
  "sub-joined",
]);

/** design 캡처가 세우는 감지 결과. 제품 경로는 셸을 묻는다. */
function captureHarness(pose: FirstAgentCapturePose | null): {
  surface: SubscriptionSurface;
  probes: LocalHarnessProbe[] | null;
  watch?: Partial<Record<LocalHarnessId, { polling: boolean; expired: boolean }>>;
} | null {
  if (pose === null) return null;
  const ready: LocalHarnessProbe = { id: "claude", installed: true, auth: "logged_in" };
  const codexLogin: LocalHarnessProbe = { id: "codex", installed: true, auth: "needs_login" };
  const claudeLogin: LocalHarnessProbe = { id: "claude", installed: true, auth: "needs_login" };
  switch (pose) {
    case "sub-probing":
      return { surface: "rows", probes: null };
    case "sub-install":
      return {
        surface: "rows",
        probes: [
          { id: "claude", installed: false, auth: "unknown" },
          { id: "codex", installed: false, auth: "unknown" },
        ],
      };
    case "login-waiting":
    case "login-connected":
    case "login-failed":
      return { surface: "rows", probes: [claudeLogin, codexLogin] };
    case "sub-polling":
      return {
        surface: "rows",
        probes: [ready, codexLogin],
        watch: { codex: { polling: true, expired: false } },
      };
    case "sub-recheck":
      return {
        surface: "rows",
        probes: [ready, codexLogin],
        watch: { codex: { polling: false, expired: true } },
      };
    case "server-off":
      return { surface: "server-off", probes: [] };
    case "web":
      return { surface: "desktop-only", probes: [] };
    case "sub-ready":
    case "sub-connect":
    case "sub-waiting":
    case "sub-cap":
    case "sub-joined":
    case "sub-paused":
    case "sub-unavailable":
      return { surface: "rows", probes: [ready, codexLogin] };
    default:
      return { surface: "hidden", probes: [] };
  }
}

/** design 캡처의 로그인 모달 세 상태(#2816). 캡처는 PTY를 만들지 않는다. */
function captureLogin(pose: FirstAgentCapturePose | null): HarnessLoginFixture | null {
  switch (pose) {
    case "login-waiting":
      return { status: { phase: "waiting" } };
    case "login-connected":
      return { status: { phase: "connected" } };
    case "login-failed":
      return { status: { phase: "failed", reason: "timeout" } };
    default:
      return null;
  }
}

function channelHref(channelId: string): string {
  return channelId === "" ? "/" : `/c/${channelId}`;
}

function connectionAllowsChannel(
  connection: HostedAgentConnection,
  channelId: string
): boolean {
  if (channelId === "") return false;
  if (connection.status !== "active") return false;
  return connection.approvedChannelIds.some((id) => uuidEq(id, channelId));
}

interface SubscriptionJoin {
  harness: LocalHarnessId;
  agentDisplayName: string;
  plan: SubscriptionConnectPlan | null;
}

export function FirstAgentStage({
  onContinue,
  mode = "onboarding",
  reentryFrom = "agents",
}: {
  onContinue: () => void;
  /**
   * `reentry`(#2870): AI·에이전트 화면에서 다시 연 같은 화면.
   * 자동 통과를 하지 않고(연결이 이미 있어도 목록이 선다), first-run 표지와
   * 이어갈 해시를 쓰지 않고, 진행 점 대신 [뒤로]를 두고, 건너뛰기 대신 닫는다.
   */
  mode?: "onboarding" | "reentry";
  reentryFrom?: AiConnectReentryFrom;
}) {
  const reentry = mode === "reentry";
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const queryClient = useQueryClient();
  const offline = useOffline();
  const pose = readFirstAgentCapturePoseFromLocation();
  const capture = captureHarness(pose);
  const [step, setStep] = useState<FirstAgentStep>(() => stepFromPose(pose));
  const [selected, setSelected] = useState<AiConnectRowId | null>(
    pose === "sub-ready" ? "claude" : null
  );
  const [wizardOpen, setWizardOpen] = useState(false);
  const [launch, setLaunch] = useState<HostedWizardLaunch | null>(null);
  const [connectionId, setConnectionId] = useState<string | null>(null);
  const [detected, setDetected] = useState<HostedAgentConnection | null>(
    () => firstAgentCaptureDetected(pose)
  );
  const [listError, setListError] = useState<typeof FIRST_AGENT_LIST_ERROR_KEY | null>(null);
  const [detectStartedAtMs, setDetectStartedAtMs] = useState(() => Date.now());
  const [nextPollMs, setNextPollMs] = useState(DETECT_INITIAL_MS);
  const [recheckStatus, setRecheckStatus] = useState<typeof FIRST_AGENT_RECHECKING_KEY | null>(null);
  const [join, setJoin] = useState<SubscriptionJoin | null>(() => {
    if (pose === null || !CAPTURE_SUB_POSES.has(pose)) return null;
    const fixture = firstAgentCaptureSubscription();
    return {
      harness: "claude",
      agentDisplayName: fixture.agentDisplayName,
      plan: subscriptionConnectPlan("claude", fixture.endpoint, fixture.credential),
    };
  });
  // 실패 문장: 사전의 문장은 키로 들고(언어를 바꾸면 서 있는 문장도 따라간다), 서버·다른 모듈이 지어 온 글은 그대로 든다.
  const [joinFailure, setJoinFailure] = useState<JoinFailure | null>(
    pose === "sub-paused"
      ? { key: JOIN_CLAUDE_PAUSED_KEY }
      : pose === "sub-unavailable"
        ? { key: PERSONAL_UNAVAILABLE_KEY }
        : null
  );
  const [joinPending, setJoinPending] = useState(false);
  const [serverRefused, setServerRefused] = useState(false);
  // 서버가 Claude 구독 에이전트만 닫아 뒀다는 것을 409 코드로 알았다(#3695, D17).
  const [claudePaused, setClaudePaused] = useState(pose === "sub-paused");
  // 개인 에이전트 켜기(#3713): 진행 중인 줄, 켜진 에이전트, 서버에 라우트가 없음.
  const [personalPending, setPersonalPending] = useState<LocalHarnessId | null>(null);
  const [personalDone, setPersonalDone] = useState<{
    id: string;
    handle: string;
    displayName: string;
  } | null>(() =>
    pose === "sub-joined"
      ? {
          id: firstAgentCaptureAgent().agentMemberId,
          handle: firstAgentCaptureSubscription().agentHandle,
          displayName: firstAgentCaptureSubscription().agentDisplayName,
        }
      : null
  );
  const [personalUnavailable, setPersonalUnavailable] = useState(pose === "sub-unavailable");
  const autoPassedRef = useRef(false);
  // CLI마다 이 화면에서 만든 연결. 다른 CLI를 거쳐 돌아와도 새 에이전트를 만들지 않는다.
  const lastJoinRef = useRef<
    Partial<Record<LocalHarnessId, { connectionId: string; agentDisplayName: string }>>
  >({});
  const headingRef = useRef<HTMLHeadingElement>(null);
  const prevStepRef = useRef(step);

  const { directory } = useDirectory(workspaceId);
  // 관리자가 아닌 멤버는 연결 목록(403)을 못 읽는다(#3697). 명부에서 역할이 보이면
  // 목록을 아예 묻지 않고 요청 안내만 세운다.
  const selfRole = memberFor(directory, session.member.id)?.role;
  const knownNonAdmin =
    pose === null && selfRole !== undefined && selfRole !== "owner" && selfRole !== "admin";
  const list = useQuery({
    ...hostedListQuery(workspaceId),
    enabled: pose === null && !knownNonAdmin,
  });
  const providerLink = useQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    retry: false,
    enabled: pose === null && !knownNonAdmin,
  });
  // 명부보다 403이 먼저 온 경우도 같은 안내다.
  const nonAdmin =
    pose === "non-admin" ||
    knownNonAdmin ||
    (pose === null && list.error instanceof ApiError && list.error.status === 403);
  const workspace = useQuery({
    queryKey: workspaceIdentityKey(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
    enabled: pose === null && SUBSCRIPTION_AGENTS_BUILD_FLAG,
  });
  const { groups } = useChannels(workspaceId);
  const grokProbe = useHostedAgentProbe();

  const surface: SubscriptionSurface =
    capture?.surface ??
    (serverRefused
      ? "server-off"
      : subscriptionSurface({
          isDesktop: IS_TAURI,
          buildFlag: SUBSCRIPTION_AGENTS_BUILD_FLAG,
          serverEnabled: workspace.data ? workspace.data.subscriptionAgentsEnabled : null,
        }));
  const harness = useLocalHarnessWatch({
    enabled: surface === "rows",
    fixture: capture ? { probes: capture.probes, watch: capture.watch } : null,
  });
  const rows = aiConnectRows(surface);
  const pausedRows: Partial<Record<AiConnectRowId, string>> = personalUnavailable
    ? {
        claude: formatMessage(PERSONAL_UNAVAILABLE_DETAIL_KEY),
        codex: formatMessage(PERSONAL_UNAVAILABLE_DETAIL_KEY),
      }
    : claudePaused
      ? { claude: formatMessage(CLAUDE_PAUSED_DETAIL_KEY) }
      : {};
  const rowReady = (id: AiConnectRowId) =>
    isSubscriptionRow(id) && pausedRows[id] === undefined && subscriptionRowSelectable(harness.pill(id));
  const loginFixture = captureLogin(pose);
  const [loginFor, setLoginFor] = useState<LocalHarnessId | null>(() =>
    loginFixture ? "claude" : null
  );
  const closeLogin = useCallback(() => setLoginFor(null), []);

  const refreshRoster = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: rosterQueryKey(workspaceId) });
  }, [queryClient, workspaceId]);

  const welcomeChannel = useMemo(() => {
    return (
      groups.channels.find((channel) =>
        isDefaultWelcomeChannel({ kind: channel.kind, name: channel.name })
      ) ?? groups.channels[0] ?? null
    );
  }, [groups.channels]);
  const welcomeChannelId = welcomeChannel?.id ?? "";

  // 진행 점 경로: 이 화면은 claim(소유자) 또는 초대 가입 뒤에만 선다(first-run
  // 표지를 찍는 곳이 그 둘이다). 명부가 오기 전에는 점을 그리지 않는다(2→4 깜빡임).
  const self = memberFor(directory, session.member.id);
  const dots =
    reentry || self == null
      ? null
      : onboardingDots(self.role === "owner" ? "claim" : "invite", "ai-connect");

  const nowMs = useTickingNow(step === "detecting");

  const inJoin = join !== null && (step === "connect" || step === "detecting" || step === "cap-exceeded");
  const transitionKey = inJoin ? "join" : step;

  // 단계가 바뀌면 문장에 포커스를 둔다. 합류 ①·②·상한 사이는 같은 화면이라
  // 옮기지 않는다: 방금 누른 버튼에서 키보드 위치를 뺏지 않고, 바뀐 문장은
  // 말풍선의 aria-live가 알린다.
  const prevKeyRef = useRef(transitionKey);
  useEffect(() => {
    if (prevStepRef.current === step) return;
    prevStepRef.current = step;
    const sameScreen = prevKeyRef.current === "join" && transitionKey === "join";
    prevKeyRef.current = transitionKey;
    if (!sameScreen) headingRef.current?.focus();
  }, [step, transitionKey]);

  // 첫 준비된 구독 줄을 미리 고른다(시안: Claude Code 줄이 선택된 채로 선다).
  useEffect(() => {
    if (selected !== null || surface !== "rows") return;
    const first = rows.find(
      (id) => isSubscriptionRow(id) && pausedRows[id] === undefined && subscriptionRowSelectable(harness.pill(id))
    );
    if (first) setSelected(first);
  }, [selected, surface, rows, harness, claudePaused, personalUnavailable]);

  useEffect(() => {
    if (pose !== null || autoPassedRef.current || nonAdmin) return;
    if (list.isPending || providerLink.isPending) return;
    if (list.isError) {
      setListError(FIRST_AGENT_LIST_ERROR_KEY);
      return;
    }
    setListError(null);
    // 재진입은 자동 통과하지 않는다: 연결이 이미 있는 사람이 구독 줄로 돌아오려고
    // 연 화면이다(RCA 1-b). 통과시키면 이 화면은 다시 열 수 없는 화면이 된다.
    if (reentry) return;
    if (shouldAutoPass(list.data ?? [], providerLink.data?.configured === true)) {
      autoPassedRef.current = true;
      writeFirstAgentMarker(workspaceId, "done");
      onContinue();
    }
  }, [
    pose,
    nonAdmin,
    list.isPending,
    list.isError,
    list.data,
    providerLink.isPending,
    providerLink.data,
    workspaceId,
    onContinue,
    reentry,
  ]);

  // 감지 폴링: 구독 ①(connect)에서도 돈다. 사람이 명령을 이미 쳤을 수 있다.
  useEffect(() => {
    if ((step !== "detecting" && step !== "connect") || connectionId === null) return;
    if (pose !== null) return;
    let cancelled = false;
    let attempt = 0;
    let timer = 0;

    const poll = async () => {
      if (cancelled) return;
      try {
        const connection = parseHostedConnection(
          await getHostedConnection(workspaceId, connectionId)
        );
        if (cancelled) return;
        if (isHostedDetected(connection.status)) {
          setDetected(connection);
          refreshRoster();
          setStep("mention");
          return;
        }
      } catch {
        /* 다음 간격에서 다시 묻는다. 상한이 무한 폴링을 막는다. */
      }
      if (cancelled) return;
      const delay = nextDetectDelayMs(Date.now() - detectStartedAtMs, attempt);
      if (delay === "cap") {
        setStep("cap-exceeded");
        return;
      }
      setNextPollMs(delay);
      attempt += 1;
      timer = window.setTimeout(() => {
        void poll();
      }, delay);
    };

    void poll();
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [step, connectionId, workspaceId, pose, detectStartedAtMs, refreshRoster]);

  const finish = (kind: "skipped" | "done") => {
    if (!reentry) writeFirstAgentMarker(workspaceId, kind);
    onContinue();
  };

  /** 재진입을 닫고 `hash`로 간다. first-run 표지는 건드리지 않는다. */
  const closeReentry = (hash: string) => {
    setWizardOpen(false);
    leaveAiConnectReentry(hash);
    onContinue();
  };

  const handleSkip = () => {
    if (reentry) {
      closeReentry(aiConnectReturnHash(reentryFrom));
      return;
    }
    setWizardOpen(false);
    setStep("skipped");
  };

  const handleOpenAi = () => {
    if (reentry) {
      closeReentry(AI_CONNECT_SETTINGS_HASH);
      return;
    }
    const hash = `#${FIRST_AGENT_AI_HREF}`;
    window.location.hash = hash;
    setFirstAgentResumeHash(hash);
    writeFirstAgentMarker(workspaceId, "deferred");
    dismissFirstAgentDeferred();
    onContinue();
  };

  const startSubscriptionJoin = async (id: LocalHarnessId, extraTaken: string[] = []) => {
    setJoinFailure(null);
    setJoinPending(true);
    setStep("connect");
    // 같은 CLI를 다시 고르면 새 에이전트를 만들지 않고 그 연결의 값만 다시 받는다
    // ([다른 AI 고르기] 뒤 두 번째 「성재의 Claude」가 생기지 않게, design-review M4).
    const previous = lastJoinRef.current[id];
    if (previous) {
      setJoin({ harness: id, agentDisplayName: previous.agentDisplayName, plan: null });
      const endpointAgain = agentPortEndpoint(absoluteApiBase());
      try {
        if (endpointAgain === null) throw new Error("no agent port endpoint");
        const revealed = parsePairingIssuance(
          await regenerateHostedPairing(workspaceId, previous.connectionId),
          { connectionId: previous.connectionId }
        );
        setJoin({
          harness: id,
          agentDisplayName: previous.agentDisplayName,
          plan: subscriptionConnectPlan(id, endpointAgain, revealed.pairingCredential),
        });
        setConnectionId(previous.connectionId);
        setDetectStartedAtMs(Date.now());
        setNextPollMs(DETECT_INITIAL_MS);
      } catch (error) {
        setJoinFailure({ raw: hostedFailureMessage(formatMessage, "regenerate", error) });
      }
      setJoinPending(false);
      return;
    }
    const taken = new Set(
      [...directory.members.map((member) => member.handle.toLowerCase()), ...extraTaken]
    );
    const identity = subscriptionAgentIdentity(id, session.member, taken);
    setJoin({ harness: id, agentDisplayName: identity.displayName, plan: null });
    const endpoint = agentPortEndpoint(absoluteApiBase());
    try {
      if (endpoint === null) throw new Error("no agent port endpoint");
      const revealed = parsePairingIssuance(
        await createHostedConnection(workspaceId, {
          displayName: identity.displayName,
          handle: identity.handle,
          authMode: HOSTED_AUTH_MODE,
          invocationScope: "owner_only",
          subscriptionHarness: SUBSCRIPTION_HARNESS_WIRE[id],
        })
      );
      setJoin({
        harness: id,
        agentDisplayName: identity.displayName,
        plan: subscriptionConnectPlan(id, endpoint, revealed.pairingCredential),
      });
      setConnectionId(revealed.connection.id);
      lastJoinRef.current[id] = {
        connectionId: revealed.connection.id,
        agentDisplayName: identity.displayName,
      };
      setDetectStartedAtMs(Date.now());
      setNextPollMs(DETECT_INITIAL_MS);
      refreshRoster();
      setJoinPending(false);
    } catch (error) {
      setJoinPending(false);
      if (error instanceof ApiError && error.status === 409) {
        const refusal = classifyJoinConflict(error);
        if (refusal === "claude-paused") {
          // 서버가 Claude 구독 에이전트만 닫아 뒀다(D17, 기본 꺼짐). 같은 요청을 다시
          // 보내지 않는다: 줄을 「이 서버에서 꺼져 있어요」로 돌리고 목록으로 돌아간다.
          setClaudePaused(true);
          setJoin(null);
          setSelected(null);
          setStep("cards");
          setJoinFailure({ key: JOIN_CLAUDE_PAUSED_KEY });
          return;
        }
        if (refusal === "subscription-off") {
          // 서버가 방금 킬 스위치를 내렸다(D6). 구독 줄을 걷고 목록으로 돌아간다.
          setServerRefused(true);
          setJoin(null);
          setSelected(null);
          setStep("cards");
          setJoinFailure({ key: JOIN_OFF_KEY });
          return;
        }
        if (refusal === "handle-taken" && extraTaken.length === 0) {
          void startSubscriptionJoin(id, [identity.handle]);
          return;
        }
      }
      setJoinFailure({
        raw:
          endpoint === null
            ? hostedFailureMessage(formatMessage, "create", new Error())
            : hostedFailureMessage(formatMessage, "create", error),
      });
    }
  };

  /**
   * 「내 도구」 줄의 주 행동(#3713): 공식 CLI 로그인이 확인된 줄에서 별칭으로 개인
   * 에이전트를 켠다(P2 API). 별칭 겹침은 한 번 다음 핸들로 다시, 이미 있으면 그 에이전트를
   * 그대로 쓰고, 라우트가 없으면 줄을 닫고 이유를 말한다.
   */
  const startPersonalAgent = async (id: LocalHarnessId, extraTaken: string[] = []) => {
    setJoinFailure(null);
    setPersonalPending(id);
    const taken = new Set([
      ...directory.members.map((member) => member.handle.toLowerCase()),
      ...extraTaken,
    ]);
    const identity = subscriptionAgentIdentity(id, session.member, taken);
    const port = createPersonalAgentPort(workspaceId);
    const enabled = (agent: { id: string; handle: string; displayName: string }) => {
      const displayName = agent.displayName || identity.displayName;
      setPersonalDone({ id: agent.id, handle: agent.handle, displayName });
      setJoin({ harness: id, agentDisplayName: displayName, plan: null });
      refreshRoster();
      setPersonalPending(null);
      setStep("mention");
    };
    try {
      enabled(await port.enable(PERSONAL_HARNESS_WIRE[id], identity.handle));
    } catch (error) {
      const code = error instanceof PersonalAgentError ? error.code : null;
      const status = error instanceof PersonalAgentError ? error.status : 0;
      if (code === "personal_agent_alias_taken" && extraTaken.length === 0) {
        setPersonalPending(null);
        void startPersonalAgent(id, [identity.handle]);
        return;
      }
      if (code === "personal_agent_exists") {
        // 이 도구에는 이미 내 개인 에이전트가 있다: 그것을 그대로 쓴다.
        const listed = await port.list();
        const existing =
          listed.state === "ok"
            ? listed.agents.find(
                (agent) => agent.harness === PERSONAL_HARNESS_WIRE[id] && agent.enabled
              )
            : undefined;
        if (existing) {
          enabled(existing);
          return;
        }
      }
      setPersonalPending(null);
      // 코드 없는 404/405만 「라우트 없음」이다(앱이 이름 붙인 404는 다른 이야기).
      if ((status === 404 || status === 405) && code === null) {
        setPersonalUnavailable(true);
        setSelected(null);
        setJoinFailure({ key: PERSONAL_UNAVAILABLE_KEY });
        return;
      }
      setJoinFailure({ raw: personalAgentErrorLine(code) });
    }
  };

  const handlePick = (id: AiConnectRowId) => {
    if (offline || listError) return;
    setSelected(id);
    // 다른 길(팀 에이전트)로 갈라지면 방금 켠 개인 에이전트의 표지를 남기지 않는다.
    if (!isSubscriptionRow(id)) setPersonalDone(null);
    if (isSubscriptionRow(id)) {
      if (!rowReady(id) || personalPending !== null) return;
      void startPersonalAgent(id);
      return;
    }
    if (id === "api-key") {
      handleOpenAi();
      return;
    }
    const card = firstAgentCard("grok");
    setJoin(null);
    setLaunch({
      presetId: "grok",
      displayName: card.displayName ?? formatMessage(card.labelKey),
      handle: card.handle,
      autoAdvance: "create",
    });
    setStep("issuing");
    setWizardOpen(true);
  };

  const handleRecheck = async () => {
    if (offline || connectionId === null) return;
    setRecheckStatus(FIRST_AGENT_RECHECKING_KEY);
    setDetectStartedAtMs(Date.now());
    try {
      const connection = parseHostedConnection(
        await getHostedConnection(workspaceId, connectionId)
      );
      if (isHostedDetected(connection.status)) {
        setDetected(connection);
        refreshRoster();
        setRecheckStatus(null);
        setStep("mention");
        return;
      }
    } catch {
      /* 아래에서 감지 대기로 돌아간다. */
    }
    setRecheckStatus(null);
    setNextPollMs(DETECT_INITIAL_MS);
    setStep("detecting");
  };

  const handleBackToList = () => {
    setPersonalDone(null);
    setJoin(null);
    setConnectionId(null);
    setJoinFailure(null);
    setStep("cards");
  };

  const hintedAgentMemberId =
    personalDone?.id ??
    detected?.agentMemberId ??
    (pose === "done" || pose === "sub-joined" ? firstAgentCaptureAgent().agentMemberId : null);

  const handleMentionHandoff = () => {
    const agent = mentionAgent;
    if (welcomeChannelId !== "" && agent && agent.handle !== "") {
      seedComposerText(workspaceId, welcomeChannelId, firstMentionDraft(agent.handle));
    }
    const href = `#${channelHref(welcomeChannelId)}`;
    if (!reentry) setFirstAgentResumeHash(href);
    markFirstAgentFocusTarget();
    window.location.hash = href;
    finish("done");
  };
  const mentionAgent =
    previewHintedAgent(directory.members, hintedAgentMemberId) ??
    (personalDone
      ? {
          connectionId: "",
          agentMemberId: personalDone.id,
          displayName: personalDone.displayName,
          handle: personalDone.handle,
        }
      : null);
  // 개인 에이전트는 채널 승인이 필요 없다(호스티드 연결이 없다).
  const mentionApproved =
    personalDone !== null ||
    (detected !== null && connectionAllowsChannel(detected, welcomeChannelId));
  const rosterMember =
    mentionAgent === null ? null : (memberFor(directory, mentionAgent.agentMemberId) ?? null);
  // 캡처 `sub-joined`만: 픽스처 명부의 이름 대신 합류한 이름을 아바타에도 쓴다.
  const rosterAgent =
    pose === "sub-joined" && rosterMember && join
      ? { ...rosterMember, displayName: join.agentDisplayName }
      : rosterMember;

  const autoPassing =
    !reentry &&
    !nonAdmin &&
    pose === null &&
    !list.isPending &&
    !providerLink.isPending &&
    !list.isError &&
    shouldAutoPass(list.data ?? [], providerLink.data?.configured === true);
  const showLoading =
    pose === "loading" ||
    (pose === null &&
      !nonAdmin &&
      (list.isPending || providerLink.isPending || autoPassing));
  const showOffline = pose === "offline" || offline;
  const showError = pose === "error" || (Boolean(listError) && !nonAdmin);
  const listLocked = showOffline || showError;

  const grokPill =
    grokProbe.desktop &&
    grokProbe.ready &&
    !grokProbe.probes.some((probe) => probe.id === GROK_HOSTED_AGENT_ID && (probe.bundlePresent || probe.processRunning))
      ? formatMessage(GROK_NOT_INSTALLED_PILL_KEY)
      : null;

  // ---- 코메토 한 문장 (D11: 상태와 표정 1:1, 문장이 함께 간다) ----------------
  const waitingSubject: JoinWaitingSubject = join ? join.harness : "grok";
  const joinFailureText =
    joinFailure === null
      ? null
      : joinFailure.key === undefined
        ? joinFailure.raw
        : formatMessage(joinFailure.key);
  const joinedName =
    join?.agentDisplayName ||
    (mentionAgent && mentionAgent.displayName !== "" ? mentionAgent.displayName : formatMessage("onboarding.firstAgent.unnamedAgent"));
  const guide = ((): { state: GuideState; line: string; detail?: string } => {
    switch (step) {
      case "skipped":
        return { state: "skipped", line: formatMessage(AI_CONNECT_SKIPPED_KEY) };
      case "connect":
        if (joinFailure) return { state: "trouble", line: formatMessage(JOIN_ERROR_KEY) };
        if (joinPending || !join?.plan) {
          return { state: "checking", line: formatMessage(JOIN_CREATING_KEY) };
        }
        return {
          state: "awaiting",
          line: formatMessage(joinConnectKey(join.harness)),
          detail: formatMessage(joinConnectDetailKey(join.harness)),
        };
      case "issuing":
        return { state: "awaiting", line: formatMessage(AI_CONNECT_QUESTION_KEY) };
      case "detecting":
        return { state: "checking", line: formatMessage(joinWaitingKey(waitingSubject)) };
      case "cap-exceeded":
        return {
          state: "trouble",
          line: formatMessage(JOIN_CAP_KEY),
          detail: formatMessage(JOIN_CAP_DETAIL_KEY),
        };
      case "mention":
      case "done": {
        const joined = joinJoinedMessage(joinedName);
        return {
          state: "success",
          line: formatMessage(joined.key, joined.values),
          detail: personalDone
            ? formatMessage(JOIN_JOINED_PERSONAL_DETAIL_KEY)
            : join
              ? formatMessage(JOIN_JOINED_DETAIL_KEY)
              : undefined,
        };
      }
      default: {
        if (personalPending !== null) {
          return { state: "checking", line: formatMessage(PERSONAL_ENABLING_KEY) };
        }
        if (nonAdmin) {
          return {
            state: "awaiting",
            line: formatMessage(AI_CONNECT_NON_ADMIN_LINE_KEY),
            detail: formatMessage(AI_CONNECT_NON_ADMIN_DETAIL_KEY),
          };
        }
        if (joinFailureText !== null) return { state: "trouble", line: joinFailureText };
        if (showError) return { state: "trouble", line: formatMessage(AI_CONNECT_LIST_ERROR_KEY) };
        if (showOffline) return { state: "trouble", line: formatMessage(AI_CONNECT_OFFLINE_KEY) };
        if (surface === "rows") {
          if (harness.probes === null) {
            return { state: "checking", line: formatMessage(AI_CONNECT_PROBING_KEY) };
          }
          const ready = rows.find((id) => rowReady(id));
          if (ready && isSubscriptionRow(ready)) {
            return {
              state: "success",
              line: formatMessage(aiConnectFoundKey(ready)),
              detail: formatMessage(AI_CONNECT_QUESTION_DETAIL_KEY),
            };
          }
        }
        return {
          state: "awaiting",
          line: formatMessage(AI_CONNECT_QUESTION_KEY),
          detail: formatMessage(AI_CONNECT_QUESTION_DETAIL_KEY),
        };
      }
    }
  })();

  // 「나중에 AI에서…」는 온보딩의 약속이다. 그 자리에서 다시 연
  // 화면에는 필요 없다.
  const reentryLine = reentry ? null : (
    <p className="onboarding-reentry" data-testid="first-agent-reentry-line">
      {formatMessage(AI_CONNECT_REENTRY_KEY)}
    </p>
  );

  const skipButton = (
    <Button
      type="button"
      variant="ghost"
      className="ai-connect-skip"
      onClick={handleSkip}
      data-testid="first-agent-skip"
    >
      {formatMessage(reentry ? AI_CONNECT_CLOSE_KEY : AI_CONNECT_SKIP_KEY)}
    </Button>
  );

  const body = (() => {
    if (step === "skipped") {
      return (
        <div className="flex flex-col gap-3" data-testid="first-agent-skipped">
          <Button
            type="button"
            className={ONBOARDING_ACTION_CLASS}
            onClick={() => {
              // 건너뛰면 AI 허브가 아니라 첫 대화 채널(#general)에 내린다(#3697).
              // 빈 채널 소개의 「에이전트 연결」이 이어 가는 길이다.
              setFirstAgentResumeHash(`#${channelHref(welcomeChannelId)}`);
              finish("skipped");
            }}
            data-testid="first-agent-skipped-continue"
          >
            {formatMessage(AI_CONNECT_CONTINUE_KEY)}
          </Button>
        </div>
      );
    }

    if (pose === "one-time") {
      return (
        <div className="flex min-w-0 flex-col items-stretch gap-3">
          <OneTimeSecretCard
            headline={PAIRING_REVEAL_HEADLINE}
            warning={PAIRING_REVEAL_WARNING}
            notes={[PAIRING_REVEAL_SCOPE_NOTE]}
            secretLabel={formatMessage("onboarding.aiConnectCopy.credential")}
            secret={firstAgentCaptureSecret()}
            copyLabel={formatMessage("onboarding.firstAgent.copyCredential")}
            onDone={() => undefined}
            testId="hosted-pairing-card"
          />
          {reentryLine}
        </div>
      );
    }

    if (step === "issuing") return null;

    // 합류 ①·②·상한은 한 몸이다: 연결 명령 블록이 같은 자리에 남아 복사 상태와
    // 「터미널을 열지 못했습니다」 문장이 단계가 바뀌어도 살아 있다(design-review H3).
    if (step === "connect" || step === "detecting" || step === "cap-exceeded") {
      const testId =
        step === "connect"
          ? "first-agent-connect"
          : step === "detecting"
            ? "first-agent-detecting"
            : "first-agent-cap-exceeded";
      const blockSlot = join ? (
        joinFailure ? (
          <InlineBanner
            message={joinFailureText ?? ""}
            actionLabel={formatMessage(JOIN_RETRY_KEY)}
            onAction={() => {
              void startSubscriptionJoin(join.harness);
            }}
            testId="first-agent-connect-error"
          />
        ) : join.plan ? (
          <SubscriptionConnectBlock
            harness={join.harness}
            plan={join.plan}
            openAsPrimary={step === "connect"}
            onHandedOff={() => {
              if (step === "connect") setStep("detecting");
            }}
          />
        ) : (
          <div role="status" className="w-full" data-testid="first-agent-connect-pending">
            <Skeleton ready={false} rows={1} className="p-0" />
          </div>
        )
      ) : null;
      return (
        <div className="flex min-w-0 flex-col gap-3" data-testid={testId}>
          {blockSlot}
          {step === "detecting" && (
            <div role="status" className="flex min-w-0 flex-col gap-1">
              <p
                className="flex min-w-0 flex-wrap items-baseline gap-2 text-meta text-ink-muted"
                data-testid="first-agent-elapsed"
              >
                <span data-numeric>{elapsedLabel(detectStartedAtMs, nowMs)}</span>
                <span>{formatMessage("onboarding.firstAgent.pollWait", { count: String(Math.round(nextPollMs / 1000)) })}</span>
              </p>
              {!join && (
                <p className="break-keep text-body text-ink-muted">
                  {firstAgentDetectingDetail(formatMessage, "grok")}
                </p>
              )}
            </div>
          )}
          {step === "cap-exceeded" && (
            <p
              role="status"
              className="break-keep text-meta text-ink-muted"
              data-testid="first-agent-recheck-status"
            >
              {recheckStatus === null ? "" : formatMessage(recheckStatus)}
            </p>
          )}
          <div className="ai-connect-actions">
            {step === "cap-exceeded" && (
              <Button
                type="button"
                className={cn(ONBOARDING_ACTION_CLASS, "flex-1")}
                onClick={() => {
                  void handleRecheck();
                }}
                data-testid="first-agent-recheck"
              >
                {formatMessage(JOIN_RECHECK_KEY)}
              </Button>
            )}
            {join && step === "connect" && (
              <Button
                type="button"
                variant="ghost"
                className="ai-connect-skip"
                onClick={handleBackToList}
                data-testid="first-agent-back"
              >
                {formatMessage(JOIN_BACK_KEY)}
              </Button>
            )}
            {skipButton}
          </div>
          {reentryLine}
        </div>
      );
    }

    if (step === "mention" || step === "done") {
      const channelName = welcomeChannel?.name ?? "";
      const actionHref = channelHref(welcomeChannelId);
      return (
        <div className="flex w-full min-w-0 flex-col items-stretch gap-3" data-testid="first-agent-mention">
          {mentionAgent && mentionAgent.displayName !== "" && (
            <div className="ai-connect-joined">
              <div className="shrink-0">
                <Avatar member={rosterAgent} />
              </div>
              <div className="flex min-w-0 flex-1 flex-col gap-px" data-testid="first-agent-mention-column">
                <div className="flex min-w-0 items-baseline gap-2">
                  <TruncatingName
                    name={join?.agentDisplayName || mentionAgent.displayName}
                    className="min-w-0 truncate text-body font-semibold text-agent"
                    testId="first-agent-mention-name"
                  />
                  <span className="shrink-0 rounded-sm bg-agent-soft px-1 text-timestamp text-agent">
                    {FIRST_MENTION_AGENT_BADGE}
                  </span>
                </div>
                <TruncatingName
                  name={`@${pose === "sub-joined" ? firstAgentCaptureSubscription().agentHandle : mentionAgent.handle}`}
                  className="min-w-0 truncate text-meta text-ink-muted"
                  testId="first-agent-mention-handle"
                />
              </div>
            </div>
          )}
          {mentionApproved && channelName !== "" ? null : (
            <p className="break-keep text-meta text-ink-muted" data-testid="first-agent-channel-pending">
              {formatMessage(FIRST_AGENT_CHANNEL_PENDING_KEY)}{" "}
              <Link
                to={FIRST_AGENT_REENTRY_HREF}
                className="tap-target press inline-flex items-center whitespace-nowrap rounded-sm text-meta text-ink-muted underline underline-offset-2 hover:text-ink focus-visible:focus-ring"
                onClick={() => {
                  if (!reentry) setFirstAgentResumeHash(`#${FIRST_AGENT_REENTRY_HREF}`);
                  finish("skipped");
                }}
                data-testid="first-agent-reentry"
              >
                {formatMessage(FIRST_AGENT_REENTRY_LABEL_KEY)}
              </Link>
            </p>
          )}
          <Button
            type="button"
            className={ONBOARDING_ACTION_CLASS}
            onClick={handleMentionHandoff}
            data-testid="first-agent-mention-action"
            data-href={`#${actionHref}`}
          >
            {formatMessage(AI_CONNECT_CONTINUE_KEY)}
          </Button>
        </div>
      );
    }

    if (nonAdmin) {
      return (
        <div className="flex w-full min-w-0 flex-col items-stretch gap-3" data-testid="first-agent-non-admin">
          <Button
            type="button"
            className={ONBOARDING_ACTION_CLASS}
            onClick={() => {
              if (reentry) {
                handleSkip();
                return;
              }
              setFirstAgentResumeHash(`#${channelHref(welcomeChannelId)}`);
              finish("skipped");
            }}
            data-testid="first-agent-non-admin-continue"
          >
            {formatMessage(reentry ? AI_CONNECT_CLOSE_KEY : AI_CONNECT_CONTINUE_KEY)}
          </Button>
        </div>
      );
    }

    const primaryLocked = selected === null || listLocked || personalPending !== null;
    return (
      <div className="flex w-full min-w-0 flex-col items-stretch gap-3" data-testid="first-agent-cards">
        {showOffline && (
          <InlineBanner
            tone="neutral"
            message={<BlockedReason frame="keepListIssueLater" />}
            messageId={FIRST_AGENT_OFFLINE_REASON_ID}
            testId="first-agent-offline"
          />
        )}
        {showError && (
          <InlineBanner
            message={formatMessage(listError ?? FIRST_AGENT_LIST_ERROR_KEY)}
            messageId={FIRST_AGENT_ERROR_REASON_ID}
            actionLabel={formatMessage(FIRST_AGENT_RETRY_LABEL_KEY)}
            onAction={() => {
              setListError(null);
              void list.refetch();
            }}
            testId="first-agent-error"
          />
        )}
        {showLoading ? (
          <div role="status" className="flex w-full min-w-0 flex-col gap-3" data-testid="first-agent-loading">
            <p className="break-keep text-body text-ink-muted">{formatMessage("onboarding.firstAgent.loading")}</p>
            <div className="w-full min-w-0">
              <Skeleton ready={false} rows={3} className="p-0" />
            </div>
          </div>
        ) : (
          <>
            {surface === "desktop-only" && (
              <p className="ai-connect-note" data-testid="first-agent-desktop-only">
                <NoteIcon />
                <span>{formatMessage(AI_CONNECT_DESKTOP_ONLY_NOTE_KEY)}</span>
              </p>
            )}
            {surface === "server-off" && (
              <p className="ai-connect-note" data-testid="first-agent-server-off">
                <NoteIcon />
                <span>{formatMessage(AI_CONNECT_SERVER_OFF_NOTE_KEY)}</span>
              </p>
            )}
            <AiConnectList
              rows={rows}
              selected={selected}
              onSelect={setSelected}
              pill={harness.pill}
              disabledRows={pausedRows}
              onLoginOpen={setLoginFor}
              onRecheck={harness.recheck}
              grokPill={grokPill}
              locked={listLocked}
              probed={harness.probes !== null}
              describedBy={
                showOffline
                  ? FIRST_AGENT_OFFLINE_REASON_ID
                  : showError
                    ? FIRST_AGENT_ERROR_REASON_ID
                    : undefined
              }
            />
            {surface === "rows" && (
              <p className="ai-connect-note" data-testid="first-agent-boundary-note">
                <NoteIcon />
                <span>{formatMessage(AI_CONNECT_BOUNDARY_NOTE_KEY)}</span>
              </p>
            )}
            <CohostedModelLogin workspaceId={workspaceId} offline={showOffline} />
            <div className="ai-connect-actions">
              <Button
                type="button"
                className={cn(
                  ONBOARDING_ACTION_CLASS,
                  "flex-1",
                  primaryLocked &&
                    "pointer-events-none cursor-default opacity-50 hover:opacity-50 aria-disabled:active:transform-none"
                )}
                aria-disabled={primaryLocked || undefined}
                onClick={() => {
                  if (primaryLocked || selected === null) return;
                  handlePick(selected);
                }}
                data-testid="first-agent-continue"
              >
                {formatMessage(primaryActionKey(selected))}
              </Button>
              {skipButton}
            </div>
          </>
        )}
        {reentryLine}
      </div>
    );
  })();

  return (
    <OnboardingFrame
      top={
        <header
          className="onboarding-step-chrome"
          data-testid="onboarding-step-chrome"
          {...titlebarDragProps(IS_TAURI)}
        >
          {reentry ? (
            <Button
              type="button"
              variant="ghost"
              data-testid="ai-connect-reentry-back"
              onPointerDown={(event) => event.stopPropagation()}
              onClick={() => {
                // 합류 중간 단계에서는 한 단계(목록)로, 목록에서는 출발지로 (design-review M1).
                if (step !== "cards" && step !== "skipped") {
                  handleBackToList();
                  return;
                }
                closeReentry(aiConnectReturnHash(reentryFrom));
              }}
            >
              <ArrowLeft aria-hidden="true" />
              {formatMessage(AI_CONNECT_BACK_KEY)}
            </Button>
          ) : (
            <span />
          )}
          <OnboardingDots dots={dots} />
          <span aria-hidden="true" />
        </header>
      }
    >
      <OnboardingSlideTransition transitionKey={transitionKey} className="flex w-full justify-center">
        <div
          className="onboarding-frame-col ai-connect-col"
          data-testid="first-agent-stage"
          data-step={step}
          role="region"
          aria-labelledby={FIRST_AGENT_HEADING_ID}
        >
          <KomettoGuide
            as="h1"
            expression={expressionForState(guide.state)}
            line={guide.line}
            detail={guide.detail}
            lineRef={headingRef}
            lineTestId={FIRST_AGENT_HEADING_ID}
            lineId={FIRST_AGENT_HEADING_ID}
          />
          {body}
        </div>
      </OnboardingSlideTransition>
      <HostedAgentWizard
        open={wizardOpen && pose === null}
        onOpenChange={(open) => {
          setWizardOpen(open);
          if (!open && step === "issuing" && connectionId === null) {
            setStep("cards");
            setLaunch(null);
          }
        }}
        opener={null}
        launch={launch}
        entry="settings"
        onPairingSaved={(id) => {
          setConnectionId(id);
          setWizardOpen(false);
          setDetectStartedAtMs(Date.now());
          setNextPollMs(DETECT_INITIAL_MS);
          refreshRoster();
          setStep("detecting");
        }}
      />
      <HarnessLoginDialog
        harness={loginFor}
        onClose={closeLogin}
        onConnected={harness.recheck}
        onFallbackStarted={harness.startLoginWatch}
        fixture={loginFixture}
      />
    </OnboardingFrame>
  );
}

function NoteIcon() {
  return <CircleAlert className="ai-connect-note-icon" aria-hidden="true" strokeWidth={2} />;
}
