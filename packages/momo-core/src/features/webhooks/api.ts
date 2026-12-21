// =============================================================================
// REST client for incoming webhook installations (#1202, #7469, ADR-0115 증보 1,
// ADR-0235 D2~D3 · D6~D10).
//
// Core four operations on the server today:
//   GET    /v1/workspaces/{ws}/webhooks                     listWebhookInstallations
//   POST   /v1/workspaces/{ws}/webhooks                     createWebhookInstallation
//   POST   /v1/workspaces/{ws}/webhooks/{id}/rotate         rotateWebhookSecret
//   DELETE /v1/workspaces/{ws}/webhooks/{id}                revokeWebhookInstallation
//
// Additive wh-IN2 / wh-IN3 operations for signal address management:
//   PATCH  /v1/workspaces/{ws}/webhooks/{id}                updateWebhookInstallation
//   POST   /v1/workspaces/{ws}/webhooks/{id}/assignee-decision decideWebhookAssignee
//   POST   /v1/workspaces/{ws}/webhooks/{id}/test           sendTestWebhookSignal
//   GET    /v1/workspaces/{ws}/webhooks/{id}/receipts       listWebhookReceipts
//
// ## The secret boundary (ADR-0004 in spirit, ADR-0115 in letter)
//
// Exactly two responses can carry a credential — create and rotate — and the
// server reveals it once, never persists it in raw form, and answers `no-store`.
//   1. Those two requests are sent with `cache: "no-store"`.
//   2. NOTHING in this file logs. Not the URL, not the body, not the failure.
// =============================================================================

import { ApiError } from "../../lib/api";
import { fetchWithDeadline } from "../../lib/http";
import { bindCredential, credentialUrl } from "../../lib/requestBinding";
import { bool, num, record, responseRecord, str, WireShapeError } from "../../lib/wire";
import type {
  AutomationStage,
  SignalSeverity,
  SignalType,
  WebhookConfirmationAuditEvent,
  WebhookMode,
} from "./model";

async function webhookRequest(
  path: string,
  init: RequestInit = {},
  expectedStatus?: number
): Promise<unknown> {
  const headers = new Headers(init.headers);
  headers.set("Content-Type", "application/json");
  headers.set("Accept", "application/json");
  const bound = bindCredential();
  if (bound.token) headers.set("Authorization", `Bearer ${bound.token}`);
  const res = await fetchWithDeadline(credentialUrl(bound, path), { ...init, headers });
  if (!res.ok) {
    // The wire message is read for the STATUS only. Callers render localized
    // copy keyed by status (`webhookFailureMessage`) instead of this string, so
    // an operator English sentence — or anything a broken server put in it —
    // never reaches the panel. It stays on the error for diagnostics.
    const body = res.jsonOrNull<{ error?: { code?: string; message?: string } }>();
    const code = typeof body?.error?.code === "string" ? body.error.code : undefined;
    throw new ApiError(res.status, body?.error?.message ?? `HTTP ${res.status}`, code);
  }
  if (expectedStatus !== undefined && res.status !== expectedStatus) {
    throw new WireShapeError();
  }
  return responseRecord(res.jsonOrNull<unknown>());
}

function collection(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/webhooks`;
}

function installation(workspaceId: string, installationId: string): string {
  return `${collection(workspaceId)}/${encodeURIComponent(installationId)}`;
}

/** Human workspace owner/admin only; a member gets 403 and the panel says who can. */
export function listWebhookInstallations(workspaceId: string): Promise<unknown> {
  return webhookRequest(collection(workspaceId));
}

export interface WebhookConfirmationsInput {
  externalExecutionConfirmed?: boolean;
  prStageConfirmed?: boolean;
  prWorkflowSecretsConfirmed?: boolean;
  confirmedRepoIds?: readonly number[];
  auditEvents?: readonly WebhookConfirmationAuditEvent[];
}

export interface CreateWebhookInput {
  channelId: string;
  mode: WebhookMode | string;
  label: string;
  assignedAgentId?: string;
  assignedHumanId?: string;
  signalType?: SignalType;
  signalSeverity?: SignalSeverity;
  groupKeyPath?: string;
  automationStage?: AutomationStage;
  allowedRepoIds?: readonly number[];
  excludedPaths?: readonly string[];
  confirmations?: WebhookConfirmationsInput;
}

/**
 * Strip undefined optional fields so a manual (no-agent) creation sends only
 * `{ channelId, mode, label }` — staying compatible with servers that enforce
 * `deny_unknown_fields` on the base create payload. Never emits `autoMerge`.
 */
export function buildCreateWebhookPayload(input: CreateWebhookInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    channelId: input.channelId,
    mode: input.mode,
    label: input.label,
  };
  if (input.assignedAgentId) {
    payload.assignedAgentId = input.assignedAgentId;
    if (input.assignedHumanId) payload.assignedHumanId = input.assignedHumanId;
    if (input.signalType) payload.signalType = input.signalType;
    if (input.signalSeverity) payload.signalSeverity = input.signalSeverity;
    if (input.groupKeyPath && input.groupKeyPath.trim() !== "") {
      payload.groupKeyPath = input.groupKeyPath.trim();
    }
    if (input.automationStage) payload.automationStage = input.automationStage;
    if (
      input.automationStage === "pull_request" &&
      input.allowedRepoIds &&
      input.allowedRepoIds.length > 0
    ) {
      payload.allowedRepoIds = [...input.allowedRepoIds];
    }
    if (
      input.automationStage === "pull_request" &&
      input.excludedPaths &&
      input.excludedPaths.length > 0
    ) {
      payload.excludedPaths = [...input.excludedPaths];
    }
    if (input.confirmations) {
      const conf: Record<string, unknown> = {};
      if (input.confirmations.externalExecutionConfirmed) {
        conf.externalExecutionConfirmed = true;
      }
      if (input.confirmations.prStageConfirmed) {
        conf.prStageConfirmed = true;
      }
      if (input.confirmations.prWorkflowSecretsConfirmed) {
        conf.prWorkflowSecretsConfirmed = true;
      }
      if (
        input.confirmations.confirmedRepoIds &&
        input.confirmations.confirmedRepoIds.length > 0
      ) {
        conf.confirmedRepoIds = [...input.confirmations.confirmedRepoIds];
      }
      if (input.confirmations.auditEvents && input.confirmations.auditEvents.length > 0) {
        conf.auditEvents = [...input.confirmations.auditEvents];
      }
      if (Object.keys(conf).length > 0) payload.confirmations = conf;
    }
  }
  return payload;
}

/** 201. The only response besides rotate that ever carries a raw credential. */
export function createWebhookInstallation(
  workspaceId: string,
  input: CreateWebhookInput
): Promise<unknown> {
  return webhookRequest(collection(workspaceId), {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(buildCreateWebhookPayload(input)),
  });
}

export interface UpdateWebhookInput {
  label?: string;
  ingressStatus?: "active" | "paused";
  automationPaused?: boolean;
  assignedAgentId?: string | null;
  assignedHumanId?: string | null;
  signalType?: SignalType;
  signalSeverity?: SignalSeverity;
  groupKeyPath?: string | null;
  automationStage?: AutomationStage;
  allowedRepoIds?: readonly number[];
  excludedPaths?: readonly string[];
  confirmations?: WebhookConfirmationsInput;
}

/** Never emits `autoMerge` or credential fields. */
export function buildUpdateWebhookPayload(input: UpdateWebhookInput): Record<string, unknown> {
  const payload: Record<string, unknown> = {};
  if (input.label !== undefined) payload.label = input.label;
  if (input.ingressStatus !== undefined) payload.ingressStatus = input.ingressStatus;
  if (input.automationPaused !== undefined) payload.automationPaused = input.automationPaused;
  if (input.assignedAgentId !== undefined) payload.assignedAgentId = input.assignedAgentId;
  if (input.assignedHumanId !== undefined) payload.assignedHumanId = input.assignedHumanId;
  if (input.signalType !== undefined) payload.signalType = input.signalType;
  if (input.signalSeverity !== undefined) payload.signalSeverity = input.signalSeverity;
  if (input.groupKeyPath !== undefined) {
    payload.groupKeyPath =
      input.groupKeyPath === null || input.groupKeyPath.trim() === ""
        ? null
        : input.groupKeyPath.trim();
  }
  if (input.automationStage !== undefined) payload.automationStage = input.automationStage;
  if (input.allowedRepoIds !== undefined) {
    payload.allowedRepoIds =
      input.automationStage !== undefined && input.automationStage !== "pull_request"
        ? []
        : [...input.allowedRepoIds];
  }
  if (input.excludedPaths !== undefined) {
    payload.excludedPaths =
      input.automationStage !== undefined && input.automationStage !== "pull_request"
        ? []
        : [...input.excludedPaths];
  }
  if (input.confirmations) {
    const conf: Record<string, unknown> = {};
    if (input.confirmations.externalExecutionConfirmed) {
      conf.externalExecutionConfirmed = true;
    }
    if (input.confirmations.prStageConfirmed) {
      conf.prStageConfirmed = true;
    }
    if (input.confirmations.prWorkflowSecretsConfirmed) {
      conf.prWorkflowSecretsConfirmed = true;
    }
    if (
      input.confirmations.confirmedRepoIds &&
      input.confirmations.confirmedRepoIds.length > 0
    ) {
      conf.confirmedRepoIds = [...input.confirmations.confirmedRepoIds];
    }
    if (input.confirmations.auditEvents && input.confirmations.auditEvents.length > 0) {
      conf.auditEvents = [...input.confirmations.auditEvents];
    }
    if (Object.keys(conf).length > 0) payload.confirmations = conf;
  }
  return payload;
}

/** Update address routing/automation settings or toggle ingress/automation pause. */
export function updateWebhookInstallation(
  workspaceId: string,
  installationId: string,
  input: UpdateWebhookInput
): Promise<unknown> {
  return webhookRequest(installation(workspaceId, installationId), {
    method: "PATCH",
    body: JSON.stringify(buildUpdateWebhookPayload(input)),
  });
}

/**
 * Replacement credential, revealed once. `overlapSeconds` is how long the
 * PREVIOUS credential keeps working: 0 = cut off immediately, 86400 = 24h overlap.
 */
export function rotateWebhookSecret(
  workspaceId: string,
  installationId: string,
  overlapSeconds: number
): Promise<unknown> {
  return webhookRequest(`${installation(workspaceId, installationId)}/rotate`, {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify({ overlapSeconds }),
  });
}

/** Irreversible: every credential for this installation dies immediately. */
export function revokeWebhookInstallation(
  workspaceId: string,
  installationId: string
): Promise<unknown> {
  return webhookRequest(installation(workspaceId, installationId), {
    method: "DELETE",
  });
}

export type WebhookAssigneeDecision = "accept" | "decline";

export interface WebhookAssigneeDecisionResult {
  installationId: string;
  channelId: string;
  decision: WebhookAssigneeDecision;
  assigneeMemberId?: string;
  assigneeAcceptedAtMs?: number;
  pendingAssigneeMemberId?: string;
  pendingAssigneeNominatedAtMs?: number;
  automationPaused: boolean;
}

/** Nominee-only acceptance or decline via `decideWebhookAssignee` (ADR-0235 D2·D9, ADR-0229 R81). */
export function decideWebhookAssignee(
  workspaceId: string,
  installationId: string,
  decision: WebhookAssigneeDecision
): Promise<unknown> {
  return webhookRequest(`${installation(workspaceId, installationId)}/assignee-decision`, {
    method: "POST",
    body: JSON.stringify({ decision }),
  });
}

/** Validate narrow `WebhookAssigneeDecisionResponse` (no `installation` wrapper required). */
export function parseWebhookAssigneeDecision(
  wire: unknown,
  expected: { installationId: string; channelId?: string; decision: WebhookAssigneeDecision }
): WebhookAssigneeDecisionResult {
  const row = record(wire);
  const installationId = str(row, "installationId");
  const channelId = str(row, "channelId");
  const decision = str(row, "decision");
  const automationPaused = bool(row, "automationPaused");
  if (!row || !installationId || !channelId || automationPaused === undefined) {
    throw new WireShapeError();
  }
  if (decision !== expected.decision || (decision !== "accept" && decision !== "decline")) {
    throw new WireShapeError();
  }
  if (installationId.toLowerCase() !== expected.installationId.toLowerCase()) {
    throw new WireShapeError();
  }
  if (expected.channelId && channelId.toLowerCase() !== expected.channelId.toLowerCase()) {
    throw new WireShapeError();
  }
  if (decision === "decline" && !automationPaused) throw new WireShapeError();
  const out: WebhookAssigneeDecisionResult = { installationId, channelId, decision, automationPaused };
  const assigneeMemberId = str(row, "assigneeMemberId");
  if (assigneeMemberId) out.assigneeMemberId = assigneeMemberId;
  const assigneeAcceptedAtMs = num(row, "assigneeAcceptedAtMs");
  if (assigneeAcceptedAtMs !== undefined) out.assigneeAcceptedAtMs = assigneeAcceptedAtMs;
  const pendingAssigneeMemberId = str(row, "pendingAssigneeMemberId");
  if (pendingAssigneeMemberId) out.pendingAssigneeMemberId = pendingAssigneeMemberId;
  const pendingAssigneeNominatedAtMs = num(row, "pendingAssigneeNominatedAtMs");
  if (pendingAssigneeNominatedAtMs !== undefined) {
    out.pendingAssigneeNominatedAtMs = pendingAssigneeNominatedAtMs;
  }
  return out;
}

/**
 * Send 1 test signal through the server (ADR-0115 amendment 1, ADR-0235 D10).
 * Expects HTTP 201 (`WebhookTestResponse`); never retries on response loss.
 */
export function sendTestWebhookSignal(
  workspaceId: string,
  installationId: string
): Promise<unknown> {
  return webhookRequest(
    `${installation(workspaceId, installationId)}/test`,
    {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({}),
    },
    201
  );
}

/** Recent receive log (up to 50 items, rejections included, 0 body). */
export function listWebhookReceipts(
  workspaceId: string,
  installationId: string,
  options?: { signal?: AbortSignal }
): Promise<unknown> {
  return webhookRequest(
    `${installation(workspaceId, installationId)}/receipts`,
    {
      cache: "no-store",
      ...(options?.signal ? { signal: options.signal } : {}),
    }
  );
}
