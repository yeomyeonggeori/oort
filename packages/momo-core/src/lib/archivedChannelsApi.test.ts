import { afterEach, describe, expect, it, vi } from "vitest";
import { createArchivedChannelsReader, sortArchivedChannels } from "../features/channels/archivedChannels";
import { channelActiveHuddleOf } from "../features/huddles/huddleModel";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { createDeferred } from "../testkit";
import { ApiError, CHANNEL_LIST_DEFAULT_LIMIT, archivedChannelsFromWire, channelsWithArchivedFromWire, listArchivedChannels, listChannels, type ListArchivedChannelsOptions } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const U_1 = "00000000-0000-7000-8000-000000000101", U_2 = "00000000-0000-7000-8000-000000000102";
const C_PUB = "00000000-0000-7000-8000-000000000201", C_PRIV = "00000000-0000-7000-8000-000000000202", C_DM = "00000000-0000-7000-8000-000000000203";
const C_ARCH_PUB = "00000000-0000-7000-8000-000000000204", C_ARCH_PRIV = "00000000-0000-7000-8000-000000000205", C_ARCH_DM = "00000000-0000-7000-8000-000000000206";
const HUDDLE = { huddle_id: "00000000-0000-7000-8000-000000000901", started_at: "2026-12-03T12:54:15.054Z", participant_count: 2, member_ids: [U_1, U_2] };
const row = (over: Record<string, unknown> = {}) => ({
  id: C_ARCH_PUB, workspaceId: WS_A, kind: "public", name: "sprint-10", memberIds: [],
  browseListed: false, isDefault: false, muted: false, archivedAtMs: 1734700000000, active_huddle: null, ...over,
});
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);

function setupHost(initialMemberId = U_1, initialWorkspaceId = WS_A) {
  let access: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null =
    { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "m1", displayName: "Member 1" };
  const session: SessionPort = {
    getAccessToken: () => access, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { access = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_A) { access = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "m2", displayName: "Member 2" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("listArchivedChannels and archived channel separation (#7883)", () => {
  it("keeps listChannels query-free, sends include_archived=true only on archived reads, and selects only archivedAtMs channels", async () => {
    setupHost();
    const seen: { path: string; cache?: RequestCache }[] = [];
    const mixed = { channels: [
      row({ id: C_PUB, name: "general", archivedAtMs: undefined, browseListed: true, active_huddle: HUDDLE }),
      row({ id: C_PRIV, kind: "private", name: "core", archivedAtMs: undefined }),
      row({ id: C_DM, kind: "dm", name: undefined, dmKey: "dm-1", memberIds: [U_1, U_2], archivedAtMs: undefined }),
      row({ id: C_ARCH_PUB, name: "sprint-10", archivedAtMs: 1734700000100 }),
      row({ id: C_ARCH_PRIV, kind: "private", name: "sprint-2", archivedAtMs: 1734700000200 }),
      row({ id: C_ARCH_DM, kind: "dm", name: undefined, dmKey: "dm-old", memberIds: [U_1, U_2], archivedAtMs: 1734700000300 }),
    ] };
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const u = new URL(String(input)); seen.push({ path: u.pathname + u.search, cache: init?.cache }); return jsonRes(mixed);
    }));
    expect(CHANNEL_LIST_DEFAULT_LIMIT).toBe(200);
    const defaultList = await listChannels(WS_A), archived = await listArchivedChannels(WS_A.toUpperCase());
    for (const opts of [{ limit: 1 }, { limit: 500 }, { limit: 0 }, { limit: 999 }, { memberId: U_1, role: "owner" } as ListArchivedChannelsOptions]) await listArchivedChannels(WS_A, opts);
    expect(seen.map((s) => s.path)).toEqual([
      `/v1/workspaces/${WS_A}/channels`, `/v1/workspaces/${WS_A}/channels?include_archived=true`,
      `/v1/workspaces/${WS_A}/channels?include_archived=true&limit=1`, `/v1/workspaces/${WS_A}/channels?include_archived=true&limit=500`,
      `/v1/workspaces/${WS_A}/channels?include_archived=true&limit=1`, `/v1/workspaces/${WS_A}/channels?include_archived=true&limit=500`,
      `/v1/workspaces/${WS_A}/channels?include_archived=true`,
    ]);
    expect(seen[1].cache).toBe("no-store");
    expect(defaultList.map((c) => c.id)).toEqual([C_PUB, C_PRIV, C_DM]);
    expect(archived.map((c) => c.id)).toEqual([C_ARCH_PUB, C_ARCH_PRIV]);
    expect(sortArchivedChannels(archived, "ko-KR").map((c) => c.name)).toEqual(["sprint-2", "sprint-10"]);
    await expect(listArchivedChannels(WS_A, { limit: Number.NaN })).rejects.toThrow(RangeError);
    expect(() => archivedChannelsFromWire({ channels: [row({ archivedAtMs: "123" })] }, WS_A)).toThrow(WireShapeError);
    expect(() => archivedChannelsFromWire({ channels: [row({ kind: "secret" })] }, WS_A)).toThrow(WireShapeError);
    expect(() => archivedChannelsFromWire({}, WS_A)).toThrow(WireShapeError);
  });

  it("dedupes repeated responses, never mixes archived channels into the default list, and preserves active_huddle decoding", async () => {
    setupHost();
    const payload = { channels: [
      row({ id: C_PUB, name: "general", archivedAtMs: undefined, active_huddle: HUDDLE }),
      row({ id: C_ARCH_PUB, name: "old-pub", archivedAtMs: 1734700000100 }),
      row({ id: C_ARCH_PUB.toUpperCase(), name: "old-pub-dup", archivedAtMs: 1734700000100 }),
    ] };
    const part = channelsWithArchivedFromWire(payload, WS_A);
    expect(part.active.map((c) => c.id)).toEqual([C_PUB]);
    expect(part.archived.map((c) => c.id)).toEqual([C_ARCH_PUB]);
    expect(channelActiveHuddleOf(part.active[0])).toEqual({ huddleId: HUDDLE.huddle_id, startedAtMs: Date.UTC(2026, 11, 3, 12, 54, 15, 54), participantCount: 2, memberIds: [U_1, U_2] });
    expect(channelActiveHuddleOf(part.archived[0])).toBeNull();
    expect("active_huddle" in part.active[0]).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(payload)));
    const defaultRows = await listChannels(WS_A);
    expect(defaultRows.every((c) => c.archivedAtMs === undefined)).toBe(true);
    expect(channelActiveHuddleOf(defaultRows[0])?.huddleId).toBe(HUDDLE.huddle_id);
    const reader = createArchivedChannelsReader();
    await reader.read(WS_A);
    const firstSnapshot = reader.channels();
    await reader.read(WS_A);
    expect(reader.channels()).toBe(firstSnapshot);
    expect(reader.channels().map((c) => c.id)).toEqual([C_ARCH_PUB]);
    expect(reader.appliedCount()).toBe(1);
  });

  it("never backfills names after private-channel leave or guest narrowing and drops late replies after account switch", async () => {
    const host = setupHost(U_1, WS_A);
    vi.stubGlobal("fetch", vi.fn()
      .mockResolvedValueOnce(jsonRes({ channels: [row({ id: C_ARCH_PRIV, kind: "private", name: "secret-archive" }), row({ id: C_ARCH_PUB, name: "pub-archive" })] }))
      .mockResolvedValueOnce(jsonRes({ channels: [row({ id: C_ARCH_PUB, name: "pub-archive" })] }))
      .mockResolvedValueOnce(jsonRes({ channels: [] })));
    const reader = createArchivedChannelsReader();
    await reader.read(WS_A);
    expect(reader.channels().map((c) => c.name)).toEqual(["secret-archive", "pub-archive"]);
    await reader.read(WS_A);
    expect(reader.channels().map((c) => c.name)).toEqual(["pub-archive"]);
    await reader.read(WS_A);
    expect(reader.channels()).toEqual([]);

    const leavingGate = createDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn(() => leavingGate.promise));
    const inFlight = reader.read(WS_A);
    reader.onMembershipChange();
    leavingGate.resolve(jsonRes({ channels: [row({ id: C_ARCH_PRIV, kind: "private", name: "secret-archive" })] }));
    expect((await inFlight).discardReason).toBe("scope_mismatch");
    expect(reader.channels()).toEqual([]);

    const directGate = createDeferred<Response>(), readerGate = createDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(directGate.promise).mockReturnValueOnce(readerGate.promise));
    const directReq = listArchivedChannels(WS_A), readerReq = reader.read(WS_A);
    host.switchAccount(U_2, WS_A);
    directGate.resolve(jsonRes({ channels: [row({ id: C_ARCH_PUB, name: "old-account" })] }));
    readerGate.resolve(jsonRes({ channels: [row({ id: C_ARCH_PUB, name: "old-account" })] }));
    await expect(directReq).rejects.toMatchObject({ name: "AbortError" });
    expect((await readerReq).discardReason).toBe("session_mismatch");
    expect(reader.syncSession().status).toBe("checking");
    expect(reader.channels()).toEqual([]);
  });

  it("enforces openapi whitelist, denial-first lock, duplicate-request race/revocation, and guest/private/tenant bounds", async () => {
    setupHost(U_1, WS_A);
    const slowGrant = createDeferred<Response>(), fastDeny = createDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(slowGrant.promise).mockReturnValueOnce(fastDeny.promise).mockResolvedValueOnce(errRes(500, "internal", "boom")));
    const reader = createArchivedChannelsReader();
    const r1 = reader.read(WS_A), r2 = reader.read(WS_A);
    fastDeny.resolve(errRes(403, "forbidden", "not a workspace member"));
    expect((await r2).state.status).toBe("denied");
    slowGrant.resolve(jsonRes({ channels: [row({ id: C_ARCH_PUB, name: "stale-after-deny" })] }));
    expect((await r1).discardReason).toBe("denied_lock");
    await reader.read(WS_A);
    expect(reader.channels()).toEqual([]);

    const older = createDeferred<Response>(), newer = createDeferred<Response>();
    vi.stubGlobal("fetch", vi.fn().mockReturnValueOnce(older.promise).mockReturnValueOnce(newer.promise));
    const raceReader = createArchivedChannelsReader();
    const pOld = raceReader.read(WS_A), pNew = raceReader.read(WS_A);
    newer.resolve(jsonRes({ channels: [row({ id: C_ARCH_PUB, name: "guest-allowed", hiddenChannelNames: ["leak"], privateNote: "no" })] }));
    await pNew;
    older.resolve(jsonRes({ channels: [row({ id: C_ARCH_PRIV, kind: "private", name: "revoked-private" })] }));
    expect((await pOld).discardReason).toBe("stale_seq");
    expect(raceReader.channels()).toHaveLength(1);
    expect("hiddenChannelNames" in raceReader.channels()[0] || "privateNote" in raceReader.channels()[0]).toBe(false);

    const revFetch = vi.fn().mockResolvedValueOnce(jsonRes({ channels: [row({ id: C_ARCH_PUB, name: "guest-allowed" })] })).mockResolvedValueOnce(errRes(403, "forbidden", "workspace scope mismatch"));
    vi.stubGlobal("fetch", revFetch);
    const seqReader = createArchivedChannelsReader();
    await seqReader.read(WS_A);
    await seqReader.read(WS_A);
    expect(revFetch).toHaveBeenCalledTimes(2);
    expect(seqReader.getState().status).toBe("denied");
    expect(seqReader.channels()).toEqual([]);

    vi.stubGlobal("fetch", vi.fn(async () => errRes(403, "forbidden", "forbidden")));
    await expect(listArchivedChannels(WS_A)).rejects.toBeInstanceOf(ApiError);
    expect(() => archivedChannelsFromWire({ channels: [row({ workspaceId: WS_B })] }, WS_A)).toThrow(WireShapeError);
  });
});
