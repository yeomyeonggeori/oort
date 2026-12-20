import { getChannelAgentReadGrant, type ChannelReadGrant, type ChannelReadGrantResponse, type ChannelReadTier } from "../../lib/api";
import {
  beginGuardedQuery,
  DEFAULT_GUARDED_DENIED_STATUSES,
  initialGuardedQueryState,
  purgeScope,
  sameSessionStamp,
  settleGuardedFailure,
  settleGuardedSuccess,
  syncGuardedSession,
  type GuardedQueryOptions,
  type GuardedQuerySettleResult,
  type GuardedQueryState,
} from "../../lib/guardedQuery";
import { sessionStamp } from "../../lib/sessionStamp";

export type ChannelReadGrantCallerRole = "owner" | "admin" | "member" | "guest";
export type ChannelReadGrantChannelKind = "public" | "private" | "dm";
export type ChannelReadGrantAccessVerdict = "allowed" | "forbidden" | "not_found";
export interface ChannelReadGrantAccessInput { workspaceRole: ChannelReadGrantCallerRole; channelKind: ChannelReadGrantChannelKind; channelRole: ChannelReadGrantCallerRole | null; channelHasInChannelApprover: boolean }
export interface ChannelAgentReadGrantView { readonly channelId: string; readonly agentMemberId: string; readonly effectiveTier: ChannelReadTier; readonly storedGrant: ChannelReadGrant | null; readonly lastRevokedAtMs: number | null; readonly accessLayerEnabled: boolean }
export interface ChannelAgentReadGrantReaderOptions extends GuardedQueryOptions { readonly accessLayerEnabled?: boolean }
export interface ChannelAgentReadGrantReader {
  getState(): GuardedQueryState<ChannelAgentReadGrantView>; view(): ChannelAgentReadGrantView | null;
  effectiveTier(): ChannelReadTier | null; storedGrant(): ChannelReadGrant | null;
  subscribe(listener: (state: GuardedQueryState<ChannelAgentReadGrantView>) => void): () => void;
  read(workspaceId: string, channelId: string, agentId: string): Promise<GuardedQuerySettleResult<ChannelAgentReadGrantView>>;
  purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<ChannelAgentReadGrantView>;
}

const isAdminRole = (role: ChannelReadGrantCallerRole | null): boolean => role === "owner" || role === "admin";

function finishStaleLatestState<T>(state: GuardedQueryState<T>, settledSeq: number): GuardedQueryState<T> {
  switch (state.status) {
    case "granted": return { ...state, settledSeq, fetching: false };
    case "denied": return { ...state, settledSeq, fetching: false };
    case "error": return { ...state, settledSeq, fetching: false };
    case "checking": return { ...state, settledSeq, fetching: false };
  }
}

/** ADR-0229 R24 read-grant authority check: never applies the public-channel fallback to private channels. */
export function judgeChannelReadGrantReadAccess(input: ChannelReadGrantAccessInput): ChannelReadGrantAccessVerdict {
  if (input.channelKind === "dm") return "not_found";
  if (input.workspaceRole === "guest") return "forbidden";
  if (input.channelRole !== null) return isAdminRole(input.workspaceRole) || isAdminRole(input.channelRole) ? "allowed" : "forbidden";
  if (input.channelKind === "private") return "not_found";
  return isAdminRole(input.workspaceRole) && !input.channelHasInChannelApprover ? "allowed" : "forbidden";
}
/** Keep server `effectiveTier` and `storedGrant` separate in both on/off states; never replace `effectiveTier` with `grant.tier`. */
export function resolveChannelAgentReadGrantView(response: ChannelReadGrantResponse, options: { accessLayerEnabled?: boolean } = {}): ChannelAgentReadGrantView {
  const accessLayerEnabled = options.accessLayerEnabled !== false;
  return { channelId: response.channelId, agentMemberId: response.agentMemberId, effectiveTier: response.effectiveTier, storedGrant: response.grant, lastRevokedAtMs: response.lastRevokedAtMs, accessLayerEnabled };
}
/** True when a response for the same target predates an already-observed revocation timestamp. */
export function isStaleReadGrantAfterRevocation(next: ChannelReadGrantResponse, observedRevokedAtMs: number | null): boolean {
  if (observedRevokedAtMs === null) return false;
  if (next.lastRevokedAtMs === null || next.lastRevokedAtMs < observedRevokedAtMs) return true;
  return next.grant !== null && next.grant.approvedAtMs <= observedRevokedAtMs;
}
/** Scope key isolating channel read-grant reads by workspace, channel, and target agent. */
export function channelAgentReadGrantScopeKey(workspaceId: string, channelId: string, agentId: string): string {
  return `channel-agent-read-grant:${workspaceId.trim().toLowerCase()}:${channelId.trim().toLowerCase()}:${agentId.trim().toLowerCase()}`;
}
/** Guarded reader separating effective tier & stored grant and preventing pre-revocation grant revival (#7887). */
export function createChannelAgentReadGrantReader(options: ChannelAgentReadGrantReaderOptions = {}): ChannelAgentReadGrantReader {
  const { accessLayerEnabled, ...queryOptions } = options;
  const readStamp = queryOptions.readSessionStamp ?? sessionStamp;
  const deniedStatuses = queryOptions.deniedStatuses ?? DEFAULT_GUARDED_DENIED_STATUSES;
  const listeners = new Set<(state: GuardedQueryState<ChannelAgentReadGrantView>) => void>();
  let state: GuardedQueryState<ChannelAgentReadGrantView> = initialGuardedQueryState({ scopeKey: queryOptions.scopeKey, session: readStamp() });
  let lastNotifiedState: GuardedQueryState<ChannelAgentReadGrantView> = state;
  let trackedEpoch = state.scopeEpoch, trackedSession = state.session, observedRevokedAtMs: number | null = null;
  const syncWatermark = (next: GuardedQueryState<ChannelAgentReadGrantView>): void => {
    if (next.scopeEpoch !== trackedEpoch || !sameSessionStamp(next.session, trackedSession)) { trackedEpoch = next.scopeEpoch; trackedSession = next.session; observedRevokedAtMs = null; }
  };
  const commit = (next: GuardedQueryState<ChannelAgentReadGrantView>, notify: boolean): GuardedQueryState<ChannelAgentReadGrantView> => {
    if (next !== state) state = next;
    syncWatermark(state);
    if (notify && state !== lastNotifiedState) {
      lastNotifiedState = state;
      for (const listener of [...listeners]) listener(state);
    }
    return state;
  };
  const getSyncedState = (notify: boolean): GuardedQueryState<ChannelAgentReadGrantView> => commit(syncGuardedSession(state, readStamp()), notify);
  const currentView = (): ChannelAgentReadGrantView | null => { const current = getSyncedState(false); return current.status === "granted" ? current.data : null; };
  return {
    getState: () => getSyncedState(false),
    view: currentView, effectiveTier: () => currentView()?.effectiveTier ?? null, storedGrant: () => currentView()?.storedGrant ?? null,
    subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
    async read(workspaceId, channelId, agentId) {
      const begun = beginGuardedQuery(state, { scopeKey: channelAgentReadGrantScopeKey(workspaceId, channelId, agentId), session: readStamp() });
      commit(begun.state, true);
      const { ticket } = begun;
      try {
        const res = await getChannelAgentReadGrant(workspaceId, channelId, agentId);
        const synced = getSyncedState(false);
        if (!sameSessionStamp(ticket.session, synced.session)) { commit(synced, true); return { state: synced, applied: false, discardReason: "session_mismatch" }; }
        if (ticket.scopeKey !== synced.scopeKey || ticket.scopeEpoch !== synced.scopeEpoch || ticket.seq <= synced.minValidSeq) { commit(synced, true); return { state: synced, applied: false, discardReason: "scope_mismatch" }; }
        if (synced.deniedAtSeq !== null && ticket.seq <= synced.deniedAtSeq) { commit(synced, true); return { state: synced, applied: false, discardReason: "denied_lock" }; }
        if (ticket.seq <= 0 || ticket.seq > synced.issuedSeq || ticket.seq < synced.issuedSeq || ticket.seq <= synced.settledSeq) { commit(synced, true); return { state: synced, applied: false, discardReason: "stale_seq" }; }
        if (isStaleReadGrantAfterRevocation(res, observedRevokedAtMs)) {
          const nextState = finishStaleLatestState(synced, ticket.seq);
          commit(nextState, true);
          return { state: nextState, applied: false, discardReason: "stale_seq" };
        }
        const settled = settleGuardedSuccess(synced, ticket, resolveChannelAgentReadGrantView(res, { accessLayerEnabled }), synced.session);
        commit(settled.state, true);
        if (settled.applied && res.lastRevokedAtMs !== null) observedRevokedAtMs = Math.max(observedRevokedAtMs ?? res.lastRevokedAtMs, res.lastRevokedAtMs);
        return settled;
      } catch (error) {
        const settled = settleGuardedFailure(state, ticket, error, { deniedStatuses, currentSession: readStamp() });
        commit(settled.state, true);
        return settled;
      }
    },
    purgeScope: (nextScopeKey) => { commit(purgeScope(state, { scopeKey: nextScopeKey, session: readStamp() }), true); },
    syncSession: () => getSyncedState(true),
  };
}
