import { ApiError } from "./api";
import { sessionStamp } from "./sessionStamp";

// =============================================================================
// Platform-free guarded query state machine (#7603).
//
// Solves four recurring client-query failure modes in one pure core module:
//   1. Permission loss (401/403/404) leaving stale data behind, or a later
//      500/offline failure reviving previously cached data.
//   2. A slow 200 response started before a 403/404 denial arriving afterward
//      and reopening `granted`.
//   3. Late out-of-order responses or responses from another filter/scope
//      overwriting the active state.
//   4. In-flight responses from a previous session (`epoch` / `member` /
//      `server`) or before `purgeScope` landing after a switch or reset.
// =============================================================================

export type GuardedQueryStatus = "checking" | "granted" | "denied" | "error";

export type GuardedDeniedStatus = 401 | 403 | 404;

export const DEFAULT_GUARDED_DENIED_STATUSES: readonly GuardedDeniedStatus[] = [
  401,
  403,
  404,
];

/** Plain value snapshot of `SessionStamp`'s identity boundary (epoch, member, server). */
export interface GuardedSessionStamp {
  readonly epoch: number;
  readonly member: string | null;
  readonly server: string;
}

/** Token bound to one started request: sequence, scope epoch, and session boundary. */
export interface GuardedQueryTicket {
  readonly seq: number;
  readonly scopeKey: string;
  readonly scopeEpoch: number;
  readonly session: GuardedSessionStamp;
}

export type GuardedQueryDiscardReason =
  | "session_mismatch"
  | "scope_mismatch"
  | "denied_lock"
  | "stale_seq";

interface GuardedQueryStateBase {
  readonly scopeKey: string;
  readonly scopeEpoch: number;
  readonly session: GuardedSessionStamp;
  readonly issuedSeq: number;
  readonly settledSeq: number;
  readonly minValidSeq: number;
  readonly fetching: boolean;
}

export interface GuardedQueryCheckingState extends GuardedQueryStateBase {
  readonly status: "checking";
  readonly data: undefined;
  readonly error: undefined;
  readonly deniedStatus: null;
  readonly deniedAtSeq: null;
}

export interface GuardedQueryGrantedState<T> extends GuardedQueryStateBase {
  readonly status: "granted";
  readonly data: T;
  readonly error: undefined;
  readonly deniedStatus: null;
  readonly deniedAtSeq: null;
}

export interface GuardedQueryDeniedState<E = unknown> extends GuardedQueryStateBase {
  readonly status: "denied";
  readonly data: undefined;
  readonly error: E | undefined;
  readonly deniedStatus: number;
  readonly deniedAtSeq: number;
}

export interface GuardedQueryErrorState<E = unknown> extends GuardedQueryStateBase {
  readonly status: "error";
  readonly data: undefined;
  readonly error: E;
  readonly deniedStatus: null;
  readonly deniedAtSeq: null;
}

export type GuardedQueryState<T, E = unknown> =
  | GuardedQueryCheckingState
  | GuardedQueryGrantedState<T>
  | GuardedQueryDeniedState<E>
  | GuardedQueryErrorState<E>;

export interface GuardedQuerySettleResult<T, E = unknown> {
  readonly state: GuardedQueryState<T, E>;
  readonly applied: boolean;
  readonly discardReason: GuardedQueryDiscardReason | null;
}

export type GuardedFailureClassification =
  | { readonly kind: "denied"; readonly status: number }
  | { readonly kind: "error"; readonly status: number | null };

export interface GuardedQueryInitOptions {
  readonly scopeKey?: string;
  readonly session?: GuardedSessionStamp;
}

export interface GuardedQueryBeginOptions {
  readonly scopeKey?: string;
  readonly session?: GuardedSessionStamp;
}

export interface GuardedQueryPurgeOptions {
  readonly scopeKey?: string;
  readonly session?: GuardedSessionStamp;
}

export interface GuardedQueryFailureOptions {
  readonly deniedStatuses?: readonly number[];
  readonly currentSession?: GuardedSessionStamp;
}

/** Copy only the immutable session identity fields (`epoch`, `member`, `server`). */
export function snapshotSessionStamp(
  stamp: GuardedSessionStamp = sessionStamp()
): GuardedSessionStamp {
  return {
    epoch: stamp.epoch,
    member: stamp.member,
    server: stamp.server,
  };
}

/** True iff both stamps name the exact same sign-in epoch, member, and server. */
export function sameSessionStamp(
  a: GuardedSessionStamp,
  b: GuardedSessionStamp
): boolean {
  return a.epoch === b.epoch && a.member === b.member && a.server === b.server;
}

/**
 * Distinguish server permission/absence denials (default 401/403/404 `ApiError`)
 * from transient server/network/generic failures. A plain `Error("403")` is never
 * treated as a server denial.
 */
export function classifyGuardedFailure(
  error: unknown,
  deniedStatuses: readonly number[] = DEFAULT_GUARDED_DENIED_STATUSES
): GuardedFailureClassification {
  if (error instanceof ApiError) {
    if (deniedStatuses.includes(error.status)) {
      return { kind: "denied", status: error.status };
    }
    return { kind: "error", status: error.status };
  }
  return { kind: "error", status: null };
}

/** Create an initial `checking` state with no data and no denial lock. */
export function initialGuardedQueryState(
  options: GuardedQueryInitOptions = {}
): GuardedQueryCheckingState {
  return {
    status: "checking",
    data: undefined,
    error: undefined,
    deniedStatus: null,
    deniedAtSeq: null,
    scopeKey: options.scopeKey ?? "",
    scopeEpoch: 0,
    session: snapshotSessionStamp(options.session),
    issuedSeq: 0,
    settledSeq: 0,
    minValidSeq: 0,
    fetching: false,
  };
}

/**
 * Reset the current scope to `checking`, drop held data and any denial lock,
 * and advance `scopeEpoch` / `minValidSeq` so every in-flight request started
 * before this call is discarded when it settles.
 */
export function purgeScope<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  options: GuardedQueryPurgeOptions = {}
): GuardedQueryCheckingState {
  return {
    status: "checking",
    data: undefined,
    error: undefined,
    deniedStatus: null,
    deniedAtSeq: null,
    scopeKey: options.scopeKey ?? state.scopeKey,
    scopeEpoch: state.scopeEpoch + 1,
    session: snapshotSessionStamp(options.session ?? state.session),
    issuedSeq: state.issuedSeq,
    settledSeq: state.settledSeq,
    minValidSeq: state.issuedSeq,
    fetching: false,
  };
}

/**
 * Compare `state.session` with `currentSession`. If any of `epoch`, `member`,
 * or `server` changed, purge held data and invalidate all prior in-flight
 * tickets; otherwise return `state` untouched.
 */
export function syncGuardedSession<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  currentSession: GuardedSessionStamp = snapshotSessionStamp()
): GuardedQueryState<T, E> {
  const next = snapshotSessionStamp(currentSession);
  if (sameSessionStamp(state.session, next)) return state;
  return purgeScope(state, { session: next });
}

/**
 * Start a new query attempt and issue its monotonically numbered ticket.
 * If `scopeKey` or `session` differs from `state`, the previous scope is
 * purged first so old data is cleared and prior in-flight responses are
 * invalidated. Within the same scope and session, `granted` keeps showing its
 * current data while refetching, and `denied` stays locked until a post-denial
 * 200 succeeds.
 */
export function beginGuardedQuery<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  options: GuardedQueryBeginOptions = {}
): {
  readonly state: GuardedQueryState<T, E>;
  readonly ticket: GuardedQueryTicket;
} {
  const nextScopeKey = options.scopeKey ?? state.scopeKey;
  const nextSession = snapshotSessionStamp(options.session ?? state.session);
  const boundaryChanged =
    nextScopeKey !== state.scopeKey || !sameSessionStamp(state.session, nextSession);
  const base: GuardedQueryState<T, E> = boundaryChanged
    ? purgeScope(state, { scopeKey: nextScopeKey, session: nextSession })
    : state;

  const seq = base.issuedSeq + 1;
  const ticket: GuardedQueryTicket = {
    seq,
    scopeKey: base.scopeKey,
    scopeEpoch: base.scopeEpoch,
    session: base.session,
  };

  let nextState: GuardedQueryState<T, E>;
  if (base.status === "granted") {
    nextState = {
      ...base,
      issuedSeq: seq,
      fetching: true,
    };
  } else if (base.status === "denied") {
    nextState = {
      ...base,
      issuedSeq: seq,
      fetching: true,
    };
  } else {
    nextState = {
      status: "checking",
      data: undefined,
      error: undefined,
      deniedStatus: null,
      deniedAtSeq: null,
      scopeKey: base.scopeKey,
      scopeEpoch: base.scopeEpoch,
      session: base.session,
      issuedSeq: seq,
      settledSeq: base.settledSeq,
      minValidSeq: base.minValidSeq,
      fetching: true,
    };
  }

  return { state: nextState, ticket };
}

function checkTicketBoundaries<T, E>(
  state: GuardedQueryState<T, E>,
  ticket: GuardedQueryTicket,
  currentSession?: GuardedSessionStamp
):
  | { readonly ok: true; readonly state: GuardedQueryState<T, E> }
  | { readonly ok: false; readonly result: GuardedQuerySettleResult<T, E> } {
  const synced =
    currentSession === undefined ? state : syncGuardedSession(state, currentSession);

  if (!sameSessionStamp(ticket.session, synced.session)) {
    return {
      ok: false,
      result: { state: synced, applied: false, discardReason: "session_mismatch" },
    };
  }
  if (
    ticket.scopeKey !== synced.scopeKey ||
    ticket.scopeEpoch !== synced.scopeEpoch ||
    ticket.seq <= synced.minValidSeq
  ) {
    return {
      ok: false,
      result: { state: synced, applied: false, discardReason: "scope_mismatch" },
    };
  }
  if (ticket.seq <= 0 || ticket.seq > synced.issuedSeq) {
    return {
      ok: false,
      result: { state: synced, applied: false, discardReason: "stale_seq" },
    };
  }
  return { ok: true, state: synced };
}

/**
 * Settle a server 200 success. Only the latest active request within the same
 * session and scope — and strictly started after any active `deniedAtSeq` —
 * can enter or update `granted`.
 */
export function settleGuardedSuccess<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  ticket: GuardedQueryTicket,
  data: T,
  currentSession?: GuardedSessionStamp
): GuardedQuerySettleResult<T, E> {
  const checked = checkTicketBoundaries(state, ticket, currentSession);
  if (!checked.ok) return checked.result;
  const synced = checked.state;

  if (synced.deniedAtSeq !== null && ticket.seq <= synced.deniedAtSeq) {
    return { state: synced, applied: false, discardReason: "denied_lock" };
  }
  if (ticket.seq < synced.issuedSeq || ticket.seq <= synced.settledSeq) {
    return { state: synced, applied: false, discardReason: "stale_seq" };
  }

  return {
    applied: true,
    discardReason: null,
    state: {
      status: "granted",
      data,
      error: undefined,
      deniedStatus: null,
      deniedAtSeq: null,
      scopeKey: synced.scopeKey,
      scopeEpoch: synced.scopeEpoch,
      session: synced.session,
      issuedSeq: synced.issuedSeq,
      settledSeq: ticket.seq,
      minValidSeq: synced.minValidSeq,
      fetching: false,
    },
  };
}

/**
 * Settle a permission/absence denial (401/403/404). Immediately clears held
 * data and pins `deniedAtSeq` to `issuedSeq` so every request started before
 * this denial (including already in-flight 200s) is locked out.
 */
export function settleGuardedDenied<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  ticket: GuardedQueryTicket,
  deniedStatus: number,
  error?: E,
  currentSession?: GuardedSessionStamp
): GuardedQuerySettleResult<T, E> {
  const checked = checkTicketBoundaries(state, ticket, currentSession);
  if (!checked.ok) return checked.result;
  const synced = checked.state;

  if (synced.deniedAtSeq !== null && ticket.seq <= synced.deniedAtSeq) {
    return { state: synced, applied: false, discardReason: "denied_lock" };
  }
  if (ticket.seq <= synced.settledSeq) {
    return { state: synced, applied: false, discardReason: "stale_seq" };
  }

  const nextDeniedAtSeq = Math.max(synced.deniedAtSeq ?? 0, synced.issuedSeq, ticket.seq);
  return {
    applied: true,
    discardReason: null,
    state: {
      status: "denied",
      data: undefined,
      error,
      deniedStatus,
      deniedAtSeq: nextDeniedAtSeq,
      scopeKey: synced.scopeKey,
      scopeEpoch: synced.scopeEpoch,
      session: synced.session,
      issuedSeq: synced.issuedSeq,
      settledSeq: Math.max(synced.settledSeq, ticket.seq),
      minValidSeq: synced.minValidSeq,
      fetching: false,
    },
  };
}

/**
 * Settle a non-denial failure (500, timeout, offline `NetworkError`, etc.).
 * When already locked in `denied`, keeps `status: "denied"`, `data: undefined`,
 * and `deniedAtSeq` intact so a transient error never revives old data or
 * escapes the denial lock.
 */
export function settleGuardedError<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  ticket: GuardedQueryTicket,
  error: E,
  currentSession?: GuardedSessionStamp
): GuardedQuerySettleResult<T, E> {
  const checked = checkTicketBoundaries(state, ticket, currentSession);
  if (!checked.ok) return checked.result;
  const synced = checked.state;

  if (synced.deniedAtSeq !== null) {
    if (ticket.seq <= synced.deniedAtSeq) {
      return { state: synced, applied: false, discardReason: "denied_lock" };
    }
    if (ticket.seq < synced.issuedSeq || ticket.seq <= synced.settledSeq) {
      return { state: synced, applied: false, discardReason: "stale_seq" };
    }
    return {
      applied: false,
      discardReason: "denied_lock",
      state: {
        ...synced,
        settledSeq: ticket.seq,
        fetching: false,
      },
    };
  }

  if (ticket.seq < synced.issuedSeq || ticket.seq <= synced.settledSeq) {
    return { state: synced, applied: false, discardReason: "stale_seq" };
  }

  return {
    applied: true,
    discardReason: null,
    state: {
      status: "error",
      data: undefined,
      error,
      deniedStatus: null,
      deniedAtSeq: null,
      scopeKey: synced.scopeKey,
      scopeEpoch: synced.scopeEpoch,
      session: synced.session,
      issuedSeq: synced.issuedSeq,
      settledSeq: ticket.seq,
      minValidSeq: synced.minValidSeq,
      fetching: false,
    },
  };
}

/** Classify `error` via `classifyGuardedFailure` and route to `denied` or `error`. */
export function settleGuardedFailure<T, E = unknown>(
  state: GuardedQueryState<T, E>,
  ticket: GuardedQueryTicket,
  error: E,
  options: GuardedQueryFailureOptions = {}
): GuardedQuerySettleResult<T, E> {
  const classified = classifyGuardedFailure(error, options.deniedStatuses);
  if (classified.kind === "denied") {
    return settleGuardedDenied(
      state,
      ticket,
      classified.status,
      error,
      options.currentSession
    );
  }
  return settleGuardedError(state, ticket, error, options.currentSession);
}

export interface GuardedQueryOptions {
  readonly scopeKey?: string;
  readonly deniedStatuses?: readonly number[];
  readonly readSessionStamp?: () => GuardedSessionStamp;
}

export interface GuardedQueryRunContext {
  readonly ticket: GuardedQueryTicket;
  readonly signal: AbortSignal;
}

export interface GuardedQueryController<T, E = unknown> {
  getState(): GuardedQueryState<T, E>;
  subscribe(listener: (state: GuardedQueryState<T, E>) => void): () => void;
  begin(options?: { readonly scopeKey?: string }): GuardedQueryTicket;
  succeed(ticket: GuardedQueryTicket, data: T): GuardedQuerySettleResult<T, E>;
  deny(
    ticket: GuardedQueryTicket,
    deniedStatus: number,
    error?: E
  ): GuardedQuerySettleResult<T, E>;
  fail(ticket: GuardedQueryTicket, error: E): GuardedQuerySettleResult<T, E>;
  settleFailure(ticket: GuardedQueryTicket, error: E): GuardedQuerySettleResult<T, E>;
  purgeScope(nextScopeKey?: string): GuardedQueryCheckingState;
  syncSession(): GuardedQueryState<T, E>;
  run(
    fetcher: (context: GuardedQueryRunContext) => Promise<T>,
    options?: { readonly scopeKey?: string }
  ): Promise<GuardedQuerySettleResult<T, E>>;
}

/**
 * Stateful, framework-free controller over the pure guarded query transitions.
 * Automatically binds each operation to `readSessionStamp` (defaulting to
 * `sessionStamp()` from `./sessionStamp`) and aborts in-flight `run()`
 * controllers when the scope or session changes or `purgeScope` is called.
 */
export function createGuardedQuery<T, E = unknown>(
  options: GuardedQueryOptions = {}
): GuardedQueryController<T, E> {
  const readStamp = options.readSessionStamp ?? sessionStamp;
  const deniedStatuses = options.deniedStatuses ?? DEFAULT_GUARDED_DENIED_STATUSES;
  const listeners = new Set<(state: GuardedQueryState<T, E>) => void>();
  const controllers = new Map<number, AbortController>();

  let state: GuardedQueryState<T, E> = initialGuardedQueryState({
    scopeKey: options.scopeKey,
    session: readStamp(),
  });
  let lastNotifiedState: GuardedQueryState<T, E> = state;

  const abortInvalidated = (minValidSeq: number): void => {
    for (const [seq, controller] of [...controllers.entries()]) {
      if (seq <= minValidSeq) {
        controllers.delete(seq);
        controller.abort();
      }
    }
  };

  const commit = (next: GuardedQueryState<T, E>, notify: boolean): GuardedQueryState<T, E> => {
    if (next !== state) {
      const prevEpoch = state.scopeEpoch;
      state = next;
      if (next.scopeEpoch !== prevEpoch) {
        abortInvalidated(next.minValidSeq);
      }
    }
    if (notify && state !== lastNotifiedState) {
      lastNotifiedState = state;
      for (const listener of [...listeners]) {
        listener(state);
      }
    }
    return state;
  };

  return {
    getState() {
      const synced = syncGuardedSession(state, readStamp());
      return commit(synced, false);
    },

    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },

    begin(beginOptions) {
      const { state: next, ticket } = beginGuardedQuery(state, {
        scopeKey: beginOptions?.scopeKey,
        session: readStamp(),
      });
      commit(next, true);
      return ticket;
    },

    succeed(ticket, data) {
      const result = settleGuardedSuccess(state, ticket, data, readStamp());
      commit(result.state, true);
      return result;
    },

    deny(ticket, deniedStatus, error) {
      const result = settleGuardedDenied(state, ticket, deniedStatus, error, readStamp());
      commit(result.state, true);
      return result;
    },

    fail(ticket, error) {
      const result = settleGuardedError(state, ticket, error, readStamp());
      commit(result.state, true);
      return result;
    },

    settleFailure(ticket, error) {
      const result = settleGuardedFailure(state, ticket, error, {
        deniedStatuses,
        currentSession: readStamp(),
      });
      commit(result.state, true);
      return result;
    },

    purgeScope(nextScopeKey) {
      const next = purgeScope(state, {
        scopeKey: nextScopeKey,
        session: readStamp(),
      });
      commit(next, true);
      return next;
    },

    syncSession() {
      const synced = syncGuardedSession(state, readStamp());
      return commit(synced, true);
    },

    async run(fetcher, runOptions) {
      const ticket = this.begin(runOptions);
      const controller = new AbortController();
      controllers.set(ticket.seq, controller);
      try {
        const data = await fetcher({ ticket, signal: controller.signal });
        return this.succeed(ticket, data);
      } catch (error) {
        return this.settleFailure(ticket, error as E);
      } finally {
        controllers.delete(ticket.seq);
      }
    },
  };
}
