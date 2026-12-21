import { ApiError, downgradeChannelAgentReadGrant, isChannelReadGrantUpgradeConflict, isWideChannelReadTier, revokeChannelAgentReadGrant, uuidEq, type ChannelReadGrant, type ChannelReadTier } from "../../lib/api";
import { beginGuardedQuery, DEFAULT_GUARDED_DENIED_STATUSES, initialGuardedQueryState, purgeScope as purgeGuardedScope, sameSessionStamp, settleGuardedFailure, settleGuardedSuccess, syncGuardedSession, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState, type GuardedQueryTicket } from "../../lib/guardedQuery";
import { sessionStamp } from "../../lib/sessionStamp";
import { WireShapeError } from "../../lib/wire";

export type ChannelAgentReadGrantMutationAction = "downgrade" | "revoke";
export type ChannelAgentReadGrantMutationFailureKind = "upgrade_conflict" | "forbidden" | "not_found" | "unauthorized" | "error";
export type ChannelAgentReadGrantMutationOutcome = "downgraded" | "revoked" | "unchanged" | ChannelAgentReadGrantMutationFailureKind | "discarded";
export interface ChannelAgentReadGrantMutationView {
  readonly action: ChannelAgentReadGrantMutationAction; readonly channelId: string; readonly agentMemberId: string; readonly previousTier: ChannelReadTier; readonly effectiveTier: ChannelReadTier;
  readonly changed: boolean; readonly liveGrant: ChannelReadGrant | null; readonly revokedGrant: ChannelReadGrant | null; readonly lastRevokedAtMs: number | null; readonly hasWideRead: boolean;
}
export interface ChannelAgentReadGrantMutationResult extends GuardedQuerySettleResult<ChannelAgentReadGrantMutationView> { readonly outcome: ChannelAgentReadGrantMutationOutcome; readonly failureKind: ChannelAgentReadGrantMutationFailureKind | null; readonly notifiedChange: boolean }
export interface ChannelAgentReadGrantMutationControllerOptions extends GuardedQueryOptions { readonly onChange?: (view: ChannelAgentReadGrantMutationView) => void }
export interface ChannelAgentReadGrantMutationController {
  getState(): GuardedQueryState<ChannelAgentReadGrantMutationView>; view(): ChannelAgentReadGrantMutationView | null; liveGrant(): ChannelReadGrant | null; effectiveTier(): ChannelReadTier | null; hasWideRead(): boolean; changeCount(): number;
  subscribe(listener: (state: GuardedQueryState<ChannelAgentReadGrantMutationView>) => void): () => void;
  downgrade(workspaceId: string, channelId: string, agentId: string, tier: ChannelReadTier): Promise<ChannelAgentReadGrantMutationResult>; revoke(workspaceId: string, channelId: string, agentId: string): Promise<ChannelAgentReadGrantMutationResult>;
  purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<ChannelAgentReadGrantMutationView>;
}
export const channelAgentReadGrantMutationScopeKey = (workspaceId: string, channelId: string, agentId: string): string => `channel-agent-read-grant-mutation:${workspaceId.trim().toLowerCase()}:${channelId.trim().toLowerCase()}:${agentId.trim().toLowerCase()}`;
export const hasWideChannelReadAccess = (effectiveTier: ChannelReadTier, grant: ChannelReadGrant | null): boolean => grant !== null && grant.revokedAtMs === null && isWideChannelReadTier(effectiveTier) && grant.tier === effectiveTier;
export const classifyChannelReadGrantMutationFailure = (error: unknown): ChannelAgentReadGrantMutationFailureKind =>
  isChannelReadGrantUpgradeConflict(error) ? "upgrade_conflict" : error instanceof ApiError ? (error.status === 401 ? "unauthorized" : error.status === 403 ? "forbidden" : error.status === 404 ? "not_found" : "error") : "error";
export const isStaleDowngradeAfterRevocation = (grant: ChannelReadGrant | null, observedRevokedAtMs: number | null): boolean => observedRevokedAtMs !== null && grant !== null && grant.approvedAtMs <= observedRevokedAtMs;
const preservesApprovalOrigin = (prior: ChannelReadGrant | null, next: ChannelReadGrant | null): boolean => !prior || !next || !uuidEq(prior.id, next.id) || ((prior.approvedByMemberId === null ? next.approvedByMemberId === null : uuidEq(prior.approvedByMemberId, next.approvedByMemberId ?? undefined)) && prior.approvedAtMs === next.approvedAtMs);
/** Guarded controller for read-grant downgrade/revoke: preserves revocation timestamps across request order, blocks stale pre-revocation downgrades, 403/404 lock escapes, and duplicate change alerts (#7888). */
export function createChannelAgentReadGrantMutationController(options: ChannelAgentReadGrantMutationControllerOptions = {}): ChannelAgentReadGrantMutationController {
  const readStamp = options.readSessionStamp ?? sessionStamp;
  const deniedStatuses = options.deniedStatuses ?? DEFAULT_GUARDED_DENIED_STATUSES;
  const listeners = new Set<(state: GuardedQueryState<ChannelAgentReadGrantMutationView>) => void>();
  const controllers = new Map<number, AbortController>();
  const observedRevokedAtByScope = new Map<string, number>();

  let state: GuardedQueryState<ChannelAgentReadGrantMutationView> = initialGuardedQueryState({ scopeKey: options.scopeKey, session: readStamp() });
  let lastNotifiedState: GuardedQueryState<ChannelAgentReadGrantMutationView> = state;
  let changes = 0;

  const observedRevokedAt = (scopeKey: string): number | null => observedRevokedAtByScope.get(scopeKey) ?? null;
  const recordObservedRevokedAt = (scopeKey: string, revokedAtMs: number | null): number | null => {
    const prev = observedRevokedAt(scopeKey);
    if (revokedAtMs === null) return prev;
    const next = prev === null ? revokedAtMs : Math.max(prev, revokedAtMs);
    observedRevokedAtByScope.set(scopeKey, next);
    return next;
  };
  const abortInvalidated = (minValidSeq: number): void => {
    for (const [seq, c] of [...controllers.entries()]) if (seq <= minValidSeq) { controllers.delete(seq); c.abort(); }
  };
  const commit = (next: GuardedQueryState<ChannelAgentReadGrantMutationView>, notify: boolean): GuardedQueryState<ChannelAgentReadGrantMutationView> => {
    if (next !== state) {
      const prev = state;
      state = next;
      if (!sameSessionStamp(prev.session, next.session)) observedRevokedAtByScope.clear();
      if (next.scopeEpoch !== prev.scopeEpoch) abortInvalidated(next.minValidSeq);
    }
    if (notify && state !== lastNotifiedState) {
      lastNotifiedState = state;
      for (const listener of [...listeners]) listener(state);
    }
    return state;
  };
  const syncState = (notify = false): GuardedQueryState<ChannelAgentReadGrantMutationView> => commit(syncGuardedSession(state, readStamp()), notify);
  const currentView = (): ChannelAgentReadGrantMutationView | null => { const s = syncState(false); return s.status === "granted" ? s.data : null; };

  const settleSuccess = (ticket: GuardedQueryTicket, nextView: ChannelAgentReadGrantMutationView): GuardedQuerySettleResult<ChannelAgentReadGrantMutationView> => {
    const currentSession = readStamp();
    const synced = commit(syncGuardedSession(state, currentSession), true);
    if (!sameSessionStamp(ticket.session, synced.session)) return { state: synced, applied: false, discardReason: "session_mismatch" };
    if (ticket.scopeKey !== synced.scopeKey || ticket.scopeEpoch !== synced.scopeEpoch || ticket.seq <= synced.minValidSeq) return { state: synced, applied: false, discardReason: "scope_mismatch" };
    if (ticket.seq <= 0 || ticket.seq > synced.issuedSeq) return { state: synced, applied: false, discardReason: "stale_seq" };
    if (synced.deniedAtSeq !== null && ticket.seq <= synced.deniedAtSeq) return { state: synced, applied: false, discardReason: "denied_lock" };

    if (nextView.action === "revoke") {
      const latestRevokedAtMs = recordObservedRevokedAt(ticket.scopeKey, nextView.lastRevokedAtMs);
      const view: ChannelAgentReadGrantMutationView = latestRevokedAtMs === nextView.lastRevokedAtMs ? nextView : { ...nextView, lastRevokedAtMs: latestRevokedAtMs };
      const supersedesCurrentGrant = synced.status === "granted" && isStaleDowngradeAfterRevocation(synced.data.liveGrant, latestRevokedAtMs);
      if (ticket.seq > synced.settledSeq || supersedesCurrentGrant) {
        const nextSettledSeq = Math.max(synced.settledSeq, ticket.seq);
        const nextState: GuardedQueryState<ChannelAgentReadGrantMutationView> = {
          status: "granted", data: view, error: undefined, deniedStatus: null, deniedAtSeq: null,
          scopeKey: synced.scopeKey, scopeEpoch: synced.scopeEpoch, session: synced.session,
          issuedSeq: synced.issuedSeq, settledSeq: nextSettledSeq, minValidSeq: synced.minValidSeq,
          fetching: synced.issuedSeq > nextSettledSeq,
        };
        return { state: commit(nextState, true), applied: true, discardReason: null };
      }
      return { state: synced, applied: false, discardReason: "stale_seq" };
    }

    const latestRevokedAtMs = observedRevokedAt(ticket.scopeKey);
    if (isStaleDowngradeAfterRevocation(nextView.liveGrant, latestRevokedAtMs)) {
      const nextState = synced.fetching && ticket.seq === synced.issuedSeq ? commit({ ...synced, fetching: false }, true) : synced;
      return { state: nextState, applied: false, discardReason: "stale_seq" };
    }
    const view: ChannelAgentReadGrantMutationView = latestRevokedAtMs === nextView.lastRevokedAtMs ? nextView : { ...nextView, lastRevokedAtMs: latestRevokedAtMs };
    const settled = settleGuardedSuccess(synced, ticket, view, currentSession);
    commit(settled.state, true);
    return settled;
  };

  async function runAction(scopeKey: string, exec: (signal: AbortSignal, priorGrant: ChannelReadGrant | null) => Promise<ChannelAgentReadGrantMutationView>): Promise<ChannelAgentReadGrantMutationResult> {
    const session = readStamp();
    const before = commit(syncGuardedSession(state, session), false);
    const priorGrant = before.scopeKey === scopeKey && before.status === "granted" ? before.data.liveGrant : null;
    const started = beginGuardedQuery(before, { scopeKey, session });
    commit(started.state, true);
    const ticket = started.ticket, abortCtrl = new AbortController();
    controllers.set(ticket.seq, abortCtrl);
    try {
      const nextView = await exec(abortCtrl.signal, priorGrant);
      const settled = settleSuccess(ticket, nextView);
      if (!settled.applied) return { ...settled, outcome: "discarded", failureKind: null, notifiedChange: false };
      const appliedView = settled.state.status === "granted" ? settled.state.data : nextView;
      if (!appliedView.changed) return { ...settled, outcome: "unchanged", failureKind: null, notifiedChange: false };
      changes += 1; options.onChange?.(appliedView);
      return { ...settled, outcome: appliedView.action === "downgrade" ? "downgraded" : "revoked", failureKind: null, notifiedChange: true };
    } catch (error) {
      const settled = settleGuardedFailure(state, ticket, error, { deniedStatuses, currentSession: readStamp() });
      commit(settled.state, true);
      if (!settled.applied) return { ...settled, outcome: "discarded", failureKind: null, notifiedChange: false };
      const failureKind = classifyChannelReadGrantMutationFailure(error);
      return { ...settled, outcome: failureKind, failureKind, notifiedChange: false };
    } finally { controllers.delete(ticket.seq); }
  }

  return {
    getState: () => syncState(false), view: currentView, liveGrant: () => currentView()?.liveGrant ?? null, effectiveTier: () => currentView()?.effectiveTier ?? null, hasWideRead: () => currentView()?.hasWideRead ?? false, changeCount: () => changes,
    subscribe: (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    downgrade: (ws, ch, agent, tier) => {
      const scopeKey = channelAgentReadGrantMutationScopeKey(ws, ch, agent);
      return runAction(scopeKey, async (signal, priorGrant) => {
        const res = await downgradeChannelAgentReadGrant(ws, ch, agent, { tier, signal });
        if (!preservesApprovalOrigin(priorGrant, res.grant)) throw new WireShapeError();
        return { action: "downgrade", channelId: res.channelId, agentMemberId: res.agentMemberId, previousTier: res.previousTier, effectiveTier: res.effectiveTier, changed: res.changed, liveGrant: res.grant, revokedGrant: null, lastRevokedAtMs: observedRevokedAt(scopeKey), hasWideRead: hasWideChannelReadAccess(res.effectiveTier, res.grant) };
      });
    },
    revoke: (ws, ch, agent) => {
      const scopeKey = channelAgentReadGrantMutationScopeKey(ws, ch, agent);
      return runAction(scopeKey, async (signal) => {
        const res = await revokeChannelAgentReadGrant(ws, ch, agent, { signal });
        return { action: "revoke", channelId: res.channelId, agentMemberId: res.agentMemberId, previousTier: res.previousTier, effectiveTier: res.effectiveTier, changed: res.changed, liveGrant: null, revokedGrant: res.revokedGrant, lastRevokedAtMs: res.lastRevokedAtMs, hasWideRead: hasWideChannelReadAccess(res.effectiveTier, null) };
      });
    },
    purgeScope: (nextScopeKey) => { observedRevokedAtByScope.clear(); commit(purgeGuardedScope(state, { scopeKey: nextScopeKey, session: readStamp() }), true); },
    syncSession: () => syncState(true),
  };
}
