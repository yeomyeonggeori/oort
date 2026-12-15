import { describe, expect, it } from "vitest";
import {
  currentOnboardingStep,
  finishOnboardingFlow,
  nextOnboardingStep,
  ONBOARDING_FLOW_STEPS,
  onboardingFlowProgress,
  previousOnboardingStep,
  resumeOnboardingFlow,
  skipOnboardingFlow,
  startOnboardingFlow,
  type OnboardingFlowState,
} from "./flow";

// 뒤 칸이 장을 끼웠을 때의 모양. 화면 이름이 아니라 차례만 재는 표본이다.
const THREE = ["first", "middle", "last"] as const;
type ThreeId = (typeof THREE)[number];

function at(step: ThreeId): OnboardingFlowState<ThreeId> {
  return { kind: "step", step };
}

type FlowId = (typeof ONBOARDING_FLOW_STEPS)[number];
function at3(step: FlowId): OnboardingFlowState<FlowId> {
  return { kind: "step", step };
}

describe("들어온 뒤 온보딩의 단계 목록 (#6725)", () => {
  it("지금 목록은 환영 → 모양 → 연동과 권한 → 에이전트 연결 → 끝 다섯이다(#6816 · #6839 · #7438). 환영이 첫 장, 끝 장이 마지막이다", () => {
    expect(ONBOARDING_FLOW_STEPS).toEqual(["welcome", "look", "access", "local-agent", "done"]);
    // 모양 장은 환영 바로 다음, 연동과 권한은 모양 바로 다음, 에이전트 연결은 연동과 권한 바로 다음이다.
    expect(currentOnboardingStep(nextOnboardingStep(ONBOARDING_FLOW_STEPS, at3("welcome")))).toBe("look");
    expect(currentOnboardingStep(nextOnboardingStep(ONBOARDING_FLOW_STEPS, at3("look")))).toBe("access");
    expect(currentOnboardingStep(nextOnboardingStep(ONBOARDING_FLOW_STEPS, at3("access")))).toBe("local-agent");
    expect(currentOnboardingStep(previousOnboardingStep(ONBOARDING_FLOW_STEPS, at3("access")))).toBe("look");
    const accessProgress = onboardingFlowProgress(ONBOARDING_FLOW_STEPS, at3("access"));
    expect(accessProgress).toMatchObject({
      total: 5,
      current: 3,
      dots: ["done", "done", "current", "todo", "todo"],
      canGoBack: true,
      isLast: false,
    });
    // 옛 판이 저장한 단계 id(`local-agent` 등)에서 이어 하면 그 장으로 돌아간다.
    expect(resumeOnboardingFlow(ONBOARDING_FLOW_STEPS, "local-agent")).toEqual(at3("local-agent"));
    expect(onboardingFlowProgress(ONBOARDING_FLOW_STEPS, at3("local-agent"))?.current).toBe(4);
    const state = startOnboardingFlow(ONBOARDING_FLOW_STEPS);
    expect(currentOnboardingStep(state)).toBe("welcome");
    // 첫 장에서 이전은 제자리다.
    expect(previousOnboardingStep(ONBOARDING_FLOW_STEPS, state)).toEqual(state);
    const first = onboardingFlowProgress(ONBOARDING_FLOW_STEPS, state);
    expect(first?.total).toBe(5);
    expect(first?.current).toBe(1);
    expect(first?.canGoBack).toBe(false);
    expect(first?.isLast).toBe(false);
    // 끝 장의 다음은 끝(끝냄)이다.
    const last = at3("done");
    const lastProgress = onboardingFlowProgress(ONBOARDING_FLOW_STEPS, last);
    expect(lastProgress?.isLast).toBe(true);
    expect(lastProgress?.canGoBack).toBe(true);
    expect(nextOnboardingStep(ONBOARDING_FLOW_STEPS, last)).toEqual({ kind: "finished", how: "done" });
  });

  it("단계를 더하면 차례 · 점 수 · 이전/다음이 함께 맞아진다", () => {
    let state = startOnboardingFlow(THREE);
    expect(currentOnboardingStep(state)).toBe("first");
    expect(onboardingFlowProgress(THREE, state)).toMatchObject({
      total: 3,
      current: 1,
      dots: ["current", "todo", "todo"],
      canGoBack: false,
      isLast: false,
      labelRef: { key: "onboarding.guide.stepLabel", values: { total: "3", current: "1" } },
    });

    state = nextOnboardingStep(THREE, state);
    expect(currentOnboardingStep(state)).toBe("middle");
    expect(onboardingFlowProgress(THREE, state)).toMatchObject({
      current: 2,
      dots: ["done", "current", "todo"],
      canGoBack: true,
      isLast: false,
    });

    state = nextOnboardingStep(THREE, state);
    expect(currentOnboardingStep(state)).toBe("last");
    expect(onboardingFlowProgress(THREE, state)).toMatchObject({
      current: 3,
      dots: ["done", "done", "current"],
      isLast: true,
    });

    expect(previousOnboardingStep(THREE, state)).toEqual(at("middle"));
    expect(previousOnboardingStep(THREE, at("middle"))).toEqual(at("first"));
    expect(previousOnboardingStep(THREE, at("first"))).toEqual(at("first"));

    state = nextOnboardingStep(THREE, state);
    expect(state).toEqual({ kind: "finished", how: "done" });
    expect(currentOnboardingStep(state)).toBeNull();
    expect(onboardingFlowProgress(THREE, state)).toBeNull();
  });

  it("건너뛰기는 어느 단계에서든 끝(건너뜀)이고, 끝냄은 건너뜀으로 낮아지지 않는다", () => {
    for (const step of THREE) {
      expect(skipOnboardingFlow(at(step))).toEqual({ kind: "finished", how: "skipped" });
    }
    const done = finishOnboardingFlow(at("middle"));
    expect(done).toEqual({ kind: "finished", how: "done" });
    expect(skipOnboardingFlow(done)).toEqual(done);
    // 끝난 흐름에서 다음 · 이전은 움직이지 않는다.
    expect(nextOnboardingStep(THREE, done)).toEqual(done);
    expect(previousOnboardingStep(THREE, done)).toEqual(done);
  });

  it("이어 하기는 저장된 단계 id에서다 — 목록에 없는 id와 빈 값은 처음부터", () => {
    expect(resumeOnboardingFlow(THREE, "middle")).toEqual(at("middle"));
    expect(resumeOnboardingFlow(THREE, "last")).toEqual(at("last"));
    expect(resumeOnboardingFlow(THREE, "gone")).toEqual(at("first"));
    expect(resumeOnboardingFlow(THREE, null)).toEqual(at("first"));
    expect(resumeOnboardingFlow(THREE, undefined)).toEqual(at("first"));
    // 앞에 장이 끼워져도 id로 이어 가므로 멈춘 장으로 돌아간다(자리 번호가 아니다).
    const inserted = ["first", "new", "middle", "last"] as const;
    expect(resumeOnboardingFlow(inserted, "middle")).toEqual({ kind: "step", step: "middle" });
    expect(onboardingFlowProgress(inserted, { kind: "step", step: "middle" })?.current).toBe(3);
  });

  it("단계가 없으면 곧장 끝이다", () => {
    const empty: readonly string[] = [];
    expect(startOnboardingFlow(empty)).toEqual({ kind: "finished", how: "done" });
    expect(resumeOnboardingFlow(empty, "anything")).toEqual({ kind: "finished", how: "done" });
  });
});
