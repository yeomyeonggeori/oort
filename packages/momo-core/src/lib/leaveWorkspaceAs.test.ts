import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installCoreHost, resetCoreHost, type AccountPort, type SessionPort } from "../runtime/host";
import { ApiError, leaveWorkspace, leaveWorkspaceAs } from "./api";

// ADR-0227 D7 · I-1 · I-2 (#7188): 쉬는 칸의 나가기는 그 칸의 자격 · 서버로만(A · B는 서버가 다름). 고정 밖 거절은 requestBinding.test.ts.
const A_BASE = "https://a.test";
const B_BASE = "https://b.test";
const WS_A = "00000000-0000-0000-0000-0000000000a1";
const WS_B = "00000000-0000-0000-0000-0000000000b1";

function account(name: "A" | "B", workspaceId: string, base: string, access: string | null) {
  const state = { access, refresh: `rt-${name}0`, rotations: 0, expired: false };
  const port: AccountPort = {
    getAccessToken: () => state.access,
    getRefreshToken: () => state.refresh,
    getPersistedSession: () => ({
      refreshToken: state.refresh,
      realtimeWebSocketUrl: `${base}/ws`,
      member: { id: `m-${name}`, workspaceId, kind: "human", displayName: "김도현", handle: "dohyeon" },
    }),
    applyLogin: () => {},
    applyRotation: (next, refresh) => void Object.assign(state, { access: next, refresh, rotations: state.rotations + 1 }),
    markAuthExpired: () => void (state.expired = true),
    clearSession: () => {},
    accountOrigin: () => base,
    accountBase: () => base,
  };
  return { port, state };
}

let A: ReturnType<typeof account>;
let B: ReturnType<typeof account>;
let calls: Array<{ url: string; authorization: string | null; body: string }>;
let answer: (authorization: string | null) => Response;

beforeEach(() => {
  A = account("A", WS_A, A_BASE, "at-A0");
  B = account("B", WS_B, B_BASE, null);
  calls = [];
  answer = () => new Response(JSON.stringify({ memberId: "m", status: "left" }), { status: 200 });
  const session: SessionPort = { ...A.port, currentAccount: () => A.port };
  installCoreHost({ apiBase: () => A_BASE, absoluteApiBase: () => A_BASE, buildMode: () => "test", session });
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    const authorization = new Headers(init?.headers).get("Authorization");
    calls.push({ url: `${url.origin}${url.pathname}`, authorization, body: String(init?.body ?? "") });
    const next = B.state.rotations + 1;
    if (url.pathname === "/v1/auth/refresh") return new Response(JSON.stringify({ accessToken: `at-B${next}`, refreshToken: `rt-B${next}` }));
    return answer(authorization);
  });
});

afterEach(() => void (vi.unstubAllGlobals(), resetCoreHost()));

describe("leaveWorkspaceAs — 그 칸의 자격으로만 (#7188)", () => {
  it("토큰이 메모리에 없는 쉬는 칸: 그 칸의 갱신 토큰을 먼저 돌리고, 그 칸의 서버로 그 칸의 토큰만 싣는다", async () => {
    await expect(leaveWorkspaceAs(B.port, WS_B)).resolves.toEqual({ memberId: "m", status: "left" });
    expect(calls.map((call) => [call.url, call.authorization])).toEqual([
      [`${B_BASE}/v1/auth/refresh`, null],
      [`${B_BASE}/v1/workspaces/${WS_B}/members/me`, "Bearer at-B1"],
    ]);
    expect(JSON.parse(calls[0]!.body).refreshToken).toBe("rt-B0");
    // 음성: 지금 칸의 토큰 · 서버는 한 번도 나가지 않고, 지금 칸은 돌지도 끝나지도 않는다.
    expect(calls.some((call) => call.url.startsWith(A_BASE) || String(call.authorization).includes("at-A"))).toBe(false);
    expect(A.state).toMatchObject({ access: "at-A0", refresh: "rt-A0", rotations: 0, expired: false });
  });

  it("401은 그 칸만 한 번 돌려 다시 보내고, 마지막 소유자 409는 ApiError 409로 돌려준다(끝남 선언 없음)", async () => {
    B.state.access = "at-B0";
    answer = (authorization) =>
      new Response(JSON.stringify({ error: { message: "last owner" } }), { status: authorization === "Bearer at-B0" ? 401 : 409 });
    const error = await leaveWorkspaceAs(B.port, WS_B).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ApiError);
    expect((error as ApiError).status).toBe(409);
    expect(calls.map((call) => call.authorization)).toEqual(["Bearer at-B0", null, "Bearer at-B1"]);
    expect(B.state).toMatchObject({ rotations: 1, expired: false });
    expect(A.state.rotations).toBe(0);
  });

  it("대조: 지금 칸의 나가기(leaveWorkspace)는 예전처럼 지금 칸의 토큰으로 지금 서버에 간다", async () => {
    await leaveWorkspace(WS_A);
    expect(calls.map((call) => [call.url, call.authorization])).toEqual([[`${A_BASE}/v1/workspaces/${WS_A}/members/me`, "Bearer at-A0"]]);
    expect(B.state.rotations).toBe(0);
  });
});
