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
import type { HostedAgentConnection } from "./model";
import { hostedConnectionOver } from "./myAssistant";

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
  return mine.some(({ rows }) => rows.some((row) => !hostedConnectionOver(row, nowMs))) ? "wait" : null;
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
