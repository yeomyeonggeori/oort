// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { applyLogin, clearSession } from "@/lib/session";
import { clearPhoneLinkCardForTests } from "@/features/welcome/phoneLinkCardStore";
import { readFirstAgentMarker } from "@/features/welcome/firstAgentStore";

const restoreSession = vi.hoisted(() => vi.fn());
// 셸이 몇 번 마운트되었는가(#2893). 재진입을 열고 닫는 동안 셸이 내려가면 실시간
// 연결이 두 번 끊기고 도크·서랍 상태가 사라진다.
const shellMounts = vi.hoisted(() => ({ count: 0 }));

vi.mock("@momo/core/lib/api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@momo/core/lib/api")>();
  return {
    ...actual,
    restoreSession: (...args: unknown[]) => restoreSession(...args),
  };
});

vi.mock("@/features/chat/ChatShell", () => ({
  ChatShell: () => createElement("div", { "data-testid": "channel-list" }, "shell"),
}));

vi.mock("@/app/AppShell", async () => {
  const { createElement: h, useEffect } = await import("react");
  const { Outlet } = await import("react-router-dom");
  return {
    AppShell: () => {
      useEffect(() => {
        shellMounts.count += 1;
      }, []);
      return h("div", { "data-testid": "app-shell" }, h(Outlet));
    },
  };
});

// 화면 자체는 FirstAgentStage.test 가 잰다. 여기서는 App 이 어느 모드로 세우고
// 닫으면 셸로 돌아가는지만 본다.
vi.mock("@/features/welcome/FirstAgentStage", async () => {
  const { createElement: h } = await import("react");
  return {
    FirstAgentStage: (props: {
      mode?: string;
      reentryFrom?: string;
      onContinue: () => void;
    }) =>
      h(
        "div",
        {
          "data-testid": "first-agent-stage",
          "data-mode": props.mode,
          "data-from": props.reentryFrom,
        },
        h(
          "button",
          {
            type: "button",
            "data-testid": "stage-close",
            onClick: () => {
              window.location.hash = "#/";
              props.onContinue();
            },
          },
          "닫기"
        )
      ),
  };
});

vi.mock("@/features/updates/store", () => ({
  startUpdateWatch: () => () => undefined,
}));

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

beforeAll(async () => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
  // 이 파일의 첫 마운트는 `./App` 모듈 그래프 전체를 처음 읽어 온다(콜드 임포트). 그 값은 기능이
  // 아니라 그래프의 크기이고 부하에 비례한다 — 실측: 첫 시험 1.5~1.7s(유휴), 54개 CPU 소비자
  // 아래 2.5~3.2s, 병합 트리 게이트에서는 4.8~5.0s(#3893). 시험 안에서 읽으면 시험의 5s 가
  // 그 값을 지는데, 여기서 읽으면 시험은 마운트 이후의 동작만 잰다. 훅 한도 60s 는 성능 예산이
  // 아니라 멈춤 감지용(유휴 실측의 ~35배)이다.
  await import("./App");
  // 화면은 따로 받는 묶음이다(#8029). 같은 까닭으로 여기서 먼저 받는다.
  const { AppShell, AiConnectReentryRoute } = await import("./screens");
  await Promise.all([AppShell.preload(), AiConnectReentryRoute.preload()]);
}, 60_000);

beforeEach(() => {
  shellMounts.count = 0;
  sessionStorage.clear();
  clearPhoneLinkCardForTests(session.member.workspaceId);
  clearSession();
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
  if (mountedRoot) {
    act(() => mountedRoot?.unmount());
    mountedRoot = null;
  }
  mountedHost?.remove();
  mountedHost = null;
  sessionStorage.clear();
  clearPhoneLinkCardForTests(session.member.workspaceId);
  clearSession();
  vi.unstubAllGlobals();
});

async function mountApp(): Promise<HTMLElement> {
  const { App } = await import("./App");
  const host = document.createElement("div");
  document.body.append(host);
  mountedHost = host;
  mountedRoot = createRoot(host);
  await act(async () => {
    mountedRoot?.render(createElement(App));
    await Promise.resolve();
    await Promise.resolve();
  });
  await vi.waitFor(() => {
    expect(host.querySelector('[data-testid="session-restoring"]')).toBeNull();
  });
  return host;
}

// =============================================================================
// #2870 (RCA 1-b): 온보딩이 끝난 뒤에도 AI 연결 화면을 다시 세운다.
// =============================================================================
// 첫 테스트가 App 모듈 그래프를 처음 불러와 몇 초가 걸린다.
describe("App: AI 연결 재진입 (#2870)", { timeout: 20_000 }, () => {
  it("#/ai-connect 는 온보딩이 끝난 세션에서도 재진입 모드로 화면을 세운다", async () => {
    applyLogin(session);
    window.history.replaceState(null, "", "/#/ai-connect?from=settings");
    const host = await mountApp();
    const stage = document.querySelector('[data-testid="first-agent-stage"]');
    expect(stage?.getAttribute("data-mode")).toBe("reentry");
    expect(stage?.getAttribute("data-from")).toBe("settings");
    expect(host.querySelector('[data-testid="channel-list"]')).toBeNull();
    // 셸 안의 라우트다(#2893): 셸은 서 있고, 화면은 그 위의 전면 층이다.
    expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    expect(readFirstAgentMarker(session.member.workspaceId)).toBeNull();
  });

  it("닫으면 셸로 돌아가고, 셸에서 다시 열 수 있다", async () => {
    applyLogin(session);
    window.history.replaceState(null, "", "/#/ai-connect?from=agents");
    const host = await mountApp();
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="stage-close"]')?.click();
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
      expect(document.querySelector('[data-testid="first-agent-stage"]')).toBeNull();
    });
    await act(async () => {
      window.location.hash = "#/ai-connect?from=agents";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="first-agent-stage"]')?.getAttribute("data-mode")
      ).toBe("reentry");
    });
  });

  it("셸에서 열고 닫는 동안 셸이 다시 마운트되지 않는다(#2893)", async () => {
    applyLogin(session);
    window.history.replaceState(null, "", "/#/");
    const host = await mountApp();
    await vi.waitFor(() => {
      expect(host.querySelector('[data-testid="channel-list"]')).not.toBeNull();
    });
    expect(shellMounts.count).toBe(1);
    await act(async () => {
      window.location.hash = "#/ai-connect?from=settings";
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(
        document.querySelector('[data-testid="first-agent-stage"]')?.getAttribute("data-mode")
      ).toBe("reentry");
    });
    expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
    await act(async () => {
      document.querySelector<HTMLElement>('[data-testid="stage-close"]')?.click();
      window.dispatchEvent(new HashChangeEvent("hashchange"));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="first-agent-stage"]')).toBeNull();
      expect(host.querySelector('[data-testid="channel-list"]')).not.toBeNull();
    });
    expect(shellMounts.count).toBe(1);
  });

  it("Esc 는 재진입 층을 닫는다: 밑의 셸로 떨어지지 않는다 (#2909 review M3)", async () => {
    applyLogin(session);
    window.history.replaceState(null, "", "/#/ai-connect?from=agents");
    const host = await mountApp();
    await vi.waitFor(() => {
      expect(document.querySelector('[data-testid="first-agent-stage"]')).not.toBeNull();
    });
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      await Promise.resolve();
    });
    await vi.waitFor(() => {
      expect(window.location.hash).toBe("#/agents");
      expect(document.querySelector('[data-testid="first-agent-stage"]')).toBeNull();
    });
    void host;
  });

  it("다른 주소는 셸이다", async () => {
    applyLogin(session);
    window.history.replaceState(null, "", "/#/");
    const host = await mountApp();
    expect(document.querySelector('[data-testid="first-agent-stage"]')).toBeNull();
    expect(host.querySelector('[data-testid="app-shell"]')).not.toBeNull();
  });
});
