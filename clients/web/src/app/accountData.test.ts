// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// =============================================================================
// ADR-0227 D5 · I-5 (#6176) — 계정 것은 그 계정을 지울 때 0이 되고, 다른 계정의 것은 그대로다.
// 초안 · 보내지 못한 글 · 사용량 · 할당량의 마지막 값(워크스페이스 열쇠), AI 기본값(칸 열쇠), 쿼리 캐시(칸).
// 사람 · 서버는 가상이다.
// =============================================================================

const SERVER = "https://oort.example.com";
const LEGACY_SESSION_KEY = "momo.web.session.v1";
const WS1 = "00000000-0000-7000-8000-0000000000a1";
const WS2 = "00000000-0000-7000-8000-0000000000a2";
const CH = "00000000-0000-7000-8000-0000000000c1";
const SCOPE = { period: "month", bucket: "day" } as never;

function memberOf(id: string, workspaceId: string) {
  return { id, workspaceId, kind: "human", displayName: "김도현", handle: "dohyeon" };
}

beforeEach(() => {
  localStorage.clear();
  sessionStorage.clear();
  localStorage.setItem("momo.web.server.v1", SERVER);
  localStorage.setItem(
    LEGACY_SESSION_KEY,
    JSON.stringify({ refreshToken: "rt-1", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-1", WS1) })
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) =>
      String(input).endsWith("/v1/auth/login")
        ? new Response(
            JSON.stringify({ accessToken: "at-2", refreshToken: "rt-2", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-2", WS2) }),
            { status: 200 }
          )
        : new Response("{}", { status: 200 })
    )
  );
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function twoAccounts() {
  vi.resetModules();
  const session = await import("@/lib/session");
  await import("@/lib/coreHost");
  await import("./accountData");
  const drafts = await import("@/features/chat/draftStore");
  const usage = await import("@momo/core/features/settings/usageModel");
  const ai = await import("@/features/settings/aiDefaultsStore");
  const caches = await import("./queryClient");
  await session.initSessionStore();
  drafts.openDraftsForSignIn("m-1");
  await session.addAccount({ email: "dohyeon@example.com", password: "pw", workspace: "team-b" });
  return { session, drafts, usage, ai, caches };
}

describe("an account's things go with it, and only its", () => {
  it("forgetting slot 2 empties slot 2's drafts, usage, AI defaults and cache; slot 1's stay", async () => {
    const { session, drafts, usage, ai, caches } = await twoAccounts();
    expect(session.getCurrentSlot()).toBe(2);
    ai.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    const cache2 = caches.currentQueryClient();
    cache2.setQueryData(["me"], "두 번째");
    session.switchAccount(1);
    ai.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    caches.currentQueryClient().setQueryData(["me"], "첫 번째");
    localStorage.setItem(drafts.draftKey(WS1, CH), JSON.stringify({ text: "첫 계정 초안", savedAtMs: Date.now(), author: "m-1" }));
    localStorage.setItem(drafts.draftKey(WS2, CH), JSON.stringify({ text: "둘째 계정 초안", savedAtMs: Date.now(), author: "m-2" }));
    usage.rememberUsage(WS1, SCOPE, {} as never, 1);
    usage.rememberUsage(WS2, SCOPE, {} as never, 1);

    session.forgetAccount(2);

    expect(localStorage.getItem(drafts.draftKey(WS2, CH))).toBeNull();
    expect(localStorage.getItem(drafts.draftKey(WS1, CH))).not.toBeNull();
    expect(usage.recallUsage(WS2, SCOPE)).toBeNull();
    expect(usage.recallUsage(WS1, SCOPE)).not.toBeNull();
    expect(localStorage.getItem("oort.aiDefaults.v1.slot2")).toBeNull();
    expect(cache2.getQueryData(["me"])).toBeUndefined();
    expect(caches.currentQueryClient().getQueryData(["me"])).toBe("첫 번째");
    expect(Object.keys(ai.readAiDefaults())).not.toHaveLength(0);
  });

  it("signing out of every account leaves no account's AI defaults behind", async () => {
    const { session, ai } = await twoAccounts();
    ai.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    session.switchAccount(1);
    ai.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    session.forgetAllAccounts();
    expect(Object.keys(localStorage).filter((key) => key.includes("aiDefaults"))).toEqual([]);
    expect(ai.readAiDefaults()).toEqual({});
  });
});

// 로그인이 하나여도 로그아웃은 그 계정을 이 기기에서 지우는 일이다(D7): 계정 것인 AI 기본값도 함께 0이 된다.
// (앞 판은 로그아웃 뒤에도 AI 기본값을 남겼다 — 바뀐 동작이다.)
describe("one sign-in", () => {
  it("signing out erases the AI defaults record even when the settings store was never loaded", async () => {
    vi.resetModules();
    const session = await import("@/lib/session");
    await import("@/lib/coreHost");
    await import("./accountData");
    await session.initSessionStore();
    localStorage.setItem("oort.aiDefaults.v1", JSON.stringify({ appCommand: { kind: "teamKey" } }));
    session.clearSession();
    expect(localStorage.getItem("oort.aiDefaults.v1")).toBeNull();
  });

  // 만료(갱신 거절)는 같은 사람의 다음 로그인을 위해 줄과 계정 것을 남긴다(D7 · O-9). 그 뒤에 사람이 직접 로그아웃하면
  // — 한 칸이든 모든 칸이든 — 줄도 계정 것도 0이 된다.
  it.each([
    ["로그아웃", async (api: typeof import("@momo/core/lib/api")) => api.logout()],
    ["모든 워크스페이스에서 로그아웃", async (_api: typeof import("@momo/core/lib/api"), session: typeof import("@/lib/session")) => session.forgetAllAccounts()],
  ])("a slot waiting for a sign-in again: %s still erases its line and its AI defaults", async (_name, signOut) => {
    vi.resetModules();
    const session = await import("@/lib/session");
    await import("@/lib/coreHost");
    await import("./accountData");
    const api = await import("@momo/core/lib/api");
    await session.initSessionStore();
    localStorage.setItem("oort.aiDefaults.v1", JSON.stringify({ appCommand: { kind: "teamKey" } }));
    // The refresh was refused: the screen's expiry effect clears it, the line waits for a sign-in.
    session.markAuthExpired();
    session.clearSession();
    expect(session.getAccountLedger()?.rows.map((row) => row.state)).toEqual(["reauth"]);
    expect(localStorage.getItem("oort.aiDefaults.v1")).not.toBeNull();
    await signOut(api, session);
    expect(localStorage.getItem("oort.aiDefaults.v1")).toBeNull();
    expect(session.getAccountLedger()?.rows ?? []).toEqual([]);
  });

  it("signing out leaves no AI defaults of that account behind", async () => {
    vi.resetModules();
    const session = await import("@/lib/session");
    await import("@/lib/coreHost");
    await import("./accountData");
    const ai = await import("@/features/settings/aiDefaultsStore");
    await session.initSessionStore();
    ai.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    expect(localStorage.getItem("oort.aiDefaults.v1")).not.toBeNull();
    session.clearSession();
    expect(localStorage.getItem("oort.aiDefaults.v1")).toBeNull();
  });
});

// 결정 ① (#6176 수리 3회차): 만료(갱신 거절) 뒤 계정 것은 **같은 사람**의 다음 로그인을 위해서만 남는다.
// 대상: 그 칸의 AI 기본값 · 그 워크스페이스의 초안 · 사용량 · 할당량. 신원: 서버 origin + 워크스페이스 + 멤버.
// 기간: 그 칸의 줄이 남아 있는 동안 — 다른 사람이 그 칸에 로그인하면(줄의 세대가 바뀌면) 그 자리에서 지운다.
describe("an expired slot keeps its account's things for the same person only", () => {
  it.each([
    ["another member signs in", "m-9", false],
    ["the same member signs in again", "m-1", true],
  ])("after an expiry, %s: the previous account's AI defaults and drafts %#", async (_name, memberId, kept) => {
    vi.resetModules();
    const session = await import("@/lib/session");
    await import("@/lib/coreHost");
    await import("./accountData");
    const drafts = await import("@/features/chat/draftStore");
    await session.initSessionStore();
    localStorage.setItem("oort.aiDefaults.v1", JSON.stringify({ appCommand: { kind: "teamKey" } }));
    localStorage.setItem(drafts.draftKey(WS1, CH), JSON.stringify({ text: "앞 사람 초안", savedAtMs: Date.now(), author: "m-1" }));
    session.markAuthExpired();
    session.clearSession();
    expect(session.getAccountLedger()?.rows.map((row) => row.state)).toEqual(["reauth"]);

    session.applyLogin({ accessToken: "at-9", refreshToken: "rt-9", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf(memberId, WS1) } as never);

    expect(localStorage.getItem("oort.aiDefaults.v1") !== null).toBe(kept);
    expect(localStorage.getItem(drafts.draftKey(WS1, CH)) !== null).toBe(kept);
    expect(session.getAccountLedger()?.rows.map((row) => [row.memberId, row.state])).toEqual([[memberId, "ok"]]);
  });
});
