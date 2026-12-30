import { parseInboxPage } from "../inbox/serverInbox";
import { listWorkWaiting } from "../projects/api";
import { afterEach, describe, expect, it, vi } from "vitest";
import { coreHost, installCoreHost, resetCoreHost } from "../../runtime/host";
import {
  decideHostedAgentSeat,
  hostedConnectionsQueryKey,
  hostedSeatRequestsQueryKey,
  listOwnHostedAgentSeatRequests,
  requestHostedAgentSeat,
  withdrawHostedAgentSeatRequest,
} from "./api";
import type { HostedAgentConnection, HostedConnectionStatus } from "./model";
import { canRequestHostedSeat, hostedConnectionForAgent } from "./seatRequest";

// 계약: 엔진 트랙 docs/api/openapi.yaml, 커밋 56bdeaa1d —
// `listOwnHostedAgentSeatRequests` · `requestHostedAgentSeat`(6207줄 근처),
// `HostedSeatRequestResponse`(26621줄 근처). 화면 트랙에는 이 계약이 없다.
const CONN = "00000000-0000-4000-8000-0000000000c1";
const CHANNEL = "00000000-0000-4000-8000-0000000000a1";
const SEAT = "00000000-0000-4000-8000-0000000000b1";
const SEAT_URL = `https://api.test/v1/workspaces/ws/hosted-agent-connections/${CONN}/seat-requests`;
const pending = { seatRequestId: SEAT, channelId: CHANNEL, status: "pending" };

function serve(status: number, body: unknown) {
  installCoreHost({ ...coreHost(), apiBase: () => "https://api.test", buildMode: () => "test" });
  const fetch = vi.fn(async () => new Response(JSON.stringify(body), { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

const send = () => requestHostedAgentSeat("ws", CONN, CHANNEL);
const list = () => listOwnHostedAgentSeatRequests("ws", CONN);

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetCoreHost();
});

describe("requestHostedAgentSeat", () => {
  it("posts only {channelId} with no-store and logs nothing", async () => {
    const logs = (["log", "info", "debug", "warn", "error"] as const).map((key) =>
      vi.spyOn(console, key).mockImplementation(() => {}));
    const fetch = serve(201, { ...pending, hasGuests: true });
    expect(await send()).toEqual({ kind: "sent", seatRequestId: SEAT, channelId: CHANNEL, hasGuests: true });
    const [url, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe(SEAT_URL);
    expect(init).toMatchObject({ method: "POST", cache: "no-store" });
    expect(JSON.parse(String(init.body))).toEqual({ channelId: CHANNEL });
    for (const log of logs) expect(log).not.toHaveBeenCalled();
  });

  it("201 is a new request and 200 the pending one; only 201 carries hasGuests", async () => {
    serve(201, { ...pending, hasGuests: false });
    expect(await send()).toEqual({ kind: "sent", seatRequestId: SEAT, channelId: CHANNEL, hasGuests: false });
    serve(201, pending);
    expect(await send()).toEqual({ kind: "sent", seatRequestId: SEAT, channelId: CHANNEL });
    serve(200, { ...pending, hasGuests: true });
    expect(await send()).toEqual({ kind: "alreadyPending", seatRequestId: SEAT, channelId: CHANNEL });
  });

  it("folds 404 and 409 into one branch each without server text or code", async () => {
    const refusal = (message: string, code: string) => ({ error: { message, code } });
    for (const [status, kind] of [[404, "unavailable"], [409, "conflict"], [400, "invalid"]] as const) {
      serve(status, refusal("the connection is already seated in this channel", "sentinel"));
      const first = await send();
      serve(status, refusal("the connection is not detected or active", "other"));
      expect(await send()).toEqual(first);
      expect(first).toEqual({ kind });
    }
  });

  it("never throws: other statuses, wrong shapes and an unreachable server fail closed", async () => {
    serve(500, { error: { message: "sentinel" } });
    expect(await send()).toEqual({ kind: "failed", status: 500 });
    serve(403, { error: { message: "sentinel", code: "sentinel" } });
    expect(await send()).toEqual({ kind: "failed", status: 403 });
    serve(201, { ...pending, status: "approved" });
    expect(await send()).toEqual({ kind: "failed", status: 201 });
    serve(200, { ...pending, channelId: "00000000-0000-4000-8000-0000000000a2" });
    expect(await send()).toEqual({ kind: "failed", status: 200 });
    serve(201, pending).mockRejectedValue(new TypeError("offline"));
    expect(await send()).toEqual({ kind: "failed" });
  });

  it("401 rotates once and resends with the new token; no refresh token ends the session", async () => {
    const s = { access: "old", refresh: "r1", expired: 0 };
    const session = { ...coreHost().session, getAccessToken: () => s.access, getRefreshToken: () => s.refresh,
      applyRotation: (a: string, r: string) => Object.assign(s, { access: a, refresh: r }), markAuthExpired: () => void s.expired++ };
    const fetch = serve(401, {});
    installCoreHost({ ...coreHost(), session });
    fetch.mockResolvedValueOnce(new Response("{}", { status: 401 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ accessToken: "new", refreshToken: "r2" })));
    fetch.mockResolvedValueOnce(new Response(JSON.stringify(pending), { status: 201 }));
    expect(await send()).toMatchObject({ kind: "sent" });
    expect(new Headers((fetch.mock.calls[2] as unknown as [string, RequestInit])[1].headers).get("Authorization")).toBe("Bearer new");
    s.refresh = "";
    expect(await send()).toEqual({ kind: "failed", status: 401 });
    expect(s.expired).toBe(1);
  });
});

describe("listOwnHostedAgentSeatRequests", () => {
  const row = (status: string, decidedAt: string | null = null) => ({
    seatRequestId: SEAT, channelId: CHANNEL, status, requestedAt: "2026-12-13T01:00:00.000Z", decidedAt,
  });

  it("reads all five statuses with no-store and drops only unknown status words", async () => {
    const at = "2026-12-13T02:00:00.000Z";
    const known = [row("pending"), row("approved", at), row("declined", at), row("withdrawn", at), row("cancelled", at)];
    const fetch = serve(200, { connectionId: CONN, seatRequests: [known[0], row("expired", at), ...known.slice(1)] });
    expect(await list()).toEqual({ kind: "ok", requests: known });
    expect(fetch.mock.calls[0]).toMatchObject([SEAT_URL, { method: "GET", cache: "no-store" }]);
  });

  it("reads an empty list, keeps at most 50 rows and answers 404 as notFound", async () => {
    serve(200, { connectionId: CONN, seatRequests: [] });
    expect(await list()).toEqual({ kind: "ok", requests: [] });
    serve(200, { connectionId: CONN, seatRequests: Array.from({ length: 51 }, () => row("pending")) });
    expect(await list()).toMatchObject({ kind: "ok", requests: { length: 50 } });
    serve(404, { error: { message: "sentinel" } });
    expect(await list()).toEqual({ kind: "notFound" });
    serve(200, { connectionId: "00000000-0000-4000-8000-0000000000c2", seatRequests: [] });
    expect(await list()).toEqual({ kind: "failed", status: 200 });
    serve(200, { connectionId: CONN });
    expect(await list()).toEqual({ kind: "failed", status: 200 });
  });
});

describe("agent to connection", () => {
  const conn = (id: string, agentMemberId: string, status: HostedConnectionStatus) =>
    ({ id, agentMemberId, status } as HostedAgentConnection);

  it.each<[HostedConnectionStatus, boolean]>([
    ["pairing_pending", false], ["detected", true], ["active", true],
    ["expired", false], ["cleanup_pending", false], ["disconnected", false],
  ])("status %s can request a seat: %s", (status, ready) => {
    expect(canRequestHostedSeat(conn("c", "a", status))).toBe(ready);
  });

  it("finds the agent's connection case-insensitively, preferring a ready one, else null", () => {
    const rows = [conn("other", "B", "active"), conn("old", "A", "expired"), conn("live", "A", "active")];
    expect(hostedConnectionForAgent(rows, "a")?.id).toBe("live");
    expect(hostedConnectionForAgent(rows.slice(0, 2), "a")?.id).toBe("old");
    expect(hostedConnectionForAgent(rows, "c")).toBeNull();
  });

  it("keeps the connection list key equal to the clients' literal key", () => {
    expect(hostedConnectionsQueryKey("ws")).toEqual(["hosted-agents", "connections", "ws"]);
    expect(hostedSeatRequestsQueryKey("ws", "m1", CONN)).toEqual(["hosted-agents", "seat-requests", "ws", "m1", CONN]);
    expect(hostedSeatRequestsQueryKey("ws", "m1", CONN)).not.toEqual(hostedSeatRequestsQueryKey("ws", "m2", CONN));
  });
});

describe("withdrawHostedAgentSeatRequest", () => {
  const WITHDRAW_URL = `${SEAT_URL}/${SEAT}/withdraw`;
  const withdraw = () => withdrawHostedAgentSeatRequest("ws", CONN, SEAT);

  it("posts withdraw with no-store and returns withdrawn on 200/204", async () => {
    const fetch = serve(200, { seatRequestId: SEAT, status: "withdrawn" });
    expect(await withdraw()).toEqual({ kind: "withdrawn", seatRequestId: SEAT });
    expect(fetch.mock.calls[0]).toMatchObject([WITHDRAW_URL, { method: "POST", cache: "no-store" }]);

    installCoreHost({ ...coreHost(), apiBase: () => "https://api.test", buildMode: () => "test" });
    vi.stubGlobal("fetch", vi.fn(async () => new Response(null, { status: 204 })));
    expect(await withdraw()).toEqual({ kind: "withdrawn", seatRequestId: SEAT });
  });

  it("classifies missing server route as unsupported, closed not_found, conflict, and failures", async () => {
    serve(404, {});
    expect(await withdraw()).toEqual({ kind: "unsupported" });
    serve(405, {});
    expect(await withdraw()).toEqual({ kind: "unsupported" });
    serve(501, {});
    expect(await withdraw()).toEqual({ kind: "unsupported" });
    serve(404, { error: { code: "not_found" } });
    expect(await withdraw()).toEqual({ kind: "notFound" });
    serve(409, { error: { code: "already_decided" } });
    expect(await withdraw()).toEqual({ kind: "alreadyClosed" });
    serve(500, {});
    expect(await withdraw()).toEqual({ kind: "failed", status: 500 });
  });
});

const SEAT_ID = "00000000-0000-4000-8000-000000000501";
const seat = {
  kind: "hosted_seat_request", seatRequestId: SEAT_ID, requestedAt: "2026-12-16T03:00:00.123456Z",
  requester: { memberId: "00000000-0000-4000-8000-000000000502", displayName: "요청자", handle: "member" },
  agent: { memberId: "00000000-0000-4000-8000-000000000503", displayName: "도우미", handle: "helper",
    classification: "personal", executionPlace: "external_connection", verifiedBrandBadge: null },
  channel: { id: "00000000-0000-4000-8000-000000000504", name: "출시", kind: "private", hasGuests: true, isConfidential: true },
  effectiveScopes: ["agent:inbox:read", "agent:port:connect", "messages:read", "messages:write"],
  effectiveReadTier: "mention_thread", effectiveReadGrantId: null, effectiveReadApprovedAtMs: null,
  canWriteMessages: true, canReportRuns: false, canReceiveInbox: true, canClaimJobs: false,
  canProposeWorkspaceActions: false, callableAudience: "owner_only",
};

describe("hosted seat decisions", () => {
  const read = (patch = {}) => parseInboxPage({ items: [], hostedSeatRequestsPending: [{ ...seat, ...patch }] })!.hostedSeatRequestsPending![0]!;
  it("only keeps server requests and reads the independent continuation once", async () => {
    const fetch = serve(200, { items: [], hostedSeatRequestsPending: [seat, {...seat, seatRequestId: SEAT}] });
    fetch.mockResolvedValueOnce(new Response(JSON.stringify({
      items: [], hostedSeatRequestsPending: [seat], hostedSeatRequestsNextCursor: "next+", todoCount: 2,
    })));
    expect((await listWorkWaiting("ws", "viewer")).seats?.map(r => r.seatRequestId)).toEqual([SEAT_ID, SEAT]);
    expect(fetch.mock.calls.at(-1)).toEqual(expect.arrayContaining([expect.stringContaining("seatRequestsCursor=next%2B")]));
    expect((await listWorkWaiting("ws", seat.requester.memberId)).seats).toEqual([]);
    expect(read({ kind: "future" })).toBeUndefined();
    expect(read({ effectiveReadTier: "none", effectiveScopes: ["agent:port:connect"],
      canWriteMessages: false, canReceiveInbox: false }).read?.key).toBe("hostedAgents.seat.none");
    expect(read().read?.key).toBe("hostedAgents.seat.thread");
    expect(read({effectiveReadTier: "history", effectiveReadGrantId: CHANNEL, effectiveReadApprovedAtMs: 100}).read?.key).toBe("hostedAgents.seat.history");
  });
  it.each([{ callableAudience: "everyone" }, { effectiveReadTier: "other" }, { effectiveReadTier: "history" },
    { canClaimJobs: true }, { effectiveScopes: [...seat.effectiveScopes, "other"] }, { agent: {...seat.agent, classification: "team"} },
    { channel: {...seat.channel, hasGuests: null} }])("cannot approve unverified permissions %j", async patch => {
    const fetch = serve(200, {});
    expect(read(patch).read).toBeNull();
    expect(await decideHostedAgentSeat("ws", read(patch), true)).toBe("hostedAgents.seat.unknown");
    expect(fetch).not.toHaveBeenCalled();
  });
  it.each([true, false])("sends only approve=%s, verifies id and direction", async approve => {
    const fetch = serve(200, {seatRequestId: SEAT_ID, status: approve ? "approved" : "declined"});
    expect(await decideHostedAgentSeat("ws", read(), approve)).toBe(approve ? "hostedAgents.entry.statusApproved" : "hostedAgents.entry.statusDeclined");
    expect(fetch).toHaveBeenCalledWith(`https://api.test/v1/workspaces/ws/hosted-seat-requests/${SEAT_ID}/decision`,
      expect.objectContaining({method: "POST", body: JSON.stringify({approve}), cache: "no-store"}));
    expect(await decideHostedAgentSeat("ws", read(), !approve)).toBe("hostedAgents.seat.uncertain");
    expect(await decideHostedAgentSeat("ws", read({seatRequestId: SEAT}), approve)).toBe("hostedAgents.seat.uncertain");
  });
  it("never reports success without a response", async () => {
    const fetch = serve(200, null);
    fetch.mockRejectedValueOnce(new TypeError("offline"));
    expect(await decideHostedAgentSeat("ws", read(), true)).toBe("hostedAgents.seat.uncertain");
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await decideHostedAgentSeat("ws", read(), true)).toBe("hostedAgents.seat.uncertain");
  });
});
