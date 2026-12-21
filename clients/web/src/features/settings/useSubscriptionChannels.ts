import { useLayoutEffect, useRef, useState } from "react";
import {
  onlineManager,
  useMutation,
  useQueryClient,
  type UseMutationOptions,
} from "@tanstack/react-query";
import { listChannels, type Channel } from "@momo/core/lib/api";
import {
  listEventSubscriptionDeliveries,
  type EventSubscriptionDelivery,
} from "@momo/core/features/settings/eventSubscriptions";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { channelsQueryKey } from "@/features/workspace/useWorkspace";

/** Live online state for non-queueing subscription submit guards. */
export function isSubscriptionClientOnline(): boolean {
  return onlineManager.isOnline();
}

/**
 * Delivery log read for a subscription row. Channel-scoped panels close on
 * disconnect and must never enqueue reads for automatic replay on reconnect.
 */
export function useSubscriptionDeliveriesQuery(
  workspaceId: string,
  subscriptionId: string,
  channelScoped: boolean,
  requireAccess: () => void
) {
  return useGuardedCachedQuery<EventSubscriptionDelivery[]>({
    queryKey: [
      "settings",
      "event-subscription-deliveries",
      workspaceId,
      subscriptionId,
    ],
    queryFn: () => {
      requireAccess();
      return listEventSubscriptionDeliveries(workspaceId, subscriptionId);
    },
    ...(channelScoped && {
      networkMode: "always" as const,
      refetchOnReconnect: false,
      refetchOnMount: "always" as const,
    }),
    retry: false,
  });
}

/**
 * Mutation that fails immediately while offline instead of pausing in
 * TanStack Query's default online queue and replaying a stale draft later.
 */
export function useNoReplayMutation<
  TData = unknown,
  TError = Error,
  TVariables = void,
  TContext = unknown,
>(options: Omit<UseMutationOptions<TData, TError, TVariables, TContext>, "networkMode">) {
  return useMutation({
    ...options,
    networkMode: "always",
  });
}

/**
 * The general channel cache can still be fresh after a disconnect. Require a
 * new membership read on entry, when enabled transitions on, and on recovery,
 * even within its staleTime. QueryClient can resume mutations before it
 * notifies its query observers.
 */
export function useSubscriptionChannels(
  workspaceId: string,
  offline: boolean,
  enabled = true
) {
  const client = useQueryClient();
  const queryKey = channelsQueryKey(workspaceId);
  const query = useGuardedCachedQuery({
    queryKey,
    queryFn: () => listChannels(workspaceId),
    enabled,
    refetchOnMount: "always",
  });
  const { refetch } = query;
  const blocked = useRef(!enabled || offline || !onlineManager.isOnline());
  const interrupted = useRef(offline || !onlineManager.isOnline());
  const [checking, setChecking] = useState(blocked.current);

  useLayoutEffect(() => {
    let generation = 0;
    function connectionChanged(online: boolean) {
      const current = ++generation;
      if (offline || !online) {
        interrupted.current = true;
        blocked.current = true;
        setChecking(true);
      } else if (!enabled) {
        blocked.current = true;
        setChecking(true);
      } else if (blocked.current) {
        // Replace any read started before the interruption. A second
        // disconnect must keep the gate shut even if this promise settles.
        const wasInterrupted = interrupted.current;
        interrupted.current = false;
        const key = channelsQueryKey(workspaceId);
        const state = client.getQueryState(key);
        // TanStack deduplicates refetch against an initial read with no
        // data, even with cancelRefetch. Discard that old connection's read.
        if (wasInterrupted && state?.fetchStatus === "fetching" && state.data === undefined) {
          void client.cancelQueries({ queryKey: key, exact: true });
        }
        void refetch({ cancelRefetch: wasInterrupted }).then(() => {
          if (current !== generation) return;
          blocked.current = false;
          setChecking(false);
        });
      }
    }
    connectionChanged(onlineManager.isOnline());
    const unsubscribe = onlineManager.subscribe(connectionChanged);
    return () => {
      generation++;
      unsubscribe();
    };
  }, [client, enabled, offline, refetch, workspaceId]);

  // Read the cache at dispatch time, including invalidation/pauses that
  // React has not rendered yet. A captured successful result is insufficient.
  function currentChannels(): Channel[] | undefined {
    const state = client.getQueryState<Channel[]>(queryKey);
    if (
      !enabled || offline || blocked.current || !onlineManager.isOnline() ||
      state?.status !== "success" || state.fetchStatus !== "idle" || state.isInvalidated
    ) return undefined;
    return state.data;
  }

  return {
    ...query,
    isPaused: offline || checking || query.isPaused,
    currentChannels,
  };
}
