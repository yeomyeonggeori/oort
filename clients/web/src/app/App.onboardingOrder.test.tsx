// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { applyLogin, clearSession } from "@/lib/session";
import {
  clearAllFirstAgentMarkers,
  firstAgentIsPending,
  markFirstAgentPending,
  readFirstAgentMarker,
  takeFirstAgentResumeHash,
} from "@/features/welcome/firstAgentStore";
import { clearFreshSignup, peekFreshSignup } from "@/features/welcome/freshSignup";
import { recordFreshSignupFirstRun, recordLoginFirstRun } from "@/features/welcome/freshSignupFirstRun";
import { peekKickoffSettled, resetKickoffHoldForTests } from "@/features/welcome/firstRunGate";
import {
  clearOnboardingFlowStep,
  ONBOARDING_DEVICE_SEEN_SLOT,
  onboardingSeenOnThisDevice,
  readOnboardingFlowStep,
} from "@/features/welcome/onboardingFlowStore";

const restoreSession = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    restoreSession: (...args: unknown[]) => restoreSession(...args),
  };
});

vi.mock("@momo/core/features/hostedAgents/api", () => ({
  listHostedConnections: vi.fn(async () => ({ connections: [] })),
  getHostedConnection: vi.fn(),
  createHostedConnection: vi.fn(),
  regenerateHostedPairing: vi.fn(),
  confirmHostedConnection: vi.fn(),
  disconnectHostedConnection: vi.fn(),
  acknowledgeHostedCleanupArtifact: vi.fn(),
  completeHostedDisconnect: vi.fn(),
  registerHostedDoorbell: vi.fn(),
  unregisterHostedDoorbell: vi.fn(),
}));

vi.mock("@/features/chat/ChatShell", () => ({
  ChatShell: () => createElement("div", { "data-testid": "channel-list" }, "shell"),
}));

vi.mock("@/app/AppShell", async () => {
  const { createElement: h } = await import("react");
  const { Outlet } = await import("react-router-dom");
  return {
    AppShell: () => h("div", { "data-testid": "app-shell" }, h(Outlet)),
  };
});

vi.mock("@/features/updates/store", () => ({
  startUpdateWatch: () => () => undefined,
}));

vi.mock("@/lib/realtime", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/realtime")>();
  return {
    ...actual,
    createRealtime: () => ({
      subscribeChannel: () => () => undefined,
      subscribeAgent: () => () => undefined,
      subscribeTyping: () => () => undefined,
      subscribeWorkSession: () => () => undefined,
      subscribeCascade: () => () => undefined,
      subscribeHuddle: () => () => undefined,
      reconnect: () => undefined,
      dispose: () => undefined,
    }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & {
  IS_REACT_ACT_ENVIRONMENT?: boolean;
};

const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "한지후",
    handle: "jihu",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;
let queryClient: QueryClient | null = null;

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  // 이 파일의 첫 마운트는 `./App` 모듈 그래프 전체를 처음 읽어 온다(콜드 임포트). 그 값은 기능이
  // 아니라 그래프의 크기이고 부하에 비례한다 — 실측: 첫 시험 1.5~1.7s(유휴), 54개 CPU 소비자
  // 아래 2.5~3.2s, 병합 트리 게이트에서는 4.8~5.0s(#3893). 시험 안에서 읽으면 시험의 5s 가
  // 그 값을 지는데, 여기서 읽으면 시험은 마운트 이후의 동작만 잰다. 훅 한도 60s 는 성능 예산이
  // 아니라 멈춤 감지용(유휴 실측의 ~35배)이다.
  await import("./App");
  // 화면은 따로 받는 묶음이다(#8029). 같은 까닭으로 여기서 먼저 받는다.
  const { AppShell, FirstRunScreens } = await import("./screens");
  await Promise.all([AppShell.preload(), FirstRunScreens.preload()]);
}, 60_000);

beforeEach(() => {
  sessionStorage.clear();
  localStorage.clear();
  clearSession();
  clearAllFirstAgentMarkers();
  clearFreshSignup();
  clearOnboardingFlowStep();
  resetKickoffHoldForTests();
  restoreSession.mockReset();
  restoreSession.mockResolvedValue(session);
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
});

afterEach(() => {
  shellWatch?.stop();
  shellWatch = null;
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  queryClient?.clear();
  queryClient = null;
  sessionStorage.clear();
  localStorage.clear();
  clearSession();
  vi.unstubAllGlobals();
});

/**
 * 마운트 전에 관찰자를 건다: 첫 커밋부터 셸(앱)이 한 번이라도 DOM에 들어왔는지를 센다.
 * 「앱이 잠깐 보였다가 덮인다」는 지금 DOM이 아니라 지나간 프레임에 있으므로 기록으로 잰다.
 */
function watchShell(host: HTMLElement): { shellSeen: () => number; stageSeen: () => number; stop: () => void } {
  let shell = 0;
  let stage = 0;
  const scan = () => {
    if (host.querySelector('[data-testid="app-shell"]')) shell += 1;
    if (host.querySelector('[data-testid="onboarding-flow"]')) stage += 1;
  };
  const observer = new MutationObserver(scan);
  observer.observe(host, { subtree: true, childList: true });
  return {
    shellSeen: () => {
      scan();
      return shell;
    },
    stageSeen: () => {
      scan();
      return stage;
    },
    stop: () => observer.disconnect(),
  };
}

let shellWatch: ReturnType<typeof watchShell> | null = null;

async function mountApp(): Promise<HTMLElement> {
  const { App } = await import("./App");
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  queryClient = client;
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  shellWatch = watchShell(host);
  mountedRoot = createRoot(host);
  await act(async () => {
    mountedRoot?.render(
      createElement(QueryClientProvider, { client }, createElement(App))
    );
    await Promise.resolve();
    await Promise.resolve();
  });
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="session-restoring"]')).toBeNull();
  });
  return host;
}

// =============================================================================
// 들어온 뒤 온보딩의 차례 (#6725). 실제 `App.tsx` 갈래를 지난다(게이트를 시험이 다시 짜지 않는다).
//   ① 가입 직후 첫 화면은 온보딩이다. 셸(앱)은 그 전에 한 프레임도 서지 않는다.
//   ② 온보딩을 끝내면 그때 셸이 서고(양성 대조), 킥오프 홀드는 그때까지 걸린 채다.
//   ③ 이미 들어와 있던 세션(복원)은 온보딩 없이 셸이 서고, 이 기기에 「본 것」이 찍힌다.
//      그 뒤 맥 앱 로그인 규칙은 서지 않는다.
//   ④ 도중에 끄고 다시 켜면 멈춘 장에서 이어지고, 그동안에는 「본 것」을 찍지 않는다.
// =============================================================================

/** 틀의 주 단추로 장을 끝까지 넘긴다(#6816 · #6839): 환영 → 모양 → 내 컴퓨터의 에이전트 → 끝 → 「oort 시작하기」. */
async function finishStage(host: HTMLElement): Promise<void> {
  for (const expected of ["welcome", "look", "access", "local-agent", "done"]) {
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')?.getAttribute("data-step")).toBe(expected);
    });
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      await Promise.resolve();
    });
  }
}

async function skipFromFirstStep(host: HTMLElement): Promise<void> {
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="onboarding-flow"]')?.getAttribute("data-step")).toBe("welcome");
  });
  await act(async () => {
    host.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-skip"]')?.click();
    await Promise.resolve();
  });
}

describe("들어온 뒤 온보딩은 앱보다 앞에 선다 (#6725)", () => {
  it("① 가입 직후: 첫 화면이 온보딩이고 셸은 그 전에 0번 선다 → ② 끝낸 뒤에 셸이 선다", async () => {
    applyLogin(session);
    recordFreshSignupFirstRun(session);
    expect(peekKickoffSettled()).toBe(false);

    const host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')).not.toBeNull();
    });
    expect(shellWatch?.shellSeen()).toBe(0);
    expect(host.querySelector('[data-testid="channel-list"]')).toBeNull();
    // 멈춘 장이 기록된다(이어 하기). 온보딩 중에는 이 기기에 「본 것」을 찍지 않는다.
    expect(readOnboardingFlowStep()).toBe("welcome");
    expect(onboardingSeenOnThisDevice()).toBe(false);

    await finishStage(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    });
    // 양성 대조: 같은 관찰자가 셸을 본다 — 위의 0이 관찰자의 헛돎이 아니다.
    expect(shellWatch?.shellSeen()).toBeGreaterThan(0);
    expect(host.querySelector('[data-testid="onboarding-flow"]')).toBeNull();
    expect(readFirstAgentMarker(session.member.workspaceId)).toBe("done");
    expect(readOnboardingFlowStep()).toBeNull();
    expect(onboardingSeenOnThisDevice()).toBe(true);
    // 장이 넘긴 첫 대화 주소는 셸이 설 때 쓰였다(게이트가 「킥오프 홀드」여도). 남아 있으면 첫 대화로 가지 않은 것이다.
    expect(takeFirstAgentResumeHash()).toBeNull();
    // 킥오프는 첫 대화(셸)에서 돈다: 셸이 서기 전에는 홀드가 풀리지 않았다.
    expect(peekFreshSignup()).not.toBeNull();
    expect(peekKickoffSettled()).toBe(false);
  });

  it("③ 이미 들어와 있던 세션은 온보딩 없이 셸이 서고, 「본 것」이 찍혀 맥 앱 로그인 규칙이 서지 않는다", async () => {
    applyLogin(session);
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBeNull();

    const host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    });
    expect(shellWatch?.stageSeen()).toBe(0);
    expect(localStorage.getItem(ONBOARDING_DEVICE_SEEN_SLOT)).toBe("1");

    // 나중에 같은 기기의 맥 앱에서 다시 로그인해도 서지 않는다.
    expect(recordLoginFirstRun(session, { desktop: true })).toBe(false);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
  });

  it("④ 도중에 끄고 다시 켜면 멈춘 장에서 이어진다(그동안 「본 것」은 찍히지 않는다)", async () => {
    applyLogin(session);
    expect(recordLoginFirstRun(session, { desktop: true })).toBe(true);

    let host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')).not.toBeNull();
    });
    expect(readOnboardingFlowStep()).toBe("welcome");
    // 첫 장이 아닌 장에서 멈춘다(#6816): 그래야 「이어 감」과 「처음부터」가 갈린다.
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
      await Promise.resolve();
    });
    expect(readOnboardingFlowStep()).toBe("look");

    // 앱을 끈다(화면을 내린다). 저장소는 그대로 둔다.
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    shellWatch?.stop();
    mountedHost?.remove();
    resetKickoffHoldForTests();

    host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')?.getAttribute("data-step")).toBe("look");
    });
    expect(shellWatch?.shellSeen()).toBe(0);
    expect(onboardingSeenOnThisDevice()).toBe(false);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
  });

  it("④′ 에이전트 장에서 「계속」한 뒤 끝 장에서 끄고 켜도 끝 장에서 이어진다(그 장이 끝냄 표지를 먼저 써도)", async () => {
    applyLogin(session);
    expect(recordLoginFirstRun(session, { desktop: true })).toBe(true);

    let host = await mountApp();
    for (const expected of ["welcome", "look", "access", "local-agent"]) {
      await vi.waitFor(() => {
        expect(host.querySelector('[data-testid="onboarding-flow"]')?.getAttribute("data-step")).toBe(expected);
      });
      await act(async () => {
        host.querySelector<HTMLButtonElement>('[data-testid="onboarding-flow-next"]')?.click();
        await Promise.resolve();
      });
    }
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')?.getAttribute("data-step")).toBe("done");
    });
    // 에이전트 장의 「계속」이 이미 끝냄 표지를 썼다: 게이트를 잡고 있는 것은 멈춘 장 하나다.
    expect(readFirstAgentMarker(session.member.workspaceId)).toBe("done");
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
    expect(readOnboardingFlowStep()).toBe("done");

    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    shellWatch?.stop();
    mountedHost?.remove();
    resetKickoffHoldForTests();

    host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')?.getAttribute("data-step")).toBe("done");
    });
    expect(shellWatch?.shellSeen()).toBe(0);
    expect(onboardingSeenOnThisDevice()).toBe(false);
  });

  it("⑤ 첫 장(환영)에서 「지금은 건너뛰기」: 셸이 서고, 건너뜀 표지가 남고, 다시 켜도 온보딩이 돌아오지 않는다(#6816)", async () => {
    applyLogin(session);
    recordFreshSignupFirstRun(session);

    let host = await mountApp();
    await skipFromFirstStep(host);
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    });
    expect(host.querySelector('[data-testid="onboarding-flow"]')).toBeNull();
    expect(readFirstAgentMarker(session.member.workspaceId)).toBe("skipped");
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
    expect(readOnboardingFlowStep()).toBeNull();
    expect(onboardingSeenOnThisDevice()).toBe(true);

    // 앱을 끄고 다시 켠다: 게이트가 다시 온보딩을 세우지 않는다.
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
    shellWatch?.stop();
    mountedHost?.remove();
    resetKickoffHoldForTests();
    host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    });
    expect(shellWatch?.stageSeen()).toBe(0);
  });
});

describe("기존 첫 에이전트 문 (#2216)", () => {
  it("대기 표지만 있어도 첫 에이전트가 서고 셸은 서지 않는다", async () => {
    applyLogin(session);
    markFirstAgentPending(session.member.workspaceId);
    const host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="onboarding-flow"]')).not.toBeNull();
    });
    expect(shellWatch?.shellSeen()).toBe(0);
  });
});
