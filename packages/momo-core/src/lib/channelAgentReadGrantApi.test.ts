import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelAgentReadGrantReader, judgeChannelReadGrantReadAccess, resolveChannelAgentReadGrantView, type ChannelReadGrantAccessInput, type ChannelReadGrantAccessVerdict } from "../features/channels/agentReadGrant";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { ApiError, CHANNEL_READ_GRANT_SOURCES, CHANNEL_READ_TIERS, channelReadGrantResponseFromWire, getChannelAgentReadGrant, listAgentOwnerNotifications, type GetChannelAgentReadGrantOptions } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1", CH_1 = "00000000-0000-7000-8000-000000000c01", CH_2 = "00000000-0000-7000-8000-000000000c02";
const AGENT_1 = "00000000-0000-7000-8000-000000000a01", AGENT_2 = "00000000-0000-7000-8000-000000000a02", GRANT_1 = "00000000-0000-7000-8000-000000000d01";
const CH_ADMIN = "00000000-0000-7000-8000-000000000201", WS_ADMIN = "00000000-0000-7000-8000-000000000202", GUEST = "00000000-0000-7000-8000-000000000203";
const grantRow = (overrides: Record<string, unknown> = {}) => ({ id: GRANT_1, workspaceId: WS_A, channelId: CH_1, agentMemberId: AGENT_1, tier: "history", grantSource: "access_request", approvedByMemberId: CH_ADMIN, approvedAtMs: 1734700001000, revokedByMemberId: null, revokedAtMs: null, ...overrides });
const grantRes = (overrides: Record<string, unknown> = {}) => ({ channelId: CH_1, agentMemberId: AGENT_1, effectiveTier: "mention_thread", grant: null, lastRevokedAtMs: null, ...overrides });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);

function setupHost(initialMemberId = CH_ADMIN, initialWorkspaceId = WS_A) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Admin" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_B) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Other" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("getChannelAgentReadGrant (#7887)", () => {
  it("crosses all 3 effectiveTier values with grant/lastRevokedAtMs, never elevates when feature is off, and preserves listAgentOwnerNotifications", async () => {
    setupHost();
    const calls: Array<{ path: string; search: string; method: string; cache: unknown }> = [];
    const wire = grantRes({ channelId: CH_1.toUpperCase(), agentMemberId: AGENT_1.toUpperCase(), effectiveTier: "mention_thread", grant: grantRow({ id: GRANT_1.toUpperCase(), workspaceId: WS_A.toUpperCase(), channelId: CH_1.toUpperCase(), agentMemberId: AGENT_1.toUpperCase(), tier: "history", grantSource: "legacy_team_migration", approvedByMemberId: null, extraField: "drop-me" }), lastRevokedAtMs: null, privateChannelName: "hidden-room", archived: true });
    const replies = [jsonRes(wire), jsonRes({ notifications: [] })];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { const u = new URL(String(input)); calls.push({ path: u.pathname, search: u.search, method: String(init?.method ?? "GET"), cache: init?.cache }); return replies.shift()!; }));
    const direct = await getChannelAgentReadGrant(WS_A.toUpperCase(), CH_1.toUpperCase(), AGENT_1.toUpperCase(), { role: "owner" } as GetChannelAgentReadGrantOptions);
    await listAgentOwnerNotifications(WS_A);
    expect(calls).toEqual([
      { path: `/v1/workspaces/${WS_A}/channels/${CH_1}/agents/${AGENT_1}/read-grant`, search: "", method: "GET", cache: "no-store" },
      { path: `/v1/workspaces/${WS_A}/agent-owner-notifications`, search: "?include=invite", method: "GET", cache: undefined },
    ]);
    expect(direct).toMatchObject({ channelId: CH_1, agentMemberId: AGENT_1, effectiveTier: "mention_thread", grant: { tier: "history", approvedByMemberId: null }, lastRevokedAtMs: null });
    expect(JSON.stringify(direct)).not.toContain("hidden-room");
    expect(JSON.stringify(direct)).not.toContain("drop-me");

    for (const tier of CHANNEL_READ_TIERS) {
      for (const [hasGrant, source] of [[false, null], [true, CHANNEL_READ_GRANT_SOURCES[0]], [true, CHANNEL_READ_GRANT_SOURCES[1]], [true, CHANNEL_READ_GRANT_SOURCES[2]]] as const) {
        for (const revoked of [null, 1734700002000]) {
          const parsed = channelReadGrantResponseFromWire(grantRes({ effectiveTier: tier, grant: hasGrant ? grantRow({ tier, grantSource: source }) : null, lastRevokedAtMs: revoked }), { workspaceId: WS_A, channelId: CH_1, agentMemberId: AGENT_1 });
          const onView = resolveChannelAgentReadGrantView(parsed, { accessLayerEnabled: true });
          const offView = resolveChannelAgentReadGrantView(parsed, { accessLayerEnabled: false });
          expect(onView).toMatchObject({ effectiveTier: tier, lastRevokedAtMs: revoked, accessLayerEnabled: true });
          expect(onView.storedGrant === null).toBe(!hasGrant);
          expect(offView).toMatchObject({ effectiveTier: tier, storedGrant: parsed.grant, lastRevokedAtMs: revoked, accessLayerEnabled: false });
        }
      }
    }
    expect(resolveChannelAgentReadGrantView(direct, { accessLayerEnabled: true })).toMatchObject({ effectiveTier: "mention_thread", storedGrant: { tier: "history" }, accessLayerEnabled: true });
    expect(resolveChannelAgentReadGrantView(direct, { accessLayerEnabled: false })).toMatchObject({ effectiveTier: "mention_thread", storedGrant: { tier: "history" }, accessLayerEnabled: false });
    const offMatrixReplies = [
      jsonRes(grantRes({ effectiveTier: "mention_thread", grant: grantRow({ tier: "history" }) })),
      jsonRes(grantRes({ effectiveTier: "since_approved", grant: grantRow({ tier: "since_approved" }) })),
      jsonRes(grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history" }) })),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => offMatrixReplies.shift()!));
    const offReader = createChannelAgentReadGrantReader({ accessLayerEnabled: false });
    for (const [expectedEffective, expectedStored] of [["mention_thread", "history"], ["since_approved", "since_approved"], ["history", "history"]] as const) {
      const settled = await offReader.read(WS_A, CH_1, AGENT_1);
      expect(settled).toMatchObject({ applied: true, state: { status: "granted", fetching: false, data: { effectiveTier: expectedEffective, storedGrant: { tier: expectedStored }, accessLayerEnabled: false } } });
      expect(offReader.effectiveTier()).toBe(expectedEffective);
      expect(offReader.storedGrant()?.tier).toBe(expectedStored);
    }
    await expect(getChannelAgentReadGrant(" ", CH_1, AGENT_1)).rejects.toThrow(WireShapeError);
    for (const bad of [grantRes({ effectiveTier: "full" }), grantRes({ grant: grantRow({ grantSource: "manual" }) }), grantRes({ grant: grantRow({ revokedAtMs: 1734700002000 }) }), { channelId: CH_1, agentMemberId: AGENT_1, effectiveTier: "mention_thread", grant: null }]) expect(() => channelReadGrantResponseFromWire(bad)).toThrow(WireShapeError);
    expect(() => channelReadGrantResponseFromWire(grantRes({ channelId: CH_2 }), { channelId: CH_1 })).toThrow(WireShapeError);
    expect(() => channelReadGrantResponseFromWire(grantRes({ grant: grantRow({ workspaceId: WS_B }) }), { workspaceId: WS_A })).toThrow(WireShapeError);
  });

  it("allows channel admin and seated workspace admin, refuses outside private admin and guest, and never applies public fallback to private", async () => {
    const matrix: Array<[ChannelReadGrantAccessInput, ChannelReadGrantAccessVerdict]> = [
      [{ workspaceRole: "member", channelKind: "public", channelRole: "admin", channelHasInChannelApprover: true }, "allowed"],
      [{ workspaceRole: "member", channelKind: "private", channelRole: "admin", channelHasInChannelApprover: true }, "allowed"],
      [{ workspaceRole: "admin", channelKind: "public", channelRole: "member", channelHasInChannelApprover: true }, "allowed"],
      [{ workspaceRole: "owner", channelKind: "private", channelRole: "member", channelHasInChannelApprover: true }, "allowed"],
      [{ workspaceRole: "admin", channelKind: "public", channelRole: null, channelHasInChannelApprover: false }, "allowed"],
      [{ workspaceRole: "admin", channelKind: "public", channelRole: null, channelHasInChannelApprover: true }, "forbidden"],
      [{ workspaceRole: "owner", channelKind: "private", channelRole: null, channelHasInChannelApprover: false }, "not_found"],
      [{ workspaceRole: "admin", channelKind: "private", channelRole: null, channelHasInChannelApprover: true }, "not_found"],
      [{ workspaceRole: "guest", channelKind: "public", channelRole: "admin", channelHasInChannelApprover: true }, "forbidden"],
      [{ workspaceRole: "guest", channelKind: "private", channelRole: "owner", channelHasInChannelApprover: true }, "forbidden"],
      [{ workspaceRole: "member", channelKind: "public", channelRole: "member", channelHasInChannelApprover: true }, "forbidden"],
      [{ workspaceRole: "owner", channelKind: "dm", channelRole: "owner", channelHasInChannelApprover: true }, "not_found"],
    ];
    for (const [input, expected] of matrix) expect(judgeChannelReadGrantReadAccess(input)).toBe(expected);

    const host = setupHost(CH_ADMIN, WS_A);
    const replies = [jsonRes(grantRes({ effectiveTier: "since_approved", grant: grantRow({ tier: "since_approved" }) })), jsonRes(grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history" }) })), errRes(404, "not_found", "channel or agent not found"), errRes(403, "forbidden", "channel read grant approval authority required")];
    vi.stubGlobal("fetch", vi.fn(async () => replies.shift()!));
    const reader = createChannelAgentReadGrantReader();
    expect((await reader.read(WS_A, CH_1, AGENT_1)).state).toMatchObject({ status: "granted", data: { effectiveTier: "since_approved" } });
    host.switchAccount(WS_ADMIN, WS_A);
    expect((await reader.read(WS_A, CH_1, AGENT_1)).state).toMatchObject({ status: "granted", data: { effectiveTier: "history" } });
    expect((await reader.read(WS_A, CH_2, AGENT_1)).state).toMatchObject({ status: "denied", deniedStatus: 404 });
    expect(reader.view()).toBeNull();
    host.switchAccount(GUEST, WS_A);
    expect((await reader.read(WS_A, CH_1, AGENT_1)).state).toMatchObject({ status: "denied", deniedStatus: 403 });
    expect(reader.effectiveTier()).toBeNull();
  });

  it("never revives an earlier grant when a later response carrying lastRevokedAtMs arrives first on the same target", async () => {
    setupHost();
    let releaseEarlier!: (r: Response) => void, releaseConcurrentStale!: (r: Response) => void, releaseNewer!: (r: Response) => void, call = 0;
    const revokedReply = grantRes({ effectiveTier: "mention_thread", grant: null, lastRevokedAtMs: 1734700002000 });
    const earlierGrant = grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history", approvedAtMs: 1734700001000 }), lastRevokedAtMs: null });
    const reApproved = grantRes({ effectiveTier: "since_approved", grant: grantRow({ tier: "since_approved", approvedAtMs: 1734700003000 }), lastRevokedAtMs: 1734700002000 });
    vi.stubGlobal("fetch", vi.fn(() => {
      call += 1;
      if (call === 1) return new Promise<Response>((r) => { releaseEarlier = r; });
      if (call === 2) return Promise.resolve(jsonRes(revokedReply));
      if (call === 3) return Promise.resolve(jsonRes(earlierGrant));
      if (call === 4) return Promise.resolve(jsonRes(grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history", approvedAtMs: 1734700001000 }), lastRevokedAtMs: 1734700002000 })));
      if (call === 5) return new Promise<Response>((r) => { releaseConcurrentStale = r; });
      return new Promise<Response>((r) => { releaseNewer = r; });
    }));
    const reader = createChannelAgentReadGrantReader();
    const fetchingTransitions: boolean[] = [];
    const unsubscribe = reader.subscribe((s) => { fetchingTransitions.push(s.fetching); });
    const slowEarlier = reader.read(WS_A, CH_1, AGENT_1);
    expect(await reader.read(WS_A, CH_1, AGENT_1)).toMatchObject({ applied: true, state: { status: "granted", fetching: false, data: { effectiveTier: "mention_thread", storedGrant: null, lastRevokedAtMs: 1734700002000 } } });
    releaseEarlier(jsonRes(earlierGrant));
    expect(await slowEarlier).toMatchObject({ applied: false, discardReason: "stale_seq", state: { status: "granted", fetching: false } });
    expect(await reader.read(WS_A, CH_1, AGENT_1)).toMatchObject({ applied: false, discardReason: "stale_seq", state: { status: "granted", fetching: false, data: { effectiveTier: "mention_thread", storedGrant: null, lastRevokedAtMs: 1734700002000 } } });
    expect(reader.getState().fetching).toBe(false);
    expect(fetchingTransitions.at(-1)).toBe(false);
    expect(await reader.read(WS_A, CH_1, AGENT_1)).toMatchObject({ applied: false, discardReason: "stale_seq", state: { status: "granted", fetching: false, data: { effectiveTier: "mention_thread", storedGrant: null, lastRevokedAtMs: 1734700002000 } } });
    expect(reader.getState().fetching).toBe(false);
    expect(reader.view()).toMatchObject({ effectiveTier: "mention_thread", storedGrant: null, lastRevokedAtMs: 1734700002000 });

    const concurrentStale = reader.read(WS_A, CH_1, AGENT_1);
    const newerInFlight = reader.read(WS_A, CH_1, AGENT_1);
    expect(reader.getState().fetching).toBe(true);
    releaseConcurrentStale(jsonRes(earlierGrant));
    expect(await concurrentStale).toMatchObject({ applied: false, discardReason: "stale_seq", state: { status: "granted", fetching: true, data: { effectiveTier: "mention_thread", storedGrant: null, lastRevokedAtMs: 1734700002000 } } });
    expect(reader.getState().fetching).toBe(true);
    expect(reader.view()).toMatchObject({ effectiveTier: "mention_thread", storedGrant: null, lastRevokedAtMs: 1734700002000 });
    releaseNewer(jsonRes(reApproved));
    expect(await newerInFlight).toMatchObject({ applied: true, discardReason: null, state: { status: "granted", fetching: false, data: { effectiveTier: "since_approved", lastRevokedAtMs: 1734700002000 } } });
    expect(reader.getState().fetching).toBe(false);
    expect(reader.storedGrant()?.approvedAtMs).toBe(1734700003000);
    unsubscribe();
  });

  it("blocks late 200 after revocation denial, handles repeat requests without retries, and isolates guest/archived/private scopes", async () => {
    const host = setupHost(CH_ADMIN, WS_A);
    let releaseSlow!: (r: Response) => void, call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? new Promise<Response>((r) => { releaseSlow = r; }) : call === 2 ? Promise.resolve(errRes(403, "forbidden", "revoked")) : Promise.resolve(errRes(500, "internal", "transient")))));
    const denyReader = createChannelAgentReadGrantReader();
    const slowGrant = denyReader.read(WS_A, CH_1, AGENT_1);
    const denied = await denyReader.read(WS_A, CH_1, AGENT_1);
    expect(denied.state).toMatchObject({ status: "denied", deniedStatus: 403 });
    expect(denied.state.error).toBeInstanceOf(ApiError);
    releaseSlow(jsonRes(grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history" }) })));
    expect(await slowGrant).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(await denyReader.read(WS_A, CH_1, AGENT_1)).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(denyReader.view()).toBeNull();

    const archivedReplies = [jsonRes(grantRes({ effectiveTier: "since_approved", grant: grantRow({ tier: "since_approved", grantSource: "direct_channel_add" }), archivedChannelIds: [CH_1], guestHandles: ["g1"] })), jsonRes(grantRes({ effectiveTier: "since_approved", grant: grantRow({ tier: "since_approved", grantSource: "direct_channel_add" }) })), errRes(403, "forbidden", "revoked")];
    const repeatFetch = vi.fn(async () => archivedReplies.shift()!);
    vi.stubGlobal("fetch", repeatFetch);
    const repeatReader = createChannelAgentReadGrantReader();
    const firstRepeat = await repeatReader.read(WS_A, CH_1, AGENT_1);
    expect(firstRepeat).toMatchObject({ applied: true, state: { status: "granted", fetching: false } });
    expect(repeatReader.effectiveTier()).toBe("since_approved");
    const firstViewJson = JSON.stringify(repeatReader.view());
    expect(firstViewJson).not.toContain("archivedChannelIds");
    expect(firstViewJson).not.toContain("guestHandles");
    expect(firstViewJson).not.toContain("g1");
    const secondRepeat = await repeatReader.read(WS_A, CH_1, AGENT_1);
    expect(secondRepeat).toMatchObject({ applied: true, state: { status: "granted", fetching: false } });
    expect(repeatReader.effectiveTier()).toBe("since_approved");
    expect(repeatReader.storedGrant()?.grantSource).toBe("direct_channel_add");
    expect(repeatFetch).toHaveBeenCalledTimes(2);
    await repeatReader.read(WS_A, CH_1, AGENT_1);
    expect(repeatReader.getState().status).toBe("denied");
    expect(repeatReader.view()).toBeNull();
    expect(repeatFetch).toHaveBeenCalledTimes(3);

    const releases: Array<(r: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { releases.push(r); })));
    const directPending = getChannelAgentReadGrant(WS_A, CH_1, AGENT_1), switchReader = createChannelAgentReadGrantReader(), readerPending = switchReader.read(WS_A, CH_1, AGENT_1);
    host.switchAccount(WS_ADMIN, WS_B);
    for (const r of releases) r(jsonRes(grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history" }) })));
    await expect(directPending).rejects.toMatchObject({ name: "AbortError" });
    expect(await readerPending).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(switchReader.view()).toBeNull();
    let releaseCh1!: (r: Response) => void, scopeCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++scopeCall === 1 ? new Promise<Response>((r) => { releaseCh1 = r; }) : Promise.resolve(jsonRes(grantRes({ channelId: CH_2, agentMemberId: AGENT_2 }))))));
    const scopeReader = createChannelAgentReadGrantReader(), pendingCh1 = scopeReader.read(WS_A, CH_1, AGENT_1);
    await scopeReader.read(WS_A, CH_2, AGENT_2);
    releaseCh1(jsonRes(grantRes({ effectiveTier: "history", grant: grantRow({ tier: "history" }) })));
    expect(await pendingCh1).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(scopeReader.effectiveTier()).toBe("mention_thread");
  });
});
