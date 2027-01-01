import { listArchivedChannels, type Channel, type ListArchivedChannelsOptions } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";
import { compareChannelNames } from "./nameCollation";

/** Scope key isolating archived-channel reads from default channel lists. */
export const archivedChannelsScopeKey = (workspaceId: string): string => `archived-channels:${workspaceId.trim().toLowerCase()}`;

/** Sort archived channels using ADR-0225 locale collation with deterministic id tie-break. */
export function sortArchivedChannels(channels: readonly Channel[], locale: string): Channel[] {
  const byName = compareChannelNames(locale);
  return [...channels].sort((a, b) => byName(a.name ?? "", b.name ?? "") || a.id.localeCompare(b.id));
}

function sameArchivedChannels(a: readonly Channel[], b: readonly Channel[]): boolean {
  return a.length === b.length && a.every((r, i) => {
    const o = b[i];
    return r.id === o.id && r.workspaceId === o.workspaceId && r.kind === o.kind && r.name === o.name &&
      r.topic === o.topic && r.archivedAtMs === o.archivedAtMs && r.muted === o.muted && r.mutedUntilMs === o.mutedUntilMs &&
      r.browseListed === o.browseListed && r.isDefault === o.isDefault &&
      r.activeHuddle?.huddleId === o.activeHuddle?.huddleId && r.activeHuddle?.participantCount === o.activeHuddle?.participantCount;
  });
}

export interface ArchivedChannelsReader {
  getState(): GuardedQueryState<Channel[]>; channels(locale?: string): Channel[]; appliedCount(): number;
  subscribe(listener: (state: GuardedQueryState<Channel[]>) => void): () => void;
  read(workspaceId: string, options?: Omit<ListArchivedChannelsOptions, "signal">): Promise<GuardedQuerySettleResult<Channel[]>>;
  onMembershipChange(): void; purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<Channel[]>;
}

/** Guarded archived-channel reader: replaces snapshots without backfilling past names and blocks stale/denied replies (#7883). */
export function createArchivedChannelsReader(options: GuardedQueryOptions = {}): ArchivedChannelsReader {
  const query = createGuardedQuery<Channel[]>(options);
  let applied = 0, lastGranted: Channel[] | undefined;
  query.subscribe((state) => {
    if (state.status !== "granted") { lastGranted = undefined; return; }
    if (state.data !== lastGranted) { lastGranted = state.data; applied += 1; }
  });
  return {
    getState: () => query.getState(),
    channels: (locale) => { const s = query.getState(); return s.status !== "granted" ? [] : locale === undefined ? s.data : sortArchivedChannels(s.data, locale); },
    appliedCount: () => applied, subscribe: (listener) => query.subscribe(listener),
    read: (workspaceId, readOptions = {}) => {
      const scopeKey = archivedChannelsScopeKey(workspaceId);
      return query.run(async ({ signal }) => {
        const next = await listArchivedChannels(workspaceId, { ...readOptions, signal }), cur = query.getState();
        return cur.status === "granted" && cur.scopeKey === scopeKey && sameArchivedChannels(cur.data, next) ? cur.data : next;
      }, { scopeKey });
    },
    onMembershipChange: () => { query.purgeScope(); }, purgeScope: (k) => { query.purgeScope(k); }, syncSession: () => query.syncSession(),
  };
}
