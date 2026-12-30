import { addChannelMember, authedRequest, channelMembershipFromWire, uuidEq, type RosterMember } from "../../lib/api";
import { bool, record } from "../../lib/wire";
import { isChannelMember } from "../channels/memberAdd";
import type { HostedAgentConnection } from "./model";
import { hostedConnectionForAgent } from "./seatRequest";

// =============================================================================
// 팀의 바깥 에이전트를 채널에 앉히기 (ADR-0162 증보 20, #8092).
//
//   1. 관리자가 앉히는 것이 그 채널의 허락이다. 그래서 누르기 전에 무엇을 읽게 되는지 말한다.
//   2. 읽는 범위는 연결이 받은 권한만 말한다. 연결을 읽지 못했으면 지어내지 않는다.
//   3. 허락됐는지는 서버의 답만 말한다. 답이 없으면(옛 서버) 앉기만 한 것이고, 처음 부를 때 묻는다.
// =============================================================================

/** 서버가 `hostedApproval`로 답하는 에이전트: 팀으로 분류가 끝난 바깥 연결. */
export function isTeamOutsideAgent(member: RosterMember): boolean {
  return (
    member.kind === "agent" &&
    member.status === "active" &&
    member.executionPlace === "external_connection" &&
    member.classification === "team" &&
    member.classificationStatus !== "pending"
  );
}

export type SeatLineRef =
  | { key: "hostedAgents.quickAdd.readsHistory" | "hostedAgents.quickAdd.addedToChannel"; values: { channel: string } }
  | {
      key: "hostedAgents.invite.accessBaseReads" | "hostedAgents.quickAdd.unknownScopeTitle" | "hostedAgents.quickAdd.seatedAsks";
      values?: undefined;
    };

/** 앉히기 전의 한 줄: 이 채널에서 무엇을 읽게 되는지. `connections`가 `null`이면 목록을 읽지 못했다. 이어져 있지 않은 연결에는 말할 것이 없다. */
export function seatReadsLine(
  connections: readonly HostedAgentConnection[] | null,
  agentMemberId: string,
  channelName: string
): SeatLineRef | null {
  if (connections === null) return { key: "hostedAgents.quickAdd.unknownScopeTitle" };
  const connection = hostedConnectionForAgent(connections, agentMemberId);
  if (connection?.status !== "active") return null;
  return connection.approvedScopes.includes("messages:read")
    ? { key: "hostedAgents.quickAdd.readsHistory", values: { channel: channelName } }
    : { key: "hostedAgents.invite.accessBaseReads" };
}

/** 앉힌 뒤의 한 줄: 서버가 허락됐다고 했으면 들어왔고, 아니면 처음 부를 때 묻는다. */
export function seatedLine(approved: boolean, channelName: string): SeatLineRef {
  return approved
    ? { key: "hostedAgents.quickAdd.addedToChannel", values: { channel: channelName } }
    : { key: "hostedAgents.quickAdd.seatedAsks" };
}

/**
 * 「팀 에이전트」 묶음에서 바로 넣기 카드 다음에 서는 줄. 서버는 전 권한 연결을 바로 넣기 후보에서 뺀다(증보 17). 그런 연결도 여기서 앉힌다.
 * 이 창에서 앉힌 것(`held`)은 채널에 들어간 뒤에도 제자리에 남고, 이어져 있지 않은 것을 아는 에이전트는 서지 않는다.
 */
export function seatableOutsideAgents({ members, connections, channelId, quickAdds, held, query }: {
  members: readonly RosterMember[];
  connections: readonly HostedAgentConnection[] | null;
  channelId: string;
  quickAdds: readonly { agentMemberId: string }[];
  held: (memberId: string) => boolean;
  query: string;
}): RosterMember[] {
  const wanted = query.trim().toLowerCase();
  return members
    .filter((member) => {
      if (!isTeamOutsideAgent(member) || quickAdds.some((card) => uuidEq(card.agentMemberId, member.id))) return false;
      if (![member.displayName, `@${member.handle}`].some((word) => word.toLowerCase().includes(wanted))) return false;
      if (held(member.id)) return true;
      if (isChannelMember(member, channelId)) return false;
      return connections === null || hostedConnectionForAgent(connections, member.id)?.status === "active";
    })
    .sort((a, b) => a.displayName.localeCompare(b.displayName));
}

/**
 * 앱이 채널에 멤버를 넣는 길은 이것 하나다(`channelSeatSites.test.ts`가 온 앱을 훑는다). 팀의 바깥 에이전트면 그 채널이 허락됐는지를
 * 돌려준다: 서버의 답이 그렇다고 말할 때만 `true`다. 그 밖의 멤버는 말할 것이 없어 `null`이다. 보내는 요청은 둘이 같다.
 */
export async function seatChannelMember(
  workspaceId: string,
  channelId: string,
  memberId: string,
  member: RosterMember | null
): Promise<boolean | null> {
  if (member === null || !isTeamOutsideAgent(member)) {
    await addChannelMember(workspaceId, channelId, memberId);
    return null;
  }
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/channels/${encodeURIComponent(channelId)}/members`;
  const res = await authedRequest(path, { method: "POST", body: JSON.stringify({ memberId, role: "member" }) });
  const answer = record(res.json<unknown>());
  channelMembershipFromWire(answer);
  return bool(answer?.hostedApproval, "approved") === true;
}
