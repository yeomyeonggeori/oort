import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelAccessNotificationsReader } from "../features/channels/accessNotifications";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  ApiError, CHANNEL_ACCESS_NOTIFICATION_DEFAULT_LIMIT, CHANNEL_ACCESS_NOTIFICATION_KINDS,
  channelAccessNotificationsFromWire, listAgentOwnerNotifications, listChannelAccessNotifications,
  type ListChannelAccessNotificationsOptions,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const AGENT_1 = "00000000-0000-7000-8000-000000000101", CH_HIDDEN = "00000000-0000-7000-8000-000000000999";
const REQ_1 = "00000000-0000-7000-8000-000000000201", GRANT_1 = "00000000-0000-7000-8000-000000000202", GRANT_2 = "00000000-0000-7000-8000-000000000203";
const NOTE_1 = "00000000-0000-7000-8000-000000000301", NOTE_2 = "00000000-0000-7000-8000-000000000302", NOTE_3 = "00000000-0000-7000-8000-000000000303";
const ADMIN_1 = "00000000-0000-7000-8000-000000000401", ADMIN_2 = "00000000-0000-7000-8000-000000000402", GUEST_1 = "00000000-0000-7000-8000-000000000403";

const fallbackRow = (o: Record<string, unknown> = {}) => ({ id: NOTE_1, kind: "fallback_decision_needed", agentMemberId: AGENT_1, requestId: REQ_1, requestedTier: "since_approved", summaryLine: "  에이전트 「릴리스 봇」의 채널 접근 승인을 결정해 주세요  ", createdAtMs: 1734700000000, readAtMs: 1734700000100, ...o });
const movedRow = (o: Record<string, unknown> = {}) => ({ id: NOTE_2, kind: "execution_place_moved_outside", agentMemberId: AGENT_1, grantId: GRANT_1, executionPlace: "external_connection", summaryLine: "에이전트 「릴리스 봇」 실행 자리가 서버 밖으로 옮겨졌어요", createdAtMs: 1734700000200, readAtMs: null, ...o });
const reconfirmRow = (o: Record<string, unknown> = {}) => ({ id: NOTE_3, kind: "reconfirm_90d", agentMemberId: AGENT_1, grantId: GRANT_2, requestedTier: "history", summaryLine: "에이전트 「릴리스 봇」의 채널 읽기 승인(90일)을 다시 확인해 주세요", createdAtMs: 1734700000300, ...o });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setupHost(initialMemberId = ADMIN_1, initialWorkspaceId = WS_A) {
  let a: string | null = "at-1", r: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Admin" };
  const session: SessionPort = {
    getAccessToken: () => a, getRefreshToken: () => r,
    getPersistedSession: () => member ? ({ refreshToken: r ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { a = null; r = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_A) { a = "at-2"; r = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Next" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("listChannelAccessNotifications (#7892)", () => {
  it("supports omitted/1/200 limits, sends 0 recipient params, and stays separate from owner notifications", async () => {
    setupHost();
    const calls: Array<{ url: URL; method: string; cache?: RequestCache; body?: BodyInit | null }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ url: new URL(String(input)), method: init?.method ?? "GET", cache: init?.cache, body: init?.body });
      return jsonRes({ notifications: [] });
    }));
    expect(CHANNEL_ACCESS_NOTIFICATION_DEFAULT_LIMIT).toBe(50);
    await listChannelAccessNotifications(WS_A.toUpperCase());
    await listChannelAccessNotifications(WS_A, { limit: 1 });
    await listChannelAccessNotifications(WS_A, { limit: 200 });
    await listChannelAccessNotifications(WS_A, { limit: 0 });
    await listChannelAccessNotifications(WS_A, { limit: 999 });
    await listChannelAccessNotifications(WS_A, { recipientMemberId: ADMIN_1, recipientId: ADMIN_1, memberId: ADMIN_1, ownerId: ADMIN_1, agentMemberId: AGENT_1 } as ListChannelAccessNotificationsOptions);
    await listAgentOwnerNotifications(WS_A);
    expect(calls.map((c) => c.url.pathname + c.url.search)).toEqual([
      `/v1/workspaces/${WS_A}/channel-access-notifications`, `/v1/workspaces/${WS_A}/channel-access-notifications?limit=1`,
      `/v1/workspaces/${WS_A}/channel-access-notifications?limit=200`, `/v1/workspaces/${WS_A}/channel-access-notifications?limit=1`,
      `/v1/workspaces/${WS_A}/channel-access-notifications?limit=200`, `/v1/workspaces/${WS_A}/channel-access-notifications`,
      `/v1/workspaces/${WS_A}/agent-owner-notifications?include=invite`,
    ]);
    for (const c of calls.slice(0, 6)) {
      expect(c).toMatchObject({ method: "GET", cache: "no-store", body: undefined });
      expect([...c.url.searchParams.keys()].every((k) => k === "limit")).toBe(true);
    }
    await expect(listChannelAccessNotifications(WS_A, { limit: Number.NaN })).rejects.toThrow(RangeError);
    await expect(listChannelAccessNotifications("   ")).rejects.toThrow(WireShapeError);
  });

  it("parses all 3 kinds with/without readAtMs, dedupes ids, strips channel/body fields, and rejects invalid shapes", () => {
    const leakyFallback = fallbackRow({
      id: NOTE_1.toUpperCase(), agentMemberId: AGENT_1.toUpperCase(), requestId: REQ_1.toUpperCase(),
      channelId: CH_HIDDEN, channelName: "비밀-운영방", messageId: "00000000-0000-7000-8000-000000000888",
      messageBody: "유출금지본문", body: "본문노출금지", privateChannelName: "비공개방", archivedChannelIds: [CH_HIDDEN], guestHandles: ["g1"], recipientMemberId: ADMIN_1,
    });
    const parsed = channelAccessNotificationsFromWire({ notifications: [leakyFallback, movedRow(), reconfirmRow(), fallbackRow({ id: NOTE_1, summaryLine: "dup-ignored" })] }, { workspaceId: WS_A });
    expect(parsed).toHaveLength(3);
    expect(parsed.map((n) => n.kind)).toEqual([...CHANNEL_ACCESS_NOTIFICATION_KINDS]);
    expect(parsed[0]).toEqual({
      id: NOTE_1, kind: "fallback_decision_needed", agentMemberId: AGENT_1, requestId: REQ_1,
      requestedTier: "since_approved", summaryLine: fallbackRow().summaryLine, createdAtMs: 1734700000000, readAtMs: 1734700000100,
    });
    expect("readAtMs" in parsed[1]).toBe(false);
    expect("readAtMs" in parsed[2]).toBe(false);
    const serialized = JSON.stringify(parsed);
    for (const f of [CH_HIDDEN, "비밀-운영방", "유출금지본문", "본문노출금지", "비공개방", "channelId", "channelName", "messageBody"]) expect(serialized).not.toContain(f);
    for (const bad of [
      { notifications: [fallbackRow({ kind: "profile_changed" })] }, { notifications: [fallbackRow({ requestedTier: "mention_thread" })] },
      { notifications: [movedRow({ executionPlace: "unknown_place" })] }, { notifications: [fallbackRow({ readAtMs: "123" })] },
      { notifications: [fallbackRow({ summaryLine: "" })] }, { notifications: [fallbackRow({ workspaceId: WS_B })] }, {},
    ]) expect(() => channelAccessNotificationsFromWire(bad, { workspaceId: WS_A })).toThrow(WireShapeError);
  });

  it("drops previous list and late 200s after role revocation, demotion, account switch, or workspace switch", async () => {
    const host = setupHost(ADMIN_1, WS_A);
    let releaseStaleRevoke!: (res: Response) => void, revokeCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      revokeCall += 1;
      if (revokeCall === 1) return new Promise<Response>((resolve) => { releaseStaleRevoke = resolve; });
      if (revokeCall === 2) return Promise.resolve(jsonRes({ code: "forbidden", message: "not an active human workspace member" }, 403));
      return Promise.resolve(jsonRes({ code: "internal", message: "transient" }, 500));
    }));
    const revokeReader = createChannelAccessNotificationsReader();
    const staleRevoke = revokeReader.read(WS_A), denied = await revokeReader.read(WS_A);
    expect(denied.state.status).toBe("denied");
    expect(denied.state.error).toBeInstanceOf(ApiError);
    expect(revokeReader.notifications()).toEqual([]);
    releaseStaleRevoke(jsonRes({ notifications: [fallbackRow()] }));
    expect(await staleRevoke).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(await revokeReader.read(WS_A)).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(revokeReader.notifications()).toEqual([]);

    const demoteReader = createChannelAccessNotificationsReader();
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ notifications: [fallbackRow(), movedRow()] })));
    await demoteReader.read(WS_A);
    let releasePreDemote!: (res: Response) => void, demoteCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++demoteCall === 1 ? new Promise<Response>((resolve) => { releasePreDemote = resolve; }) : Promise.resolve(jsonRes({ notifications: [movedRow()] })))));
    const latePreDemote = demoteReader.read(WS_A);
    await demoteReader.read(WS_A);
    expect(demoteReader.notifications().map((n) => n.kind)).toEqual(["execution_place_moved_outside"]);
    releasePreDemote(jsonRes({ notifications: [fallbackRow(), movedRow()] }));
    expect(await latePreDemote).toMatchObject({ applied: false, discardReason: "stale_seq" });
    expect(demoteReader.notifications().map((n) => n.kind)).toEqual(["execution_place_moved_outside"]);

    const switchReleases: Array<(res: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { switchReleases.push(resolve); })));
    const pendingDirect = listChannelAccessNotifications(WS_A), pendingSwitch = demoteReader.read(WS_A);
    host.switchAccount(ADMIN_2, WS_B);
    expect(demoteReader.notifications()).toEqual([]);
    for (const release of switchReleases) release(jsonRes({ notifications: [fallbackRow()] }));
    await expect(pendingDirect).rejects.toMatchObject({ name: "AbortError" });
    expect(await pendingSwitch).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(demoteReader.notifications()).toEqual([]);

    let releaseWsA!: (res: Response) => void, wsCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++wsCalls === 1 ? new Promise<Response>((resolve) => { releaseWsA = resolve; }) : Promise.resolve(jsonRes({ notifications: [] })))));
    const wsReader = createChannelAccessNotificationsReader(), pendingWsA = wsReader.read(WS_A);
    await wsReader.read(WS_B);
    releaseWsA(jsonRes({ notifications: [reconfirmRow()] }));
    expect(await pendingWsA).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(wsReader.notifications()).toEqual([]);
  });

  it("handles identical repeat requests without retry and keeps guest, archived, and private scopes server-bounded", async () => {
    setupHost(ADMIN_1, WS_A);
    const repeatFetch = vi.fn()
      .mockResolvedValueOnce(jsonRes({ notifications: [fallbackRow(), fallbackRow({ id: NOTE_1.toUpperCase() })] }))
      .mockResolvedValueOnce(jsonRes({ notifications: [reconfirmRow({ archived: true, channelName: "보관-채널" })] }))
      .mockResolvedValueOnce(jsonRes({ code: "forbidden", message: "guests cannot read channel access notifications" }, 403));
    vi.stubGlobal("fetch", repeatFetch);
    const reader = createChannelAccessNotificationsReader();
    await reader.read(WS_A, { limit: 50 });
    expect(reader.notifications()).toHaveLength(1);
    await reader.read(WS_A, { limit: 50 });
    expect(reader.notifications()).toEqual([expect.objectContaining({ id: NOTE_3, kind: "reconfirm_90d", requestedTier: "history" })]);
    expect("channelName" in reader.notifications()[0] || "archived" in reader.notifications()[0]).toBe(false);
    expect((await reader.read(WS_A, { limit: 50 })).state.status).toBe("denied");
    expect(reader.notifications()).toEqual([]);
    expect(repeatFetch).toHaveBeenCalledTimes(3);

    setupHost(GUEST_1, WS_A);
    const guestFetch = vi.fn(async () => jsonRes({ code: "forbidden", message: "guests cannot read channel access notifications" }, 403));
    vi.stubGlobal("fetch", guestFetch);
    const guestReader = createChannelAccessNotificationsReader();
    expect((await guestReader.read(WS_A)).state.status).toBe("denied");
    expect(guestReader.notifications()).toEqual([]);
    expect(guestFetch).toHaveBeenCalledTimes(1);

    setupHost(ADMIN_2, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ notifications: [] })));
    const privateHiddenReader = createChannelAccessNotificationsReader();
    await privateHiddenReader.read(WS_A);
    expect(privateHiddenReader.notifications()).toEqual([]);
  });
});
