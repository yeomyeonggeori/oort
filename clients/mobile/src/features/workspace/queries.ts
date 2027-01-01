import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {
  ApiError,
  fetchReadStates,
  fetchRoster,
  listChannels,
  type Channel,
  type ReadState,
  type RosterMember,
} from '@momo/core/lib/api';
import {fetchWorkspace} from '@momo/core/features/settings/api';
import {AVAILABILITY_REFRESH_MS} from '@momo/core/features/presence/model';
import type {RoleLabels} from '@momo/core/features/directory/model';
import {
  idKey,
  makeDirectory,
  type Directory,
} from '@momo/core/features/workspace/directory';
import {replaceEqualDeep, useQueryClient, type QueryClient} from '@tanstack/react-query';
import {useCallback, useEffect, useMemo, useRef, useSyncExternalStore} from 'react';

// =============================================================================
// The three reads every signed-in surface in this batch shares.
//
// ADR-0137 D3 puts react-query hooks in the HOST, not the core — "react hooks are
// deliberately NOT here", says the core's README — so this file is the RN sibling
// of `clients/web/src/features/workspace/useWorkspace.ts`. It is host wiring by
// that decision, and the wiring is all it is: **the query keys are the web
// client's, character for character**, and every derivation below is a call into
// `@momo/core/features/workspace/directory`.
//
// Keeping the keys identical is not tidiness. `["read-state", ws]` is invalidated
// from three places (a read cursor advancing, a mention being marked, a manual
// refresh), and a key that differs by one character between clients is a bug that
// only shows up as "the badge did not clear on the phone".
//
// ## What is NOT here, and why
//
// No sort. The server returns channels in its own order and this client keeps it.
// There is no `lastMessageAtMs` on `Channel` and no activity endpoint, so a
// "recent first" sidebar would have to be invented from `ReadState.latestSeq` —
// a per-channel counter that is not comparable ACROSS channels. Ordering rows by
// it would look like recency and be arbitrary. The honest list is the server's.
// =============================================================================

export const workspaceKeys = {
  roster: (workspaceId: string) => ['roster', workspaceId] as const,
  channels: (workspaceId: string) => ['channels', workspaceId] as const,
  readState: (workspaceId: string) => ['read-state', workspaceId] as const,
  identity: (workspaceId: string) =>
    ['settings', 'workspace', workspaceId] as const,
};

export function useRoleLabels(workspaceId: string): RoleLabels {
  const query = useGuardedCachedQuery({
    queryKey: workspaceKeys.identity(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });
  return query.data?.roleLabels ?? {};
}

/**
 * 워크스페이스 이름·아바타 경로 (DS2-3 홈 머리). `useRoleLabels` 와 **같은 키, 같은
 * 조회**다 — 한 요청을 두 자리가 나눠 읽는다. 웹 레일이 같은 GET 을 같은 이유로 읽는다.
 */
export function useWorkspaceIdentity(workspaceId: string) {
  const query = useGuardedCachedQuery({
    queryKey: workspaceKeys.identity(workspaceId),
    queryFn: () => fetchWorkspace(workspaceId),
    retry: false,
  });
  return {
    name: query.data?.name,
    slug: query.data?.slug,
    avatarUrl: query.data?.avatarUrl,
    defaultAppearance: query.data?.defaultAppearance,
    /** 서버를 둔 사람이 적은 문의처(ADR-0241). 부르는 쪽이 `contactUrl`로 거른다. */
    operatorContactUrl: query.data?.operatorContactUrl,
    /** 이 서버가 앱이 꺼진 횟수를 받는가(#8174). 아직 읽지 못했으면 null 이다 — 「받지 않음」과 다르다. */
    appRunsEnabled: query.data === undefined ? null : query.data.appRunsEnabled === true,
    groupDmEnabled: query.data?.groupDmEnabled === true,
    /** 이 서버가 에이전트 초대를 켜 두었는가(#8079 · #8126). 꺼 둔 서버와 옛 서버에서는 초대 알림을 묻지 않는다. */
    agentInvitesEnabled: query.data?.agentInvitesEnabled === true,
    isPending: query.isPending,
    isError: query.isError,
    refetch: query.refetch,
  };
}

export interface RosterServerSnapshot {
  /** Monotonic seq when the latest server 200 roster fetch started (0 if none). */
  readonly confirmedStartedAtSeq: number;
  /** Monotonic seq when the latest server 200 roster fetch completed (0 if none). */
  readonly confirmedAtSeq: number;
  /** Members returned by the latest server 200 roster fetch (excludes local optimistic setQueryData edits). */
  readonly confirmedMembers: readonly RosterMember[] | null;
  /** Monotonic seq of the latest server 401/403 roster denial, cleared ONLY by a newer server 200 roster fetch. */
  readonly authDeniedAtSeq: number | null;
}

const EMPTY_ROSTER_SERVER_SNAPSHOT: RosterServerSnapshot = {
  confirmedStartedAtSeq: 0,
  confirmedAtSeq: 0,
  confirmedMembers: null,
  authDeniedAtSeq: null,
};

export interface WorkspaceAuthSnapshot {
  /** Monotonic seq of the latest 401/403 workspace auth denial (0 if none). Never decreases until session reset. */
  readonly invalidatedAtSeq: number;
  /** Monotonic seq when the latest server 200 listChannels fetch started (0 if none). */
  readonly channelsConfirmedStartedAtSeq: number;
}

const EMPTY_WORKSPACE_AUTH_SNAPSHOT: WorkspaceAuthSnapshot = {
  invalidatedAtSeq: 0,
  channelsConfirmedStartedAtSeq: 0,
};

let workspaceAuthSeq = 0;
let lastRosterResetSeq = 0;
let channelsFetchVersion = 0;
const rosterServerByWorkspace = new Map<string, RosterServerSnapshot>();
const rosterServerListeners = new Set<() => void>();
const workspaceAuthByWorkspace = new Map<string, WorkspaceAuthSnapshot>();
const workspaceAuthListeners = new Set<() => void>();
const channelsFetchListeners = new Set<() => void>();
let inFlightChannelsByClient = new WeakMap<QueryClient, Map<string, Set<number>>>();
let channelsAppliedDenialByClient = new WeakMap<QueryClient, Map<string, number>>();
let channelsRecoveredDenialByClient = new WeakMap<QueryClient, Map<string, number>>();
const confirmedChannelRows = new WeakMap<
  readonly Channel[],
  {wsKey: string; startedAtSeq: number}
>();

/** Shared monotonic sequence counter for ordering workspace auth/denial/list events. */
export function nextWorkspaceAuthSeq(): number {
  workspaceAuthSeq += 1;
  return workspaceAuthSeq;
}

function workspaceAuthKey(workspaceId: string): string {
  return workspaceId.trim().toLowerCase();
}

function emitRosterServerChange(): void {
  for (const listener of rosterServerListeners) {
    listener();
  }
}

function emitWorkspaceAuthChange(): void {
  for (const listener of workspaceAuthListeners) {
    listener();
  }
}

function subscribeRosterServer(listener: () => void): () => void {
  rosterServerListeners.add(listener);
  return () => {
    rosterServerListeners.delete(listener);
  };
}

function subscribeWorkspaceAuth(listener: () => void): () => void {
  workspaceAuthListeners.add(listener);
  return () => {
    workspaceAuthListeners.delete(listener);
  };
}

function emitChannelsFetchChange(): void {
  channelsFetchVersion += 1;
  for (const listener of channelsFetchListeners) {
    listener();
  }
}

function subscribeChannelsFetch(listener: () => void): () => void {
  channelsFetchListeners.add(listener);
  return () => {
    channelsFetchListeners.delete(listener);
  };
}

function useChannelsFetchVersion(): number {
  return useSyncExternalStore(
    subscribeChannelsFetch,
    () => channelsFetchVersion,
    () => channelsFetchVersion,
  );
}

function addInFlightChannelsFetch(
  client: QueryClient,
  wsKey: string,
  startedAtSeq: number,
): void {
  let byWs = inFlightChannelsByClient.get(client);
  if (!byWs) {
    byWs = new Map<string, Set<number>>();
    inFlightChannelsByClient.set(client, byWs);
  }
  let seqs = byWs.get(wsKey);
  if (!seqs) {
    seqs = new Set<number>();
    byWs.set(wsKey, seqs);
  }
  seqs.add(startedAtSeq);
}

function removeInFlightChannelsFetch(
  client: QueryClient,
  wsKey: string,
  startedAtSeq: number,
): void {
  const byWs = inFlightChannelsByClient.get(client);
  const seqs = byWs?.get(wsKey);
  if (!seqs || !seqs.delete(startedAtSeq)) return;
  if (seqs.size === 0) {
    byWs?.delete(wsKey);
  }
  emitChannelsFetchChange();
}

function clearInFlightChannelsUpTo(
  client: QueryClient,
  wsKey: string,
  maxSeq: number,
): void {
  const byWs = inFlightChannelsByClient.get(client);
  const seqs = byWs?.get(wsKey);
  if (!seqs) return;
  for (const seq of seqs) {
    if (seq <= maxSeq) seqs.delete(seq);
  }
  if (seqs.size === 0) {
    byWs?.delete(wsKey);
  }
}

function clearInFlightChannels(client: QueryClient, wsKey: string): void {
  inFlightChannelsByClient.get(client)?.delete(wsKey);
}

function hasInFlightChannelsAfter(
  client: QueryClient,
  wsKey: string,
  denialSeq: number,
): boolean {
  const seqs = inFlightChannelsByClient.get(client)?.get(wsKey);
  if (!seqs) return false;
  for (const seq of seqs) {
    if (seq > denialSeq) return true;
  }
  return false;
}

export function getRosterServerSnapshot(workspaceId: string): RosterServerSnapshot {
  return (
    rosterServerByWorkspace.get(workspaceAuthKey(workspaceId)) ??
    EMPTY_ROSTER_SERVER_SNAPSHOT
  );
}

export function useRosterServerSnapshot(workspaceId: string): RosterServerSnapshot {
  const wsKey = workspaceAuthKey(workspaceId);
  return useSyncExternalStore(
    subscribeRosterServer,
    () => rosterServerByWorkspace.get(wsKey) ?? EMPTY_ROSTER_SERVER_SNAPSHOT,
    () => rosterServerByWorkspace.get(wsKey) ?? EMPTY_ROSTER_SERVER_SNAPSHOT,
  );
}

export function getWorkspaceAuthSnapshot(workspaceId: string): WorkspaceAuthSnapshot {
  return (
    workspaceAuthByWorkspace.get(workspaceAuthKey(workspaceId)) ??
    EMPTY_WORKSPACE_AUTH_SNAPSHOT
  );
}

export function useWorkspaceAuthSnapshot(workspaceId: string): WorkspaceAuthSnapshot {
  const wsKey = workspaceAuthKey(workspaceId);
  return useSyncExternalStore(
    subscribeWorkspaceAuth,
    () => workspaceAuthByWorkspace.get(wsKey) ?? EMPTY_WORKSPACE_AUTH_SNAPSHOT,
    () => workspaceAuthByWorkspace.get(wsKey) ?? EMPTY_WORKSPACE_AUTH_SNAPSHOT,
  );
}

export function isWorkspaceAuthStale(workspaceId: string, startedAtSeq: number): boolean {
  if (startedAtSeq <= lastRosterResetSeq) return true;
  if (getRosterServerSnapshot(workspaceId).authDeniedAtSeq !== null) return true;
  return startedAtSeq <= getWorkspaceAuthSnapshot(workspaceId).invalidatedAtSeq;
}

export function recordWorkspaceAuthDenial(workspaceId: string, error: unknown): number | null {
  if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) return null;
  const seq = nextWorkspaceAuthSeq();
  const wsKey = workspaceAuthKey(workspaceId);
  const prev = workspaceAuthByWorkspace.get(wsKey) ?? EMPTY_WORKSPACE_AUTH_SNAPSHOT;
  workspaceAuthByWorkspace.set(wsKey, {
    ...prev,
    invalidatedAtSeq: seq,
  });
  emitWorkspaceAuthChange();
  return seq;
}

function recordChannelsServerSuccess(workspaceId: string, startedAtSeq: number): void {
  if (startedAtSeq <= lastRosterResetSeq) return;
  if (getRosterServerSnapshot(workspaceId).authDeniedAtSeq !== null) return;
  const wsKey = workspaceAuthKey(workspaceId);
  const prev = workspaceAuthByWorkspace.get(wsKey) ?? EMPTY_WORKSPACE_AUTH_SNAPSHOT;
  if (startedAtSeq <= prev.invalidatedAtSeq) return;
  if (startedAtSeq <= prev.channelsConfirmedStartedAtSeq) return;
  workspaceAuthByWorkspace.set(wsKey, {
    ...prev,
    channelsConfirmedStartedAtSeq: startedAtSeq,
  });
  emitWorkspaceAuthChange();
}

function recordRosterServerSuccess(
  workspaceId: string,
  startedAtSeq: number,
  rows: readonly RosterMember[],
): boolean {
  if (startedAtSeq <= lastRosterResetSeq) return false;
  const wsKey = workspaceAuthKey(workspaceId);
  const prev = rosterServerByWorkspace.get(wsKey) ?? EMPTY_ROSTER_SERVER_SNAPSHOT;
  // A roster fetch started before a 401/403 denial cannot clear that denial.
  if (prev.authDeniedAtSeq !== null && startedAtSeq <= prev.authDeniedAtSeq) {
    return false;
  }
  if (startedAtSeq < prev.confirmedStartedAtSeq) {
    return false;
  }
  const confirmedAtSeq = nextWorkspaceAuthSeq();
  rosterServerByWorkspace.set(wsKey, {
    confirmedStartedAtSeq: startedAtSeq,
    confirmedAtSeq,
    confirmedMembers: rows,
    authDeniedAtSeq: null,
  });
  emitRosterServerChange();
  return true;
}

function maybeRecoverChannelsAfterRosterSuccess(
  queryClient: QueryClient,
  workspaceId: string,
  rosterStartedAtSeq: number,
): void {
  const wsAuth = getWorkspaceAuthSnapshot(workspaceId);
  const seq = wsAuth.invalidatedAtSeq;
  if (
    seq === 0 ||
    wsAuth.channelsConfirmedStartedAtSeq > seq ||
    rosterStartedAtSeq <= seq
  ) {
    return;
  }
  const wsKey = workspaceAuthKey(workspaceId);
  let byWs = channelsRecoveredDenialByClient.get(queryClient);
  if (!byWs) {
    byWs = new Map<string, number>();
    channelsRecoveredDenialByClient.set(queryClient, byWs);
  }
  if (seq <= (byWs.get(wsKey) ?? 0)) return;
  byWs.set(wsKey, seq);
  void queryClient.invalidateQueries({
    queryKey: workspaceKeys.channels(workspaceId),
    exact: true,
  });
}

// This snapshot is also consumed by presence rollback and the webhook
// operator gate. Local cache writes are never server confirmation.
function recordRosterDenial(workspaceId: string, error: unknown): void {
  if (!(error instanceof ApiError) || (error.status !== 401 && error.status !== 403)) return;
  const prev = getRosterServerSnapshot(workspaceId);
  if (prev.authDeniedAtSeq !== null) return;
  const seq = recordWorkspaceAuthDenial(workspaceId, error);
  if (seq === null) return;
  rosterServerByWorkspace.set(workspaceAuthKey(workspaceId), {
    ...prev,
    confirmedMembers: null,
    authDeniedAtSeq: seq,
  });
  emitRosterServerChange();
}

/** Resets server-confirmed roster state on session switch or sign-out. */
export function resetRosterServerState(): void {
  lastRosterResetSeq = nextWorkspaceAuthSeq();
  inFlightChannelsByClient = new WeakMap();
  channelsAppliedDenialByClient = new WeakMap();
  channelsRecoveredDenialByClient = new WeakMap();
  if (rosterServerByWorkspace.size > 0) {
    rosterServerByWorkspace.clear();
    emitRosterServerChange();
  }
  if (workspaceAuthByWorkspace.size > 0) {
    workspaceAuthByWorkspace.clear();
    emitWorkspaceAuthChange();
  }
}

/** `enabled`가 거짓이면 이 자리는 명부를 읽지 않는다. 다른 자리가 읽은 것은 보인다. */
export function useDirectory(workspaceId: string, {enabled = true}: {enabled?: boolean} = {}) {
  const queryClient = useQueryClient();
  const query = useGuardedCachedQuery({
    queryKey: workspaceKeys.roster(workspaceId),
    enabled,
    // Keep a rolled-back presence edit visible during an outage. A denial
    // still drops the entire roster and clears the operator confirmation.
    keepPrevious: true,
    onDenied: error => recordRosterDenial(workspaceId, error),
    queryFn: async ({signal}) => {
      const startedAtSeq = nextWorkspaceAuthSeq();
      const rows = await fetchRoster(workspaceId);
      if (
        !signal.aborted &&
        recordRosterServerSuccess(workspaceId, startedAtSeq, rows)
      ) {
        maybeRecoverChannelsAfterRosterSuccess(
          queryClient,
          workspaceId,
          startedAtSeq,
        );
      }
      return rows;
    },
    // 접속 여부(`online`)는 서버가 명부를 읽을 때 전송에서 읽어 싣는 값이라 점은 마지막 명부 읽기만큼만
    // 신선하다(#4692, ADR-0160 ②). 보이는 동안만 이 주기로 다시 읽는다: `focusManager` 가 `AppState` 에
    // 이어져 있어(`query/queryClient.ts`) 앱이 active 가 아니면 멈춘다.
    refetchInterval: AVAILABILITY_REFRESH_MS,
  });
  const directory = useMemo<Directory>(
    () => makeDirectory(query.data ?? []),
    [query.data],
  );
  return {...query, directory};
}

export interface ChannelGroups {
  channels: Channel[];
  dms: Channel[];
}

const sameRows = (before?: Channel[], now?: Channel[]): boolean =>
  before === now ||
  (before !== undefined && now !== undefined && before.length === now.length && before.every((row, at) => row === now[at]));

export function useChannels(workspaceId: string) {
  const queryClient = useQueryClient();
  const wsKey = workspaceAuthKey(workspaceId);
  const wsAuth = useWorkspaceAuthSnapshot(workspaceId);
  const rosterServer = useRosterServerSnapshot(workspaceId);
  const channelsFetchVersionSnapshot = useChannelsFetchVersion();
  const query = useGuardedCachedQuery({
    queryKey: workspaceKeys.channels(workspaceId),
    structuralSharing: false,
    queryFn: async ({signal}) => {
      const startedAtSeq = nextWorkspaceAuthSeq();
      addInFlightChannelsFetch(queryClient, wsKey, startedAtSeq);
      let settledWithRows = false;
      let cleanedUp = false;
      const cleanupInFlight = () => {
        if (cleanedUp) return;
        cleanedUp = true;
        removeInFlightChannelsFetch(queryClient, wsKey, startedAtSeq);
      };
      if (signal.aborted) {
        cleanupInFlight();
      } else {
        signal.addEventListener('abort', cleanupInFlight, {once: true});
      }
      try {
        let rows: Channel[];
        try {
          rows = await listChannels(workspaceId);
        } catch (error) {
          if (!signal.aborted) recordWorkspaceAuthDenial(workspaceId, error);
          throw error;
        }
        if (signal.aborted || isWorkspaceAuthStale(workspaceId, startedAtSeq)) {
          throw new ApiError(403, 'forbidden');
        }
        // 배열은 늘 새것이고(어느 읽기가 준 답인지 배열로 가린다), 내용이 같은 줄은 있던 것을 쓴다. 다시 읽었다고 열린 대화가 다시 그려지지 않는다(#8126).
        const before = new Map(
          queryClient.getQueryData<Channel[]>(workspaceKeys.channels(workspaceId))?.map(row => [row.id, row]),
        );
        const freshRows = rows.map(row => replaceEqualDeep(before.get(row.id), row));
        confirmedChannelRows.set(freshRows, {wsKey, startedAtSeq});
        settledWithRows = true;
        return freshRows;
      } finally {
        signal.removeEventListener('abort', cleanupInFlight);
        if (!settledWithRows) {
          cleanupInFlight();
        }
      }
    },
    // Keep the granted list through outages. A denial still clears it.
    keepPrevious: true,
  });
  const {deny: denyChannels, isFetching: isFetchingChannels} = query;
  const confirmedEntry =
    query.isSuccess && query.data !== undefined
      ? confirmedChannelRows.get(query.data)
      : undefined;
  const confirmedDataSeq =
    confirmedEntry && confirmedEntry.wsKey === wsKey
      ? confirmedEntry.startedAtSeq
      : 0;
  const freshDataConfirmed =
    confirmedDataSeq > 0 &&
    rosterServer.authDeniedAtSeq === null &&
    confirmedDataSeq > wsAuth.invalidatedAtSeq &&
    !isWorkspaceAuthStale(workspaceId, confirmedDataSeq);
  const channelsBlocked =
    rosterServer.authDeniedAtSeq !== null ||
    (wsAuth.invalidatedAtSeq > 0 &&
      wsAuth.channelsConfirmedStartedAtSeq <= wsAuth.invalidatedAtSeq &&
      !freshDataConfirmed);
  useEffect(() => {
    if (
      confirmedDataSeq > 0 &&
      !isWorkspaceAuthStale(workspaceId, confirmedDataSeq)
    ) {
      clearInFlightChannelsUpTo(queryClient, wsKey, confirmedDataSeq);
      recordChannelsServerSuccess(workspaceId, confirmedDataSeq);
    }
  }, [queryClient, workspaceId, wsKey, confirmedDataSeq]);
  useEffect(() => {
    const seq = wsAuth.invalidatedAtSeq;
    if (seq === 0 || wsAuth.channelsConfirmedStartedAtSeq > seq || freshDataConfirmed) {
      return;
    }
    if (!isFetchingChannels) {
      clearInFlightChannels(queryClient, wsKey);
    }
    let byWs = channelsAppliedDenialByClient.get(queryClient);
    if (!byWs) {
      byWs = new Map<string, number>();
      channelsAppliedDenialByClient.set(queryClient, byWs);
    }
    if (seq <= (byWs.get(wsKey) ?? 0)) return;
    if (isFetchingChannels && hasInFlightChannelsAfter(queryClient, wsKey, seq)) return;
    byWs.set(wsKey, seq);
    const key = workspaceKeys.channels(workspaceId);
    void queryClient.cancelQueries({queryKey: key, exact: true});
    queryClient
      .getQueryCache()
      .find({queryKey: key, exact: true})
      ?.setState({data: undefined, dataUpdatedAt: 0, isInvalidated: true});
    denyChannels(new ApiError(403, 'forbidden'), 403);
  }, [
    queryClient,
    workspaceId,
    wsKey,
    wsAuth.invalidatedAtSeq,
    wsAuth.channelsConfirmedStartedAtSeq,
    freshDataConfirmed,
    isFetchingChannels,
    channelsFetchVersionSnapshot,
    denyChannels,
  ]);
  const rows = channelsBlocked ? undefined : query.data;
  // 줄이 모두 그대로면 보이던 배열을 그대로 준다.
  const shown = useRef(rows);
  if (!sameRows(shown.current, rows)) shown.current = rows;
  const data = shown.current;
  const groups = useMemo<ChannelGroups>(() => {
    // Archived channels are gone from the person's view, not from the server.
    // Same filter the web client applies, so the two sidebars list one set.
    const all = (data ?? []).filter(
      channel => channel.archivedAtMs === undefined,
    );
    return {
      channels: all.filter(channel => channel.kind !== 'dm'),
      dms: all.filter(channel => channel.kind === 'dm'),
    };
  }, [data]);
  return {...query, data, isSuccess: !channelsBlocked && query.isSuccess, groups};
}

/**
 * 방금 연 DM 을 채널 캐시에 넣는다 (#4016).
 *
 * `openDirectMessage` 는 서버가 정한 채널을 돌려주지만, 채널 목록 캐시는 모른다. 아직 DM 이 없던
 * 에이전트를 처음 눌러 연 대화는 목록에 없어서 `ConversationScreen` 이 `channel === null` 로 서고,
 * 그러면 DM 머리의 상대 얼굴·「에이전트」 부제·자동 응답 안내가 전부 빠진다(3047 실기기: grok DM
 * 머리에 이름만). 응답을 캐시에 먼저 넣어 첫 그림부터 DM 으로 서게 하고, 서버 목록은 뒤따라
 * 다시 읽어 맞춘다.
 *
 * **명부의 `channelIds` 에도 넣는다** (#8126). 에이전트 레일과 승인 원장의 실시간은 「그 에이전트가 이 방의 멤버인가」를 명부에서 읽는다
 * (`agentSubscriptionPairs`). 명부는 30초마다 다시 읽히므로, 그대로 두면 방금 연 1:1 에서 최대 30초 동안 일하는 것도 승인할 것도 모른다. 이미
 * 그 방을 아는 명부면 아무것도 하지 않는다.
 */
export function useRememberOpenedDm(
  workspaceId: string,
): (channel: Channel) => void {
  const client = useQueryClient();
  return useCallback(
    (channel: Channel) => {
      // Cancel synchronously before the local write so it reaches a granted
      // list. Never revert to pre-fetch data after a denial wiped the cache.
      const queryKey = workspaceKeys.channels(workspaceId);
      if (client.getQueryData(queryKey) !== undefined) {
        void client.cancelQueries({queryKey, exact: true});
      }
      client.setQueryData<Channel[]>(
        queryKey,
        previous => {
          const rest = (previous ?? []).filter(
            known => idKey(known.id) !== idKey(channel.id),
          );
          return [...rest, channel];
        },
      );
      void client.invalidateQueries({queryKey});
      const members = new Set((channel.memberIds ?? []).map(idKey));
      const joins = (row: RosterMember) =>
        members.has(idKey(row.id)) && !row.channelIds.some(id => idKey(id) === idKey(channel.id));
      const rosterKey = workspaceKeys.roster(workspaceId);
      if (client.getQueryData<RosterMember[]>(rosterKey)?.some(joins) !== true) return;
      // 날아가 있던 읽기는 이 방을 모르는 답이라 먼저 거둔다.
      void client.cancelQueries({queryKey: rosterKey, exact: true});
      client.setQueryData<RosterMember[]>(rosterKey, rows =>
        rows?.map(row => (joins(row) ? {...row, channelIds: [...row.channelIds, channel.id]} : row)),
      );
      void client.invalidateQueries({queryKey: rosterKey});
    },
    [client, workspaceId],
  );
}

export function useReadStates(workspaceId: string) {
  const query = useGuardedCachedQuery({
    queryKey: workspaceKeys.readState(workspaceId),
    queryFn: () => fetchReadStates(workspaceId),
    // Unread is SERVER truth (ADR-0109 / P7). This client never counts anything
    // itself, so the number is only as fresh as this poll — which is the correct
    // trade: a locally incremented badge that disagrees with the server is worse
    // than one that is thirty seconds old.
    refetchInterval: 30_000,
  });
  const byChannel = useMemo(
    () => new Map((query.data ?? []).map(state => [idKey(state.channelId), state])),
    [query.data],
  );
  return {...query, byChannel};
}

/**
 * 닫기·다시 열기를 쓴 기기는 새 상태를 읽음 투영 캐시 행에 바로 적는다(ADR-0177 D10: 다른 기기는 다음 투영에서 맞춘다).
 * `null` = 다시 열었다. 서버가 답한 **뒤에** 부른다(이 화면의 행 동작은 낙관 갱신이 없다).
 */
export function applyClosureToReadStates(
  client: QueryClient,
  workspaceId: string,
  channelId: string,
  closedAtSeq: number | null,
): void {
  client.setQueryData<ReadState[]>(workspaceKeys.readState(workspaceId), current => {
    if (!current) return current;
    const key = idKey(channelId);
    return current.map(row =>
      idKey(row.channelId) === key ? {...row, closedAtSeq} : row,
    );
  });
}

/**
 * Re-read the read-state projection after advancing a cursor.
 *
 * Memoised, and that is not a micro-optimisation: an unstable identity here
 * propagates into every `useCallback` that lists it as a dependency, and the
 * first time one of those is put in a `useEffect` dep array it becomes an
 * infinite loop rather than a wasted allocation.
 */
export function useInvalidateReadStates(workspaceId: string): () => void {
  const client = useQueryClient();
  return useCallback(() => {
    void client.invalidateQueries({queryKey: workspaceKeys.readState(workspaceId)});
  }, [client, workspaceId]);
}
