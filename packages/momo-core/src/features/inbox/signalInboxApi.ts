import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { responseRecord, str } from "../../lib/wire";
import { safeSignalPrUrl } from "./signalInbox";

// =============================================================================
// 받은함 신호 조작 REST 클라이언트 (#7471, wh-U4, S11).
//
// - POST  /v1/workspaces/{ws}/signals/{id}/handoff  「내가 맡을게요」 1회 인계
// - PATCH /v1/workspaces/{ws}/webhooks/{id}         관리자 전용 「자동 실행 다시 켜기」
// =============================================================================

export interface SignalHandoffResult {
  signalId: string;
  status: string;
  prUrl: string | null;
}

async function signalRequest(path: string, init: RequestInit): Promise<Record<string, unknown>> {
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
 * 「내가 맡을게요」: 한 번의 호출로 신호를 담당 사람에게 인계한다.
 */
export async function claimSignalHandoff(
  workspaceId: string,
  signalId: string
): Promise<SignalHandoffResult> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/signals/${encodeURIComponent(signalId)}/handoff`;
  const data = await signalRequest(path, {
    method: "POST",
    body: JSON.stringify({}),
  });
  return {
    signalId: str(data, "signalId") ?? str(data, "id") ?? signalId,
    status: str(data, "status") ?? "handed_off",
    prUrl: safeSignalPrUrl(str(data, "prUrl")),
  };
}

/**
 * 관리자 전용 「자동 실행 다시 켜기」: 멈춘 신호 주소의 `automationPaused`를 해제한다.
 */
export async function resumeSignalAutomation(
  workspaceId: string,
  installationId: string
): Promise<void> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/webhooks/${encodeURIComponent(installationId)}`;
  await signalRequest(path, {
    method: "PATCH",
    body: JSON.stringify({ automationPaused: false }),
  });
}
