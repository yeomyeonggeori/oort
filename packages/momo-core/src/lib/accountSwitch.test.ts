import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { installCoreHost, resetCoreHost, type AccountPort, type SessionPort } from "../runtime/host";
import { authedRequest, fetchRealtimeTokenAs, refreshSessionOutcome, restoreSession } from "./api";
import { NetworkError } from "./http";
import { nextSessionEpoch, sessionStamp } from "./sessionStamp";

// ADR-0227 D4 · I-2 · 마3-4 (#6176): 요청은 만든 순간의 계정에 묶인다. 전환 중에 401을 받은 앞 계정의 요청은
// 앞 계정의 토큰만 돌리고 앞 계정의 서버로만 다시 간다. 두 계정은 같은 서버(1단계)의 서로 다른 워크스페이스다.
const BASE = "https://oort.example";
const WS_A = "00000000-0000-0000-0000-0000000000a1";
const WS_B = "00000000-0000-0000-0000-0000000000b1";

function account(name: "A" | "B", workspaceId: string, origin = BASE) {
  const state = { access: `at-${name}0`, refresh: `rt-${name}0`, rotations: 0, expired: false, cleared: 0 };
  const port: AccountPort = {
    getAccessToken: () => state.access,
    getRefreshToken: () => state.refresh,
    getPersistedSession: () => ({
      refreshToken: state.refresh,
      realtimeWebSocketUrl: "wss://oort.example/ws",
      member: { id: `m-${name}`, workspaceId, kind: "human", displayName: "김도현", handle: "dohyeon" },
    }),
    applyLogin: () => {},
    applyRotation: (access, refresh) => {
      state.access = access;
      state.refresh = refresh;
      state.rotations += 1;
    },
    markAuthExpired: () => {
      state.expired = true;
    },
    clearSession: () => {
      state.cleared += 1;
    },
    accountOrigin: () => origin,
  };
  return { port, state };
}

let current: AccountPort;
/** The stored server, as the host answers it now. */
let server = BASE;
let calls: Array<{ path: string; authorization: string | null; body: string }>;
const a = () => accounts.A;
let accounts: { A: ReturnType<typeof account>; B: ReturnType<typeof account> };

function facade(): SessionPort {
  return {
    getAccessToken: () => current.getAccessToken(),
    getRefreshToken: () => current.getRefreshToken(),
    getPersistedSession: () => current.getPersistedSession(),
    applyLogin: (r) => current.applyLogin(r),
    applyRotation: (x, y) => current.applyRotation(x, y),
    markAuthExpired: () => current.markAuthExpired(),
    clearSession: () => current.clearSession(),
    accountOrigin: () => current.accountOrigin?.() ?? null,
    currentAccount: () => current,
  };
}

function switchTo(next: AccountPort) {
  nextSessionEpoch();
  current = next;
}

beforeEach(() => {
  accounts = { A: account("A", WS_A), B: account("B", WS_B) };
  current = accounts.A.port;
  server = BASE;
  calls = [];
  installCoreHost({ apiBase: () => server, absoluteApiBase: () => server, buildMode: () => "test", session: facade() });
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("a request stays its own account's across a switch (I-2)", () => {
  it("a 401 that lands after the switch rotates the sending account's token and goes again as it", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const authorization = new Headers(init?.headers).get("Authorization");
        calls.push({ path: url.pathname, authorization, body: String(init?.body ?? "") });
        if (url.pathname === "/v1/auth/refresh") {
          return new Response(JSON.stringify({ accessToken: "at-A1", refreshToken: "rt-A1" }), { status: 200 });
        }
        if (authorization === "Bearer at-A0") {
          // The person switched to B while A's request was in the air.
          switchTo(accounts.B.port);
          return new Response("{}", { status: 401 });
        }
        return new Response("{}", { status: 200 });
      })
    );
    await authedRequest(`/v1/workspaces/${WS_A}/channels`);
    expect(calls.map((call) => [call.path, call.authorization])).toEqual([
      [`/v1/workspaces/${WS_A}/channels`, "Bearer at-A0"],
      ["/v1/auth/refresh", null],
      [`/v1/workspaces/${WS_A}/channels`, "Bearer at-A1"],
    ]);
    expect(JSON.parse(calls[1]!.body).refreshToken).toBe("rt-A0");
    expect(a().state.rotations).toBe(1);
    expect(accounts.B.state).toMatchObject({ access: "at-B0", refresh: "rt-B0", rotations: 0, expired: false });
  });

  it("a rotation in the air when the app switches is applied to its own account, not revoked", async () => {
    let answer = (_res: Response) => {};
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        calls.push({ path: url.pathname, authorization: new Headers(init?.headers).get("Authorization"), body: String(init?.body ?? "") });
        if (url.pathname === "/v1/auth/refresh") return new Promise<Response>((resolve) => (answer = resolve));
        return new Response("{}", { status: 200 });
      })
    );
    const rotating = refreshSessionOutcome();
    await vi.waitFor(() => expect(calls.some((call) => call.path === "/v1/auth/refresh")).toBe(true));
    switchTo(accounts.B.port);
    answer(new Response(JSON.stringify({ accessToken: "at-A1", refreshToken: "rt-A1" }), { status: 200 }));
    await expect(rotating).resolves.toBe("rotated");
    expect(a().state).toMatchObject({ access: "at-A1", refresh: "rt-A1", rotations: 1 });
    expect(calls.map((call) => call.path)).not.toContain("/v1/auth/logout");
    expect(accounts.B.state.rotations).toBe(0);
  });
});

// ADR-0227 I-1 · I-2 (#6176): 기다린 뒤에도 시작한 계정만 읽고, 그 계정의 고정으로만 보낸다.
describe("an await never moves the work onto the account switched to", () => {
  function stubFetch(refresh: () => Promise<Response> | Response, onBearer?: (authorization: string | null) => Response | undefined) {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = new URL(String(input));
        const authorization = new Headers(init?.headers).get("Authorization");
        calls.push({ path: `${url.origin}${url.pathname}`, authorization, body: String(init?.body ?? "") });
        if (url.pathname === "/v1/auth/refresh") return refresh();
        return onBearer?.(authorization) ?? new Response("{}", { status: 200 });
      })
    );
  }

  it("a 401 whose rotation is in the air when the app switches is still sent again as its account", async () => {
    let answer = (_res: Response) => {};
    stubFetch(
      () => new Promise<Response>((resolve) => (answer = resolve)),
      (authorization) => (authorization === "Bearer at-A0" ? new Response("{}", { status: 401 }) : undefined)
    );
    const write = authedRequest(`/v1/workspaces/${WS_A}/messages`, { method: "POST", body: "{}" });
    await vi.waitFor(() => expect(calls.some((call) => call.path.endsWith("/v1/auth/refresh"))).toBe(true));
    switchTo(accounts.B.port);
    answer(new Response(JSON.stringify({ accessToken: "at-A1", refreshToken: "rt-A1" }), { status: 200 }));
    await expect(write).resolves.toBeTruthy();
    expect(calls.map((call) => [call.path, call.authorization])).toEqual([
      [`${BASE}/v1/workspaces/${WS_A}/messages`, "Bearer at-A0"],
      [`${BASE}/v1/auth/refresh`, null],
      [`${BASE}/v1/workspaces/${WS_A}/messages`, "Bearer at-A1"],
    ]);
    expect(accounts.B.state).toMatchObject({ access: "at-B0", refresh: "rt-B0", rotations: 0, cleared: 0 });
  });

  it("an account's refresh token is held to its own pin, not the current account's", async () => {
    // Two accounts pinned to two origins; the app switches while A's rotation is in progress.
    accounts = { A: account("A", WS_A, "https://a.test"), B: account("B", WS_B, "https://b.test") };
    accounts.A.port.exclusiveRotation = async <T,>(work: () => Promise<T>): Promise<T> => {
      await Promise.resolve();
      switchTo(accounts.B.port);
      server = "https://b.test";
      return work();
    };
    current = accounts.A.port;
    server = "https://a.test";
    stubFetch(
      () => new Response(JSON.stringify({ accessToken: "at-A1", refreshToken: "rt-A1" }), { status: 200 }),
      (authorization) => (authorization === "Bearer at-A0" ? new Response("{}", { status: 401 }) : undefined)
    );
    await expect(authedRequest(`/v1/workspaces/${WS_A}/channels`)).rejects.toBeTruthy();
    expect(calls.filter((call) => call.path.startsWith("https://b.test"))).toEqual([]);
    expect(calls.some((call) => call.body.includes("rt-A0") && !call.path.startsWith("https://a.test"))).toBe(false);
    expect(accounts.B.state).toMatchObject({ rotations: 0, cleared: 0, expired: false });
  });

  it("a restore whose refresh is refused after a switch clears its own account only", async () => {
    let answer = (_res: Response) => {};
    stubFetch(() => new Promise<Response>((resolve) => (answer = resolve)));
    const restoring = restoreSession();
    await vi.waitFor(() => expect(calls.some((call) => call.path.endsWith("/v1/auth/refresh"))).toBe(true));
    switchTo(accounts.B.port);
    answer(new Response(JSON.stringify({ error: { message: "refresh token already used or revoked" } }), { status: 401 }));
    await expect(restoring).resolves.toBeNull();
    expect(accounts.A.state.cleared).toBe(1);
    expect(accounts.B.state).toMatchObject({ cleared: 0, expired: false, refresh: "rt-B0" });
  });

  it("a restore that lands after a switch is not handed to the account now showing", async () => {
    let answer = (_res: Response) => {};
    stubFetch(() => new Promise<Response>((resolve) => (answer = resolve)));
    const restoring = restoreSession();
    await vi.waitFor(() => expect(calls.some((call) => call.path.endsWith("/v1/auth/refresh"))).toBe(true));
    switchTo(accounts.B.port);
    answer(new Response(JSON.stringify({ accessToken: "at-A1", refreshToken: "rt-A1" }), { status: 200 }));
    await expect(restoring).resolves.toBeNull();
    expect(accounts.A.state).toMatchObject({ access: "at-A1", refresh: "rt-A1", cleared: 0 });
    expect(accounts.B.state).toMatchObject({ cleared: 0, rotations: 0, access: "at-B0" });
  });
});

// 실시간 토큰 콜백은 연결을 만든 계정의 것만 돌려준다: 토큰을 받는 사이에 계정이 바뀌면 그 토큰을 내주지 않는다.
describe("the realtime token callback answers its own connection's account only", () => {
  it("a token that arrives after a switch is not handed to the old connection", async () => {
    const createdAs = sessionStamp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        switchTo(accounts.B.port);
        return new Response(JSON.stringify({ token: "rt-token-A" }), { status: 200 });
      })
    );
    await expect(fetchRealtimeTokenAs(createdAs)).rejects.toBeInstanceOf(NetworkError);
  });
});
