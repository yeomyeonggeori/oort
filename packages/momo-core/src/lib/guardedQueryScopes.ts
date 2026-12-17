import {
  createGuardedQuery,
  sameSessionStamp,
  snapshotSessionStamp,
  type GuardedQueryDeniedState,
  type GuardedQueryRunContext,
} from "./guardedQuery";

interface Reader {
  lock(denial: GuardedQueryDeniedState): void;
  purge(): void;
}

interface Scope {
  readers: Set<Reader>;
  denial?: GuardedQueryDeniedState;
}

// Only the denial survives a tab unmount. Answers belong to one reader/filter.
const clients = new WeakMap<object, Map<string, Scope>>();

export function purgeGuardedQueries(client: object): void {
  const scopes = clients.get(client);
  if (!scopes) return;
  for (const [key, scope] of scopes) {
    scope.denial = undefined;
    for (const reader of scope.readers) reader.purge();
    if (!scope.readers.size) scopes.delete(key);
  }
}

export interface GuardedQueryInput<T> {
  scopeKey: string;
  queryKey: readonly unknown[];
  queryFn(context: GuardedQueryRunContext): Promise<T>;
  enabled?: boolean;
  onDenied?(error: unknown): void;
}

export function createGuardedReader<T>(client: object, scopeKey: string) {
  const query = createGuardedQuery<T>({ scopeKey });
  let active = false;
  let mirrored = false;
  const reader: Reader = {
    purge: () => query.purgeScope(),
    lock(denial) {
      // Issue a local denial ticket so even a fetch ignoring abort cannot reopen this tab.
      mirrored = true;
      try {
        query.deny(query.begin(), denial.deniedStatus, denial.error);
      } finally {
        mirrored = false;
      }
    },
  };

  return {
    getState: query.getState,
    subscribe: query.subscribe,
    mount() {
      active = true;
      const scopes = clients.get(client) ?? new Map<string, Scope>();
      clients.set(client, scopes);
      const scope: Scope = scopes.get(scopeKey) ?? { readers: new Set() };
      scopes.set(scopeKey, scope);
      scope.readers.add(reader);
      if (scope.denial && !sameSessionStamp(scope.denial.session, snapshotSessionStamp())) {
        scope.denial = undefined;
      }
      if (scope.denial) reader.lock(scope.denial);

      let previous = query.getState();
      const stop = query.subscribe((state) => {
        const before = previous;
        previous = state;
        if (state.status === "granted" && !state.fetching) scope.denial = undefined;
        if (state.status !== "denied" || state.deniedAtSeq === before.deniedAtSeq) return;
        if (!mirrored) {
          scope.denial = state;
          for (const peer of scope.readers) {
            if (peer !== reader) peer.lock(state);
          }
        }
      });
      return () => {
        active = false;
        stop();
        scope.readers.delete(reader);
        if (!scope.readers.size && !scope.denial) scopes.delete(scopeKey);
        reader.purge();
      };
    },
    async refetch(fetcher: GuardedQueryInput<T>["queryFn"]) {
      if (active) await query.run(fetcher);
    },
  };
}
