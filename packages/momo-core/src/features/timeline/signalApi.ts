import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { responseRecord } from "../../lib/wire";
import { parseSignalRawPayload, type SignalRawPayloadView } from "./signal";

// =============================================================================
// Signal actions & masked raw payload REST client (ADR-0235 D3 · D5, #7468).
//
// Wire endpoints (aligned with wh-SG2 / wh-IN2):
//   GET  /v1/workspaces/{ws}/signals/{id}/raw              fetchSignalRawPayload
//   POST /v1/workspaces/{ws}/signals/{id}/pause            pauseSignalExecution
//   POST /v1/workspaces/{ws}/signals/{id}/take-over        takeOverSignal
//   POST /v1/workspaces/{ws}/signals/{id}/revert-decision  revertSignalDecision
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

function signalBase(workspaceId: string, signalId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/signals/${encodeURIComponent(signalId)}`;
}

/**
 * Fetches the masked raw payload for a signal (web/desktop active channel member only).
 * Server returns 410 Gone when the 30-day retention window has elapsed.
 */
export async function fetchSignalRawPayload(
  workspaceId: string,
  signalId: string
): Promise<SignalRawPayloadView> {
  try {
    const data = await signalRequest(`${signalBase(workspaceId, signalId)}/raw`, {
      method: "GET",
      cache: "no-store",
    });
    const parsed = parseSignalRawPayload(data);
    if (parsed !== null) return parsed;
    return {
      signalId,
      maskedJson: null,
      maskedCount: 0,
      truncated16k: false,
      expired30d: false,
      sourceUrl: null,
    };
  } catch (err) {
    if (err instanceof ApiError && err.status === 410) {
      return {
        signalId,
        maskedJson: null,
        maskedCount: 0,
        truncated16k: false,
        expired30d: true,
        sourceUrl: null,
      };
    }
    throw err;
  }
}

export function pauseSignalExecution(workspaceId: string, signalId: string): Promise<unknown> {
  return signalRequest(`${signalBase(workspaceId, signalId)}/pause`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function takeOverSignal(workspaceId: string, signalId: string): Promise<unknown> {
  return signalRequest(`${signalBase(workspaceId, signalId)}/take-over`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}

export function revertSignalDecision(workspaceId: string, signalId: string): Promise<unknown> {
  return signalRequest(`${signalBase(workspaceId, signalId)}/revert-decision`, {
    method: "POST",
    body: JSON.stringify({}),
  });
}
