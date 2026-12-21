import { isTeamAgentHigherStopError, restTeamAgent, wakeTeamAgent, type TeamAgentLifecycleResponse } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

/** Scope key isolating team-agent rest/wake mutations by workspace and agent. */
export function teamAgentRestWakeScopeKey(workspaceId: string, agentMemberId: string): string {
  return `team-agent-rest-wake:${workspaceId.trim().toLowerCase()}:${agentMemberId.trim().toLowerCase()}`;
}

export interface TeamAgentRestWakeControllerOptions extends GuardedQueryOptions { onChange?: (result: TeamAgentLifecycleResponse) => void }
export interface TeamAgentRestWakeActionResult extends GuardedQuerySettleResult<TeamAgentLifecycleResponse> { readonly notifiedChange: boolean }
export interface TeamAgentRestWakeController {
  getState(): GuardedQueryState<TeamAgentLifecycleResponse>;
  result(): TeamAgentLifecycleResponse | null;
  lifecycleStatus(): "active" | "resting" | null;
  paused(): boolean | null;
  pausedByAdmin(): boolean | null;
  higherStopBlocked(): boolean;
  changeCount(): number;
  subscribe(listener: (state: GuardedQueryState<TeamAgentLifecycleResponse>) => void): () => void;
  rest(workspaceId: string, agentMemberId: string): Promise<TeamAgentRestWakeActionResult>;
  wake(workspaceId: string, agentMemberId: string): Promise<TeamAgentRestWakeActionResult>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<TeamAgentLifecycleResponse>;
}

/** Guarded controller for team-agent rest/wake (#7885): keeps stop on 409 higher stop and skips duplicate notices when `changed === false`. */
export function createTeamAgentRestWakeController(options: TeamAgentRestWakeControllerOptions = {}): TeamAgentRestWakeController {
  const { onChange, ...queryOptions } = options;
  const query = createGuardedQuery<TeamAgentLifecycleResponse>(queryOptions);
  let changes = 0;
  let heldAdminStop: { scopeKey: string; scopeEpoch: number; pausedByAdmin: boolean } | null = null;
  const isHigherStop = (s: GuardedQueryState<TeamAgentLifecycleResponse>) => s.status === "error" && isTeamAgentHigherStopError(s.error);
  const runAction = async (action: "rest" | "wake", ws: string, agent: string): Promise<TeamAgentRestWakeActionResult> => {
    const settled = await query.run(({ signal }) => (action === "rest" ? restTeamAgent : wakeTeamAgent)(ws, agent, { signal }), { scopeKey: teamAgentRestWakeScopeKey(ws, agent) });
    if (settled.applied && settled.state.status === "granted") {
      const { data, scopeKey, scopeEpoch } = settled.state;
      heldAdminStop = data.lifecycleStatus === "resting" ? { scopeKey, scopeEpoch, pausedByAdmin: data.pausedByAdmin } : null;
      if (!data.changed) return { ...settled, notifiedChange: false };
      changes += 1; onChange?.(data);
      return { ...settled, notifiedChange: true };
    }
    if (settled.applied && !isHigherStop(settled.state)) heldAdminStop = null;
    return { ...settled, notifiedChange: false };
  };
  return {
    getState: () => query.getState(),
    result: () => { const s = query.getState(); return s.status === "granted" ? s.data : null; },
    lifecycleStatus: () => { const s = query.getState(); return s.status === "granted" ? (s.data.lifecycleStatus === "archived" ? null : s.data.lifecycleStatus) : isHigherStop(s) ? "resting" : null; },
    paused: () => { const s = query.getState(); return s.status === "granted" ? s.data.paused : isHigherStop(s) ? true : null; },
    pausedByAdmin: () => { const s = query.getState(); return s.status === "granted" ? s.data.pausedByAdmin : isHigherStop(s) && heldAdminStop?.scopeKey === s.scopeKey && heldAdminStop.scopeEpoch === s.scopeEpoch ? heldAdminStop.pausedByAdmin : null; },
    higherStopBlocked: () => isHigherStop(query.getState()),
    changeCount: () => changes,
    subscribe: (listener) => query.subscribe(listener),
    rest: (ws, agent) => runAction("rest", ws, agent),
    wake: (ws, agent) => runAction("wake", ws, agent),
    purgeScope: (nextScopeKey) => { heldAdminStop = null; query.purgeScope(nextScopeKey); },
    syncSession: () => { const next = query.syncSession(); if (heldAdminStop && heldAdminStop.scopeEpoch !== next.scopeEpoch) heldAdminStop = null; return next; },
  };
}
