import type { LocaleService } from "../../i18n";
import { uuidEq, type RosterMember } from "../../lib/api";
import {
  HOSTED_AGENT_SIGNATURES,
  hostedAgentFound,
  mayBeMyAgent,
  type HostedAgentId,
  type HostedAgentProbe,
  type HostedAgentSignature,
} from "./detect";
import { isAssistantMember } from "./assistantMember";
import { isHostedTerminal, type HostedAgentConnection } from "./model";

// =============================================================================
// 이 맥에서 찾은 비서들 (#8092). 셸의 관찰과 명부 · 연결을 받아 「지금 데려올 수 있는 비서」를 차례대로 준다.
// 요청도 저장도 하지 않는다: 무엇이 깔려 있는지는 이 맥 밖으로 나가지 않는다.
// =============================================================================

export interface FoundAssistant {
  id: HostedAgentId;
  name: string;
  /** 부르면 글이 가는 회사. 근거가 없으면 비어 있다(그록봇). */
  company?: string;
  /** 이 맥에 깔린 앱의 이름. 닷츠는 「ChatGPT 앱」. */
  app: string;
  /** 내가 이 공간에 이미 데려온 그 비서(「연결됨」). 아직이면 `null`이고 데려올 수 있다. 데려올 때의 이름은 `outsideAgentSeed`가 짓는다. */
  connected: RosterMember | null;
}

export interface AssistantSpace {
  /** 보는 사람. 남이 데려온 같은 비서는 내 것을 데려오는 길을 막지 않는다. */
  viewerId: string;
  /** 못 읽었으면 `null`. 이미 들어와 있는 비서를 또 권하지 않게, 그동안은 하나도 주지 않는다. */
  members: readonly RosterMember[] | null;
  connections: readonly HostedAgentConnection[] | null;
  nowMs: number;
}

/**
 * 답 없는 연결을 「데려오는 중」으로 보는 시간. 서버는 시한이 지난 초대를 다음 일이 있을 때에야 닫아서
 * 앞의 상태가 그대로 남는다. 초대는 코드가 1시간(`pairing_pending`), 코드를 쓴 뒤 첫 접속이 10분(`detected`)이고,
 * 그 밖의 연결 값은 15분이다. 초대가 아닌 `detected`는 사람의 승인을 기다리는 것이라 시한이 없다.
 */
const MINUTE_MS = 60_000;
const INVITE_CODE_MS = 60 * MINUTE_MS;
const INVITE_FIRST_CONNECT_MS = 10 * MINUTE_MS;
const PAIRING_MS = 15 * MINUTE_MS;

function connectionOver(connection: HostedAgentConnection, nowMs: number): boolean {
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

/** 내가 이 공간에 데려온 그 비서. 연결이 안 보이는 것은 들어와 있는 것으로 본다. 아직이면 `null`, 데려오는 중이거나 아직 모르면 `"wait"`다. */
function mineHere(signature: HostedAgentSignature, name: string, space: AssistantSpace): RosterMember | "wait" | null {
  const { viewerId, members, connections, nowMs } = space;
  if (members === null || connections === null) return "wait";
  const mine = members.flatMap((member) =>
    isAssistantMember(member, signature, name) && mayBeMyAgent(member, viewerId)
      ? [{ member, rows: connections.filter((row) => uuidEq(row.agentMemberId, member.id)) }]
      : []
  );
  const here = mine.find(({ rows }) => rows.length === 0 || rows.some((row) => row.status === "active"));
  if (here) return here.member;
  return mine.some(({ rows }) => rows.some((row) => !connectionOver(row, nowMs))) ? "wait" : null;
}

/**
 * 이 맥에서 찾은 비서들. 뮤즈 → 닷츠 → 그록봇. `space`를 주면 내가 이미 데려온 것은 `connected`에 그 멤버가 있고, 데려오는 중인 것은 뺀다. 남이 데려온
 * 것은 아무것도 바꾸지 않는다: 저마다 제 비서를 데려온다.
 */
export function foundAssistants(input: {
  probes: readonly HostedAgentProbe[];
  formatMessage: LocaleService["formatMessage"];
  space?: AssistantSpace;
}): FoundAssistant[] {
  const { probes, formatMessage, space } = input;
  return HOSTED_AGENT_SIGNATURES.flatMap((signature) => {
    if (!hostedAgentFound(probes, signature.id)) return [];
    const name = formatMessage(signature.nameKey);
    const here = space ? mineHere(signature, name, space) : null;
    if (here === "wait") return [];
    return [{
      id: signature.id,
      name,
      ...(signature.company === undefined ? {} : { company: signature.company }),
      app: signature.appNameKey === undefined ? name : formatMessage(signature.appNameKey),
      connected: here,
    }];
  });
}
