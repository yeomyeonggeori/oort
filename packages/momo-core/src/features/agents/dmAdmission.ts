import type { Channel, Message, RosterMember } from "../../lib/api";
import type { Directory } from "../workspace/directory";
import { idKey } from "../workspace/directory";

/** Server membership notices invalidate the conversation roster on both clients. */
export function dmMembershipRevision(
  messages: readonly Pick<Message, "id" | "type" | "props">[]
): string {
  return messages
    .filter(
      (message) =>
        message.type === "system" &&
        message.props?.kind === "dm_agent_membership"
    )
    .map((message) => message.id)
    .join(",");
}

/** Display eligibility. The server re-proves the full invocation policy. */
export function dmCallableAgent(agent: RosterMember, selfId: string): boolean {
  return (
    agent.kind === "agent" &&
    agent.status === "active" &&
    agent.paused !== true &&
    !agent.brainUnavailableReason &&
    (agent.callableBy !== "owner_only" ||
      idKey(agent.owner?.id ?? agent.ownerHumanId ?? "") === idKey(selfId))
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
