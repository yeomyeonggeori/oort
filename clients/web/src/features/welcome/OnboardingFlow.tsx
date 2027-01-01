import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { onlineManager } from "@tanstack/react-query";
import { ArrowLeft, ArrowRight } from "lucide-react";
import {
  callReadiness,
  type HostToolLogin,
} from "@momo/core/features/auth/callReadiness";
import {
  fetchHumanControlSignatureRequired,
  listDeviceKeys,
} from "@momo/core/features/auth/deviceKeys";
import { toolKeyForHarness } from "@momo/core/features/auth/personalAgentCall";
import { PERSONAL_HARNESS_WIRE } from "@momo/core/features/ai/harnessCard";
import type { LocalHarnessId } from "@momo/core/features/hostedAgents/detect";
import { harnessPill } from "@momo/core/features/onboarding/aiConnect";
import {
  currentOnboardingStep,
  finishOnboardingFlow,
  nextOnboardingStep,
  ONBOARDING_FLOW_STEPS,
  onboardingFlowProgress,
  previousOnboardingStep,
  resumeOnboardingFlow,
  skipOnboardingFlow,
  type OnboardingFlowState,
  type OnboardingFlowStepId,
} from "@momo/core/features/onboarding/flow";
import {
  fetchWorkToolProfiles,
  resolveServerBaseUrl,
} from "@momo/core/features/settings/api";
import {
  workHostOwnership,
  type WorkHostAccount,
} from "@momo/core/features/settings/thisMacHost";
import { fetchWorkHosts } from "@momo/core/lib/api";
import { isCurrentSession, sessionStamp } from "@momo/core/lib/sessionStamp";
import { useSession } from "@/app/session";
import { titlebarDragProps } from "@/app/sidebarPane";
import { Button } from "@/design/ui/button";
import { createPersonalAgentPort } from "@/features/aiHub/tools/personalAgentPort";
import { OnboardingSlideTransition } from "@/features/auth/OnboardingSlideTransition";
import type { OnboardingTransitionDirection } from "@/features/auth/onboardingFlow";
import { OnboardingDots } from "@/features/onboarding/guide/OnboardingDots";
import { usePrefersReducedMotion } from "@/design/hooks/usePrefersReducedMotion";
import { useFormatMessage } from "@/i18n/useFormatMessage";
import { accountClaimOf, currentAccountClaim, getAccountLedger } from "@/lib/session";
import { desktopDeviceKey, desktopWorkHost, detectLocalTools, isDesktop } from "@/lib/tauri";
import { FirstAgentStage } from "./FirstAgentStage";
import { setFirstAgentResumeHash, writeFirstAgentMarker } from "./firstAgentStore";
import { OnboardingAccessStep } from "./OnboardingAccessStep";
import { OnboardingDoneStep } from "./OnboardingDoneStep";
import { OnboardingLookStep } from "./OnboardingLookStep";
import {
  OnboardingAsideContext,
  OnboardingFlowSlotContext,
  type OnboardingAsideHost,
  type OnboardingConnectedContext,
  type OnboardingFlowSlot,
  type OnboardingStepActions,
  type OnboardingStepFrame,
} from "./onboardingFlowSlot";
import {
  clearOnboardingFlowStep,
  markOnboardingSeenOnThisDevice,
  readOnboardingFlowStep,
  writeOnboardingFlowStep,
} from "./onboardingFlowStore";
import { OnboardingWelcomeStep } from "./OnboardingWelcomeStep";
import { useOnboardingOffline } from "./useOnboardingCallReadiness";
import { useWelcomeChannelId, welcomeChannelHash } from "./useWelcomeChannel";

// =============================================================================
// 들어온 뒤 온보딩의 틀 (#6725 뼈대 → #6816 틀, ADR-0193 2026-12-10 증보 D20 · D21 · D22).
// 앱보다 앞에 서서 단계 목록(`ONBOARDING_FLOW_STEPS`)을 한 틀 안에서 차례로 세우고, 끝나거나
// 건너뛰면 `onLeave`로 앱(첫 대화)에 넘긴다.
//
// - 위쪽: 단계 점만(창 머리 줄 · 로고 없음). 점 수 = 단계 목록의 수, 낭독은 「N단계 가운데 M단계」.
//   맥 앱에서는 이 줄이 창을 끄는 자리다(신호등이 그 위에 뜬다).
// - 가운데: 장. 장이 바뀌면 초점은 새 장의 제목(h1)으로 간다. 넘김 움직임은 「움직임 줄이기」에서 꺼진다.
// - 아래: 「지금은 건너뛰기」 · 「이전」 · 「계속」(끝 장은 「oort 시작하기」). 첫 장에는 「이전」이,
//   끝 장에는 「지금은 건너뛰기」가 없다. DOM 차례가 곧 Tab 차례다(내용 → 건너뛰기 → 이전 → 계속).
//   보이는 차례는 CSS가 정한다(이동 줄이 위, 건너뛰기가 아래).
// - 오른쪽 자리(#8091): 장이 칸을 세울 때만 열린다(`OnboardingAside`). 창 크기는 바꾸지 않고, 점 · 장 ·
//   이동 줄이 함께 왼쪽으로 비켜선다.
// - Enter: 장의 단추 · 입력 · 대화 상자 밖에서 누르면 주 단추다.
//
// 끝 · 건너뜀의 표지(첫 에이전트 표지 · 첫 대화 주소)는 이 틀이 떠날 때 한 번 쓴다. 장이 자기 일로
// 먼저 쓴 표지는 그대로 둔다(끝냄이 건너뜀보다 강하다, `writeFirstAgentMarker`).
// =============================================================================

type Step = OnboardingFlowStepId;

const HEADING_ID: Readonly<Record<Exclude<Step, "local-agent">, string>> = {
  welcome: "onboarding-welcome-heading",
  look: "onboarding-look-heading",
  access: "onboarding-access-heading",
  done: "onboarding-done-heading",
};

const INTERACTIVE_TARGET =
  'button, a[href], input, textarea, select, summary, [role="button"], [role="link"], [role="checkbox"], [role="radio"], [role="switch"], [role="tab"], [role="menuitem"], [role="option"], [contenteditable=""], [contenteditable="true"]';

/** Enter가 주 단추로 갈 자리인가. 단추 · 입력 · 대화 상자 안의 Enter는 그 자리의 것이다. */
function enterGoesToPrimary(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.key !== "Enter") return false;
  if (event.defaultPrevented || event.nativeEvent.isComposing) return false;
  // 누르고 있는 Enter의 되풀이는 장을 연달아 넘겨 끝까지 가 버린다(끝냄 표지까지). 한 번 누름만 받는다.
  if (event.repeat) return false;
  if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return false;
  const target = event.target;
  if (!(target instanceof Element)) return true;
  if (target.closest('[role="dialog"], [role="alertdialog"]') !== null) return false;
  return target.closest(INTERACTIVE_TARGET) === null;
}

export function OnboardingFlow({ onLeave }: { onLeave: () => void }) {
  const formatMessage = useFormatMessage();
  const { workspaceId, session } = useSession();
  const welcomeChannelId = useWelcomeChannelId(workspaceId);
  const desktop = isDesktop();
  const offline = useOnboardingOffline();
  const reducedMotion = usePrefersReducedMotion();
  const [state, setState] = useState<OnboardingFlowState<Step>>(() =>
    resumeOnboardingFlow(ONBOARDING_FLOW_STEPS, readOnboardingFlowStep())
  );
  const [direction, setDirection] = useState<OnboardingTransitionDirection>("forward");
  const [connectedHandle, setConnectedHandle] = useState<string | null>(null);
  const [primaryDeemphasized, setPrimaryDeemphasized] = useState(false);
  const [stepFrame, setStepFrame] = useState<OnboardingStepFrame | null>(null);
  const [asideElement, setAsideElement] = useState<HTMLElement | null>(null);
  const [asideOpen, setAsideOpen] = useState(false);

  const stepActionsRef = useRef<OnboardingStepActions | null>(null);
  const connectedContextRef = useRef<OnboardingConnectedContext | null>(null);
  const doneCandidateHandleRef = useRef<string | null>(null);
  const doneOfflinePendingRef = useRef(false);
  const doneVerifySeqRef = useRef(0);
  const mountedRef = useRef(true);
  const offlineRef = useRef(offline);
  offlineRef.current = offline;
  const primaryRef = useRef<HTMLButtonElement>(null);
  const stageRef = useRef<HTMLDivElement>(null);

  // 넘기는 손은 부르는 쪽이 렌더마다 새로 만든다. 끝난 흐름을 두 번 넘기지 않게 한 번만 부른다.
  const leaveRef = useRef(onLeave);
  useEffect(() => {
    leaveRef.current = onLeave;
  }, [onLeave]);
  const leftRef = useRef(false);
  const welcomeChannelRef = useRef(welcomeChannelId);
  useEffect(() => {
    welcomeChannelRef.current = welcomeChannelId;
  }, [welcomeChannelId]);

  useEffect(() => {
    const step = currentOnboardingStep(state);
    if (step !== null) {
      writeOnboardingFlowStep(step);
      return;
    }
    if (leftRef.current || state.kind !== "finished") return;
    leftRef.current = true;
    // 끝 · 건너뜀: 첫 에이전트 표지(게이트가 읽는다)와 첫 대화 주소를 남기고, 멈춘 장을 지우고,
    // 이 기기에 「본 것」을 남긴 뒤 앱(첫 대화)으로. 어느 장에서 떠나도 같은 차례다.
    writeFirstAgentMarker(workspaceId, state.how === "done" ? "done" : "skipped");
    setFirstAgentResumeHash(welcomeChannelHash(welcomeChannelRef.current));
    clearOnboardingFlowStep();
    markOnboardingSeenOnThisDevice();
    leaveRef.current();
  }, [state, workspaceId]);

  const next = useCallback(() => {
    setDirection("forward");
    setState((current) => nextOnboardingStep(ONBOARDING_FLOW_STEPS, current));
  }, []);
  const back = useCallback(() => {
    setDirection("backward");
    setState((current) => previousOnboardingStep(ONBOARDING_FLOW_STEPS, current));
  }, []);
  const skip = useCallback(() => {
    setState((current) => skipOnboardingFlow(current));
  }, []);
  const finish = useCallback(() => {
    setState((current) => finishOnboardingFlow(current));
  }, []);

  const step = currentOnboardingStep(state);
  const stepRef = useRef<Step | null>(step);
  stepRef.current = step;
  const progress = onboardingFlowProgress(ONBOARDING_FLOW_STEPS, state);
  const isLast = progress?.isLast ?? false;

  const primaryDisabled = step === "local-agent" && stepFrame?.primaryDisabled === true;
  const primary = useCallback(() => {
    if (primaryDisabled) return;
    if (step === "local-agent" && stepActionsRef.current) {
      stepActionsRef.current.primary();
      return;
    }
    if (isLast) {
      finish();
      return;
    }
    next();
  }, [finish, isLast, next, primaryDisabled, step]);

  const backFromFrame = useCallback(() => {
    if (step === "local-agent" && stepActionsRef.current?.back?.()) return;
    back();
  }, [back, step]);

  const skipFromFrame = useCallback(() => {
    if (step === "local-agent" && stepActionsRef.current) {
      stepActionsRef.current.skip();
      return;
    }
    skip();
  }, [skip, step]);

  const slot = useMemo<OnboardingFlowSlot>(
    () => ({
      setStepActions: (actions) => {
        stepActionsRef.current = actions;
        if (actions === null) setPrimaryDeemphasized(false);
      },
      setStepFrame,
      focusPrimary: () => primaryRef.current?.focus(),
      reportConnected: (handle, context) => {
        doneCandidateHandleRef.current = handle;
        connectedContextRef.current = handle === null ? null : (context ?? connectedContextRef.current);
        setConnectedHandle((prev) => (prev === handle ? prev : handle));
      },
      setPrimaryDeemphasized: (deemphasized) => {
        setPrimaryDeemphasized((prev) => (prev === deemphasized ? prev : deemphasized));
      },
    }),
    []
  );

  const aside = useMemo<OnboardingAsideHost>(
    () => ({ element: asideElement, setOpen: setAsideOpen }),
    [asideElement]
  );

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  // MA9 High 4: 끝 장에 머무는 동안에도 앱이 다시 앞에 오거나(focus / visibilitychange)
  // 오프라인에서 돌아오면 먼저 완료 표시를 내리고, 같은 회차의 필수 응답이 모두 정상일 때만 복원한다.
  const reverifyOnDone = useCallback(async () => {
    if (stepRef.current !== "done" || !desktop) return;
    const expectedHandle = doneCandidateHandleRef.current;
    if (expectedHandle === null) return;
    const isOfflineNow = (): boolean =>
      offlineRef.current ||
      !onlineManager.isOnline() ||
      (typeof navigator !== "undefined" && navigator.onLine === false);
    const seq = ++doneVerifySeqRef.current;
    setConnectedHandle(null);
    if (isOfflineNow()) {
      doneOfflinePendingRef.current = true;
      return;
    }
    doneOfflinePendingRef.current = false;

    const selfId = session.member.id;
    const startStamp = sessionStamp();
    const startServer = resolveServerBaseUrl();
    const ctx = connectedContextRef.current;
    const port = ctx?.port ?? createPersonalAgentPort(workspaceId);
    const isAdmin = ctx?.isAdmin ?? false;
    const safe = <T,>(promise: Promise<T>): Promise<T | null> => promise.catch(() => null);

    const [
      probes,
      signatureRequired,
      deviceLocal,
      deviceKeys,
      thisMac,
      hosts,
      personalList,
      toolProfiles,
    ] = await Promise.all([
      safe(detectLocalTools()),
      safe(fetchHumanControlSignatureRequired(workspaceId)),
      safe(desktopDeviceKey.status(workspaceId)),
      safe(listDeviceKeys(workspaceId)),
      safe(desktopWorkHost.status()),
      safe(fetchWorkHosts(workspaceId)),
      safe(port.list()),
      isAdmin ? safe(fetchWorkToolProfiles(workspaceId)) : Promise.resolve(null),
    ]);

    if (!mountedRef.current || stepRef.current !== "done" || doneVerifySeqRef.current !== seq) {
      return;
    }
    if (
      !isCurrentSession(startStamp) ||
      resolveServerBaseUrl() !== startServer ||
      isOfflineNow()
    ) {
      return;
    }
    if (personalList === null || personalList.state !== "ok") return;

    const expectedWire = ctx ? PERSONAL_HARNESS_WIRE[ctx.harness] : null;
    const matchedAgent = personalList.agents.find(
      (agent) =>
        agent.enabled &&
        agent.handle === expectedHandle &&
        (expectedWire === null || agent.harness === expectedWire)
    );
    if (!matchedAgent) return;

    const harness: LocalHarnessId =
      ctx?.harness ?? (matchedAgent.harness === "codex" ? "codex" : "claude");
    const rawProbe = probes?.find((item) => item.id === harness) ?? null;
    const pill = harnessPill(
      rawProbe ? { id: harness, installed: rawProbe.installed, auth: rawProbe.auth } : null
    );
    if (harness === "codex") {
      if (pill === "checking" || pill === "install") return;
    } else if (pill !== "ready") {
      return;
    }

    const localToolLogin: HostToolLogin =
      pill === "ready"
        ? "logged_in"
        : pill === "login"
          ? "login_required"
          : "unknown";

    const signingDevice: Parameters<typeof callReadiness>[0]["signingDevice"] =
      deviceLocal !== null && deviceKeys !== null
        ? { kind: "value", value: { local: deviceLocal, keys: deviceKeys } }
        : { kind: "unknown" };

    let localHost: Parameters<typeof callReadiness>[0]["localHost"] = { kind: "unknown" };
    if (thisMac !== null) {
      const accounts = (getAccountLedger()?.rows ?? [])
        .map((line) => accountClaimOf(line.slot))
        .filter((account): account is WorkHostAccount => account !== null);
      const ownership = workHostOwnership(thisMac, currentAccountClaim(), accounts);
      localHost = {
        kind: "value",
        value: { status: thisMac, ownership, allowedTools: thisMac.allowedTools ?? null },
      };
    }

    const wireHarness = PERSONAL_HARNESS_WIRE[harness];
    const toolKey = toolKeyForHarness(wireHarness);
    let toolProfileEnabled: boolean | null = null;
    if (toolProfiles !== null) {
      const found = toolProfiles.find((profile) => toolKeyForHarness(profile.toolKey) === toolKey);
      toolProfileEnabled = found ? found.enabled : false;
    }

    const readiness = callReadiness({
      client: "desktop",
      signatureRequired,
      signingDevice,
      localHost,
      hosts: hosts ?? undefined,
      selfId,
      workspaceId,
      serverOrigin: startServer,
      harness: wireHarness,
      codexAttempt: ctx?.codexAttempt,
      localToolLogin,
      toolProfileEnabled,
      verifyThisMacOwnership: true,
    });

    if (readiness.ready) {
      setConnectedHandle(expectedHandle);
    }
  }, [desktop, session.member.id, workspaceId]);

  useEffect(() => {
    if (step !== "done" || !desktop) return;
    const onResume = () => {
      if (document.visibilityState === "hidden") return;
      void reverifyOnDone();
    };
    window.addEventListener("focus", onResume);
    document.addEventListener("visibilitychange", onResume);
    return () => {
      doneVerifySeqRef.current += 1;
      doneOfflinePendingRef.current = false;
      window.removeEventListener("focus", onResume);
      document.removeEventListener("visibilitychange", onResume);
    };
  }, [step, desktop, reverifyOnDone]);

  // 끝 장 진입 시점·체류 중 오프라인이면 창 복귀 없이도 완료 칩을 즉시 내리고,
  // 온라인으로 돌아오면 최신 재검증을 마친 뒤에만 복원한다.
  useEffect(() => {
    if (step !== "done" || !desktop) return;
    if (offline) {
      doneVerifySeqRef.current += 1;
      setConnectedHandle(null);
      if (doneCandidateHandleRef.current !== null) {
        doneOfflinePendingRef.current = true;
      }
      return;
    }
    if (doneOfflinePendingRef.current) {
      doneOfflinePendingRef.current = false;
      void reverifyOnDone();
    }
  }, [step, desktop, offline, reverifyOnDone]);

  // 장이 바뀌면(처음 설 때도) 초점은 새 장의 제목으로 가고, 틀 주 단추 낮춤 상태는 초기화한다.
  useEffect(() => {
    setPrimaryDeemphasized(false);
    if (step === null) return;
    stageRef.current?.querySelector<HTMLElement>("h1")?.focus({ preventScroll: true });
  }, [step]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      if (!enterGoesToPrimary(event)) return;
      event.preventDefault();
      primary();
    },
    [primary]
  );

  if (step === null) return null;

  let content;
  switch (step) {
    case "welcome":
      content = <OnboardingWelcomeStep headingId={HEADING_ID.welcome} />;
      break;
    case "look":
      content = <OnboardingLookStep headingId={HEADING_ID.look} />;
      break;
    case "access":
      content = <OnboardingAccessStep headingId={HEADING_ID.access} desktop={desktop} />;
      break;
    case "local-agent":
      content = <FirstAgentStage onContinue={next} onSkip={skip} mode="onboarding" />;
      break;
    case "done":
      content = (
        <OnboardingDoneStep
          headingId={HEADING_ID.done}
          desktop={desktop}
          connectedHandle={offline ? null : connectedHandle}
        />
      );
      break;
  }

  const canGoBack = progress?.canGoBack ?? false;
  const skipHidden = step === "local-agent" && stepFrame?.skipHidden === true;
  const skipKey = (step === "local-agent" && stepFrame?.skipKey) || "onboarding.flow.skip";
  return (
    <OnboardingFlowSlotContext.Provider value={slot}>
      <OnboardingAsideContext.Provider value={aside}>
        <div
          className="onboarding-flow onboarding-canvas text-ink"
          data-testid="onboarding-flow"
          data-step={step}
          onKeyDown={onKeyDown}
        >
          <div className="onboarding-canvas-stars" aria-hidden="true" />
          <div className="onboarding-flow-main">
            <div className="onboarding-flow-top" data-testid="onboarding-flow-top" {...titlebarDragProps(desktop)}>
              <OnboardingDots dots={progress} />
            </div>
            <div className="onboarding-flow-stage" ref={stageRef} data-testid="onboarding-flow-stage">
              <OnboardingSlideTransition
                transitionKey={step}
                direction={direction}
                effect={reducedMotion ? "none" : "line-slide"}
                className="onboarding-flow-content"
              >
                {content}
              </OnboardingSlideTransition>
            </div>
            <div className="onboarding-flow-foot" data-testid="onboarding-flow-foot">
              {!isLast && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className={skipHidden ? "tap-target invisible" : "tap-target text-ink-muted"}
                  onClick={skipFromFrame}
                  data-testid="onboarding-flow-skip"
                >
                  {formatMessage(skipKey)}
                </Button>
              )}
              <div className="onboarding-flow-nav">
                {canGoBack && (
                  <Button
                    type="button"
                    variant="secondary"
                    size="icon"
                    className="tap-target"
                    aria-label={formatMessage("onboarding.flow.back")}
                    onClick={backFromFrame}
                    data-testid="onboarding-flow-back"
                  >
                    <ArrowLeft aria-hidden="true" />
                  </Button>
                )}
                <Button
                  ref={primaryRef}
                  type="button"
                  variant={!isLast && primaryDeemphasized ? "secondary" : "default"}
                  size={isLast ? "lg" : "default"}
                  disabled={primaryDisabled}
                  onClick={primary}
                  data-testid="onboarding-flow-next"
                  data-last={isLast ? "true" : undefined}
                >
                  {formatMessage(isLast ? "onboarding.flow.start" : "onboarding.flow.continue")}
                  {!isLast && <ArrowRight aria-hidden="true" />}
                </Button>
              </div>
            </div>
          </div>
          <div
            ref={setAsideElement}
            className="onboarding-flow-aside"
            data-testid="onboarding-flow-aside"
            data-open={asideOpen ? "" : undefined}
          />
        </div>
      </OnboardingAsideContext.Provider>
    </OnboardingFlowSlotContext.Provider>
  );
}
