import { useCallback, useLayoutEffect, useState, useSyncExternalStore } from "react";
import {
  hashKey, InfiniteQueryObserver, QueryObserver, useQueryClient,
  type InfiniteData, type InfiniteQueryObserverOptions, type QueryClient,
  type QueryKey, type QueryObserverOptions, type QueryObserverResult,
} from "@tanstack/react-query";
import { claimGuardedCache, type GuardedReadEvents } from "@momo/core/lib/guardedQueryScopes";
import { useGuardedQuery } from "./useGuardedQuery";

// Options (including the poll interval) may change on every render. Only a
// different cache, session or key should replace the subscribed observer.
function useObserver<O extends { getCurrentQuery(): { reset(): void } }>(client: QueryClient, queryKey: QueryKey, create: () => O): O {
  const key = hashKey(queryKey);
  const [current, setCurrent] = useState(() => ({ client, key, observer: create() }));
  if (current.client !== client || current.key !== key) {
    setCurrent({ client, key, observer: create() });
  }
  useLayoutEffect(() => {
    const query = current.observer.getCurrentQuery();
    if (!claimGuardedCache(client, query)) query.reset();
  }, [current, client]);
  return current.observer;
}

interface Policy {
  enabled?: boolean;
  scopeLength?: number;
  deniedStatuses?: readonly number[];
  freshOnly?: boolean;
  keepPrevious?: boolean;
  onDenied?: (error: unknown) => void;
}

interface Source<T> {
  getCurrentQuery(): { queryKey: QueryKey };
  getCurrentResult(): QueryObserverResult<T>;
  subscribe(listener: () => void): () => void;
}

// SSR runs before the guard mounts. Keep even cached error and timing metadata hidden.
const serverSnapshot = {
  isPaused: false, isFetching: false, dataUpdatedAt: 0, error: null, isError: false,
};

// Keep TanStack's deduplication, polling, invalidations and pagination. Only
// the guard can release data. A manual cache write is never a server answer.
function useGuardedObserver<T>(client: QueryClient, source: Source<T>, policy: Policy) {
  const queryKey = source.getCurrentQuery().queryKey;
  const { scopeLength, deniedStatuses } = policy;
  const scopeKey = hashKey(queryKey.slice(0, scopeLength));
  const { freshOnly, keepPrevious, enabled = true, onDenied } = policy;
  const observe = useCallback((events: GuardedReadEvents<T>) => {
    const initial = source.getCurrentResult();
    if (!freshOnly && initial.isSuccess && initial.data !== undefined) events.cached(initial.data);
    if (initial.fetchStatus !== "idle") events.start();
    return client.getQueryCache().subscribe(event => {
      if (event.type !== "updated" || event.query !== source.getCurrentQuery()) return;
      const { action } = event;
      if (action.type === "fetch") events.start();
      if (action.type === "success") {
        const result = source.getCurrentResult();
        if (!result.isSuccess) return;
        if (action.manual) events.local(result.data);
        else events.success(result.data);
      }
      if (action.type === "failed" || action.type === "error") {
        const denied = events.failure(action.error, {
          retrying: action.type === "failed", keepPrevious, deniedStatuses,
        });
        if (!denied) return;
        event.query.setState({ data: undefined, dataUpdatedAt: 0, isInvalidated: true });
        if (scopeLength === undefined) return;
        // Clear other pages too. A subsequent 200 on another tab must not
        // make the old pages available via a cache hit.
        const prefix = event.query.queryKey.slice(0, scopeLength);
        for (const query of client.getQueryCache().findAll({ queryKey: prefix })) {
          if (query !== event.query) query.reset();
        }
      }
    });
  }, [client, source, freshOnly, keepPrevious, scopeLength, deniedStatuses]);
  const guard = useGuardedQuery<T>({
    scopeKey, queryKey, observe, enabled, onDenied, refetch: source.getCurrentResult().refetch,
  });
  const result = useSyncExternalStore<QueryObserverResult<T> | typeof serverSnapshot>(
    useCallback(notify => source.subscribe(notify), [source]),
    () => source.getCurrentResult(),
    () => serverSnapshot
  );
  const isError = guard.state === "denied" || guard.state === "error" || result.isError;
  const common = {
    refetch: guard.refetch,
    isPaused: result.isPaused,
    isFetching: result.isFetching,
    dataUpdatedAt: result.dataUpdatedAt,
    lastError: result.error,
    deny: guard.deny,
    denied: guard.state === "denied",
  };
  if (isError) {
    return { ...common, data: guard.data, error: guard.error ?? result.error, isLoading: false,
      isPending: false, isError: true, isSuccess: false } as const;
  }
  if (guard.state === "granted") {
    return { ...common, data: guard.data, error: null, isLoading: false,
      isPending: false, isError: false, isSuccess: true } as const;
  }
  return { ...common, data: undefined, error: null, isLoading: enabled && !result.isPaused,
    isPending: true, isError: false, isSuccess: false } as const;
}

export function useGuardedCachedQuery<T, U = T>(
  options: QueryObserverOptions<T, Error, U> & Policy,
  providedClient?: QueryClient
) {
  const client = useQueryClient(providedClient);
  const { scopeLength, deniedStatuses, onDenied, keepPrevious, freshOnly, ...read } = options;
  const observer = useObserver(client, read.queryKey, () => new QueryObserver(client, read));
  useLayoutEffect(() => observer.setOptions(read));
  return useGuardedObserver<U>(client, observer, {
    scopeLength, deniedStatuses, onDenied, keepPrevious, freshOnly, enabled: read.enabled,
  });
}

export function useGuardedInfiniteQuery<T>(
  options: InfiniteQueryObserverOptions<T, Error, InfiniteData<T>, QueryKey, string | undefined> & Pick<Policy, "scopeLength" | "enabled">
) {
  const client = useQueryClient();
  const { scopeLength, ...read } = options;
  const observer = useObserver(client, read.queryKey, () => new InfiniteQueryObserver(client, read));
  useLayoutEffect(() => observer.setOptions(read));
  const guard = useGuardedObserver<InfiniteData<T>>(client, observer, {
    scopeLength, enabled: read.enabled, keepPrevious: true,
  });
  const result = observer.getCurrentResult();
  return {
    ...guard,
    hasNextPage: !!guard.data && result.hasNextPage,
    fetchNextPage: () => void result.fetchNextPage(),
    isFetchingNextPage: result.isFetchingNextPage,
    isFetchNextPageError: result.isFetchNextPageError,
  };
}
