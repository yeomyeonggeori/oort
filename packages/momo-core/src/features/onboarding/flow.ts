// =============================================================================
// 들어온 뒤 온보딩의 단계 모형 (#6725).
//
// 가입 · 로그인으로 들어온 다음, 앱보다 앞에 서는 온보딩을 「단계 목록 하나」로 센다.
// 화면 없이 시험할 수 있는 순수 함수만 둔다: 지금 단계 · 다음 · 이전 · 건너뛰기 · 끝 ·
// 이어 하기 · 점. 단계를 목록에 더하면 차례 · 점 수 · 이전/다음이 함께 맞아진다.
//
// 로그인 전 · claim 뒤의 점 줄(`guide.ts`의 `onboardingDotScreens`)과는 따로 산다.
// 화면에 그리는 점은 아직 그 점 줄이고, 이 모형의 점은 새 틀이 들어올 때 읽는다.
//
// 저장은 플랫폼 몫이다. 여기서는 저장된 단계 id를 받아 어디서 이어 갈지만 정한다.
// 이어 하기는 id로 한다(자리 번호가 아니다): 뒤 칸이 단계를 끼워 넣어도 멈춘 장으로 돌아간다.
// =============================================================================

import { onboardingDotsLabel, type OnboardingDotState, type OnboardingDots } from "./guide";

/**
 * 들어온 뒤 온보딩의 단계 목록(ADR-0193 2026-12-10 증보 D20 · D21). 지금은 환영(O1) → 모양(O2, #6839) →
 * 「내 컴퓨터의 에이전트」(O4) → 끝(O5) 넷이다. 연동과 권한(O3)은 그 칸이 이 목록에 끼운다(차례가 곧
 * 화면 차례이고, 점 수는 이 목록의 길이다).
 */
export const ONBOARDING_FLOW_STEPS = ["welcome", "look", "local-agent", "done"] as const;

export type OnboardingFlowStepId = (typeof ONBOARDING_FLOW_STEPS)[number];

/** 끝난 방식. 끝냄은 건너뜀보다 강하다(이미 끝낸 흐름을 건너뜀으로 낮추지 않는다). */
export type OnboardingFlowEnd = "done" | "skipped";

export type OnboardingFlowState<Id extends string = string> =
  | { readonly kind: "step"; readonly step: Id }
  | { readonly kind: "finished"; readonly how: OnboardingFlowEnd };

function finished(how: OnboardingFlowEnd): OnboardingFlowState<never> {
  return { kind: "finished", how };
}

/** 처음부터. 단계가 하나도 없으면 곧장 끝(끝냄)이다. */
export function startOnboardingFlow<Id extends string>(
  steps: readonly Id[]
): OnboardingFlowState<Id> {
  const first = steps[0];
  return first === undefined ? finished("done") : { kind: "step", step: first };
}

/**
 * 저장된 단계 id에서 이어 간다. 목록에 없는 id(옛 판이 남긴 값 · 빠진 장)와 빈 값은
 * 처음부터다.
 */
export function resumeOnboardingFlow<Id extends string>(
  steps: readonly Id[],
  saved: string | null | undefined
): OnboardingFlowState<Id> {
  if (typeof saved === "string") {
    const match = steps.find((step) => step === saved);
    if (match !== undefined) return { kind: "step", step: match };
  }
  return startOnboardingFlow(steps);
}

/** 지금 단계 id. 끝났으면 null. */
export function currentOnboardingStep<Id extends string>(
  state: OnboardingFlowState<Id>
): Id | null {
  return state.kind === "step" ? state.step : null;
}

function indexOf<Id extends string>(steps: readonly Id[], state: OnboardingFlowState<Id>): number {
  return state.kind === "step" ? steps.indexOf(state.step) : -1;
}

/** 다음 단계. 마지막 단계의 다음은 끝(끝냄)이다. 끝난 흐름은 그대로다. */
export function nextOnboardingStep<Id extends string>(
  steps: readonly Id[],
  state: OnboardingFlowState<Id>
): OnboardingFlowState<Id> {
  if (state.kind === "finished") return state;
  const index = indexOf(steps, state);
  if (index < 0) return startOnboardingFlow(steps);
  const next = steps[index + 1];
  return next === undefined ? finished("done") : { kind: "step", step: next };
}

/** 이전 단계. 첫 단계에서는 그대로다. 끝난 흐름은 그대로다. */
export function previousOnboardingStep<Id extends string>(
  steps: readonly Id[],
  state: OnboardingFlowState<Id>
): OnboardingFlowState<Id> {
  if (state.kind === "finished") return state;
  const index = indexOf(steps, state);
  if (index <= 0) return index < 0 ? startOnboardingFlow(steps) : state;
  return { kind: "step", step: steps[index - 1]! };
}

/** 「지금은 건너뛰기」: 어느 단계에서든 끝(건너뜀)이다. 이미 끝낸 흐름은 낮추지 않는다. */
export function skipOnboardingFlow<Id extends string>(
  state: OnboardingFlowState<Id>
): OnboardingFlowState<Id> {
  if (state.kind === "finished") return state;
  return finished("skipped");
}

/** 끝(끝냄). 어느 단계에서든. */
export function finishOnboardingFlow<Id extends string>(
  _state: OnboardingFlowState<Id>
): OnboardingFlowState<Id> {
  return finished("done");
}

export type OnboardingFlowProgress = OnboardingDots & {
  readonly canGoBack: boolean;
  readonly isLast: boolean;
};

/**
 * 지금 단계의 점 · 이전/다음 가능 여부. 끝났거나 목록에 없는 단계면 null이다.
 * 점 수는 목록의 길이 그대로다.
 */
export function onboardingFlowProgress<Id extends string>(
  steps: readonly Id[],
  state: OnboardingFlowState<Id>
): OnboardingFlowProgress | null {
  const index = indexOf(steps, state);
  if (index < 0) return null;
  const total = steps.length;
  const current = index + 1;
  const dots: OnboardingDotState[] = steps.map((_, i) =>
    i < index ? "done" : i === index ? "current" : "todo"
  );
  return {
    total,
    current,
    dots,
    labelRef: onboardingDotsLabel(total, current),
    canGoBack: index > 0,
    isLast: index === total - 1,
  };
}
