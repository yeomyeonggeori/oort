// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type SessionPort } from "@momo/core/runtime/host";
import { retriesAfter } from "@/app/queryClient";
import { useReadStates } from "./useWorkspace";

// =============================================================================
// ADR-0227 D7 (#6176 수리 3회차, 코드 r3 High 2): 받아 준 갱신 뒤에도 읽음 조회가 거절되면 30초 조회는 쉬지만,
// 그 창이 끝나면 한 번 다시 묻는다. 그사이 서버가 세션을 끝냈다면 그 조회의 갱신이 거절돼 만료가 선다 —
// 다른 요청이나 실시간 신호가 없어도 배지 · 점이 끝난 세션 위에 멈춰 있지 않는다.
// 실제 훅 · 앱의 재시도 규칙 · 실제 요청 문(모의 HTTP)으로 잰다. 사람 · 서버는 가상이다.
// =============================================================================

vi.mock("@/lib/tauri", () => ({ isDesktop: () => true }));

const env = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;

function Probe() {
  useReadStates("00000000-0000-7000-8000-0000000000a1");
  return null;
}

beforeAll(() => {
  env.IS_REACT_ACT_ENVIRONMENT = true;
});
beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("a read-state poll refused on a live session asks once more when its hold ends", () => {
  it("the server ending the session meanwhile is found by that one poll, with no other request", async () => {
    const state = { access: "access-0", refresh: "refresh-0", minted: 0, expired: 0, refreshes: 0, reads: 0, refuseRefresh: false };
    const member = { id: "m-1", workspaceId: "00000000-0000-7000-8000-0000000000a1", kind: "human", displayName: "김도현", handle: "dohyeon" };
    const port: SessionPort = {
      getAccessToken: () => state.access,
      getRefreshToken: () => state.refresh || null,
      getPersistedSession: () => (state.refresh ? { refreshToken: state.refresh, realtimeWebSocketUrl: "wss://a.test/ws", member: member as never } : null),
      applyLogin: () => undefined,
      applyRotation: (access, refresh) => {
        state.access = access;
        state.refresh = refresh;
      },
      markAuthExpired: () => {
        state.expired += 1;
        state.refresh = "";
      },
      clearSession: () => {
        state.refresh = "";
      },
    };
    installCoreHost({ apiBase: () => "https://a.test", absoluteApiBase: () => "https://a.test", buildMode: () => "test", session: port });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input);
        if (url.endsWith("/v1/auth/refresh")) {
          state.refreshes += 1;
          if (state.refuseRefresh) return new Response(JSON.stringify({ error: { message: "refresh token revoked" } }), { status: 401 });
          state.minted += 1;
          return new Response(JSON.stringify({ accessToken: `access-${state.minted}`, refreshToken: `refresh-${state.minted}` }), { status: 200 });
        }
        if (url.includes("/read-state")) state.reads += 1;
        return new Response(JSON.stringify({ error: { message: "unauthorized" } }), { status: 401 });
      })
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: retriesAfter, refetchOnWindowFocus: false } } });
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(QueryClientProvider, { client }, createElement(Probe)));
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_000);
    });
    // The first refusal: one rotation the server accepted, the same request refused again.
    expect([state.reads, state.refreshes, state.expired]).toEqual([2, 1, 0]);
    // The server ends the session. Nothing else asks for ten minutes.
    state.refuseRefresh = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10 * 60_000 + 1_000);
    });
    expect(state.refreshes).toBe(2);
    expect(state.expired).toBeGreaterThan(0);
  });
});
