import { getChannelAccessRequest, type ChannelAccessRequestCommonFields, type ChannelAccessRequestView, type GetChannelAccessRequestOptions, type OutOfChannelFallbackAccessRequestView } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";

/** Scope key isolating channel access request reads by workspace and request id. */
export function channelAccessRequestReadScopeKey(workspaceId: string, requestId: string): string {
  return `channel-access-request:${workspaceId.trim().toLowerCase()}:${requestId.trim().toLowerCase()}`;
}
export function isOutOfChannelAccessRequest(view: ChannelAccessRequestView): view is OutOfChannelFallbackAccessRequestView {
  return view.decisionMode === "out_of_channel_fallback";
}
/** Project one request view without leaking channel name/id/cardMessageId/body into `out_of_channel_fallback`. */
export function redactChannelAccessRequestView(view: ChannelAccessRequestView): ChannelAccessRequestView {
  const common: ChannelAccessRequestCommonFields = {
    id: view.id, workspaceId: view.workspaceId, agentMemberId: view.agentMemberId, agentDisplayName: view.agentDisplayName,
    agentHandle: view.agentHandle, ownerMemberId: view.ownerMemberId, ownerDisplayName: view.ownerDisplayName,
    executionPlace: view.executionPlace, requestedTier: view.requestedTier, ownerIsChannelMember: view.ownerIsChannelMember,
    requesterKind: view.requesterKind, requestedByMemberId: view.requestedByMemberId, status: view.status,
    decidedByMemberId: view.decidedByMemberId, decidedAtMs: view.decidedAtMs, approvedGrantId: view.approvedGrantId,
    decidedAsFallback: view.decidedAsFallback, createdAtMs: view.createdAtMs,
  };
  if (view.decisionMode === "out_of_channel_fallback") return { ...common, decisionMode: "out_of_channel_fallback" };
  return { ...common, decisionMode: "in_channel", channelId: view.channelId, channelName: view.channelName, ...(view.cardMessageId === undefined ? {} : { cardMessageId: view.cardMessageId }) };
}

export interface ChannelAccessRequestReader {
  getState(): GuardedQueryState<ChannelAccessRequestView>;
  request(): ChannelAccessRequestView | null;
  subscribe(listener: (state: GuardedQueryState<ChannelAccessRequestView>) => void): () => void;
  read(workspaceId: string, requestId: string, options?: Omit<GetChannelAccessRequestOptions, "signal">): Promise<GuardedQuerySettleResult<ChannelAccessRequestView>>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<ChannelAccessRequestView>;
}

/** Guarded reader isolating channel access request cards across revocation, account switches, and fallback redaction (#7890). */
export function createChannelAccessRequestReader(options: GuardedQueryOptions = {}): ChannelAccessRequestReader {
  const query = createGuardedQuery<ChannelAccessRequestView>(options);
  return {
    getState: () => query.getState(),
    request: () => { const state = query.getState(); return state.status === "granted" ? redactChannelAccessRequestView(state.data) : null; },
    subscribe: (listener) => query.subscribe(listener),
    read: (workspaceId, requestId, readOptions = {}) => query.run(async ({ signal }) => redactChannelAccessRequestView(await getChannelAccessRequest(workspaceId, requestId, { ...readOptions, signal })), { scopeKey: channelAccessRequestReadScopeKey(workspaceId, requestId) }),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}
