// =============================================================================
// Incoming webhook installations & signal address rules (#1202, #7469,
// ADR-0115 증보 1, ADR-0235 D2~D3 · D6~D10).
//
// ## What this file exists to prevent
//
//   1. A list row rebuilt by spreading the wire object would carry a `secret`
//      or `url` straight into whatever renders it. `parseInstallations` copies
//      explicit allowlisted fields only and drops any credential/body keys.
//   2. An error rendered as `error.message` would paint whatever the server put
//      in it. `webhookFailureMessage` maps STATUS to localized copy and never
//      echoes the wire string.
//   3. A receive URL resolved against the wrong base would send a URL-secret
//      path to another origin. `resolveReceiveUrl` refuses anything that is not
//      a same-origin, credential-free, bare path.
//   4. A delivery log row rebuilt by spreading would carry request bodies.
//      `parseInboundDeliveries` copies metadata fields only (0 body bytes).
//   5. Channel selection, assignee fallback, external-host / PR-stage
//      confirmations, and zero auto-merge are pure rules shared across clients.
// =============================================================================

import type { MessageService } from "../../i18n/types";
import { ApiError, type Channel, type RosterMember } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import { arrayField, bool, num, record, str, WireShapeError } from "../../lib/wire";
import { formatDay } from "../settings/model";

export type WebhookMode = "native" | "slack_compatible" | "raw_json";
export type WebhookStatus = "active" | "paused" | "revoked";
export type SignalType = "feedback" | "support" | "alert" | "other";
export type SignalSeverity = "info" | "normal" | "urgent";
export type AutomationStage = "notify_only" | "open_work" | "pull_request";
export type AssigneeHumanStatus = "accepted" | "pending" | "declined";
export type AutomationPausedReason =
  | "manual"
  | "consecutive_failures"
  | "pr_gate_rejections"
  | "assignee_ineligible"
  | "assignee_declined"
  | "workspace_switch";
export type AgentExecutionRisk =
  | "server_controlled"
  | "same_server_tool_unrestricted"
  | "external_host"
  | "unknown";
export type WebhookConfirmationAuditEvent =
  | "webhook.execution_site.confirmed"
  | "webhook.pr_stage.confirmed";
export type WebhookRotateOverlapChoice = "overlap_24h" | "immediate";

export interface SignalCeilings {
  hourlyRuns: number;
  dailyRuns: number;
  dailyPrs: number;
}

/**
 * One installation as the LIST returns it. There is deliberately no `secret`,
 * no `url`, and no `autoMerge` field.
 */
export interface WebhookInstallation {
  id: string;
  channelId: string;
  authorMemberId: string;
  mode: WebhookMode;
  label: string;
  status: WebhookStatus;
  createdAtMs: number;
  updatedAtMs: number;
  automationPaused?: boolean;
  automationPausedReason?: AutomationPausedReason;
  assignedAgentId?: string;
  assignedHumanId?: string;
  assignedHumanStatus?: AssigneeHumanStatus;
  temporaryAdminMemberId?: string;
  signalType?: SignalType;
  signalSeverity?: SignalSeverity;
  groupKeyPath?: string;
  automationStage?: AutomationStage;
  allowedRepoIds?: number[];
  excludedPaths?: string[];
  limits?: SignalCeilings;
  lastReceivedAtMs?: number;
  todayCount?: number;
  executionSiteConfirmedAtMs?: number;
  prStageConfirmedAtMs?: number;
}

/**
 * The one-time reveal. Held in component state for as long as the panel shows
 * it and dropped on dismiss; never written to a query cache, never persisted,
 * never logged.
 */
export interface RevealedWebhookCredential {
  installation: WebhookInstallation;
  keyId: string;
  /** Native mode only. Absent in URL-secret modes (`slack_compatible`, `raw_json`). */
  secret?: string;
  /** Relative ingress path: `/v1/webhooks/{ws}/{id}` or `/hooks/{token}`. */
  url: string;
  signatureVersion?: string;
  algorithm?: string;
  overlapSeconds?: number;
  /** Server-reported audit events recorded during this save, if present on the wire. */
  recordedAuditEvents?: WebhookConfirmationAuditEvent[];
}

export type InboundWebhookReceiptRejectionCode =
  | "paused" | "body_too_large" | "rate_limited" | "duplicate" | "invalid_payload";

/** Metadata-only receive record (ADR-0115 amendment 1). Never holds request body or secrets. */
export interface InboundWebhookDelivery {
  id: string;
  receivedAtMs: number;
  outcome: "accepted" | "test" | "rejected";
  rejectionCode?: InboundWebhookReceiptRejectionCode;
  bodyBytes: number;
  redactedCount: number;
  signalId?: string;
  isTest: boolean;
}

/** Result of sending 1 test signal (`WebhookTestResponse`, ADR-0115 amendment 1, ADR-0235 D10). */
export interface TestWebhookSignalResult {
  installationId: string;
  channelId: string;
  messageId: string;
  seq: number;
  test: true;
  /** Distinguishes server `requestExample` without copying path, headers, or body. */
  requestExampleSource: "server_example";
}

export const WEBHOOK_LABEL_MAX = 80;
export const WEBHOOK_ROTATE_OVERLAP_SECONDS = 86_400;
export const WEBHOOK_ROTATE_IMMEDIATE_SECONDS = 0;
export const WEBHOOK_DELIVERY_LOG_LIMIT = 50;

/**
 * Current engine (`origin/track/engine@02062327f`, `lib.rs:2887-2898`, `dto.rs:7421-7428`)
 * only mounts manual incoming webhook routes (`GET/POST /webhooks`, `POST /rotate`, `DELETE`)
 * and `POST /webhooks` only reads `{ channelId, mode, label }`.
 * Flip to `true` only after `wh-IN2`/`wh-IN3` land automation persistence, confirmation audits,
 * and `PATCH`/`assignee`/`test`/`deliveries` routes on the server.
 */
export const INBOUND_WEBHOOK_AUTOMATION_PROVIDED = false;

export function isInboundWebhookAutomationProvided(): boolean {
  return INBOUND_WEBHOOK_AUTOMATION_PROVIDED;
}

export const SIGNAL_DEFAULT_LIMITS: Readonly<SignalCeilings> = {
  hourlyRuns: 6,
  dailyRuns: 30,
  dailyPrs: 5,
};

export const SERVER_LOCKED_EXCLUDED_PATHS: readonly string[] = [".github/**"];

export const SIGNAL_TYPES: readonly SignalType[] = [
  "feedback",
  "support",
  "alert",
  "other",
];

export const SIGNAL_SEVERITIES: readonly SignalSeverity[] = [
  "info",
  "normal",
  "urgent",
];

export const AUTOMATION_STAGES: readonly AutomationStage[] = [
  "notify_only",
  "open_work",
  "pull_request",
];

export function overlapSecondsForChoice(choice: WebhookRotateOverlapChoice): number {
  return choice === "immediate"
    ? WEBHOOK_ROTATE_IMMEDIATE_SECONDS
    : WEBHOOK_ROTATE_OVERLAP_SECONDS;
}

export function isUrlSecretMode(mode: WebhookMode): boolean {
  return mode === "slack_compatible" || mode === "raw_json";
}

// --- wire -------------------------------------------------------------------

function toMode(value: string | undefined): WebhookMode | null {
  if (value === "native" || value === "slack_compatible" || value === "raw_json") {
    return value;
  }
  return null;
}

function toStatus(value: string | undefined): WebhookStatus | null {
  if (value === "active" || value === "paused" || value === "revoked") {
    return value;
  }
  return null;
}

function toSignalType(value: string | undefined): SignalType | undefined {
  return value === "feedback" || value === "support" || value === "alert" || value === "other"
    ? value
    : undefined;
}

function toSignalSeverity(value: string | undefined): SignalSeverity | undefined {
  return value === "info" || value === "normal" || value === "urgent" ? value : undefined;
}

function toAutomationStage(value: string | undefined): AutomationStage | undefined {
  return value === "notify_only" || value === "open_work" || value === "pull_request"
    ? value
    : undefined;
}

function toAssigneeHumanStatus(value: string | undefined): AssigneeHumanStatus | undefined {
  return value === "accepted" || value === "pending" || value === "declined" ? value : undefined;
}

function toAutomationPausedReason(value: string | undefined): AutomationPausedReason | undefined {
  switch (value) {
    case "manual":
    case "consecutive_failures":
    case "pr_gate_rejections":
    case "assignee_ineligible":
    case "assignee_declined":
    case "workspace_switch":
      return value;
    default:
      return undefined;
  }
}

function parseNumberList(value: unknown): number[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const nums = value.filter((item): item is number => typeof item === "number" && Number.isFinite(item));
  return nums;
}

function parseStringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value
    .filter((item): item is string => typeof item === "string")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function parseLimits(value: unknown): SignalCeilings | undefined {
  const row = record(value);
  if (!row) return undefined;
  const hourlyRuns = num(row, "hourlyRuns");
  const dailyRuns = num(row, "dailyRuns");
  const dailyPrs = num(row, "dailyPrs");
  if (hourlyRuns === undefined && dailyRuns === undefined && dailyPrs === undefined) {
    return undefined;
  }
  return {
    hourlyRuns: hourlyRuns ?? SIGNAL_DEFAULT_LIMITS.hourlyRuns,
    dailyRuns: dailyRuns ?? SIGNAL_DEFAULT_LIMITS.dailyRuns,
    dailyPrs: dailyPrs ?? SIGNAL_DEFAULT_LIMITS.dailyPrs,
  };
}

/**
 * One row, rebuilt field by field.
 *
 * Not a spread and not a cast: both would carry every key the server sent,
 * including credentials or raw bodies. Optional additive fields are attached
 * only when present on the wire so the base 8-field contract stays exact.
 */
function toInstallation(value: unknown): WebhookInstallation | null {
  const row = record(value);
  if (!row) return null;
  const id = str(row, "id");
  const channelId = str(row, "channelId");
  const authorMemberId = str(row, "authorMemberId");
  const mode = toMode(str(row, "mode"));
  const status = toStatus(str(row, "ingressStatus") ?? str(row, "status"));
  const createdAtMs = num(row, "createdAtMs");
  const updatedAtMs = num(row, "updatedAtMs");
  if (
    !id ||
    !channelId ||
    !authorMemberId ||
    !mode ||
    !status ||
    createdAtMs === undefined ||
    updatedAtMs === undefined
  ) {
    return null;
  }

  const out: WebhookInstallation = {
    id,
    channelId,
    authorMemberId,
    mode,
    label: str(row, "label") ?? "",
    status,
    createdAtMs,
    updatedAtMs,
  };

  const automationPaused = bool(row, "automationPaused");
  if (automationPaused !== undefined) out.automationPaused = automationPaused;

  const automationPausedReason = toAutomationPausedReason(str(row, "automationPausedReason"));
  if (automationPausedReason) out.automationPausedReason = automationPausedReason;

  const assignedAgentId = str(row, "assignedAgentId");
  if (assignedAgentId) out.assignedAgentId = assignedAgentId;

  const assignedHumanId = str(row, "assignedHumanId");
  if (assignedHumanId) out.assignedHumanId = assignedHumanId;

  const assignedHumanStatus = toAssigneeHumanStatus(str(row, "assignedHumanStatus"));
  if (assignedHumanStatus) out.assignedHumanStatus = assignedHumanStatus;

  const temporaryAdminMemberId = str(row, "temporaryAdminMemberId");
  if (temporaryAdminMemberId) out.temporaryAdminMemberId = temporaryAdminMemberId;

  const signalType = toSignalType(str(row, "signalType"));
  if (signalType) out.signalType = signalType;

  const signalSeverity = toSignalSeverity(str(row, "signalSeverity"));
  if (signalSeverity) out.signalSeverity = signalSeverity;

  const groupKeyPath = str(row, "groupKeyPath");
  if (groupKeyPath) out.groupKeyPath = groupKeyPath;

  const automationStage = toAutomationStage(str(row, "automationStage"));
  if (automationStage) out.automationStage = automationStage;

  const allowedRepoIds = parseNumberList(row["allowedRepoIds"]);
  if (allowedRepoIds !== undefined) out.allowedRepoIds = allowedRepoIds;

  const excludedPaths = parseStringList(row["excludedPaths"]);
  if (excludedPaths !== undefined) out.excludedPaths = excludedPaths;

  const limits = parseLimits(row["limits"]);
  if (limits) out.limits = limits;

  const lastReceivedAtMs = num(row, "lastReceivedAtMs");
  if (lastReceivedAtMs !== undefined) out.lastReceivedAtMs = lastReceivedAtMs;

  const todayCount = num(row, "todayCount");
  if (todayCount !== undefined && todayCount >= 0) out.todayCount = todayCount;

  const executionSiteConfirmedAtMs = num(row, "executionSiteConfirmedAtMs");
  if (executionSiteConfirmedAtMs !== undefined) {
    out.executionSiteConfirmedAtMs = executionSiteConfirmedAtMs;
  }

  const prStageConfirmedAtMs = num(row, "prStageConfirmedAtMs");
  if (prStageConfirmedAtMs !== undefined) {
    out.prStageConfirmedAtMs = prStageConfirmedAtMs;
  }

  return out;
}

/** Newest first, matching the server's own ordering promise. Revoked rows are preserved. */
export function parseInstallations(wire: unknown): WebhookInstallation[] {
  const rows = arrayField(wire, "installations") ?? [];
  return rows
    .map(toInstallation)
    .filter((row): row is WebhookInstallation => row !== null)
    .sort((a, b) =>
      a.createdAtMs === b.createdAtMs
        ? a.id.localeCompare(b.id)
        : b.createdAtMs - a.createdAtMs
    );
}

function parseRecordedAuditEvents(
  wire: unknown
): WebhookConfirmationAuditEvent[] | undefined {
  const row = record(wire);
  if (!row) return undefined;
  const conf = record(row["confirmations"]);
  const raw = conf?.["auditEvents"] ?? row["auditEvents"];
  if (!Array.isArray(raw)) return undefined;
  return raw.filter(
    (item): item is WebhookConfirmationAuditEvent =>
      item === "webhook.execution_site.confirmed" ||
      item === "webhook.pr_stage.confirmed"
  );
}

export interface ParsedUpdatedInstallation {
  installation: WebhookInstallation;
  recordedAuditEvents?: WebhookConfirmationAuditEvent[];
}

/** Parse PATCH / assignee-response payloads safely, keeping any server-reported audit events. */
export function parseUpdatedInstallationWithAudit(
  wire: unknown,
  expectedId: string
): ParsedUpdatedInstallation {
  const row = record(wire);
  const candidate = row && row["installation"] !== undefined ? row["installation"] : wire;
  const installation = toInstallation(candidate);
  if (!installation || installation.id !== expectedId) {
    throw new WireShapeError();
  }
  const recordedAuditEvents =
    parseRecordedAuditEvents(wire) ?? parseRecordedAuditEvents(candidate);
  return {
    installation,
    ...(recordedAuditEvents !== undefined ? { recordedAuditEvents } : {}),
  };
}

/** Parse PATCH / assignee-response payloads safely. */
export function parseUpdatedInstallation(
  wire: unknown,
  expectedId: string
): WebhookInstallation {
  return parseUpdatedInstallationWithAudit(wire, expectedId).installation;
}

/**
 * The create/rotate response.
 *
 * `expected` refuses a credential belonging to a different installation/channel/mode.
 */
export function parseRevealedCredential(
  wire: unknown,
  expected?: { channelId?: string; mode?: WebhookMode; installationId?: string }
): RevealedWebhookCredential {
  const row = record(wire);
  const installation = toInstallation(row?.["installation"]);
  const keyId = str(row, "keyId");
  const url = str(row, "url");
  if (!installation || !keyId || !url) throw new WireShapeError();
  if (installation.status === "revoked") throw new WireShapeError();
  if (expected?.channelId && installation.channelId !== expected.channelId) {
    throw new WireShapeError();
  }
  if (expected?.mode && installation.mode !== expected.mode) {
    throw new WireShapeError();
  }
  if (
    expected?.installationId &&
    installation.id !== expected.installationId
  ) {
    throw new WireShapeError();
  }
  const recordedAuditEvents =
    parseRecordedAuditEvents(row) ??
    parseRecordedAuditEvents(row?.["installation"]);
  return {
    installation,
    keyId,
    secret: str(row, "secret"),
    url,
    signatureVersion: str(row, "signatureVersion"),
    algorithm: str(row, "algorithm"),
    overlapSeconds: num(row, "overlapSeconds"),
    ...(recordedAuditEvents !== undefined ? { recordedAuditEvents } : {}),
  };
}

export type AutomationEchoMismatchReason =
  | "assigned_agent_mismatch"
  | "assigned_human_mismatch"
  | "automation_stage_mismatch"
  | "allowed_repos_mismatch"
  | "external_confirm_unrecorded"
  | "pr_confirm_unrecorded";

export interface AutomationEchoRequestExpectation {
  assignedAgentId?: string | null;
  assignedHumanId?: string | null;
  automationStage?: AutomationStage;
  allowedRepoIds?: readonly number[];
  confirmations?: {
    externalExecutionConfirmed?: boolean;
    prStageConfirmed?: boolean;
  };
}

function sameNumberSet(
  left: readonly number[] | undefined,
  right: readonly number[] | undefined
): boolean {
  const a = Array.from(new Set(left ?? [])).sort((x, y) => x - y);
  const b = Array.from(new Set(right ?? [])).sort((x, y) => x - y);
  if (a.length !== b.length) return false;
  return a.every((value, idx) => value === b[idx]);
}

function auditEventCount(
  events: readonly WebhookConfirmationAuditEvent[] | undefined,
  event: WebhookConfirmationAuditEvent
): number {
  if (!events) return 0;
  let count = 0;
  for (const item of events) {
    if (item === event) count += 1;
  }
  return count;
}

/**
 * Verify that the server actually persisted requested automation settings and
 * recorded 1 audit event for each required confirmation (security review High #5).
 */
export function verifySavedWebhookAutomation(params: {
  requested: AutomationEchoRequestExpectation;
  saved: WebhookInstallation;
  recordedAuditEvents?: readonly WebhookConfirmationAuditEvent[];
}): AutomationEchoMismatchReason[] {
  const { requested, saved, recordedAuditEvents } = params;
  const mismatches: AutomationEchoMismatchReason[] = [];

  if (requested.assignedAgentId === null) {
    if (saved.assignedAgentId !== undefined) {
      mismatches.push("assigned_agent_mismatch");
    }
    return mismatches;
  }

  if (!requested.assignedAgentId) {
    return mismatches;
  }

  if (
    !saved.assignedAgentId ||
    saved.assignedAgentId.toLowerCase() !== requested.assignedAgentId.toLowerCase()
  ) {
    mismatches.push("assigned_agent_mismatch");
  }

  if (
    requested.assignedHumanId &&
    (!saved.assignedHumanId ||
      saved.assignedHumanId.toLowerCase() !== requested.assignedHumanId.toLowerCase())
  ) {
    mismatches.push("assigned_human_mismatch");
  }

  if (
    requested.automationStage &&
    saved.automationStage !== requested.automationStage
  ) {
    mismatches.push("automation_stage_mismatch");
  }

  if (requested.automationStage === "pull_request") {
    const requestedRepos = requested.allowedRepoIds ?? [];
    if (
      requestedRepos.length > 0 &&
      !sameNumberSet(requestedRepos, saved.allowedRepoIds)
    ) {
      mismatches.push("allowed_repos_mismatch");
    }
  }

  if (requested.confirmations?.externalExecutionConfirmed) {
    const recordedOnce =
      auditEventCount(recordedAuditEvents, "webhook.execution_site.confirmed") === 1;
    if (saved.executionSiteConfirmedAtMs === undefined || !recordedOnce) {
      mismatches.push("external_confirm_unrecorded");
    }
  }

  if (requested.confirmations?.prStageConfirmed) {
    const recordedOnce =
      auditEventCount(recordedAuditEvents, "webhook.pr_stage.confirmed") === 1;
    if (saved.prStageConfirmedAtMs === undefined || !recordedOnce) {
      mismatches.push("pr_confirm_unrecorded");
    }
  }

  return mismatches;
}

/**
 * The revoke response. `revoked: false` with a 200 is rejected so a live ingress
 * never paints as revoked.
 */
export function parseRevokedInstallation(
  wire: unknown,
  expectedId: string
): WebhookInstallation {
  const row = record(wire);
  const installation = toInstallation(row?.["installation"]);
  if (!installation) throw new WireShapeError();
  if (row?.["revoked"] !== true) throw new WireShapeError();
  if (installation.id !== expectedId) throw new WireShapeError();
  if (installation.status !== "revoked") throw new WireShapeError();
  return installation;
}

const RECEIPT_REJECTIONS = new Set([
  "paused", "body_too_large", "rate_limited", "duplicate", "invalid_payload",
]);

/**
 * Rebuild recent inbound receipt records from `GET .../webhooks/{id}/receipts`.
 * Omits bodies, headers, secrets, tokens, and URLs; capped to 50 newest-first.
 */
export function parseInboundDeliveries(wire: unknown): InboundWebhookDelivery[] {
  const rows = arrayField(wire, "receipts") ?? [];
  const indexed: Array<{ index: number; entry: InboundWebhookDelivery }> = [];
  for (let idx = 0; idx < rows.length; idx += 1) {
    const row = record(rows[idx]);
    if (!row) continue;
    const receivedAtMs = num(row, "receivedAtMs");
    const rawOutcome = str(row, "outcome");
    const bodyBytes = num(row, "bodyBytes");
    const redactedCount = num(row, "redactedCount");
    if (
      receivedAtMs === undefined || !rawOutcome ||
      bodyBytes === undefined || bodyBytes < 0 ||
      redactedCount === undefined || redactedCount < 0
    ) continue;
    const isAcceptedOrTest = rawOutcome === "accepted" || rawOutcome === "test";
    const isRejected = !isAcceptedOrTest && RECEIPT_REJECTIONS.has(rawOutcome);
    if (!isAcceptedOrTest && !isRejected) continue;
    const signalId = str(row, "signalId");
    indexed.push({
      index: idx,
      entry: {
        id: str(row, "id") ?? `receipt-${receivedAtMs}-${idx}`,
        receivedAtMs,
        outcome: isAcceptedOrTest ? rawOutcome : "rejected",
        bodyBytes: Math.floor(bodyBytes),
        redactedCount: Math.floor(redactedCount),
        isTest: rawOutcome === "test",
        ...(isRejected ? { rejectionCode: rawOutcome as InboundWebhookReceiptRejectionCode } : {}),
        ...(signalId ? { signalId } : {}),
      },
    });
  }
  return indexed
    .sort((a, b) =>
      a.entry.receivedAtMs === b.entry.receivedAtMs
        ? a.index - b.index
        : b.entry.receivedAtMs - a.entry.receivedAtMs
    )
    .slice(0, WEBHOOK_DELIVERY_LOG_LIMIT)
    .map(({ entry }) => entry);
}

function isValidServerRequestExample(value: unknown): boolean {
  const ex = record(value);
  const path = str(ex, "path");
  const headers = record(ex?.["headers"]);
  return (
    ex !== null && str(ex, "method") === "POST" && Boolean(path?.trim()) &&
    headers !== null && Object.values(headers).every((v) => typeof v === "string") &&
    record(ex["body"]) !== null
  );
}

/** Parse `WebhookTestResponse` (ADR-0115 amendment 1, ADR-0235 D10) without copying `requestExample` values. */
export function parseTestWebhookSignal(
  wire: unknown,
  expected: { installationId: string; channelId: string }
): TestWebhookSignalResult {
  const row = record(wire);
  if (!row || bool(row, "test") !== true) throw new WireShapeError();
  const installationId = str(row, "installationId");
  const channelId = str(row, "channelId");
  const messageId = str(row, "messageId");
  const seq = num(row, "seq");
  const sameId = (a: string | undefined, b: string): a is string =>
    Boolean(a && b) && a!.trim() === a && a!.toLowerCase() === b.toLowerCase();
  if (
    !sameId(installationId, expected.installationId) ||
    !sameId(channelId, expected.channelId) ||
    !messageId?.trim() ||
    seq === undefined || !Number.isSafeInteger(seq) || seq < 1 ||
    !isValidServerRequestExample(row["requestExample"])
  ) {
    throw new WireShapeError();
  }
  return { installationId, channelId, messageId, seq, test: true, requestExampleSource: "server_example" };
}

// --- authorization, channel eligibility & assignment ------------------------

export type SelectableWebhookChannel = Pick<
  Channel,
  "id" | "kind" | "name" | "archivedAtMs" | "memberIds"
> & {
  workspaceId?: string;
  confidential?: boolean;
};

/**
 * Only human workspace owners and admins may create/manage incoming addresses
 * (ADR-0235 D2, ADR-0229 R79). If `member` or `member.role` is absent on legacy
 * fixtures, defers to server-side 403 enforcement.
 */
export function canManageInboundWebhooks(
  member?: Pick<RosterMember, "kind" | "role" | "status"> | null
): boolean {
  if (!member) return true;
  if (member.kind !== "human") return false;
  if (member.status && member.status !== "active") return false;
  if (member.role === undefined) return true;
  return member.role === "owner" || member.role === "admin";
}

export interface SelectableWebhookChannelOptions {
  workspaceId?: string;
  /** Active workspace roster `channelIds` for the current viewer (`routes/roster.rs`). */
  viewerChannelIds?: readonly string[];
}

/**
 * Eligible destination channel for an incoming address (ADR-0115 amendment 1,
 * ADR-0235 D2 & invariant 11):
 * - Non-archived public or private channel in the same workspace only (accepts legacy `"channel"` alias)
 * - Strictly 0 DMs, 0 group DMs, 0 confidential channels (with or without agent)
 * - Private channels require verified membership from `viewerChannelIds` (real server `channels`
 *   sends `memberIds: []` for non-DM channels, so an empty `memberIds` array never grants membership
 *   and never overrides roster `viewerChannelIds`).
 */
export function isSelectableWebhookChannel(
  channel: SelectableWebhookChannel,
  memberId?: string,
  options?: SelectableWebhookChannelOptions
): boolean {
  if (channel.archivedAtMs !== undefined) return false;
  if (channel.confidential === true) return false;
  if (
    options?.workspaceId &&
    channel.workspaceId &&
    channel.workspaceId.toLowerCase() !== options.workspaceId.toLowerCase()
  ) {
    return false;
  }
  const rawKind = channel.kind as string;
  if (rawKind === "public" || rawKind === "channel") return true;
  if (rawKind === "private") {
    if (Array.isArray(options?.viewerChannelIds)) {
      const target = channel.id.toLowerCase();
      return options.viewerChannelIds.some((id) => id.toLowerCase() === target);
    }
    if (memberId && Array.isArray(channel.memberIds) && channel.memberIds.length > 0) {
      const me = memberId.toLowerCase();
      return channel.memberIds.some((id) => id.toLowerCase() === me);
    }
    return false;
  }
  return false;
}

export type WebhookRosterCandidate = Pick<
  RosterMember,
  "id" | "kind" | "status" | "displayName" | "handle" | "role" | "channelIds" | "capabilities"
> & {
  workspaceId?: string;
  executionPlace?: string;
  authLocation?: string;
  brain?: string;
  ownerHumanId?: string;
  owner?: { id: string; displayName: string };
  paused?: boolean;
  toolRestricted?: boolean;
  approvedChannelIds?: readonly string[];
};

export interface WebhookHostedConnectionApproval {
  agentMemberId: string;
  status: string;
  approvedChannelIds: readonly string[];
}

export interface ChannelEligibilityOptions {
  workspaceId?: string;
  hostedConnections?: readonly WebhookHostedConnectionApproval[];
}

function isMemberOfChannel(
  member: Pick<WebhookRosterCandidate, "id" | "workspaceId" | "channelIds">,
  channelId: string,
  workspaceId?: string
): boolean {
  if (!channelId) return false;
  if (
    workspaceId &&
    member.workspaceId &&
    member.workspaceId.toLowerCase() !== workspaceId.toLowerCase()
  ) {
    return false;
  }
  if (!Array.isArray(member.channelIds) || member.channelIds.length === 0) {
    return false;
  }
  const target = channelId.toLowerCase();
  return member.channelIds.some((id) => id.toLowerCase() === target);
}

function isExternalConnectionCandidate(
  member: Pick<WebhookRosterCandidate, "executionPlace" | "brain">
): boolean {
  const place = (member.executionPlace ?? "").trim().toLowerCase();
  const brain = (member.brain ?? "").trim().toLowerCase();
  return place === "external_connection" || brain === "external";
}

function hasApprovedExternalChannel(
  member: Pick<WebhookRosterCandidate, "id" | "executionPlace" | "brain" | "approvedChannelIds">,
  channelId: string,
  hostedConnections?: readonly WebhookHostedConnectionApproval[]
): boolean {
  const target = channelId.toLowerCase();
  const mid = member.id.toLowerCase();
  if (hostedConnections !== undefined) {
    const matching = hostedConnections.filter(
      (conn) => conn.agentMemberId.toLowerCase() === mid
    );
    if (matching.length > 0) {
      return matching.some(
        (conn) =>
          conn.status === "active" &&
          conn.approvedChannelIds.some((id) => id.toLowerCase() === target)
      );
    }
  }
  if (member.approvedChannelIds !== undefined) {
    return member.approvedChannelIds.some((id) => id.toLowerCase() === target);
  }
  return !isExternalConnectionCandidate(member);
}

/**
 * Active same-workspace agents who are members of the chosen signal channel
 * (and, for external connections, have that channel in `approvedChannelIds`).
 * Never uses `channel.memberIds` because non-DM channels always return `[]`.
 */
export function eligibleAgentsForChannel(
  members: readonly WebhookRosterCandidate[],
  channelId: string,
  options?: ChannelEligibilityOptions
): WebhookRosterCandidate[] {
  if (!channelId) return [];
  return members.filter(
    (m) =>
      m.kind === "agent" &&
      m.status === "active" &&
      isMemberOfChannel(m, channelId, options?.workspaceId) &&
      hasApprovedExternalChannel(m, channelId, options?.hostedConnections)
  );
}

/**
 * Active same-workspace non-guest humans in the chosen signal channel (ADR-0235 D2).
 * Never uses `channel.memberIds` because non-DM channels always return `[]`.
 */
export function eligibleHumansForChannel(
  members: readonly WebhookRosterCandidate[],
  channelId: string,
  options?: Pick<ChannelEligibilityOptions, "workspaceId">
): WebhookRosterCandidate[] {
  if (!channelId) return [];
  return members.filter(
    (m) =>
      m.kind === "human" &&
      m.status === "active" &&
      m.role !== "guest" &&
      isMemberOfChannel(m, channelId, options?.workspaceId)
  );
}

export interface ResolvedAssigneeHuman {
  humanId: string;
  displayName: string;
  source: "explicit" | "agent_owner" | "admin_fallback";
  needsAcceptance: boolean;
  temporaryAdminId?: string;
}

/**
 * Assignee human fallback chain (ADR-0235 D2 · O4):
 * 1. Explicit active non-guest channel member -> that person (needs their own acceptance if not self).
 * 2. Blank -> assigned agent's owner if active non-guest member of signal channel (needs owner acceptance if not self).
 * 3. Otherwise -> creating/current admin (implicit acceptance).
 */
export function resolveAssigneeHuman(params: {
  selectedHumanId?: string;
  assignedAgent?: WebhookRosterCandidate | null;
  eligibleHumans: readonly WebhookRosterCandidate[];
  actorMemberId: string;
  actorDisplayName?: string;
}): ResolvedAssigneeHuman {
  const { selectedHumanId, assignedAgent, eligibleHumans, actorMemberId, actorDisplayName } = params;
  const actorLower = actorMemberId.toLowerCase();
  const findEligible = (id: string | undefined) => {
    if (!id) return undefined;
    const key = id.toLowerCase();
    return eligibleHumans.find((h) => h.id.toLowerCase() === key);
  };

  const explicit = findEligible(selectedHumanId);
  if (explicit) {
    const isSelf = explicit.id.toLowerCase() === actorLower;
    return {
      humanId: explicit.id,
      displayName: explicit.displayName,
      source: "explicit",
      needsAcceptance: !isSelf,
      ...(isSelf ? {} : { temporaryAdminId: actorMemberId }),
    };
  }

  const ownerId = assignedAgent?.ownerHumanId ?? assignedAgent?.owner?.id;
  const owner = findEligible(ownerId);
  if (owner) {
    const isSelf = owner.id.toLowerCase() === actorLower;
    return {
      humanId: owner.id,
      displayName: owner.displayName,
      source: "agent_owner",
      needsAcceptance: !isSelf,
      ...(isSelf ? {} : { temporaryAdminId: actorMemberId }),
    };
  }

  const actorRow = findEligible(actorMemberId);
  return {
    humanId: actorMemberId,
    displayName: actorRow?.displayName ?? actorDisplayName ?? actorMemberId,
    source: "admin_fallback",
    needsAcceptance: false,
  };
}

/**
 * Only the nominated human themselves may accept or decline assignment.
 * Admin proxy acceptance is strictly forbidden (ADR-0235 D2, ADR-0229 R81).
 */
export function canAcceptWebhookAssignment(
  installation: Pick<WebhookInstallation, "assignedHumanId" | "assignedHumanStatus" | "status">,
  viewerMemberId: string
): boolean {
  if (installation.status === "revoked") return false;
  if (installation.assignedHumanStatus !== "pending") return false;
  if (!installation.assignedHumanId || !viewerMemberId) return false;
  return installation.assignedHumanId.toLowerCase() === viewerMemberId.toLowerCase();
}

// --- execution risk, confirmations & PR guards ------------------------------

/**
 * Classify an assigned agent's execution boundary using the real server
 * `AgentExecutionPlace` values (`server-rust/crates/momo-agent/src/classification.rs`,
 * ADR-0235 D2 · D7 · Risk 6):
 * - `external_host`: `local_machine` or `external_connection` (payload leaves oort) -> requires external execution confirmation.
 * - `same_server_tool_unrestricted`: `same_server` (co-hosted Hermes unless `toolRestricted === true`), or `shared_runner`/`dedicated_runner` with `toolRestricted === false` / `authLocation === "hermes"` -> shows tool caution ONLY (no external-egress warning or external confirm).
 * - `server_controlled`: `shared_runner` or `dedicated_runner` where oort narrows tools per request -> neither warning.
 * - `unknown`: missing or unrecognized `executionPlace` -> fail-closed; saving MUST be blocked.
 */
export function classifyAgentExecutionRisk(
  agent?: Partial<
    Pick<
      WebhookRosterCandidate,
      "brain" | "executionPlace" | "authLocation" | "toolRestricted" | "capabilities"
    >
  > | null
): AgentExecutionRisk {
  if (!agent) return "unknown";
  const place = (agent.executionPlace ?? "").trim().toLowerCase();
  const brain = (agent.brain ?? "").trim().toLowerCase();
  const authLocation = (agent.authLocation ?? "").trim().toLowerCase();

  if (place === "local_machine" || place === "external_connection") {
    return "external_host";
  }

  if (place === "same_server") {
    if (brain === "external") return "external_host";
    if (agent.toolRestricted === true) return "server_controlled";
    return "same_server_tool_unrestricted";
  }

  if (place === "shared_runner" || place === "dedicated_runner") {
    if (brain === "external") return "external_host";
    if (
      agent.toolRestricted === false ||
      authLocation === "hermes" ||
      agent.capabilities?.includes("unrestricted_tools")
    ) {
      return "same_server_tool_unrestricted";
    }
    return "server_controlled";
  }

  return "unknown";
}

/** Fail-closed check: only agents with a verified server execution place may be saved. */
export function isExecutionRiskVerifiable(
  agent?: Partial<
    Pick<
      WebhookRosterCandidate,
      "brain" | "executionPlace" | "authLocation" | "toolRestricted" | "capabilities"
    >
  > | null
): boolean {
  return classifyAgentExecutionRisk(agent) !== "unknown";
}

/** True when `nextRepoIds` introduces any repository not previously in the allowlist. */
export function hasExpandedAllowedRepos(
  previousRepoIds: readonly number[] | undefined,
  nextRepoIds: readonly number[]
): boolean {
  const prev = new Set(previousRepoIds ?? []);
  return nextRepoIds.some((id) => !prev.has(id));
}

export interface RequiredConfirmations {
  needsExternalConfirm: boolean;
  needsPrConfirm: boolean;
}

/**
 * Separate S7 confirmation checks:
 * 1. External execution site confirmation (only for `external_host`, NOT `same_server_tool_unrestricted`).
 * 2. Up-to-PR confirmation when `automationStage === "pull_request"` and either not yet confirmed
 *    OR the allowed repository list is newly registered / expanded (ADR-0235 D2 · S1).
 */
export function requiredConfirmationsForSave(params: {
  assignedAgent?: WebhookRosterCandidate | null;
  automationStage: AutomationStage;
  alreadyConfirmedExternal?: boolean;
  alreadyConfirmedPr?: boolean;
  previousAllowedRepoIds?: readonly number[];
  allowedRepoIds?: readonly number[];
}): RequiredConfirmations {
  const {
    assignedAgent,
    automationStage,
    alreadyConfirmedExternal,
    alreadyConfirmedPr,
    previousAllowedRepoIds,
    allowedRepoIds,
  } = params;
  if (!assignedAgent) {
    return { needsExternalConfirm: false, needsPrConfirm: false };
  }
  const risk = classifyAgentExecutionRisk(assignedAgent);
  const expanded =
    allowedRepoIds !== undefined &&
    hasExpandedAllowedRepos(previousAllowedRepoIds, allowedRepoIds);
  return {
    needsExternalConfirm: risk === "external_host" && !alreadyConfirmedExternal,
    needsPrConfirm:
      automationStage === "pull_request" && (!alreadyConfirmedPr || expanded),
  };
}

/** 1 distinct audit event per confirmation type; 0 events on cancel. */
export function buildConfirmationAuditEvents(params: {
  confirmedExternal: boolean;
  confirmedPr: boolean;
}): WebhookConfirmationAuditEvent[] {
  const events: WebhookConfirmationAuditEvent[] = [];
  if (params.confirmedExternal) {
    events.push("webhook.execution_site.confirmed");
  }
  if (params.confirmedPr) {
    events.push("webhook.pr_stage.confirmed");
  }
  return events;
}

export interface PrRepoCandidate {
  repoId: number;
  fullName: string;
  private: boolean;
  installationId?: number;
  /** Per-installation GitHub write grant (`InstallationDto.writePermissionsAccepted`). */
  writePermissionsAccepted?: boolean;
  branchProtectionVerified?: boolean;
}

export interface PrStageReadiness {
  writePermissionApproved: boolean;
  allSelectedReposProtected: boolean;
  hasSelectedRepos: boolean;
  missingRepoIds: number[];
  canEnablePrStage: boolean;
}

export function evaluatePrStageReadiness(params: {
  selectedRepoIds: readonly number[];
  repos: readonly PrRepoCandidate[];
  /** Legacy fallback only when `repo.writePermissionsAccepted` is omitted; never overrides `false`. */
  writePermissionApproved?: boolean;
}): PrStageReadiness {
  const { selectedRepoIds, repos, writePermissionApproved } = params;
  const uniqueIds = Array.from(new Set(selectedRepoIds));
  const byId = new Map(repos.map((r) => [r.repoId, r]));
  const missingRepoIds = uniqueIds.filter((id) => !byId.has(id));
  const selected = uniqueIds
    .map((id) => byId.get(id))
    .filter((r): r is PrRepoCandidate => r !== undefined);
  const hasSelectedRepos = uniqueIds.length > 0;
  const noMissing = missingRepoIds.length === 0;
  const allWriteApproved =
    hasSelectedRepos &&
    noMissing &&
    selected.every((r) =>
      r.writePermissionsAccepted !== undefined
        ? r.writePermissionsAccepted === true
        : writePermissionApproved === true
    );
  const allSelectedReposProtected =
    hasSelectedRepos &&
    noMissing &&
    selected.every((r) => r.branchProtectionVerified === true);
  return {
    writePermissionApproved: allWriteApproved,
    allSelectedReposProtected,
    hasSelectedRepos,
    missingRepoIds,
    canEnablePrStage:
      hasSelectedRepos &&
      noMissing &&
      allWriteApproved &&
      allSelectedReposProtected,
  };
}

/** Default stage when choosing an agent: `open_work` without repos, `notify_only` without agent. */
export function defaultAutomationStage(
  hasAgent: boolean,
  allowedRepoCount: number
): AutomationStage {
  if (!hasAgent) return "notify_only";
  return allowedRepoCount > 0 ? "open_work" : "open_work";
}

/** Normalize user-entered excluded paths while keeping `.github/**` server-locked. */
export function normalizeExcludedPaths(raw: string): string[] {
  const seen = new Set<string>(SERVER_LOCKED_EXCLUDED_PATHS.map((p) => p.toLowerCase()));
  const out: string[] = [];
  for (const token of raw.split(/[\n,]+/)) {
    const trimmed = token.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
  }
  return out;
}

export function effectiveExcludedPaths(customPaths: readonly string[]): string[] {
  const normalized = normalizeExcludedPaths(customPaths.join("\n"));
  return [...SERVER_LOCKED_EXCLUDED_PATHS, ...normalized];
}

// --- label ------------------------------------------------------------------

export type WebhookLabelIssue = "empty" | "tooLong" | "controlCharacter";

export function normalizeWebhookLabel(raw: string): string {
  return raw.trim();
}

/**
 * Same bounds the server documents (1..80) plus the control-character rule,
 * checked before a round trip.
 */
export function webhookLabelIssue(raw: string): WebhookLabelIssue | null {
  const label = normalizeWebhookLabel(raw);
  if (label.length === 0) return "empty";
  if (label.length > WEBHOOK_LABEL_MAX) return "tooLong";
  for (const character of label) {
    const code = character.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) return "controlCharacter";
  }
  return null;
}

export function webhookLabelIssueMessage(issue: WebhookLabelIssue): string {
  switch (issue) {
    case "empty":
      return "이름을 입력하세요. 목록에서 이 주소를 구별하는 유일한 값이에요.";
    case "tooLong":
      return `이름은 ${WEBHOOK_LABEL_MAX}자까지 쓸 수 있어요.`;
    case "controlCharacter":
      return "이름에 제어 문자를 쓸 수 없어요. 붙여넣은 값이라면 줄바꿈이 섞였는지 확인하세요.";
  }
}

export function formatWebhookLabelIssue(
  formatMessage: MessageService["formatMessage"],
  issue: WebhookLabelIssue
): string {
  switch (issue) {
    case "empty":
      return formatMessage("inboundWebhooks.form.labelEmpty");
    case "tooLong":
      return formatMessage("inboundWebhooks.form.labelTooLong", {
        max: String(WEBHOOK_LABEL_MAX),
      });
    case "controlCharacter":
      return formatMessage("inboundWebhooks.form.labelControlChar");
  }
}

// --- mode -------------------------------------------------------------------

export interface WebhookModeChoice {
  id: WebhookMode;
  label: string;
  detail: string;
}

export const WEBHOOK_MODES: readonly WebhookModeChoice[] = [
  {
    id: "native",
    label: "oort 서명",
    detail:
      "HMAC-SHA256 서명 비밀을 한 번만 보여줘요. 수신 URL은 목록에서 다시 복사할 수 있어요.",
  },
  {
    id: "slack_compatible",
    label: "Slack 호환",
    detail:
      "URL 자체가 비밀값이에요. 지금 한 번만 보이고 목록에서 다시 볼 수 없어요.",
  },
];

export const WEBHOOK_MODE_IDS: readonly WebhookMode[] = [
  "native",
  "slack_compatible",
  "raw_json",
];

export function webhookModeChoices(
  formatMessage: MessageService["formatMessage"]
): WebhookModeChoice[] {
  return [
    {
      id: "native",
      label: formatMessage("inboundWebhooks.form.modeNativeLabel"),
      detail: formatMessage("inboundWebhooks.form.modeNativeDetail"),
    },
    {
      id: "slack_compatible",
      label: formatMessage("inboundWebhooks.form.modeSlackLabel"),
      detail: formatMessage("inboundWebhooks.form.modeSlackDetail"),
    },
    {
      id: "raw_json",
      label: formatMessage("inboundWebhooks.form.modeRawJsonLabel"),
      detail: formatMessage("inboundWebhooks.form.modeRawJsonDetail"),
    },
  ];
}

export function webhookModeName(mode: WebhookMode): string {
  return WEBHOOK_MODES.find((choice) => choice.id === mode)?.label ?? mode;
}

export function formatWebhookModeName(
  formatMessage: MessageService["formatMessage"],
  mode: WebhookMode
): string {
  switch (mode) {
    case "native":
      return formatMessage("inboundWebhooks.form.modeNativeLabel");
    case "slack_compatible":
      return formatMessage("inboundWebhooks.form.modeSlackLabel");
    case "raw_json":
      return formatMessage("inboundWebhooks.form.modeRawJsonLabel");
  }
}

export function formatSignalType(
  formatMessage: MessageService["formatMessage"],
  type: SignalType
): string {
  switch (type) {
    case "feedback":
      return formatMessage("inboundWebhooks.form.signalTypeFeedback");
    case "support":
      return formatMessage("inboundWebhooks.form.signalTypeSupport");
    case "alert":
      return formatMessage("inboundWebhooks.form.signalTypeAlert");
    case "other":
      return formatMessage("inboundWebhooks.form.signalTypeOther");
  }
}

export function formatSignalSeverity(
  formatMessage: MessageService["formatMessage"],
  severity: SignalSeverity
): string {
  switch (severity) {
    case "info":
      return formatMessage("inboundWebhooks.form.severityInfo");
    case "normal":
      return formatMessage("inboundWebhooks.form.severityNormal");
    case "urgent":
      return formatMessage("inboundWebhooks.form.severityUrgent");
  }
}

export function formatAutomationStage(
  formatMessage: MessageService["formatMessage"],
  stage: AutomationStage
): string {
  switch (stage) {
    case "notify_only":
      return formatMessage("inboundWebhooks.form.stageNotifyLabel");
    case "open_work":
      return formatMessage("inboundWebhooks.form.stageOpenWorkLabel");
    case "pull_request":
      return formatMessage("inboundWebhooks.form.stagePrLabel");
  }
}

export function automationStageChoices(
  formatMessage: MessageService["formatMessage"]
): Array<{ id: AutomationStage; label: string; detail: string }> {
  return [
    {
      id: "notify_only",
      label: formatMessage("inboundWebhooks.form.stageNotifyLabel"),
      detail: formatMessage("inboundWebhooks.form.stageNotifyDetail"),
    },
    {
      id: "open_work",
      label: formatMessage("inboundWebhooks.form.stageOpenWorkLabel"),
      detail: formatMessage("inboundWebhooks.form.stageOpenWorkDetail"),
    },
    {
      id: "pull_request",
      label: formatMessage("inboundWebhooks.form.stagePrLabel"),
      detail: formatMessage("inboundWebhooks.form.stagePrDetail"),
    },
  ];
}

export function webhookStatusChip(status: WebhookStatus): {
  tone: "ok" | "warn" | "muted";
  label: string;
} {
  if (status === "active") return { tone: "ok", label: "활성" };
  return { tone: status === "paused" ? "warn" : "muted", label: "폐기됨" };
}

export function formatWebhookStatusChip(
  formatMessage: MessageService["formatMessage"],
  status: WebhookStatus
): { tone: "ok" | "warn" | "muted"; label: string } {
  if (status === "active") {
    return { tone: "ok", label: formatMessage("inboundWebhooks.row.statusActive") };
  }
  if (status === "paused") {
    return { tone: "warn", label: formatMessage("inboundWebhooks.row.statusPaused") };
  }
  return { tone: "muted", label: formatMessage("inboundWebhooks.row.statusRevoked") };
}

export function formatAutomationPausedReason(
  formatMessage: MessageService["formatMessage"],
  reason?: AutomationPausedReason
): string {
  switch (reason) {
    case "consecutive_failures":
      return formatMessage("inboundWebhooks.row.pauseReasonFailures");
    case "pr_gate_rejections":
      return formatMessage("inboundWebhooks.row.pauseReasonPrReject");
    case "assignee_ineligible":
      return formatMessage("inboundWebhooks.row.pauseReasonIneligible");
    case "assignee_declined":
      return formatMessage("inboundWebhooks.row.pauseReasonDeclined");
    case "workspace_switch":
      return formatMessage("inboundWebhooks.row.pauseReasonSwitch");
    default:
      return formatMessage("inboundWebhooks.row.pauseReasonManual");
  }
}

export function formatDeliveryRejectionCode(
  formatMessage: MessageService["formatMessage"],
  code?: string
): string {
  switch (code) {
    case "paused":
    case "ingress_paused":
      return formatMessage("inboundWebhooks.row.rejectPaused");
    case "body_too_large":
    case "payload_too_large":
    case "413":
      return formatMessage("inboundWebhooks.row.rejectTooLarge");
    case "invalid_payload":
    case "invalid_json":
    case "malformed_json":
      return formatMessage("inboundWebhooks.row.rejectInvalidJson");
    case "depth_exceeded":
    case "keys_exceeded":
    case "array_exceeded":
    case "shape_exceeded":
      return formatMessage("inboundWebhooks.row.rejectShapeExceeded");
    case "rate_limited":
    case "429":
      return formatMessage("inboundWebhooks.row.rejectRateLimited");
    case "duplicate":
      return formatMessage("inboundWebhooks.row.rejectDuplicate");
    case "mode_disabled":
      return formatMessage("inboundWebhooks.row.rejectModeDisabled");
    default:
      return formatMessage("inboundWebhooks.row.rejectUnknown", {
        code: code ?? "unknown",
      });
  }
}

export function webhookCreatedLabel(createdAtMs: number): string {
  return `${formatDay(createdAtMs)} 생성`;
}

export function webhookRevokedLabel(updatedAtMs: number): string {
  return `${formatDay(updatedAtMs)} 폐기`;
}

export function formatWebhookDateLabel(
  formatMessage: MessageService["formatMessage"],
  installation: Pick<WebhookInstallation, "status" | "createdAtMs" | "updatedAtMs">
): string {
  return installation.status === "revoked"
    ? formatMessage("inboundWebhooks.row.revokedDate", {
        date: formatDay(installation.updatedAtMs),
      })
    : formatMessage("inboundWebhooks.row.createdDate", {
        date: formatDay(installation.createdAtMs),
      });
}

// --- receive URL ------------------------------------------------------------

/** The documented native ingress path. URL-secret paths come from the server once. */
export function nativeReceivePath(
  workspaceId: string,
  installationId: string
): string {
  return `/v1/webhooks/${encodeURIComponent(workspaceId)}/${encodeURIComponent(
    installationId
  )}`;
}

/**
 * Resolve a server-supplied ingress PATH against this deployment's own base.
 * Refuses cross-origin, protocol-relative, userinfo, query, and fragment URLs.
 */
export function resolveReceiveUrl(path: string, baseUrl: string): string | null {
  if (!path.startsWith("/") || path.startsWith("//")) return null;
  let base: URL;
  let resolved: URL;
  try {
    base = new URL(baseUrl);
    resolved = new URL(path, base);
  } catch {
    return null;
  }
  if (resolved.origin !== base.origin) return null;
  if (resolved.username !== "" || resolved.password !== "") return null;
  if (resolved.search !== "" || resolved.hash !== "") return null;
  return resolved.toString();
}

/**
 * The copyable receive URL for a LIST row, which exists ONLY in native mode
 * while active. Both `slack_compatible` and `raw_json` store the secret inside
 * the URL and are never recoverable from the list.
 */
export function installationReceiveUrl(
  installation: WebhookInstallation,
  workspaceId: string,
  baseUrl: string
): string | null {
  if (installation.mode !== "native") return null;
  if (installation.status !== "active") return null;
  return resolveReceiveUrl(
    nativeReceivePath(workspaceId, installation.id),
    baseUrl
  );
}

/** Sender request example without embedding any real secret. */
export function buildWebhookRequestSnippet(
  mode: WebhookMode,
  addressUrl: string | null
): string {
  const target = addressUrl ?? "https://oort.example/hooks/<ONE_TIME_TOKEN>";
  if (mode === "native") {
    return [
      `curl -X POST "${target}" \\`,
      '  -H "Content-Type: application/json" \\',
      '  -H "X-Oort-Key-Id: <KEY_ID>" \\',
      '  -H "X-Oort-Timestamp: <UNIX_SECONDS>" \\',
      '  -H "X-Oort-Signature: v1=<HMAC_SHA256_HEX>" \\',
      '  -d \'{"text":"Deployment finished","event_type":"deploy"}\'',
    ].join("\n");
  }
  if (mode === "slack_compatible") {
    return [
      `curl -X POST "${target}" \\`,
      '  -H "Content-Type: application/json" \\',
      '  -d \'{"text":"Service alert from monitoring"}\'',
    ].join("\n");
  }
  return [
    `curl -X POST "${target}" \\`,
    '  -H "Content-Type: application/json" \\',
    '  -d \'{"title":"QA feedback","ticket":{"id":"QA-42"},"body":"Button clipped at 400px"}\'',
  ].join("\n");
}

// --- failures ---------------------------------------------------------------

export type WebhookAction =
  | "list"
  | "create"
  | "rotate"
  | "revoke"
  | "update"
  | "test"
  | "deliveries"
  | "assignee";

function actionPrefix(action: WebhookAction): string {
  switch (action) {
    case "list":
    case "deliveries":
      return "들어오는 주소 목록을 불러오지 못했어요.";
    case "create":
    case "update":
    case "test":
    case "assignee":
      return "주소를 만들지 못했어요.";
    case "rotate":
      return "비밀값을 회전하지 못했어요.";
    case "revoke":
      return "주소를 폐기하지 못했어요.";
  }
}

function localizedActionPrefix(
  formatMessage: MessageService["formatMessage"],
  action: WebhookAction
): string {
  switch (action) {
    case "list":
      return formatMessage("inboundWebhooks.error.list");
    case "create":
      return formatMessage("inboundWebhooks.error.create");
    case "rotate":
      return formatMessage("inboundWebhooks.error.rotate");
    case "revoke":
      return formatMessage("inboundWebhooks.error.revoke");
    case "update":
      return formatMessage("inboundWebhooks.error.update");
    case "test":
      return formatMessage("inboundWebhooks.error.test");
    case "deliveries":
      return formatMessage("inboundWebhooks.error.deliveries");
    case "assignee":
      return formatMessage("inboundWebhooks.error.assignee");
  }
}

function statusAdvice(action: WebhookAction, status: number): string {
  switch (status) {
    case 400:
      return action === "rotate"
        ? "겹침 시간이 서버가 허용하는 범위를 벗어났어요."
        : "채널, 수신 방식, 이름 중 하나를 서버가 거절했어요. 값을 확인하고 다시 시도하세요.";
    case 401:
      return "로그인 세션이 만료되었어요. 다시 로그인한 뒤 시도하세요.";
    case 403:
      return "이 워크스페이스의 들어오는 주소는 소유자나 관리자만 관리할 수 있어요. 관리자에게 요청하세요.";
    case 404:
      return action === "create"
        ? "고른 채널을 서버에서 찾지 못했어요. 목록을 다시 불러온 뒤 다른 채널을 고르세요."
        : "이 주소가 서버에 없어요. 목록을 다시 불러오세요.";
    case 409:
      return "이미 폐기된 주소예요. 목록을 다시 불러오세요.";
    case 429:
      return "요청이 너무 잦아요. 잠시 뒤에 다시 시도하세요.";
    default:
      return "잠시 뒤에 다시 시도하세요.";
  }
}

function localizedStatusAdvice(
  formatMessage: MessageService["formatMessage"],
  action: WebhookAction,
  status: number
): string {
  switch (status) {
    case 400:
      return action === "rotate"
        ? formatMessage("inboundWebhooks.error.status400Rotate")
        : formatMessage("inboundWebhooks.error.status400");
    case 401:
      return formatMessage("inboundWebhooks.error.status401");
    case 403:
      return formatMessage("inboundWebhooks.error.status403");
    case 404:
      return action === "create"
        ? formatMessage("inboundWebhooks.error.status404Create")
        : formatMessage("inboundWebhooks.error.status404Row");
    case 409:
      return formatMessage("inboundWebhooks.error.status409");
    case 429:
      return formatMessage("inboundWebhooks.error.status429");
    default:
      return formatMessage("inboundWebhooks.error.statusGeneric");
  }
}

/**
 * Legacy Korean-keyed error message (kept for existing core tests).
 * Never echoes wire error text.
 */
export function webhookFailureMessage(
  formatMessage: MessageService["formatMessage"],
  action: WebhookAction,
  error: unknown
): string {
  const prefix = actionPrefix(action);
  if (error instanceof NetworkError) {
    return `${prefix} ${networkErrorMessage(formatMessage, error)}`;
  }
  if (error instanceof ApiError) {
    return `${prefix} ${statusAdvice(action, error.status)}`;
  }
  if (error instanceof WireShapeError) {
    return `${prefix} 서버 응답을 확인하지 못했어요. 목록을 다시 불러오세요.`;
  }
  return `${prefix} 잠시 뒤에 다시 시도하세요.`;
}

/** Localized 7-locale failure message that never echoes wire error text. */
export function formatWebhookFailureMessage(
  formatMessage: MessageService["formatMessage"],
  action: WebhookAction,
  error: unknown
): string {
  const prefix = localizedActionPrefix(formatMessage, action);
  const detail =
    error instanceof NetworkError
      ? networkErrorMessage(formatMessage, error)
      : error instanceof ApiError
        ? localizedStatusAdvice(formatMessage, action, error.status)
        : error instanceof WireShapeError
          ? formatMessage("inboundWebhooks.error.wireShape")
          : formatMessage("inboundWebhooks.error.statusGeneric");
  return [prefix, detail].join(" ");
}

/** A 403 on the list is the server saying who may manage webhooks, not an error. */
export function isWebhookOperatorDenied(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

// --- reveal panel copy ------------------------------------------------------

export function revealHeadline(mode: WebhookMode): string {
  return mode === "native"
    ? "지금 서명 비밀을 저장하세요."
    : "지금 수신 URL을 저장하세요.";
}

export function formatRevealHeadline(
  formatMessage: MessageService["formatMessage"],
  mode: WebhookMode
): string {
  return mode === "native"
    ? formatMessage("inboundWebhooks.reveal.headlineNative")
    : formatMessage("inboundWebhooks.reveal.headlineUrlSecret");
}

export function revealWarning(mode: WebhookMode): string {
  return mode === "native"
    ? "이 화면을 벗어나면 서명 비밀을 다시 볼 수 없어요. 서버는 원문을 보관하지 않아요."
    : "이 화면을 벗어나면 이 수신 URL을 다시 볼 수 없어요. URL 자체가 비밀값이에요.";
}

export function formatRevealWarning(
  formatMessage: MessageService["formatMessage"],
  mode: WebhookMode
): string {
  return mode === "native"
    ? formatMessage("inboundWebhooks.reveal.warningNative")
    : formatMessage("inboundWebhooks.reveal.warningUrlSecret");
}

export interface WebhookDetailRow {
  key: string;
  value: string;
}

/**
 * The signature metadata shown beside a freshly issued credential.
 * Carries neither `secret` nor `url`.
 */
export function revealDetailRows(
  credential: RevealedWebhookCredential
): WebhookDetailRow[] {
  const rows: WebhookDetailRow[] = [{ key: "키 ID", value: credential.keyId }];
  if (credential.algorithm) {
    rows.push({ key: "알고리즘", value: credential.algorithm });
  }
  if (credential.signatureVersion) {
    rows.push({ key: "서명 버전", value: credential.signatureVersion });
  }
  if (credential.overlapSeconds !== undefined) {
    rows.push({
      key: "이전 비밀값",
      value: overlapExpiryLabel(credential.overlapSeconds),
    });
  }
  return rows;
}

export function formatRevealDetailRows(
  formatMessage: MessageService["formatMessage"],
  credential: RevealedWebhookCredential
): WebhookDetailRow[] {
  const rows: WebhookDetailRow[] = [
    { key: formatMessage("inboundWebhooks.reveal.keyIdLabel"), value: credential.keyId },
  ];
  if (credential.algorithm) {
    rows.push({
      key: formatMessage("inboundWebhooks.reveal.algorithmLabel"),
      value: credential.algorithm,
    });
  }
  if (credential.signatureVersion) {
    rows.push({
      key: formatMessage("inboundWebhooks.reveal.signatureVersionLabel"),
      value: credential.signatureVersion,
    });
  }
  if (credential.overlapSeconds !== undefined) {
    rows.push({
      key: formatMessage("inboundWebhooks.reveal.previousCredentialLabel"),
      value: formatOverlapExpiry(formatMessage, credential.overlapSeconds),
    });
  }
  return rows;
}

export function overlapExpiryLabel(seconds: number): string {
  if (seconds <= 0) return "즉시 만료";
  const hours = Math.round(seconds / 3600);
  if (hours >= 1) return `${hours}시간 뒤 만료`;
  return `${Math.max(1, Math.round(seconds / 60))}분 뒤 만료`;
}

export function formatOverlapExpiry(
  formatMessage: MessageService["formatMessage"],
  seconds: number
): string {
  if (seconds <= 0) return formatMessage("inboundWebhooks.reveal.expiryImmediate");
  const hours = Math.round(seconds / 3600);
  if (hours >= 1) return formatMessage("inboundWebhooks.reveal.expiryHours", { hours });
  return formatMessage("inboundWebhooks.reveal.expiryMinutes", {
    minutes: Math.max(1, Math.round(seconds / 60)),
  });
}

export function rotateConfirmQuestion(
  label: string,
  overlapSeconds: number = WEBHOOK_ROTATE_OVERLAP_SECONDS
): string {
  return `${label}의 비밀값을 회전하면 새 값이 한 번만 표시되고, 이전 값은 ${overlapExpiryLabel(
    overlapSeconds
  )}돼요. 회전할까요?`;
}

export function revokeConfirmQuestion(label: string): string {
  return `${label}의 모든 비밀값이 즉시 무효화되고 되돌릴 수 없어요. 폐기할까요?`;
}

export const UNRESOLVABLE_RECEIVE_URL_NOTICE =
  "서버가 이 서버 주소로 해석되는 수신 URL을 주지 않았어요. 이 주소를 폐기하고 다시 만드세요.";

export const SLACK_URL_RECOVERY_HINT =
  "Slack 호환 수신 URL은 서버에 저장되지 않아요. 새 URL이 필요하면 비밀값을 회전하세요.";

// --- delivery failures & notes ----------------------------------------------

export const WEBHOOK_DELIVERY_RECORD_NOTE =
  "받은 전송은 채널의 메시지로 남아요. 거절된 전송은 보낸 쪽에 코드로만 돌아가고, 이 화면에는 기록이 남지 않아요.";

export const WEBHOOK_INGRESS_NOTES_LABEL =
  "들어오는 주소가 조용할 때: 보낸 쪽이 받은 거절 코드";

export function webhookIngressNotes(mode: WebhookMode): readonly string[] {
  if (mode === "native") {
    return [
      "서명, 타임스탬프, 키 ID 중 하나라도 맞지 않으면 401로 거절돼요. 보내는 쪽의 시계와 키 ID를 먼저 확인하세요.",
      "지원하지 않는 본문은 400, 256KB를 넘는 본문은 413으로 거절돼요.",
      "같은 전송 ID가 다시 오면 메시지를 새로 만들지 않고 원래 접수를 200으로 돌려줘요.",
      "짧은 시간에 너무 많이 보내면 429로 거절돼요.",
    ];
  }
  return [
    "URL이 틀렸거나 회전, 폐기된 뒤라면 401로 거절돼요.",
    "blocks 필드가 있으면 400으로 거절돼요. text와 attachments만 읽어요.",
    "같은 본문이 짧은 시간 안에 다시 오면 원래 접수를 200으로 돌려줘요.",
    "256KB를 넘는 본문은 413, 너무 잦은 요청은 429로 거절돼요.",
  ];
}

export function formatWebhookIngressNotes(
  formatMessage: MessageService["formatMessage"],
  mode: WebhookMode
): readonly string[] {
  if (mode === "native") {
    return [
      formatMessage("inboundWebhooks.notes.native1"),
      formatMessage("inboundWebhooks.notes.native2"),
      formatMessage("inboundWebhooks.notes.native3"),
      formatMessage("inboundWebhooks.notes.native4"),
    ];
  }
  if (mode === "raw_json") {
    return [
      formatMessage("inboundWebhooks.notes.rawJson1"),
      formatMessage("inboundWebhooks.notes.rawJson2"),
      formatMessage("inboundWebhooks.notes.rawJson3"),
      formatMessage("inboundWebhooks.notes.rawJson4"),
    ];
  }
  return [
    formatMessage("inboundWebhooks.notes.slack1"),
    formatMessage("inboundWebhooks.notes.slack2"),
    formatMessage("inboundWebhooks.notes.slack3"),
    formatMessage("inboundWebhooks.notes.slack4"),
  ];
}
