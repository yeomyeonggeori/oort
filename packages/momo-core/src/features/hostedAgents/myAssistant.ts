import type { LocaleService } from "../../i18n/context";
import type { PlainMessageKey } from "../../i18n/keys";
import { uuidEq, type RosterMember } from "../../lib/api";
import { isAssistantMember } from "./assistantMember";
import { hostedAgentSignature, mayBeMyAgent } from "./detect";
import { hostedConnectionListRow } from "./listRow";
import { hostedConnectionMethod, isHostedTerminal, type HostedAgentConnection } from "./model";
import { hostedOauthCodeLapsed } from "./oauthWizard";

// =============================================================================
// 내가 이 공간에 데려온 비서가 지금 어디에 있나 (#8092). 뮤즈는 초대로, 닷츠는 로그인으로 들어온다. 「개인 비서」 목록 · 채널의 「다른 곳에서 쓰는
// 에이전트」 · 연결 안내가 이 판정을 함께 읽어, 같은 비서를 자리마다 다르게 말하지 않는다.
// =============================================================================

/**
 * 답 없는 연결을 「데려오는 중」으로 보는 시간. 서버는 시한이 지난 초대를 다음 일이 있을 때에야 닫아서
 * 앞의 상태가 그대로 남는다. 초대는 코드가 1시간(`pairing_pending`), 코드를 쓴 뒤 첫 접속이 10분(`detected`)이고,
 * 그 밖의 연결 값은 15분이다. 초대가 아닌 `detected`는 사람의 승인을 기다리는 것이라 시한이 없다.
 */
const MINUTE_MS = 60_000;
const INVITE_CODE_MS = 60 * MINUTE_MS;
const INVITE_FIRST_CONNECT_MS = 10 * MINUTE_MS;
const PAIRING_MS = 15 * MINUTE_MS;

export function hostedConnectionOver(connection: HostedAgentConnection, nowMs: number): boolean {
  const invited = connection.inviteId !== undefined;
  switch (connection.status) {
    case "pairing_pending":
      return nowMs >= (connection.authorizationExpiresAtMs ?? connection.updatedAtMs + (invited ? INVITE_CODE_MS : PAIRING_MS));
    case "detected":
      return invited && nowMs >= connection.updatedAtMs + INVITE_FIRST_CONNECT_MS;
    default:
      return connection.status === "expired" || isHostedTerminal(connection.status);
  }
}

export type AssistantStage =
  /** 들어와 있다. */
  | "in"
  | "waiting"
  /** 시간이 지나도록 안 들어왔다. */
  | "late"
  /** 초대가 닫혔다. 시간 · 취소 · 두 번 쓰임 가운데 무엇인지는 그 초대만 안다. */
  | "closed"
  /** 들어와 있던 연결이 끊겼다. */
  | "cut";

export interface MyAssistant {
  member: RosterMember;
  connection: HostedAgentConnection;
  stage: AssistantStage;
}

/** 아직 안 들어온 비서의 줄이 하는 말과 단추. 자리마다 같은 말이다. */
export const ASSISTANT_NOT_IN = {
  waiting: { says: "hostedAgents.dots.notYet", label: "hostedAgents.invite.open" },
  late: { says: "hostedAgents.dots.timeUp", label: "hostedAgents.dots.reconnect" },
  closed: { says: "hostedAgents.invite.closedTitle", label: "hostedAgents.dots.reconnect" },
  cut: { says: "hostedAgents.dots.cut", label: "hostedAgents.dots.reconnect" },
} as const satisfies Record<Exclude<AssistantStage, "in">, { says: PlainMessageKey; label: PlainMessageKey }>;

function dotsStage(connection: HostedAgentConnection, nowMs: number): AssistantStage | null {
  if (connection.status === "active") return "in";
  // 다른 방법으로 붙이던 것은 주소 연결 창이 이어받지 못한다.
  if (hostedConnectionMethod(connection.authMode) !== "address") return null;
  switch (hostedConnectionListRow(connection, nowMs).status) {
    case "pairing_pending":
      return "waiting";
    case "detected":
      return hostedOauthCodeLapsed(connection, nowMs) ? "late" : "waiting";
    case "expired":
      return "late";
    case "cleanup_pending":
      return "cut";
    default:
      return null;
  }
}

function museStage(connection: HostedAgentConnection, nowMs: number): AssistantStage | null {
  if (connection.status === "active") return "in";
  if (connection.status === "cleanup_pending") return "cut";
  // 초대가 아닌 길로 붙이던 것은 초대 창이 이어받지 못한다.
  if (connection.inviteId === undefined || connection.status === "disconnected") return null;
  if (connection.status === "expired") return "closed";
  return hostedConnectionOver(connection, nowMs) ? "late" : "waiting";
}

const RANK = { in: 0, waiting: 1, late: 2, closed: 2, cut: 2 } as const satisfies Record<AssistantStage, number>;

/**
 * 내 뮤즈 · 닷츠. 없으면 `null`이고, 명부에는 있는데 연결을 못 읽었으면 `"unknown"`이다: 이미 데려온 사람에게 또 데려오라고 하지 않는다. 남이
 * 데려온 것은 내 것이 아니다.
 *
 * 여러 번 데려왔으면 붙어 있는 것 → 들어오는 중인 것 → 끝난 것 가운데 가장 나중 것이다: 다시 연결한 뒤에 옛 연결의 「끊겼어요」가 새것을 가리지 않는다.
 */
export function myAssistant(
  id: "muse" | "dots",
  { members, connections, viewerId, formatMessage, nowMs }: {
    members: readonly RosterMember[];
    connections: readonly HostedAgentConnection[] | null;
    viewerId: string;
    formatMessage: LocaleService["formatMessage"];
    nowMs: number;
  }
): MyAssistant | "unknown" | null {
  const signature = hostedAgentSignature(id);
  if (signature === null) return null;
  const name = formatMessage(signature.nameKey);
  const mine = members.filter((member) => isAssistantMember(member, signature, name) && mayBeMyAgent(member, viewerId));
  if (connections === null) return mine.length > 0 ? "unknown" : null;
  const stageOf = id === "dots" ? dotsStage : museStage;
  const [now] = connections
    .flatMap((connection): MyAssistant[] => {
      const member = mine.find((one) => uuidEq(one.id, connection.agentMemberId));
      const stage = member === undefined ? null : stageOf(connection, nowMs);
      return member === undefined || stage === null ? [] : [{ member, connection, stage }];
    })
    .sort((a, b) => RANK[a.stage] - RANK[b.stage] || b.connection.createdAtMs - a.connection.createdAtMs);
  return now ?? null;
}
