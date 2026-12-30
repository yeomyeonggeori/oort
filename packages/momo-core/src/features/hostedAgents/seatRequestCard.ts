import type { MessageRef, PlainMessageKey } from "../../i18n/keys";
import { uuidEq, type Message } from "../../lib/api";
import { takesFinalForm } from "../../lib/koreanParticle";
import { bool, str } from "../../lib/wire";
import type { HostedSeatRequestRow, HostedSeatRequestStatus } from "./seatRequest";

// 「채널에 추가 요청」 카드(ADR-0162 증보 13 PX2 · ADR-0229 R91 · R97).
// 요청을 받으면 서버가 그 채널에 시스템 글 하나를 올리고 `props` 에 아래 다섯 칸을 싣는다.
// 판정은 `../timeline/noticeAction` 의 꼴을 따른다: 하나라도 빠지거나 꼴이 틀리면 null 이고,
// 그때 화면은 지금처럼 글로 그린다. 던지지 않는다.
//
// 서버가 결정한 카드에는 message.edited로 상태가 온다. 이전 카드의 상태는 요청한 사람만 자기 목록에서 확인한다.
// 결정 단추를 세울지는 이 모형이 정하지 않는다(결정 화면의 몫).

/** 서버 `SEAT_REQUEST_CARD_SOURCE` 그대로. */
export const HOSTED_SEAT_REQUEST_CARD_SOURCE = "server.hosted_seat_request.v1";

export interface HostedSeatRequestCard {
  seatRequestId: string;
  connectionId: string;
  agentMemberId: string;
  requestedByMemberId: string;
  hasGuests: boolean;
  settled?: Exclude<HostedSeatRequestStatus, "pending">;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function uuidField(props: unknown, key: string): string | null {
  const value = str(props, key);
  return value !== undefined && UUID.test(value) ? value : null;
}

export function hostedSeatRequestCard(
  message: { type: string; props?: Message["props"] | undefined }
): HostedSeatRequestCard | null {
  if (message.type !== "system") return null;
  const props = message.props;
  if (props?.["source"] !== HOSTED_SEAT_REQUEST_CARD_SOURCE) return null;
  const seatRequestId = uuidField(props, "seat_request_id");
  const connectionId = uuidField(props, "connection_id");
  const agentMemberId = uuidField(props, "agent_member_id");
  const requestedByMemberId = uuidField(props, "requested_by_member_id");
  const hasGuests = bool(props, "has_guests");
  if (!seatRequestId || !connectionId || !agentMemberId || !requestedByMemberId) return null;
  if (hasGuests === undefined) return null;
  const status = str(props, "status");
  const card = { seatRequestId, connectionId, agentMemberId, requestedByMemberId, hasGuests };
  return status === "approved" || status === "declined" || status === "withdrawn" || status === "cancelled"
    ? { ...card, settled: status } : card;
}

/** 화면이 명부에서 찾아 넘기는 이름. 카드 글에는 id 만 온다. */
export interface HostedSeatCardNames {
  agentName: string;
  agentHandle: string;
  requesterName: string;
}

interface HostedSeatCardRows {
  agent: { name: string; handle: string };
  requester: { labelKey: PlainMessageKey; name: string };
  callers: { labelKey: PlainMessageKey; value: MessageRef };
  /** 게스트가 있는 채널일 때만. */
  guestsKey: PlainMessageKey | null;
}

export type HostedSeatCardModel =
  | {
      viewer: "requester";
      card: HostedSeatRequestCard;
      status: HostedSeatRequestStatus;
      statusKey: PlainMessageKey;
      headline: MessageRef;
      rows: HostedSeatCardRows;
      tailKey: PlainMessageKey;
    }
  | {
      viewer: "other";
      card: HostedSeatRequestCard;
      rows: HostedSeatCardRows;
    };

export const SEAT_STATUS_KEY: Record<HostedSeatRequestStatus, PlainMessageKey> = {
  pending: "hostedAgents.entry.waiting",
  approved: "hostedAgents.entry.statusApproved",
  declined: "hostedAgents.entry.statusDeclined",
  withdrawn: "hostedAgents.entry.statusWithdrawn",
  cancelled: "hostedAgents.entry.statusCancelled",
};

/**
 * 보는 사람별 카드 모형. `ownRequests` 는 요청한 사람의 내 요청 읽기 결과다(못 읽었으면 undefined).
 * 그 줄은 요청 id 로만 짝짓는다 — 같은 채널에 거절 뒤 새 요청이 있을 수 있다. 줄이 없으면 기다리는 중.
 */
export function hostedSeatCardModel(input: {
  card: HostedSeatRequestCard;
  viewerMemberId: string | undefined;
  ownRequests: readonly HostedSeatRequestRow[] | undefined;
  names: HostedSeatCardNames;
}): HostedSeatCardModel {
  const { card, viewerMemberId, ownRequests, names } = input;
  const isRequester = uuidEq(card.requestedByMemberId, viewerMemberId);
  const rows = (initialCallers: MessageRef): HostedSeatCardRows => ({
    agent: { name: names.agentName, handle: names.agentHandle },
    requester: { labelKey: "hostedAgents.entry.requester", name: names.requesterName },
    callers: { labelKey: "hostedAgents.entry.callers", value: initialCallers },
    guestsKey: card.hasGuests ? "hostedAgents.entry.guests" : null,
  });
  if (!isRequester) {
    return {
      viewer: "other",
      card,
      rows: rows({ key: "hostedAgents.entry.initialOwner", values: { owner: names.requesterName } }),
    };
  }
  const row = ownRequests?.find((r) => uuidEq(r.seatRequestId, card.seatRequestId));
  const status = card.settled ?? row?.status ?? "pending";
  const agentJosa = takesFinalForm(names.agentName) ? "final" : "other";
  return {
    viewer: "requester",
    card,
    status,
    statusKey: SEAT_STATUS_KEY[status],
    headline: { key: "hostedAgents.entry.sent", values: { agent: names.agentName, agentJosa } },
    rows: rows({ key: "hostedAgents.entry.initialMe" }),
    tailKey: "hostedAgents.entry.decision",
  };
}
