import {
  classifyChannelAccessDecisionFailure, decideChannelAccessRequest,
  type ChannelAccessDecisionFailureKind, type ChannelAccessDecisionGrantSummary,
  type ChannelAccessDecisionReadTier, type ChannelAccessDecisionRequest, type DecideChannelAccessRequestResponse,
} from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

export type ChannelAccessDecisionOutcome = "approved" | "declined" | "unchanged" | ChannelAccessDecisionFailureKind | "discarded";
export interface ChannelAccessDecisionSettleResult extends GuardedQuerySettleResult<DecideChannelAccessRequestResponse> { readonly outcome: ChannelAccessDecisionOutcome; readonly duplicate: boolean; readonly notifiedChange: boolean; readonly grantedReadTier: ChannelAccessDecisionReadTier | null }
export interface ChannelAccessDecisionControllerOptions extends GuardedQueryOptions { readonly onChange?: (response: DecideChannelAccessRequestResponse) => void }
export interface ChannelAccessDecisionController {
  getState(): GuardedQueryState<DecideChannelAccessRequestResponse>; result(): DecideChannelAccessRequestResponse | null;
  request(): ChannelAccessDecisionRequest | null; grant(): ChannelAccessDecisionGrantSummary | null;
  grantedReadTier(): ChannelAccessDecisionReadTier | null; hasApprovedGrant(): boolean;
  failureKind(): ChannelAccessDecisionFailureKind | null; changeCount(): number;
  subscribe(listener: (state: GuardedQueryState<DecideChannelAccessRequestResponse>) => void): () => void;
  decide(workspaceId: string, requestId: string, approve: boolean): Promise<ChannelAccessDecisionSettleResult>;
  approve(workspaceId: string, requestId: string): Promise<ChannelAccessDecisionSettleResult>;
  decline(workspaceId: string, requestId: string): Promise<ChannelAccessDecisionSettleResult>;
  purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<DecideChannelAccessRequestResponse>;
}

/** Scope key isolating channel access request decisions by workspace and request id. */
export const channelAccessRequestDecisionScopeKey = (workspaceId: string, requestId: string): string => `channel-access-request-decision:${workspaceId.trim().toLowerCase()}:${requestId.trim().toLowerCase()}`;
const approvedGrantOf = (data: DecideChannelAccessRequestResponse | null): ChannelAccessDecisionGrantSummary | null => data !== null && data.request.status === "approved" && data.grant !== undefined ? data.grant : null;
const wideTierOf = (grant: ChannelAccessDecisionGrantSummary | null): ChannelAccessDecisionReadTier | null => grant !== null && grant.tier !== "mention_thread" ? grant.tier : null;

/** Guarded controller for channel access request decisions (#7891): separates `changed=false` repeats from `409` conflicts with 0 retries and no grant before approval. */
export function createChannelAccessRequestDecisionController(options: ChannelAccessDecisionControllerOptions = {}): ChannelAccessDecisionController {
  const query = createGuardedQuery<DecideChannelAccessRequestResponse>(options);
  let changes = 0;
  async function decide(workspaceId: string, requestId: string, approve: boolean): Promise<ChannelAccessDecisionSettleResult> {
    const scopeKey = channelAccessRequestDecisionScopeKey(workspaceId, requestId);
    const settled = await query.run(({ signal }) => decideChannelAccessRequest(workspaceId, requestId, approve, { signal }), { scopeKey });
    if (!settled.applied) return { ...settled, outcome: "discarded", duplicate: false, notifiedChange: false, grantedReadTier: null };
    if (settled.state.status === "granted") {
      const data = settled.state.data, grantedReadTier = wideTierOf(approvedGrantOf(data));
      if (!data.changed) return { ...settled, outcome: "unchanged", duplicate: true, notifiedChange: false, grantedReadTier };
      changes += 1; options.onChange?.(data);
      return { ...settled, outcome: data.request.status, duplicate: false, notifiedChange: true, grantedReadTier };
    }
    return { ...settled, outcome: classifyChannelAccessDecisionFailure(settled.state.error), duplicate: false, notifiedChange: false, grantedReadTier: null };
  }
  const readResult = (): DecideChannelAccessRequestResponse | null => { const s = query.getState(); return s.status === "granted" ? s.data : null; };
  return {
    getState: () => query.getState(), result: readResult, request: () => readResult()?.request ?? null,
    grant: () => approvedGrantOf(readResult()), grantedReadTier: () => wideTierOf(approvedGrantOf(readResult())),
    hasApprovedGrant: () => wideTierOf(approvedGrantOf(readResult())) !== null,
    failureKind: () => { const s = query.getState(); return s.status === "denied" || s.status === "error" ? classifyChannelAccessDecisionFailure(s.error) : null; },
    changeCount: () => changes, subscribe: (listener) => query.subscribe(listener),
    decide, approve: (ws, req) => decide(ws, req, true), decline: (ws, req) => decide(ws, req, false),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); }, syncSession: () => query.syncSession(),
  };
}
