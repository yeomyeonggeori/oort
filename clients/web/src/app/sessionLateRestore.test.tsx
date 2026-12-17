// @vitest-environment jsdom

import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import type { LoginResponse } from "@momo/core/lib/api";
import { ACCOUNT_LEDGER_KEY } from "@momo/core/lib/accountSet";
import { applyLogin, clearSession, hasPersistedSession, slotStorageKeys } from "@/lib/session";
import { useRestoredSession, type SessionLifecycle } from "@/app/session";

// ADR-0227 I-2 (#6176): 복원이 시간 예산을 넘겨 로그인 화면이 열리고, 사람이 다시 로그인한 뒤에 그 복원이 늦게 답해도
// 새 로그인의 화면은 그대로다(로그인 화면으로 돌려보내지 않는다). 사람 · 서버는 가상이다.

const restore = vi.hoisted(() => ({ answer: (_value: LoginResponse | null) => {} }));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  restoreSession: () => new Promise<LoginResponse | null>((resolve) => (restore.answer = resolve)),
  logout: vi.fn(async () => undefined),
}));

const reactActEnvironment = globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean };
let root: Root | null = null;
let host: HTMLElement | null = null;
let lifecycle: SessionLifecycle | null = null;

beforeAll(() => {
  reactActEnvironment.IS_REACT_ACT_ENVIRONMENT = true;
});
afterEach(() => {
  if (root) act(() => root?.unmount());
  root = null;
  host?.remove();
  host = null;
  lifecycle = null;
  clearSession();
  localStorage.clear();
});

function Probe() {
  lifecycle = useRestoredSession();
  return null;
}

const person = (id: string, refreshToken: string) =>
  ({
    accessToken: "access",
    refreshToken,
    realtimeWebSocketUrl: "wss://example.test/connection/websocket",
    member: { id, workspaceId: "00000000-0000-7000-8000-000000000001", kind: "human", displayName: "김도현", handle: "dohyeon" },
  }) as unknown as LoginResponse;

describe("a restore that answers after a new sign-in", () => {
  it("does not take the new sign-in's screen back to the login form", async () => {
    applyLogin(person("019f94e3-7a10-79cd-9dee-208f47edd9a8", "refresh-old"));
    host = document.createElement("div");
    document.body.append(host);
    root = createRoot(host);
    await act(async () => {
      root?.render(createElement(Probe));
    });
    expect(lifecycle?.status).toBe("restoring");
    const fresh = person("019f94e3-7a10-79cd-9dee-208f47edd9a8", "refresh-new");
    await act(async () => {
      lifecycle?.signIn(fresh);
    });
    await act(async () => {
      restore.answer(null);
    });
    expect(lifecycle?.status).toBe("signed-in");
    expect(lifecycle?.session).toBe(fresh);
  });
});

it("stays on the login form when another tab signs in after logout", async () => {
  const { AccountQueryProvider } = await import("./AccountQueryProvider");
  const { currentAccountKey } = await import("./queryClient");
  const login = person("019f94e3-7a10-79cd-9dee-208f47edd9a8", "refresh");
  applyLogin(login);
  expect(currentAccountKey()).not.toBe("1:-");
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => {
    root?.render(<AccountQueryProvider><Probe /></AccountQueryProvider>);
  });
  await act(async () => restore.answer(login));
  expect(lifecycle?.status).toBe("signed-in");
  const key = slotStorageKeys(1).session;
  const record = localStorage.getItem(key);
  const ledger = localStorage.getItem(ACCOUNT_LEDGER_KEY);
  if (!record || !ledger) throw new Error("Missing shared login");
  await act(async () => {
    localStorage.removeItem(ACCOUNT_LEDGER_KEY);
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: null }));
  });
  expect(currentAccountKey()).toBe("1:-");
  expect(lifecycle?.status).toBe("anonymous");
  // The shared session becomes resumable without this tab calling signIn.
  await act(async () => {
    localStorage.setItem(ACCOUNT_LEDGER_KEY, ledger);
    localStorage.setItem(key, record);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: record }));
  });
  expect(hasPersistedSession()).toBe(true);
  expect(currentAccountKey()).not.toBe("1:-");
  expect(lifecycle?.status).toBe("anonymous");
  await act(async () => lifecycle?.signIn(login));
  expect(lifecycle?.status).toBe("signed-in");
});
