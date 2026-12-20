import { getChannelAgentReadGrant, type ChannelReadGrant, type ChannelReadGrantResponse, type ChannelReadTier } from "../../lib/api";
import { createGuardedQuery, sameSessionStamp, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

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

/** ADR-0229 R24 read-grant authority check: never applies the public-channel fallback to private channels. */
export function judgeChannelReadGrantReadAccess(input: ChannelReadGrantAccessInput): ChannelReadGrantAccessVerdict {
  if (input.channelKind === "dm") return "not_found";
  if (input.workspaceRole === "guest") return "forbidden";
  if (input.channelRole !== null) return isAdminRole(input.workspaceRole) || isAdminRole(input.channelRole) ? "allowed" : "forbidden";
  if (input.channelKind === "private") return "not_found";
  return isAdminRole(input.workspaceRole) && !input.channelHasInChannelApprover ? "allowed" : "forbidden";
}
/** Keep `effectiveTier` and `storedGrant` separate; never raise tier from stored grant when the layer is off. */
export function resolveChannelAgentReadGrantView(response: ChannelReadGrantResponse, options: { accessLayerEnabled?: boolean } = {}): ChannelAgentReadGrantView {
  const accessLayerEnabled = options.accessLayerEnabled !== false;
  return { channelId: response.channelId, agentMemberId: response.agentMemberId, effectiveTier: accessLayerEnabled ? response.effectiveTier : "mention_thread", storedGrant: response.grant, lastRevokedAtMs: response.lastRevokedAtMs, accessLayerEnabled };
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
  const query = createGuardedQuery<ChannelAgentReadGrantView>(queryOptions);
  let trackedEpoch = query.getState().scopeEpoch, trackedSession = query.getState().session, observedRevokedAtMs: number | null = null;
  const syncWatermark = (state: GuardedQueryState<ChannelAgentReadGrantView>): void => {
    if (state.scopeEpoch !== trackedEpoch || !sameSessionStamp(state.session, trackedSession)) { trackedEpoch = state.scopeEpoch; trackedSession = state.session; observedRevokedAtMs = null; }
  };
  const currentView = (): ChannelAgentReadGrantView | null => { const state = query.getState(); syncWatermark(state); return state.status === "granted" ? state.data : null; };
  return {
    getState: () => { const state = query.getState(); syncWatermark(state); return state; },
    view: currentView, effectiveTier: () => currentView()?.effectiveTier ?? null, storedGrant: () => currentView()?.storedGrant ?? null,
    subscribe: (listener) => query.subscribe(listener),
    async read(workspaceId, channelId, agentId) {
      const ticket = query.begin({ scopeKey: channelAgentReadGrantScopeKey(workspaceId, channelId, agentId) });
      syncWatermark(query.getState());
      try {
        const res = await getChannelAgentReadGrant(workspaceId, channelId, agentId);
        const state = query.getState(); syncWatermark(state);
        const locked = state.deniedAtSeq !== null && ticket.seq <= state.deniedAtSeq;
        if (!locked && state.scopeEpoch === ticket.scopeEpoch && sameSessionStamp(state.session, ticket.session) && isStaleReadGrantAfterRevocation(res, observedRevokedAtMs)) return { state, applied: false, discardReason: "stale_seq" };
        const settled = query.succeed(ticket, resolveChannelAgentReadGrantView(res, { accessLayerEnabled }));
        if (settled.applied && res.lastRevokedAtMs !== null) observedRevokedAtMs = Math.max(observedRevokedAtMs ?? res.lastRevokedAtMs, res.lastRevokedAtMs);
        return settled;
      } catch (error) { return query.settleFailure(ticket, error); }
    },
    purgeScope: (nextScopeKey) => { syncWatermark(query.purgeScope(nextScopeKey)); },
    syncSession: () => { const state = query.syncSession(); syncWatermark(state); return state; },
  };
}
