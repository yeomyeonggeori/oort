// =============================================================================
// Strictly read-only (GET-only) REST client for phone external webhook status
// and recent history (wh-U6 / #7473).
//
// Zero write operations exist in this file (no POST, PUT, PATCH, or DELETE).
// Every request uses `cache: "no-store"`, reuses the single `bindCredential`
// auth path, never logs request/response bodies, and passes the wire response
// straight through the strict field-by-field parsers in `./readonlyStatus`.
// =============================================================================

import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { responseRecord } from "../../lib/wire";
import {
  parseIncomingAddresses,
  parseIncomingReceipts,
  parseOutgoingDeliveries,
  parseOutgoingNotifications,
  type IncomingAddressSummary,
  type IncomingReceiptRecord,
  type OutgoingDeliveryRecord,
  type OutgoingNotificationSummary,
} from "./readonlyStatus";

async function readonlyGet(path: string): Promise<unknown> {
  const headers = new Headers();
  headers.set("Accept", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(credentialUrl(bound, path), {
    method: "GET",
    cache: "no-store",
    headers,
  });
  if (!res.ok) {
    const body = res.jsonOrNull<{ error?: { message?: string } }>();
    throw new ApiError(res.status, body?.error?.message ?? `HTTP ${res.status}`);
  }
  return responseRecord(res.json<unknown>());
}

/** GET /v1/workspaces/{ws}/webhooks — human workspace owner/admin only. */
export async function fetchIncomingAddresses(
  workspaceId: string
): Promise<IncomingAddressSummary[]> {
  const wire = await readonlyGet(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/webhooks`
  );
  return parseIncomingAddresses(wire, workspaceId);
}

/**
 * GET /v1/workspaces/{ws}/webhooks/{id}/receipts — recent receive receipts
 * (up to 50, metadata only, ADR-0115 증보 1).
 */
export async function fetchIncomingAddressReceipts(
  workspaceId: string,
  installationId: string
): Promise<IncomingReceiptRecord[]> {
  const wire = await readonlyGet(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(installationId)}/receipts`
  );
  return parseIncomingReceipts(wire, installationId);
}

/** GET /v1/workspaces/{ws}/event-subscriptions — human workspace owner/admin only. */
export async function fetchOutgoingNotifications(
  workspaceId: string
): Promise<OutgoingNotificationSummary[]> {
  const wire = await readonlyGet(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/event-subscriptions`
  );
  return parseOutgoingNotifications(wire, workspaceId);
}

/**
 * GET /v1/workspaces/{ws}/event-subscriptions/{id}/deliveries — newest 50
 * delivery-log lines (metadata only, ADR-0233 D8 / #6746).
 */
export async function fetchOutgoingNotificationDeliveries(
  workspaceId: string,
  subscriptionId: string
): Promise<OutgoingDeliveryRecord[]> {
  const wire = await readonlyGet(
    `/v1/workspaces/${encodeURIComponent(workspaceId)}/event-subscriptions/${encodeURIComponent(subscriptionId)}/deliveries`
  );
  return parseOutgoingDeliveries(wire, subscriptionId);
}
