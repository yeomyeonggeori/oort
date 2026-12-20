import { listAgentOwnerNotifications, type AgentOwnerNotification, type ListAgentOwnerNotificationsOptions } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

/** Scope key isolating owner-notification reads by workspace and optional agent filter. */
export function agentOwnerNotificationsScopeKey(workspaceId: string, agentMemberId?: string): string {
  return `agent-owner-notifications:${workspaceId.trim().toLowerCase()}:${agentMemberId?.trim().toLowerCase() ?? ""}`;
}

export interface AgentOwnerNotificationsReader {
  getState(): GuardedQueryState<AgentOwnerNotification[]>;
  notifications(): AgentOwnerNotification[];
  subscribe(listener: (state: GuardedQueryState<AgentOwnerNotification[]>) => void): () => void;
  read(workspaceId: string, options?: Omit<ListAgentOwnerNotificationsOptions, "signal">): Promise<GuardedQuerySettleResult<AgentOwnerNotification[]>>;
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
    subscribe: (listener) => query.subscribe(listener),
    read: (workspaceId, readOptions = {}) =>
      query.run(
        ({ signal }) => listAgentOwnerNotifications(workspaceId, { ...readOptions, signal }),
        { scopeKey: agentOwnerNotificationsScopeKey(workspaceId, readOptions.agentMemberId) }
      ),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}
