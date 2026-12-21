import { arrayField, bool, record, str } from "../../lib/wire";
import type { HostedAgentConnection, HostedConnectionStatus } from "./model";

// 개인 바깥 연결의 채널 앉히기 요청 — 응답 해석(ADR-0162 증보 13 PX2 · ADR-0229 R91 · R97).
// 전송은 `./api`, 여기는 (status, body) 를 닫힌 결과로 옮기기만 하고 던지지 않는다.
// 404 는 「주인이 아님」 · 「요청할 수 없는 채널」을, 409 는 「이미 앉음」 · 「연결이 준비 안 됨」을
// 서버가 안정 코드 없이 합쳐 보낸다. 그래서 갈래 하나씩으로 받고 서버 문장 · 코드를 싣지 않는다.

/** openapi `listOwnHostedAgentSeatRequests` 의 status enum 그대로. */
export const HOSTED_SEAT_REQUEST_STATUSES = [
  "pending", "approved", "declined", "withdrawn", "cancelled",
] as const;
export type HostedSeatRequestStatus = (typeof HOSTED_SEAT_REQUEST_STATUSES)[number];

/** 서버가 한 번에 주는 줄의 상한(openapi `maxItems: 50`). */
export const HOSTED_SEAT_REQUESTS_MAX = 50;

/** 채널 이름 · 결정한 사람은 오지 않는다. 시각은 서버가 보낸 RFC 3339 글자 그대로. */
export interface HostedSeatRequestRow {
  seatRequestId: string;
  channelId: string;
  status: HostedSeatRequestStatus;
  requestedAt: string;
  decidedAt: string | null;
}

export type HostedSeatSendResult =
  | { kind: "sent"; seatRequestId: string; channelId: string; hasGuests?: boolean } // 201, hasGuests 는 여기만(없으면 생략)
  | { kind: "alreadyPending"; seatRequestId: string; channelId: string } // 200, 이것도 성공
  | { kind: "unavailable" } // 404
  | { kind: "conflict" } // 409
  | { kind: "invalid" } // 400
  | { kind: "failed"; status?: number }; // 그 밖의 상태 · 틀린 꼴 · 닿지 못함(status 없음)

export type HostedSeatListResult =
  | { kind: "ok"; requests: HostedSeatRequestRow[] }
  | { kind: "notFound" } // 404 — 없는 연결 · 내 연결이 아님(관리자도 같은 답)
  | { kind: "failed"; status?: number };

export type HostedSeatWithdrawResult =
  | { kind: "withdrawn"; seatRequestId: string } // 200 · 204
  | { kind: "alreadyClosed" } // 409 — 이미 결정되었거나 거둠
  | { kind: "notFound" } // 404 (닫힌 오류 코드 not_found)
  | { kind: "unsupported" } // 404 (서버 경로 미지원) · 405 · 501
  | { kind: "failed"; status?: number };

const sameId = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

function failed(status?: number): { kind: "failed"; status?: number } {
  return status === undefined ? { kind: "failed" } : { kind: "failed", status };
}

export function parseHostedSeatSend(
  status: number,
  body: unknown,
  requestedChannelId: string
): HostedSeatSendResult {
  if (status === 404) return { kind: "unavailable" };
  if (status === 409) return { kind: "conflict" };
  if (status === 400) return { kind: "invalid" };
  if (status !== 201 && status !== 200) return failed(status);
  const seatRequestId = str(body, "seatRequestId");
  const channelId = str(body, "channelId");
  const shaped = seatRequestId && channelId && str(body, "status") === "pending";
  if (!shaped || !sameId(channelId, requestedChannelId)) return failed(status);
  const created = status === 201;
  if (!created) return { kind: "alreadyPending", seatRequestId, channelId };
  const hasGuests = bool(body, "hasGuests");
  return { kind: "sent", seatRequestId, channelId, ...(hasGuests === undefined ? {} : { hasGuests }) };
}

function isSeatStatus(value: string | undefined): value is HostedSeatRequestStatus {
  return (HOSTED_SEAT_REQUEST_STATUSES as readonly (string | undefined)[]).includes(value);
}

/** 한 줄. 모르는 상태 글자 · 빠진 칸이 있으면 그 줄만 버린다. */
function toSeatRequestRow(value: unknown): HostedSeatRequestRow | null {
  const seatRequestId = str(value, "seatRequestId");
  const channelId = str(value, "channelId");
  const status = str(value, "status");
  const requestedAt = str(value, "requestedAt");
  const decided = record(value)?.decidedAt;
  if (!seatRequestId || !channelId || !requestedAt || !isSeatStatus(status)) return null;
  if (decided !== undefined && decided !== null && typeof decided !== "string") return null;
  return { seatRequestId, channelId, status, requestedAt, decidedAt: decided ?? null };
}

export function parseHostedSeatList(
  status: number,
  body: unknown,
  connectionId: string
): HostedSeatListResult {
  if (status === 404) return { kind: "notFound" };
  if (status !== 200) return failed(status);
  const echoed = str(body, "connectionId");
  const rows = arrayField(body, "seatRequests");
  if (!echoed || !sameId(echoed, connectionId) || rows === null) return failed(status);
  const requests = rows
    .map(toSeatRequestRow)
    .filter((row): row is HostedSeatRequestRow => row !== null)
    .slice(0, HOSTED_SEAT_REQUESTS_MAX);
  return { kind: "ok", requests };
}

export function parseHostedSeatWithdraw(
  status: number,
  body: unknown,
  requestedSeatRequestId: string
): HostedSeatWithdrawResult {
  if (status === 405 || status === 501) return { kind: "unsupported" };
  if (status === 404) {
    const err = record(record(body)?.error);
    return str(err, "code") === "not_found" ? { kind: "notFound" } : { kind: "unsupported" };
  }
  if (status === 409) return { kind: "alreadyClosed" };
  if (status === 204) return { kind: "withdrawn", seatRequestId: requestedSeatRequestId };
  if (status === 200) {
    const seatRequestId = str(body, "seatRequestId") ?? requestedSeatRequestId;
    const wireStatus = str(body, "status");
    if (
      !sameId(seatRequestId, requestedSeatRequestId) ||
      (wireStatus !== undefined && wireStatus !== "withdrawn")
    ) {
      return failed(status);
    }
    return { kind: "withdrawn", seatRequestId };
  }
  return failed(status);
}

// 내 에이전트 → 연결: 명부에는 연결 id 가 없어 보내기 전에 연결 목록에서 찾는다.
// 서버는 `detected` · `active` 인 연결의 요청만 받는다.
const SEAT_READY: readonly HostedConnectionStatus[] = ["detected", "active"];

export function canRequestHostedSeat(connection: HostedAgentConnection): boolean {
  return SEAT_READY.includes(connection.status);
}

/** 같은 에이전트에 연결이 여럿이면 보낼 수 있는 쪽을 먼저, 그다음 목록 순서. */
export function hostedConnectionForAgent(
  connections: readonly HostedAgentConnection[],
  agentMemberId: string
): HostedAgentConnection | null {
  const matches = connections.filter((c) => sameId(c.agentMemberId, agentMemberId));
  return matches.find(canRequestHostedSeat) ?? matches[0] ?? null;
}
