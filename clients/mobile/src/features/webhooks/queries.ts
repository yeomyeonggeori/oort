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
  isExternalWebhookOperatorDenied,
  type IncomingAddressSummary,
  type IncomingReceiptRecord,
  type OutgoingDeliveryRecord,
  type OutgoingNotificationSummary,
  type VisibleChannelFact,
} from '@momo/core/features/webhooks/readonlyStatus';
import {memberFor} from '@momo/core/features/workspace/directory';
import {useQuery, useQueryClient, type QueryClient} from '@tanstack/react-query';
import {useEffect, useMemo, useSyncExternalStore} from 'react';

import {useDirectory, workspaceKeys} from '../workspace/queries';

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
//   - 404 on detail history immediately hides that item in BOTH detail and list
//     (and blocks further history fetches) until a fresh server list response
//     returns it again.
//   - 403 on ANY external webhook request locks out ALL external webhook views
//     (AiSheet entries, both lists, both details) for that `(workspaceId, memberId)`
//     and wipes cached webhook queries until a newer successful roster confirms
//     owner/admin permission again.
//   - 403/401 on the workspace roster invalidates any stale admin role across
//     AiSheet and all four screens and wipes cached webhook queries until roster
//     access recovers.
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
  readonly operatorDeniedAtRosterCount: number | null;
  readonly hiddenIncomingIds: ReadonlySet<string>;
  readonly hiddenOutgoingIds: ReadonlySet<string>;
  readonly knownPrivateChannelIds: ReadonlySet<string>;
}

const EMPTY_SET: ReadonlySet<string> = new Set<string>();
const EMPTY_GUARD: ExternalWebhooksGuardSnapshot = {
  operatorDeniedAtRosterCount: null,
  hiddenIncomingIds: EMPTY_SET,
  hiddenOutgoingIds: EMPTY_SET,
  knownPrivateChannelIds: EMPTY_SET,
};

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

function keysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((item, idx) => item === b[idx]);
}

function purgeExternalWebhooksScopeQueries(
  client: QueryClient,
  workspaceId: string,
  memberId: string,
  preserveErrorKey?: readonly unknown[],
): void {
  const prefixes: ReadonlyArray<readonly unknown[]> = [
    externalWebhooksKeys.incomingList(workspaceId, memberId),
    externalWebhooksKeys.outgoingList(workspaceId, memberId),
    externalWebhooksKeys.incomingReceiptsPrefix(workspaceId, memberId),
    externalWebhooksKeys.outgoingDeliveriesPrefix(workspaceId, memberId),
  ];
  for (const prefix of prefixes) {
    client.removeQueries({
      queryKey: prefix,
      predicate: query =>
        !preserveErrorKey || !keysEqual(query.queryKey, preserveErrorKey),
    });
  }
  if (preserveErrorKey) {
    client.setQueryData(preserveErrorKey, undefined);
  }
}

function markExternalWebhooksOperatorDenied(
  client: QueryClient,
  workspaceId: string,
  memberId: string,
  preserveErrorKey?: readonly unknown[],
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  const rosterCount =
    client.getQueryState(workspaceKeys.roster(workspaceId))?.dataUpdateCount ?? 0;
  updateGuard(scopeKey, prev => {
    const nextCount =
      prev.operatorDeniedAtRosterCount === null
        ? rosterCount
        : Math.max(prev.operatorDeniedAtRosterCount, rosterCount);
    if (prev.operatorDeniedAtRosterCount === nextCount) return null;
    return {...prev, operatorDeniedAtRosterCount: nextCount};
  });
  purgeExternalWebhooksScopeQueries(client, workspaceId, memberId, preserveErrorKey);
}

function clearExternalWebhooksOperatorDenied(
  workspaceId: string,
  memberId: string,
  rosterUpdateCount: number,
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  updateGuard(scopeKey, prev => {
    if (
      prev.operatorDeniedAtRosterCount === null ||
      rosterUpdateCount <= prev.operatorDeniedAtRosterCount
    ) {
      return null;
    }
    return {...prev, operatorDeniedAtRosterCount: null};
  });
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
  updateGuard(scopeKey, prev => {
    if (direction === 'incoming') {
      if (prev.hiddenIncomingIds.has(idKey)) return null;
      const nextSet = new Set(prev.hiddenIncomingIds);
      nextSet.add(idKey);
      return {...prev, hiddenIncomingIds: nextSet};
    }
    if (prev.hiddenOutgoingIds.has(idKey)) return null;
    const nextSet = new Set(prev.hiddenOutgoingIds);
    nextSet.add(idKey);
    return {...prev, hiddenOutgoingIds: nextSet};
  });

  if (direction === 'incoming') {
    client.setQueryData<IncomingAddressSummary[]>(
      externalWebhooksKeys.incomingList(workspaceId, memberId),
      prev => prev?.filter(row => row.id.toLowerCase() !== idKey),
    );
    client.setQueryData(
      externalWebhooksKeys.incomingReceipts(workspaceId, memberId, itemId),
      undefined,
    );
  } else {
    client.setQueryData<OutgoingNotificationSummary[]>(
      externalWebhooksKeys.outgoingList(workspaceId, memberId),
      prev => prev?.filter(row => row.id.toLowerCase() !== idKey),
    );
    client.setQueryData(
      externalWebhooksKeys.outgoingDeliveries(workspaceId, memberId, itemId),
      undefined,
    );
  }
}

function reconcileVisibleExternalWebhookItems(
  client: QueryClient,
  workspaceId: string,
  memberId: string,
  direction: 'incoming' | 'outgoing',
  returnedIds: readonly string[],
): void {
  const scopeKey = scopeKeyFor(workspaceId, memberId);
  const current = readGuard(scopeKey);
  const hiddenSet =
    direction === 'incoming'
      ? current.hiddenIncomingIds
      : current.hiddenOutgoingIds;
  if (hiddenSet.size === 0) return;

  const restoredIds: string[] = [];
  for (const rawId of returnedIds) {
    const idKey = rawId.toLowerCase();
    if (hiddenSet.has(idKey)) {
      restoredIds.push(idKey);
    }
  }
  if (restoredIds.length === 0) return;

  updateGuard(scopeKey, prev => {
    const source =
      direction === 'incoming'
        ? prev.hiddenIncomingIds
        : prev.hiddenOutgoingIds;
    const nextSet = new Set(source);
    let changed = false;
    for (const idKey of restoredIds) {
      if (nextSet.delete(idKey)) changed = true;
    }
    if (!changed) return null;
    return direction === 'incoming'
      ? {...prev, hiddenIncomingIds: nextSet}
      : {...prev, hiddenOutgoingIds: nextSet};
  });

  for (const idKey of restoredIds) {
    client.removeQueries({
      queryKey:
        direction === 'incoming'
          ? externalWebhooksKeys.incomingReceipts(workspaceId, memberId, idKey)
          : externalWebhooksKeys.outgoingDeliveries(workspaceId, memberId, idKey),
    });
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
  if (guardByScope.size > 0) {
    guardByScope.clear();
    emitGuardChange();
  }
  client.removeQueries({queryKey: EXTERNAL_WEBHOOKS_QUERY_ROOT});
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
 * Invalidates prior owner/admin roles whenever the latest roster refresh fails
 * with 403/401 OR any external webhook read returned 403, and re-enables once a
 * subsequent roster fetch succeeds with an owner/admin role.
 */
export function useExternalWebhooksAccess(
  workspaceId: string,
  member: {id: string; kind: string},
) {
  const queryClient = useQueryClient();
  const directoryQuery = useDirectory(workspaceId);
  const guard = useExternalWebhooksGuard(workspaceId, member.id);
  const rosterUpdateCount =
    queryClient.getQueryState(workspaceKeys.roster(workspaceId))
      ?.dataUpdateCount ?? 0;

  const rosterError = directoryQuery.isError ? directoryQuery.error : null;
  const rosterAuthDenied = isExternalWebhookAuthDenied(rosterError);
  const operatorDenied =
    guard.operatorDeniedAtRosterCount !== null &&
    rosterUpdateCount <= guard.operatorDeniedAtRosterCount;

  useEffect(() => {
    if (
      !directoryQuery.isError &&
      guard.operatorDeniedAtRosterCount !== null &&
      rosterUpdateCount > guard.operatorDeniedAtRosterCount
    ) {
      clearExternalWebhooksOperatorDenied(
        workspaceId,
        member.id,
        rosterUpdateCount,
      );
    }
  }, [
    directoryQuery.isError,
    guard.operatorDeniedAtRosterCount,
    member.id,
    rosterUpdateCount,
    workspaceId,
  ]);

  useEffect(() => {
    if (rosterAuthDenied) {
      purgeExternalWebhooksScopeQueries(queryClient, workspaceId, member.id);
    }
  }, [member.id, queryClient, rosterAuthDenied, workspaceId]);

  const viewerRole = rosterAuthDenied
    ? undefined
    : memberFor(directoryQuery.directory, member.id)?.role;

  const allowed =
    !operatorDenied &&
    canViewExternalWebhooks({
      rosterReady: !directoryQuery.isPending,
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

export function useIncomingAddresses(
  workspaceId: string,
  memberId: string,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  const queryKey = externalWebhooksKeys.incomingList(workspaceId, memberId);
  return useQuery<IncomingAddressSummary[]>({
    queryKey,
    queryFn: async () => {
      try {
        const rows = await fetchIncomingAddresses(workspaceId);
        reconcileVisibleExternalWebhookItems(
          queryClient,
          workspaceId,
          memberId,
          'incoming',
          rows.map(row => row.id),
        );
        return rows;
      } catch (error) {
        if (isExternalWebhookOperatorDenied(error)) {
          markExternalWebhooksOperatorDenied(
            queryClient,
            workspaceId,
            memberId,
            queryKey,
          );
        }
        throw error;
      }
    },
    retry: false,
    gcTime: 0,
    enabled,
  });
}

export function useIncomingAddressReceipts(
  workspaceId: string,
  memberId: string,
  installationId: string,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  const queryKey = externalWebhooksKeys.incomingReceipts(
    workspaceId,
    memberId,
    installationId,
  );
  return useQuery<IncomingReceiptRecord[]>({
    queryKey,
    queryFn: async () => {
      try {
        return await fetchIncomingAddressReceipts(workspaceId, installationId);
      } catch (error) {
        if (isExternalWebhookOperatorDenied(error)) {
          markExternalWebhooksOperatorDenied(
            queryClient,
            workspaceId,
            memberId,
            queryKey,
          );
        } else if (isExternalWebhookNotFound(error)) {
          markExternalWebhookItemHidden(
            queryClient,
            workspaceId,
            memberId,
            'incoming',
            installationId,
          );
        }
        throw error;
      }
    },
    retry: false,
    gcTime: 0,
    enabled,
  });
}

export function useOutgoingNotifications(
  workspaceId: string,
  memberId: string,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  const queryKey = externalWebhooksKeys.outgoingList(workspaceId, memberId);
  return useQuery<OutgoingNotificationSummary[]>({
    queryKey,
    queryFn: async () => {
      try {
        const rows = await fetchOutgoingNotifications(workspaceId);
        reconcileVisibleExternalWebhookItems(
          queryClient,
          workspaceId,
          memberId,
          'outgoing',
          rows.map(row => row.id),
        );
        return rows;
      } catch (error) {
        if (isExternalWebhookOperatorDenied(error)) {
          markExternalWebhooksOperatorDenied(
            queryClient,
            workspaceId,
            memberId,
            queryKey,
          );
        }
        throw error;
      }
    },
    retry: false,
    gcTime: 0,
    enabled,
  });
}

export function useOutgoingNotificationDeliveries(
  workspaceId: string,
  memberId: string,
  subscriptionId: string,
  enabled: boolean,
) {
  const queryClient = useQueryClient();
  const queryKey = externalWebhooksKeys.outgoingDeliveries(
    workspaceId,
    memberId,
    subscriptionId,
  );
  return useQuery<OutgoingDeliveryRecord[]>({
    queryKey,
    queryFn: async () => {
      try {
        return await fetchOutgoingNotificationDeliveries(
          workspaceId,
          subscriptionId,
        );
      } catch (error) {
        if (isExternalWebhookOperatorDenied(error)) {
          markExternalWebhooksOperatorDenied(
            queryClient,
            workspaceId,
            memberId,
            queryKey,
          );
        } else if (isExternalWebhookNotFound(error)) {
          markExternalWebhookItemHidden(
            queryClient,
            workspaceId,
            memberId,
            'outgoing',
            subscriptionId,
          );
        }
        throw error;
      }
    },
    retry: false,
    gcTime: 0,
    enabled,
  });
}
