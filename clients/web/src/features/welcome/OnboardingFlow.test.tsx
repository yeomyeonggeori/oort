// @vitest-environment jsdom

import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  clearOnboardingFlowStep,
  ONBOARDING_DEVICE_SEEN_SLOT,
  readOnboardingFlowStep,
  writeOnboardingFlowStep,
} from "./onboardingFlowStore";

// 장 자체(「내 컴퓨터의 에이전트」)는 자기 시험이 잰다. 여기서는 문이 장의 「계속」 ·
// 「지금은 건너뛰기」를 받아 흐름을 넘기는 것만 잰다.
const stageProps = vi.hoisted(() => ({ mounts: 0 }));
vi.mock("./FirstAgentStage", async () => {
  const { createElement: h } = await import("react");
  return {
    FirstAgentStage: (props: { onContinue: () => void; onSkip?: () => void; mode?: string }) => {
      stageProps.mounts += 1;
      return h(
        "div",
        { "data-testid": "first-agent-stage", "data-mode": props.mode },
        h("button", { "data-testid": "stage-continue", onClick: props.onContinue }),
        h("button", { "data-testid": "stage-skip", onClick: props.onSkip ?? props.onContinue })
      );
    },
  };
});

const { OnboardingFlow } = await import("./OnboardingFlow");

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

let root: Root | null = null;
let host: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  stageProps.mounts = 0;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearOnboardingFlowStep();
  localStorage.clear();
  sessionStorage.clear();
});

/** 부르는 쪽(App)처럼 렌더마다 새 손을 넘기고, 넘긴 뒤에도 한 번 더 그린다. */
function mount(onLeave: () => void): void {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  function Caller() {
    const [, setTick] = useState(0);
    return createElement(OnboardingFlow, {
      onLeave: () => {
        onLeave();
        setTick((n) => n + 1);
      },
    });
  }
  act(() => root?.render(createElement(Caller)));
}

function click(testId: string): void {
  act(() => {
    host?.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`)?.click();
  });
}

describe("온보딩 문 (#6725)", () => {
  it("첫 장을 세우고 멈춘 장을 기록한다. 장은 온보딩 모드다", () => {
    const onLeave = vi.fn();
    mount(onLeave);
    expect(host?.querySelector('[data-testid="first-agent-stage"]')?.getAttribute("data-mode")).toBe(
      "onboarding"
    );
    expect(readOnboardingFlowStep()).toBe("local-agent");
    expect(onLeave).not.toHaveBeenCalled();
  });

  it("「지금은 건너뛰기」는 첫 대화로 넘긴다: 한 번만 넘기고, 멈춘 장을 지우고, 이 기기에 「본 것」을 찍는다", () => {
    const onLeave = vi.fn();
    mount(onLeave);
    click("stage-skip");
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(host?.querySelector('[data-testid="first-agent-stage"]')).toBeNull();
    expect(readOnboardingFlowStep()).toBeNull();
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBe("1");
  });

  it("마지막 장의 「계속」은 끝이다: 한 번만 넘긴다", () => {
    const onLeave = vi.fn();
    mount(onLeave);
    click("stage-continue");
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(readOnboardingFlowStep()).toBeNull();
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBe("1");
  });

  it("저장된 장에서 이어 가고, 목록에 없는 장(옛 판의 값)은 처음부터다", () => {
    writeOnboardingFlowStep("gone-step");
    const onLeave = vi.fn();
    mount(onLeave);
    expect(host?.querySelector('[data-testid="first-agent-stage"]')).not.toBeNull();
    expect(readOnboardingFlowStep()).toBe("local-agent");
    expect(onLeave).not.toHaveBeenCalled();
  });
});
