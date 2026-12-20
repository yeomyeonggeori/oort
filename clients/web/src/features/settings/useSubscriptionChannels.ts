import { useLayoutEffect, useRef, useState } from "react";
import { onlineManager, useQueryClient } from "@tanstack/react-query";
import { listChannels, type Channel } from "@momo/core/lib/api";
import { useGuardedCachedQuery } from "@/lib/useGuardedCachedQuery";
import { channelsQueryKey } from "@/features/workspace/useWorkspace";

/**
 * The general channel cache can still be fresh after a disconnect. Require a
 * new membership read on entry and on recovery, even within its staleTime.
 * QueryClient can resume mutations before it notifies its query observers.
 */
export function useSubscriptionChannels(workspaceId: string, offline: boolean) {
  const client = useQueryClient();
  const queryKey = channelsQueryKey(workspaceId);
  const query = useGuardedCachedQuery({
    queryKey,
    queryFn: () => listChannels(workspaceId),
    refetchOnMount: "always",
  });
  const { refetch } = query;
  const blocked = useRef(offline || !onlineManager.isOnline());
  const [checking, setChecking] = useState(blocked.current);

  useLayoutEffect(() => {
    let generation = 0;
    function connectionChanged(online: boolean) {
      const current = ++generation;
      if (offline || !online) {
        blocked.current = true;
        setChecking(true);
      } else if (blocked.current) {
        // Replace any read started before the interruption. A second
        // disconnect must keep the gate shut even if this promise settles.
        const key = channelsQueryKey(workspaceId);
        const state = client.getQueryState(key);
        // TanStack deduplicates refetch against an initial read with no
        // data, even with cancelRefetch. Discard that old connection's read.
        if (state?.fetchStatus === "fetching" && state.data === undefined) {
          void client.cancelQueries({ queryKey: key, exact: true });
        }
        void refetch().then(() => {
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
  }, [client, offline, refetch, workspaceId]);

  // Read the cache at dispatch time, including invalidation/pauses that
  // React has not rendered yet. A captured successful result is insufficient.
  function currentChannels(): Channel[] | undefined {
    const state = client.getQueryState<Channel[]>(queryKey);
    if (
      offline || blocked.current || !onlineManager.isOnline() ||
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
