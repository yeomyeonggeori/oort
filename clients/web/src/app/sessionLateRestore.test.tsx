// @vitest-environment jsdom

import { act, createElement, useEffect, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { restoreSession, type LoginResponse } from "@momo/core/lib/api";
import { ACCOUNT_LEDGER_KEY, rowOf } from "@momo/core/lib/accountSet";
import {
  applyLogin, clearSession, getAccountLedger, hasPersistedSession, markAuthExpired, slotStorageKeys,
} from "@/lib/session";
import * as tauri from "@/lib/tauri";
import { AccountQueryProvider } from "./AccountQueryProvider";
import { currentAccountKey } from "./queryClient";
import { SignedOutContext } from "./signedOutContext";
import { useRestoredSession, type SessionLifecycle } from "@/app/session";

// ADR-0227 I-2 (#6176): 복원이 시간 예산을 넘겨 로그인 화면이 열리고, 사람이 다시 로그인한 뒤에 그 복원이 늦게 답해도
// 새 로그인의 화면은 그대로다(로그인 화면으로 돌려보내지 않는다). 사람 · 서버는 가상이다.

const restore = vi.hoisted(() => ({ answer: (_value: LoginResponse | null) => {} }));

vi.mock("@momo/core/lib/api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@momo/core/lib/api")>()),
  restoreSession: vi.fn(() => new Promise<LoginResponse | null>((resolve) => (restore.answer = resolve))),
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
  vi.restoreAllMocks();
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

const login = person("019f94e3-7a10-79cd-9dee-208f47edd9a8", "refresh");
const other = person("019f94e3-7a10-79cd-9dee-208f47edd9a9", "other-refresh");

async function mountSignedIn() {
  const unmount = vi.fn();
  function Screen() {
    const [draft, setDraft] = useState("");
    useEffect(() => () => { unmount(); }, []);
    return <button onClick={() => setDraft("draft")}>{draft}</button>;
  }
  applyLogin(login);
  expect(currentAccountKey()).not.toBe("1:-");
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => {
    root?.render(<AccountQueryProvider><Probe /><Screen /></AccountQueryProvider>);
  });
  await act(async () => restore.answer(login));
  expect(lifecycle?.status).toBe("signed-in");
  act(() => host!.querySelector("button")!.click());
  expect(host.textContent).toBe("draft");
  expect(unmount).toHaveBeenCalledTimes(0);
  return unmount;
}

function startForm(unmount: ReturnType<typeof vi.fn>) {
  expect(currentAccountKey()).toBe("1:-");
  expect(lifecycle?.status).toBe("anonymous");
  expect(host?.textContent).toBe("");
  expect(unmount).toHaveBeenCalledTimes(1);
  act(() => host!.querySelector("button")!.click());
}

async function finishForm(next: LoginResponse, unmount: ReturnType<typeof vi.fn>, previousKey: string) {
  // The ledger changes before the continuation of login/join/claim runs.
  await act(async () => applyLogin(next));
  expect(currentAccountKey()).not.toBe(previousKey);
  expect(currentAccountKey()).not.toBe("1:-");
  expect(host?.textContent).toBe("draft");
  expect(unmount).toHaveBeenCalledTimes(1);
  expect(lifecycle?.status).toBe("anonymous");
  await act(async () => lifecycle?.signIn(next));
  expect(lifecycle?.status).toBe("signed-in");
  expect(lifecycle?.session).toBe(next);
  expect(unmount).toHaveBeenCalledTimes(1);
  // Once signed in, a replacement in the very same slot must reset the tree.
  await act(async () => applyLogin(next === login ? other : login));
  expect(host?.textContent).toBe("");
  expect(unmount).toHaveBeenCalledTimes(2);
}

it.each(["pending", "settled"])("keeps the desktop sign-in form with removal %s", async (removal) => {
  const unmount = await mountSignedIn();
  const before = currentAccountKey();
  vi.spyOn(tauri, "isDesktop").mockReturnValue(true);
  // Flush the synchronous notification before afterKeychain drops the row silently.
  act(() => clearSession("signed-out"));
  expect(rowOf(getAccountLedger(), 1)?.removing).toBe(true);
  startForm(unmount);
  if (removal === "settled") {
    await act(async () => {});
    expect(rowOf(getAccountLedger(), 1)).toBeNull();
  }
  await finishForm(login, unmount, before);
});

it("keeps the form for another account after expiry leaves a reauth row", async () => {
  const unmount = await mountSignedIn();
  const before = rowOf(getAccountLedger(), 1)!.generation;
  await act(async () => markAuthExpired());
  expect(rowOf(getAccountLedger(), 1)).toMatchObject({ state: "reauth", generation: before });
  startForm(unmount);
  await finishForm(other, unmount, `1:${before}`);
});

async function signInFromOtherTabAfterLogout() {
  const unmount = await mountSignedIn();
  const key = slotStorageKeys(1).session;
  const record = localStorage.getItem(key);
  const ledger = localStorage.getItem(ACCOUNT_LEDGER_KEY);
  if (!record || !ledger) throw new Error("Missing shared login");
  await act(async () => {
    localStorage.removeItem(ACCOUNT_LEDGER_KEY);
    localStorage.removeItem(key);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: null }));
  });
  startForm(unmount);
  // The shared session becomes resumable without this tab calling signIn.
  await act(async () => {
    localStorage.setItem(ACCOUNT_LEDGER_KEY, ledger);
    localStorage.setItem(key, record);
    window.dispatchEvent(new StorageEvent("storage", { key, newValue: record }));
  });
  expect(hasPersistedSession()).toBe(true);
  expect(currentAccountKey()).not.toBe("1:-");
  expect(lifecycle?.status).toBe("anonymous");
  expect(host?.textContent).toBe("draft");
  expect(unmount).toHaveBeenCalledTimes(1);
  return unmount;
}

it("stays on the login form when another tab signs in after logout", async () => {
  await signInFromOtherTabAfterLogout();
  await act(async () => lifecycle?.signIn(login));
  expect(lifecycle?.status).toBe("signed-in");
});

it("keeps the form when this tab signs in as someone else after the other tab signs in", async () => {
  const unmount = await signInFromOtherTabAfterLogout();
  await finishForm(other, unmount, currentAccountKey());
});

it("starts anonymous when signed out even if a persisted record is still present", async () => {
  vi.mocked(restoreSession).mockClear();
  applyLogin(login);
  expect(hasPersistedSession()).toBe(true);
  host = document.createElement("div");
  root = createRoot(host);
  await act(async () => {
    root?.render(<SignedOutContext.Provider value={true}><Probe /></SignedOutContext.Provider>);
  });
  expect(lifecycle?.status).toBe("anonymous");
  expect(lifecycle?.session).toBeNull();
  expect(restoreSession).not.toHaveBeenCalled();
});
