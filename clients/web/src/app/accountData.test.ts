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
    localStorage.setItem(drafts.draftKey(WS1, CH, 1), JSON.stringify({ text: "첫 계정 초안", savedAtMs: Date.now(), author: "m-1" }));
    localStorage.setItem(drafts.draftKey(WS2, CH, 2), JSON.stringify({ text: "둘째 계정 초안", savedAtMs: Date.now(), author: "m-2" }));
    // 신고한 글의 번호 목록 (ADR-0241 D5): 누가 무엇을 신고했는지다.
    for (const key of ["momo.web.hidden.v1", "momo.web.hidden.v1.slot2"]) localStorage.setItem(key, JSON.stringify(["owner", "message"]));
    usage.rememberUsage(WS1, SCOPE, {} as never, 1);
    usage.rememberUsage(WS2, SCOPE, {} as never, 1);

    session.forgetAccount(2);

    expect(localStorage.getItem(drafts.draftKey(WS2, CH, 2))).toBeNull();
    expect(localStorage.getItem(drafts.draftKey(WS1, CH, 1))).not.toBeNull();
    expect([localStorage.getItem("momo.web.hidden.v1.slot2"), localStorage.getItem("momo.web.hidden.v1") !== null]).toEqual([null, true]);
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
    expect(Object.keys(localStorage).filter((key) => key.includes("aiDefaults") || key.includes("web.hidden"))).toEqual([]);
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

// 만료 뒤 같은 서버·워크스페이스·멤버의 줄이 유지되는 동안 AI 기본값과 초안을 보존한다.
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

it("channel choices expire with their account and leave the other workspace alone", async () => {
  const { session } = await twoAccounts();
  const channels = await import("@/features/workbench/local/share/repoChannelStore");
  const keys = (ws: string, id: string) => [
    `oort.phoneLinkCard.v1:${ws}`, `momo.web.firstAgent.v1:${ws}`, `oort.welcomeKickoffShown.v1:${ws}:${id}`,
    `momo.firstMention.v1:${ws}:channel:agent`, `oort.expressions.usage:${ws}:${id}`, `oort.expressions.favorites:${ws}:${id}`,
    `oort.expressions.suggest:${ws}:${id}`, `momo.web.firstAgentPending.v1@${ws}:${id}`,
    "momo.cohosted.prompted.v1:" + JSON.stringify([id, SERVER, ws, "endpoint"]),
  ];
  const firstKeys = keys(WS1, "m-1");
  const secondKeys = keys(WS2, "m-2");
  for (const key of [...firstKeys, ...secondKeys]) localStorage.setItem(key, "1");
  channels.rememberChannelFor(WS2, "repo", "second");
  session.switchAccount(1);
  channels.rememberChannelFor(WS1, "repo", "first");
  expect(channels.lastChannelFor(WS1, "repo")).toBe("first");
  session.markAuthExpired();
  session.clearSession();
  session.applyLogin({ accessToken: "a", refreshToken: "r", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf("m-9", WS1) } as never);
  expect(channels.lastChannelFor(WS1, "repo")).toBeNull();
  expect(firstKeys.filter(key => localStorage.getItem(key) !== null)).toEqual([]);
  expect(secondKeys.filter(key => localStorage.getItem(key) === null)).toEqual([]);
  session.switchAccount(2);
  expect(channels.lastChannelFor(WS2, "repo")).toBe("second");
});

it("removes only the replaced workspace from reminder and DM records", async () => {
  const { session } = await twoAccounts();
  const closed = await import("@/features/sidebar/sidebarDmClosure");
  const { dmClosureCacheKey } = await import("@/features/sidebar/dmClosureCache");
  const { DM_CLOSURE_CACHE_KEY } = await import("@/features/sidebar/dmClosureModel");
  const { REMINDER_WATERMARK_STORAGE_KEY, reminderWatermarkKey } = await import("@/features/reminders/watermark");
  // 둘째 계정(slot 2)의 기록은 둘째 칸에 적는다.
  closed.closeDmOnDevice(WS2, CH, 2);
  closed.closeDmOnDevice(WS2, CH, 3, null);
  for (const key of [dmClosureCacheKey(2), reminderWatermarkKey(2)]) {
    localStorage.setItem(key, JSON.stringify({ [WS2]: 2 }));
  }
  session.switchAccount(1);
  // 첫 계정(slot 1)의 기록은 첫 칸에 적는다.
  closed.closeDmOnDevice(WS1, CH, 1);
  for (const key of [DM_CLOSURE_CACHE_KEY, REMINDER_WATERMARK_STORAGE_KEY]) {
    localStorage.setItem(key, JSON.stringify({ [WS1]: 1, [WS2]: 2 }));
  }
  sessionStorage.setItem("momo.web.deviceLinkLive.v1", "1");
  session.applyLogin({ accessToken: "a", refreshToken: "r", member: memberOf("m-9", WS1) } as never);
  expect(sessionStorage.getItem("momo.web.deviceLinkLive.v1")).toBeNull();
  expect(closed.closedDmsFor(WS1)).toEqual({});
  // 첫 칸에 있는 동안에는 둘째 칸의 닫힌 DM이 노출되지 않는다.
  expect(closed.closedDmsFor(WS2)).toEqual({});
  for (const key of [DM_CLOSURE_CACHE_KEY, REMINDER_WATERMARK_STORAGE_KEY]) {
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ [WS2]: 2 });
  }
  // 둘째 칸으로 전환하면 둘째 칸의 메모리·저장 기록이 그대로 돌아온다.
  session.switchAccount(2);
  expect(closed.closedDmsFor(WS2)).toEqual({ [CH]: 3 });
  expect(JSON.parse(localStorage.getItem(`${closed.SIDEBAR_CLOSED_DMS_STORAGE_KEY}.slot2`)!)[WS2]).toEqual({ [CH]: 2 });
  for (const key of [dmClosureCacheKey(2), reminderWatermarkKey(2)]) {
    expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ [WS2]: 2 });
  }
});

it.each([[WS2, "m-2", SERVER, true], [WS2, "m-9", SERVER, false], [WS1, "m-2", SERVER, false], [WS2, "m-2", "https://next.example", false]] as const)(
  "second-slot defaults and drafts follow the same identity %s %s %s", async (workspace, id, server, keep) => {
    const { session, drafts, ai } = await twoAccounts();
    const generation = session.currentAccountClaim()!.generation;
    ai.writeAiDefaults({ appCommand: { kind: "teamKey" } });
    localStorage.setItem(drafts.draftKey(WS2, CH), "{}");
    session.markAuthExpired();
    session.clearSession();
    localStorage.setItem("momo.web.server.v1", server);
    window.dispatchEvent(new StorageEvent("storage", { key: "momo.web.server.v1", newValue: server }));
    session.applyLogin({ accessToken: "a", refreshToken: "r", realtimeWebSocketUrl: "wss://oort.example.com/ws", member: memberOf(id, workspace) } as never);
    expect(session.currentAccountClaim()?.generation === generation).toBe(keep);
    expect(localStorage.getItem("oort.aiDefaults.v1.slot2") !== null).toBe(keep);
    expect(localStorage.getItem(drafts.draftKey(WS2, CH)) !== null).toBe(keep);
  }
);
