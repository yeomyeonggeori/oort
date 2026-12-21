import { createChannelAgentAccessRequest, type ChannelAccessRequest, type CreateChannelAccessRequestResponse, type RequestableChannelReadTier } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

export type ChannelAccessReadTier = "mention_thread" | RequestableChannelReadTier;
export type ChannelAccessRequestOutcome = "created" | "existing_pending";
export interface ChannelAccessRequestView {
  readonly outcome: ChannelAccessRequestOutcome; readonly created: boolean; readonly requestId: string;
  readonly request: ChannelAccessRequest; readonly effectiveReadTier: ChannelAccessReadTier;
}
export interface RequestChannelAgentAccessOptions { readonly currentEffectiveTier?: ChannelAccessReadTier }

/** Scope key isolating human access-request calls by `(workspace, channel, agent, tier)`. */
export function channelAgentAccessRequestScopeKey(workspaceId: string, channelId: string, agentMemberId: string, requestedTier: RequestableChannelReadTier): string {
  return `channel-access-request:${workspaceId.trim().toLowerCase()}:${channelId.trim().toLowerCase()}:${agentMemberId.trim().toLowerCase()}:${requestedTier}`;
}

/** Distinguish newly created (`created: true`) vs existing pending (`created: false`) without widening read scope (ADR-0229 R23 · D3). */
export function resolveChannelAccessRequestView(response: CreateChannelAccessRequestResponse, currentEffectiveTier: ChannelAccessReadTier = "mention_thread"): ChannelAccessRequestView {
  return { outcome: response.created ? "created" : "existing_pending", created: response.created, requestId: response.request.id, request: response.request, effectiveReadTier: currentEffectiveTier };
}

export interface ChannelAgentAccessRequestController {
  getState(): GuardedQueryState<ChannelAccessRequestView>; view(): ChannelAccessRequestView | null;
  pendingRequestId(): string | null; effectiveReadTier(): ChannelAccessReadTier;
  subscribe(listener: (state: GuardedQueryState<ChannelAccessRequestView>) => void): () => void;
  request(workspaceId: string, channelId: string, agentMemberId: string, requestedTier: RequestableChannelReadTier, options?: RequestChannelAgentAccessOptions): Promise<GuardedQuerySettleResult<ChannelAccessRequestView>>;
  purgeScope(nextScopeKey?: string): void; syncSession(): GuardedQueryState<ChannelAccessRequestView>;
}

/** Guarded controller for human channel access requests: 0 retries, refusal clears card, denial lock (#7889). */
export function createChannelAgentAccessRequestController(options: GuardedQueryOptions & { readonly initialEffectiveTier?: ChannelAccessReadTier } = {}): ChannelAgentAccessRequestController {
  const { initialEffectiveTier = "mention_thread", ...queryOptions } = options;
  const query = createGuardedQuery<ChannelAccessRequestView>(queryOptions);
  return {
    getState: () => query.getState(),
    view: () => { const s = query.getState(); return s.status === "granted" ? s.data : null; },
    pendingRequestId: () => { const s = query.getState(); return s.status === "granted" ? s.data.requestId : null; },
    effectiveReadTier: () => { const s = query.getState(); return s.status === "granted" ? s.data.effectiveReadTier : initialEffectiveTier; },
    subscribe: (listener) => query.subscribe(listener),
    request: (ws, ch, agent, tier, reqOptions = {}) => {
      const currentTier = reqOptions.currentEffectiveTier ?? initialEffectiveTier;
      return query.run(async ({ signal }) => resolveChannelAccessRequestView(await createChannelAgentAccessRequest(ws, ch, agent, tier, { signal }), currentTier), { scopeKey: channelAgentAccessRequestScopeKey(ws, ch, agent, tier) });
    },
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}
