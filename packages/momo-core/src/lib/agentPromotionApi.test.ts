import { afterEach, describe, expect, it, vi } from "vitest";
import { createAgentPromotionTracker } from "../features/agents/promotion";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  AGENT_PROMOTION_SCHEMA, ApiError, agentPromotionProposalFromWire, createAgentPromotionProposal, decideAgentPromotionProposal,
  type CreateAgentPromotionProposalInput, type DecideAgentPromotionProposalInput,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const AGENT_1 = "00000000-0000-7000-8000-000000000101", AGENT_2 = "00000000-0000-7000-8000-000000000102";
const PROP_1 = "00000000-0000-7000-8000-000000000501", PROP_2 = "00000000-0000-7000-8000-000000000502";
const OWNER = "00000000-0000-7000-8000-000000000201", ADMIN = "00000000-0000-7000-8000-000000000202";
const decisionRow = (role: "owner" | "workspace_admin", overrides: Record<string, unknown> = {}) => ({ role, decidedByMemberId: role === "owner" ? OWNER : ADMIN, decision: "approve", keepPersonalSubscription: false, keepPersonalKey: false, keepPersonalApp: false, ownerPaysConfirmed: false, decidedAtMs: 1734700000000, ...overrides });
const proposalWire = (overrides: Record<string, unknown> = {}) => ({ schema: AGENT_PROMOTION_SCHEMA, proposalId: PROP_1, agentId: AGENT_1, status: "pending", classification: "personal", coManagingOwnerId: null, soleAdminSelfPromotion: false, promoted: false, promotedNow: false, changed: true, decisions: [decisionRow("owner")], connections: null, ...overrides });
const promotedWire = (overrides: Record<string, unknown> = {}) => proposalWire({ status: "promoted", classification: "team", coManagingOwnerId: OWNER, promoted: true, promotedNow: true, changed: true, decisions: [decisionRow("owner", { keepPersonalKey: true, ownerPaysConfirmed: true }), decisionRow("workspace_admin")], connections: { personalSubscription: "detached", personalKey: "retained", personalApp: "retained_suspended", ownerPaysConfirmed: true }, ...overrides });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);

function setupHost(initialMemberId = OWNER, initialWorkspaceId = WS_A) {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Owner" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_B) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Admin" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("agent promotion proposal and decisions (#7879)", () => {
  it("distinguishes promotion-proposals vs {proposalId}/decisions, actingRole, approve/reject, retention, and ownerPaysConfirmed", async () => {
    setupHost();
    const calls: Array<{ path: string; method: string; cache: unknown; body: Record<string, unknown> }> = [];
    const replies = [jsonRes(proposalWire(), 201), jsonRes(promotedWire(), 200), jsonRes(proposalWire({ status: "rejected", decisions: [decisionRow("owner"), decisionRow("workspace_admin", { decision: "reject" })] }), 200)];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { calls.push({ path: new URL(String(input)).pathname, method: String(init?.method), cache: init?.cache, body: JSON.parse(String(init?.body)) }); return replies.shift()!; }));
    await createAgentPromotionProposal(WS_A.toUpperCase(), AGENT_1.toUpperCase(), { actingRole: "owner", keepPersonalSubscription: true, keepPersonalKey: true, keepPersonalApp: true, ownerPaysConfirmed: true, classification: "team", decision: "approve" } as CreateAgentPromotionProposalInput);
    await decideAgentPromotionProposal(WS_A, AGENT_1, PROP_1.toUpperCase(), { actingRole: "workspace_admin", decision: "approve", ownerHumanId: OWNER } as DecideAgentPromotionProposalInput);
    await decideAgentPromotionProposal(WS_A, AGENT_1, PROP_1, { actingRole: "owner", decision: "reject" });
    expect(calls).toEqual([
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/promotion-proposals`, method: "POST", cache: "no-store", body: { actingRole: "owner", keepPersonalSubscription: true, keepPersonalKey: true, keepPersonalApp: true, ownerPaysConfirmed: true } },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/promotion-proposals/${PROP_1}/decisions`, method: "POST", cache: "no-store", body: { actingRole: "workspace_admin", decision: "approve", keepPersonalSubscription: false, keepPersonalKey: false, keepPersonalApp: false, ownerPaysConfirmed: false } },
      { path: `/v1/workspaces/${WS_A}/agents/${AGENT_1}/promotion-proposals/${PROP_1}/decisions`, method: "POST", cache: "no-store", body: { actingRole: "owner", decision: "reject", keepPersonalSubscription: false, keepPersonalKey: false, keepPersonalApp: false, ownerPaysConfirmed: false } },
    ]);
    await expect(createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "owner", keepPersonalKey: true, ownerPaysConfirmed: false })).rejects.toThrow(RangeError);
    await expect(createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "workspace_admin", keepPersonalApp: true, ownerPaysConfirmed: true })).rejects.toThrow(RangeError);
    await expect(decideAgentPromotionProposal(WS_A, AGENT_1, PROP_1, { actingRole: "owner", decision: "reject", keepPersonalSubscription: true, ownerPaysConfirmed: true })).rejects.toThrow(RangeError);
    await expect(decideAgentPromotionProposal(WS_A, AGENT_1, PROP_1, { decision: "auto" as "approve" })).rejects.toThrow(RangeError);
    await expect(createAgentPromotionProposal(" ", AGENT_1)).rejects.toThrow(WireShapeError);
    expect(calls).toHaveLength(3);
  });

  it("never marks team on first sole-admin approval, separates status/promotedNow/changed, and never double-counts replays", async () => {
    setupHost();
    const soleDecisions = [decisionRow("owner", { decidedByMemberId: OWNER }), decisionRow("workspace_admin", { decidedByMemberId: OWNER })];
    const replies = [jsonRes(proposalWire({ decisions: [soleDecisions[0]] }), 201), jsonRes(promotedWire({ soleAdminSelfPromotion: true, decisions: soleDecisions }), 200), jsonRes(promotedWire({ soleAdminSelfPromotion: true, coManagingOwnerId: null, promotedNow: false, changed: false, decisions: soleDecisions }), 200)];
    vi.stubGlobal("fetch", vi.fn(async () => replies.shift()!));
    const tracker = createAgentPromotionTracker(WS_A, AGENT_1);
    expect(await tracker.propose({ actingRole: "owner" })).toMatchObject({ applied: true, state: { phase: "pending", classification: "personal", isTeam: false, lastPromotedNow: false, lastChanged: true, promotionCount: 0 } });
    expect(await tracker.decide(PROP_1, { actingRole: "workspace_admin", decision: "approve" })).toMatchObject({ applied: true, state: { phase: "promoted", classification: "team", isTeam: true, lastPromotedNow: true, lastChanged: true, promotionCount: 1 } });
    expect(await tracker.decide(PROP_1, { actingRole: "workspace_admin", decision: "approve" })).toMatchObject({ applied: true, state: { phase: "promoted", classification: "team", isTeam: true, lastPromotedNow: false, lastChanged: false, promotionCount: 1 } });
    expect(() => agentPromotionProposalFromWire(promotedWire({ decisions: [soleDecisions[0]] }))).toThrow(WireShapeError);
    expect(() => agentPromotionProposalFromWire(proposalWire({ status: "pending", classification: "team" }))).toThrow(WireShapeError);
    expect(() => agentPromotionProposalFromWire(promotedWire({ promotedNow: true, changed: false }))).toThrow(WireShapeError);
    expect(() => agentPromotionProposalFromWire(proposalWire({ status: "rejected", decisions: [soleDecisions[0]] }))).toThrow(WireShapeError);
  });

  it("ignores stale rejections across role revocation or proposal switches, mismatched ids, and strips raw personal key fields", async () => {
    const host = setupHost();
    let releaseRevoke!: (r: Response) => void, call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? new Promise<Response>((r) => { releaseRevoke = r; }) : Promise.resolve(errRes(403, "forbidden", "agent owner or workspace admin required")))));
    const revokeTracker = createAgentPromotionTracker(WS_A, AGENT_1);
    const slowApprove = revokeTracker.decide(PROP_1, { actingRole: "owner", decision: "approve" });
    const deniedFirst = await revokeTracker.decide(PROP_1, { actingRole: "owner", decision: "approve" });
    expect(deniedFirst.state.phase).toBe("denied");
    expect(deniedFirst.error).toBeInstanceOf(ApiError);
    releaseRevoke(jsonRes(promotedWire(), 200));
    expect(await slowApprove).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(revokeTracker.getState()).toMatchObject({ phase: "denied", isTeam: false, promotionCount: 0 });

    const oldReleases: Array<(r: Response) => void> = [];
    let swCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++swCall <= 2 ? new Promise<Response>((r) => { oldReleases.push(r); }) : Promise.resolve(jsonRes(proposalWire({ proposalId: PROP_2 }), 200)))));
    const switchTracker = createAgentPromotionTracker(WS_A, AGENT_1);
    const oldForbidden = switchTracker.decide(PROP_1, { actingRole: "owner", decision: "approve" });
    const oldRejected = switchTracker.decide(PROP_1, { actingRole: "workspace_admin", decision: "reject" });
    switchTracker.selectProposal(PROP_2);
    await switchTracker.decide(PROP_2, { actingRole: "owner", decision: "approve" });
    oldReleases[0](errRes(403, "forbidden", "role revoked on old proposal"));
    oldReleases[1](jsonRes(proposalWire({ status: "rejected", decisions: [decisionRow("owner"), decisionRow("workspace_admin", { decision: "reject" })] }), 200));
    expect(await oldForbidden).toMatchObject({ applied: false, discardReason: "proposal_changed" });
    expect(await oldRejected).toMatchObject({ applied: false, discardReason: "proposal_changed" });
    expect(switchTracker.getState()).toMatchObject({ phase: "pending", proposalId: PROP_2 });

    expect(() => agentPromotionProposalFromWire(proposalWire({ agentId: AGENT_2 }), { agentId: AGENT_1 })).toThrow(WireShapeError);
    expect(() => agentPromotionProposalFromWire(proposalWire({ proposalId: PROP_2 }), { agentId: AGENT_1, proposalId: PROP_1 })).toThrow(WireShapeError);
    const parsed = agentPromotionProposalFromWire(promotedWire({ rawPersonalKey: "plaintext-cred-fixture", apiKey: "plaintext-cred-fixture", channelIds: ["ch-private-1"], archivedChannelIds: ["ch-archived-1"], connections: { personalSubscription: "none", personalKey: "retained", personalApp: "detached", ownerPaysConfirmed: true, rawKey: "plaintext-cred-fixture" } }), { agentId: AGENT_1, proposalId: PROP_1 });
    expect(JSON.stringify(parsed)).not.toContain("plaintext-cred-fixture");
    expect(JSON.stringify(parsed)).not.toContain("ch-private-1");
    expect(() => agentPromotionProposalFromWire(promotedWire({ connections: { personalSubscription: "none", personalKey: "plaintext-cred-fixture", personalApp: "none", ownerPaysConfirmed: true } }))).toThrow(WireShapeError);

    let releaseSession!: (r: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { releaseSession = r; })));
    const inflight = createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "owner" });
    host.switchAccount(ADMIN, WS_B);
    releaseSession(jsonRes(proposalWire(), 201));
    await expect(inflight).rejects.toMatchObject({ name: "AbortError" });
  });

  it("matches OpenAPI refusal boundaries for guest/inactive owners, archived/private/disabled 404s, and repeat requests without retries", async () => {
    setupHost();
    const responses = [errRes(409, "promotion_owner_inactive", "an active non-guest human owner is required for promotion"), errRes(403, "owner_only_connection_selection", "only the agent owner may choose to retain personal connections"), errRes(404, "not_found", "agent not found"), jsonRes(proposalWire(), 201), errRes(409, "promotion_proposal_exists", "an open promotion proposal already exists for this agent")];
    const fetchMock = vi.fn(async () => responses.shift()!);
    vi.stubGlobal("fetch", fetchMock);
    await expect(createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "owner" })).rejects.toMatchObject({ status: 409, code: "promotion_owner_inactive" });
    await expect(createAgentPromotionProposal(WS_A, AGENT_1, { keepPersonalKey: true, ownerPaysConfirmed: true })).rejects.toMatchObject({ status: 403, code: "owner_only_connection_selection" });
    await expect(createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "workspace_admin" })).rejects.toMatchObject({ status: 404 });
    expect((await createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "owner" })).status).toBe("pending");
    await expect(createAgentPromotionProposal(WS_A, AGENT_1, { actingRole: "owner" })).rejects.toMatchObject({ status: 409, code: "promotion_proposal_exists" });
    expect(fetchMock).toHaveBeenCalledTimes(5);
  });

  it("locks already in-flight newer 200 after earlier 403 denial while allowing a post-denial retry to succeed", async () => {
    setupHost();
    const releases: Array<(r: Response) => void> = [];
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(() => {
      call += 1;
      if (call <= 2) return new Promise<Response>((r) => { releases.push(r); });
      return Promise.resolve(jsonRes(promotedWire(), 200));
    }));
    const tracker = createAgentPromotionTracker(WS_A, AGENT_1);
    const earlyDeny = tracker.decide(PROP_1, { actingRole: "owner", decision: "approve" });
    const inflightPromote = tracker.decide(PROP_1, { actingRole: "workspace_admin", decision: "approve" });
    releases[0](errRes(403, "forbidden", "agent owner or workspace admin required"));
    const denied = await earlyDeny;
    expect(denied).toMatchObject({ applied: true, state: { phase: "denied", isTeam: false, promotionCount: 0 } });
    expect(denied.error).toBeInstanceOf(ApiError);
    releases[1](jsonRes(promotedWire(), 200));
    expect(await inflightPromote).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(tracker.getState()).toMatchObject({ phase: "denied", isTeam: false, promotionCount: 0 });
    expect(await tracker.decide(PROP_1, { actingRole: "workspace_admin", decision: "approve" })).toMatchObject({
      applied: true,
      state: { phase: "promoted", classification: "team", isTeam: true, promotionCount: 1 },
    });
    expect(tracker.getState()).toMatchObject({ phase: "promoted", classification: "team", isTeam: true, promotionCount: 1 });
  });

  it("ignores stale 403 after propose() switches to a new proposal or after a newer 200 settles on the same proposal", async () => {
    setupHost();
    let releaseOldDecide!: (r: Response) => void;
    let call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? new Promise<Response>((r) => { releaseOldDecide = r; }) : Promise.resolve(jsonRes(proposalWire({ proposalId: PROP_2 }), 201)))));
    const proposeRaceTracker = createAgentPromotionTracker(WS_A, AGENT_1);
    const staleDecide = proposeRaceTracker.decide(PROP_1, { actingRole: "owner", decision: "approve" });
    expect(await proposeRaceTracker.propose({ actingRole: "owner" })).toMatchObject({
      applied: true,
      state: { phase: "pending", proposalId: PROP_2, isTeam: false, promotionCount: 0 },
    });
    releaseOldDecide(errRes(403, "forbidden", "stale role revocation on PROP_1"));
    expect(await staleDecide).toMatchObject({ applied: false, discardReason: "proposal_changed" });
    expect(proposeRaceTracker.getState()).toMatchObject({ phase: "pending", proposalId: PROP_2, isTeam: false, promotionCount: 0 });

    let releaseSlowDeny!: (r: Response) => void;
    let sameCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++sameCall === 1 ? new Promise<Response>((r) => { releaseSlowDeny = r; }) : Promise.resolve(jsonRes(promotedWire(), 200)))));
    const sameProposalTracker = createAgentPromotionTracker(WS_A, AGENT_1);
    const slowDeny = sameProposalTracker.decide(PROP_1, { actingRole: "owner", decision: "approve" });
    expect(await sameProposalTracker.decide(PROP_1, { actingRole: "workspace_admin", decision: "approve" })).toMatchObject({
      applied: true,
      state: { phase: "promoted", proposalId: PROP_1, isTeam: true, promotionCount: 1 },
    });
    releaseSlowDeny(errRes(403, "forbidden", "stale 403 after newer 200"));
    expect(await slowDeny).toMatchObject({ applied: false, discardReason: "proposal_changed" });
    expect(sameProposalTracker.getState()).toMatchObject({ phase: "promoted", proposalId: PROP_1, isTeam: true, promotionCount: 1 });
  });
});
