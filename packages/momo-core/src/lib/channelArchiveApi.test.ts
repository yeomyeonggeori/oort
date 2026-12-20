import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelArchiveController, type ChannelArchiveActionResult } from "../features/channels/archive";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { ApiError, archiveChannel, buildUnarchiveChannelBody, CHANNEL_ARCHIVE_CONFLICT_CODES, channelArchiveResultFromWire, leaveChannel, listChannels, unarchiveChannel, type Channel, type UnarchiveChannelOptions } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const CH_PUB = "00000000-0000-7000-8000-000000000101", CH_PRIV = "00000000-0000-7000-8000-000000000102";
const CH_DEF = "00000000-0000-7000-8000-000000000103", CH_DM = "00000000-0000-7000-8000-000000000104";
const CH_GDM = "00000000-0000-7000-8000-000000000105", CH_OTHER = "00000000-0000-7000-8000-000000000106";
const ADMIN = "00000000-0000-7000-8000-000000000201", GUEST = "00000000-0000-7000-8000-000000000202", ARCHIVED_AT = 1734700001000;
const wire = (o: Record<string, unknown> = {}) => ({ id: CH_PUB, workspaceId: WS_A, kind: "public", name: "releases", topic: "Launch notes", isGroup: false, memberIds: [], browseListed: true, isDefault: false, muted: false, active_huddle: null, ...o });
const row = (o: Partial<Channel> = {}): Channel => ({ id: CH_PUB, workspaceId: WS_A, kind: "public", name: "releases", topic: "Launch notes", memberIds: [], browseListed: true, isDefault: false, muted: false, activeHuddle: null, ...o });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const errRes = (status: number, code: string, message = code) => jsonRes({ error: { code, message } }, status);

function setupHost(memberId = ADMIN, workspaceId = WS_A) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: memberId, workspaceId, kind: "human", handle: "u1", displayName: "Admin" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_B) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Other" }; nextSessionEpoch(); } };
}

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("archiveChannel & unarchiveChannel (#7884)", () => {
  it("contrasts archive with same-id restore, omits name when unnamed, sends only explicit replacement name with no suffix, and stays separate from leaveChannel/listChannels", async () => {
    setupHost();
    const calls: Array<{ method: string; path: string; body: string | undefined; cache: RequestCache | undefined }> = [];
    const replies = [
      jsonRes({ channels: [wire()] }), jsonRes({ channel: wire({ archivedAtMs: ARCHIVED_AT }) }), errRes(409, "channel_name_conflict"),
      jsonRes({ channel: wire({ name: "releases-archive" }) }), jsonRes({ channel: wire({ archivedAtMs: ARCHIVED_AT }) }),
      jsonRes({ channel: wire() }), jsonRes({ channelId: CH_PUB, memberId: ADMIN, archived: false }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push({ method: init?.method ?? "GET", path: new URL(String(input)).pathname, body: typeof init?.body === "string" ? init.body : undefined, cache: init?.cache });
      return replies.shift()!;
    }));
    expect(CHANNEL_ARCHIVE_CONFLICT_CODES).toContain("channel_name_conflict");
    expect("name" in buildUnarchiveChannelBody()).toBe(false);
    expect(buildUnarchiveChannelBody({ name: "releases-archive", extra: "drop" } as UnarchiveChannelOptions)).toEqual({ name: "releases-archive" });
    expect(() => buildUnarchiveChannelBody({ name: "" })).toThrow(RangeError);
    await expect(unarchiveChannel(WS_A, CH_PUB, { name: "   " })).rejects.toThrow(RangeError);
    expect((await listChannels(WS_A))[0].id).toBe(CH_PUB);
    expect(await archiveChannel(WS_A.toUpperCase(), CH_PUB.toUpperCase())).toMatchObject({ id: CH_PUB, workspaceId: WS_A, archivedAtMs: ARCHIVED_AT, activeHuddle: null });
    await expect(unarchiveChannel(WS_A, CH_PUB)).rejects.toMatchObject({ status: 409, code: "channel_name_conflict" });
    const renamed = await unarchiveChannel(WS_A, CH_PUB, { name: "releases-archive" });
    expect(renamed).toMatchObject({ id: CH_PUB, name: "releases-archive" });
    expect("archivedAtMs" in renamed).toBe(false);
    await archiveChannel(WS_A, CH_PUB);
    const sameName = await unarchiveChannel(WS_A, CH_PUB);
    expect(sameName).toMatchObject({ id: CH_PUB, name: "releases" });
    expect("archivedAtMs" in sameName).toBe(false);
    expect(await leaveChannel(WS_A, CH_PUB)).toEqual({ channelId: CH_PUB, memberId: ADMIN, archived: false });
    expect(calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `GET /v1/workspaces/${WS_A}/channels`, `POST /v1/workspaces/${WS_A}/channels/${CH_PUB}/archive`, `POST /v1/workspaces/${WS_A}/channels/${CH_PUB}/unarchive`,
      `POST /v1/workspaces/${WS_A}/channels/${CH_PUB}/unarchive`, `POST /v1/workspaces/${WS_A}/channels/${CH_PUB}/archive`, `POST /v1/workspaces/${WS_A}/channels/${CH_PUB}/unarchive`,
      `DELETE /v1/workspaces/${WS_A}/channels/${CH_PUB}/members/me`,
    ]);
    expect(calls[1].body === undefined && calls[1].cache === "no-store" && !("name" in JSON.parse(calls[2].body!))).toBe(true);
    expect(JSON.parse(calls[3].body!)).toEqual({ name: "releases-archive" });
    expect(JSON.parse(calls[5].body!)).toEqual({});
    expect(() => channelArchiveResultFromWire({ channel: wire({ id: CH_OTHER }) }, { action: "unarchive", workspaceId: WS_A, channelId: CH_PUB })).toThrow(WireShapeError);
    expect(() => channelArchiveResultFromWire({ channel: wire() }, { action: "archive", workspaceId: WS_A, channelId: CH_PUB })).toThrow(WireShapeError);
    expect(() => channelArchiveResultFromWire({ channel: wire({ archivedAtMs: ARCHIVED_AT }) }, { action: "unarchive", workspaceId: WS_A, channelId: CH_PUB })).toThrow(WireShapeError);
  });

  it("never mutates the local channel list on default, DM, group DM, guest, outside private admin, general-lock, or feature-off 404 refusals", async () => {
    setupHost();
    const initial: Channel[] = [
      row({ id: CH_DEF, name: "general", isDefault: true }), row({ id: CH_PUB, name: "releases" }),
      row({ id: CH_DM, kind: "dm", name: undefined, dmKey: "pair:1", memberIds: [ADMIN, GUEST] }),
      row({ id: CH_GDM, kind: "dm", name: "trio", dmKey: "group:1", memberIds: [ADMIN, GUEST] }),
      row({ id: CH_PRIV, kind: "private", name: "ops", archivedAtMs: ARCHIVED_AT }),
    ];
    const ctrl = createChannelArchiveController();
    ctrl.setChannels(WS_A, initial);
    for (const [op, ch, status, code] of [
      ["archive", CH_DEF, 409, "default_channel_not_archivable"], ["archive", CH_DM, 404, "not_found"], ["archive", CH_GDM, 404, "not_found"],
      ["archive", CH_PUB, 403, "forbidden"], ["unarchive", CH_OTHER, 404, "not_found"], ["archive", CH_PUB, 404, "not_found"], ["unarchive", CH_PRIV, 409, "general_channel_locked"],
    ] as const) {
      vi.stubGlobal("fetch", vi.fn(async () => errRes(status, code)));
      const before = ctrl.channels(), settled = op === "archive" ? await ctrl.archive(WS_A, ch) : await ctrl.unarchive(WS_A, ch);
      expect(settled.error).toBeInstanceOf(ApiError);
      expect(settled.error).toMatchObject({ status, code });
      expect(ctrl.channels()).toBe(before);
      expect(ctrl.channels()).toEqual(initial);
    }
    await expect(ctrl.unarchive(WS_A, CH_PRIV, { name: "   " })).rejects.toThrow(RangeError);
    expect(ctrl.channels()).toEqual(initial);
    expect(() => channelArchiveResultFromWire({ channel: wire({ kind: "dm", archivedAtMs: ARCHIVED_AT }) }, { action: "archive", workspaceId: WS_A, channelId: CH_PUB })).toThrow(WireShapeError);
    expect(() => channelArchiveResultFromWire({ channel: wire({ isDefault: true, archivedAtMs: ARCHIVED_AT }) }, { action: "archive", workspaceId: WS_A, channelId: CH_PUB })).toThrow(WireShapeError);
  });

  it("propagates overlapped revocation+restore failures verbatim and sends 0 create-channel or member-rejoin requests on repeated identical inputs", async () => {
    setupHost();
    const urls: string[] = [];
    let releaseFirst!: (r: Response) => void, step = 0;
    vi.stubGlobal("fetch", vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      urls.push(`${init?.method ?? "GET"} ${new URL(String(input)).pathname}`);
      step += 1;
      if (step === 1) return new Promise<Response>((r) => { releaseFirst = r; });
      if (step === 2) return Promise.resolve(errRes(403, "forbidden", "role revoked"));
      if (step === 3) return Promise.resolve(errRes(500, "internal", "restore failed after revocation"));
      return Promise.resolve(errRes(409, "channel_name_conflict"));
    }));
    const ctrl = createChannelArchiveController(), initial = [row({ id: CH_PUB, archivedAtMs: ARCHIVED_AT })];
    ctrl.setChannels(WS_A, initial);
    const firstRestore = ctrl.unarchive(WS_A, CH_PUB);
    expect(await ctrl.unarchive(WS_A, CH_PUB)).toMatchObject({ state: { status: "denied" }, error: { status: 403, code: "forbidden" } });
    releaseFirst(errRes(500, "internal", "overlapped restore failure"));
    expect(await firstRestore).toMatchObject({ applied: false, discardReason: "denied_lock", error: { status: 500, message: "overlapped restore failure" } });
    expect(await ctrl.unarchive(WS_A, CH_PUB, { name: "releases-v2" })).toMatchObject({ state: { status: "denied" }, error: { status: 500 } });
    expect(ctrl.channels()).toEqual(initial);
    expect((await ctrl.unarchive(WS_A, CH_PUB, { name: "releases-v2" })).error).toMatchObject({ status: 409, code: "channel_name_conflict" });
    expect((await ctrl.unarchive(WS_A, CH_PUB, { name: "releases-v2" })).error).toMatchObject({ status: 409, code: "channel_name_conflict" });
    expect(urls.filter((u) => u.endsWith("/channels") || u.endsWith("/members") || u.endsWith("/members/me"))).toEqual([]);
    expect(urls).toHaveLength(5);
  });

  it("blocks late 200 after revocation, contrasts identical repeat calls, and keeps only server-allowed scope for guest, archived, and private channels", async () => {
    const host = setupHost(ADMIN, WS_A);
    let releaseLate!: (r: Response) => void, call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? new Promise<Response>((r) => { releaseLate = r; }) : Promise.resolve(errRes(403, "forbidden")))));
    const ctrl = createChannelArchiveController();
    ctrl.setChannels(WS_A, [row({ id: CH_PRIV, kind: "private", name: "ops", archivedAtMs: ARCHIVED_AT })]);
    const inFlight = ctrl.unarchive(WS_A, CH_PRIV);
    expect((await ctrl.unarchive(WS_A, CH_PRIV)).state.status).toBe("denied");
    releaseLate(jsonRes({ channel: wire({ id: CH_PRIV, kind: "private", name: "ops" }) }));
    expect(await inFlight).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(ctrl.channels()[0].archivedAtMs).toBe(ARCHIVED_AT);
    const replies = [
      jsonRes({ channel: wire({ id: CH_PRIV, kind: "private", name: "ops", archivedAtMs: ARCHIVED_AT, privateChannelIds: [CH_OTHER], archivedChannelIds: [CH_PUB] }) }),
      jsonRes({ channel: wire({ id: CH_PRIV, kind: "private", name: "ops", archivedAtMs: ARCHIVED_AT }) }),
      jsonRes({ channel: wire({ id: CH_PRIV, kind: "private", name: "ops", guestLeak: "drop" }) }), errRes(409, "channel_not_archived"),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => replies.shift()!));
    const fresh = createChannelArchiveController();
    fresh.setChannels(WS_A, [row({ id: CH_PRIV, kind: "private", name: "ops" })]);
    const arch1 = await fresh.archive(WS_A, CH_PRIV), arch2 = await fresh.archive(WS_A, CH_PRIV);
    expect(arch1.applied && arch2.applied && arch2.channels[0].archivedAtMs === ARCHIVED_AT).toBe(true);
    expect("privateChannelIds" in (arch1.channels[0] as unknown as Record<string, unknown>) || "archivedChannelIds" in (arch1.channels[0] as unknown as Record<string, unknown>)).toBe(false);
    const unarch1 = await fresh.unarchive(WS_A, CH_PRIV), unarch2 = await fresh.unarchive(WS_A, CH_PRIV);
    expect(unarch1.applied && !("archivedAtMs" in unarch1.channels[0]) && !("guestLeak" in (unarch1.channels[0] as unknown as Record<string, unknown>))).toBe(true);
    expect(unarch2.error).toMatchObject({ status: 409, code: "channel_not_archived" });
    expect(fresh.channels()[0]).toEqual(unarch1.channels[0]);
    expect(() => channelArchiveResultFromWire({ channel: wire({ workspaceId: WS_B, archivedAtMs: ARCHIVED_AT }) }, { action: "archive", workspaceId: WS_A, channelId: CH_PUB })).toThrow(WireShapeError);
    const switchReleases: Array<(r: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { switchReleases.push(r); })));
    const directPending = archiveChannel(WS_A, CH_PRIV), ctrlPending = fresh.archive(WS_A, CH_PRIV);
    host.switchAccount(GUEST, WS_B);
    expect(fresh.channels()).toEqual([]);
    for (const release of switchReleases) release(jsonRes({ channel: wire({ id: CH_PRIV, kind: "private", archivedAtMs: ARCHIVED_AT }) }));
    await expect(directPending).rejects.toMatchObject({ name: "AbortError" });
    expect(await ctrlPending).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    let releaseWsA!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { releaseWsA = r; })));
    const wsCtrl = createChannelArchiveController();
    wsCtrl.setChannels(WS_A, [row({ id: CH_PUB, archivedAtMs: ARCHIVED_AT })]);
    const wsAPending = wsCtrl.unarchive(WS_A, CH_PUB);
    wsCtrl.setChannels(WS_B, [row({ id: CH_OTHER, workspaceId: WS_B, name: "other-ws" })]);
    releaseWsA(jsonRes({ channel: wire({ id: CH_PUB }) }));
    expect(await wsAPending).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(wsCtrl.channels().map((c) => c.workspaceId)).toEqual([WS_B]);
  });

  it("re-checks session, workspace scope, purge, and same-tick 403 boundaries after query.run() before updating list", async () => {
    const restoredPriv = wire({ id: CH_PRIV, kind: "private", name: "ops" });
    const archivedPriv = row({ id: CH_PRIV, kind: "private", name: "ops", archivedAtMs: ARCHIVED_AT });
    const wsBRow = row({ id: CH_OTHER, workspaceId: WS_B, name: "other-ws" });

    // 1. Account switch inside subscribe listener when granted fires must not leak private channel into guest list.
    const host1 = setupHost(ADMIN, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ channel: restoredPriv })));
    const accCtrl = createChannelArchiveController();
    accCtrl.setChannels(WS_A, [archivedPriv]);
    accCtrl.subscribe((state) => {
      if (state.status === "granted") host1.switchAccount(GUEST, WS_B);
    });
    const accRes = await accCtrl.unarchive(WS_A, CH_PRIV);
    expect(accRes).toMatchObject({ applied: false, discardReason: "session_mismatch", state: { status: "checking" }, channels: [] });
    expect(accCtrl.channels()).toEqual([]);
    expect(accCtrl.getState().status).toBe("checking");
    expect(accCtrl.lastChannel()).toBeNull();

    // 2. Workspace switch via setChannels(WS_B, ...) inside subscribe listener must not append WS_A channel to WS_B list.
    setupHost(ADMIN, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ channel: restoredPriv })));
    const wsSwitchCtrl = createChannelArchiveController();
    wsSwitchCtrl.setChannels(WS_A, [archivedPriv]);
    wsSwitchCtrl.subscribe((state) => {
      if (state.status === "granted") wsSwitchCtrl.setChannels(WS_B, [wsBRow]);
    });
    const wsSwitchRes = await wsSwitchCtrl.unarchive(WS_A, CH_PRIV);
    expect(wsSwitchRes).toMatchObject({ applied: false, discardReason: "scope_mismatch", state: { status: "checking" }, channels: [wsBRow] });
    expect(wsSwitchCtrl.channels()).toEqual([wsBRow]);
    expect(wsSwitchCtrl.channels().map((c) => c.workspaceId)).toEqual([WS_B]);

    // 3. purgeScope() inside subscribe listener must keep list empty.
    setupHost(ADMIN, WS_A);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes({ channel: restoredPriv })));
    const purgeCtrl = createChannelArchiveController();
    purgeCtrl.setChannels(WS_A, [archivedPriv]);
    purgeCtrl.subscribe((state) => {
      if (state.status === "granted") purgeCtrl.purgeScope();
    });
    const purgeRes = await purgeCtrl.unarchive(WS_A, CH_PRIV);
    expect(purgeRes).toMatchObject({ applied: false, discardReason: "scope_mismatch", state: { status: "checking" }, channels: [] });
    expect(purgeCtrl.channels()).toEqual([]);

    // 4. Subsequent 403 triggered inside subscribe listener on granted must block list mutation from the earlier 200 snapshot.
    setupHost(ADMIN, WS_A);
    let raceStep = 0;
    vi.stubGlobal("fetch", vi.fn(async () => (++raceStep === 1 ? jsonRes({ channel: restoredPriv }) : errRes(403, "forbidden"))));
    const raceCtrl = createChannelArchiveController();
    raceCtrl.setChannels(WS_A, [archivedPriv]);
    let triggered403 = false;
    let followup403: Promise<ChannelArchiveActionResult> | undefined;
    const observedStatuses: string[] = [];
    raceCtrl.subscribe((state) => {
      observedStatuses.push(state.status);
      if (state.status === "granted" && !triggered403) {
        triggered403 = true;
        followup403 = raceCtrl.unarchive(WS_A, CH_PRIV);
      }
    });
    const r200 = await raceCtrl.unarchive(WS_A, CH_PRIV);
    const r403 = await followup403!;
    expect(observedStatuses).toContain("granted");
    expect(observedStatuses.at(-1)).toBe("denied");
    expect(r200).toMatchObject({ applied: false, discardReason: "stale_seq", channels: [archivedPriv] });
    expect(r403).toMatchObject({ applied: true, state: { status: "denied" }, error: { status: 403, code: "forbidden" }, channels: [archivedPriv] });
    expect(raceCtrl.getState().status).toBe("denied");
    expect(raceCtrl.channels()).toEqual([archivedPriv]);
  });
});
