import { archiveChannel, buildUnarchiveChannelBody, unarchiveChannel, type Channel, type UnarchiveChannelOptions } from "../../lib/api";
import { createGuardedQuery, sameSessionStamp, snapshotSessionStamp, type GuardedQueryDiscardReason, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";
import { sessionStamp } from "../../lib/sessionStamp";

/** Scope key isolating channel archive/unarchive transitions and local channel list by workspace. */
export const channelArchiveScopeKey = (workspaceId: string): string => `channel-archive:${workspaceId.trim().toLowerCase()}`;

/** Replace only the matching `(workspaceId, id)` row; append on restore only when absent; never mutate caller array. */
export function applyChannelArchiveUpdate(channels: readonly Channel[], updated: Channel): Channel[] {
  const id = updated.id.toLowerCase(), ws = updated.workspaceId.toLowerCase();
  const idx = channels.findIndex((row) => row.id.toLowerCase() === id && row.workspaceId.toLowerCase() === ws);
  if (idx >= 0) { const next = channels.slice(); next[idx] = updated; return next; }
  return updated.archivedAtMs === undefined ? [...channels, updated] : channels.slice();
}

export interface ChannelArchiveActionResult extends GuardedQuerySettleResult<Channel> { readonly error: unknown; readonly channels: readonly Channel[] }
export interface ChannelArchiveController {
  getState(): GuardedQueryState<Channel>; channels(): readonly Channel[]; lastChannel(): Channel | null;
  setChannels(workspaceId: string, rows: readonly Channel[]): void; subscribe(listener: (state: GuardedQueryState<Channel>) => void): () => void;
  archive(workspaceId: string, channelId: string): Promise<ChannelArchiveActionResult>;
  unarchive(workspaceId: string, channelId: string, options?: Omit<UnarchiveChannelOptions, "signal">): Promise<ChannelArchiveActionResult>;
  purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<Channel>;
}

/** Guarded controller keeping local channel list immutable on refusals, failures, and late 200s (#7884). */
export function createChannelArchiveController(options: GuardedQueryOptions = {}): ChannelArchiveController {
  const readStamp = options.readSessionStamp ?? sessionStamp, query = createGuardedQuery<Channel>(options);
  let listScopeKey = options.scopeKey ?? "", listSession = snapshotSessionStamp(readStamp()), list: readonly Channel[] = [];
  const syncBoundary = (nextScopeKey?: string): void => {
    const current = snapshotSessionStamp(readStamp());
    if (!sameSessionStamp(listSession, current) || (nextScopeKey !== undefined && nextScopeKey !== listScopeKey)) {
      list = []; listSession = current; if (nextScopeKey !== undefined) listScopeKey = nextScopeKey;
    }
  };
  const execute = async (workspaceId: string, runAction: (signal: AbortSignal) => Promise<Channel>): Promise<ChannelArchiveActionResult> => {
    const scopeKey = channelArchiveScopeKey(workspaceId); syncBoundary(scopeKey);
    let caught: unknown = undefined;
    const settled = await query.run(async ({ signal }) => { try { return await runAction(signal); } catch (err) { caught = err; throw err; } }, { scopeKey });
    syncBoundary();
    const currentState = query.getState();
    const boundaryMatches =
      currentState === settled.state &&
      listScopeKey === scopeKey &&
      sameSessionStamp(listSession, settled.state.session);
    if (!boundaryMatches) {
      const discardReason: GuardedQueryDiscardReason =
        !sameSessionStamp(listSession, settled.state.session) ||
        !sameSessionStamp(currentState.session, settled.state.session) ||
        (!settled.applied && settled.discardReason === "session_mismatch")
          ? "session_mismatch"
          : listScopeKey !== scopeKey || currentState.scopeKey !== scopeKey || currentState.scopeEpoch !== settled.state.scopeEpoch
            ? "scope_mismatch"
            : currentState.status === "denied"
              ? "denied_lock"
              : (settled.discardReason ?? "stale_seq");
      return { state: currentState, applied: false, discardReason, error: caught, channels: list };
    }
    if (settled.applied && settled.state.status === "granted") list = applyChannelArchiveUpdate(list, settled.state.data);
    return { ...settled, error: caught, channels: list };
  };
  return {
    getState: () => { syncBoundary(); return query.getState(); }, channels: () => { syncBoundary(); query.getState(); return list; },
    lastChannel: () => { syncBoundary(); const s = query.getState(); return s.status === "granted" ? s.data : null; },
    setChannels(workspaceId, rows) {
      const ws = workspaceId.trim().toLowerCase(), scopeKey = channelArchiveScopeKey(ws), current = snapshotSessionStamp(readStamp());
      const needsPurge = query.getState().scopeKey !== scopeKey || !sameSessionStamp(listSession, current);
      listScopeKey = scopeKey; listSession = current; list = rows.filter((row) => row.workspaceId.trim().toLowerCase() === ws);
      if (needsPurge) query.purgeScope(scopeKey);
    },
    subscribe: (listener) => query.subscribe(listener),
    archive: (workspaceId, channelId) => execute(workspaceId, (signal) => archiveChannel(workspaceId, channelId, { signal })),
    unarchive: async (workspaceId, channelId, unarchiveOptions = {}) => { buildUnarchiveChannelBody(unarchiveOptions); return execute(workspaceId, (signal) => unarchiveChannel(workspaceId, channelId, { ...unarchiveOptions, signal })); },
    purgeScope(nextScopeKey) { list = []; if (nextScopeKey !== undefined) listScopeKey = nextScopeKey; listSession = snapshotSessionStamp(readStamp()); query.purgeScope(nextScopeKey); },
    syncSession() { syncBoundary(); return query.syncSession(); },
  };
}
