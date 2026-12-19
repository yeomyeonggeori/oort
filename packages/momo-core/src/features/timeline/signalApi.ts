import { ApiError, uuidEq } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { responseRecord } from "../../lib/wire";
import { parseSignalRawPayload, type SignalRawPayloadView } from "./signal";

// =============================================================================
// Signal masked raw payload REST client (ADR-0235 D3, #6711 · #7468).
//
// Live engine endpoint (`server-rust/bins/momo-server/src/lib.rs`,
// `docs/api/openapi.yaml` `getMessageWebhookPayload`):
//   GET /v1/workspaces/{ws}/messages/{messageId}/webhook-payload
//
// Security invariants:
//   - Always sends `cache: "no-store"` and verifies the returned `messageId`
//     matches the requested `messageId` so stale or mismatched responses are
//     never displayed under another message.
//   - Never infers 30-day expiry or message existence from HTTP 404 (the engine
//     returns 404 identically for expired, non-member, deleted, and unknown).
//   - Signal control mutations (pause / take-over / revert-decision) are NOT
//     exposed on the current engine router/OpenAPI; callers must only open
//     controls when a verified host handler is wired.
// =============================================================================

async function signalRequest(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(credentialUrl(bound, path), { ...init, headers });
  if (!res.ok) {
    const body = res.jsonOrNull<{ error?: { message?: string } }>();
    throw new ApiError(res.status, body?.error?.message ?? `HTTP ${res.status}`);
  }
  return responseRecord(res.json<unknown>());
}

/**
 * Fetches the redacted raw JSON payload stored for a webhook/signal message
 * (`GET /v1/workspaces/{ws}/messages/{messageId}/webhook-payload`).
 *
 * Rejects malformed or mismatched-`messageId` responses rather than rendering
 * an empty payload, and propagates HTTP 403/404 without guessing expiry.
 */
export async function fetchSignalRawPayload(
  workspaceId: string,
  messageId: string,
  options?: { signal?: AbortSignal; nowMs?: number }
): Promise<SignalRawPayloadView> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/messages/${encodeURIComponent(messageId)}/webhook-payload`;
  const data = await signalRequest(path, {
    method: "GET",
    cache: "no-store",
    ...(options?.signal ? { signal: options.signal } : {}),
  });
  const parsed = parseSignalRawPayload(data, options?.nowMs);
  if (parsed === null) {
    throw new ApiError(502, "invalid webhook raw payload response");
  }
  const responseId = parsed.messageId ?? parsed.signalId;
  if (!uuidEq(responseId, messageId)) {
    throw new ApiError(502, "webhook raw payload message id mismatch");
  }
  return parsed;
}
