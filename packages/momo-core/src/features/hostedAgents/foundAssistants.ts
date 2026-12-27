import type { LocaleService } from "../../i18n";
import { uuidEq, type RosterMember } from "../../lib/api";
import {
  HOSTED_AGENT_SIGNATURES,
  hostedAgentFound,
  type HostedAgentId,
  type HostedAgentProbe,
  type HostedAgentSignature,
} from "./detect";
import { isHostedTerminal, type HostedAgentConnection } from "./model";

// =============================================================================
// 이 맥에서 찾은 비서들 (#8092). 셸의 관찰과 명부 · 연결을 받아 「지금 데려올 수 있는 비서」를 차례대로 준다.
// 요청도 저장도 하지 않는다: 무엇이 깔려 있는지는 이 맥 밖으로 나가지 않는다.
// =============================================================================

export interface FoundAssistant {
  id: HostedAgentId;
  name: string;
  handle: string;
  /** 부르면 글이 가는 회사. 근거가 없으면 비어 있다(그록봇). */
  company?: string;
  /** 이 맥에 깔린 앱의 이름. 닷츠는 「ChatGPT 앱」. */
  app: string;
}

export interface AssistantSpace {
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

const fold = (raw: string) => raw.trim().toLowerCase();

/** 초대가 채운 핸들은 `muse`이고, 겹치면 `muse-2`다. 사람이 이름만 지었으면 핸들이 `agent`라서 이름도 본다. */
function isAssistantMember(member: RosterMember, signature: HostedAgentSignature, name: string): boolean {
  if (member.kind !== "agent" || member.status === "deleted" || member.status === "suspended") return false;
  const handle = fold(member.handle).replace(/-\d+$/, "");
  const displayName = fold(member.displayName);
  return (
    handle === signature.identity.handle ||
    displayName === fold(name) ||
    displayName === fold(signature.identity.displayName)
  );
}

/** 이미 들어와 있거나 데려오는 중인가. 연결이 안 보이는 멤버는 들어와 있는 것으로 본다(남의 개인 연결일 수 있다). */
function alreadyHere(signature: HostedAgentSignature, name: string, space: AssistantSpace): boolean {
  const { members, connections, nowMs } = space;
  if (members === null || connections === null) return true;
  return members.some((member) => {
    if (!isAssistantMember(member, signature, name)) return false;
    const mine = connections.filter((row) => uuidEq(row.agentMemberId, member.id));
    return mine.length === 0 || mine.some((row) => !connectionOver(row, nowMs));
  });
}

/** 이 맥에서 찾은 비서들. 뮤즈 → 닷츠 → 그록봇. `space`를 주면 이 공간에 이미 있거나 데려오는 중인 비서를 뺀다. */
export function foundAssistants(input: {
  probes: readonly HostedAgentProbe[];
  formatMessage: LocaleService["formatMessage"];
  space?: AssistantSpace;
}): FoundAssistant[] {
  const { probes, formatMessage, space } = input;
  return HOSTED_AGENT_SIGNATURES.flatMap((signature) => {
    if (!hostedAgentFound(probes, signature.id)) return [];
    const name = formatMessage(signature.nameKey);
    if (space && alreadyHere(signature, name, space)) return [];
    return [{
      id: signature.id,
      name,
      handle: signature.identity.handle,
      ...(signature.company === undefined ? {} : { company: signature.company }),
      app: signature.appNameKey === undefined ? name : formatMessage(signature.appNameKey),
    }];
  });
}
