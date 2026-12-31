import type { Channel, Message, RosterMember } from "../../lib/api";
import type { Directory } from "../workspace/directory";
import { idKey } from "../workspace/directory";
import { isPersonalAgent } from "./hubModel";

/** Server membership notices invalidate the conversation roster on both clients. */
export function dmMembershipRevision(
  messages: readonly Pick<Message, "id" | "type" | "props">[]
): string {
  return messages
    .filter(
      (message) =>
        message.type === "system" &&
        (message.props?.kind === "dm_agent_membership" || message.props?.kind === "renamed" || message.props?.kind === "member_left")
    )
    .map((message) => message.id)
    .join(",");
}

const isOwner = (agent: RosterMember, selfId: string): boolean =>
  idKey(agent.owner?.id ?? agent.ownerHumanId ?? "") === idKey(selfId);

/** Display eligibility. The server re-proves the full invocation policy. */
export function dmCallableAgent(agent: RosterMember, selfId: string): boolean {
  return (
    agent.kind === "agent" &&
    agent.status === "active" &&
    agent.paused !== true &&
    !agent.brainUnavailableReason &&
    (agent.callableBy !== "owner_only" || isOwner(agent, selfId))
  );
}

/**
 * 내 멤버 목록에 서는 에이전트인가: 팀 에이전트 전부와 내 개인 에이전트. 동료의 개인 에이전트는 명부에 있어도 주인만 부른다.
 * 멈췄거나 쉬는 에이전트도 선다 — 지금 답하는지는 얼굴의 점이 말한다(`dmCallableAgent`는 그것까지 묻는다).
 */
export function dmListedAgent(agent: RosterMember, selfId: string): boolean {
  return (
    agent.kind === "agent" &&
    agent.status === "active" &&
    ((agent.callableBy !== "owner_only" && !isPersonalAgent(agent)) || isOwner(agent, selfId))
  );
}

export function dmAdmissionCandidates(
  channel: Channel | null | undefined,
  members: RosterMember[],
  selfId: string
): RosterMember[] {
  if (channel?.kind !== "dm") return members;
  return members.filter(
    (member) => member.kind === "human" || dmCallableAgent(member, selfId)
  );
}

export function removableDmAgents(
  channel: Channel | null | undefined,
  directory: Directory
): RosterMember[] {
  if (channel?.kind !== "dm" || !channel.dmKey?.startsWith("admitted:"))
    return [];
  return (channel.memberIds ?? [])
    .map((id) => directory.byId.get(idKey(id)))
    .filter((member): member is RosterMember => member?.kind === "agent");
}
