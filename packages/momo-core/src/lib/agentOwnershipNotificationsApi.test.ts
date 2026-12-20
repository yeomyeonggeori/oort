import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentOwnershipNotificationsReader } from "../features/agents/ownershipNotifications";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  AGENT_OWNERSHIP_NOTIFICATION_DEFAULT_LIMIT, AGENT_OWNERSHIP_NOTIFICATION_GRANT_TIERS, AGENT_OWNERSHIP_NOTIFICATION_SCHEMA,
  ApiError, agentOwnershipNotificationsFromWire, listAgentOwnerNotifications, listAgentOwnershipNotifications, type ListAgentOwnershipNotificationsOptions,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const id = (n: string) => `00000000-0000-7000-8000-${n.padStart(12, "0")}`;
const WS_A = id("a1"), WS_B = id("b1"), AGENT_1 = id("101"), OWNER = id("201"), ADMIN = id("202");
const TRANS_1 = id("301"), NOTE_1 = id("401"), NOTE_2 = id("402"), G_PUB = id("501"), G_HID1 = id("502"), G_HID2 = id("503");
const CH_PUB = id("601"), CH_PRIV = id("602"), CH_ARCH = id("603");
const grant = (o: Record<string, unknown> = {}) => ({ grantId: G_PUB, channelId: CH_PUB, channelName: "general", channelVisible: true, tier: "since_approved", ...o });
const notice = (o: Record<string, unknown> = {}) => ({
  id: NOTE_1, transitionId: TRANS_1, agentMemberId: AGENT_1, transitionKind: "transfer_to_team",
  teamMemoryAllowed: true, remainingGrants: [grant()], summaryLine: "  소유권이 팀으로 양도됐어요  ", createdAtMs: 1734700000000, readAtMs: null, ...o,
});
const env = (notifications: unknown[]) => ({ schema: AGENT_OWNERSHIP_NOTIFICATION_SCHEMA, notifications });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const deferred = () => { let resolve!: (r: Response) => void; return { promise: new Promise<Response>((r) => { resolve = r; }), resolve }; };

function setupHost(initialMemberId = OWNER, initialWorkspaceId = WS_A) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null =
    { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Owner" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_A) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Admin" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("listAgentOwnershipNotifications (#7882)", () => {
  it("verifies limit 1/200/omitted, sends 0 recipient params, separates grants and teamMemoryAllowed, and stays distinct from owner notifications", async () => {
    setupHost();
    const calls: Array<{ url: URL; cache?: RequestCache }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input)); calls.push({ url, cache: init?.cache });
      return jsonRes(url.pathname.endsWith("/agent-owner-notifications") ? { notifications: [] } : env([]));
    }));
    expect(AGENT_OWNERSHIP_NOTIFICATION_DEFAULT_LIMIT).toBe(50);
    await listAgentOwnershipNotifications(WS_A.toUpperCase());
    for (const opts of [{ limit: 1 }, { limit: 200 }, { limit: 0 }, { limit: 999 },
      { recipientMemberId: OWNER, recipientId: OWNER, ownerId: OWNER, memberId: OWNER, agentMemberId: AGENT_1 } as ListAgentOwnershipNotificationsOptions]) {
      await listAgentOwnershipNotifications(WS_A, opts);
    }
    await listAgentOwnerNotifications(WS_A);
    const base = `/v1/workspaces/${WS_A}/agent-ownership-notifications`;
    expect(calls.slice(0, 6).map((c) => c.url.pathname + c.url.search)).toEqual([base, `${base}?limit=1`, `${base}?limit=200`, `${base}?limit=1`, `${base}?limit=200`, base]);
    expect(calls[6].url.pathname).toBe(`/v1/workspaces/${WS_A}/agent-owner-notifications`);
    for (const c of calls.slice(0, 6)) { expect(c.cache).toBe("no-store"); expect([...c.url.searchParams.keys()].every((k) => k === "limit")).toBe(true); }
    await expect(listAgentOwnershipNotifications(WS_A, { limit: Number.NaN })).rejects.toThrow(RangeError);
    await expect(listAgentOwnershipNotifications("   ")).rejects.toThrow(WireShapeError);
    const parsed = agentOwnershipNotificationsFromWire(env([
      notice({ id: NOTE_1, transitionKind: "transfer_to_team", teamMemoryAllowed: true, readAtMs: null,
        remainingGrants: AGENT_OWNERSHIP_NOTIFICATION_GRANT_TIERS.map((tier, i) => grant({ grantId: id(`51${i}`), tier })) }),
      notice({ id: NOTE_2, transitionKind: "revert_to_personal", teamMemoryAllowed: false, remainingGrants: [], readAtMs: 1734700000555 }),
    ]), WS_A);
    expect(parsed[0]).toMatchObject({ teamMemoryAllowed: true, readAtMs: null, summaryLine: "  소유권이 팀으로 양도됐어요  " });
    expect(parsed[0].remainingGrants.map((g) => g.tier)).toEqual([...AGENT_OWNERSHIP_NOTIFICATION_GRANT_TIERS]);
    expect(parsed[1]).toMatchObject({ teamMemoryAllowed: false, remainingGrants: [], readAtMs: 1734700000555 });
    for (const bad of [{ schema: "wrong.v1", notifications: [] }, env([notice({ transitionKind: "promoted" })]),
      env([notice({ teamMemoryAllowed: "yes" })]), env([notice({ readAtMs: "123" })]), env([notice({ summaryLine: "" })]),
      env([notice({ remainingGrants: [grant({ tier: "full_admin" })] })])]) expect(() => agentOwnershipNotificationsFromWire(bad)).toThrow(WireShapeError);
  });

  it("clears channelId and channelName when channelVisible is false, keeps visible channel intact, and never revives private names from prior lists", async () => {
    setupHost();
    const pub = { grantId: G_PUB, channelId: CH_PUB, channelName: "general", channelVisible: true, tier: "since_approved" };
    const hid2 = { grantId: G_HID2, channelId: null, channelName: null, channelVisible: false, tier: "history" };
    const parsed = agentOwnershipNotificationsFromWire(env([notice({ remainingGrants: [
      grant({ grantId: G_PUB, channelId: CH_PUB.toUpperCase() }), grant({ grantId: G_HID1, channelId: null, channelName: null, channelVisible: false, tier: "history" }),
      grant({ grantId: G_HID2, channelId: CH_PRIV, channelName: "secret-finance", channelVisible: false, tier: "mention_thread" }),
    ] })]), WS_A);
    expect(parsed[0].remainingGrants).toEqual([pub, { grantId: G_HID1, channelId: null, channelName: null, channelVisible: false, tier: "history" }, { ...hid2, tier: "mention_thread" }]);
    expect(() => agentOwnershipNotificationsFromWire(env([notice({ remainingGrants: [grant({ channelVisible: true, channelId: null })] })]))).toThrow(WireShapeError);
    let step = 0;
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(env([notice({ remainingGrants: [grant(), ++step === 1 ? grant({ grantId: G_HID2, channelId: CH_PRIV, channelName: "secret-finance", channelVisible: true, tier: "history" }) : hid2] })]))));
    const reader = createAgentOwnershipNotificationsReader();
    await reader.read(WS_A);
    expect(reader.notifications()[0].remainingGrants[1].channelName).toBe("secret-finance");
    await reader.read(WS_A);
    expect(reader.notifications()[0].remainingGrants).toEqual([pub, hid2]);
    expect(JSON.stringify(reader.notifications())).not.toMatch(new RegExp(`secret-finance|${CH_PRIV}`));
  });

  it("applies identical lists once and leaves 0 stored or late-arriving notifications after channel leave, account switch, or workspace switch", async () => {
    const host = setupHost(OWNER, WS_A), reader = createAgentOwnershipNotificationsReader();
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(env([notice({ id: NOTE_1, remainingGrants: [grant(), grant({ grantId: G_PUB.toUpperCase(), channelName: "ignored" })] }), notice({ id: NOTE_1.toUpperCase(), summaryLine: "dup" })]))));
    await reader.read(WS_A);
    const firstSnap = reader.notifications();
    await reader.read(WS_A);
    expect([reader.notifications() === firstSnap, reader.notifications().length, reader.notifications()[0].remainingGrants.length, reader.appliedCount()]).toEqual([true, 1, 1, 1]);
    const leaveDef = deferred(), d1 = deferred(), d2 = deferred(), wsDef = deferred();
    let leaveSignal: AbortSignal | undefined, sw = 0, wsCalls = 0;
    vi.stubGlobal("fetch", vi.fn((_i: RequestInfo | URL, init?: RequestInit) => { leaveSignal = init?.signal ?? undefined; return leaveDef.promise; }));
    const pendingLeave = reader.read(WS_A);
    reader.onChannelLeave();
    expect([reader.notifications(), leaveSignal?.aborted]).toEqual([[], true]);
    leaveDef.resolve(jsonRes(env([notice({ remainingGrants: [grant({ channelId: CH_PRIV, channelName: "secret-finance" })] })])));
    expect([await pendingLeave, reader.notifications()]).toEqual([expect.objectContaining({ applied: false, discardReason: "scope_mismatch" }), []]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(env([notice()]))));
    await reader.read(WS_A);
    vi.stubGlobal("fetch", vi.fn(() => (++sw === 1 ? d1.promise : d2.promise)));
    const pendingDirect = listAgentOwnershipNotifications(WS_A), pendingSwitch = reader.read(WS_A);
    host.switchAccount(ADMIN, WS_B);
    expect(reader.notifications()).toEqual([]);
    d1.resolve(jsonRes(env([notice()]))); d2.resolve(jsonRes(env([notice()])));
    await expect(pendingDirect).rejects.toMatchObject({ name: "AbortError" });
    expect([await pendingSwitch, reader.notifications()]).toEqual([expect.objectContaining({ applied: false, discardReason: "session_mismatch" }), []]);
    vi.stubGlobal("fetch", vi.fn(() => (++wsCalls === 1 ? wsDef.promise : Promise.resolve(jsonRes(env([]))))));
    const wsReader = createAgentOwnershipNotificationsReader(), pendingWsA = wsReader.read(WS_A);
    await wsReader.read(WS_B);
    wsDef.resolve(jsonRes(env([notice()])));
    expect([await pendingWsA, wsReader.notifications()]).toEqual([expect.objectContaining({ applied: false, discardReason: "scope_mismatch" }), []]);
  });

  it("blocks late 200 after earlier permission revocation, compares repeated calls, and keeps only server-allowed guest/archived/private scope", async () => {
    setupHost(OWNER, WS_A);
    const staleDef = deferred();
    let call = 0, repeatCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? staleDef.promise
      : Promise.resolve(call === 2 ? jsonRes({ code: "forbidden", message: "agent promotion requires a full human app session" }, 403) : jsonRes({ code: "internal", message: "transient" }, 500)))));
    const reader = createAgentOwnershipNotificationsReader(), staleRevoke = reader.read(WS_A), denied = await reader.read(WS_A);
    expect([denied.state.status, denied.state.error instanceof ApiError, reader.notifications()]).toEqual(["denied", true, []]);
    staleDef.resolve(jsonRes(env([notice()])));
    expect(await staleRevoke).toMatchObject({ applied: false, discardReason: "denied_lock" });
    await reader.read(WS_A);
    expect([reader.getState().status, reader.notifications()]).toEqual(["denied", []]);

    vi.stubGlobal("fetch", vi.fn(async () => (++repeatCalls === 1 ? jsonRes(env([notice()])) : jsonRes({ code: "forbidden", message: "revoked" }, 403))));
    const repeatReader = createAgentOwnershipNotificationsReader(), guestReader = createAgentOwnershipNotificationsReader();
    await repeatReader.read(WS_A);
    expect([(await repeatReader.read(WS_A)).state.status, repeatCalls, repeatReader.notifications()]).toEqual(["denied", 2, []]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(env([]))));
    await guestReader.read(WS_A);
    expect(guestReader.notifications()).toEqual([]);

    const scoped = agentOwnershipNotificationsFromWire(env([notice({
      recipientMemberId: OWNER, archivedChannelIds: [CH_ARCH], privateChannelNames: ["secret-finance"],
      remainingGrants: [
        grant({ grantId: G_PUB, channelId: CH_ARCH, channelName: "archived-ops", channelVisible: true, tier: "since_approved", rawChannelName: "extra" }),
        grant({ grantId: G_HID1, channelId: null, channelName: null, channelVisible: false, tier: "history", privateChannelName: "secret-finance" }),
      ],
    })]), WS_A);
    expect([Object.keys(scoped[0]).sort(), Object.keys(scoped[0].remainingGrants[0]).sort()]).toEqual([
      ["agentMemberId", "createdAtMs", "id", "readAtMs", "remainingGrants", "summaryLine", "teamMemoryAllowed", "transitionId", "transitionKind"],
      ["channelId", "channelName", "channelVisible", "grantId", "tier"],
    ]);
    expect(scoped[0].remainingGrants).toEqual([
      { grantId: G_PUB, channelId: CH_ARCH, channelName: "archived-ops", channelVisible: true, tier: "since_approved" },
      { grantId: G_HID1, channelId: null, channelName: null, channelVisible: false, tier: "history" },
    ]);
    expect(() => agentOwnershipNotificationsFromWire(env([notice({ workspaceId: WS_B })]), WS_A)).toThrow(WireShapeError);
  });
});
