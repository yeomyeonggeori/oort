import { revertAgentToPersonal, transferAgentToTeam, type AgentOwnershipClassification, type AgentOwnershipTransitionResponse, type TransferAgentToTeamOptions } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

/** Scope key isolating ownership transitions by workspace and target agent. */
export function agentOwnershipTransitionScopeKey(workspaceId: string, agentId: string): string {
  return `agent-ownership-transition:${workspaceId.trim().toLowerCase()}:${agentId.trim().toLowerCase()}`;
}
export interface AgentOwnershipTransitionController {
  getState(): GuardedQueryState<AgentOwnershipTransitionResponse>;
  result(): AgentOwnershipTransitionResponse | null;
  classification(): AgentOwnershipClassification;
  subscribe(listener: (state: GuardedQueryState<AgentOwnershipTransitionResponse>) => void): () => void;
  transfer(workspaceId: string, agentId: string, options?: Omit<TransferAgentToTeamOptions, "signal">): Promise<GuardedQuerySettleResult<AgentOwnershipTransitionResponse>>;
  revert(workspaceId: string, agentId: string): Promise<GuardedQuerySettleResult<AgentOwnershipTransitionResponse>>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<AgentOwnershipTransitionResponse>;
}
/** Guarded controller for transfer/revert: no retries, no prior-result restoration on failure, and denial lock (#7880). */
export function createAgentOwnershipTransitionController(options: GuardedQueryOptions = {}): AgentOwnershipTransitionController {
  const query = createGuardedQuery<AgentOwnershipTransitionResponse>(options);
  return {
    getState: () => query.getState(),
    result: () => { const s = query.getState(); return s.status === "granted" ? s.data : null; },
    classification: () => { const s = query.getState(); return s.status === "granted" ? s.data.classification : "team"; },
    subscribe: (listener) => query.subscribe(listener),
    transfer: (ws, agent, opts = {}) => query.run(({ signal }) => transferAgentToTeam(ws, agent, { ...opts, signal }), { scopeKey: agentOwnershipTransitionScopeKey(ws, agent) }),
    revert: (ws, agent) => query.run(({ signal }) => revertAgentToPersonal(ws, agent, { signal }), { scopeKey: agentOwnershipTransitionScopeKey(ws, agent) }),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}
