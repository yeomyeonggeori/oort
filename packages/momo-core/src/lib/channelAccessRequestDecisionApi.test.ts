import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelAccessRequestDecisionController } from "../features/channels/accessRequestDecision";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import {
  ApiError, CHANNEL_ACCESS_DECISION_ALREADY_DECIDED_CODE, CHANNEL_ACCESS_DECISION_ARCHIVED_CODE,
  CHANNEL_ACCESS_DECISION_LAYER_DISABLED_CODE, classifyChannelAccessDecisionFailure, decideChannelAccessRequest,
  decideChannelAccessRequestFromWire, isChannelAccessAlreadyDecidedError, listAgentOwnerNotifications,
} from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1", CH_1 = "00000000-0000-7000-8000-00000000c101", CH_2 = "00000000-0000-7000-8000-00000000c102";
const REQ_1 = "00000000-0000-7000-8000-00000000d101", REQ_2 = "00000000-0000-7000-8000-00000000d102", AGENT_1 = "00000000-0000-7000-8000-00000000a101", AGENT_2 = "00000000-0000-7000-8000-00000000a102";
const OWNER = "00000000-0000-7000-8000-000000000201", ADMIN = "00000000-0000-7000-8000-000000000202", GRANT_1 = "00000000-0000-7000-8000-00000000e101", GRANT_2 = "00000000-0000-7000-8000-00000000e102", CARD_1 = "00000000-0000-7000-8000-00000000f101";
const T_CREATED = 1734700001000, T_DECIDED = 1734700005000;
const reqWire = (ov: Record<string, unknown> = {}) => ({ id: REQ_1, workspaceId: WS_A, agentMemberId: AGENT_1, agentDisplayName: "Helper Bot", agentHandle: "helper_bot", ownerMemberId: OWNER, ownerDisplayName: "Owner", executionPlace: "same_server", channelId: CH_1, channelName: "private-ops", requestedTier: "history", ownerIsChannelMember: true, requesterKind: "human", requestedByMemberId: OWNER, cardMessageId: CARD_1, status: "approved", decidedByMemberId: ADMIN, decidedAtMs: T_DECIDED, approvedGrantId: GRANT_1, decidedAsFallback: false, decisionMode: "in_channel", createdAtMs: T_CREATED, ...ov });
const grantWire = (ov: Record<string, unknown> = {}) => ({ id: GRANT_1, channelId: CH_1, agentMemberId: AGENT_1, tier: "history", grantSource: "access_request", approvedByMemberId: ADMIN, approvedAtMs: T_DECIDED, ...ov });
const approveRes = (changed = true, reqOv: Record<string, unknown> = {}, grantOv: Record<string, unknown> | null = {}) => ({ changed, request: reqWire(reqOv), ...(grantOv === null ? {} : { grant: grantWire(grantOv) }) });
const declineRes = (changed = true, reqOv: Record<string, unknown> = {}) => ({ changed, request: reqWire({ status: "declined", approvedGrantId: null, ...reqOv }) });
const fallbackApproveRes = (changed = true, reqExtra: Record<string, unknown> = {}, grantExtra: Record<string, unknown> = {}) => {
  const { channelId: _c, channelName: _n, cardMessageId: _m, ...baseReq } = reqWire({ decidedAsFallback: true, decisionMode: "out_of_channel_fallback" });
  const { channelId: _gc, ...baseGrant } = grantWire();
  void [_c, _n, _m, _gc];
  return { changed, request: { ...baseReq, ...reqExtra }, grant: { ...baseGrant, ...grantExtra } };
};
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);
function setupHost(initialMemberId = ADMIN, initialWorkspaceId = WS_A) {
  let access: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: initialWorkspaceId, kind: "human", handle: "u1", displayName: "Admin" };
  const session: SessionPort = { getAccessToken: () => access, getRefreshToken: () => refresh, getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null, applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => { access = null; refresh = null; member = null; nextSessionEpoch(); } };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_B) { access = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "Owner" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("decideChannelAccessRequest (#7891)", () => {
  it("sends exact boolean approve true/false to decision path, matches request id and status, and preserves listAgentOwnerNotifications", async () => {
    setupHost();
    const calls: Array<{ path: string; method: string; cache: unknown; body: unknown }> = [];
    const replies = [
      jsonRes(approveRes(true, { id: REQ_1.toUpperCase(), workspaceId: WS_A.toUpperCase(), messageBody: "hidden", privateChannelNames: ["sec"] }, { id: GRANT_1.toUpperCase(), messageBody: "hidden" })),
      jsonRes(declineRes(true, { id: REQ_2.toUpperCase(), workspaceId: WS_A.toUpperCase() })), jsonRes({ notifications: [] }),
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => { calls.push({ path: new URL(String(input)).pathname, method: String(init?.method ?? "GET"), cache: init?.cache, body: init?.body }); return replies.shift()!; }));
    const approved = await decideChannelAccessRequest(WS_A.toUpperCase(), REQ_1.toUpperCase(), true);
    const declined = await decideChannelAccessRequest(WS_A, REQ_2.toUpperCase(), false);
    const notices = await listAgentOwnerNotifications(WS_A);
    expect(calls).toEqual([
      { path: `/v1/workspaces/${WS_A}/channel-access-requests/${REQ_1}/decision`, method: "POST", cache: "no-store", body: JSON.stringify({ approve: true }) },
      { path: `/v1/workspaces/${WS_A}/channel-access-requests/${REQ_2}/decision`, method: "POST", cache: "no-store", body: JSON.stringify({ approve: false }) },
      { path: `/v1/workspaces/${WS_A}/agent-owner-notifications`, method: "GET", cache: undefined, body: undefined },
    ]);
    expect(approved).toMatchObject({ changed: true, request: { id: REQ_1, workspaceId: WS_A, status: "approved", approvedGrantId: GRANT_1 }, grant: { id: GRANT_1, tier: "history" } });
    expect(["messageBody" in approved.request, "privateChannelNames" in approved.request, "messageBody" in (approved.grant ?? {})]).toEqual([false, false, false]);
    expect([declined.request.id, declined.request.status, declined.request.approvedGrantId, "grant" in declined, notices]).toEqual([REQ_2, "declined", null, false, []]);
    await expect(decideChannelAccessRequest(WS_A, REQ_1, "true" as unknown as boolean)).rejects.toThrow(RangeError);
    await expect(decideChannelAccessRequest(" ", REQ_1, true)).rejects.toThrow(WireShapeError);
    for (const [payload, exp] of [
      [approveRes(true, { id: REQ_2 }), { workspaceId: WS_A, requestId: REQ_1, approve: true }], [approveRes(true, { workspaceId: WS_B }), { workspaceId: WS_A, requestId: REQ_1, approve: true }],
      [approveRes(true, { status: "pending" }), { requestId: REQ_1, approve: true }], [declineRes(true), { requestId: REQ_1, approve: true }],
      [approveRes(true), { requestId: REQ_1, approve: false }], [approveRes(true, {}, null), { requestId: REQ_1, approve: true }],
      [approveRes(true, {}, { id: GRANT_2 }), { requestId: REQ_1, approve: true }], [approveRes(true, {}, { tier: "since_approved" }), { requestId: REQ_1, approve: true }],
      [approveRes(true, {}, { agentMemberId: AGENT_2 }), { requestId: REQ_1, approve: true }], [approveRes(true, {}, { channelId: CH_2 }), { requestId: REQ_1, approve: true }],
      [{ ...declineRes(true), grant: grantWire() }, { requestId: REQ_1, approve: false }], [declineRes(true, { approvedGrantId: GRANT_1 }), { requestId: REQ_1, approve: false }],
    ] as const) expect(() => decideChannelAccessRequestFromWire(payload, exp)).toThrow(WireShapeError);
  });

  it("distinguishes changed=false repeats, never retries 409 access_request_already_decided, and creates no read grant before approval", async () => {
    setupHost();
    let releaseFirst!: (res: Response) => void, fetchCount = 0;
    const queued = [
      jsonRes(approveRes(false)), jsonRes(approveRes(false, {}, null)),
      errRes(409, CHANNEL_ACCESS_DECISION_ALREADY_DECIDED_CODE, "already decided"), jsonRes(declineRes(true, { id: REQ_2 })),
      jsonRes(declineRes(false, { id: REQ_2 })), errRes(409, CHANNEL_ACCESS_DECISION_ALREADY_DECIDED_CODE, "already decided"),
    ];
    vi.stubGlobal("fetch", vi.fn(() => (++fetchCount === 1 ? new Promise<Response>((r) => { releaseFirst = r; }) : Promise.resolve(queued.shift()!))));
    const changedEvents: string[] = [];
    const ctrl = createChannelAccessRequestDecisionController({ onChange: (r) => changedEvents.push(`${r.request.id}:${r.request.status}`) });
    const pendingApprove = ctrl.approve(WS_A, REQ_1);
    expect([ctrl.grant(), ctrl.grantedReadTier(), ctrl.hasApprovedGrant()]).toEqual([null, null, false]);
    releaseFirst(jsonRes(approveRes(true)));
    expect(await pendingApprove).toMatchObject({ applied: true, outcome: "approved", duplicate: false, notifiedChange: true, grantedReadTier: "history" });
    expect(await ctrl.approve(WS_A, REQ_1)).toMatchObject({ applied: true, outcome: "unchanged", duplicate: true, notifiedChange: false, grantedReadTier: "history" });
    expect(await ctrl.approve(WS_A, REQ_1)).toMatchObject({ applied: true, outcome: "unchanged", duplicate: true, notifiedChange: false, grantedReadTier: null });
    const conflict = await ctrl.decline(WS_A, REQ_1);
    expect(conflict).toMatchObject({ applied: true, outcome: "already_decided", duplicate: false, notifiedChange: false, grantedReadTier: null });
    expect([conflict.state.status, ctrl.failureKind(), isChannelAccessAlreadyDecidedError(conflict.state.error), ctrl.grant(), fetchCount]).toEqual(["error", "already_decided", true, null, 4]);
    expect(await ctrl.decline(WS_A, REQ_2)).toMatchObject({ applied: true, outcome: "declined", duplicate: false, notifiedChange: true, grantedReadTier: null });
    expect(await ctrl.decline(WS_A, REQ_2)).toMatchObject({ applied: true, outcome: "unchanged", duplicate: true, notifiedChange: false, grantedReadTier: null });
    expect(await ctrl.approve(WS_A, REQ_2)).toMatchObject({ applied: true, outcome: "already_decided", duplicate: false, notifiedChange: false, grantedReadTier: null });
    expect([fetchCount, ctrl.changeCount(), ctrl.hasApprovedGrant(), changedEvents]).toEqual([7, 2, false, [`${REQ_1}:approved`, `${REQ_2}:declined`]]);
  });

  it("never turns archived/revoked/guest refusals into success and never restores private channel name, id, or body in out-of-channel fallback", async () => {
    setupHost();
    const replies = [
      errRes(409, CHANNEL_ACCESS_DECISION_ARCHIVED_CODE, "archived"), errRes(403, "forbidden", "revoked"), errRes(403, "forbidden", "guest"),
      errRes(404, "not_found", "not found"), errRes(409, CHANNEL_ACCESS_DECISION_LAYER_DISABLED_CODE, "disabled"), jsonRes(declineRes(true)), jsonRes(approveRes(true)),
      jsonRes(fallbackApproveRes(true, { id: REQ_2, messageBody: "hidden", body: "hidden", privateChannelName: "sec", privateChannelId: CH_2 }, { messageBody: "hidden", privateChannelName: "sec" })),
    ];
    let calls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => { calls += 1; return replies.shift()!; }));
    for (const [expOut, expSt] of [["archived", "error"], ["forbidden", "denied"], ["forbidden", "denied"], ["not_found", "denied"], ["conflict", "error"]] as const) {
      const c = createChannelAccessRequestDecisionController();
      const res = await c.approve(WS_A, REQ_1);
      expect([res.outcome, res.state.status, c.failureKind(), c.result(), c.grant(), c.hasApprovedGrant()]).toEqual([expOut, expSt, expOut, null, null, false]);
    }
    expect(classifyChannelAccessDecisionFailure(new ApiError(409, "archived", CHANNEL_ACCESS_DECISION_ARCHIVED_CODE))).toBe("archived");
    const ctrl = createChannelAccessRequestDecisionController();
    expect(await ctrl.decline(WS_A, REQ_1)).toMatchObject({ outcome: "declined", grantedReadTier: null });
    await ctrl.approve(WS_A, REQ_1);
    expect(ctrl.request()?.channelName).toBe("private-ops");
    expect(await ctrl.approve(WS_A, REQ_2)).toMatchObject({ outcome: "approved", grantedReadTier: "history" });
    const fbReq = ctrl.request()!, fbGrant = ctrl.grant()!;
    expect([fbReq.decisionMode, calls]).toEqual(["out_of_channel_fallback", 8]);
    for (const k of ["channelId", "channelName", "cardMessageId", "messageBody", "body", "privateChannelName", "privateChannelId"]) expect(k in fbReq).toBe(false);
    expect(["channelId" in fbGrant, "messageBody" in fbGrant, "privateChannelName" in fbGrant]).toEqual([false, false, false]);
    for (const bad of [
      { ...fallbackApproveRes(true), request: { ...fallbackApproveRes(true).request, channelName: "leaked" } },
      { ...fallbackApproveRes(true), request: { ...fallbackApproveRes(true).request, channelId: CH_1 } },
      { ...fallbackApproveRes(true), request: { ...fallbackApproveRes(true).request, cardMessageId: CARD_1 } },
      { ...fallbackApproveRes(true), grant: { ...fallbackApproveRes(true).grant, channelId: CH_1 } },
    ]) expect(() => decideChannelAccessRequestFromWire(bad, { requestId: REQ_1, approve: true })).toThrow(WireShapeError);
  });

  it("blocks late 200 after earlier authority revocation, compares repeated calls, and enforces session/scope boundaries", async () => {
    const host = setupHost(ADMIN, WS_A);
    let releaseLate!: (res: Response) => void, call = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? new Promise<Response>((r) => { releaseLate = r; }) : call === 2 ? Promise.resolve(errRes(403, "forbidden", "revoked")) : Promise.resolve(errRes(500, "internal", "err")))));
    const onChange = vi.fn(), ctrl = createChannelAccessRequestDecisionController({ onChange });
    const stale = ctrl.approve(WS_A, REQ_1), revoked = await ctrl.approve(WS_A, REQ_1);
    expect([revoked.outcome, revoked.state.status, revoked.state.deniedStatus, ctrl.grant()]).toEqual(["forbidden", "denied", 403, null]);
    releaseLate(jsonRes(approveRes(true)));
    expect(await stale).toMatchObject({ applied: false, discardReason: "denied_lock", outcome: "discarded", notifiedChange: false, grantedReadTier: null });
    expect(await ctrl.approve(WS_A, REQ_1)).toMatchObject({ applied: false, discardReason: "denied_lock", outcome: "discarded" });
    expect([ctrl.getState().status, ctrl.grant(), onChange.mock.calls.length]).toEqual(["denied", null, 0]);
    const repeatReplies = [jsonRes(approveRes(true)), errRes(403, "forbidden", "guest or revoked")];
    let repeatCalls = 0;
    vi.stubGlobal("fetch", vi.fn(async () => { repeatCalls += 1; return repeatReplies.shift()!; }));
    const repeatCtrl = createChannelAccessRequestDecisionController();
    await repeatCtrl.approve(WS_A, REQ_1);
    expect(await repeatCtrl.approve(WS_A, REQ_1)).toMatchObject({ outcome: "forbidden", grantedReadTier: null });
    expect([repeatCalls, repeatCtrl.result(), repeatCtrl.grant()]).toEqual([2, null, null]);
    const switchReleases: Array<(res: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { switchReleases.push(r); })));
    const switchCtrl = createChannelAccessRequestDecisionController(), directPending = decideChannelAccessRequest(WS_A, REQ_1, true), ctrlPending = switchCtrl.approve(WS_A, REQ_1);
    host.switchAccount(OWNER, WS_B);
    for (const rel of switchReleases) rel(jsonRes(approveRes(true)));
    await expect(directPending).rejects.toMatchObject({ name: "AbortError" });
    expect(await ctrlPending).toMatchObject({ applied: false, discardReason: "session_mismatch", outcome: "discarded" });
    let releaseReq1!: (res: Response) => void, scopeCall = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++scopeCall === 1 ? new Promise<Response>((r) => { releaseReq1 = r; }) : Promise.resolve(jsonRes(declineRes(true, { id: REQ_2 }))))));
    const scopeCtrl = createChannelAccessRequestDecisionController(), req1Pending = scopeCtrl.approve(WS_A, REQ_1);
    await scopeCtrl.decline(WS_A, REQ_2);
    releaseReq1(jsonRes(approveRes(true)));
    expect(await req1Pending).toMatchObject({ applied: false, discardReason: "scope_mismatch", outcome: "discarded" });
    expect([scopeCtrl.request()?.id, scopeCtrl.grant()]).toEqual([REQ_2, null]);
  });
});
