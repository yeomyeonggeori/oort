// =============================================================================
// Read-only status & recent history projection for incoming addresses and
// outgoing notifications (wh-U6 / #7473, ADR-0115 증보 1 · ADR-0233 D4/D8/D9 ·
// ADR-0235 D2/D9/D10).
//
// ## Security invariants enforced by construction
//
//   1. NO SECRET / NO BODY / NO SECRET-BEARING URL ON ANY OUTPUT TYPE.
//      Every wire row is rebuilt field-by-field; spreads and casts are forbidden.
//      Slack/Discord URLs are sealed secrets on the server and are additionally
//      re-sanitized here so even a regressed server response can never paint or
//      speak a raw webhook token, userinfo credential, or query token.
//   2. PRIVATE CHANNEL EXISTENCE PROTECTION (ADR-0229 R19 · ADR-0115 · ADR-0233 D4).
//      Out-of-channel admins never see private-channel addresses or private-channel
//      outbound notifications; client-side filtering backs up the server filter.
//   3. REJECTED RECEIPTS vs FAILED DELIVERIES STAY DISTINCT.
//      Incoming receipts ("accepted" | "rejected") and outgoing deliveries
//      ("delivered" | "failed" | "retrying" | "pending" | "skipped") use separate
//      closed outcome unions and separate 7-language dictionary keys.
//   4. RECENT HISTORY IS STRICTLY CAPPED AT 50 RECORDS (newest first).
// =============================================================================

import type { PlainMessageKey } from "../../i18n/keys";
import { ApiError, uuidEq } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import {
  arrayField,
  bool,
  num,
  record,
  str,
  stringArrayField,
  WireShapeError,
} from "../../lib/wire";

export const WEBHOOK_RECENT_HISTORY_LIMIT = 50;

export type StatusTone = "ok" | "warn" | "danger" | "muted" | "neutral";

// --- Role / entry permission ------------------------------------------------

export function isExternalWebhookAdminRole(role: string | null | undefined): boolean {
  return role === "owner" || role === "admin";
}

/**
 * Only a human workspace owner or admin sees external webhook entry rows or
 * issues read requests. Non-admin members (including signal-assigned people and
 * channel admins), guests, agents, unresolved rosters, and rosters whose latest
 * refresh was denied (401/403) get `false`.
 */
export function canViewExternalWebhooks(input: {
  rosterReady: boolean;
  rosterError?: unknown;
  memberKind: string | null | undefined;
  role: string | null | undefined;
}): boolean {
  if (isExternalWebhookAuthDenied(input.rosterError)) {
    return false;
  }
  return (
    input.rosterReady &&
    input.memberKind === "human" &&
    isExternalWebhookAdminRole(input.role)
  );
}

// --- Channel visibility helper ----------------------------------------------

export interface VisibleChannelFact {
  id: string;
  kind: string;
  name?: string | null;
  archivedAtMs?: number;
}

function channelIdKey(id: string): string {
  return id.trim().toLowerCase();
}

function visibleChannelMap(
  channels: readonly VisibleChannelFact[]
): Map<string, VisibleChannelFact> {
  const map = new Map<string, VisibleChannelFact>();
  for (const channel of channels) {
    map.set(channelIdKey(channel.id), channel);
  }
  return map;
}

function restrictedChannelIdSet(
  ids: ReadonlySet<string> | readonly string[] | undefined
): Set<string> {
  const set = new Set<string>();
  if (!ids) return set;
  for (const id of ids) {
    set.add(channelIdKey(id));
  }
  return set;
}

/**
 * Collects channel IDs observed as `private` or forbidden (`dm`, `group_dm`,
 * `confidential`). Passing the accumulated set into the visibility filters lets
 * leaving a private channel hide its items immediately even when server rows
 * omit `channelKind`, without hiding unjoined public channels.
 */
export function collectRestrictedChannelIds(
  channels: readonly VisibleChannelFact[],
  previous?: ReadonlySet<string> | readonly string[]
): Set<string> {
  const set = restrictedChannelIdSet(previous);
  for (const channel of channels) {
    if (channel.kind === "private" || isForbiddenChannelKind(channel.kind)) {
      set.add(channelIdKey(channel.id));
    }
  }
  return set;
}

type WireChannelKind = "public" | "private" | "dm" | "group_dm" | "confidential";

function toWireChannelKind(value: string | undefined): WireChannelKind | undefined {
  switch (value) {
    case "public":
    case "private":
    case "dm":
    case "group_dm":
    case "confidential":
      return value;
    default:
      return undefined;
  }
}

function isForbiddenChannelKind(kind: string | undefined): boolean {
  return kind === "dm" || kind === "group_dm" || kind === "confidential";
}

function toHttpStatus(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isInteger(value)) return undefined;
  return value >= 100 && value <= 599 ? value : undefined;
}

function toNonNegativeInt(value: number | undefined): number | undefined {
  if (value === undefined || !Number.isInteger(value) || value < 0) return undefined;
  return value;
}

// --- Incoming addresses & receipts ------------------------------------------

export type IncomingWebhookMode = "native" | "slack_compatible" | "raw_json";
export type IncomingIngressStatus = "active" | "paused" | "revoked";

export interface IncomingAddressSummary {
  id: string;
  channelId: string;
  channelName?: string;
  channelKind?: "public" | "private";
  label: string;
  mode: IncomingWebhookMode;
  ingressStatus: IncomingIngressStatus;
  automationPaused: boolean;
  createdAtMs: number;
  updatedAtMs: number;
}

export type IncomingReceiptOutcome = "accepted" | "rejected";

export type IncomingRejectionCode =
  | "paused"
  | "revoked"
  | "payload_too_large"
  | "invalid_json"
  | "rate_limited"
  | "channel_archived"
  | "depth_exceeded"
  | "keys_exceeded"
  | "array_exceeded"
  | "unsupported_blocks"
  | "invalid_payload"
  | "unknown";

export interface IncomingReceiptRecord {
  /** Wire receipt id when supplied, or a client-local list key (`local:...`) when omitted by `WebhookReceipt`; never a server ID. */
  id: string;
  installationId: string;
  receivedAtMs: number;
  outcome: IncomingReceiptOutcome;
  rejectionCode?: IncomingRejectionCode;
  httpStatus?: number;
  payloadBytes?: number;
  redactedCount?: number;
  signalLinked: boolean;
  test: boolean;
}

function toIncomingMode(value: string | undefined): IncomingWebhookMode | null {
  switch (value) {
    case "native":
    case "slack_compatible":
    case "raw_json":
      return value;
    default:
      return null;
  }
}

function toIngressStatus(
  ingressStatus: string | undefined,
  status: string | undefined
): IncomingIngressStatus | null {
  const raw = ingressStatus ?? status;
  switch (raw) {
    case "active":
    case "paused":
    case "revoked":
      return raw;
    default:
      return null;
  }
}

function toIncomingAddress(
  value: unknown,
  expectedWorkspaceId?: string
): IncomingAddressSummary | null {
  const row = record(value);
  if (!row) return null;
  const id = str(row, "id");
  const channelId = str(row, "channelId");
  const mode = toIncomingMode(str(row, "mode"));
  const ingressStatus = toIngressStatus(str(row, "ingressStatus"), str(row, "status"));
  const createdAtMs = num(row, "createdAtMs");
  const updatedAtMs = num(row, "updatedAtMs");
  if (
    !id ||
    !channelId ||
    !mode ||
    !ingressStatus ||
    createdAtMs === undefined ||
    updatedAtMs === undefined
  ) {
    return null;
  }
  const rowWorkspaceId = str(row, "workspaceId");
  if (expectedWorkspaceId && rowWorkspaceId && !uuidEq(rowWorkspaceId, expectedWorkspaceId)) {
    return null;
  }
  const rawChannelKind = toWireChannelKind(str(row, "channelKind"));
  if (isForbiddenChannelKind(rawChannelKind)) {
    return null;
  }
  const channelKind: "public" | "private" | undefined =
    rawChannelKind === "private" || bool(row, "privateChannel") === true
      ? "private"
      : rawChannelKind === "public"
        ? "public"
        : undefined;
  const channelName = str(row, "channelName");
  return {
    id,
    channelId,
    ...(channelName ? { channelName } : {}),
    ...(channelKind ? { channelKind } : {}),
    label: str(row, "label") ?? "",
    mode,
    ingressStatus,
    automationPaused: bool(row, "automationPaused") === true,
    createdAtMs,
    updatedAtMs,
  };
}

/** Newest first, id tie-break (matches `parseInstallations`). Drops secrets/URLs/bodies. */
export function parseIncomingAddresses(
  wire: unknown,
  expectedWorkspaceId?: string
): IncomingAddressSummary[] {
  const root = record(wire);
  const rows = arrayField(root, "installations");
  if (!rows) throw new WireShapeError();
  return rows
    .map((row) => toIncomingAddress(row, expectedWorkspaceId))
    .filter((row): row is IncomingAddressSummary => row !== null)
    .sort((a, b) =>
      a.createdAtMs === b.createdAtMs
        ? a.id.localeCompare(b.id)
        : b.createdAtMs - a.createdAtMs
    );
}

/**
 * Defense-in-depth channel visibility filter (ADR-0115 증보 1 · ADR-0229 R19).
 *
 * Real engine `GET /webhooks` rows omit `channelKind` and already exclude
 * unjoined private channels on the server while returning unjoined public
 * channels to workspace admins. Therefore:
 *  - Joined archived or forbidden-kind channels are always hidden.
 *  - Channels NOT in the viewer's joined list are hidden ONLY when confirmed
 *    private/restricted (explicitly tagged `channelKind: "private"` on the
 *    wire, or previously observed as private/restricted in this session before
 *    leaving via `knownPrivateChannelIds`).
 *  - Channels that cannot be distinguished as private from server values stay
 *    visible so unjoined public-channel addresses remain accessible to admins.
 */
export function filterVisibleIncomingAddresses(
  rows: readonly IncomingAddressSummary[],
  visibleChannels: readonly VisibleChannelFact[],
  knownPrivateChannelIds?: ReadonlySet<string> | readonly string[]
): IncomingAddressSummary[] {
  const byId = visibleChannelMap(visibleChannels);
  const knownRestricted = restrictedChannelIdSet(knownPrivateChannelIds);
  return rows.filter((row) => {
    const key = channelIdKey(row.channelId);
    const channel = byId.get(key);
    if (channel) {
      if (channel.archivedAtMs !== undefined) return false;
      if (isForbiddenChannelKind(channel.kind)) return false;
      if (row.channelKind === "private") {
        return channel.kind === "private";
      }
      return channel.kind === "public" || channel.kind === "private";
    }
    if (row.channelKind === "private" || knownRestricted.has(key)) {
      return false;
    }
    return true;
  });
}

function toRejectionCode(raw: string | undefined): IncomingRejectionCode | undefined {
  if (!raw) return undefined;
  switch (raw.trim().toLowerCase()) {
    case "paused":
    case "ingress_paused":
    case "webhook_paused":
      return "paused";
    case "revoked":
    case "webhook_revoked":
      return "revoked";
    case "payload_too_large":
    case "body_too_large":
      return "payload_too_large";
    case "invalid_json":
    case "malformed_json":
    case "non_object_json":
      return "invalid_json";
    case "rate_limited":
    case "too_many_requests":
      return "rate_limited";
    case "channel_archived":
    case "archived_channel":
      return "channel_archived";
    case "depth_exceeded":
    case "json_depth_exceeded":
      return "depth_exceeded";
    case "keys_exceeded":
    case "json_keys_exceeded":
      return "keys_exceeded";
    case "array_exceeded":
    case "json_array_exceeded":
      return "array_exceeded";
    case "unsupported_blocks":
    case "blocks_unsupported":
      return "unsupported_blocks";
    case "invalid_payload":
    case "unsupported_payload":
      return "invalid_payload";
    default:
      return "unknown";
  }
}

interface ParsedReceiptOutcome {
  outcome: IncomingReceiptOutcome;
  impliedRejectionCode?: IncomingRejectionCode;
  impliedTest: boolean;
}

const OPENAPI_REJECT_OUTCOMES: Readonly<Record<string, IncomingRejectionCode>> = {
  paused: "paused",
  body_too_large: "payload_too_large",
  rate_limited: "rate_limited",
  duplicate: "unknown",
  invalid_payload: "invalid_payload",
};

function parseIncomingReceiptOutcome(value: string | undefined): ParsedReceiptOutcome | null {
  if (!value) return null;
  if (value === "accepted" || value === "received" || value === "ok") {
    return { outcome: "accepted", impliedTest: false };
  }
  if (value === "test") return { outcome: "accepted", impliedTest: true };
  if (value === "rejected" || value === "denied" || value === "refused") {
    return { outcome: "rejected", impliedTest: false };
  }
  const impliedRejectionCode = Object.prototype.hasOwnProperty.call(OPENAPI_REJECT_OUTCOMES, value)
    ? OPENAPI_REJECT_OUTCOMES[value]
    : undefined;
  return impliedRejectionCode
    ? { outcome: "rejected", impliedRejectionCode, impliedTest: false }
    : null;
}

interface ParsedIncomingReceipt {
  hasWireId: boolean;
  wireIndex: number;
  record: IncomingReceiptRecord;
}

function toIncomingReceipt(
  value: unknown,
  expectedInstallationId: string,
  wireIndex: number
): ParsedIncomingReceipt | null {
  const row = record(value);
  if (!row) return null;
  const wireId = str(row, "id")?.trim() || "";
  const receivedAtMs = num(row, "receivedAtMs") ?? num(row, "createdAtMs");
  const parsedOutcome = parseIncomingReceiptOutcome(str(row, "outcome") ?? str(row, "result"));
  if (receivedAtMs === undefined || !parsedOutcome) return null;

  const rowInstallationId = str(row, "installationId") ?? expectedInstallationId;
  if (!uuidEq(rowInstallationId, expectedInstallationId)) return null;

  const httpStatus = toHttpStatus(num(row, "httpStatus"));
  const payloadBytes = toNonNegativeInt(
    num(row, "bodyBytes") ?? num(row, "payloadBytes") ?? num(row, "bytes")
  );
  const redactedCount = toNonNegativeInt(num(row, "redactedCount") ?? num(row, "maskedCount"));
  const rawRejection = str(row, "rejectionCode") ?? str(row, "reasonCode");
  const rejectionCode =
    parsedOutcome.outcome === "rejected"
      ? toRejectionCode(rawRejection) ?? parsedOutcome.impliedRejectionCode ?? "unknown"
      : undefined;

  return {
    hasWireId: wireId.length > 0,
    wireIndex,
    record: {
      id: wireId,
      installationId: rowInstallationId,
      receivedAtMs,
      outcome: parsedOutcome.outcome,
      ...(rejectionCode ? { rejectionCode } : {}),
      ...(httpStatus !== undefined ? { httpStatus } : {}),
      ...(payloadBytes !== undefined ? { payloadBytes } : {}),
      ...(redactedCount !== undefined ? { redactedCount } : {}),
      signalLinked: Boolean(str(row, "signalId")?.trim()) || bool(row, "signalLinked") === true,
      test: parsedOutcome.impliedTest || bool(row, "test") === true,
    },
  };
}

function nextLocalReceiptKey(
  item: IncomingReceiptRecord,
  counts: Map<string, number>,
  usedIds: Set<string>
): string {
  const base = [
    "local",
    item.receivedAtMs,
    item.outcome,
    item.rejectionCode ?? "",
    item.test ? 1 : 0,
    item.payloadBytes ?? "",
    item.redactedCount ?? "",
    item.signalLinked ? 1 : 0,
  ].join(":");
  let occurrence = counts.get(base) ?? 0;
  let candidate = `${base}:${occurrence}`;
  while (usedIds.has(candidate)) {
    occurrence += 1;
    candidate = `${base}:${occurrence}`;
  }
  counts.set(base, occurrence + 1);
  usedIds.add(candidate);
  return candidate;
}

/** Newest first, strictly capped at 50 records. Never copies request body/secret/URL. */
export function parseIncomingReceipts(
  wire: unknown,
  expectedInstallationId: string
): IncomingReceiptRecord[] {
  const root = record(wire);
  const rows = arrayField(root, "receipts");
  if (!rows) throw new WireShapeError();
  const parsed = rows
    .map((row, wireIndex) => toIncomingReceipt(row, expectedInstallationId, wireIndex))
    .filter((row): row is ParsedIncomingReceipt => row !== null)
    .sort((a, b) => {
      if (a.record.receivedAtMs !== b.record.receivedAtMs) {
        return b.record.receivedAtMs - a.record.receivedAtMs;
      }
      if (a.hasWireId && b.hasWireId) return a.record.id.localeCompare(b.record.id);
      return a.wireIndex - b.wireIndex;
    })
    .slice(0, WEBHOOK_RECENT_HISTORY_LIMIT);

  const usedIds = new Set(parsed.filter((p) => p.hasWireId).map((p) => p.record.id));
  const localCounts = new Map<string, number>();
  return parsed.map((item) => {
    if (!item.hasWireId) {
      item.record.id = nextLocalReceiptKey(item.record, localCounts, usedIds);
    }
    return item.record;
  });
}

// --- Outgoing notifications & deliveries ------------------------------------

export type OutgoingNotificationFormat = "oort" | "slack" | "discord";

export type OutgoingNotificationState =
  | "enabled"
  | "disabled_by_admin"
  | "auto_disabled"
  | "needs_review";

export type OutgoingNotificationScope = "workspace" | "channel";

export interface OutgoingNotificationSummary {
  id: string;
  workspaceId: string;
  format: OutgoingNotificationFormat;
  /** Verified masked host/suffix (`host/••••XXXX`) or host-only label; never includes raw paths, credentials, queries, or fragments. */
  destinationLabel: string;
  eventKinds: string[];
  scope: OutgoingNotificationScope;
  channelIds: string[];
  channelName?: string;
  channelKind?: "public" | "private";
  isPrivateChannel: boolean;
  enabled: boolean;
  state: OutgoingNotificationState;
  deliveryFailureCount: number;
  disabledAtMs?: number;
  disabledReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

export type OutgoingDeliveryOutcome =
  | "pending"
  | "delivered"
  | "retrying"
  | "failed"
  | "skipped";

export type OutgoingDeliveryFailureClass =
  | "gone"
  | "client_error"
  | "timeout"
  | "connect"
  | "server_error"
  | "refused"
  | "rate_limited";

export interface OutgoingDeliveryRecord {
  id: string;
  subscriptionId: string;
  eventKind: string;
  eventId?: string;
  redelivery: boolean;
  test: boolean;
  outcome: OutgoingDeliveryOutcome;
  attempts: number;
  httpStatus?: number;
  durationMs?: number;
  failureClass?: OutgoingDeliveryFailureClass;
  createdAtMs: number;
  lastAttemptAtMs?: number;
  finishedAtMs?: number;
}

const SAFE_MASKED_URL_RE =
  /^[a-zA-Z0-9](?:[a-zA-Z0-9.-]*[a-zA-Z0-9])?\/••••[^/\s?#@]{1,4}$/;

function toOutgoingFormat(value: string | undefined): OutgoingNotificationFormat {
  switch (value) {
    case "slack":
    case "discord":
    case "oort":
      return value;
    default:
      return "oort";
  }
}

function hostOnlyFromRaw(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    return parsed.hostname;
  } catch {
    // Already masked or host-prefixed (e.g. `hooks.slack.com/••••1234` without scheme)
    if (SAFE_MASKED_URL_RE.test(trimmed)) return trimmed;
    const withoutScheme = trimmed.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "");
    const beforeSlash = withoutScheme.split(/[/?#]/)[0] ?? "";
    const afterAt = beforeSlash.includes("@")
      ? beforeSlash.slice(beforeSlash.lastIndexOf("@") + 1)
      : beforeSlash;
    return afterAt.split(":")[0] ?? "";
  }
}

/**
 * Guarantees that no secret-bearing URL (Slack/Discord webhook tokens, generic
 * path tokens, URL userinfo credentials, query tokens, or fragments) can ever
 * reach the phone screen or VoiceOver. Returns ONLY a verified `host/••••XXXX`
 * masked label or the host name alone for every format.
 */
export function sanitizeOutgoingDestination(
  _format: OutgoingNotificationFormat,
  rawUrl: string,
  rawUrlMasked?: string
): string {
  const maskedCandidate = rawUrlMasked?.trim() ?? "";
  const urlCandidate = rawUrl.trim();
  if (maskedCandidate && SAFE_MASKED_URL_RE.test(maskedCandidate)) {
    return maskedCandidate;
  }
  if (SAFE_MASKED_URL_RE.test(urlCandidate)) {
    return urlCandidate;
  }
  return hostOnlyFromRaw(urlCandidate || maskedCandidate);
}

/**
 * Matches web `eventSubscriptionState` (`enabled`, `disabled_by_admin`,
 * `server_5xx_threshold`, `needs_review`) and adds ADR-0233 D7 / #6951
 * automatic disable reasons (`destination_gone`, `consecutive_failures`).
 */
export function outgoingNotificationState(subscription: {
  enabled: boolean;
  disabledReason?: string;
}): OutgoingNotificationState {
  if (subscription.enabled) return "enabled";
  switch (subscription.disabledReason) {
    case "disabled_by_admin":
      return "disabled_by_admin";
    case "server_5xx_threshold":
    case "destination_gone":
    case "consecutive_failures":
      return "auto_disabled";
    default:
      return "needs_review";
  }
}

function toOutgoingNotification(
  value: unknown,
  expectedWorkspaceId: string
): OutgoingNotificationSummary | null {
  const row = record(value);
  if (!row) throw new WireShapeError();
  const id = str(row, "id");
  const workspaceId = str(row, "workspaceId");
  const url = str(row, "url");
  const urlMasked = str(row, "urlMasked");
  const eventKinds = stringArrayField(row, "eventKinds");
  const enabled = bool(row, "enabled");
  const deliveryFailureCount = num(row, "deliveryFailureCount");
  const createdAtMs = num(row, "createdAtMs");
  const updatedAtMs = num(row, "updatedAtMs");
  if (
    !id ||
    !workspaceId ||
    (!url && !urlMasked) ||
    eventKinds === null ||
    eventKinds.length === 0 ||
    enabled === undefined ||
    deliveryFailureCount === undefined ||
    createdAtMs === undefined ||
    updatedAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  if (!uuidEq(workspaceId, expectedWorkspaceId)) {
    throw new WireShapeError();
  }

  const rawChannelKind = toWireChannelKind(str(row, "channelKind"));
  if (isForbiddenChannelKind(rawChannelKind)) {
    return null;
  }

  const format = toOutgoingFormat(str(row, "format"));
  const rawChannelIds = stringArrayField(row, "channelIds") ?? [];
  const singleChannelId = str(row, "channelId");
  const channelIds =
    rawChannelIds.length > 0
      ? rawChannelIds
      : singleChannelId
        ? [singleChannelId]
        : [];
  const rawScope = str(row, "scope");
  const isPrivateChannel =
    rawChannelKind === "private" ||
    bool(row, "privateChannel") === true ||
    rawScope === "private_channel";
  const channelKind: "public" | "private" | undefined = isPrivateChannel
    ? "private"
    : rawChannelKind === "public"
      ? "public"
      : undefined;
  const scope: OutgoingNotificationScope =
    rawScope === "channel" || isPrivateChannel || channelIds.length > 0
      ? "channel"
      : "workspace";
  const disabledReason = str(row, "disabledReason");
  const disabledAtMs = num(row, "disabledAtMs");
  const channelName = str(row, "channelName");

  return {
    id,
    workspaceId,
    format,
    destinationLabel: sanitizeOutgoingDestination(format, url ?? "", urlMasked),
    eventKinds,
    scope,
    channelIds,
    ...(channelName ? { channelName } : {}),
    ...(channelKind ? { channelKind } : {}),
    isPrivateChannel,
    enabled,
    state: outgoingNotificationState({ enabled, disabledReason }),
    deliveryFailureCount: Math.max(0, Math.trunc(deliveryFailureCount)),
    ...(disabledAtMs !== undefined ? { disabledAtMs } : {}),
    ...(disabledReason ? { disabledReason } : {}),
    createdAtMs,
    updatedAtMs,
  };
}

/** Newest first, id tie-break (matches `sortEventSubscriptions`). */
export function parseOutgoingNotifications(
  wire: unknown,
  expectedWorkspaceId: string
): OutgoingNotificationSummary[] {
  const root = record(wire);
  const rows = arrayField(root, "eventSubscriptions");
  if (!rows) throw new WireShapeError();
  return rows
    .map((row) => toOutgoingNotification(row, expectedWorkspaceId))
    .filter((row): row is OutgoingNotificationSummary => row !== null)
    .sort((a, b) =>
      a.createdAtMs === b.createdAtMs
        ? a.id.localeCompare(b.id)
        : b.createdAtMs - a.createdAtMs
    );
}

/**
 * Defense-in-depth channel visibility filter (ADR-0233 D4 · ADR-0229 R19).
 *
 * Workspace-scoped notifications stay visible. Channel-scoped notifications
 * hide joined archived/forbidden channels and any non-joined channel confirmed
 * private/restricted (wire `privateChannel`/`channelKind: "private"`, or
 * previously observed as private/restricted in `knownPrivateChannelIds` before
 * leaving). Unjoined channels that cannot be distinguished as private from
 * server values stay visible so unjoined public channels are not hidden.
 */
export function filterVisibleOutgoingNotifications(
  rows: readonly OutgoingNotificationSummary[],
  visibleChannels: readonly VisibleChannelFact[],
  knownPrivateChannelIds?: ReadonlySet<string> | readonly string[]
): OutgoingNotificationSummary[] {
  const byId = visibleChannelMap(visibleChannels);
  const knownRestricted = restrictedChannelIdSet(knownPrivateChannelIds);
  return rows.filter((row) => {
    if (
      row.scope === "workspace" &&
      !row.isPrivateChannel &&
      row.channelIds.length === 0
    ) {
      return true;
    }
    if (row.channelIds.length === 0) return false;
    return row.channelIds.every((id) => {
      const key = channelIdKey(id);
      const channel = byId.get(key);
      if (channel) {
        if (channel.archivedAtMs !== undefined) return false;
        if (isForbiddenChannelKind(channel.kind)) return false;
        if (row.isPrivateChannel) return channel.kind === "private";
        return channel.kind === "public" || channel.kind === "private";
      }
      if (
        row.isPrivateChannel ||
        row.channelKind === "private" ||
        knownRestricted.has(key)
      ) {
        return false;
      }
      return true;
    });
  });
}

function toDeliveryOutcome(value: string | undefined): OutgoingDeliveryOutcome | null {
  switch (value) {
    case "pending":
    case "delivered":
    case "retrying":
    case "failed":
    case "skipped":
      return value;
    default:
      return null;
  }
}

function toFailureClass(
  value: string | undefined
): OutgoingDeliveryFailureClass | undefined {
  switch (value) {
    case "gone":
    case "client_error":
    case "timeout":
    case "connect":
    case "server_error":
    case "refused":
    case "rate_limited":
      return value;
    default:
      return undefined;
  }
}

function toOutgoingDelivery(
  value: unknown,
  expectedSubscriptionId: string
): OutgoingDeliveryRecord | null {
  const row = record(value);
  if (!row) return null;
  const id = str(row, "id");
  const subscriptionId = str(row, "subscriptionId");
  const eventKind = str(row, "eventKind");
  const outcome = toDeliveryOutcome(str(row, "outcome"));
  const attempts = toNonNegativeInt(num(row, "attempts"));
  const createdAtMs = num(row, "createdAtMs");
  if (
    !id ||
    !subscriptionId ||
    !eventKind ||
    !outcome ||
    attempts === undefined ||
    createdAtMs === undefined
  ) {
    return null;
  }
  if (!uuidEq(subscriptionId, expectedSubscriptionId)) return null;

  const eventId = str(row, "eventId");
  const httpStatus = toHttpStatus(num(row, "httpStatus"));
  const durationMs = toNonNegativeInt(num(row, "durationMs"));
  const failureClass = toFailureClass(str(row, "failureClass"));
  const lastAttemptAtMs = num(row, "lastAttemptAtMs");
  const finishedAtMs = num(row, "finishedAtMs");

  return {
    id,
    subscriptionId,
    eventKind,
    ...(eventId ? { eventId } : {}),
    redelivery: Boolean(str(row, "redeliveryOf")),
    test: bool(row, "test") === true,
    outcome,
    attempts,
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    ...(durationMs !== undefined ? { durationMs } : {}),
    ...(failureClass ? { failureClass } : {}),
    createdAtMs,
    ...(lastAttemptAtMs !== undefined ? { lastAttemptAtMs } : {}),
    ...(finishedAtMs !== undefined ? { finishedAtMs } : {}),
  };
}

/** Newest first, strictly capped at 50 records. Never copies message body/URL/secret. */
export function parseOutgoingDeliveries(
  wire: unknown,
  expectedSubscriptionId: string
): OutgoingDeliveryRecord[] {
  const root = record(wire);
  const rows = arrayField(root, "deliveries");
  if (!rows) throw new WireShapeError();
  return rows
    .map((row) => toOutgoingDelivery(row, expectedSubscriptionId))
    .filter((row): row is OutgoingDeliveryRecord => row !== null)
    .sort((a, b) =>
      a.createdAtMs === b.createdAtMs
        ? a.id.localeCompare(b.id)
        : b.createdAtMs - a.createdAtMs
    )
    .slice(0, WEBHOOK_RECENT_HISTORY_LIMIT);
}

// --- Localized status / mode / outcome / error keys -------------------------

export function incomingAddressStatusKey(status: IncomingIngressStatus): {
  tone: StatusTone;
  labelKey: PlainMessageKey;
} {
  switch (status) {
    case "active":
      return { tone: "ok", labelKey: "externalWebhooks.incoming.statusActive" };
    case "paused":
      return { tone: "warn", labelKey: "externalWebhooks.incoming.statusPaused" };
    case "revoked":
      return { tone: "muted", labelKey: "externalWebhooks.incoming.statusRevoked" };
  }
}

export function incomingWebhookModeKey(mode: IncomingWebhookMode): PlainMessageKey {
  switch (mode) {
    case "native":
      return "externalWebhooks.incoming.modeNative";
    case "slack_compatible":
      return "externalWebhooks.incoming.modeSlack";
    case "raw_json":
      return "externalWebhooks.incoming.modeRawJson";
  }
}

export function incomingReceiptOutcomeKey(outcome: IncomingReceiptOutcome): {
  tone: StatusTone;
  labelKey: PlainMessageKey;
} {
  return outcome === "accepted"
    ? { tone: "ok", labelKey: "externalWebhooks.receipt.accepted" }
    : { tone: "warn", labelKey: "externalWebhooks.receipt.rejected" };
}

export function incomingRejectionReasonKey(
  code: IncomingRejectionCode | undefined
): PlainMessageKey {
  switch (code) {
    case "paused":
      return "externalWebhooks.receipt.reasonPaused";
    case "revoked":
      return "externalWebhooks.receipt.reasonRevoked";
    case "payload_too_large":
      return "externalWebhooks.receipt.reasonPayloadTooLarge";
    case "invalid_json":
      return "externalWebhooks.receipt.reasonInvalidJson";
    case "rate_limited":
      return "externalWebhooks.receipt.reasonRateLimited";
    case "channel_archived":
      return "externalWebhooks.receipt.reasonChannelArchived";
    case "depth_exceeded":
      return "externalWebhooks.receipt.reasonDepthExceeded";
    case "keys_exceeded":
      return "externalWebhooks.receipt.reasonKeysExceeded";
    case "array_exceeded":
      return "externalWebhooks.receipt.reasonArrayExceeded";
    case "unsupported_blocks":
      return "externalWebhooks.receipt.reasonUnsupportedBlocks";
    case "invalid_payload":
      return "externalWebhooks.receipt.reasonInvalidPayload";
    default:
      return "externalWebhooks.receipt.reasonUnknown";
  }
}

export function outgoingNotificationStatusKey(state: OutgoingNotificationState): {
  tone: StatusTone;
  labelKey: PlainMessageKey;
} {
  switch (state) {
    case "enabled":
      return { tone: "ok", labelKey: "externalWebhooks.outgoing.statusEnabled" };
    case "disabled_by_admin":
      return {
        tone: "muted",
        labelKey: "externalWebhooks.outgoing.statusDisabledByAdmin",
      };
    case "auto_disabled":
      return {
        tone: "warn",
        labelKey: "externalWebhooks.outgoing.statusAutoDisabled",
      };
    case "needs_review":
      return {
        tone: "danger",
        labelKey: "externalWebhooks.outgoing.statusNeedsReview",
      };
  }
}

export function outgoingDisabledReasonKey(subscription: {
  enabled: boolean;
  disabledReason?: string;
}): PlainMessageKey | null {
  if (subscription.enabled) return null;
  switch (subscription.disabledReason) {
    case "disabled_by_admin":
      return "externalWebhooks.outgoing.reasonAdmin";
    case "server_5xx_threshold":
      return "externalWebhooks.outgoing.reasonServer5xx";
    case "destination_gone":
      return "externalWebhooks.outgoing.reasonDestinationGone";
    case "consecutive_failures":
      return "externalWebhooks.outgoing.reasonConsecutive";
    default:
      return "externalWebhooks.outgoing.reasonUnknown";
  }
}

export function outgoingFormatKey(
  format: OutgoingNotificationFormat
): PlainMessageKey {
  switch (format) {
    case "oort":
      return "externalWebhooks.outgoing.formatOort";
    case "slack":
      return "externalWebhooks.outgoing.formatSlack";
    case "discord":
      return "externalWebhooks.outgoing.formatDiscord";
  }
}

export function outgoingEventKindKey(kind: string): PlainMessageKey | null {
  switch (kind) {
    case "ping":
      return "externalWebhooks.event.ping";
    case "mention":
    case "mention.created":
      return "externalWebhooks.event.mention";
    case "approval_request":
    case "approval.requested":
      return "externalWebhooks.event.approvalRequest";
    case "approval.resolved":
      return "externalWebhooks.event.approvalResolved";
    case "work.status_changed":
    case "work.session.status_changed":
      return "externalWebhooks.event.workStatusChanged";
    case "message.created":
      return "externalWebhooks.event.messageCreated";
    case "signal.received":
      return "externalWebhooks.event.signalReceived";
    case "signal.claimed":
      return "externalWebhooks.event.signalClaimed";
    case "signal.resolved":
      return "externalWebhooks.event.signalResolved";
    case "system.signal.paused":
      return "externalWebhooks.event.signalPaused";
    case "work_item.created":
      return "externalWebhooks.event.workItemCreated";
    case "work_item.assigned":
      return "externalWebhooks.event.workItemAssigned";
    case "work_item.closed":
      return "externalWebhooks.event.workItemClosed";
    case "subscription.disabled":
      return "externalWebhooks.event.subscriptionDisabled";
    default:
      return null;
  }
}

export function outgoingDeliveryOutcomeKey(outcome: OutgoingDeliveryOutcome): {
  tone: StatusTone;
  labelKey: PlainMessageKey;
} {
  switch (outcome) {
    case "delivered":
      return { tone: "ok", labelKey: "externalWebhooks.delivery.delivered" };
    case "failed":
      return { tone: "danger", labelKey: "externalWebhooks.delivery.failed" };
    case "retrying":
      return { tone: "warn", labelKey: "externalWebhooks.delivery.retrying" };
    case "pending":
      return { tone: "neutral", labelKey: "externalWebhooks.delivery.pending" };
    case "skipped":
      return { tone: "muted", labelKey: "externalWebhooks.delivery.skipped" };
  }
}

export function outgoingFailureClassKey(
  failureClass: OutgoingDeliveryFailureClass
): PlainMessageKey {
  switch (failureClass) {
    case "gone":
      return "externalWebhooks.delivery.failureGone";
    case "client_error":
      return "externalWebhooks.delivery.failureClientError";
    case "timeout":
      return "externalWebhooks.delivery.failureTimeout";
    case "connect":
      return "externalWebhooks.delivery.failureConnect";
    case "server_error":
      return "externalWebhooks.delivery.failureServerError";
    case "refused":
      return "externalWebhooks.delivery.failureRefused";
    case "rate_limited":
      return "externalWebhooks.delivery.failureRateLimited";
  }
}

export function isExternalWebhookOperatorDenied(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

export function isExternalWebhookAuthDenied(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 403 || error.status === 401);
}

export function isExternalWebhookNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404;
}

/**
 * Status-keyed error mapping. Never echoes raw server `error.message` so an
 * unexpected wire error string can never paint English internals or leak data.
 */
export function externalWebhookErrorKey(error: unknown): PlainMessageKey {
  if (error instanceof WireShapeError) {
    return "externalWebhooks.error.wireShape";
  }
  if (error instanceof NetworkError) {
    return "externalWebhooks.error.network";
  }
  if (error instanceof ApiError) {
    switch (error.status) {
      case 401:
        return "externalWebhooks.error.unauthorized";
      case 403:
        return "externalWebhooks.error.forbidden";
      case 404:
        return "externalWebhooks.error.notFound";
      case 429:
        return "externalWebhooks.error.rateLimited";
      default:
        return "externalWebhooks.error.unknown";
    }
  }
  return "externalWebhooks.error.unknown";
}
