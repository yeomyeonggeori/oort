import { useCallback, useEffect, useRef, useState } from "react";
import {
  currentOnboardingStep,
  nextOnboardingStep,
  ONBOARDING_FLOW_STEPS,
  resumeOnboardingFlow,
  skipOnboardingFlow,
  type OnboardingFlowState,
  type OnboardingFlowStepId,
} from "@momo/core/features/onboarding/flow";
import { FirstAgentStage } from "./FirstAgentStage";
import {
  clearOnboardingFlowStep,
  markOnboardingSeenOnThisDevice,
  readOnboardingFlowStep,
  writeOnboardingFlowStep,
} from "./onboardingFlowStore";

// =============================================================================
// 들어온 뒤 온보딩의 문(#6725). 앱보다 앞에 서서 단계 목록(`ONBOARDING_FLOW_STEPS`)을
// 차례로 세우고, 끝나거나 건너뛰면 `onLeave`로 앱(첫 대화)에 넘긴다.
//
// 이 칸은 뼈대다: 화면 틀은 그대로이고 장은 지금 있는 「내 컴퓨터의 에이전트」 하나다.
// 장마다 스스로의 표지(첫 에이전트 표지 · 넘길 주소)는 그 장이 쓰고, 이 문은 멈춘 장 ·
// 이 기기의 「본 것」 표지만 쓴다.
// =============================================================================

type Step = OnboardingFlowStepId;

export function OnboardingFlow({ onLeave }: { onLeave: () => void }) {
  const [state, setState] = useState<OnboardingFlowState<Step>>(() =>
    resumeOnboardingFlow(ONBOARDING_FLOW_STEPS, readOnboardingFlowStep())
  );

  // 넘기는 손은 부르는 쪽이 렌더마다 새로 만든다. 끝난 흐름을 두 번 넘기지 않게 한 번만 부른다.
  const leaveRef = useRef(onLeave);
  useEffect(() => {
    leaveRef.current = onLeave;
  }, [onLeave]);
  const leftRef = useRef(false);

  useEffect(() => {
    const step = currentOnboardingStep(state);
    if (step !== null) {
      writeOnboardingFlowStep(step);
      return;
    }
    if (leftRef.current) return;
    leftRef.current = true;
    // 끝 · 건너뜀: 멈춘 장을 지우고 이 기기에 「본 것」을 남긴 뒤 앱(첫 대화)으로.
    clearOnboardingFlowStep();
    markOnboardingSeenOnThisDevice();
    leaveRef.current();
  }, [state]);

  const next = useCallback(() => {
    setState((current) => nextOnboardingStep(ONBOARDING_FLOW_STEPS, current));
  }, []);
  const skip = useCallback(() => {
    setState((current) => skipOnboardingFlow(current));
  }, []);

  const step = currentOnboardingStep(state);
  if (step === null) return null;
  switch (step) {
    case "local-agent":
      return <FirstAgentStage onContinue={next} onSkip={skip} mode="onboarding" />;
  }
}
