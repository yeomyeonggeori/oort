import { afterEach, describe, expect, it, vi } from "vitest";
import { channelAgentReadGrantMutationScopeKey, classifyChannelReadGrantMutationFailure, createChannelAgentReadGrantMutationController, hasWideChannelReadAccess, isStaleDowngradeAfterRevocation } from "../features/channels/agentReadGrantMutation";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { createDeferred } from "../testkit";
import { ApiError, CHANNEL_ACCESS_LAYER_DISABLED_CODE, CHANNEL_READ_GRANT_ARCHIVED_CODE, CHANNEL_READ_TIER_UPGRADE_NOT_ALLOWED_CODE, downgradeChannelAgentReadGrant, downgradeChannelReadGrantFromWire, isChannelReadGrantUpgradeConflict, isWideChannelReadTier, listAgentOwnerNotifications, revokeChannelAgentReadGrant, revokeChannelReadGrantFromWire, type ChannelReadGrant, type DowngradeChannelAgentReadGrantInput } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS = "00000000-0000-7000-8000-0000000000a1", CH_1 = "00000000-0000-7000-8000-0000000000c1", CH_2 = "00000000-0000-7000-8000-0000000000c2";
const AGENT = "00000000-0000-7000-8000-0000000001a1", ADMIN = "00000000-0000-7000-8000-0000000002a1", OWNER = "00000000-0000-7000-8000-0000000002b1", GRANT_ID = "00000000-0000-7000-8000-0000000003a1";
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
});
