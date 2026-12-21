import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentOwnershipTransitionController } from "../features/agents/ownershipTransition";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { AGENT_OWNERSHIP_TRANSITION_SCHEMA, ApiError, agentOwnershipTransitionFromWire, revertAgentToPersonal, transferAgentToTeam, type RevertAgentToPersonalOptions, type TransferAgentToTeamOptions } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", AGENT_1 = "00000000-0000-7000-8000-000000000101", AGENT_2 = "00000000-0000-7000-8000-000000000102";
const OWNER = "00000000-0000-7000-8000-000000000201", ADMIN = "00000000-0000-7000-8000-000000000202";
const TR_1 = "00000000-0000-7000-8000-000000000501", PROP_1 = "00000000-0000-7000-8000-000000000601";
const transferReply = (overrides: Record<string, unknown> = {}) => ({
  schema: AGENT_OWNERSHIP_TRANSITION_SCHEMA, transitionId: TR_1, agentId: AGENT_1, transitionKind: "transfer_to_team",
  classification: "team", coManagingOwnerId: null, sourcePromotionProposalId: PROP_1,
  connections: { personalSubscription: "detached", personalKey: "detached", personalApp: "detached", ownerPaysConfirmed: false },
  teamMemoryAllowed: false, remainingGrantCount: 1, notifiedRecipientCount: 2, changed: true, ...overrides,
});
const revertReply = (overrides: Record<string, unknown> = {}) => ({
  schema: AGENT_OWNERSHIP_TRANSITION_SCHEMA, transitionId: TR_1, agentId: AGENT_1, transitionKind: "revert_to_personal",
  classification: "personal", coManagingOwnerId: null, sourcePromotionProposalId: PROP_1,
  connections: { personalSubscription: "retained", personalKey: "detached", personalApp: "restored", ownerPaysConfirmed: true },
  detachedTeamConnections: { providerPinDetached: true, modelSourceReset: true, executionProfileReset: true, waitingTeamTurnsCancelled: 2, teammateCallsDisabled: true },
  teamMemoryAllowed: false, remainingGrantCount: 1, notifiedRecipientCount: 2, changed: true, ...overrides,
});
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);
function setupHost(initialMemberId = OWNER) {
  let access: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: WS_A, kind: "human", handle: "u1", displayName: "Owner" };
  const session: SessionPort = {
    getAccessToken: () => access, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => { access = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string) { access = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: WS_A, kind: "human", handle: "u2", displayName: "Admin" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("agent ownership transitions (#7880)", () => {
  it("separates transfer/revert calls, restricts transfer keys, sends {} on revert, and never sends keepPersonalApp", async () => {
    setupHost();
    const sent: Array<{ path: string; method?: string; cache?: RequestCache; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = new URL(String(input)).pathname;
      sent.push({ path, method: init?.method, cache: init?.cache, body: JSON.parse(String(init?.body ?? "null")) as Record<string, unknown> });
      return jsonRes(path.endsWith("/revert-to-personal") ? revertReply() : transferReply());
    });
    vi.stubGlobal("fetch", fetchMock);
    await transferAgentToTeam(WS_A.toUpperCase(), AGENT_1.toUpperCase());
    await transferAgentToTeam(WS_A, AGENT_1, { keepPersonalSubscription: true, ownerPaysConfirmed: true });
    await transferAgentToTeam(WS_A, AGENT_1, { keepPersonalKey: true, ownerPaysConfirmed: true, keepPersonalApp: true, actingRole: "owner" } as TransferAgentToTeamOptions);
    await revertAgentToPersonal(WS_A.toUpperCase(), AGENT_1.toUpperCase(), { keepPersonalApp: true, keepPersonalKey: true } as RevertAgentToPersonalOptions);
    expect(sent).toEqual([
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/transfer-to-team`, method: "POST", cache: "no-store", body: { keepPersonalSubscription: false, keepPersonalKey: false, ownerPaysConfirmed: false } },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/transfer-to-team`, method: "POST", cache: "no-store", body: { keepPersonalSubscription: true, keepPersonalKey: false, ownerPaysConfirmed: true } },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/transfer-to-team`, method: "POST", cache: "no-store", body: { keepPersonalSubscription: false, keepPersonalKey: true, ownerPaysConfirmed: true } },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/revert-to-personal`, method: "POST", cache: "no-store", body: {} },
    ]);
    for (const req of sent) expect("keepPersonalApp" in req.body).toBe(false);
    await expect(transferAgentToTeam(WS_A, AGENT_1, { keepPersonalSubscription: true })).rejects.toThrow(RangeError);
    await expect(transferAgentToTeam(WS_A, AGENT_1, { keepPersonalKey: true, ownerPaysConfirmed: false })).rejects.toThrow(RangeError);
    await expect(revertAgentToPersonal(" ", AGENT_1)).rejects.toThrow(WireShapeError);
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("contrasts promoted-from-personal vs team-created agents and keeps team on 409 revert or 404 switch-off", async () => {
    setupHost();
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(revertReply())));
    const promotedCtl = createAgentOwnershipTransitionController();
    expect((await promotedCtl.revert(WS_A, AGENT_1)).applied).toBe(true);
    expect(promotedCtl.classification()).toBe("personal");
    expect(promotedCtl.result()).toMatchObject({ sourcePromotionProposalId: PROP_1, detachedTeamConnections: { teammateCallsDisabled: true, waitingTeamTurnsCancelled: 2 } });

    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(transferReply({ agentId: AGENT_2, sourcePromotionProposalId: null, connections: { personalSubscription: "none", personalKey: "none", personalApp: "none", ownerPaysConfirmed: false } }))));
    const teamTransferCtl = createAgentOwnershipTransitionController();
    await teamTransferCtl.transfer(WS_A, AGENT_2);
    expect([teamTransferCtl.classification(), teamTransferCtl.result()?.sourcePromotionProposalId, teamTransferCtl.result()?.detachedTeamConnections]).toEqual(["team", null, undefined]);

    const teamRevertFetch = vi.fn(async () => errRes(409, "promotion_history_required", "team-created cannot revert"));
    vi.stubGlobal("fetch", teamRevertFetch);
    const teamRevertCtl = createAgentOwnershipTransitionController();
    const refused409 = await teamRevertCtl.revert(WS_A, AGENT_2);
    expect(refused409.state).toMatchObject({ status: "error", error: expect.objectContaining({ status: 409, code: "promotion_history_required" }) });
    expect(refused409.state.error).toBeInstanceOf(ApiError);
    expect([teamRevertCtl.classification(), teamRevertCtl.result(), teamRevertFetch.mock.calls.length]).toEqual(["team", null, 1]);
    const offFetch = vi.fn(async () => errRes(404, "not_found", "not found"));
    vi.stubGlobal("fetch", offFetch);
    const offCtl = createAgentOwnershipTransitionController();
    expect((await offCtl.revert(WS_A, AGENT_1)).state.status).toBe("denied");
    expect([offCtl.classification(), offCtl.result(), offFetch.mock.calls.length]).toEqual(["team", null, 1]);
    expect(() => agentOwnershipTransitionFromWire(revertReply({ sourcePromotionProposalId: null }))).toThrow(WireShapeError);
    expect(() => agentOwnershipTransitionFromWire(revertReply({ detachedTeamConnections: undefined }))).toThrow(WireShapeError);
  });

  it("checks transitionKind/agentId and makes 0 retries or prior-result restorations after transfer, revocation, or switch", async () => {
    const host = setupHost();
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(revertReply())));
    await expect(transferAgentToTeam(WS_A, AGENT_1)).rejects.toThrow(WireShapeError);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(transferReply({ agentId: AGENT_2 }))));
    await expect(transferAgentToTeam(WS_A, AGENT_1)).rejects.toThrow(WireShapeError);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(transferReply())));
    await expect(revertAgentToPersonal(WS_A, AGENT_1)).rejects.toThrow(WireShapeError);
    expect(() => agentOwnershipTransitionFromWire(transferReply({ coManagingOwnerId: OWNER }))).toThrow(WireShapeError);
    expect(() => agentOwnershipTransitionFromWire(transferReply({ connections: { personalSubscription: "none", personalKey: "none", personalApp: "retained_suspended", ownerPaysConfirmed: false } }))).toThrow(WireShapeError);
    expect(() => agentOwnershipTransitionFromWire(transferReply({ connections: { personalSubscription: "none", personalKey: "raw-val", personalApp: "none", ownerPaysConfirmed: false } }))).toThrow(WireShapeError);

    let seq = 0;
    const formerFetch = vi.fn(async () => (++seq === 1 ? jsonRes(transferReply()) : errRes(403, "forbidden", "active co-managing owner required")));
    vi.stubGlobal("fetch", formerFetch);
    const ctl = createAgentOwnershipTransitionController();
    await ctl.transfer(WS_A, AGENT_1);
    expect((await ctl.revert(WS_A, AGENT_1)).state.status).toBe("denied");
    expect([ctl.result(), ctl.classification(), formerFetch.mock.calls.length]).toEqual([null, "team", 2]);
    vi.stubGlobal("fetch", vi.fn(async () => errRes(500, "internal", "boom")));
    await ctl.transfer(WS_A, AGENT_1);
    expect([ctl.getState().status, ctl.result()]).toEqual(["denied", null]);

    const pendingReleases: Array<(r: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { pendingReleases.push(resolve); })));
    const switchCtl = createAgentOwnershipTransitionController();
    const direct = revertAgentToPersonal(WS_A, AGENT_1), guarded = switchCtl.revert(WS_A, AGENT_1);
    host.switchAccount(ADMIN);
    for (const release of pendingReleases) release(jsonRes(revertReply()));
    await expect(direct).rejects.toMatchObject({ name: "AbortError" });
    expect(await guarded).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(switchCtl.result()).toBeNull();
  });

  it("validates OpenAPI revocation-first races, duplicate requests, target switch, and guest/archived/private channel boundaries", async () => {
    setupHost();
    let releaseSlow!: (r: Response) => void, calls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++calls === 1 ? new Promise<Response>((resolve) => { releaseSlow = resolve; }) : Promise.resolve(errRes(403, "forbidden", "active co-managing owner required")))));
    const raceCtl = createAgentOwnershipTransitionController();
    const slowRevert = raceCtl.revert(WS_A, AGENT_1);
    expect((await raceCtl.revert(WS_A, AGENT_1)).state.status).toBe("denied");
    releaseSlow(jsonRes(revertReply()));
    expect(await slowRevert).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect([raceCtl.result(), raceCtl.classification()]).toEqual([null, "team"]);

    let trDup = 0, rvDup = 0;
    const trDupFetch = vi.fn(async () => (++trDup === 1 ? jsonRes(transferReply()) : errRes(403, "forbidden", "former owner")));
    vi.stubGlobal("fetch", trDupFetch);
    const trDupCtl = createAgentOwnershipTransitionController();
    await trDupCtl.transfer(WS_A, AGENT_1);
    expect([(await trDupCtl.transfer(WS_A, AGENT_1)).state.status, trDupCtl.result(), trDupFetch.mock.calls.length]).toEqual(["denied", null, 2]);
    const rvDupFetch = vi.fn(async () => (++rvDup === 1 ? jsonRes(revertReply()) : errRes(409, "team_agent_required", "already personal")));
    vi.stubGlobal("fetch", rvDupFetch);
    const rvDupCtl = createAgentOwnershipTransitionController();
    await rvDupCtl.revert(WS_A, AGENT_1);
    expect([(await rvDupCtl.revert(WS_A, AGENT_1)).state.status, rvDupCtl.result(), rvDupFetch.mock.calls.length]).toEqual(["error", null, 2]);
    let releaseA1!: (r: Response) => void, targetCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++targetCalls === 1 ? new Promise<Response>((resolve) => { releaseA1 = resolve; }) : Promise.resolve(jsonRes(transferReply({ agentId: AGENT_2, sourcePromotionProposalId: null }))))));
    const targetCtl = createAgentOwnershipTransitionController();
    const pendingA1 = targetCtl.revert(WS_A, AGENT_1);
    await targetCtl.transfer(WS_A, AGENT_2);
    releaseA1(jsonRes(revertReply()));
    expect(await pendingA1).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(targetCtl.result()?.agentId).toBe(AGENT_2);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(transferReply({ remainingGrantCount: 2, notifiedRecipientCount: 1, teamMemoryAllowed: false, channelIds: ["ch-priv"], archivedChannelIds: ["ch-arch"], privateChannelNames: ["private-room"] }))));
    const scoped = await transferAgentToTeam(WS_A, AGENT_1);
    expect(scoped).toMatchObject({ remainingGrantCount: 2, notifiedRecipientCount: 1, teamMemoryAllowed: false });
    expect("channelIds" in scoped || "archivedChannelIds" in scoped || "privateChannelNames" in scoped).toBe(false);
    vi.stubGlobal("fetch", vi.fn(async () => errRes(403, "forbidden", "guest denied")));
    await expect(transferAgentToTeam(WS_A, AGENT_1)).rejects.toMatchObject({ status: 403, code: "forbidden" });
    vi.stubGlobal("fetch", vi.fn(async () => errRes(404, "not_found", "archived agent")));
    await expect(revertAgentToPersonal(WS_A, AGENT_1)).rejects.toMatchObject({ status: 404, code: "not_found" });
  });
});
