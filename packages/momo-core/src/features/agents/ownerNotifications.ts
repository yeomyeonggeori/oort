import { listAgentOwnerNotifications, uuidEq, type AgentOwnerNotification, type ListAgentOwnerNotificationsOptions, type RosterMember } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";
import { isPersonalAgent, type AgentViewer, type PersonalAgentFacts } from "./hubModel";

export type TeamProfileNoticeAgentFacts = PersonalAgentFacts & Pick<RosterMember, "ownerHumanId" | "owner"> & { readonly id?: string };

export interface TeamCoManagingOwnerFacts {
  readonly agentId?: string;
  readonly classification?: "personal" | "team";
  readonly classificationStatus: "classified" | "pending";
  readonly owner?: { readonly id: string } | null;
}

/** Roster pre-filter so non-owners, guests, and personal/pending agents make zero follow-up reads (#7902). */
export function isTeamProfileNoticeCandidate(
  viewer: AgentViewer | null | undefined,
  agent: TeamProfileNoticeAgentFacts | null | undefined
): boolean {
  if (!viewer || !agent || viewer.kind !== "human") return false;
  if (viewer.role !== "owner" && viewer.role !== "admin" && viewer.role !== "member") return false;
  if (agent.classificationStatus === "pending" || isPersonalAgent(agent)) return false;
  return uuidEq(agent.ownerHumanId ?? agent.owner?.id, viewer.id);
}

/** Active non-guest human co-managing owner confirmed by server live ownership (never legacy `ownerHumanId` alone, #7902). */
export function canReadTeamProfileChangedNotice(
  viewer: AgentViewer | null | undefined,
  agent: TeamProfileNoticeAgentFacts | null | undefined,
  liveOwnership: TeamCoManagingOwnerFacts | null | undefined
): boolean {
  if (!isTeamProfileNoticeCandidate(viewer, agent)) return false;
  if (!liveOwnership || liveOwnership.classificationStatus !== "classified" || liveOwnership.classification !== "team") return false;
  if (agent?.id !== undefined && liveOwnership.agentId !== undefined && !uuidEq(liveOwnership.agentId, agent.id)) return false;
  return uuidEq(liveOwnership.owner?.id, viewer?.id);
}

/** Pick one latest `profile_changed` notice for `agentMemberId`, deduped by id, verbatim `summaryLine`. */
export function selectTeamProfileChangedNotification(notifications: readonly AgentOwnerNotification[], agentMemberId: string, viewerMemberId?: string): AgentOwnerNotification | null {
  const seen = new Set<string>();
  let latest: AgentOwnerNotification | null = null;
  for (const item of notifications) {
    const id = item.id.trim().toLowerCase();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    if (item.action !== "profile_changed" || !uuidEq(item.agentMemberId, agentMemberId)) continue;
    if (viewerMemberId !== undefined && uuidEq(item.actorMemberId, viewerMemberId)) continue;
    if (latest === null || item.createdAtMs > latest.createdAtMs) latest = item;
  }
  return latest;
}

/** Scope key isolating owner-notification reads by workspace, optional agent filter, and optional viewer. */
export function agentOwnerNotificationsScopeKey(workspaceId: string, agentMemberId?: string, viewerMemberId?: string): string {
  const base = `agent-owner-notifications:${workspaceId.trim().toLowerCase()}:${agentMemberId?.trim().toLowerCase() ?? ""}`;
  const viewer = viewerMemberId?.trim().toLowerCase();
  return viewer ? `${base}:${viewer}` : base;
}

export interface AgentOwnerNotificationsReadOptions extends Omit<ListAgentOwnerNotificationsOptions, "signal"> { viewerMemberId?: string; }

export interface AgentOwnerNotificationsReader {
  getState(): GuardedQueryState<AgentOwnerNotification[]>;
  notifications(): AgentOwnerNotification[];
  profileChangedNotice(agentMemberId: string, viewerMemberId?: string): AgentOwnerNotification | null;
  subscribe(listener: (state: GuardedQueryState<AgentOwnerNotification[]>) => void): () => void;
  read(workspaceId: string, options?: AgentOwnerNotificationsReadOptions): Promise<GuardedQuerySettleResult<AgentOwnerNotification[]>>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<AgentOwnerNotification[]>;
}

/** Guarded reader blocking stale 200s after permission loss, workspace switch, or account switch (#7829). */
export function createAgentOwnerNotificationsReader(options: GuardedQueryOptions = {}): AgentOwnerNotificationsReader {
  const query = createGuardedQuery<AgentOwnerNotification[]>(options);
  return {
    getState: () => query.getState(),
    notifications: () => {
      const state = query.getState();
      return state.status === "granted" ? state.data : [];
    },
    profileChangedNotice: (agentMemberId, viewerMemberId) => {
      const state = query.getState();
      return state.status === "granted" ? selectTeamProfileChangedNotification(state.data, agentMemberId, viewerMemberId) : null;
    },
    subscribe: (listener) => query.subscribe(listener),
    read: (workspaceId, { viewerMemberId, ...apiOptions } = {}) =>
      query.run(
        ({ signal }) => listAgentOwnerNotifications(workspaceId, { ...apiOptions, signal }),
        { scopeKey: agentOwnerNotificationsScopeKey(workspaceId, apiOptions.agentMemberId, viewerMemberId) }
      ),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}
