import type {
  MembershipRole,
  RosterAgentOverviewGroupId,
  RosterAgentSectionId,
  RosterAgentSectionStatus,
  RosterMember,
  WorkspaceRosterMeta,
} from "../../lib/api";
import type { HostedAgentConnection } from "../hostedAgents/model";

// =============================================================================
// 개요(최대 3명) · 명부 다섯 갈래 프로젝션 (아9 · #7482, ADR-0228 D5 · ADR-0229).
//
// 서버(#7424)가 `agentSections` · `agentOverview`를 내려주면 그 판정과 권한 거절
// (`status: "forbidden"`)을 그대로 따르고, 구서버 · 목 응답에서는 같은 규칙으로
// 클라이언트에서 결정적으로 분할한다.
//
// 불변식:
//   1. `workspaceId`가 주어지면 다른 공간의 행을 모두 버린다(직전 공간 행 0건).
//   2. 다섯 갈래와 개요 전체에서 같은 `id`(소문자 기준)가 두 번 나오지 않는다.
//   3. 개요는 `mine` → `team` → `teammates` 순으로 최대 3명(0·1·4명 → 0·1·3명).
//   4. 남의 개인 에이전트에는 개인 연결/하니스 상세를 싣지 않는다(R04 · D5).
// =============================================================================

export const ROSTER_OVERVIEW_MAX_CARDS = 3;

export const ROSTER_AGENT_SECTIONS: readonly RosterAgentSectionId[] = [
  "local_machine",
  "our_space",
  "teammate_agents",
  "team_agents",
  "external",
] as const;

export const ROSTER_OVERVIEW_GROUPS: readonly RosterAgentOverviewGroupId[] = [
  "mine",
  "team",
  "teammates",
] as const;

export type AgentExecutionPlaceKind =
  | "local_machine"
  | "shared_runner"
  | "dedicated_runner"
  | "same_server"
  | "external_connection";

export interface ProjectedAgentSection {
  section: RosterAgentSectionId;
  status: RosterAgentSectionStatus;
  count: number;
  agents: RosterMember[];
}

export interface ProjectedOverviewAgentItem {
  agent: RosterMember;
  group: RosterAgentOverviewGroupId;
}

export interface ProjectedAgentOverview {
  totalCount: number;
  maxCards: number;
  items: ProjectedOverviewAgentItem[];
}

export interface ProjectedAgentRosterView {
  agents: RosterMember[];
  sections: ProjectedAgentSection[];
  overview: ProjectedAgentOverview;
}

function normId(id: string | null | undefined): string | null {
  const trimmed = id?.trim();
  return trimmed ? trimmed.toLowerCase() : null;
}

function sameId(a: string | null | undefined, b: string | null | undefined): boolean {
  const left = normId(a);
  const right = normId(b);
  return left !== null && right !== null && left === right;
}

export function parseRosterSectionParam(
  raw: string | null | undefined
): RosterAgentSectionId | null {
  const normalized = raw?.trim().toLowerCase();
  if (!normalized) return null;
  return (
    ROSTER_AGENT_SECTIONS.find((section) => section === normalized) ?? null
  );
}

/**
 * ADR-0229 R02 · R12 (#7424 `section_allowed_for_role`와 같은 규칙):
 * 게스트는 개인 갈래(`local_machine` · `our_space`)가 권한 부족(`forbidden`)이다.
 */
export function isRosterSectionAllowedForRole(
  section: RosterAgentSectionId,
  role: MembershipRole | undefined
): boolean {
  if (role === "guest") {
    return section !== "local_machine" && section !== "our_space";
  }
  return true;
}

/**
 * 현재 공간의 에이전트만 남기고 `id`(소문자) 기준으로 중복을 제거한다.
 * `workspaceId`가 주어졌는데 행의 `workspaceId`가 다르면 직전 공간 잔여 행으로 보고 제외한다.
 * `deleted` 행만 빼고 `active` · `suspended`는 보존해 명부의 「사용 중지」 표시를 유지한다.
 */
export function dedupeWorkspaceActiveAgents(
  members: readonly RosterMember[],
  workspaceId?: string | null
): RosterMember[] {
  const targetWs = normId(workspaceId);
  const seen = new Set<string>();
  const result: RosterMember[] = [];
  for (const member of members) {
    if (member.kind !== "agent") continue;
    if (member.status === "deleted") continue;
    const memberWs = normId(member.workspaceId);
    if (targetWs && memberWs && memberWs !== targetWs) continue;
    const key = normId(member.id);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push(member);
  }
  return result;
}

/**
 * 남의 개인 연결을 가릴 때 호출 잠금 판정에만 필요한 최소 형태.
 * `subscriptionHarness` · `id` · `activeCredentialId` · `doorbellUrl` ·
 * `doorbellSecretMasked` · `approvedChannelIds` · `approvedScopes` · `liveness` 등
 * 개인 연결 상세를 모두 제거한다(R04 · ADR-0228 D5).
 */
export interface RedactedPersonalConnection {
  invocationScope?: HostedAgentConnection["invocationScope"];
  subscriptionHarness?: undefined;
}

/**
 * 남의 개인 에이전트에 붙은 호스티드 연결 정보의 개인 하니스·연결 상세는 본인 소유가
 * 확실할 때만 남기고 그 밖(소유자·보는 사람 미상 포함)은 fail-closed로 제거한다(R04 · D5).
 * 호출 잠금 판정에 필요한 최소 필드(`invocationScope`)만 남긴다.
 */
export function redactForeignPersonalConnection(
  agent: RosterMember,
  viewerHumanId: string | null | undefined,
  connection: HostedAgentConnection | undefined
): HostedAgentConnection | RedactedPersonalConnection | undefined {
  if (!connection) return undefined;
  const ownerId = normId(agent.owner?.id ?? agent.ownerHumanId);
  const viewerId = normId(viewerHumanId);
  const isMine = ownerId !== null && viewerId !== null && ownerId === viewerId;
  const place = normalizeExecutionPlace(agent.executionPlace);
  const isPersonalConnection =
    connection.invocationScope === "owner_only" ||
    Boolean(connection.subscriptionHarness) ||
    agent.brain === "subscription" ||
    agent.brain === "personal_key" ||
    agent.callableBy === "owner_only" ||
    agent.callableBy === "owner" ||
    place === "local_machine";
  if (isPersonalConnection && !isMine) {
    const scope =
      connection.invocationScope ??
      (connection.subscriptionHarness ? "owner_only" : undefined);
    return scope !== undefined ? { invocationScope: scope } : {};
  }
  return connection;
}

function normalizeExecutionPlace(raw: string | undefined): AgentExecutionPlaceKind | null {
  switch (raw?.trim().toLowerCase()) {
    case "local_machine":
      return "local_machine";
    case "shared_runner":
      return "shared_runner";
    case "dedicated_runner":
      return "dedicated_runner";
    case "same_server":
      return "same_server";
    case "external_connection":
      return "external_connection";
    default:
      return null;
  }
}

export function resolveAgentExecutionPlaceKind(
  agent: RosterMember,
  section?: RosterAgentSectionId
): AgentExecutionPlaceKind | null {
  const explicit = normalizeExecutionPlace(agent.executionPlace);
  if (explicit) return explicit;
  if (section === "local_machine") return "local_machine";
  if (section === "external" || agent.brain === "external") return "external_connection";
  if (section === "our_space" || section === "team_agents") return "shared_runner";
  const hasKnownOwner = Boolean(
    normId(agent.owner?.id ?? agent.ownerHumanId) || agent.owner?.displayName?.trim()
  );
  if (agent.brain === "subscription") {
    return hasKnownOwner ? "local_machine" : null;
  }
  if (agent.brain === "team_key") return "shared_runner";
  if (agent.brain === "personal_key") {
    return hasKnownOwner ? "shared_runner" : null;
  }
  return null;
}

export function classifyAgentRosterBucket(
  agent: RosterMember,
  viewerHumanId: string | null | undefined,
  hostedConnection?: HostedAgentConnection | RedactedPersonalConnection
): { section: RosterAgentSectionId; group: RosterAgentOverviewGroupId } {
  const ownerId = normId(agent.owner?.id ?? agent.ownerHumanId);
  const viewerId = normId(viewerHumanId);
  const place = normalizeExecutionPlace(agent.executionPlace);
  const isPersonal =
    agent.brain === "subscription" ||
    agent.brain === "personal_key" ||
    agent.callableBy === "owner_only" ||
    agent.callableBy === "owner" ||
    hostedConnection?.invocationScope === "owner_only" ||
    Boolean(hostedConnection?.subscriptionHarness) ||
    place === "local_machine";

  if (isPersonal && ownerId && viewerId && ownerId === viewerId) {
    const section: RosterAgentSectionId =
      place === "local_machine" || (!place && agent.brain === "subscription")
        ? "local_machine"
        : place === "external_connection" || (!place && agent.brain === "external")
          ? "external"
          : "our_space";
    return { section, group: "mine" };
  }
  if (isPersonal) {
    return { section: "teammate_agents", group: "teammates" };
  }
  const section: RosterAgentSectionId =
    place === "external_connection" ||
    (!place && (agent.brain === "external" || hostedConnection !== undefined))
      ? "external"
      : "team_agents";
  return { section, group: "team" };
}

export interface ProjectAgentRosterInput {
  members: readonly RosterMember[];
  workspaceId?: string | null;
  viewerHumanId?: string | null;
  viewerRole?: MembershipRole;
  connections?: readonly HostedAgentConnection[] | null;
  serverMeta?: WorkspaceRosterMeta | null;
}

export function projectAgentRosterView(
  input: ProjectAgentRosterInput
): ProjectedAgentRosterView {
  const agents = dedupeWorkspaceActiveAgents(input.members, input.workspaceId);
  const byId = new Map<string, RosterMember>();
  for (const agent of agents) {
    byId.set(agent.id.toLowerCase(), agent);
  }
  const connByAgent = new Map<string, HostedAgentConnection>();
  for (const conn of input.connections ?? []) {
    connByAgent.set(conn.agentMemberId.toLowerCase(), conn);
  }

  // 1) 다섯 갈래 분할 (서버 `agentSections` 우선, 단 전역 중복 id 0건과 공간 필터는 항상 강제)
  const serverSections = input.serverMeta?.agentSections;
  const sections: ProjectedAgentSection[] = [];
  const placedSectionIds = new Set<string>();

  if (serverSections && serverSections.length > 0) {
    const bySection = new Map(serverSections.map((s) => [s.section, s]));
    for (const sectionId of ROSTER_AGENT_SECTIONS) {
      const dto = bySection.get(sectionId);
      const allowed =
        (dto ? dto.status === "ok" : true) &&
        isRosterSectionAllowedForRole(sectionId, input.viewerRole);
      if (!allowed) {
        sections.push({ section: sectionId, status: "forbidden", count: 0, agents: [] });
        continue;
      }
      const list: RosterMember[] = [];
      for (const rawId of dto?.agentMemberIds ?? []) {
        const key = rawId.toLowerCase();
        if (placedSectionIds.has(key)) continue;
        const agent = byId.get(key);
        if (!agent) continue;
        placedSectionIds.add(key);
        list.push(agent);
      }
      sections.push({ section: sectionId, status: "ok", count: list.length, agents: list });
    }
  } else {
    const buckets = new Map<RosterAgentSectionId, RosterMember[]>();
    for (const sectionId of ROSTER_AGENT_SECTIONS) buckets.set(sectionId, []);
    for (const agent of agents) {
      const conn = redactForeignPersonalConnection(
        agent,
        input.viewerHumanId,
        connByAgent.get(agent.id.toLowerCase())
      );
      const { section } = classifyAgentRosterBucket(agent, input.viewerHumanId, conn);
      if (!isRosterSectionAllowedForRole(section, input.viewerRole)) continue;
      const key = agent.id.toLowerCase();
      if (placedSectionIds.has(key)) continue;
      placedSectionIds.add(key);
      buckets.get(section)!.push(agent);
    }
    for (const sectionId of ROSTER_AGENT_SECTIONS) {
      const allowed = isRosterSectionAllowedForRole(sectionId, input.viewerRole);
      const list = allowed ? buckets.get(sectionId)! : [];
      sections.push({
        section: sectionId,
        status: allowed ? "ok" : "forbidden",
        count: list.length,
        agents: list,
      });
    }
  }

  // 허용된 갈래(`status === "ok"`)에 들어간 에이전트만 개요 · 총수 · 공용 목록에 남긴다(R12 · #7482).
  const visibleAgents = agents.filter((agent) =>
    placedSectionIds.has(agent.id.toLowerCase())
  );
  const visibleById = new Map<string, RosterMember>();
  for (const agent of visibleAgents) {
    visibleById.set(agent.id.toLowerCase(), agent);
  }

  // 2) 개요 프로젝션 (`mine` → `team` → `teammates`, 최대 3명, 중복 id 0건)
  const serverOverview = input.serverMeta?.agentOverview;
  const overviewItems: ProjectedOverviewAgentItem[] = [];
  const seenOverview = new Set<string>();
  const maxCards = ROSTER_OVERVIEW_MAX_CARDS;

  if (serverOverview) {
    for (const item of serverOverview.items) {
      if (overviewItems.length >= maxCards) break;
      const key = item.agentMemberId.toLowerCase();
      if (seenOverview.has(key)) continue;
      const agent = visibleById.get(key);
      if (!agent) continue;
      seenOverview.add(key);
      overviewItems.push({ agent, group: item.group });
    }
  } else {
    const byGroup: Record<RosterAgentOverviewGroupId, RosterMember[]> = {
      mine: [],
      team: [],
      teammates: [],
    };
    for (const agent of visibleAgents) {
      const conn = redactForeignPersonalConnection(
        agent,
        input.viewerHumanId,
        connByAgent.get(agent.id.toLowerCase())
      );
      const { group } = classifyAgentRosterBucket(agent, input.viewerHumanId, conn);
      byGroup[group].push(agent);
    }
    for (const group of ROSTER_OVERVIEW_GROUPS) {
      for (const agent of byGroup[group]) {
        if (overviewItems.length >= maxCards) break;
        const key = agent.id.toLowerCase();
        if (seenOverview.has(key)) continue;
        seenOverview.add(key);
        overviewItems.push({ agent, group });
      }
    }
  }

  return {
    agents: visibleAgents,
    sections,
    overview: {
      totalCount: visibleAgents.length,
      maxCards,
      items: overviewItems,
    },
  };
}

export function isSameMemberId(
  a: string | null | undefined,
  b: string | null | undefined
): boolean {
  return sameId(a, b);
}
