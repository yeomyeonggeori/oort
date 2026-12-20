import {useGuardedCachedQuery} from '../../query/useGuardedCachedQuery';
import {
  fetchIncomingAddresses,
  fetchIncomingAddressReceipts,
  fetchOutgoingNotificationDeliveries,
  fetchOutgoingNotifications,
} from '@momo/core/features/webhooks/readonlyApi';
import {
  canViewExternalWebhooks,
  collectRestrictedChannelIds,
  isExternalWebhookAuthDenied,
  isExternalWebhookNotFound,
  type IncomingAddressSummary,
  type IncomingReceiptRecord,
  type OutgoingDeliveryRecord,
  type OutgoingNotificationSummary,
  type VisibleChannelFact,
} from '@momo/core/features/webhooks/readonlyStatus';
import {makeDirectory, memberFor} from '@momo/core/features/workspace/directory';
import {ApiError} from '@momo/core/lib/api';
import {useQueryClient, type QueryClient} from '@tanstack/react-query';
import {useEffect, useMemo, useSyncExternalStore} from 'react';

import {
  getRosterServerSnapshot,
  getWorkspaceAuthSnapshot,
  nextWorkspaceAuthSeq,
  resetRosterServerState,
  useDirectory,
  useRosterServerSnapshot,
  workspaceKeys,
  type RosterServerSnapshot,
} from '../workspace/queries';

// =============================================================================
// Read-only React Query hooks & shared revocation guard for incoming addresses
// and outgoing notifications on phone (wh-U6 / #7473).
//
// ## Invariants
//   - Zero write mutations: GET-only queries.
//   - Keys include BOTH `workspaceId` and `memberId`, and `gcTime: 0` + no
//     `placeholderData` ensures switching workspace or account leaves 0 prior
//     records on screen or in cache.
//   - `retry: false`: 403/404 are authoritative answers, not transient failures.
//   - 404 on detail history immediately hides that item in BOTH detail and list,
//     wipes its cached history records, and blocks further history fetches until
//     a NEW server list request started strictly AFTER the 404 returns it again.
//     A stale list request started before the 404 can never unhide or re-cache
//     the hidden item.
//   - 403 on ANY external webhook request, 401/403 on ANY roster fetch attempt
//     (including an initial attempt followed by a 500 retry or subsequent 500),
//     OR a server-confirmed 200 roster that demotes or removes the current
//     member immediately locks out ALL external webhook views (AiSheet entries,
//     both lists, both details) for that `(workspaceId, memberId)` and wipes /
//     removes cached webhook queries until a NEW server-confirmed 200 roster
//     fetch confirms owner/admin permission again. Authorization reads ONLY the
//     server-confirmed roster snapshot — local optimistic roster edits or error
//     rollbacks (`setQueryData` in e.g. `useSetPresence`) never grant or restore
//     access.
// =============================================================================

export const EXTERNAL_WEBHOOKS_QUERY_ROOT = ['external-webhooks-readonly'] as const;

export const externalWebhooksKeys = {
  incomingList: (workspaceId: string, memberId: string) =>
    [
      ...EXTERNAL_WEBHOOKS_QUERY_ROOT,
      'incoming-addresses',
      workspaceId.toLowerCase(),
      memberId.toLowerCase(),
    ] as const,
  incomingReceiptsPrefix: (workspaceId: string, memberId: string) =>
    [
      ...EXTERNAL_WEBHOOKS_QUERY_ROOT,
      'incoming-receipts',
      workspaceId.toLowerCase(),
      memberId.toLowerCase(),
    ] as const,
  incomingReceipts: (
    workspaceId: string,
    memberId: string,
    installationId: string,
  ) =>
    [
      ...EXTERNAL_WEBHOOKS_QUERY_ROOT,
      'incoming-receipts',
      workspaceId.toLowerCase(),
      memberId.toLowerCase(),
      installationId.toLowerCase(),
    ] as const,
  outgoingList: (workspaceId: string, memberId: string) =>
    [
      ...EXTERNAL_WEBHOOKS_QUERY_ROOT,
      'outgoing-notifications',
      workspaceId.toLowerCase(),
      memberId.toLowerCase(),
    ] as const,
  outgoingDeliveriesPrefix: (workspaceId: string, memberId: string) =>
    [
      ...EXTERNAL_WEBHOOKS_QUERY_ROOT,
      'outgoing-deliveries',
      workspaceId.toLowerCase(),
      memberId.toLowerCase(),
    ] as const,
  outgoingDeliveries: (
    workspaceId: string,
    memberId: string,
    subscriptionId: string,
  ) =>
    [
      ...EXTERNAL_WEBHOOKS_QUERY_ROOT,
      'outgoing-deliveries',
      workspaceId.toLowerCase(),
      memberId.toLowerCase(),
      subscriptionId.toLowerCase(),
    ] as const,
};

export interface ExternalWebhooksGuardSnapshot {
  readonly accessDeniedAtSeq: number | null;
  readonly hiddenIncomingIds: ReadonlySet<string>;
  readonly hiddenOutgoingIds: ReadonlySet<string>;
  readonly hiddenIncomingSince: ReadonlyMap<string, number>;
  readonly hiddenOutgoingSince: ReadonlyMap<string, number>;
  readonly knownPrivateChannelIds: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_MAP: ReadonlyMap<string, number> = new Map<string, number>();
const EMPTY_GUARD: ExternalWebhooksGuardSnapshot = {
  accessDeniedAtSeq: null,
  hiddenIncomingIds: EMPTY_SET,
  hiddenOutgoingIds: EMPTY_SET,
  hiddenIncomingSince: EMPTY_MAP,
  hiddenOutgoingSince: EMPTY_MAP,
  knownPrivateChannelIds: EMPTY_SET,
};

let lastPurgeSeq = 0;
const guardByScope = new Map<string, ExternalWebhooksGuardSnapshot>();
const guardListeners = new Set<() => void>();

function scopeKeyFor(workspaceId: string, memberId: string): string {
  return `${workspaceId.toLowerCase()}|${memberId.toLowerCase()}`;
}

function readGuard(scopeKey: string): ExternalWebhooksGuardSnapshot {
  return guardByScope.get(scopeKey) ?? EMPTY_GUARD;
}

function emitGuardChange(): void {
  for (const listener of guardListeners) {
    listener();
  }
}

function subscribeGuard(listener: () => void): () => void {
  guardListeners.add(listener);
  return () => {
    guardListeners.delete(listener);
  };
}

function updateGuard(
  scopeKey: string,
  updater: (
    prev: ExternalWebhooksGuardSnapshot,
  ) => ExternalWebhooksGuardSnapshot | null,
): void {
  const prev = readGuard(scopeKey);
  const next = updater(prev);
  if (!next || next === prev) return;
  guardByScope.set(scopeKey, next);
  emitGuardChange();
}

function maxNullableSeq(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  if (b === null) return a;
  return Math.max(a, b);
}

function isServerRosterConfirmedAdmin(
  rosterServer: RosterServerSnapshot,
  memberId: string,
  lockedAtSeq: number,
  expectedMemberKind?: string,
): boolean {
  if (rosterServer.authDeniedAtSeq !== null) return false;
  if (rosterServer.confirmedStartedAtSeq <= lockedAtSeq) return false;
  if (!rosterServer.confirmedMembers) return false;
  const confirmedMember = memberFor(
    makeDirectory([...rosterServer.confirmedMembers]),
    memberId,
  );
  return canViewExternalWebhooks({
    rosterReady: true,
    rosterError: null,
    memberKind: expectedMemberKind ?? confirmedMember?.kind,
    role: confirmedMember?.role,
  });
}

function isScopeLockedForFetch(
  workspaceId: string,
  memberId: string,
  startedAtSeq: number,
): boolean {
  if (startedAtSeq <= lastPurgeSeq) return true;
  const guard = readGuard(scopeKeyFor(workspaceId, memberId));
  const rosterServer = getRosterServerSnapshot(workspaceId);
  if (rosterServer.authDeniedAtSeq !== null) return true;
  if (guard.accessDeniedAtSeq !== null) {
    return !isServerRosterConfirmedAdmin(
      rosterServer,
      memberId,
      guard.accessDeniedAtSeq,
    );
  }
  if (
    rosterServer.confirmedMembers !== null &&
    !isServerRosterConfirmedAdmin(rosterServer, memberId, 0)
  ) {
    return true;
  }
  return false;
}

function wipeQueryData(
  client: QueryClient,
  queryKey: readonly unknown[],
): void {
  const queries = client.getQueryCache().findAll({queryKey});
  for (const query of queries) {
    query.setState({
      data: undefined,
      dataUpdatedAt: 0,
    });
  }
}

function purgeQueryAndWipeData(
  client: QueryClient,
  queryKey: readonly unknown[],
): void {
  wipeQueryData(client, queryKey);
  client.removeQueries({queryKey});
}

function purgeExternalWebhooksScopeQueries(
  client: QueryClient,
  workspaceId: string,
  memberId: string,
): void {
  const prefixes: ReadonlyArray<readonly unknown[]> = [
    externalWebhooksKeys.incomingList(workspaceId, memberId),
    externalWebhooksKeys.outgoingList(workspaceId, memberId),
    externalWebhooksKeys.incomingReceiptsPrefix(workspaceId, memberId),
    externalWebhooksKeys.outgoingDeliveriesPrefix(workspaceId, memberId),
  ];
  for (const prefix of prefixes) {
    purgeQueryAndWipeData(client, prefix);
  }
}

function latchExternalWebhooksAccessDenied(
  workspaceId: string,
  memberId: string,
  deniedSeq: number,
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  updateGuard(scopeKey, prev => {
    const nextSeq =
      prev.accessDeniedAtSeq === null
        ? deniedSeq
        : Math.max(prev.accessDeniedAtSeq, deniedSeq);
    if (prev.accessDeniedAtSeq === nextSeq) return null;
    return {...prev, accessDeniedAtSeq: nextSeq};
  });
}

function clearExternalWebhooksAccessDenied(
  workspaceId: string,
  memberId: string,
  confirmedStartedAtSeq: number,
): boolean {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  let cleared = false;
  updateGuard(scopeKey, prev => {
    if (
      prev.accessDeniedAtSeq === null ||
      confirmedStartedAtSeq <= prev.accessDeniedAtSeq
    ) {
      return null;
    }
    cleared = true;
    return {...prev, accessDeniedAtSeq: null};
  });
  return cleared;
}

function markExternalWebhookItemHidden(
  client: QueryClient,
  workspaceId: string,
  memberId: string,
  direction: 'incoming' | 'outgoing',
  itemId: string,
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  const idKey = itemId.toLowerCase();
  const hiddenAtSeq = nextWorkspaceAuthSeq();
  updateGuard(scopeKey, prev => {
    if (direction === 'incoming') {
      const nextSet = new Set(prev.hiddenIncomingIds);
      nextSet.add(idKey);
      const nextSince = new Map(prev.hiddenIncomingSince);
      nextSince.set(idKey, hiddenAtSeq);
      return {
        ...prev,
        hiddenIncomingIds: nextSet,
        hiddenIncomingSince: nextSince,
      };
    }
    const nextSet = new Set(prev.hiddenOutgoingIds);
    nextSet.add(idKey);
    const nextSince = new Map(prev.hiddenOutgoingSince);
    nextSince.set(idKey, hiddenAtSeq);
    return {
      ...prev,
      hiddenOutgoingIds: nextSet,
      hiddenOutgoingSince: nextSince,
    };
  });

  if (direction === 'incoming') {
    client.setQueryData<IncomingAddressSummary[]>(
      externalWebhooksKeys.incomingList(workspaceId, memberId),
      prev => prev?.filter(row => row.id.toLowerCase() !== idKey),
    );
    purgeQueryAndWipeData(
      client,
      externalWebhooksKeys.incomingReceipts(workspaceId, memberId, itemId),
    );
  } else {
    client.setQueryData<OutgoingNotificationSummary[]>(
      externalWebhooksKeys.outgoingList(workspaceId, memberId),
      prev => prev?.filter(row => row.id.toLowerCase() !== idKey),
    );
    purgeQueryAndWipeData(
      client,
      externalWebhooksKeys.outgoingDeliveries(workspaceId, memberId, itemId),
    );
  }
}

function reconcileVisibleExternalWebhookItems(
  client: QueryClient,
  workspaceId: string,
  memberId: string,
  direction: 'incoming' | 'outgoing',
  returnedIds: readonly string[],
  startedAtSeq: number,
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  const current = readGuard(scopeKey);
  const hiddenSince =
    direction === 'incoming'
      ? current.hiddenIncomingSince
      : current.hiddenOutgoingSince;
  if (hiddenSince.size === 0) return;

  const restoredIds: string[] = [];
  for (const rawId of returnedIds) {
    const idKey = rawId.toLowerCase();
    const hiddenAt = hiddenSince.get(idKey);
    // Only a list request STARTED strictly AFTER the 404 can restore a hidden item.
    if (hiddenAt !== undefined && startedAtSeq > hiddenAt) {
      restoredIds.push(idKey);
    }
  }
  if (restoredIds.length === 0) return;

  updateGuard(scopeKey, prev => {
    const sourceIds =
      direction === 'incoming'
        ? prev.hiddenIncomingIds
        : prev.hiddenOutgoingIds;
    const sourceSince =
      direction === 'incoming'
        ? prev.hiddenIncomingSince
        : prev.hiddenOutgoingSince;
    const nextIds = new Set(sourceIds);
    const nextSince = new Map(sourceSince);
    let changed = false;
    for (const idKey of restoredIds) {
      const latestHiddenAt = nextSince.get(idKey);
      if (latestHiddenAt !== undefined && startedAtSeq > latestHiddenAt) {
        nextIds.delete(idKey);
        nextSince.delete(idKey);
        changed = true;
      }
    }
    if (!changed) return null;
    return direction === 'incoming'
      ? {...prev, hiddenIncomingIds: nextIds, hiddenIncomingSince: nextSince}
      : {...prev, hiddenOutgoingIds: nextIds, hiddenOutgoingSince: nextSince};
  });

  for (const idKey of restoredIds) {
    purgeQueryAndWipeData(
      client,
      direction === 'incoming'
        ? externalWebhooksKeys.incomingReceipts(workspaceId, memberId, idKey)
        : externalWebhooksKeys.outgoingDeliveries(workspaceId, memberId, idKey),
    );
  }
}

function recordKnownPrivateChannels(
  workspaceId: string,
  memberId: string,
  channels: readonly VisibleChannelFact[],
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  updateGuard(scopeKey, prev => {
    const merged = collectRestrictedChannelIds(
      channels,
      prev.knownPrivateChannelIds,
    );
    if (merged.size === prev.knownPrivateChannelIds.size) return null;
    return {...prev, knownPrivateChannelIds: merged};
  });
}

/** Synchronously wipes all external webhook status/history queries and guard state on session switch or sign-out. */
export function purgeExternalWebhooksQueries(client: QueryClient): void {
  lastPurgeSeq = nextWorkspaceAuthSeq();
  resetRosterServerState();
  if (guardByScope.size > 0) {
    guardByScope.clear();
    emitGuardChange();
  }
  purgeQueryAndWipeData(client, EXTERNAL_WEBHOOKS_QUERY_ROOT);
}

export function useExternalWebhooksGuard(
  workspaceId: string,
  memberId: string,
): ExternalWebhooksGuardSnapshot {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  return useSyncExternalStore(
    subscribeGuard,
    () => readGuard(scopeKey),
    () => readGuard(scopeKey),
  );
}

/**
 * Shared authorization gate for AiSheet and all four external-webhook screens.
 *
 * Reads the viewer's role EXCLUSIVELY from server-confirmed 200 roster
 * responses (`useRosterServerSnapshot`), never from mutable local QueryClient
 * roster cache writes. Latches lockout on the FIRST 401/403 from roster
 * (surviving auto-retry 500 or subsequent 500 failures) OR 403 from any
 * external webhook request, and immediately denies + wipes cached webhook data
 * whenever a server 200 roster confirms a non-admin role or omits the viewer.
 * Local optimistic roster edits or error rollbacks (`useSetPresence`) can never
 * grant or restore access; only a newer server-confirmed 200 roster confirming
 * owner/admin reopens external webhooks.
 */
export function useExternalWebhooksAccess(
  workspaceId: string,
  member: {id: string; kind: string},
) {
  const queryClient = useQueryClient();
  const directoryQuery = useDirectory(workspaceId);
  const rosterServer = useRosterServerSnapshot(workspaceId);
  const guard = useExternalWebhooksGuard(workspaceId, member.id);

  const rosterError = directoryQuery.isError ? directoryQuery.error : null;
  const directRosterAuthDenied =
    rosterServer.confirmedAtSeq === 0 &&
    isExternalWebhookAuthDenied(rosterError);
  const serverRosterAuthDenied = rosterServer.authDeniedAtSeq !== null;

  const serverRosterConfirmed = rosterServer.confirmedMembers !== null;
  const serverConfirmedMember = useMemo(() => {
    if (!rosterServer.confirmedMembers) return undefined;
    return memberFor(
      makeDirectory([...rosterServer.confirmedMembers]),
      member.id,
    );
  }, [member.id, rosterServer.confirmedMembers]);

  const serverConfirmedAllowed = useMemo(() => {
    if (!serverRosterConfirmed) return false;
    return canViewExternalWebhooks({
      rosterReady: true,
      rosterError: null,
      memberKind: member.kind,
      role: serverConfirmedMember?.role,
    });
  }, [member.kind, serverConfirmedMember?.role, serverRosterConfirmed]);

  const serverRoleRevoked = serverRosterConfirmed && !serverConfirmedAllowed;

  const lockedAtSeq = maxNullableSeq(
    guard.accessDeniedAtSeq,
    rosterServer.authDeniedAtSeq,
  );

  const serverReconfirmedAdmin = useMemo(() => {
    if (lockedAtSeq === null || directRosterAuthDenied || serverRosterAuthDenied) {
      return false;
    }
    return isServerRosterConfirmedAdmin(
      rosterServer,
      member.id,
      lockedAtSeq,
      member.kind,
    );
  }, [
    directRosterAuthDenied,
    lockedAtSeq,
    member.id,
    member.kind,
    rosterServer,
    serverRosterAuthDenied,
  ]);

  const rosterAuthDenied = directRosterAuthDenied || serverRosterAuthDenied;
  const operatorDenied =
    guard.accessDeniedAtSeq !== null && !serverReconfirmedAdmin;
  const accessLocked = rosterAuthDenied || operatorDenied || serverRoleRevoked;

  useEffect(() => {
    if (rosterServer.authDeniedAtSeq !== null) {
      latchExternalWebhooksAccessDenied(
        workspaceId,
        member.id,
        rosterServer.authDeniedAtSeq,
      );
    } else if (directRosterAuthDenied && guard.accessDeniedAtSeq === null) {
      latchExternalWebhooksAccessDenied(
        workspaceId,
        member.id,
        nextWorkspaceAuthSeq(),
      );
    }
  }, [
    directRosterAuthDenied,
    guard.accessDeniedAtSeq,
    member.id,
    rosterServer.authDeniedAtSeq,
    workspaceId,
  ]);

  useEffect(() => {
    if (
      guard.accessDeniedAtSeq !== null &&
      serverReconfirmedAdmin &&
      rosterServer.confirmedStartedAtSeq > guard.accessDeniedAtSeq
    ) {
      const cleared = clearExternalWebhooksAccessDenied(
        workspaceId,
        member.id,
        rosterServer.confirmedStartedAtSeq,
      );
      if (cleared) {
        const wsAuth = getWorkspaceAuthSnapshot(workspaceId);
        if (
          wsAuth.invalidatedAtSeq > 0 &&
          wsAuth.channelsConfirmedStartedAtSeq <= wsAuth.invalidatedAtSeq
        ) {
          void queryClient.invalidateQueries({
            queryKey: workspaceKeys.channels(workspaceId),
            exact: true,
          });
        }
      }
    }
  }, [
    guard.accessDeniedAtSeq,
    member.id,
    queryClient,
    rosterServer.confirmedStartedAtSeq,
    serverReconfirmedAdmin,
    workspaceId,
  ]);

  useEffect(() => {
    if (accessLocked) {
      purgeExternalWebhooksScopeQueries(queryClient, workspaceId, member.id);
    }
  }, [accessLocked, member.id, queryClient, workspaceId]);

  const viewerRole =
    accessLocked || !serverRosterConfirmed
      ? undefined
      : serverConfirmedMember?.role;

  const allowed =
    !accessLocked &&
    serverRosterConfirmed &&
    canViewExternalWebhooks({
      rosterReady: !directoryQuery.isPending && serverRosterConfirmed,
      rosterError,
      memberKind: member.kind,
      role: viewerRole,
    });

  return {
    directoryQuery,
    guard,
    rosterAuthDenied,
    operatorDenied,
    allowed,
  };
}

/**
 * Remembers channel IDs observed as `private` (or forbidden kinds) within this
 * session scope so leaving a private channel hides its items immediately even
 * when server list rows omit `channelKind`, while leaving unjoined public
 * channels visible.
 */
export function useObservedPrivateChannels(
  workspaceId: string,
  memberId: string,
  channels: readonly VisibleChannelFact[] | undefined,
): ReadonlySet<string> {
  const guard = useExternalWebhooksGuard(workspaceId, memberId);
  useEffect(() => {
    if (!channels || channels.length === 0) return;
    recordKnownPrivateChannels(workspaceId, memberId, channels);
  }, [channels, memberId, workspaceId]);
  return useMemo(
    () =>
      channels && channels.length > 0
        ? collectRestrictedChannelIds(channels, guard.knownPrivateChannelIds)
        : guard.knownPrivateChannelIds,
    [channels, guard.knownPrivateChannelIds],
  );
}

// The guard owns request ordering and denial. Two decisions span different
// endpoints: a roster must reconfirm the operator, and a list must reconfirm
// an item hidden by a history 404. Only those use the workspace clock.
function useWebhookRead<Row>(
  workspaceId: string,
  memberId: string,
  enabled: boolean,
  direction: 'incoming' | 'outgoing',
  queryKey: readonly string[],
  read: () => Promise<Row[]>,
  target: {itemId: string} | {idOf: (row: Row) => string},
) {
  const client = useQueryClient();
  return useGuardedCachedQuery<Row[]>({
    queryKey,
    enabled,
    retry: false,
    gcTime: 0,
    onDenied(error) {
      if (isExternalWebhookAuthDenied(error)) {
        latchExternalWebhooksAccessDenied(workspaceId, memberId, nextWorkspaceAuthSeq());
        purgeExternalWebhooksScopeQueries(client, workspaceId, memberId);
      } else if (isExternalWebhookNotFound(error)) {
        if ('itemId' in target) {
          markExternalWebhookItemHidden(client, workspaceId, memberId, direction, target.itemId);
        } else {
          wipeQueryData(client, queryKey);
        }
      }
    },
    queryFn: async ({signal}) => {
      const startedAtSeq = nextWorkspaceAuthSeq();
      const rows = await read();
      if (signal.aborted || isScopeLockedForFetch(workspaceId, memberId, startedAtSeq)) {
        throw new ApiError(403, 'forbidden');
      }
      if ('idOf' in target) {
        reconcileVisibleExternalWebhookItems(
          client, workspaceId, memberId, direction, rows.map(target.idOf), startedAtSeq,
        );
      }
      const guard = readGuard(scopeKeyFor(workspaceId, memberId));
      const hidden = direction === 'incoming' ? guard.hiddenIncomingIds : guard.hiddenOutgoingIds;
      if ('itemId' in target) {
        if (hidden.has(target.itemId.toLowerCase())) throw new ApiError(404, 'not found');
        return rows;
      }
      return hidden.size ? rows.filter(row => !hidden.has(target.idOf(row).toLowerCase())) : rows;
    },
  });
}

export function useIncomingAddresses(
  workspaceId: string,
  memberId: string,
  enabled: boolean,
) {
  return useWebhookRead<IncomingAddressSummary>(
    workspaceId, memberId, enabled, 'incoming',
    externalWebhooksKeys.incomingList(workspaceId, memberId),
    () => fetchIncomingAddresses(workspaceId),
    {idOf: row => row.id},
  );
}

export function useIncomingAddressReceipts(
  workspaceId: string,
  memberId: string,
  installationId: string,
  enabled: boolean,
) {
  return useWebhookRead<IncomingReceiptRecord>(
    workspaceId, memberId, enabled, 'incoming',
    externalWebhooksKeys.incomingReceipts(workspaceId, memberId, installationId),
    () => fetchIncomingAddressReceipts(workspaceId, installationId),
    {itemId: installationId},
  );
}

export function useOutgoingNotifications(
  workspaceId: string,
  memberId: string,
  enabled: boolean,
) {
  return useWebhookRead<OutgoingNotificationSummary>(
    workspaceId, memberId, enabled, 'outgoing',
    externalWebhooksKeys.outgoingList(workspaceId, memberId),
    () => fetchOutgoingNotifications(workspaceId),
    {idOf: row => row.id},
  );
}

export function useOutgoingNotificationDeliveries(
  workspaceId: string,
  memberId: string,
  subscriptionId: string,
  enabled: boolean,
) {
  return useWebhookRead<OutgoingDeliveryRecord>(
    workspaceId, memberId, enabled, 'outgoing',
    externalWebhooksKeys.outgoingDeliveries(workspaceId, memberId, subscriptionId),
    () => fetchOutgoingNotificationDeliveries(workspaceId, subscriptionId),
    {itemId: subscriptionId},
  );
}
