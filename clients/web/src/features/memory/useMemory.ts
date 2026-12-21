import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import {
  useInfiniteQuery,
  useMutation,
  useQueries,
  useQuery,
  useQueryClient,
} from "@tanstack/react-query";
import {
  acceptMemoryProposal,
  editMemoryItem,
  forgetMemoryItem,
  getMemoryItem,
  getMemoryItemEvents,
  getMemoryNotice,
  getMemorySettings,
  readChannelMemoryTopicsPage,
  readWorkspaceMemoryTopicsPage,
  resetWorkspaceMemory,
  listMemoryItems,
  listMemoryProposals,
  rejectMemoryProposal,
  revertMemoryConsolidation,
  getRunMemoryReceipt,
  listMemoryDigests,
  patchChannelMemorySettings,
  patchMyMemorySettings,
  patchWorkspaceMemorySettings,
} from "@momo/core/features/memory/api";
import { mergeMemoryTopicGroups, type ChannelMemoryTopicsGroup } from "@momo/core/features/memory/topics";
import { createGuardedQuery } from "@momo/core/lib/guardedQuery";
import {
  agentTeamMemoryGrantQueryKey,
  agentTeamMemoryGrantsQueryKey,
  getAgentTeamMemoryGrant,
  grantAgentTeamMemory,
  listAgentTeamMemoryGrants,
  putAgentTeamMemoryOwnerOptOut,
  revokeAgentTeamMemory,
} from "@momo/core/features/memory/agentGrantsApi";
import type { AgentTeamMemoryGrant } from "@momo/core/features/memory/agentGrantsModel";
import { ApiError, fetchMessages, type Message } from "@momo/core/lib/api";
import { evidenceSeqRange } from "@momo/core/features/memory/browser";
import type {
  EditMemoryItemInput,
  ListMemoryItemsOptions,
  MemoryItemDetail,
  MemoryItemEvent,
  MemoryItemPage,
  MemoryNotice,
  MemoryProposal,
  MemoryProposalEvidence,
  MemoryDigestPage,
  MemoryReceipt,
  MemorySettings,
  PatchChannelMemorySettingsInput,
  PatchWorkspaceMemorySettingsInput,
} from "@momo/core/features/memory/model";
import { serverSaysAbsent } from "@momo/core/features/capabilities/serverSurfaces";
import { fetchProviderLink } from "@momo/core/features/settings/api";
import type { MemoryQueryView } from "@momo/core/features/memory/presentation";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";

// =============================================================================
// Team memory v2 queries (ADR-0196, #3165). The server decides visibility, so
// none of these filters a result: an empty page or a 404 is shown as such.
// =============================================================================

/** A server that answers 404/405/501 has no memory routes; asking again will not change that. */
function retryUnlessAbsent(count: number, error: unknown): boolean {
  return !serverSaysAbsent(error) && count < 1;
}

/** Admin grant reads also skip retry on 403 so non-admin/stale sessions fold immediately. */
function retryUnlessAbsentOrForbidden(count: number, error: unknown): boolean {
  if (serverSaysAbsent(error)) return false;
  if (error instanceof ApiError && error.status === 403) return false;
  return count < 1;
}

export const memoryKeys = {
  settings: (workspaceId: string) => ["memory", "settings", workspaceId] as const,
  notice: (workspaceId: string) => ["memory", "notice", workspaceId] as const,
  digests: (workspaceId: string, channelId: string, sinceSeq: number) =>
    ["memory", "digests", workspaceId, channelId, sinceSeq] as const,
  receipt: (workspaceId: string, runId: string) =>
    ["memory", "receipt", workspaceId, runId] as const,
  proposals: (workspaceId: string, channelId: string, runId: string) =>
    ["memory", "proposals", workspaceId, channelId, runId] as const,
  evidenceMessages: (workspaceId: string, channelId: string, ids: string) =>
    ["memory", "evidence-text", workspaceId, channelId, ids] as const,
  items: (workspaceId: string) => ["memory", "items", workspaceId] as const,
  itemList: (workspaceId: string, options: ListMemoryItemsOptions) =>
    ["memory", "items", workspaceId, "list", options] as const,
  item: (workspaceId: string, itemId: string) =>
    ["memory", "items", workspaceId, "one", itemId] as const,
  itemEvents: (workspaceId: string, itemId: string) =>
    ["memory", "items", workspaceId, "events", itemId] as const,
  agentGrants: (workspaceId: string) => agentTeamMemoryGrantsQueryKey(workspaceId),
  agentGrant: (workspaceId: string, agentId: string) =>
    agentTeamMemoryGrantQueryKey(workspaceId, agentId),
};

export function useMemorySettings(workspaceId: string, enabled = true) {
  return useQuery<MemorySettings>({
    queryKey: memoryKeys.settings(workspaceId),
    queryFn: () => getMemorySettings(workspaceId),
    enabled,
    retry: retryUnlessAbsent,
  });
}

/** 「팀 고지」: any active human member may read it, guests included (#3212). */
export function useMemoryNotice(workspaceId: string, enabled = true) {
  const client = useQueryClient();
  const queryKey = memoryKeys.notice(workspaceId);
  const absentCached = serverSaysAbsent(client.getQueryState<MemoryNotice>(queryKey)?.error);
  return useQuery<MemoryNotice>({
    queryKey,
    queryFn: () => getMemoryNotice(workspaceId),
    // A server that answered 404/405/501 has no memory routes; mounting another observer
    // (e.g. falling back from /ai/memory to Overview) must not retry and flap back to pending.
    enabled: enabled && !absentCached,
    retry: retryUnlessAbsent,
    retryOnMount: !absentCached,
    refetchOnMount: (query) => !serverSaysAbsent(query.state.error),
    refetchOnWindowFocus: (query) => !serverSaysAbsent(query.state.error),
  });
}

/**
 * 기억 초기화 (owner/admin). The caller passes the epoch the screen showed; a stale one is a 409 and erases
 * nothing. Whatever the outcome, the settings are read again: success moves the epoch, and a 409 or 503
 * means the number on screen may no longer be the server's.
 */
export function useResetWorkspaceMemory(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (expectedEpoch: number) => resetWorkspaceMemory(workspaceId, expectedEpoch),
    onSettled: () => client.invalidateQueries({ queryKey: ["memory"] }),
  });
}

/**
 * The digests behind the missed-conversation card, anchored at the reader's
 * cursor AS IT STOOD when the channel was opened. The live cursor moves as soon
 * as history is on screen, and `sinceLastRead` read after that would anchor at
 * the head and always answer with an empty page.
 */
export function useMissedDigests(
  workspaceId: string,
  channelId: string,
  sinceSeq: number,
  enabled: boolean
) {
  return useQuery<MemoryDigestPage>({
    queryKey: memoryKeys.digests(workspaceId, channelId, sinceSeq),
    queryFn: () =>
      listMemoryDigests(workspaceId, channelId, { sinceSeq, limit: 10 }),
    enabled,
    retry: retryUnlessAbsent,
  });
}

/**
 * The receipt behind one agent reply. A receipt never changes once written, so
 * it is cached for the session; a 404 (no receipt, or a server without memory)
 * caches as "no chip" and is not retried.
 */
export function useMemoryReceipt(
  workspaceId: string,
  runId: string | null,
  enabled: boolean
) {
  return useQuery<MemoryReceipt>({
    queryKey: memoryKeys.receipt(workspaceId, runId ?? ""),
    queryFn: () => getRunMemoryReceipt(workspaceId, runId ?? ""),
    enabled: enabled && runId !== null,
    staleTime: Infinity,
    retry: false,
  });
}

/** Adapts a React Query result to the framework-free view the core derives from. */
export function queryView<T>(query: {
  status: "pending" | "error" | "success";
  data: T | undefined;
  error: unknown;
}): MemoryQueryView<T> {
  if (query.status === "success" && query.data !== undefined) {
    return { status: "success", data: query.data };
  }
  if (query.status === "error") return { status: "error", error: query.error };
  return { status: "pending" };
}

export function useWorkspaceMemoryMutation(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: PatchWorkspaceMemorySettingsInput) =>
      patchWorkspaceMemorySettings(workspaceId, input),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: memoryKeys.settings(workspaceId) }),
  });
}

export function useMyMemoryMutation(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (paused: boolean) => patchMyMemorySettings(workspaceId, paused),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: memoryKeys.settings(workspaceId) }),
  });
}

export function useChannelMemoryMutation(workspaceId: string, channelId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (input: PatchChannelMemorySettingsInput) =>
      patchChannelMemorySettings(workspaceId, channelId, input),
    onSuccess: () =>
      client.invalidateQueries({ queryKey: memoryKeys.settings(workspaceId) }),
  });
}

// ---- 「기억해 둘게요」 제안 (#3170) --------------------------------------------

/**
 * The pending proposals under one agent reply. Unlike a receipt this MUTATES
 * (someone else may decide it), so it is fetched fresh per mount and there is no
 * realtime signal to wait for. The server returns an empty list for a channel the
 * caller cannot read, which is "no card", not an error.
 */
export function useRunProposals(
  workspaceId: string,
  channelId: string,
  runId: string | null,
  enabled: boolean
) {
  return useQuery<MemoryProposal[]>({
    queryKey: memoryKeys.proposals(workspaceId, channelId, runId ?? ""),
    queryFn: () =>
      listMemoryProposals(workspaceId, channelId, {
        runId: runId ?? "",
        status: "pending",
        limit: 5,
      }),
    enabled: enabled && runId !== null,
    staleTime: 15_000,
    retry: false,
  });
}

export function useProposalDecision(workspaceId: string) {
  return useMutation({
    mutationFn: ({
      proposalId,
      decision,
    }: {
      proposalId: string;
      decision: "accept" | "reject";
    }) =>
      decision === "accept"
        ? acceptMemoryProposal(workspaceId, proposalId)
        : rejectMemoryProposal(workspaceId, proposalId),
  });
}

/**
 * The text of a proposal's source messages. The API sends ids and sequence numbers
 * only, so the text comes through the ordinary message read path: one page read
 * over the sequence range when the sources sit together, single reads otherwise.
 * Resolves to `null` for a message that is gone or that this reader cannot see.
 */
export function useEvidenceMessages(
  workspaceId: string,
  channelId: string,
  evidence: MemoryProposalEvidence[],
  enabled: boolean
) {
  const ids = evidence.map((row) => row.messageId).join(",");
  return useQuery<Record<string, Message | null>>({
    queryKey: memoryKeys.evidenceMessages(workspaceId, channelId, ids),
    queryFn: async () => {
      const wanted = new Set(evidence.map((row) => row.messageId.toLowerCase()));
      const found = new Map<string, Message>();
      const keep = (messages: Message[]) => {
        for (const message of messages) {
          if (wanted.has(message.id.toLowerCase())) found.set(message.id.toLowerCase(), message);
        }
      };
      const range = evidenceSeqRange(evidence.map((row) => row.seq));
      if (range !== null) {
        keep((await fetchMessages(workspaceId, channelId, range)).messages);
      } else {
        const pages = await Promise.all(
          evidence.map((row) =>
            fetchMessages(workspaceId, channelId, { before: row.seq + 1, limit: 1 })
          )
        );
        for (const page of pages) keep(page.messages);
      }
      const out: Record<string, Message | null> = {};
      for (const row of evidence) {
        const message = found.get(row.messageId.toLowerCase());
        out[row.messageId] =
          message !== undefined && message.state !== "deleted" ? message : null;
      }
      return out;
    },
    enabled: enabled && evidence.length > 0,
    staleTime: 60_000,
    retry: false,
  });
}

// ---- 기억 주제 목록 (ADR-0196 증보 기2, #7903) --------------------------------
interface MemoryTopicsSnapshot { readonly groups: readonly ChannelMemoryTopicsGroup[]; readonly nextCursor?: string; readonly hasMore: boolean }
export function useMemoryTopics(workspaceId: string, memberId: string, channelId: string, enabled: boolean) {
  const scopeKey = `${workspaceId.toLowerCase()}:${memberId.toLowerCase()}:${channelId.toLowerCase()}`;
  const [controller] = useState(() => createGuardedQuery<MemoryTopicsSnapshot>());
  const state = useSyncExternalStore(controller.subscribe, controller.getState, controller.getState);
  const fetchPage = useCallback(async (signal: AbortSignal, cursor?: string): Promise<MemoryTopicsSnapshot> => {
    const opts = { ...(cursor ? { cursor } : {}), signal };
    if (channelId !== "") { const r = await readChannelMemoryTopicsPage(workspaceId, channelId, opts); return { groups: r.topics.length > 0 ? [{ channelId, topics: r.topics }] : [], ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}), hasMore: r.hasMore }; }
    const r = await readWorkspaceMemoryTopicsPage(workspaceId, opts);
    return { groups: r.channels, ...(r.nextCursor ? { nextCursor: r.nextCursor } : {}), hasMore: r.hasMore };
  }, [workspaceId, channelId]);
  const reload = useCallback(() => controller.run(({ signal }) => fetchPage(signal), { scopeKey }), [controller, fetchPage, scopeKey]);
  const loadMore = useCallback(() => {
    const cur = controller.getState();
    if (cur.status !== "granted" || cur.scopeKey !== scopeKey || !cur.data.hasMore || !cur.data.nextCursor || cur.fetching) return;
    const base = cur.data;
    return controller.run(async ({ signal }) => {
      const next = await fetchPage(signal, base.nextCursor);
      const dup = next.nextCursor === base.nextCursor;
      return { groups: mergeMemoryTopicGroups(base.groups, next.groups), ...(!dup && next.nextCursor ? { nextCursor: next.nextCursor } : {}), hasMore: !dup && next.hasMore };
    }, { scopeKey });
  }, [controller, fetchPage, scopeKey]);
  useEffect(() => { if (!enabled) { controller.purgeScope(scopeKey); return; } void reload(); }, [enabled, controller, scopeKey, reload]);
  const cur = state.scopeKey === scopeKey ? state : null, absent = cur?.status === "denied" && serverSaysAbsent(cur.error);
  return { groups: cur?.status === "granted" ? cur.data.groups : [], hasMore: cur?.status === "granted" && cur.data.hasMore, isFetchingMore: cur?.status === "granted" && cur.fetching, isPending: enabled && (cur === null || cur.status === "checking"), isError: cur?.status === "error", denied: cur?.status === "denied" && !absent, absent, reload, loadMore };
}

/** Server-operator check for summary AI selection (`GET /v1/provider/link`, fail-closed). */
export function useSummaryAiOperator(enabled: boolean) {
  return useGuardedCachedQuery({
    queryKey: ["settings", "provider-link"],
    queryFn: fetchProviderLink,
    enabled,
    retry: false,
  });
}

// ---- 기억 브라우저 (#3170) ----------------------------------------------------

export function useMemoryItemList(workspaceId: string, options: ListMemoryItemsOptions) {
  const searching = options.q !== undefined && options.q.trim() !== "";
  return useInfiniteQuery<MemoryItemPage>({
    queryKey: memoryKeys.itemList(workspaceId, options),
    queryFn: ({ pageParam }) =>
      listMemoryItems(workspaceId, {
        ...options,
        ...(typeof pageParam === "string" ? { cursor: pageParam } : {}),
        limit: options.limit ?? 30,
      }),
    initialPageParam: undefined as string | undefined,
    // A search is ranked and has no cursor (at most 50 hits).
    getNextPageParam: (last) => (searching ? undefined : last.nextCursor),
    retry: retryUnlessAbsent,
  });
}

export function useMemoryItem(workspaceId: string, itemId: string | null) {
  return useQuery<MemoryItemDetail>({
    queryKey: memoryKeys.item(workspaceId, itemId ?? ""),
    queryFn: () => getMemoryItem(workspaceId, itemId ?? ""),
    enabled: itemId !== null,
    // A 404 is "gone or hidden" and will not change on retry.
    retry: false,
  });
}

export function useMemoryItemEvents(workspaceId: string, itemId: string | null) {
  return useQuery<MemoryItemEvent[]>({
    queryKey: memoryKeys.itemEvents(workspaceId, itemId ?? ""),
    queryFn: () => getMemoryItemEvents(workspaceId, itemId ?? ""),
    enabled: itemId !== null,
    retry: false,
  });
}

export function useEditMemoryItem(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ itemId, input }: { itemId: string; input: EditMemoryItemInput }) =>
      editMemoryItem(workspaceId, itemId, input),
    onSuccess: () => client.invalidateQueries({ queryKey: memoryKeys.items(workspaceId) }),
  });
}

export function useForgetMemoryItem(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: (itemId: string) => forgetMemoryItem(workspaceId, itemId),
    onSuccess: () => client.invalidateQueries({ queryKey: memoryKeys.items(workspaceId) }),
  });
}

/** Undo one consolidation event (#3172/#3174). Refetches every item read: a revert reshapes lists and timelines. */
export function useRevertConsolidation(workspaceId: string) {
  const client = useQueryClient();
  return useMutation({
    mutationFn: ({ itemId, eventId }: { itemId: string; eventId: string }) =>
      revertMemoryConsolidation(workspaceId, itemId, eventId),
    onSuccess: () => client.invalidateQueries({ queryKey: memoryKeys.items(workspaceId) }),
    // A 409 means the server's state moved on; read it again either way.
    onError: () => client.invalidateQueries({ queryKey: memoryKeys.items(workspaceId) }),
  });
}

/**
 * Decisions over time (V5). `status: all` because a merged or decayed decision is history
 * and a closed one is still live; the server pages 100 at a time.
 */
export function useDecisionTimelineItems(workspaceId: string, channelId: string, enabled: boolean) {
  return useInfiniteQuery<MemoryItemPage>({
    queryKey: memoryKeys.itemList(workspaceId, {
      kind: "decision",
      status: "all",
      ...(channelId !== "" ? { channelId } : {}),
      limit: 100,
    }),
    queryFn: ({ pageParam }) =>
      listMemoryItems(workspaceId, {
        kind: "decision",
        status: "all",
        ...(channelId !== "" ? { channelId } : {}),
        ...(typeof pageParam === "string" ? { cursor: pageParam } : {}),
        limit: 100,
      }),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    retry: retryUnlessAbsent,
  });
}

/**
 * The ledger of the items whose "replaced by" / "merged into" link only the ledger holds
 * (`ItemDto` carries no closer). One read per closed or merged decision; a failed read
 * leaves that entry without a link rather than failing the timeline.
 */
export function useTimelineEvents(workspaceId: string, itemIds: readonly string[]) {
  return useQueries({
    queries: itemIds.map((itemId) => ({
      queryKey: memoryKeys.itemEvents(workspaceId, itemId),
      queryFn: () => getMemoryItemEvents(workspaceId, itemId),
      retry: false,
    })),
  });
}

// ---- 에이전트별 팀 기억 허용 (ADR-0196 증보 2026-12-02 · ADR-0229 R55, #7410) ---

/**
 * Workspace-admin eligible agent list for per-agent team-memory grants.
 * Caller passes `enabled = isTeamMemoryAdminRole(role)` so members and guests
 * never fire a request; older servers (404/405/501) and stale 403s do not retry.
 */
export function useAgentTeamMemoryGrants(workspaceId: string, enabled: boolean) {
  return useQuery<AgentTeamMemoryGrant[]>({
    queryKey: memoryKeys.agentGrants(workspaceId),
    queryFn: () => listAgentTeamMemoryGrants(workspaceId),
    enabled,
    retry: retryUnlessAbsentOrForbidden,
  });
}

function replaceGrantInList(
  previous: AgentTeamMemoryGrant[] | undefined,
  updated: AgentTeamMemoryGrant
): AgentTeamMemoryGrant[] | undefined {
  if (!previous) return previous;
  let replaced = false;
  const next = previous.map((row) => {
    if (row.agentId === updated.agentId) {
      replaced = true;
      return updated;
    }
    return row;
  });
  return replaced ? next : previous;
}

/**
 * Grant team-memory reading to one agent (R55). Never mutates optimistically:
 * updates the list from the server response and invalidates so the list always
 * reflects authoritative server state.
 */
export function useGrantAgentTeamMemory(workspaceId: string) {
  const client = useQueryClient();
  const key = memoryKeys.agentGrants(workspaceId);
  return useMutation({
    mutationFn: (agentId: string) => grantAgentTeamMemory(workspaceId, agentId),
    onSuccess: (result) => {
      client.setQueryData<AgentTeamMemoryGrant[]>(key, (prev) =>
        replaceGrantInList(prev, result.grant)
      );
      client.setQueryData<AgentTeamMemoryGrant>(
        memoryKeys.agentGrant(workspaceId, result.grant.agentId),
        result.grant
      );
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({
        queryKey: memoryKeys.agentGrant(workspaceId, result.grant.agentId),
      });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: key });
    },
  });
}

/**
 * Revoke team-memory reading from one agent (R55). Confirmation-free one click;
 * updates from the server response and re-syncs the list on both success and failure.
 */
export function useRevokeAgentTeamMemory(workspaceId: string) {
  const client = useQueryClient();
  const key = memoryKeys.agentGrants(workspaceId);
  return useMutation({
    mutationFn: (agentId: string) => revokeAgentTeamMemory(workspaceId, agentId),
    onSuccess: (result) => {
      client.setQueryData<AgentTeamMemoryGrant[]>(key, (prev) =>
        replaceGrantInList(prev, result.grant)
      );
      client.setQueryData<AgentTeamMemoryGrant>(
        memoryKeys.agentGrant(workspaceId, result.grant.agentId),
        result.grant
      );
      void client.invalidateQueries({ queryKey: key });
      void client.invalidateQueries({
        queryKey: memoryKeys.agentGrant(workspaceId, result.grant.agentId),
      });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: key });
    },
  });
}

/**
 * Single-agent team-memory grant state (R55/R56, #7412).
 * Only the agent's active non-guest human owner or a workspace admin may read it;
 * callers pass `enabled` accordingly so other members never send a 403 request.
 */
export function useAgentTeamMemoryGrant(
  workspaceId: string,
  agentId: string,
  enabled: boolean
) {
  return useGuardedCachedQuery<AgentTeamMemoryGrant>({
    queryKey: memoryKeys.agentGrant(workspaceId, agentId),
    queryFn: () => getAgentTeamMemoryGrant(workspaceId, agentId),
    enabled,
    retry: retryUnlessAbsentOrForbidden,
  });
}

/**
 * Turn off (`optedOut: true`) or resume (`optedOut: false`) team-memory reading
 * for an agent owned by the current human member (R56, #7412). Never mutates
 * optimistically: updates both single and list caches from the server response.
 */
export function useOwnerAgentTeamMemoryOptOut(workspaceId: string, agentId: string) {
  const client = useQueryClient();
  const singleKey = memoryKeys.agentGrant(workspaceId, agentId);
  const listKey = memoryKeys.agentGrants(workspaceId);
  return useMutation({
    mutationFn: (optedOut: boolean) =>
      putAgentTeamMemoryOwnerOptOut(workspaceId, agentId, optedOut),
    onSuccess: (result) => {
      client.setQueryData<AgentTeamMemoryGrant>(singleKey, result.grant);
      client.setQueryData<AgentTeamMemoryGrant[]>(listKey, (prev) =>
        replaceGrantInList(prev, result.grant)
      );
      void client.invalidateQueries({ queryKey: singleKey });
      void client.invalidateQueries({ queryKey: listKey });
    },
    onError: () => {
      void client.invalidateQueries({ queryKey: singleKey });
      void client.invalidateQueries({ queryKey: listKey });
    },
  });
}
