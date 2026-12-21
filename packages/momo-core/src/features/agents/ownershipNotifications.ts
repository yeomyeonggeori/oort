import { listAgentOwnershipNotifications, type AgentOwnershipNotification, type ListAgentOwnershipNotificationsOptions } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

/** Scope key isolating ownership-notification reads by workspace. */
export function agentOwnershipNotificationsScopeKey(workspaceId: string): string {
  return `agent-ownership-notifications:${workspaceId.trim().toLowerCase()}`;
}

const sameNotifications = (a: readonly AgentOwnershipNotification[], b: readonly AgentOwnershipNotification[]) =>
  a.length === b.length && a.every((n, i) =>
    n.id === b[i].id && n.transitionId === b[i].transitionId && n.agentMemberId === b[i].agentMemberId &&
    n.transitionKind === b[i].transitionKind && n.teamMemoryAllowed === b[i].teamMemoryAllowed &&
    n.summaryLine === b[i].summaryLine && n.createdAtMs === b[i].createdAtMs && n.readAtMs === b[i].readAtMs &&
    n.remainingGrants.length === b[i].remainingGrants.length && n.remainingGrants.every((g, j) => {
      const o = b[i].remainingGrants[j];
      return g.grantId === o.grantId && g.channelId === o.channelId && g.channelName === o.channelName && g.channelVisible === o.channelVisible && g.tier === o.tier;
    }));

export interface AgentOwnershipNotificationsReader {
  getState(): GuardedQueryState<AgentOwnershipNotification[]>; notifications(): AgentOwnershipNotification[]; appliedCount(): number;
  subscribe(listener: (state: GuardedQueryState<AgentOwnershipNotification[]>) => void): () => void;
  read(workspaceId: string, options?: Omit<ListAgentOwnershipNotificationsOptions, "signal">): Promise<GuardedQuerySettleResult<AgentOwnershipNotification[]>>;
  onChannelLeave(): void; purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<AgentOwnershipNotification[]>;
}

/** Guarded reader replacing snapshots without merging prior names, deduping reloads, and purging on leave/switch (#7882). */
export function createAgentOwnershipNotificationsReader(options: GuardedQueryOptions = {}): AgentOwnershipNotificationsReader {
  const query = createGuardedQuery<AgentOwnershipNotification[]>(options);
  let applied = 0;
  return {
    getState: () => query.getState(), appliedCount: () => applied, subscribe: (l) => query.subscribe(l),
    notifications: () => { const s = query.getState(); return s.status === "granted" ? s.data : []; },
    async read(workspaceId, readOptions = {}) {
      const scopeKey = agentOwnershipNotificationsScopeKey(workspaceId);
      let unchanged = false;
      const result = await query.run(async ({ signal }) => {
        const next = await listAgentOwnershipNotifications(workspaceId, { ...readOptions, signal });
        const cur = query.getState();
        unchanged = cur.status === "granted" && cur.scopeKey === scopeKey && sameNotifications(cur.data, next);
        return unchanged && cur.status === "granted" ? cur.data : next;
      }, { scopeKey });
      if (result.applied && result.state.status === "granted" && !unchanged) applied += 1;
      return result;
    },
    onChannelLeave: () => { query.purgeScope(); }, purgeScope: (k) => { query.purgeScope(k); }, syncSession: () => query.syncSession(),
  };
}
