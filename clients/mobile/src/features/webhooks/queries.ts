import {
  fetchIncomingAddresses,
  fetchIncomingAddressReceipts,
  fetchOutgoingNotificationDeliveries,
  fetchOutgoingNotifications,
} from '@momo/core/features/webhooks/readonlyApi';
import type {
  IncomingAddressSummary,
  IncomingReceiptRecord,
  OutgoingDeliveryRecord,
  OutgoingNotificationSummary,
} from '@momo/core/features/webhooks/readonlyStatus';
import {useQuery, type QueryClient} from '@tanstack/react-query';

// =============================================================================
// Read-only React Query hooks for incoming addresses & outgoing notifications
// on phone (wh-U6 / #7473).
//
// ## Invariants
//   - Zero write mutations: GET-only queries.
//   - Keys include BOTH `workspaceId` and `memberId`, and `gcTime: 0` + no
//     `placeholderData` ensures switching workspace or account leaves 0 prior
//     records on screen or in cache.
//   - `retry: false`: 403/404 are authoritative answers, not transient failures.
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

/** Synchronously wipes all external webhook status/history queries on session switch or sign-out. */
export function purgeExternalWebhooksQueries(client: QueryClient): void {
  client.removeQueries({queryKey: EXTERNAL_WEBHOOKS_QUERY_ROOT});
}

export function useIncomingAddresses(
  workspaceId: string,
  memberId: string,
  enabled: boolean,
) {
  return useQuery<IncomingAddressSummary[]>({
    queryKey: externalWebhooksKeys.incomingList(workspaceId, memberId),
    queryFn: () => fetchIncomingAddresses(workspaceId),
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
  return useQuery<IncomingReceiptRecord[]>({
    queryKey: externalWebhooksKeys.incomingReceipts(
      workspaceId,
      memberId,
      installationId,
    ),
    queryFn: () => fetchIncomingAddressReceipts(workspaceId, installationId),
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
  return useQuery<OutgoingNotificationSummary[]>({
    queryKey: externalWebhooksKeys.outgoingList(workspaceId, memberId),
    queryFn: () => fetchOutgoingNotifications(workspaceId),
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
  return useQuery<OutgoingDeliveryRecord[]>({
    queryKey: externalWebhooksKeys.outgoingDeliveries(
      workspaceId,
      memberId,
      subscriptionId,
    ),
    queryFn: () =>
      fetchOutgoingNotificationDeliveries(workspaceId, subscriptionId),
    retry: false,
    gcTime: 0,
    enabled,
  });
}
