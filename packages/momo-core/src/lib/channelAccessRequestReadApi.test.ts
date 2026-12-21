import { afterEach, describe, expect, it, vi } from "vitest";
import { createChannelAccessRequestReader, isOutOfChannelAccessRequest, redactChannelAccessRequestView } from "../features/channels/accessRequestRead";
import { installCoreHost, resetCoreHost, type SessionPort } from "../runtime/host";
import { ApiError, CHANNEL_ACCESS_REQUEST_EXECUTION_PLACES, CHANNEL_ACCESS_REQUEST_READ_TIERS, CHANNEL_ACCESS_REQUEST_STATUSES, channelAccessRequestViewFromWire, getChannelAccessRequest, listAgentOwnerNotifications, type ChannelAccessRequestView } from "./api";
import { nextSessionEpoch } from "./sessionStamp";
import { WireShapeError } from "./wire";

const WS_A = "00000000-0000-7000-8000-0000000000a1", WS_B = "00000000-0000-7000-8000-0000000000b1";
const REQ_1 = "00000000-0000-7000-8000-000000000101", REQ_2 = "00000000-0000-7000-8000-000000000102";
const AGENT_1 = "00000000-0000-7000-8000-000000000201", OWNER = "00000000-0000-7000-8000-000000000301";
const ADMIN = "00000000-0000-7000-8000-000000000302", OTHER = "00000000-0000-7000-8000-000000000303";
const CH_1 = "00000000-0000-7000-8000-000000000401", MSG_1 = "00000000-0000-7000-8000-000000000501", GRANT_1 = "00000000-0000-7000-8000-000000000601";
const REDACTED_KEYS = ["channelId", "channelName", "cardMessageId", "body", "messageBody"] as const;

const base = (overrides: Record<string, unknown> = {}) => ({
  id: REQ_1, workspaceId: WS_A, agentMemberId: AGENT_1, agentDisplayName: "코드봇", agentHandle: "codebot",
  ownerMemberId: OWNER, ownerDisplayName: "담당자", executionPlace: "shared_runner", requestedTier: "history",
  ownerIsChannelMember: false, requesterKind: "human", requestedByMemberId: OWNER, status: "pending",
  decidedByMemberId: null, decidedAtMs: null, approvedGrantId: null, decidedAsFallback: false, createdAtMs: 1734700000000, ...overrides,
});
const inChannelBody = (overrides: Record<string, unknown> = {}) => ({ request: { ...base(), decisionMode: "in_channel", channelId: CH_1, channelName: "비공개-개발방", cardMessageId: MSG_1, ...overrides } });
const fallbackBody = (overrides: Record<string, unknown> = {}) => ({ request: { ...base(), decisionMode: "out_of_channel_fallback", ...overrides } });
const jsonRes = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setupHost(initialMemberId = ADMIN, initialWorkspaceId = WS_A, kind: "human" | "agent" = "human") {
  let token: string | null = "at-1", refresh: string | null = "rt-1";
  let member: { id: string; workspaceId: string; kind: "human" | "agent"; handle: string; displayName: string } | null = { id: initialMemberId, workspaceId: initialWorkspaceId, kind, handle: "u1", displayName: "관리자" };
  const session: SessionPort = {
    getAccessToken: () => token, getRefreshToken: () => refresh,
    getPersistedSession: () => member ? ({ refreshToken: refresh ?? "", realtimeWebSocketUrl: "wss://oort.test/ws", member } as never) : null,
    applyLogin: () => {}, applyRotation: () => {}, markAuthExpired: () => {},
    clearSession: () => { token = null; refresh = null; member = null; nextSessionEpoch(); },
  };
  installCoreHost({ apiBase: () => "https://oort.test", absoluteApiBase: () => "https://oort.test", buildMode: () => "test", session });
  return { switchAccount(nextId: string, nextWs = WS_A) { token = "at-2"; refresh = "rt-2"; member = { id: nextId, workspaceId: nextWs, kind: "human", handle: "u2", displayName: "다른계정" }; nextSessionEpoch(); } };
}

afterEach(() => { vi.unstubAllGlobals(); resetCoreHost(); });

describe("getChannelAccessRequest (#7890)", () => {
  it("reads target, owner, executionPlace, requestedTier, ownerIsChannelMember, requester and distinguishes pending/approved/declined while keeping listAgentOwnerNotifications intact", async () => {
    setupHost();
    const seen: Array<{ url: string; method: string; cache?: RequestCache }> = [];
    vi.stubGlobal("fetch", vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({ url: String(input), method: init?.method ?? "GET", cache: init?.cache });
      return String(input).includes("agent-owner-notifications") ? jsonRes({ notifications: [] }) : jsonRes(inChannelBody());
    }));
    const req = await getChannelAccessRequest(WS_A.toUpperCase(), REQ_1.toUpperCase());
    expect(seen[0]).toEqual({ url: `https://oort.test/v1/workspaces/${WS_A}/channel-access-requests/${REQ_1}`, method: "GET", cache: "no-store" });
    expect(req).toMatchObject({
      id: REQ_1, workspaceId: WS_A, agentMemberId: AGENT_1, agentDisplayName: "코드봇", agentHandle: "codebot",
      ownerMemberId: OWNER, ownerDisplayName: "담당자", executionPlace: "shared_runner", requestedTier: "history",
      ownerIsChannelMember: false, requesterKind: "human", requestedByMemberId: OWNER, status: "pending", decisionMode: "in_channel",
      channelId: CH_1, channelName: "비공개-개발방", cardMessageId: MSG_1,
    });
    expect(await listAgentOwnerNotifications(WS_A)).toEqual([]);
    for (const place of CHANNEL_ACCESS_REQUEST_EXECUTION_PLACES) expect(channelAccessRequestViewFromWire(fallbackBody({ executionPlace: place })).executionPlace).toBe(place);
    for (const tier of CHANNEL_ACCESS_REQUEST_READ_TIERS) expect(channelAccessRequestViewFromWire(fallbackBody({ requestedTier: tier })).requestedTier).toBe(tier);
    const approved = channelAccessRequestViewFromWire(fallbackBody({ status: "approved", requesterKind: "agent", requestedByMemberId: AGENT_1, ownerMemberId: null, ownerDisplayName: null, ownerIsChannelMember: false, decidedByMemberId: ADMIN, decidedAtMs: 1734700001000, approvedGrantId: GRANT_1, decidedAsFallback: true }));
    const declined = channelAccessRequestViewFromWire(inChannelBody({ status: "declined", decidedByMemberId: ADMIN, decidedAtMs: 1734700002000, approvedGrantId: null, decidedAsFallback: false }));
    expect([req.status, approved.status, declined.status]).toEqual([...CHANNEL_ACCESS_REQUEST_STATUSES]);
    expect(approved).toMatchObject({ ownerMemberId: null, ownerDisplayName: null, requesterKind: "agent", approvedGrantId: GRANT_1, decidedAsFallback: true });
    expect(declined).toMatchObject({ status: "declined", decidedByMemberId: ADMIN, approvedGrantId: null });
    for (const bad of [
      fallbackBody({ executionPlace: "unknown_place" }), fallbackBody({ requestedTier: "mention_thread" }), fallbackBody({ requesterKind: "system" }),
      fallbackBody({ status: "expired" }), fallbackBody({ status: "pending", approvedGrantId: GRANT_1 }), fallbackBody({ status: "approved", approvedGrantId: null }),
      fallbackBody({ status: "declined", approvedGrantId: GRANT_1 }), fallbackBody({ ownerMemberId: null, ownerDisplayName: null, ownerIsChannelMember: true }),
    ]) expect(() => channelAccessRequestViewFromWire(bad)).toThrow(WireShapeError);
    setupHost(AGENT_1, WS_A, "agent");
    await expect(getChannelAccessRequest(WS_A, REQ_1)).rejects.toThrow(RangeError);
  });

  it("splits in_channel vs out_of_channel_fallback, keeps channel name/id/body absent without prior-response or roster backfill, and fails if redaction is removed", async () => {
    setupHost();
    const responses = [jsonRes(inChannelBody({ body: "비공개-본문", messageBody: "비밀-내용", privateChannelNames: ["숨김방"], guestHandles: ["g1"], archived: true })), jsonRes(fallbackBody())];
    let idx = 0;
    vi.stubGlobal("fetch", vi.fn(async () => responses[idx++]));
    const reader = createChannelAccessRequestReader();
    await reader.read(WS_A, REQ_1);
    const first = reader.request();
    expect(first && !isOutOfChannelAccessRequest(first) ? [first.channelId, first.channelName, first.cardMessageId] : null).toEqual([CH_1, "비공개-개발방", MSG_1]);
    expect("body" in (first as object) || "messageBody" in (first as object) || "archived" in (first as object)).toBe(false);
    await reader.read(WS_A, REQ_1);
    const second = reader.request();
    expect(second !== null && isOutOfChannelAccessRequest(second)).toBe(true);
    for (const key of REDACTED_KEYS) expect(key in (second as object)).toBe(false);
    for (const leaked of [
      fallbackBody({ channelId: CH_1 }), fallbackBody({ channelName: "비공개-개발방" }), fallbackBody({ cardMessageId: MSG_1 }),
      fallbackBody({ body: "비밀-본문" }), fallbackBody({ messageBody: "비밀-본문" }), inChannelBody({ channelId: undefined }), inChannelBody({ channelName: "" }),
    ]) expect(() => channelAccessRequestViewFromWire(leaked)).toThrow(WireShapeError);
    const redacted = redactChannelAccessRequestView({ ...fallbackBody().request, channelId: CH_1, channelName: "유출방", cardMessageId: MSG_1, body: "유출본문", messageBody: "유출본문" } as unknown as ChannelAccessRequestView);
    for (const key of REDACTED_KEYS) expect(key in (redacted as object)).toBe(false);
    expect(() => channelAccessRequestViewFromWire(fallbackBody({ workspaceId: WS_B }), { workspaceId: WS_A, requestId: REQ_1 })).toThrow(WireShapeError);
    expect(() => channelAccessRequestViewFromWire(fallbackBody({ id: REQ_2 }), { workspaceId: WS_A, requestId: REQ_1 })).toThrow(WireShapeError);
  });

  it("hides prior response after revocation denial, blocks earlier slow 200 and follow-up 500, and clears on account or scope switch", async () => {
    const host = setupHost(ADMIN, WS_A);
    let call = 0, releaseSlow!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => (++call === 1 ? Promise.resolve(jsonRes(inChannelBody())) : call === 2 ? new Promise<Response>((r) => { releaseSlow = r; }) : call === 3 ? Promise.resolve(jsonRes({ code: "forbidden", message: "channel approval authority required" }, 403)) : Promise.resolve(jsonRes({ code: "internal", message: "temp" }, 500)))));
    const reader = createChannelAccessRequestReader();
    await reader.read(WS_A, REQ_1);
    expect(reader.request()?.decisionMode).toBe("in_channel");
    const slowBeforeRevoke = reader.read(WS_A, REQ_1);
    const revoked = await reader.read(WS_A, REQ_1);
    expect([revoked.state.status, revoked.state.error instanceof ApiError, reader.request()]).toEqual(["denied", true, null]);
    releaseSlow(jsonRes(inChannelBody()));
    expect(await slowBeforeRevoke).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect(await reader.read(WS_A, REQ_1)).toMatchObject({ applied: false, discardReason: "denied_lock" });
    expect([reader.request(), call]).toEqual([null, 4]);

    const switchReleases: Array<(res: Response) => void> = [];
    const switchReader = createChannelAccessRequestReader();
    vi.stubGlobal("fetch", vi.fn(async () => jsonRes(inChannelBody())));
    await switchReader.read(WS_A, REQ_1);
    vi.stubGlobal("fetch", vi.fn(() => new Promise<Response>((r) => { switchReleases.push(r); })));
    const pendingDirect = getChannelAccessRequest(WS_A, REQ_1), pendingReader = switchReader.read(WS_A, REQ_1);
    host.switchAccount(OTHER, WS_B);
    expect(switchReader.request()).toBeNull();
    for (const release of switchReleases) release(jsonRes(inChannelBody()));
    await expect(pendingDirect).rejects.toMatchObject({ name: "AbortError" });
    expect(await pendingReader).toMatchObject({ applied: false, discardReason: "session_mismatch" });
    expect(switchReader.request()).toBeNull();

    let scopeCalls = 0, releaseReq1!: (res: Response) => void;
    vi.stubGlobal("fetch", vi.fn(() => (++scopeCalls === 1 ? new Promise<Response>((r) => { releaseReq1 = r; }) : Promise.resolve(jsonRes(fallbackBody({ id: REQ_2 }))))));
    const scopeReader = createChannelAccessRequestReader();
    const pendingReq1 = scopeReader.read(WS_A, REQ_1);
    await scopeReader.read(WS_A, REQ_2);
    releaseReq1(jsonRes(inChannelBody({ id: REQ_1 })));
    expect(await pendingReq1).toMatchObject({ applied: false, discardReason: "scope_mismatch" });
    expect(scopeReader.request()?.id).toBe(REQ_2);
  });

  it("matches OpenAPI visibility boundaries for guests (403), private channels (404 vs fallback), archived channels, and reading the same request twice", async () => {
    setupHost();
    let count = 0;
    const queue = [
      jsonRes({ code: "forbidden", message: "channel approval authority required" }, 403),
      jsonRes({ code: "not_found", message: "channel access request not found" }, 404),
      jsonRes(fallbackBody({ status: "pending", archived: true, body: "보관방-본문" })),
      jsonRes(fallbackBody({ status: "approved", decidedByMemberId: ADMIN, decidedAtMs: 1734700003000, approvedGrantId: GRANT_1, decidedAsFallback: true })),
    ];
    vi.stubGlobal("fetch", vi.fn(async () => queue[count++]));
    const guestReader = createChannelAccessRequestReader(), privateReader = createChannelAccessRequestReader(), archivedReader = createChannelAccessRequestReader();
    expect((await guestReader.read(WS_A, REQ_1)).state).toMatchObject({ status: "denied", deniedStatus: 403 });
    expect((await privateReader.read(WS_A, REQ_1)).state).toMatchObject({ status: "denied", deniedStatus: 404 });
    expect([guestReader.request(), privateReader.request()]).toEqual([null, null]);
    await archivedReader.read(WS_A, REQ_1);
    expect([archivedReader.request(), archivedReader.getState().status]).toEqual([null, "error"]);
    await archivedReader.read(WS_A, REQ_1);
    const sameReqSecond = archivedReader.request();
    expect(sameReqSecond).toMatchObject({ id: REQ_1, status: "approved", decisionMode: "out_of_channel_fallback", decidedAsFallback: true });
    for (const key of REDACTED_KEYS) expect(key in (sameReqSecond as object)).toBe(false);
    expect(count).toBe(4);
  });
});
