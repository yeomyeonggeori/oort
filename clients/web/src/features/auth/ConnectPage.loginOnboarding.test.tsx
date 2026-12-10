// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError, type LoginResponse } from "@momo/core/lib/api";
import { setServerBase } from "@/lib/serverBase";
import { clearSession } from "@/lib/session";
import { clearRecentServers } from "./recentServers";
import { ConnectPage } from "./ConnectPage";
import { releaseSessionRestore } from "./onboardingSessionHold";
import { clearAllFirstAgentMarkers, firstAgentIsPending } from "@/features/welcome/firstAgentStore";
import { decideFirstRunForSession, type FirstRunSurface } from "@/features/welcome/firstRunGate";
import { markOnboardingSeenOnThisDevice } from "@/features/welcome/onboardingFlowStore";

// =============================================================================
// 이미 계정이 있는 사람의 로그인 뒤 온보딩 (#6725), 실제 로그인 화면을 지난다.
//
// 맥 앱에서 로그인에 성공했고 이 기기에 「본 것」 표지가 없을 때만 온보딩이 한 번 선다.
// 화면이 세션을 넘기는 순간(`onLoggedIn`) App 이 볼 첫 표면을 그대로 묻는다.
// =============================================================================

const login = vi.hoisted(() => vi.fn());

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return { ...actual, login: (...args: unknown[]) => login(...args) as Promise<LoginResponse> };
});

// 맥 앱인가는 빌드 · 실행 상수(`IS_TAURI`)다. 시험마다 바꾼다.
const envSlot = vi.hoisted(() => ({ desktop: true }));

vi.mock("@/lib/env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/env")>();
  return {
    ...actual,
    get IS_TAURI() {
      return envSlot.desktop;
    },
  };
});

vi.mock("./discovery", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./discovery")>();
  return {
    ...actual,
    useDiscovery: () => ({ servers: [], available: false, searching: false }),
  };
});

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };

const SERVER_A = "https://a.example.com";
const session: LoginResponse = {
  accessToken: "access",
  refreshToken: "refresh",
  member: {
    id: "00000000-0000-7000-8000-000000000101",
    workspaceId: "00000000-0000-7000-8000-000000000001",
    kind: "human",
    displayName: "이도현",
    handle: "dohyun",
  },
  realtimeWebSocketUrl: "wss://example.test/connection/websocket",
};

/** 로그인 화면이 세션을 넘긴 순간 App 이 본 첫 표면. */
const surfaces: FirstRunSurface[] = [];

let mountedRoot: Root | null = null;
let mountedHost: HTMLElement | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});

beforeEach(() => {
  envSlot.desktop = true;
  localStorage.clear();
  sessionStorage.clear();
  clearAllFirstAgentMarkers();
  surfaces.length = 0;
  login.mockReset();
  login.mockResolvedValue(session);
  releaseSessionRestore();
  clearSession();
  setServerBase(null);
  clearRecentServers();
  window.history.replaceState(null, "", "/");
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("prefers-reduced-motion"),
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    addListener: () => undefined,
    removeListener: () => undefined,
    dispatchEvent: () => false,
  }));
  vi.stubGlobal("requestAnimationFrame", () => 1);
  vi.stubGlobal("cancelAnimationFrame", () => undefined);
});

afterEach(() => {
  unmount();
  setServerBase(null);
  clearRecentServers();
  clearAllFirstAgentMarkers();
  localStorage.clear();
  releaseSessionRestore();
  clearSession();
  vi.unstubAllGlobals();
});

function mount(): void {
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  act(() => {
    mountedRoot?.render(
      createElement(ConnectPage, {
        onLoggedIn: (next: LoginResponse) => {
          surfaces.push(decideFirstRunForSession({ workspaceId: next.member.workspaceId }));
        },
      })
    );
  });
}

function unmount(): void {
  if (mountedRoot) act(() => mountedRoot?.unmount());
  mountedRoot = null;
  mountedHost?.remove();
  mountedHost = null;
}

function q<T extends HTMLElement = HTMLElement>(testId: string): T | null {
  return document.querySelector<T>(`[data-testid="${testId}"]`);
}

function click(testId: string) {
  const node = q(testId);
  expect(node, testId).not.toBeNull();
  act(() => node!.click());
}

function fill(testId: string, value: string) {
  const node = q<HTMLInputElement>(testId);
  expect(node, testId).not.toBeNull();
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(node, value);
    node!.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function enterServer(base: string) {
  fill("connect-entry", base);
  click("connect-entry-submit");
}

async function signIn() {
  fill("login-email", "me@example.com");
  fill("login-password", "pw-1234");
  await act(async () => {
    click("login-submit");
  });
}

describe("이미 계정이 있는 사람의 맥 앱 로그인 (#6725)", () => {
  it("맥 앱 · 이 기기에 표지 없음: 로그인 성공 뒤 첫 표면이 온보딩이다", async () => {
    mount();
    enterServer(SERVER_A);
    await signIn();
    expect(login).toHaveBeenCalledTimes(1);
    expect(surfaces).toEqual(["first-agent"]);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(true);
  });

  it("맥 앱 · 이 기기에 「본 것」 표지 있음: 온보딩 없이 앱이다", async () => {
    markOnboardingSeenOnThisDevice();
    mount();
    enterServer(SERVER_A);
    await signIn();
    expect(surfaces).toEqual(["app"]);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
  });

  it("브라우저 로그인은 표지가 없어도 온보딩 없이 앱이다", async () => {
    envSlot.desktop = false;
    mount();
    enterServer(SERVER_A);
    await signIn();
    expect(surfaces).toEqual(["app"]);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
  });

  it("로그인에 실패하면 아무 표지도 찍지 않는다", async () => {
    login.mockRejectedValueOnce(new ApiError(401, "invalid credentials"));
    mount();
    enterServer(SERVER_A);
    await signIn();
    expect(q("login-error")).not.toBeNull();
    expect(surfaces).toEqual([]);
    expect(firstAgentIsPending(session.member.workspaceId)).toBe(false);
  });
});
