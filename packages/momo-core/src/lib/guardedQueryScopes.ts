import {
  createGuardedQuery,
  classifyGuardedFailure,
  sameSessionStamp,
  snapshotSessionStamp,
  type GuardedQueryDeniedState,
  type GuardedQueryRunContext,
  type GuardedQueryTicket,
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

// A dormant cache entry can outlive every reader, including across A → B → A.
// Remember ownership weakly so no cache entry is kept alive by the guard.
const generations = new WeakMap<object, { purged: boolean }>();
const owners = new WeakMap<object, object>();

export function claimGuardedCache(client: object, entry: object): boolean {
  const generation = generations.get(client) ?? { purged: false };
  generations.set(client, generation);
  const previous = owners.get(entry);
  owners.set(entry, generation);
  return previous === generation || (previous === undefined && !generation.purged);
}

export function purgeGuardedQueries(client: object): void {
  // Unguarded writes have no owner and may predate the switch, even without readers.
  generations.set(client, { purged: true });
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

// An observed read can start outside React (invalidation, reconnect, polling or
// pagination). Bind its events to the same tickets as a direct queryFn.
export interface GuardedReadEvents<T> {
  start(): void;
  cancel(): void;
  success(data: T): void;
  failure(error: unknown, options: {
    retrying: boolean;
    keepPrevious?: boolean;
    deniedStatuses?: readonly number[];
  }): boolean;
  cached(data: T): void;
  local(data: T): void;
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
    deny(error: unknown, status: number) {
      if (active) query.deny(query.begin(), status, error);
    },
    observe(subscribe: (events: GuardedReadEvents<T>) => () => void) {
      let ticket: GuardedQueryTicket | undefined;
      return subscribe({
        start() {
          ticket = query.begin();
        },
        cancel() {
          // A reverted fetch no longer blocks optimistic edits to an existing grant.
          // Never treat the reverted cache contents as a new answer.
          ticket = undefined;
        },
        success(data) {
          if (ticket) query.succeed(ticket, data);
          ticket = undefined;
        },
        failure(error, { retrying, keepPrevious, deniedStatuses }) {
          if (!ticket) return false;
          const failure = classifyGuardedFailure(error, deniedStatuses);
          if (failure.kind === "denied") {
            const { applied, state, discardReason } = query.deny(ticket, failure.status, error);
            // Other observers of this exact request already received the
            // mirrored denial. A discarded session must never start a retry.
            const shared = discardReason === "denied_lock" && state.error === error;
            ticket = retrying && (applied || shared) ? query.begin() : undefined;
            return applied;
          }
          if (!retrying) {
            const previous = query.getState();
            if (keepPrevious && previous.status === "granted") {
              query.succeed(ticket, previous.data);
            } else {
              query.fail(ticket, error);
            }
            ticket = undefined;
          }
          return false;
        },
        cached(data) {
          if (query.getState().status === "checking" && !ticket) query.succeed(query.begin(), data);
        },
        local(data) {
          // Optimistic edits can update a grant, never grant permission.
          if (query.getState().status === "granted" && !ticket) query.succeed(query.begin(), data);
        },
      });
    },
    async refetch(fetcher: GuardedQueryInput<T>["queryFn"]) {
      if (active) await query.run(fetcher);
    },
  };
}
