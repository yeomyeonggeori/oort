import {createContext, useContext, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore} from 'react';
import {hashKey, type RefetchOptions, useQueryClient, type QueryClient} from '@tanstack/react-query';
import {createGuardedReader, type GuardedReadEvents, type GuardedQueryInput} from '@momo/core/lib/guardedQueryScopes';

export const GuardedSessionKey = createContext('');

type ObservedRead<T> = Omit<GuardedQueryInput<T>, 'queryFn'> & {
  observe: (events: GuardedReadEvents<T>) => () => void;
  refetch: (options?: RefetchOptions) => Promise<{ isError: boolean }>;
};

// queryKey identifies this filter. scopeKey spans every tab with the same permission.
export function useGuardedQuery<T>(options: GuardedQueryInput<T> | ObservedRead<T>, providedClient?: QueryClient) {
  const client = useQueryClient(providedClient);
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
  const observe = 'observe' in options ? options.observe : undefined;
  useLayoutEffect(() => enabled && observe ? reader.observe(observe) : undefined, [enabled, reader, observe]);
  // React can batch a denial and the following grant into one render.
  // Discard transient UI (e.g. confirmation) even in that case.
  useLayoutEffect(() => {
    let seen: number | null = null;
    const notify = () => {
      const { deniedAtSeq, error } = reader.getState();
      if (deniedAtSeq !== null && deniedAtSeq !== seen) latest.current.onDenied?.(error);
      seen = deniedAtSeq;
    };
    if (!observe) notify();
    return reader.subscribe(notify);
  }, [reader, observe]);
  const refetch = useCallback(async (refetchOptions?: RefetchOptions) => {
    const current = latest.current;
    if ('observe' in current) {
      // Pull-to-refresh needs the outcome, never the stale data on an error.
      const { isError } = await current.refetch(refetchOptions);
      return { isError };
    }
    return reader.refetch(current.queryFn);
  }, [reader]);
  useEffect(() => {
    if (enabled && !observe) void refetch();
  }, [enabled, observe, refetch]);

  const common = {deny: reader.deny, refetch, fetching: snapshot.fetching, error: snapshot.error};
  return snapshot.status === 'granted'
    ? {...common, state: snapshot.status, data: snapshot.data} as const
    : {...common, state: snapshot.status, data: undefined} as const;
}
