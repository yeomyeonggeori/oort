import { afterEach, describe, expect, it, vi } from "vitest";
import { channelAgentReadGrantMutationScopeKey, classifyChannelReadGrantMutationFailure, createChannelAgentReadGrantMutationController, hasWideChannelReadAccess, isStaleDowngradeAfterRevocation } from "../features/channels/agentReadGrantMutation";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { createDeferred } from "../testkit";
import { ApiError, CHANNEL_ACCESS_LAYER_DISABLED_CODE, CHANNEL_READ_GRANT_ARCHIVED_CODE, CHANNEL_READ_TIER_UPGRADE_NOT_ALLOWED_CODE, downgradeChannelAgentReadGrant, downgradeChannelReadGrantFromWire, isChannelReadGrantUpgradeConflict, isWideChannelReadTier, listAgentOwnerNotifications, revokeChannelAgentReadGrant, revokeChannelReadGrantFromWire, type ChannelReadGrant, type DowngradeChannelAgentReadGrantInput } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS = "00000000-0000-7000-8000-0000000000a1", CH_1 = "00000000-0000-7000-8000-0000000000c1", CH_2 = "00000000-0000-7000-8000-0000000000c2";
const AGENT = "00000000-0000-7000-8000-0000000001a1", ADMIN = "00000000-0000-7000-8000-0000000002a1", OWNER = "00000000-0000-7000-8000-0000000002b1", GRANT_ID = "00000000-0000-7000-8000-0000000003a1", GRANT_ID_2 = "00000000-0000-7000-8000-0000000003a2";
const T1 = 1734700001000, T2 = 1734700002000, T3 = 1734700003000;
const grantRow = (o: Record<string, unknown> = {}): ChannelReadGrant => ({ id: GRANT_ID, workspaceId: WS, channelId: CH_1, agentMemberId: AGENT, tier: "since_approved", grantSource: "access_request", approvedByMemberId: ADMIN, approvedAtMs: T1, revokedByMemberId: null, revokedAtMs: null, ...o }) as ChannelReadGrant;
const downgradeBody = (o: Record<string, unknown> = {}) => ({ channelId: CH_1, agentMemberId: AGENT, previousTier: "history", effectiveTier: "since_approved", changed: true, grant: grantRow(), ...o });
const revokeBody = (o: Record<string, unknown> = {}) => ({ channelId: CH_1, agentMemberId: AGENT, previousTier: "since_approved", effectiveTier: "mention_thread", changed: true, revokedGrant: grantRow({ revokedByMemberId: OWNER, revokedAtMs: T2 }), lastRevokedAtMs: T2, ...o });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);
function setupHost(memberId = ADMIN, workspaceId = WS) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: memberId, workspaceId, kind: "human", handle: "m1", displayName: "Member" };
  const session: SessionPort = { getAccessToken: () => token, getRefreshToken: () => refresh, getPersistedSession: () => (member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null), applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); } };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "m2", displayName: "Other" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("downgradeChannelAgentReadGrant & revokeChannelAgentReadGrant (#7888)", () => {
  it("sends PATCH tier-only and DELETE empty-body to the same read-grant path while keeping approver and approvedAtMs immutable", async () => {
    setupHost();
    const calls: Array<{ url: URL; method: string; cache: RequestCache | undefined; body: unknown }> = [];
    let patchCount = 0;
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = new URL(String(input)), method = init?.method ?? "GET";
      calls.push({ url, method, cache: init?.cache, body: init?.body });
      if (url.pathname.endsWith("/agent-owner-notifications")) return jsonRes({ notifications: [] });
      if (method === "PATCH") {
        patchCount += 1;
        if (patchCount === 1) return jsonRes(downgradeBody({ channelId: CH_1.toUpperCase(), agentMemberId: AGENT.toUpperCase(), grant: grantRow({ id: GRANT_ID.toUpperCase(), approvedByMemberId: ADMIN.toUpperCase(), privateChannelName: "secret-room", guestHandles: ["g1"] }), archived: true }));
        if (patchCount === 2) return jsonRes(downgradeBody({ previousTier: "since_approved", effectiveTier: "mention_thread", grant: grantRow({ tier: "mention_thread" }) }));
        return jsonRes(downgradeBody({ previousTier: "mention_thread", effectiveTier: "mention_thread", changed: false, grant: grantRow({ tier: "mention_thread", approvedAtMs: T3 }) }));
      }
      return jsonRes(revokeBody({ channelId: CH_1.toUpperCase(), agentMemberId: AGENT.toUpperCase(), revokedGrant: grantRow({ revokedByMemberId: OWNER.toUpperCase(), revokedAtMs: T2, archivedChannelIds: [CH_2] }), privateChannelName: "secret-room" }));
    }));

    const down = await downgradeChannelAgentReadGrant(WS.toUpperCase(), CH_1.toUpperCase(), AGENT.toUpperCase(), { tier: "since_approved", approvedByMemberId: OWNER, approvedAtMs: T3, reason: "ignore" } as DowngradeChannelAgentReadGrantInput);
    const rev = await revokeChannelAgentReadGrant(WS.toUpperCase(), CH_1.toUpperCase(), AGENT.toUpperCase());
    expect(await listAgentOwnerNotifications(WS)).toEqual([]);
    const expectedPath = `/v1/workspaces/${WS}/channels/${CH_1}/agents/${AGENT}/read-grant`;
    expect(calls[0]).toMatchObject({ method: "PATCH", cache: "no-store", body: JSON.stringify({ tier: "since_approved" }) });
    expect(calls[1]).toMatchObject({ method: "DELETE", cache: "no-store", body: undefined });
    expect([calls[0].url.pathname + calls[0].url.search, calls[1].url.pathname + calls[1].url.search]).toEqual([expectedPath, expectedPath]);
    expect(down).toEqual({ channelId: CH_1, agentMemberId: AGENT, previousTier: "history", effectiveTier: "since_approved", changed: true, grant: grantRow() });
    expect([down.grant?.approvedByMemberId, down.grant?.approvedAtMs]).toEqual([ADMIN, T1]);
    expect("archived" in down || "privateChannelName" in (down.grant ?? {}) || "privateChannelName" in rev || "archivedChannelIds" in (rev.revokedGrant ?? {})).toBe(false);
    expect(rev).toEqual(revokeBody());

    const ctrl = createChannelAgentReadGrantMutationController();
    expect(await ctrl.downgrade(WS, CH_1, AGENT, "mention_thread")).toMatchObject({ applied: true, outcome: "downgraded" });
    expect(ctrl.liveGrant()).toMatchObject({ approvedByMemberId: ADMIN, approvedAtMs: T1, tier: "mention_thread" });
    expect(await ctrl.downgrade(WS, CH_1, AGENT, "mention_thread")).toMatchObject({ applied: true, outcome: "error", failureKind: "error" });
    await expect(downgradeChannelAgentReadGrant(WS, CH_1, AGENT, { tier: "full" as never })).rejects.toThrow(RangeError);
    expect(downgradeChannelReadGrantFromWire(downgradeBody({ previousTier: "mention_thread", effectiveTier: "mention_thread", changed: false, grant: null }))).toMatchObject({ effectiveTier: "mention_thread", grant: null });
    expect(() => downgradeChannelReadGrantFromWire(downgradeBody({ grant: null }))).toThrow(WireShapeError);
    expect(() => downgradeChannelReadGrantFromWire(downgradeBody({ grant: grantRow({ approvedAtMs: T2 }) }), { workspaceId: WS, channelId: CH_1, agentMemberId: AGENT, priorGrant: grantRow() })).toThrow(WireShapeError);
    expect(() => downgradeChannelReadGrantFromWire(downgradeBody({ previousTier: "mention_thread", effectiveTier: "since_approved" }))).toThrow(WireShapeError);
    expect(() => revokeChannelReadGrantFromWire(revokeBody({ effectiveTier: "since_approved" }))).toThrow(WireShapeError);
  });

  it("distinguishes allowed narrowing during archived/disabled mode from upgrade 409 and never treats grant-less mention_thread as wide read", async () => {
    setupHost();
    const responses = [
      jsonRes(downgradeBody({ previousTier: "history", effectiveTier: "since_approved", changed: true, grant: grantRow({ tier: "since_approved" }) })),
      errRes(409, CHANNEL_READ_GRANT_ARCHIVED_CODE, "archived"), errRes(409, CHANNEL_ACCESS_LAYER_DISABLED_CODE, "disabled"),
      errRes(409, CHANNEL_READ_TIER_UPGRADE_NOT_ALLOWED_CODE, "only lowers tier"), jsonRes(revokeBody({ previousTier: "since_approved", effectiveTier: "mention_thread", changed: true })),
    ];
    let i = 0; vi.stubGlobal("fetch", vi.fn(async () => responses[i++]));
    const ctrl = createChannelAgentReadGrantMutationController();
    expect(await ctrl.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", failureKind: null, notifiedChange: true });
    expect([ctrl.effectiveTier(), ctrl.hasWideRead()]).toEqual(["since_approved", true]);
    for (const code of [CHANNEL_READ_GRANT_ARCHIVED_CODE, CHANNEL_ACCESS_LAYER_DISABLED_CODE, CHANNEL_READ_TIER_UPGRADE_NOT_ALLOWED_CODE]) {
      const up = await ctrl.downgrade(WS, CH_1, AGENT, "history");
      expect(up).toMatchObject({ applied: true, outcome: "upgrade_conflict", failureKind: "upgrade_conflict", notifiedChange: false, state: { status: "error" } });
      expect([isChannelReadGrantUpgradeConflict(up.state.error), (up.state.error as ApiError).code, ctrl.hasWideRead()]).toEqual([true, code, false]);
    }
    expect([isChannelReadGrantUpgradeConflict(new ApiError(409, "other", "other_conflict")), classifyChannelReadGrantMutationFailure(new ApiError(409, "other", "other_conflict"))]).toEqual([false, "error"]);
    expect(await ctrl.revoke(WS, CH_1, AGENT)).toMatchObject({ applied: true, outcome: "revoked", failureKind: null, notifiedChange: true });
    expect([ctrl.effectiveTier(), ctrl.liveGrant(), ctrl.hasWideRead()]).toEqual(["mention_thread", null, false]);
    expect([isWideChannelReadTier("mention_thread"), isWideChannelReadTier("since_approved"), hasWideChannelReadAccess("mention_thread", null), hasWideChannelReadAccess("since_approved", null), hasWideChannelReadAccess("since_approved", grantRow({ revokedByMemberId: OWNER, revokedAtMs: T2 }))]).toEqual([false, true, false, false, false]);
  });

  it("never recreates a grant on late downgrade after revoke or repeated revoke changed=false and propagates guest/neighbor-channel denials", async () => {
    setupHost();
    const slowDown = createDeferred<Response>(), methods: string[] = [];
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
      methods.push(init?.method ?? "GET"); call += 1;
      if (call === 1) return slowDown.promise;
      if (call === 2) return jsonRes(revokeBody({ previousTier: "history", revokedGrant: grantRow({ tier: "history", revokedByMemberId: OWNER, revokedAtMs: T2 }), lastRevokedAtMs: T2 }));
      if (call === 3) return jsonRes(revokeBody({ previousTier: "mention_thread", changed: false, revokedGrant: null, lastRevokedAtMs: T2 }));
      if (call === 4) return jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) }));
      if (call === 5) return jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T3 }) }));
      return errRes(403, "forbidden", "channel approval authority required");
    }));
    const changes: string[] = [], ctrl = createChannelAgentReadGrantMutationController({ onChange: (v) => { changes.push(`${v.action}:${v.effectiveTier}`); } });
    const pendingDown = ctrl.downgrade(WS, CH_1, AGENT, "since_approved");
    expect(await ctrl.revoke(WS, CH_1, AGENT)).toMatchObject({ applied: true, outcome: "revoked", notifiedChange: true });
    slowDown.resolve(jsonRes(downgradeBody()));
    expect(await pendingDown).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect([ctrl.liveGrant(), ctrl.effectiveTier()]).toEqual([null, "mention_thread"]);
    expect(await ctrl.revoke(WS, CH_1, AGENT)).toMatchObject({ applied: true, outcome: "unchanged", notifiedChange: false });
    expect([ctrl.liveGrant(), ctrl.hasWideRead(), ctrl.changeCount(), isStaleDowngradeAfterRevocation(grantRow({ approvedAtMs: T1 }), T2)]).toEqual([null, false, 1, true]);
    expect(await ctrl.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect(ctrl.liveGrant()).toBeNull();
    expect(await ctrl.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([ctrl.liveGrant()?.approvedAtMs, changes]).toEqual([T3, ["revoke:mention_thread", "downgrade:since_approved"]]);
    expect(await createChannelAgentReadGrantMutationController().downgrade(WS, CH_1, AGENT, "mention_thread")).toMatchObject({ applied: true, outcome: "forbidden", failureKind: "forbidden", state: { status: "denied", deniedStatus: 403 } });
    expect(await createChannelAgentReadGrantMutationController().revoke(WS, CH_1, AGENT)).toMatchObject({ applied: true, outcome: "forbidden", failureKind: "forbidden", state: { status: "denied", deniedStatus: 403 } });
    expect(methods.every((m) => m === "PATCH" || m === "DELETE")).toBe(true);
  });

  it("blocks late 200 and follow-up 500 after permission revocation, contrasts duplicate requests, and isolates private/session/scope switches", async () => {
    const host = setupHost(ADMIN, WS), slow200 = createDeferred<Response>(), slowScope = createDeferred<Response>(), slowSess = createDeferred<Response>();
    let n = 0;
    const queue = [
      () => slow200.promise, () => Promise.resolve(errRes(403, "forbidden", "authority revoked")), () => Promise.resolve(errRes(500, "internal", "transient")),
      () => Promise.resolve(jsonRes(downgradeBody())), () => Promise.resolve(jsonRes(downgradeBody({ previousTier: "since_approved", effectiveTier: "since_approved", changed: false }))), () => Promise.resolve(errRes(403, "forbidden", "lost admin")),
      () => Promise.resolve(errRes(404, "not_found", "channel or agent not found")),
      () => slowScope.promise, () => Promise.resolve(jsonRes(revokeBody({ channelId: CH_2, revokedGrant: grantRow({ channelId: CH_2, revokedByMemberId: OWNER, revokedAtMs: T2 }) }))), () => slowSess.promise,
    ];
    vi.stubGlobal("fetch", vi.fn(() => queue[n++]()));

    const lockCtrl = createChannelAgentReadGrantMutationController(), p1 = lockCtrl.downgrade(WS, CH_1, AGENT, "since_approved");
    expect(await lockCtrl.revoke(WS, CH_1, AGENT)).toMatchObject({ applied: true, outcome: "forbidden", failureKind: "forbidden" });
    slow200.resolve(jsonRes(downgradeBody()));
    expect(await p1).toMatchObject({ applied: false, discardReason: "denied_lock", outcome: "discarded", notifiedChange: false });
    expect(await lockCtrl.downgrade(WS, CH_1, AGENT, "mention_thread")).toMatchObject({ applied: false, discardReason: "denied_lock", outcome: "discarded" });
    expect([lockCtrl.liveGrant(), lockCtrl.effectiveTier(), lockCtrl.changeCount()]).toEqual([null, null, 0]);

    const dupCtrl = createChannelAgentReadGrantMutationController();
    expect(await dupCtrl.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect(await dupCtrl.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "unchanged", notifiedChange: false });
    expect(await dupCtrl.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "forbidden", failureKind: "forbidden", notifiedChange: false });
    expect([dupCtrl.liveGrant(), dupCtrl.changeCount()]).toEqual([null, 1]);

    const privCtrl = createChannelAgentReadGrantMutationController(), scopeCtrl = createChannelAgentReadGrantMutationController();
    expect(await privCtrl.revoke(WS, CH_1, AGENT)).toMatchObject({ applied: true, outcome: "not_found", failureKind: "not_found", state: { status: "denied", deniedStatus: 404 } });
    expect(channelAgentReadGrantMutationScopeKey(WS.toUpperCase(), CH_1.toUpperCase(), AGENT.toUpperCase())).toBe(`channel-agent-read-grant-mutation:${WS}:${CH_1}:${AGENT}`);
    const pOldScope = scopeCtrl.downgrade(WS, CH_1, AGENT, "since_approved");
    expect(await scopeCtrl.revoke(WS, CH_2, AGENT)).toMatchObject({ applied: true, outcome: "revoked" });
    slowScope.resolve(jsonRes(downgradeBody()));
    expect(await pOldScope).toMatchObject({ applied: false, discardReason: "scope_mismatch", outcome: "discarded" });
    const pSess = revokeChannelAgentReadGrant(WS, CH_1, AGENT);
    host.switchAccount(OWNER, WS); slowSess.resolve(jsonRes(revokeBody()));
    await expect(pSess).rejects.toMatchObject({ name: "AbortError" });
    expect(n).toBe(10);
  });

  it("preserves revocation priority regardless of start/finish order while still applying post-revocation approvals and isolating target/session", async () => {
    const host = setupHost(ADMIN, WS);
    const d1Rev = createDeferred<Response>(), d1Down = createDeferred<Response>();
    const d2Rev = createDeferred<Response>(), d2Down = createDeferred<Response>();
    const d3Rev = createDeferred<Response>(), d3Down = createDeferred<Response>();
    const d4Rev = createDeferred<Response>(), d4Down = createDeferred<Response>();
    const d5Down = createDeferred<Response>(), d5Rev = createDeferred<Response>();
    let n = 0;
    const queue = [
      // Case 1: active wide grant -> revoke starts first & finishes first, overlapping downgrade finishes second with pre-revocation grant (T1) and boundary (T2), then new post-revocation grant (T3)
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) }))),
      () => d1Rev.promise,
      () => d1Down.promise,
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ id: GRANT_ID_2, approvedAtMs: T2 }) }))),
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ id: GRANT_ID_2, approvedAtMs: T3 }) }))),
      // Case 2: revoke starts first & finishes first, overlapping downgrade finishes second with NEW post-revocation grant (T3 > T2)
      () => d2Rev.promise,
      () => d2Down.promise,
      // Case 3: revoke starts first, downgrade starts second and finishes FIRST with pre-revocation grant (T1), then revoke finishes SECOND (T2) -> supersedes stale grant
      () => d3Rev.promise,
      () => d3Down.promise,
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) }))),
      // Case 4: revoke starts first, downgrade starts second and finishes FIRST with post-revocation grant (T3 > T2), then revoke finishes SECOND (T2) -> keeps T3 while preserving T2 floor
      () => d4Rev.promise,
      () => d4Down.promise,
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) }))),
      // Case 5: downgrade starts first & finishes first while revoke is still in-flight -> revoke finishes second
      () => d5Down.promise,
      () => d5Rev.promise,
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) }))),
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ id: GRANT_ID_2, approvedAtMs: T3 }) }))),
      // Case 6: target (CH_2) and session isolation of preserved revocation timestamp
      () => Promise.resolve(jsonRes(downgradeBody({ channelId: CH_2, grant: grantRow({ channelId: CH_2, approvedAtMs: T1 }) }))),
      () => Promise.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) }))),
    ];
    vi.stubGlobal("fetch", vi.fn(() => queue[n++]()));

    // Case 1: revoke starts first (lower seq) and finishes first, late downgrade carries pre-revocation grant
    const changes1: string[] = [];
    const c1 = createChannelAgentReadGrantMutationController({ onChange: (v) => { changes1.push(`${v.action}:${v.effectiveTier}`); } });
    expect(await c1.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([c1.liveGrant()?.approvedAtMs, c1.hasWideRead()]).toEqual([T1, true]);
    const p1Rev = c1.revoke(WS, CH_1, AGENT);
    const p1Down = c1.downgrade(WS, CH_1, AGENT, "since_approved");
    d1Rev.resolve(jsonRes(revokeBody({ lastRevokedAtMs: T2 })));
    expect(await p1Rev).toMatchObject({ applied: true, outcome: "revoked", notifiedChange: true });
    expect([c1.liveGrant(), c1.effectiveTier(), c1.hasWideRead(), c1.view()?.lastRevokedAtMs, c1.getState().fetching]).toEqual([null, "mention_thread", false, T2, true]);
    d1Down.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) })));
    expect(await p1Down).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect([c1.liveGrant(), c1.effectiveTier(), c1.hasWideRead(), c1.getState().fetching]).toEqual([null, "mention_thread", false, false]);
    expect(await c1.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect(c1.liveGrant()).toBeNull();
    expect(await c1.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([c1.liveGrant()?.id, c1.liveGrant()?.approvedAtMs, c1.hasWideRead(), c1.view()?.lastRevokedAtMs, changes1]).toEqual([GRANT_ID_2, T3, true, T2, ["downgrade:since_approved", "revoke:mention_thread", "downgrade:since_approved"]]);

    // Case 2: revoke starts first & finishes first, overlapping downgrade finishes second with post-revocation grant (T3 > T2)
    const c2 = createChannelAgentReadGrantMutationController();
    const p2Rev = c2.revoke(WS, CH_1, AGENT);
    const p2Down = c2.downgrade(WS, CH_1, AGENT, "since_approved");
    d2Rev.resolve(jsonRes(revokeBody({ lastRevokedAtMs: T2 })));
    expect(await p2Rev).toMatchObject({ applied: true, outcome: "revoked", notifiedChange: true });
    d2Down.resolve(jsonRes(downgradeBody({ grant: grantRow({ id: GRANT_ID_2, approvedAtMs: T3 }) })));
    expect(await p2Down).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([c2.liveGrant()?.id, c2.liveGrant()?.approvedAtMs, c2.hasWideRead(), c2.view()?.lastRevokedAtMs, c2.getState().fetching]).toEqual([GRANT_ID_2, T3, true, T2, false]);

    // Case 3: revoke starts first, downgrade finishes FIRST with pre-revocation grant (T1), revoke finishes SECOND (T2)
    const c3 = createChannelAgentReadGrantMutationController();
    const p3Rev = c3.revoke(WS, CH_1, AGENT);
    const p3Down = c3.downgrade(WS, CH_1, AGENT, "since_approved");
    d3Down.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) })));
    expect(await p3Down).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([c3.liveGrant()?.approvedAtMs, c3.hasWideRead()]).toEqual([T1, true]);
    d3Rev.resolve(jsonRes(revokeBody({ lastRevokedAtMs: T2 })));
    expect(await p3Rev).toMatchObject({ applied: true, outcome: "revoked", notifiedChange: true });
    expect([c3.liveGrant(), c3.effectiveTier(), c3.hasWideRead(), c3.view()?.lastRevokedAtMs]).toEqual([null, "mention_thread", false, T2]);
    expect(await c3.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect(c3.liveGrant()).toBeNull();

    // Case 4: revoke starts first, downgrade finishes FIRST with post-revocation grant (T3 > T2), revoke finishes SECOND (T2)
    const c4 = createChannelAgentReadGrantMutationController();
    const p4Rev = c4.revoke(WS, CH_1, AGENT);
    const p4Down = c4.downgrade(WS, CH_1, AGENT, "since_approved");
    d4Down.resolve(jsonRes(downgradeBody({ grant: grantRow({ id: GRANT_ID_2, approvedAtMs: T3 }) })));
    expect(await p4Down).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    d4Rev.resolve(jsonRes(revokeBody({ lastRevokedAtMs: T2 })));
    expect(await p4Rev).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect([c4.liveGrant()?.id, c4.liveGrant()?.approvedAtMs, c4.hasWideRead()]).toEqual([GRANT_ID_2, T3, true]);
    expect(await c4.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect(c4.liveGrant()?.approvedAtMs).toBe(T3);

    // Case 5: downgrade starts first & finishes first while revoke is still in-flight, then revoke finishes second
    const c5 = createChannelAgentReadGrantMutationController();
    const p5Down = c5.downgrade(WS, CH_1, AGENT, "since_approved");
    const p5Rev = c5.revoke(WS, CH_1, AGENT);
    d5Down.resolve(jsonRes(downgradeBody({ grant: grantRow({ approvedAtMs: T1 }) })));
    expect(await p5Down).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect([c5.liveGrant(), c5.getState().fetching]).toEqual([null, true]);
    d5Rev.resolve(jsonRes(revokeBody({ lastRevokedAtMs: T2 })));
    expect(await p5Rev).toMatchObject({ applied: true, outcome: "revoked", notifiedChange: true });
    expect([c5.liveGrant(), c5.effectiveTier(), c5.hasWideRead(), c5.getState().fetching]).toEqual([null, "mention_thread", false, false]);
    expect(await c5.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: false, discardReason: "stale_seq", outcome: "discarded", notifiedChange: false });
    expect(await c5.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect(c5.liveGrant()?.approvedAtMs).toBe(T3);

    // Case 6: preserved revocation timestamp on CH_1 does not leak to CH_2 or to a new session
    expect(await c3.downgrade(WS, CH_2, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([c3.liveGrant()?.channelId, c3.liveGrant()?.approvedAtMs]).toEqual([CH_2, T1]);
    host.switchAccount(OWNER, WS);
    expect(await c3.downgrade(WS, CH_1, AGENT, "since_approved")).toMatchObject({ applied: true, outcome: "downgraded", notifiedChange: true });
    expect([c3.liveGrant()?.channelId, c3.liveGrant()?.approvedAtMs]).toEqual([CH_1, T1]);
    expect(n).toBe(19);
  });
});
