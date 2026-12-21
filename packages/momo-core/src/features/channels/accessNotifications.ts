import { listChannelAccessNotifications, type ChannelAccessNotification, type ListChannelAccessNotificationsOptions } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

/** Scope key isolating channel-access notification reads by workspace. */
export function channelAccessNotificationsScopeKey(workspaceId: string): string {
  return `channel-access-notifications:${workspaceId.trim().toLowerCase()}`;
}

export interface ChannelAccessNotificationsReader {
  getState(): GuardedQueryState<ChannelAccessNotification[]>;
  notifications(): ChannelAccessNotification[];
  subscribe(listener: (state: GuardedQueryState<ChannelAccessNotification[]>) => void): () => void;
  read(workspaceId: string, options?: Omit<ListChannelAccessNotificationsOptions, "signal">): Promise<GuardedQuerySettleResult<ChannelAccessNotification[]>>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<ChannelAccessNotification[]>;
}

/** Guarded reader blocking stale 200s after role revocation, account switch, or workspace switch (#7892). */
export function createChannelAccessNotificationsReader(options: GuardedQueryOptions = {}): ChannelAccessNotificationsReader {
  const query = createGuardedQuery<ChannelAccessNotification[]>(options);
  return {
    getState: () => query.getState(),
    notifications: () => { const s = query.getState(); return s.status === "granted" ? s.data : []; },
    subscribe: (listener) => query.subscribe(listener),
    read: (workspaceId, readOptions = {}) =>
      query.run(({ signal }) => listChannelAccessNotifications(workspaceId, { ...readOptions, signal }), { scopeKey: channelAccessNotificationsScopeKey(workspaceId) }),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}
