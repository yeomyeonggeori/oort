// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LocalHarnessId, LocalToolProbe } from "@momo/core/features/hostedAgents/detect";
import type { PaneSignal } from "@momo/core/features/workbench/paneStatus";
import { LocaleProvider } from "@/i18n/LocaleProvider";
import { koreanLocale } from "@/testing/koLocale";
import { AgentConnectView, type AgentConnectViewProps, type ToolLink } from "./AgentConnectView";
import type { ConnectRun, ConnectRunState } from "./harnessLogin/connectRun";
import type { LoginController } from "./harnessLogin/loginController";
import { LOGIN_QUIET_MS } from "./harnessLogin/useLoginWatch";
import {
  OnboardingAsideContext,
  OnboardingFlowSlotContext,
  type OnboardingFlowSlot,
  type OnboardingStepActions,
  type OnboardingStepFrame,
} from "./onboardingFlowSlot";

vi.mock("@/features/workbench/local/LocalTerminalPane", () => ({ LocalTerminalPane: () => null }));

// 연결 장의 카드가 순서(`connectRun`)와 이어진 정도(`linkOf`)를 어떻게 옮기는가 (#8091).
// 순서 자체는 connectRun.test, 실제 엔진의 움직임은 AgentConnectView.browser.test가 잰다.

let koLocale: Awaited<ReturnType<typeof koreanLocale>>;
beforeAll(async () => {
  koLocale = await koreanLocale();
});
beforeEach(() => vi.useFakeTimers());
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

const found = (...ids: LocalHarnessId[]): LocalToolProbe[] =>
  (["claude", "codex"] as const).map((id) => ({ id, installed: ids.includes(id), auth: "logged_in" }));

function fakeLogin() {
  let signal: PaneSignal | null = null;
  let snapshot = new Map<string, { signal: PaneSignal | null }>([["login-1", { signal }]]);
  const listeners = new Set<() => void>();
  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  let state = { harness: "claude", method: "browser", paneId: "login-1", status: { phase: "waiting" } };
  const controller = {
    subscribe,
    getState: () => state,
    retry: vi.fn(),
    sessions: { subscribe, getSnapshot: () => snapshot },
  } as unknown as LoginController;
  return {
    controller,
    say(next: PaneSignal | null) {
      signal = next;
      snapshot = new Map([["login-1", { signal }]]);
      act(() => listeners.forEach((one) => one()));
    },
    checking() {
      state = { ...state, status: { phase: "checking" } };
      act(() => listeners.forEach((one) => one()));
    },
  };
}

function mount(over: Partial<AgentConnectViewProps> = {}, links: Partial<Record<LocalHarnessId, ToolLink>> = {}) {
  let state: ConnectRunState = { active: false, current: null, order: [], steps: {} };
  const listeners = new Set<() => void>();
  const run: ConnectRun = {
    getState: () => state,
    subscribe: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start: vi.fn(),
    retry: vi.fn(),
    loginCodex: vi.fn(),
    returned: vi.fn(),
    cancel: vi.fn(),
  };
  let hands: OnboardingStepActions | null = null;
  let frame: OnboardingStepFrame | null = null;
  const slot: OnboardingFlowSlot = {
    setStepActions: (next) => void (hands = next),
    focusPrimary: () => undefined,
    reportConnected: () => undefined,
    setStepFrame: (next) => void (frame = next),
  };
  const asideOpen = vi.fn();
  const aside = document.createElement("div");
  document.body.append(aside);
  const host = { element: aside, setOpen: asideOpen };
  const spies = { onContinue: vi.fn(), onSkip: vi.fn(), onChooseAlias: vi.fn(), onOpenGuide: vi.fn() };
  let now = links;
  const tree = () => (
    <LocaleProvider locale={koLocale}>
      <OnboardingFlowSlotContext.Provider value={slot}>
        <OnboardingAsideContext.Provider value={host}>
          <AgentConnectView
            run={run}
            probes={found("claude", "codex")}
            scanFailed={false}
            onRescan={vi.fn()}
            offline={false}
            still={false}
            linkOf={(id) => now[id] ?? "none"}
            rowStateOf={(id) => (now[id] === "ready" ? "connected" : "logged_in")}
            remainingOf={() => 2}
            banners={null}
            renderSteps={(id) => <p data-testid="steps">{id}</p>}
            onFocusTool={vi.fn()}
            onPrimaryAction={vi.fn()}
            guideOpenFailed={false}
            {...spies}
            {...over}
          />
        </OnboardingAsideContext.Provider>
      </OnboardingFlowSlotContext.Provider>
    </LocaleProvider>
  );
  const view = render(tree());
  return {
    run,
    ...spies,
    asideOpen,
    view,
    frame: () => frame,
    next: () => act(() => hands?.primary()),
    later: () => act(() => hands?.skip()),
    back: () => {
      let took: boolean | undefined;
      act(() => void (took = hands?.back?.()));
      return took;
    },
    to(next: Partial<ConnectRunState>, nextLinks = now) {
      now = nextLinks;
      state = { ...state, ...next };
      act(() => listeners.forEach((one) => one()));
      view.rerender(tree());
    },
  };
}
const sceneNow = () => screen.getByTestId("first-agent-stage").dataset.scene;
const linked = { kind: "linked" } as const;
const failedAt = (kind: "timeout" | "alias-taken") => ({ kind: "failed", failure: { kind }, controller: null }) as const;

describe("고르기", () => {
  it("찾은 것은 켜진 채로 서고 「계속」이 켜진 것만 차례로 잇는다", () => {
    const m = mount();
    fireEvent.click(screen.getByTestId("agent-connect-pick-codex"));
    m.next();
    expect(m.run.start).toHaveBeenCalledWith(["claude"]);
    expect(m.onContinue).not.toHaveBeenCalled();
  });

  it("켠 것이 없으면 「계속」이 막히고, 오프라인이면 잇지 않고 지나갈 수 있다", () => {
    const m = mount({ probes: found() });
    expect(m.frame()?.primaryDisabled).toBe(true);
    cleanup();
    const off = mount({ offline: true });
    expect(off.frame()?.primaryDisabled).toBe(false);
    off.next();
    expect(off.run.start).not.toHaveBeenCalled();
    expect(off.onContinue).toHaveBeenCalledTimes(1);
  });

  it("깔려 있지 않으면 고르는 칸이 아니라 설치 안내다. 설치하겠다고 말하지 않는다", () => {
    const m = mount({ probes: found("claude") });
    expect(screen.queryByTestId("agent-connect-pick-codex")).toBeNull();
    fireEvent.click(screen.getByTestId("local-agent-action-codex"));
    expect(m.onOpenGuide).toHaveBeenCalledWith("https://developers.openai.com/codex/cli");
    expect(screen.getByTestId("local-agent-action-codex").textContent).toBe("설치 안내");
  });

  it("찾는 중 · 찾지 못함을 가른다", () => {
    mount({ probes: null });
    expect(screen.getAllByText("찾는 중")).toHaveLength(2);
    cleanup();
    const onRescan = vi.fn();
    mount({ probes: null, scanFailed: true, onRescan });
    fireEvent.click(screen.getByTestId("local-agent-rescan"));
    expect(onRescan).toHaveBeenCalledTimes(1);
  });

  it("이미 다 이어져 있으면 다 된 카드로 서고 「계속」은 다음 장이다", () => {
    const m = mount({}, { claude: "ready", codex: "ready" });
    expect(screen.getByRole("status").textContent).toBe("Claude Code와 Codex가 연결됐어요");
    expect(m.back()).toBe(false);
    m.next();
    expect(m.run.start).not.toHaveBeenCalled();
    expect(m.onContinue).toHaveBeenCalledTimes(1);
  });

  it("「나중에」는 늘 장의 건너뛰기 손을 부르고, 다 됐을 때만 숨는다", () => {
    const m = mount();
    m.later();
    expect(m.onSkip).toHaveBeenCalledTimes(1);
    expect(m.frame()).toMatchObject({ skipKey: "onboarding.readiness.later", skipHidden: false });
    m.to({ order: ["claude"], steps: { claude: linked } }, { claude: "ready" });
    expect(m.frame()?.skipHidden).toBe(true);
  });
});

describe("잇는 중", () => {
  const login = () => {
    const pane = fakeLogin();
    const m = mount();
    m.to({ active: true, current: "claude", order: ["claude"], steps: { claude: { kind: "login", controller: pane.controller } } });
    return { m, pane };
  };

  it("로그인 칸이 열리고 「계속」은 막힌다. 확인이 시작되면 그렇게 말한다", () => {
    const { m, pane } = login();
    expect(m.asideOpen).toHaveBeenLastCalledWith(true);
    expect(m.frame()?.primaryDisabled).toBe(true);
    expect(screen.getByRole("heading", { level: 1 })).toBeTruthy();
    screen.getByText("Claude Code 로그인을 기다려요");
    fireEvent.click(screen.getByTestId("agent-connect-reopen-browser"));
    expect(pane.controller.retry).toHaveBeenCalledTimes(1);
    pane.checking();
    screen.getByText("Claude Code 확인 중");
  });

  it("도구가 신호로 물을 때만 허락을 말하고 테두리를 켠다", () => {
    const { pane } = login();
    pane.say("waiting-permission");
    screen.getByText("Claude Code에 허락이 필요해요");
    expect(screen.getByTestId("agent-connect-terminal").dataset.asking).toBe("");
    pane.say("waiting-input");
    screen.getByText("Claude Code가 답을 기다려요");
    pane.say("working");
    screen.getByText("Claude Code 로그인을 기다려요");
    expect(screen.getByTestId("agent-connect-terminal").dataset.asking).toBeUndefined();
  });

  it("신호가 없으면 시간이 지나도 허락이라 짐작하지 않고 오른쪽을 봐 달라고만 한다", () => {
    login();
    act(() => void vi.advanceTimersByTime(LOGIN_QUIET_MS - 1));
    expect(screen.queryByText("오른쪽 터미널을 확인해 주세요.")).toBeNull();
    act(() => void vi.advanceTimersByTime(1));
    screen.getByText("오른쪽 터미널을 확인해 주세요.");
    screen.getByText("Claude Code 로그인을 기다려요");
  });

  it("칸을 숨겨도 로그인은 계속되고 다시 볼 수 있다. 취소와 「이전」은 멈춤이다", () => {
    const { m } = login();
    fireEvent.click(screen.getByTestId("agent-connect-terminal-hide"));
    expect(m.asideOpen).toHaveBeenLastCalledWith(false);
    expect(m.run.cancel).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("agent-connect-terminal-show"));
    expect(m.asideOpen).toHaveBeenLastCalledWith(true);
    fireEvent.click(screen.getByTestId("agent-connect-cancel"));
    expect(m.back()).toBe(true);
    expect(m.run.cancel).toHaveBeenCalledTimes(2);
  });

  it("앱으로 돌아오면 다시 확인한다", () => {
    const { m } = login();
    act(() => void window.dispatchEvent(new Event("focus")));
    expect(m.run.returned).toHaveBeenCalledTimes(1);
  });
});

describe("끝난 뒤", () => {
  it("남은 걸음이 있으면 연결됐다고 하지 않고 걸음 카드가 선다", () => {
    const m = mount();
    m.to({ order: ["claude"], steps: { claude: linked } }, { claude: "steps" });
    expect(sceneNow()).toBe("steps");
    expect(m.frame()?.primaryDisabled).toBe(false);
    // 다시 읽는 동안에도 카드를 내리지 않는다(적던 비밀번호를 잃지 않게).
    m.to({}, { claude: "settling" });
    expect(screen.getByTestId("steps").textContent).toBe("claude");
    m.to({}, { claude: "ready" });
    expect(screen.getByTestId("agent-connect-done")).toBeTruthy();
  });

  it("다시 읽는 동안에는 「연결됐어요」만 바로 내려가고 카드는 그 자리에 있다", () => {
    const m = mount();
    m.to({ order: ["claude"], steps: { claude: linked } }, { claude: "ready" });
    screen.getByText("Claude Code가 연결됐어요");
    m.to({}, { claude: "settling" });
    expect(sceneNow()).toBe("done");
    expect(screen.queryByText("Claude Code가 연결됐어요")).toBeNull();
    screen.getByText("Claude Code 확인 중");
  });

  it("하나가 막히면 이어진 것과 나란히 보이고, 「다시 시도」는 막힌 것만, 「계속」은 이어진 것의 남은 걸음으로 간다", () => {
    const m = mount();
    m.to(
      { order: ["claude", "codex"], steps: { claude: failedAt("timeout"), codex: linked } },
      { claude: "none", codex: "steps" }
    );
    expect(sceneNow()).toBe("failed");
    screen.getByText("Claude Code를 연결하지 못했어요");
    screen.getByText("로그인이 끝나지 않았어요.");
    fireEvent.click(screen.getByTestId("agent-connect-retry"));
    expect(m.run.retry).toHaveBeenCalledWith("claude");
    m.next();
    expect(sceneNow()).toBe("steps");
    expect(m.onContinue).not.toHaveBeenCalled();
    m.next();
    expect(m.onContinue).toHaveBeenCalledTimes(1);
  });

  it("별칭이 겹치면 이름을 정하게 하고, 로그인 명령은 내밀지 않는다", () => {
    const m = mount();
    m.to({ order: ["claude"], steps: { claude: failedAt("alias-taken") } });
    fireEvent.click(screen.getByTestId("agent-connect-choose-alias"));
    expect(m.onChooseAlias).toHaveBeenCalledWith("claude");
    expect(screen.queryByTestId("agent-connect-copy-command")).toBeNull();
  });

  it("이어진 별칭이 다른 곳에서 꺼지면 고르기로 돌아간다", () => {
    const m = mount();
    m.to({ order: ["claude"], steps: { claude: linked } }, { claude: "ready" });
    m.to({}, {});
    expect(sceneNow()).toBe("choose");
  });
});
