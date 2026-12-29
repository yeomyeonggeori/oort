import { uuidEq, type RosterMember } from "../../lib/api";
import { resolveAgentExecutionPlaceKind } from "../ai/agentRosterView";
import { isDefaultIdentity } from "../workspace/avatar";
import { memberFor, memberNameParts, type Directory, type MemberNameParts } from "../workspace/directory";
import { isPersonalAgent } from "./hubModel";

// =============================================================================
// 이 에이전트는 누구의 것인가 (#8092). 두 사람이 저마다 뮤즈를 데려오면 이름과 얼굴만으로는 갈리지 않는다. `@` 목록 · 멤버 목록 · 프로필 · 에이전트 화면 ·
// 이름표의 판과 고르는 목록이 둘째 줄에 주인의 이름을 적고, 웹과 폰이 이 판정을 함께 읽는다.
// =============================================================================

/** 우리 서버가 돌리는 자리. 등록한 사람이 누구든 팀이 함께 쓴다. */
const TEAM_PLACES: ReadonlySet<string | null> = new Set(["shared_runner", "dedicated_runner", "same_server"]);

/**
 * 주인이 뜻 있는 에이전트인가. 코메토와, 우리 서버가 팀을 위해 돌리는 에이전트는 아니다. 사람이 데려온 것과 개인의 것은 그렇다. 어디서 도는지 모르면(옛
 * 서버) 아는 주인을 숨기지 않는다.
 */
export function agentHasOwner(agent: RosterMember): boolean {
  if (agent.kind !== "agent" || isDefaultIdentity(agent)) return false;
  return isPersonalAgent(agent) || !TEAM_PLACES.has(resolveAgentExecutionPlaceKind(agent));
}

/** 주인의 이름. 주인이 뜻 없거나 누구인지 모르면 `null`. 명부에 없는 주인은 서버가 행에 적어 준 이름으로 부른다. */
export function agentOwnerName(agent: RosterMember, directory?: Directory): string | null {
  if (!agentHasOwner(agent)) return null;
  const known = directory === undefined ? null : memberFor(directory, agent.ownerHumanId ?? agent.owner?.id);
  return known?.displayName.trim() || agent.owner?.displayName.trim() || null;
}

/**
 * 에이전트의 이름과, 그 곁의 둘째 줄. 주인이 있으면 주인의 이름이다. 핸들은 이름이 같은 둘을 주인으로도 가를 수 없을 때에만 선다: 좁은 판에서는 앞의
 * 것이 남고 뒤의 것이 잘린다.
 */
export function agentNameParts(directory: Directory, agent: RosterMember): MemberNameParts {
  const { name, handle } = memberNameParts(directory, agent.id, agent.displayName);
  const owner = agentOwnerName(agent, directory);
  if (owner === null) return handle ? { name, handle } : { name };
  const twin = (other: RosterMember) =>
    !uuidEq(other.id, agent.id) && other.displayName.trim().toLowerCase() === name.trim().toLowerCase() && agentOwnerName(other, directory) === owner;
  return { name, handle: handle && directory.members.some(twin) ? `${handle} · ${owner}` : owner };
}
