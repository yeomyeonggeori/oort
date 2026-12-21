import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelAgentAccessRequestController, resolveChannelAccessRequestView } from "../features/channels/accessRequest";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { ApiError, CHANNEL_ACCESS_EXECUTION_PLACES, REQUESTABLE_CHANNEL_READ_TIERS, createChannelAgentAccessRequest, createChannelAgentAccessRequestResponseFromWire, type CreateChannelAccessRequestOptions, type RequestableChannelReadTier } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const CH_1 = "00000000-0000-7000-8000-000000000111", CH_2 = "00000000-0000-7000-8000-000000000112";
const AGENT_1 = "00000000-0000-7000-8000-000000000201", AGENT_2 = "00000000-0000-7000-8000-000000000202";
const MEMBER_1 = "00000000-0000-7000-8000-000000000301", MEMBER_2 = "00000000-0000-7000-8000-000000000302", OWNER_1 = "00000000-0000-7000-8000-000000000303";
const REQ_1 = "00000000-0000-7000-8000-000000000401", REQ_2 = "00000000-0000-7000-8000-000000000402", CARD_1 = "00000000-0000-7000-8000-000000000501";
const accessRequestRow = (overrides: Record<string, unknown> = {}) => ({
  id: REQ_1, workspaceId: WS_A, agentMemberId: AGENT_1, agentDisplayName: "Helper Bot", agentHandle: "helper",
  ownerMemberId: OWNER_1, ownerDisplayName: "Team Owner", executionPlace: "same_server", channelId: CH_1, channelName: "general",
  requestedTier: "since_approved", ownerIsChannelMember: true, requesterKind: "human", requestedByMemberId: MEMBER_1, cardMessageId: CARD_1,
  status: "pending", decidedByMemberId: null, decidedAtMs: null, approvedGrantId: null, decidedAsFallback: false, decisionMode: "in_channel",
  createdAtMs: 1734700000000, ...overrides,
});
const accessResponse = (created = true, reqOverrides: Record<string, unknown> = {}, topOverrides: Record<string, unknown> = {}) => ({ created, request: accessRequestRow(reqOverrides), ...topOverrides });
const jsonRes = (body: unknown, status = 201) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", "Cache-Control": "no-store" } });
const errRes = (status: number, code: string, message: string) => jsonRes({ error: { code, message } }, status);
function setupHost(initialMemberId = MEMBER_1, kind: "human" | "agent" = "human", initialWs = WS_A) {
  let access: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human" | "agent"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: initialWs, kind, handle: "u1", displayName: "Member" };
  const session: SessionPort = {
    getAccessToken: () => access, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {}, clearSession: () => { access = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_A, nextKind: "human" | "agent" = "human") { access = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: nextKind, handle: "u2", displayName: "Other" }; nextSessionEpoch(); } };
}
afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("createChannelAgentAccessRequest (#7889)", () => {
  it("sends only since_approved/history with 0 runId or requester overrides, blocks agent sessions, and strips extra wire fields", async () => {
    setupHost(MEMBER_1, "human");
    const sent: Array<{ path: string; method?: string; cache?: RequestCache; body: Record<string, unknown> }> = [];
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? "null")) as Record<string, unknown>;
      sent.push({ path: new URL(String(input)).pathname, method: init?.method, cache: init?.cache, body });
      return jsonRes(accessResponse(true, {
        id: REQ_1.toUpperCase(), workspaceId: WS_A.toUpperCase(), channelId: CH_1.toUpperCase(), agentMemberId: AGENT_1.toUpperCase(),
        requestedTier: body.requestedTier, ownerMemberId: null, ownerDisplayName: null,
        messageBody: "hidden-line", privateChannelNames: ["priv-room"], archivedChannelIds: [CH_2], guestHandles: ["g1"], grant: { tier: "history" },
      }, { effectiveTier: "history" }), 201);
    });
    vi.stubGlobal("fetch", fetchMock);
    expect(REQUESTABLE_CHANNEL_READ_TIERS).toEqual(["since_approved", "history"]);
    const first = await createChannelAgentAccessRequest(WS_A.toUpperCase(), CH_1.toUpperCase(), AGENT_1.toUpperCase(), "since_approved");
    const second = await createChannelAgentAccessRequest(WS_A, CH_1, AGENT_1, "history", { runId: REQ_2, requestedByMemberId: MEMBER_2, requesterId: MEMBER_2, requesterKind: "agent" } as CreateChannelAccessRequestOptions);
    expect(sent).toEqual([
      { path: `/v1/workspaces/${WS_A}/channels/${CH_1}/agents/${AGENT_1}/access-requests`, method: "POST", cache: "no-store", body: { requestedTier: "since_approved" } },
      { path: `/v1/workspaces/${WS_A}/channels/${CH_1}/agents/${AGENT_1}/access-requests`, method: "POST", cache: "no-store", body: { requestedTier: "history" } },
    ]);
    for (const req of sent) expect(Object.keys(req.body)).toEqual(["requestedTier"]);
    expect(first.request).toMatchObject({ id: REQ_1, workspaceId: WS_A, channelId: CH_1, agentMemberId: AGENT_1, ownerMemberId: null, ownerDisplayName: null });
    expect("effectiveTier" in first || "messageBody" in first.request || "privateChannelNames" in first.request || "grant" in first.request).toBe(false);
    expect(second.request.requestedTier).toBe("history");
    await expect(createChannelAgentAccessRequest(WS_A, CH_1, AGENT_1, "mention_thread" as RequestableChannelReadTier)).rejects.toThrow(RangeError);
    await expect(createChannelAgentAccessRequest(WS_A, CH_1, AGENT_1, "" as RequestableChannelReadTier)).rejects.toThrow(RangeError);
    await expect(createChannelAgentAccessRequest(" ", CH_1, AGENT_1, "since_approved")).rejects.toThrow(WireShapeError);
    setupHost(AGENT_1, "agent");
    await expect(createChannelAgentAccessRequest(WS_A, CH_1, AGENT_1, "since_approved")).rejects.toThrow(RangeError);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    for (const place of CHANNEL_ACCESS_EXECUTION_PLACES) expect(createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { executionPlace: place })).request.executionPlace).toBe(place);
    expect(() => createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { requesterKind: "agent" }))).toThrow(WireShapeError);
    expect(() => createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { status: "approved" }))).toThrow(WireShapeError);
    expect(() => createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { decisionMode: "out_of_channel_fallback" }))).toThrow(WireShapeError);
  });

  it("distinguishes created vs existing pending on duplicate requests, preserves request id, and never widens effective read tier", async () => {
    setupHost();
    let calls = 0;
    const fetchMock = vi.fn(async () => (++calls === 1 ? jsonRes(accessResponse(true, { id: REQ_1, requestedTier: "since_approved" }), 201) : jsonRes(accessResponse(false, { id: REQ_1, requestedTier: "since_approved" }), 200)));
    vi.stubGlobal("fetch", fetchMock);
    const ctl = createChannelAgentAccessRequestController();
    expect([(await ctl.request(WS_A, CH_1, AGENT_1, "since_approved")).applied, ctl.view()?.outcome, ctl.view()?.created, ctl.pendingRequestId(), ctl.effectiveReadTier()]).toEqual([true, "created", true, REQ_1, "mention_thread"]);
    expect([(await ctl.request(WS_A, CH_1, AGENT_1, "since_approved")).applied, ctl.view()?.outcome, ctl.view()?.created, ctl.pendingRequestId(), ctl.effectiveReadTier(), fetchMock.mock.calls.length]).toEqual([true, "existing_pending", false, REQ_1, "mention_thread", 2]);
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(accessResponse(false, { id: REQ_2, requestedTier: "history", requesterKind: "agent", requestedByMemberId: AGENT_1 }), 200)));
    expect([(await ctl.request(WS_A, CH_1, AGENT_1, "history", { currentEffectiveTier: "since_approved" })).applied, ctl.view()?.outcome, ctl.pendingRequestId(), ctl.effectiveReadTier()]).toEqual([true, "existing_pending", REQ_2, "since_approved"]);
    expect(resolveChannelAccessRequestView(createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { requestedTier: "history" }))).effectiveReadTier).toBe("mention_thread");
  });

  it("creates 0 cards after archive, channel leave, guest, or layer-off refusals and discards mixed workspace responses", async () => {
    setupHost();
    const refusals: Array<[number, string, string, "denied" | "error"]> = [
      [409, "channel_archived", "archived channel", "error"], [403, "forbidden", "channel membership required", "denied"],
      [404, "not_found", "channel or agent not found", "denied"], [403, "forbidden", "guests cannot request channel access for agents", "denied"],
      [409, "channel_access_layer_disabled", "channel access layer is currently disabled", "error"], [409, "agent_not_in_channel", "agent is not a member of this channel", "error"],
    ];
    for (const [status, code, msg, expectedState] of refusals) {
      let n = 0;
      const fm = vi.fn(async () => (++n === 1 ? jsonRes(accessResponse(true), 201) : errRes(status, code, msg)));
      vi.stubGlobal("fetch", fm);
      const ctl = createChannelAgentAccessRequestController();
      await ctl.request(WS_A, CH_1, AGENT_1, "since_approved");
      const refused = await ctl.request(WS_A, CH_1, AGENT_1, "since_approved");
      expect(refused.state.status).toBe(expectedState);
      expect(refused.state.error).toBeInstanceOf(ApiError);
      expect(refused.state.error).toMatchObject({ status, code });
      expect([ctl.view(), ctl.pendingRequestId(), ctl.effectiveReadTier(), fm.mock.calls.length]).toEqual([null, null, "mention_thread", 2]);
    }
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(accessResponse(true, { workspaceId: WS_B }), 201)));
    await expect(createChannelAgentAccessRequest(WS_A, CH_1, AGENT_1, "since_approved")).rejects.toThrow(WireShapeError);
    const mixedCtl = createChannelAgentAccessRequestController();
    const mixedRes = await mixedCtl.request(WS_A, CH_1, AGENT_1, "since_approved");
    expect([mixedRes.state.status, mixedRes.state.error instanceof WireShapeError, mixedCtl.view(), mixedCtl.pendingRequestId()]).toEqual(["error", true, null, null]);
    expect(() => createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { channelId: CH_2 }), { workspaceId: WS_A, channelId: CH_1, agentMemberId: AGENT_1, requestedTier: "since_approved" })).toThrow(WireShapeError);
    expect(() => createChannelAgentAccessRequestResponseFromWire(accessResponse(true, { agentMemberId: AGENT_2 }), { workspaceId: WS_A, channelId: CH_1, agentMemberId: AGENT_1, requestedTier: "since_approved" })).toThrow(WireShapeError);
  });

  it("blocks late 201s after revocation-first denial, account/channel switch, and preserves guest/archived/private boundaries", async () => {
    const host = setupHost();
    let releaseSlow!: (r: Response) => void, raceCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++raceCalls === 1 ? new Promise<Response>((resolve) => { releaseSlow = resolve; }) : Promise.resolve(errRes(403, "agent_not_callable_in_channel", "you cannot call this agent in this channel")))));
    const raceCtl = createChannelAgentAccessRequestController();
    const slowReq = raceCtl.request(WS_A, CH_1, AGENT_1, "since_approved");
    expect((await raceCtl.request(WS_A, CH_1, AGENT_1, "since_approved")).state.status).toBe("denied");
    releaseSlow(jsonRes(accessResponse(true), 201));
    expect(await slowReq).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect([raceCtl.view(), raceCtl.pendingRequestId(), raceCtl.effectiveReadTier()]).toEqual([null, null, "mention_thread"]);
    vi.stubGlobal("fetch", vi.fn(async () => errRes(500, "internal", "transient")));
    await raceCtl.request(WS_A, CH_1, AGENT_1, "since_approved");
    expect([raceCtl.getState().status, raceCtl.view()]).toEqual(["denied", null]);

    const switchReleases: Array<(r: Response) => void> = [];
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((resolve) => { switchReleases.push(resolve); })));
    const switchCtl = createChannelAgentAccessRequestController();
    const directPending = createChannelAgentAccessRequest(WS_A, CH_1, AGENT_1, "since_approved"), guardedPending = switchCtl.request(WS_A, CH_1, AGENT_1, "since_approved");
    host.switchAccount(MEMBER_2, WS_B);
    for (const release of switchReleases) release(jsonRes(accessResponse(true), 201));
    await expect(directPending).rejects.toMatchObject({ name: "AbortError" });
    expect(await guardedPending).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(switchCtl.view()).toBeNull();

    let releaseCh1!: (r: Response) => void, scopeCalls = 0;
    vi.stubGlobal("fetch", vi.fn(() => (++scopeCalls === 1 ? new Promise<Response>((resolve) => { releaseCh1 = resolve; }) : Promise.resolve(jsonRes(accessResponse(true, { id: REQ_2, channelId: CH_2, channelName: "priv-ok" }), 201)))));
    const scopeCtl = createChannelAgentAccessRequestController();
    const pendingCh1 = scopeCtl.request(WS_A, CH_1, AGENT_1, "since_approved");
    await scopeCtl.request(WS_A, CH_2, AGENT_1, "since_approved");
    releaseCh1(jsonRes(accessResponse(true, { id: REQ_1, channelId: CH_1 }), 201));
    expect(await pendingCh1).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect([scopeCtl.pendingRequestId(), scopeCtl.view()?.request.channelId]).toEqual([REQ_2, CH_2]);
    vi.stubGlobal("fetch", vi.fn(async () => errRes(404, "not_found", "channel or agent not found")));
    const privOutCtl = createChannelAgentAccessRequestController();
    expect([(await privOutCtl.request(WS_A, CH_2, AGENT_1, "since_approved")).state.status, privOutCtl.view()]).toEqual(["denied", null]);
  });
});
