import { describe, expect, it } from "vitest";
import type { HostedSeatRequestRow, HostedSeatRequestStatus } from "./seatRequest";
import { hostedSeatCardModel, hostedSeatRequestCard, type HostedSeatRequestCard } from "./seatRequestCard";

// 계약: 엔진 트랙 server-rust/bins/momo-server/src/routes/hosted_agent_connections.rs, 커밋 56bdeaa1d —
// `SEAT_REQUEST_CARD_SOURCE`(1516줄)와 `request_seat` 의 카드 props(1578 ~ 1585줄). 글자 그대로 적는다
// (상수를 가져다 쓰면 상수를 바꿔도 이 시험이 초록이다).
const SEAT = "00000000-0000-4000-8000-0000000000b1";
const CONN = "00000000-0000-4000-8000-0000000000c1";
const AGENT = "00000000-0000-4000-8000-0000000000d1";
const ME = "00000000-0000-4000-8000-0000000000e1";
const OTHER = "00000000-0000-4000-8000-0000000000e2";

function serverCard(overrides: Record<string, unknown> = {}, type = "system") {
  return {
    type,
    props: {
      source: "server.hosted_seat_request.v1",
      seat_request_id: SEAT,
      connection_id: CONN,
      agent_member_id: AGENT,
      requested_by_member_id: ME,
      has_guests: false,
      ...overrides,
    },
  } as Parameters<typeof hostedSeatRequestCard>[0];
}

const card = hostedSeatRequestCard(serverCard()) as HostedSeatRequestCard;
const names = { agentName: "도우미", agentHandle: "helper", requesterName: "사용자" };
const row = (status: HostedSeatRequestStatus, seatRequestId = SEAT): HostedSeatRequestRow => ({
  seatRequestId,
  channelId: "00000000-0000-4000-8000-0000000000a1",
  status,
  requestedAt: "2026-12-13T00:00:00Z",
  decidedAt: null,
});

describe("hostedSeatRequestCard", () => {
  it("reads the five server fields of a system message from this source", () => {
    expect(hostedSeatRequestCard(serverCard({ has_guests: true }))).toEqual({
      seatRequestId: SEAT,
      connectionId: CONN,
      agentMemberId: AGENT,
      requestedByMemberId: ME,
      hasGuests: true,
    });
  });

  it("falls back to a plain message without throwing", () => {
    expect(hostedSeatRequestCard(serverCard({ source: "server.hosted_agent.notice.v1" }))).toBeNull();
    expect(hostedSeatRequestCard(serverCard({}, "text"))).toBeNull();
    expect(hostedSeatRequestCard({ type: "system", props: undefined } as never)).toBeNull();
    for (const key of ["seat_request_id", "connection_id", "agent_member_id", "requested_by_member_id", "has_guests"]) {
      expect(hostedSeatRequestCard(serverCard({ [key]: undefined })), key).toBeNull();
    }
    expect(hostedSeatRequestCard(serverCard({ seat_request_id: "" }))).toBeNull();
    expect(hostedSeatRequestCard(serverCard({ agent_member_id: "not-a-uuid" }))).toBeNull();
    expect(hostedSeatRequestCard(serverCard({ requested_by_member_id: 7 }))).toBeNull();
    expect(hostedSeatRequestCard(serverCard({ has_guests: "true" }))).toBeNull();
  });
});

describe("hostedSeatCardModel", () => {
  const requester = (ownRequests: readonly HostedSeatRequestRow[] | undefined, viewer = ME) =>
    hostedSeatCardModel({ card, viewerMemberId: viewer, ownRequests, names });

  it.each([
    ["pending", "hostedAgents.entry.waiting"],
    ["approved", "hostedAgents.entry.statusApproved"],
    ["declined", "hostedAgents.entry.statusDeclined"],
    ["withdrawn", "hostedAgents.entry.statusWithdrawn"],
    ["cancelled", "hostedAgents.entry.statusCancelled"],
  ] as const)("the requester reads %s from the own request with this id", (status, statusKey) => {
    const model = requester([row("pending", "00000000-0000-4000-8000-0000000000b2"), row(status)]);
    expect(model).toMatchObject({ viewer: "requester", status, statusKey });
  });

  it("the requester sees waiting before the own request row arrives, and matches ids in any case", () => {
    for (const rows of [undefined, [], [row("declined", "00000000-0000-4000-8000-0000000000b2")]]) {
      expect(requester(rows)).toMatchObject({ status: "pending", statusKey: "hostedAgents.entry.waiting" });
    }
    expect(requester([row("approved", SEAT.toUpperCase())], ME.toUpperCase())).toMatchObject({ status: "approved" });
  });

  it("the requester's rows say 「only me」 and the tail says they cannot approve it", () => {
    const model = requester(undefined);
    expect(model).toEqual({
      viewer: "requester",
      card,
      status: "pending",
      statusKey: "hostedAgents.entry.waiting",
      headline: { key: "hostedAgents.entry.sent", values: { agent: "도우미", agentJosa: "other" } },
      rows: {
        agent: { name: "도우미", handle: "helper" },
        requester: { labelKey: "hostedAgents.entry.requester", name: "사용자" },
        callers: { labelKey: "hostedAgents.entry.callers", value: { key: "hostedAgents.entry.initialMe" } },
        guestsKey: null,
      },
      tailKey: "hostedAgents.entry.decision",
    });
  });

  it("anyone else gets no status, whatever the own request list says", () => {
    for (const viewer of [OTHER, undefined]) {
      const model = hostedSeatCardModel({ card, viewerMemberId: viewer, ownRequests: [row("approved")], names });
      expect(model.viewer).toBe("other");
      expect(model).not.toHaveProperty("status");
      expect(model).not.toHaveProperty("statusKey");
      expect(model.rows.callers.value).toEqual({ key: "hostedAgents.entry.initialOwner", values: { owner: "사용자" } });
    }
  });

  it("shows the guests line only on a channel with guests", () => {
    const guests = hostedSeatRequestCard(serverCard({ has_guests: true })) as HostedSeatRequestCard;
    const model = hostedSeatCardModel({ card: guests, viewerMemberId: OTHER, ownRequests: undefined, names });
    expect(model.rows.guestsKey).toBe("hostedAgents.entry.guests");
    expect(requester(undefined).rows.guestsKey).toBeNull();
  });
});
