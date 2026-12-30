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
 * 「나만」 이름표를 달 에이전트인가(#8092, ADR-0162 증보 18).
 * 명부의 `classification`으로만 가른다: 옛 서버는 개인 바깥 연결에도 `callableBy: "everyone"`을 싣기 때문에 `callableBy`는 믿지 않는다.
 */
export function isPersonalClassifiedAgent(
  agent: Pick<RosterMember, "classification" | "classificationStatus">
): boolean {
  return agent.classification === "personal" && agent.classificationStatus !== "pending";
}

/**
 * 에이전트 이름 아래 둘째 줄 이름표(#8092).
 * - 개인(`classification === "personal"`)이고 보는 사람이 주인이면 「○○ · 나만」(주인 이름을 모르면 「나만」).
 * - 남에게는 서버가 준 주인 이름으로 지금 규칙대로 선다.
 * - 팀으로 데려온 비서도 지금 규칙대로 주인 이름만, 코메토와 팀 러너 에이전트는 `null`이다.
 */
export function agentOwnerBadge(
  agent: RosterMember,
  directory: Directory | undefined,
  viewerId: string | null | undefined,
  onlyMeLabel: string
): string | null {
  const owner = agentOwnerName(agent, directory);
  if (!isPersonalClassifiedAgent(agent)) return owner;
  const ownerId = agent.ownerHumanId ?? agent.owner?.id;
  const isOwner = viewerId != null && ownerId != null && uuidEq(ownerId, viewerId);
  if (!isOwner) return owner;
  return owner !== null ? `${owner} · ${onlyMeLabel}` : onlyMeLabel;
}

/** 남의 「나만」 에이전트인가. 보는 사람이 불러도 답하지 않는다. 주인을 모르면 그렇다고 하지 않는다. */
export function isOthersPersonalAgent(
  agent: Pick<RosterMember, "classification" | "classificationStatus" | "ownerHumanId" | "owner">,
  viewerId: string | null | undefined
): boolean {
  const ownerId = agent.ownerHumanId ?? agent.owner?.id;
  return isPersonalClassifiedAgent(agent) && viewerId != null && ownerId != null && !uuidEq(ownerId, viewerId);
}

/**
 * 에이전트의 이름과, 그 곁의 둘째 줄. 주인이 있으면 주인의 이름(내 개인 에이전트는 「○○ · 나만」)이다. 핸들은 이름이 같은 둘을
 * 주인으로도 가를 수 없을 때에만 선다: 좁은 판에서는 앞의 것이 남고 뒤의 것이 잘린다.
 */
export function agentNameParts(
  directory: Directory,
  agent: RosterMember,
  options?: { viewerId?: string | null; onlyMeLabel?: string }
): MemberNameParts {
  const { name, handle } = memberNameParts(directory, agent.id, agent.displayName);
  const owner = agentOwnerName(agent, directory);
  const badge =
    options?.onlyMeLabel !== undefined
      ? agentOwnerBadge(agent, directory, options.viewerId, options.onlyMeLabel)
      : owner;
  if (badge === null) return handle ? { name, handle } : { name };
  const twin = (other: RosterMember) =>
    !uuidEq(other.id, agent.id) && other.displayName.trim().toLowerCase() === name.trim().toLowerCase() && agentOwnerName(other, directory) === owner;
  return { name, handle: handle && owner !== null && directory.members.some(twin) ? `${handle} · ${badge}` : badge };
}
