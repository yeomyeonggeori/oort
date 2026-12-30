// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// ADR-0190 D3-n 4 (#8080): 셸이 「다시」를 위해 들고 있는 연결 값은 로그아웃 · 계정 바꾸기를 넘지 못한다. 화면을 다시 읽을 때와 앱이 꺼질 때는
// 셸이 스스로 지운다(`shell_contract.rs`). 사람 · 서버는 가상이다.

const forget = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./tauri", async (original) => ({ ...(await original<object>()), repoAttachForget: forget }));

const SERVER = "https://oort.example.com";
const member = (n: number) => ({ id: `m-${n}`, workspaceId: `00000000-0000-7000-8000-0000000000a${n}`, kind: "human" as const, displayName: "김도현", handle: "dohyeon" });
const signed = (n: number) => ({ refreshToken: `rt-${n}`, realtimeWebSocketUrl: "wss://oort.example.com/ws", member: member(n) });
let lets = true;

beforeEach(() => {
  vi.resetModules();
  localStorage.clear();
  sessionStorage.clear();
  forget.mockClear();
  lets = true;
  localStorage.setItem("momo.web.server.v1", SERVER);
  localStorage.setItem("momo.web.session.v1", JSON.stringify(signed(1)));
  vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL) => {
    const isLogin = String(input).endsWith("/v1/auth/login");
    const body = isLogin && lets ? { accessToken: "at-2", ...signed(2) } : isLogin ? { error: { message: "no" } } : {};
    return new Response(JSON.stringify(body), { status: isLogin && !lets ? 401 : 200, headers: { "Content-Type": "application/json" } });
  }));
});
afterEach(() => vi.unstubAllGlobals());

async function boot() {
  const session = await import("./session");
  await import("./coreHost");
  await session.initSessionStore();
  return session;
}
const add = (session: Awaited<ReturnType<typeof boot>>) => session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });

it("켜서 이어 쓰는 동안에는 지우지 않고, 로그아웃하면 지운다", async () => {
  const session = await boot();
  expect(forget).not.toHaveBeenCalled();
  session.clearSession("signed-out");
  expect(forget).toHaveBeenCalledTimes(1);
});

it("계정을 더해 옮겨 가거나 다른 계정으로 바꾸면 지운다. 더하지 못했으면 그대로다", async () => {
  const session = await boot();
  lets = false;
  await expect(add(session)).rejects.toThrow();
  expect(forget).not.toHaveBeenCalled();
  lets = true;
  await add(session);
  expect(forget).toHaveBeenCalledTimes(1);
  expect(session.switchAccount(1)).toBe(true);
  expect(forget).toHaveBeenCalledTimes(2);
  // 같은 계정을 다시 고른 것은 바꾼 것이 아니다.
  expect(session.switchAccount(1)).toBe(true);
  expect(forget).toHaveBeenCalledTimes(2);
});

it("보고 있지 않은 계정에서 로그아웃하는 것은 지금 계정의 값을 지우지 않는다", async () => {
  const session = await boot();
  await add(session);
  session.switchAccount(1);
  forget.mockClear();
  await session.forgetAccount(2);
  expect(forget).not.toHaveBeenCalled();
});
