import {createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore} from 'react';
import {hashKey, useQueryClient} from '@tanstack/react-query';
import {createGuardedReader, type GuardedQueryInput} from '@momo/core/lib/guardedQueryScopes';

export const GuardedSessionKey = createContext('');

// queryKey identifies this filter. scopeKey spans every tab with the same permission.
export function useGuardedQuery<T>(options: GuardedQueryInput<T>) {
  const client = useQueryClient();
  const {scopeKey, enabled = true} = options;
  const session = useContext(GuardedSessionKey);
  const key = hashKey([session, options.queryKey]);
  const latest = useRef(options);
  useLayoutEffect(() => {
    latest.current = options;
  });
  const identity = useMemo(() => ({scopeKey, key, enabled}), [scopeKey, key, enabled]);
  const reader = useMemo(() => createGuardedReader<T>(client, identity.scopeKey), [client, identity]);
  const snapshot = useSyncExternalStore(reader.subscribe, reader.getState, reader.getState);
  useLayoutEffect(() => reader.mount(), [reader]);
  // Notify only after every peer is locked, once per denial even across transient failures.
  const {deniedAtSeq, error} = snapshot;
  useEffect(() => {
    if (deniedAtSeq !== null) latest.current.onDenied?.(error);
  }, [reader, deniedAtSeq, error]);
  const refetch = useCallback(() => reader.refetch(latest.current.queryFn), [reader]);
  useEffect(() => {
    if (enabled) void refetch();
  }, [enabled, refetch]);

  const common = {refetch, fetching: snapshot.fetching, error: snapshot.error};
  return snapshot.status === 'granted'
    ? {...common, state: snapshot.status, data: snapshot.data} as const
    : {...common, state: snapshot.status, data: undefined} as const;
}
