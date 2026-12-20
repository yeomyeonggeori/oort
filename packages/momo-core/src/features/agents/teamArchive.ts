import {
  archiveTeamAgent, classifyTeamAgentArchiveFailure, isTeamAgentArchived, restoreTeamAgent,
  type TeamAgentArchiveAction, type TeamAgentArchiveFailureKind,
  type TeamAgentLifecycleResponse, type TeamAgentLifecycleStatus,
} from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

export type TeamAgentArchiveOutcome = "changed" | "unchanged" | TeamAgentArchiveFailureKind | "discarded";
export interface TeamAgentArchiveSettleResult extends GuardedQuerySettleResult<TeamAgentLifecycleResponse> { readonly outcome: TeamAgentArchiveOutcome; readonly notifiedChange: boolean }
export interface TeamAgentArchiveControllerOptions extends GuardedQueryOptions { readonly onChange?: (response: TeamAgentLifecycleResponse, action: TeamAgentArchiveAction) => void }
export interface TeamAgentArchiveController {
  getState(): GuardedQueryState<TeamAgentLifecycleResponse>;
  result(): TeamAgentLifecycleResponse | null;
  lifecycleStatus(): TeamAgentLifecycleStatus | null;
  isArchived(): boolean | null;
  failureKind(): TeamAgentArchiveFailureKind | null;
  changeCount(): number;
  subscribe(listener: (state: GuardedQueryState<TeamAgentLifecycleResponse>) => void): () => void;
  archive(workspaceId: string, agentMemberId: string): Promise<TeamAgentArchiveSettleResult>;
  restore(workspaceId: string, agentMemberId: string): Promise<TeamAgentArchiveSettleResult>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<TeamAgentLifecycleResponse>;
}

/** Scope key isolating archive/restore mutations by workspace and target agent member id. */
export function teamAgentArchiveScopeKey(workspaceId: string, agentMemberId: string): string {
  return `team-agent-archive:${workspaceId.trim().toLowerCase()}:${agentMemberId.trim().toLowerCase()}`;
}

/** Guarded controller for team-agent archive/restore (#7886): uses server truth, blocks late 200s after denial, and never double-notifies `changed: false`. */
export function createTeamAgentArchiveController(options: TeamAgentArchiveControllerOptions = {}): TeamAgentArchiveController {
  const query = createGuardedQuery<TeamAgentLifecycleResponse>(options);
  let changes = 0;
  async function run(action: TeamAgentArchiveAction, workspaceId: string, agentMemberId: string): Promise<TeamAgentArchiveSettleResult> {
    const scopeKey = teamAgentArchiveScopeKey(workspaceId, agentMemberId);
    const settled = await query.run(({ signal }) => (action === "archive" ? archiveTeamAgent : restoreTeamAgent)(workspaceId, agentMemberId, { signal }), { scopeKey });
    if (!settled.applied) return { ...settled, outcome: "discarded", notifiedChange: false };
    if (settled.state.status === "granted") {
      const data = settled.state.data;
      if (!data.changed) return { ...settled, outcome: "unchanged", notifiedChange: false };
      changes += 1;
      options.onChange?.(data, action);
      return { ...settled, outcome: "changed", notifiedChange: true };
    }
    return { ...settled, outcome: classifyTeamAgentArchiveFailure(settled.state.error), notifiedChange: false };
  }
  const readResult = (): TeamAgentLifecycleResponse | null => { const s = query.getState(); return s.status === "granted" ? s.data : null; };
  return {
    getState: () => query.getState(), result: readResult,
    lifecycleStatus: () => readResult()?.lifecycleStatus ?? null,
    isArchived: () => { const r = readResult(); return r === null ? null : isTeamAgentArchived(r); },
    failureKind: () => { const s = query.getState(); return s.status === "denied" || s.status === "error" ? classifyTeamAgentArchiveFailure(s.error) : null; },
    changeCount: () => changes, subscribe: (listener) => query.subscribe(listener),
    archive: (workspaceId, agentMemberId) => run("archive", workspaceId, agentMemberId),
    restore: (workspaceId, agentMemberId) => run("restore", workspaceId, agentMemberId),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); }, syncSession: () => query.syncSession(),
  };
}
