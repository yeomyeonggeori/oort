import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { responseRecord } from "../../lib/wire";
import {
  parseAgentDefault,
  type AgentGrantList,
  type AgentDefault,
  parseAgentTeamMemoryGrantListResponse,
  parseAgentTeamMemoryGrantMutationResponse,
  parseAgentTeamMemoryGrantResponse,
  type AgentTeamMemoryGrant,
  type AgentTeamMemoryGrantMutation,
} from "./agentGrantsModel";

// =============================================================================
// REST client for per-agent team-memory read grants (ADR-0196 증보 2026-12-02 ·
// ADR-0229 D2 · D3 R55 · R56, #7390). Server: routes/agent_team_memory_grants.rs.
//
//   GET    /v1/workspaces/{ws}/memory/agent-grants                             admin list (R55)
//   GET    /v1/workspaces/{ws}/agents/{agentId}/team-memory-grant              single state (R55/R56)
//   PUT    /v1/workspaces/{ws}/agents/{agentId}/team-memory-grant              admin grant (R55)
//   DELETE /v1/workspaces/{ws}/agents/{agentId}/team-memory-grant              admin revoke (R55)
//   PUT    /v1/workspaces/{ws}/agents/{agentId}/team-memory-grant/owner-opt-out owner opt-out/resume (R56)
//
// Preserves `ApiError.code` (notably `team_memory_admin_grant_required` on 409)
// and `retryAfterSeconds` (429) so callers classify errors without reading raw
// server sentences.
// =============================================================================

async function grantRequest(path: string, init: RequestInit = {}): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(credentialUrl(bound, path), { ...init, headers });
  if (!res.ok) {
    const body = res.jsonOrNull<{ error?: { message?: string; code?: string } }>();
    const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
    throw new ApiError(
      res.status,
      body?.error?.message ?? `HTTP ${res.status}`,
      code,
      res.retryAfterSeconds
    );
  }
  return responseRecord(res.json<unknown>());
}

function workspacePath(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}`;
}

function agentGrantPath(workspaceId: string, agentId: string): string {
  return `${workspacePath(workspaceId)}/agents/${encodeURIComponent(agentId)}/team-memory-grant`;
}

export function agentTeamMemoryGrantsQueryKey(workspaceId: string) {
  return ["memory", "agent-grants", workspaceId] as const;
}

export function agentTeamMemoryGrantQueryKey(workspaceId: string, agentId: string) {
  return ["memory", "agent-grant", workspaceId, agentId] as const;
}

/**
 * List workspace agents eligible for per-agent team-memory read grants
 * (workspace admin on a full person session only; 403 otherwise).
 */
export function listAgentTeamMemoryGrants(workspaceId: string): Promise<AgentGrantList> {
  return grantRequest(`${workspacePath(workspaceId)}/memory/agent-grants`).then(
    parseAgentTeamMemoryGrantListResponse
  );
}

/**
 * Read one agent's current team-memory grant state (workspace admin or the
 * agent's active non-guest human owner; 403 otherwise, 404 to admins only).
 */
export function getAgentTeamMemoryGrant(
  workspaceId: string,
  agentId: string
): Promise<AgentTeamMemoryGrant> {
  return grantRequest(agentGrantPath(workspaceId, agentId)).then(
    parseAgentTeamMemoryGrantResponse
  );
}

/**
 * Grant team-memory reading to one agent (workspace admin only, R55).
 * Idempotent: returns `changed: false` when already granted.
 */
export function grantAgentTeamMemory(
  workspaceId: string,
  agentId: string
): Promise<AgentTeamMemoryGrantMutation> {
  return grantRequest(agentGrantPath(workspaceId, agentId), {
    method: "PUT",
  }).then(parseAgentTeamMemoryGrantMutationResponse);
}

/**
 * Revoke team-memory reading from one agent (workspace admin only, R55).
 * Idempotent: returns `changed: false` when no live grant exists.
 */
export function revokeAgentTeamMemory(
  workspaceId: string,
  agentId: string
): Promise<AgentTeamMemoryGrantMutation> {
  return grantRequest(agentGrantPath(workspaceId, agentId), {
    method: "DELETE",
  }).then(parseAgentTeamMemoryGrantMutationResponse);
}

/**
 * Turn off (`optedOut: true`) or resume (`optedOut: false`) team-memory reading
 * on the caller's own agent (agent owner only, R56).
 *
 * Resuming without a live workspace admin grant fails with 409
 * `ApiError.code === "team_memory_admin_grant_required"`.
 */
export function putAgentTeamMemoryOwnerOptOut(
  workspaceId: string,
  agentId: string,
  optedOut: boolean
): Promise<AgentTeamMemoryGrantMutation> {
  return grantRequest(`${agentGrantPath(workspaceId, agentId)}/owner-opt-out`, {
    method: "PUT",
    body: JSON.stringify({ optedOut }),
  }).then(parseAgentTeamMemoryGrantMutationResponse);
}

export type AgentDefaultChoice = "all_on" | "all_off" | "one_by_one";
export type AgentDefaultPlace = "settings" | "one_time_ask" | "onboarding";

export function setAgentDefault(
  workspaceId: string,
  choice: AgentDefaultChoice,
  expectedSeq: number,
  setPlace: AgentDefaultPlace = "settings"
): Promise<AgentDefault> {
  return grantRequest(workspacePath(workspaceId) + "/memory/agent-default", {
    method: "PUT",
    body: JSON.stringify({ choice, expectedSeq, setPlace }),
  }).then(parseAgentDefault);
}

export async function askAgentDefaultLater(workspaceId: string): Promise<void> {
  await grantRequest(workspacePath(workspaceId) + "/memory/agent-default/ask/later", { method: "POST" });
}
