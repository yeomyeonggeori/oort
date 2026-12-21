// @vitest-environment jsdom

import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ONBOARDING_FLOW_STEPS } from "@momo/core/features/onboarding/flow";
import { readFirstAgentMarker, takeFirstAgentResumeHash, clearAllFirstAgentMarkers } from "./firstAgentStore";
import {
  clearOnboardingFlowStep,
  ONBOARDING_DEVICE_SEEN_SLOT,
  readOnboardingFlowStep,
  writeOnboardingFlowStep,
} from "./onboardingFlowStore";

// 「내 컴퓨터의 에이전트」 장 자체는 자기 시험이 잰다(틀 안에서 자기 단추를 내려놓는 것까지).
// 여기서는 틀이 점 · 아래 줄 · 초점 · Enter · 떠날 때의 표지를 맡는 것을 잰다. 가짜 장은 진짜
// 장처럼 틀 자리에 자기 「계속」 · 「건너뛰기」 손을 맡기고, 연결된 이름을 알린다.
const WS = "00000000-0000-7000-8000-000000000001";
const stageSlot = vi.hoisted(() => ({
  mounts: 0,
  primary: 0,
  skip: 0,
  connected: null as string | null,
}));
const envSlot = vi.hoisted(() => ({ desktop: true }));

vi.mock("./FirstAgentStage", async () => {
  const { createElement: h, useEffect: useEff } = await import("react");
  const { useOnboardingFlowSlot } = await import("./onboardingFlowSlot");
  return {
    FirstAgentStage: (props: { onContinue: () => void; onSkip?: () => void; mode?: string }) => {
      const slot = useOnboardingFlowSlot();
      useEff(() => {
        stageSlot.mounts += 1;
      }, []);
      useEff(() => {
        if (slot === null) return;
        slot.setStepActions({
          primary: () => {
            stageSlot.primary += 1;
            props.onContinue();
          },
          skip: () => {
            stageSlot.skip += 1;
            (props.onSkip ?? props.onContinue)();
          },
        });
        if (stageSlot.connected !== null) slot.reportConnected(stageSlot.connected);
        return () => slot.setStepActions(null);
      }, [slot, props.onContinue, props.onSkip]);
      return h(
        "section",
        { "data-testid": "first-agent-stage", "data-mode": props.mode },
        h("h1", { tabIndex: -1, id: "first-agent-heading" }, "stage"),
        h("button", { type: "button", "data-testid": "stage-inner-button" }, "inner"),
        h("div", { role: "dialog", "data-testid": "stage-dialog" }, h("span", { tabIndex: -1, "data-testid": "stage-dialog-body" }, "dialog"))
      );
    },
  };
});

// 모양 장(O2)은 자기 시험(`OnboardingLookStep.test.tsx`)이 잰다. 여기서는 제목 하나만 선 가짜 장이다.
vi.mock("./OnboardingLookStep", async () => {
  const { createElement: h } = await import("react");
  return {
    OnboardingLookStep: ({ headingId }: { headingId: string }) =>
      h("section", { "data-testid": "onboarding-look" }, h("h1", { tabIndex: -1, id: headingId }, "look")),
  };
});

// 연동과 권한 장(O3)은 자기 시험(`OnboardingAccessStep.test.tsx`)이 잰다. 여기서는 제목 하나만 선 가짜 장이다.
vi.mock("./OnboardingAccessStep", async () => {
  const { createElement: h } = await import("react");
  return {
    OnboardingAccessStep: ({ headingId }: { headingId: string }) =>
      h("section", { "data-testid": "onboarding-access" }, h("h1", { tabIndex: -1, id: headingId }, "access")),
  };
});

vi.mock("./useWelcomeChannel", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./useWelcomeChannel")>();
  return { ...actual, useWelcomeChannelId: () => "welcome-channel" };
});

vi.mock("@/app/session", () => ({
  useSession: () => ({ workspaceId: WS, session: { member: { id: "me", workspaceId: WS } } }),
}));

vi.mock("@/lib/tauri", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/tauri")>();
  return { ...actual, isDesktop: () => envSlot.desktop };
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
  stageSlot.mounts = 0;
  stageSlot.primary = 0;
  stageSlot.skip = 0;
  stageSlot.connected = null;
  envSlot.desktop = true;
});

afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  clearOnboardingFlowStep();
  clearAllFirstAgentMarkers();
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
    useEffect(() => undefined, []);
    return createElement(OnboardingFlow, {
      onLeave: () => {
        onLeave();
        setTick((n) => n + 1);
      },
    });
  }
  act(() => root?.render(createElement(Caller)));
}

function q<T extends Element = HTMLElement>(selector: string): T | null {
  return host?.querySelector<T>(selector) ?? null;
}

function byId(testId: string): HTMLElement | null {
  return q(`[data-testid="${testId}"]`);
}

function click(testId: string): void {
  act(() => {
    byId(testId)?.click();
  });
}

function step(): string | null {
  return byId("onboarding-flow")?.getAttribute("data-step") ?? null;
}

function footButtons(): string[] {
  const foot = byId("onboarding-flow-foot");
  return [...(foot?.querySelectorAll("button") ?? [])].map((b) => b.getAttribute("data-testid") ?? "");
}

function pressEnter(target: Element, init: KeyboardEventInit = {}): void {
  act(() => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, ...init }));
  });
}

const HANGUL = /[\u1100-\u11ff\u3130-\u318f\uac00-\ud7af]/;

describe("온보딩 틀 — 위쪽 점 · 아래 줄 (#6816)", () => {
  it("첫 장은 환영이고, 단계 점은 위쪽(장보다 앞)에 서며 점 수 = 단계 목록의 수, 낭독은 「M of N」이다", () => {
    mount(vi.fn());
    expect(step()).toBe("welcome");
    expect(readOnboardingFlowStep()).toBe("welcome");
    const top = byId("onboarding-flow-top");
    const stage = byId("onboarding-flow-stage");
    const foot = byId("onboarding-flow-foot");
    const dots = top?.querySelector('[data-testid="onboarding-dots"]');
    expect(dots).not.toBeNull();
    // 위쪽: 점 줄이 장 · 아래 줄보다 먼저 온다.
    expect(top!.compareDocumentPosition(stage!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(stage!.compareDocumentPosition(foot!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(dots!.querySelectorAll(".onboarding-dot")).toHaveLength(ONBOARDING_FLOW_STEPS.length);
    expect(dots!.getAttribute("data-total")).toBe(String(ONBOARDING_FLOW_STEPS.length));
    expect(byId("onboarding-dots-label")?.textContent).toBe(`Step 1 of ${ONBOARDING_FLOW_STEPS.length}`);
    // 창 머리 줄 · 로고 없음: 위쪽 줄에는 점만 있다(단추 · 그림 0).
    expect(top!.querySelectorAll("button, img, svg, a")).toHaveLength(0);
    expect(q('[data-testid="onboarding-step-chrome"]')).toBeNull();
  });

  it("아래 줄: 첫 장은 이전 없음, 가운데 장은 셋 다, 끝 장은 「oort 시작하기」만 있고 건너뛰기가 없다", () => {
    mount(vi.fn());
    expect(footButtons()).toEqual(["onboarding-flow-skip", "onboarding-flow-next"]);
    expect(byId("onboarding-flow-next")?.textContent).toBe("Continue");

    click("onboarding-flow-next");
    expect(step()).toBe("look");
    expect(footButtons()).toEqual(["onboarding-flow-skip", "onboarding-flow-back", "onboarding-flow-next"]);
    expect(byId("onboarding-flow-back")?.getAttribute("aria-label")).toBe("Back");
    expect(byId("onboarding-dots-label")?.textContent).toBe(`Step 2 of ${ONBOARDING_FLOW_STEPS.length}`);

    click("onboarding-flow-next");
    expect(step()).toBe("access");
    expect(footButtons()).toEqual(["onboarding-flow-skip", "onboarding-flow-back", "onboarding-flow-next"]);
    expect(byId("onboarding-dots-label")?.textContent).toBe(`Step 3 of ${ONBOARDING_FLOW_STEPS.length}`);

    click("onboarding-flow-next");
    expect(step()).toBe("local-agent");
    expect(footButtons()).toEqual(["onboarding-flow-skip", "onboarding-flow-back", "onboarding-flow-next"]);
    expect(byId("onboarding-dots-label")?.textContent).toBe(`Step 4 of ${ONBOARDING_FLOW_STEPS.length}`);

    click("onboarding-flow-next");
    expect(step()).toBe("done");
    expect(footButtons()).toEqual(["onboarding-flow-back", "onboarding-flow-next"]);
    expect(byId("onboarding-flow-next")?.textContent).toBe("Start using oort");
    expect(byId("onboarding-flow-skip")).toBeNull();
  });

  it("Tab 차례: 내용 → 건너뛰기 → 이전 → 계속(DOM 차례), 양수 tabindex 0개", () => {
    mount(vi.fn());
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    expect(step()).toBe("local-agent");
    const flow = byId("onboarding-flow")!;
    const focusables = [...flow.querySelectorAll<HTMLElement>("button, [href], input, [tabindex]")].filter(
      (el) => el.tabIndex >= 0
    );
    const ids = focusables.map((el) => el.getAttribute("data-testid"));
    expect(ids).toEqual(["stage-inner-button", "onboarding-flow-skip", "onboarding-flow-back", "onboarding-flow-next"]);
    expect([...flow.querySelectorAll<HTMLElement>("[tabindex]")].filter((el) => el.tabIndex > 0)).toHaveLength(0);
  });

  it("초점: 처음 설 때와 장이 바뀔 때 초점은 새 장의 제목(h1)으로 간다", () => {
    mount(vi.fn());
    expect(document.activeElement?.id).toBe("onboarding-welcome-heading");
    click("onboarding-flow-next");
    expect(document.activeElement?.id).toBe("onboarding-look-heading");
    click("onboarding-flow-next");
    expect(document.activeElement?.id).toBe("onboarding-access-heading");
    click("onboarding-flow-next");
    expect(document.activeElement?.id).toBe("first-agent-heading");
    click("onboarding-flow-back");
    expect(step()).toBe("access");
    expect(document.activeElement?.id).toBe("onboarding-access-heading");
    click("onboarding-flow-back");
    expect(step()).toBe("look");
    expect(document.activeElement?.id).toBe("onboarding-look-heading");
    click("onboarding-flow-back");
    expect(step()).toBe("welcome");
    expect(document.activeElement?.id).toBe("onboarding-welcome-heading");
  });

  it("Enter는 주 단추다. 장 안의 단추 · 대화 상자 · 한글 조합 중의 Enter는 주 단추로 가지 않는다", () => {
    mount(vi.fn());
    pressEnter(document.getElementById("onboarding-welcome-heading")!);
    expect(step()).toBe("look");
    pressEnter(document.getElementById("onboarding-look-heading")!);
    expect(step()).toBe("access");
    pressEnter(document.getElementById("onboarding-access-heading")!);
    expect(step()).toBe("local-agent");

    pressEnter(byId("stage-inner-button")!);
    pressEnter(byId("stage-dialog-body")!);
    pressEnter(document.getElementById("first-agent-heading")!, { isComposing: true });
    pressEnter(document.getElementById("first-agent-heading")!, { metaKey: true });
    pressEnter(document.getElementById("first-agent-heading")!, { repeat: true });
    expect(step()).toBe("local-agent");
    expect(stageSlot.primary).toBe(0);

    // 양성 대조: 같은 장의 제목에서 누르면 장의 손을 거쳐 다음 장으로 간다.
    pressEnter(document.getElementById("first-agent-heading")!);
    expect(stageSlot.primary).toBe(1);
    expect(step()).toBe("done");
  });

  it("에이전트 연결 장에서 틀의 「계속」 · 「지금은 건너뛰기」는 장이 맡긴 손을 부른다", () => {
    const onLeave = vi.fn();
    mount(onLeave);
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    expect(stageSlot.primary).toBe(0);
    click("onboarding-flow-next");
    expect(stageSlot.primary).toBe(1);
    expect(step()).toBe("done");
    click("onboarding-flow-back");
    click("onboarding-flow-skip");
    expect(stageSlot.skip).toBe(1);
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it("첫 장의 「지금은 건너뛰기」: 한 번만 넘기고, 건너뜀 표지 · 첫 대화 주소를 남기고, 멈춘 장을 지우고, 「본 것」을 찍는다", () => {
    const onLeave = vi.fn();
    mount(onLeave);
    click("onboarding-flow-skip");
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(byId("onboarding-flow")).toBeNull();
    expect(readFirstAgentMarker(WS)).toBe("skipped");
    expect(takeFirstAgentResumeHash()).toBe("#/c/welcome-channel");
    expect(readOnboardingFlowStep()).toBeNull();
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBe("1");
    expect(stageSlot.mounts).toBe(0);
  });

  it("끝 장의 「oort 시작하기」는 끝냄이다: 한 번만 넘기고 끝냄 표지를 남긴다", () => {
    const onLeave = vi.fn();
    writeOnboardingFlowStep("done");
    mount(onLeave);
    expect(step()).toBe("done");
    click("onboarding-flow-next");
    expect(onLeave).toHaveBeenCalledTimes(1);
    expect(readFirstAgentMarker(WS)).toBe("done");
    expect(takeFirstAgentResumeHash()).toBe("#/c/welcome-channel");
    expect(readOnboardingFlowStep()).toBeNull();
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBe("1");
  });

  it("저장된 장에서 이어 가고, 목록에 없는 장(옛 판의 값)은 처음부터다", () => {
    writeOnboardingFlowStep("local-agent");
    mount(vi.fn());
    expect(step()).toBe("local-agent");
    act(() => root?.unmount());
    root = null;
    host?.remove();
    writeOnboardingFlowStep("gone-step");
    mount(vi.fn());
    expect(step()).toBe("welcome");
    expect(readOnboardingFlowStep()).toBe("welcome");
  });
});

describe("환영 장(O1) · 끝 장(O5) (#6816)", () => {
  it("O1: 제목 · 한 줄 설명 · 할 일 세 줄. 세 줄은 단추가 아니고 초점을 받지 않는다", () => {
    mount(vi.fn());
    const welcome = byId("onboarding-welcome")!;
    expect(welcome.querySelector("h1")?.textContent).toBe("Get started with oort");
    const items = [...welcome.querySelectorAll('[data-testid="onboarding-welcome-peek"] > li')];
    expect(items.map((li) => li.textContent)).toEqual([
      "Pick a look",
      "Connections and permissions",
      "Connect an agent",
    ]);
    const peek = byId("onboarding-welcome-peek")!;
    expect(peek.querySelectorAll("button, a, input, [role='button'], [tabindex]")).toHaveLength(0);
    expect(peek.className).not.toMatch(/\bpress\b/);
  });

  it("O5: 에이전트를 연결했으면 「Connected · @이름」 칩, 아니면 칩이 없다", () => {
    stageSlot.connected = "jihu-claude";
    mount(vi.fn());
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    expect(byId("onboarding-done-connected")?.textContent).toBe("Connected · @jihu-claude");

    act(() => root?.unmount());
    root = null;
    host?.remove();
    stageSlot.connected = null;
    writeOnboardingFlowStep("welcome");
    mount(vi.fn());
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    expect(step()).toBe("done");
    expect(byId("onboarding-done-connected")).toBeNull();
  });

  it("영어 화면에는 한글이 0자다(환영 · 끝 · 아래 줄)", () => {
    stageSlot.connected = "jihu";
    mount(vi.fn());
    expect(byId("onboarding-flow")?.textContent ?? "").not.toMatch(HANGUL);
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    expect(step()).toBe("done");
    expect(byId("onboarding-flow")?.textContent ?? "").not.toMatch(HANGUL);
  });

  it("큰 그림 자리: O1은 코메토, O5는 이름으로 부른 오브제 자리(그림이 없으면 같은 크기의 빈 자리)", () => {
    mount(vi.fn());
    expect(byId("onboarding-welcome")?.querySelector('[data-testid="onboarding-flow-art"] [data-testid="cometto-face"]')).not.toBeNull();
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    click("onboarding-flow-next");
    const art = byId("onboarding-done")?.querySelector('[data-testid="onboarding-flow-art"] [data-objet="flag"]');
    expect(art).not.toBeNull();
    expect(art?.getAttribute("aria-hidden")).toBe("true");
  });
});

describe("장 넘김 움직임 (#6816)", () => {
  function stubReduce(matches: boolean): void {
    vi.stubGlobal("matchMedia", (query: string) => ({
      matches: query.includes("prefers-reduced-motion") ? matches : false,
      media: query,
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      addListener: () => undefined,
      removeListener: () => undefined,
      dispatchEvent: () => false,
    }));
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("「움직임 줄이기」에서는 넘김 효과가 none이고, 아니면 line-slide다", () => {
    stubReduce(true);
    mount(vi.fn());
    expect(q(".onboarding-transition-line")?.getAttribute("data-onboarding-effect")).toBe("none");
    act(() => root?.unmount());
    root = null;
    host?.remove();
    stubReduce(false);
    mount(vi.fn());
    expect(q(".onboarding-transition-line")?.getAttribute("data-onboarding-effect")).toBe("line-slide");
    click("onboarding-flow-next");
    click("onboarding-flow-back");
    expect(q(".onboarding-transition-line")?.getAttribute("data-onboarding-direction")).toBe("backward");
  });
});
