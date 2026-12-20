import { ApiError, downgradeChannelAgentReadGrant, isChannelReadGrantUpgradeConflict, isWideChannelReadTier, revokeChannelAgentReadGrant, uuidEq, type ChannelReadGrant, type ChannelReadTier } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";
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
/** Guarded controller for read-grant downgrade/revoke: blocks late downgrade after revoke, 403/404 lock escapes, and duplicate change alerts (#7888). */
export function createChannelAgentReadGrantMutationController(options: ChannelAgentReadGrantMutationControllerOptions = {}): ChannelAgentReadGrantMutationController {
  const query = createGuardedQuery<ChannelAgentReadGrantMutationView>(options), controllers = new Map<number, AbortController>();
  let changes = 0, lastScopeEpoch = query.getState().scopeEpoch, observedRevokedAtMs: number | null = null;
  const syncEpoch = (): GuardedQueryState<ChannelAgentReadGrantMutationView> => {
    const s = query.getState();
    if (s.scopeEpoch !== lastScopeEpoch) { lastScopeEpoch = s.scopeEpoch; observedRevokedAtMs = null; for (const [seq, c] of [...controllers.entries()]) if (seq <= s.minValidSeq) { controllers.delete(seq); c.abort(); } }
    return s;
  };
  const currentView = (): ChannelAgentReadGrantMutationView | null => { const s = syncEpoch(); return s.status === "granted" ? s.data : null; };
  async function runAction(scopeKey: string, exec: (signal: AbortSignal, priorGrant: ChannelReadGrant | null) => Promise<ChannelAgentReadGrantMutationView>): Promise<ChannelAgentReadGrantMutationResult> {
    const before = syncEpoch(), priorGrant = before.scopeKey === scopeKey && before.status === "granted" ? before.data.liveGrant : null;
    const ticket = query.begin({ scopeKey }), abortCtrl = new AbortController();
    syncEpoch(); controllers.set(ticket.seq, abortCtrl);
    try {
      const nextView = await exec(abortCtrl.signal, priorGrant), after = syncEpoch();
      if (ticket.scopeEpoch === after.scopeEpoch && after.deniedAtSeq === null && nextView.action === "downgrade" && isStaleDowngradeAfterRevocation(nextView.liveGrant, observedRevokedAtMs)) return { state: after, applied: false, discardReason: "stale_seq", outcome: "discarded", failureKind: null, notifiedChange: false };
      const settled = query.succeed(ticket, nextView);
      if (!settled.applied) return { ...settled, outcome: "discarded", failureKind: null, notifiedChange: false };
      if (nextView.lastRevokedAtMs !== null) observedRevokedAtMs = Math.max(observedRevokedAtMs ?? nextView.lastRevokedAtMs, nextView.lastRevokedAtMs);
      if (!nextView.changed) return { ...settled, outcome: "unchanged", failureKind: null, notifiedChange: false };
      changes += 1; options.onChange?.(nextView);
      return { ...settled, outcome: nextView.action === "downgrade" ? "downgraded" : "revoked", failureKind: null, notifiedChange: true };
    } catch (error) {
      const settled = query.settleFailure(ticket, error);
      if (!settled.applied) return { ...settled, outcome: "discarded", failureKind: null, notifiedChange: false };
      const failureKind = classifyChannelReadGrantMutationFailure(error);
      return { ...settled, outcome: failureKind, failureKind, notifiedChange: false };
    } finally { controllers.delete(ticket.seq); }
  }
  return {
    getState: () => syncEpoch(), view: currentView, liveGrant: () => currentView()?.liveGrant ?? null, effectiveTier: () => currentView()?.effectiveTier ?? null, hasWideRead: () => currentView()?.hasWideRead ?? false, changeCount: () => changes, subscribe: (listener) => query.subscribe(listener),
    downgrade: (ws, ch, agent, tier) => runAction(channelAgentReadGrantMutationScopeKey(ws, ch, agent), async (signal, priorGrant) => {
      const res = await downgradeChannelAgentReadGrant(ws, ch, agent, { tier, signal });
      if (!preservesApprovalOrigin(priorGrant, res.grant)) throw new WireShapeError();
      return { action: "downgrade", channelId: res.channelId, agentMemberId: res.agentMemberId, previousTier: res.previousTier, effectiveTier: res.effectiveTier, changed: res.changed, liveGrant: res.grant, revokedGrant: null, lastRevokedAtMs: observedRevokedAtMs, hasWideRead: hasWideChannelReadAccess(res.effectiveTier, res.grant) };
    }),
    revoke: (ws, ch, agent) => runAction(channelAgentReadGrantMutationScopeKey(ws, ch, agent), async (signal) => {
      const res = await revokeChannelAgentReadGrant(ws, ch, agent, { signal });
      return { action: "revoke", channelId: res.channelId, agentMemberId: res.agentMemberId, previousTier: res.previousTier, effectiveTier: res.effectiveTier, changed: res.changed, liveGrant: null, revokedGrant: res.revokedGrant, lastRevokedAtMs: res.lastRevokedAtMs ?? observedRevokedAtMs, hasWideRead: hasWideChannelReadAccess(res.effectiveTier, null) };
    }),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); syncEpoch(); }, syncSession: () => { query.syncSession(); return syncEpoch(); },
  };
}
