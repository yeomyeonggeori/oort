import type { LocaleService } from "../../i18n/context";
import type { Message, MembershipRole, RosterMember } from "../../lib/api";
import { uuidEq } from "../../lib/api";
import { bool, num, record, str } from "../../lib/wire";

// =============================================================================
// Inbound signal message model (ADR-0235 D1 · D3 · D5 · D7 · D10, #7468 wh-U1).
//
// Pure, platform-agnostic rules shared by web, desktop, and phone:
//   - Server-owned `props.signal` envelope parsing (`v: 1`, `trust: "external"`)
//     AND live engine `props.source === "external_webhook"` (`webhook_*`) parsing.
//   - Plaintext summary clamping (120-char headline + 300-char detail) with
//     zero markdown/mention/command/unfurl execution.
//   - 13 status sentences (7 mainline + 4 side-path kinds) with strict fail-closed
//     server vs agent-report separation: unverified or missing-origin claims can
//     NEVER assert work opened, PR opened, merge completed, or paused.
//   - Fail-closed authorization for signal actions (verified active human assigned
//     member or workspace owner/admin) and masked raw payload viewing (verified
//     active human channel member on web/desktop only; phone always false).
//   - Safe `source_url` validation (`http:`/`https:` only, plain text, no copy).
// =============================================================================

type FormatMessage = LocaleService["formatMessage"];

export type SignalOriginKind = "webhook" | "github" | "connector";
export type SignalTrust = "external";
export type SignalSeverity = "info" | "notice" | "normal" | "urgent";
export type SignalOriginFormat = "signal_envelope" | "webhook_props";

export type SignalStatus =
  | "received"
  | "triaging"
  | "work_opened"
  | "working"
  | "pr_opened"
  | "awaiting_merge"
  | "resolved"
  | "dismissed"
  | "handed_off"
  | "paused"
  | "failed";

export type SignalDismissKind = "not_a_task" | "duplicate";
export type SignalPauseKind = "limit_hit" | "automation_paused";
export type SignalStatusOrigin = "server" | "agent_report" | "unknown";

export const SIGNAL_HEADLINE_MAX_CHARS = 120;
export const SIGNAL_DETAIL_MAX_CHARS = 300;
export const SIGNAL_RAW_RETENTION_DAYS = 30;
export const SIGNAL_RAW_RETENTION_MS = SIGNAL_RAW_RETENTION_DAYS * 24 * 60 * 60 * 1000;
export const SIGNAL_STRING_TRUNCATE_BYTES = 16 * 1024;

const SIGNAL_ORIGIN_KINDS: readonly SignalOriginKind[] = ["webhook", "github", "connector"];
const SIGNAL_STATUSES: readonly SignalStatus[] = [
  "received",
  "triaging",
  "work_opened",
  "working",
  "pr_opened",
  "awaiting_merge",
  "resolved",
  "dismissed",
  "handed_off",
  "paused",
  "failed",
];

export interface SignalPayloadMeta {
  stored: boolean;
  maskedCount: number;
  bytes: number;
  truncated16k: boolean;
  expired30d: boolean;
  /** Optional explicit server retention expiry timestamp (ms since epoch). */
  expiresAtMs?: number | null;
}

export interface SignalStateSnapshot {
  status: SignalStatus;
  /** Server fact vs agent self-report vs unknown/missing (fail closed). */
  statusOrigin: SignalStatusOrigin;
  /** Last server-verified status to fall back to when an unverified claim is rejected. */
  serverVerifiedStatus?: SignalStatus;
  agentMemberId: string | null;
  agentName: string | null;
  assigneeMemberId: string | null;
  assigneeName: string | null;
  workItemNumber: number | null;
  /** True only when the server explicitly verified the work item creation. */
  workItemVerifiedByServer?: boolean;
  /** PR number recorded by the server's branch/PR gate (never from agent report alone). */
  prNumber: number | null;
  /** True only when the server explicitly verified the PR creation. */
  prVerifiedByServer: boolean;
  /** True only when the server explicitly verified the merge/resolution. */
  mergeVerifiedByServer: boolean;
  /** Agent-reported progress step for `working` state (always labeled as agent report). */
  agentStep: string | null;
  dismissKind: SignalDismissKind | null;
  dismissReason: string | null;
  duplicateOfMessageId: string | null;
  /** Whether the assignee/admin can revert this agent decision (e.g. dismissed). */
  decisionReversible: boolean;
  pauseKind: SignalPauseKind | null;
  failureReason: string | null;
}

export interface SignalMessageInfo {
  id: string;
  originKind: SignalOriginKind;
  originFormat: SignalOriginFormat;
  addressId: string;
  addressLabel: string;
  signalType: string;
  severity: SignalSeverity;
  groupKey: string | null;
  sourceUrl: string | null;
  trust: SignalTrust;
  isTest: boolean;
  payload: SignalPayloadMeta;
  state: SignalStateSnapshot;
}

/**
 * Validates `source_url` for plain-text display only (ADR-0235 D1).
 * Only `http:` and `https:` schemes pass; everything else (javascript:, data:,
 * control characters, malformed URLs) returns `null`.
 */
export function safeSignalSourceUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  // eslint-disable-next-line no-control-regex -- ADR-0235 D1: reject control characters in source_url.
  if (trimmed.length === 0 || /[\u0000-\u001F\u007F]/.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    return trimmed;
  } catch {
    return null;
  }
}

function parseSignalStatus(raw: unknown): SignalStatus | null {
  if (typeof raw !== "string") return null;
  return SIGNAL_STATUSES.find((s) => s === raw) ?? null;
}

function parseOriginKind(raw: unknown): SignalOriginKind {
  return SIGNAL_ORIGIN_KINDS.find((k) => k === raw) ?? "webhook";
}

function parseSeverity(raw: unknown): SignalSeverity {
  if (raw === "info" || raw === "notice" || raw === "normal" || raw === "urgent") return raw;
  return "normal";
}

/** True for low-noise informational severities (`info` from webhook config, `notice` alias). */
export function isSilentSignalSeverity(severity: SignalSeverity): boolean {
  return severity === "info" || severity === "notice";
}

function strOrSnake(obj: Record<string, unknown>, camel: string, snake: string): string | null {
  const v = str(obj, camel) ?? str(obj, snake);
  if (v === undefined) return null;
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function numOrSnake(obj: Record<string, unknown>, camel: string, snake: string): number | null {
  const v = num(obj, camel) ?? num(obj, snake);
  return v !== undefined && Number.isFinite(v) ? v : null;
}

function boolOrSnake(obj: Record<string, unknown>, camel: string, snake: string): boolean | null {
  const v = bool(obj, camel) ?? bool(obj, snake);
  return v !== undefined ? v : null;
}

function parseStateSnapshot(raw: unknown): SignalStateSnapshot {
  const obj = record(raw);
  const status = parseSignalStatus(obj?.status) ?? "received";
  const statusOriginRaw = obj ? strOrSnake(obj, "statusOrigin", "status_origin") : null;
  // Fail closed (ADR-0235 D5): missing or unrecognized origin is NEVER treated as server-verified.
  const statusOrigin: SignalStatusOrigin =
    statusOriginRaw === "server"
      ? "server"
      : statusOriginRaw === "agent_report"
        ? "agent_report"
        : "unknown";
  const serverVerifiedStatus =
    parseSignalStatus(obj?.serverVerifiedStatus ?? obj?.server_verified_status) ?? undefined;
  const dismissKindRaw = obj ? strOrSnake(obj, "dismissKind", "dismiss_kind") : null;
  const dismissKind: SignalDismissKind | null =
    dismissKindRaw === "duplicate"
      ? "duplicate"
      : dismissKindRaw === "not_a_task"
        ? "not_a_task"
        : null;
  const pauseKindRaw = obj ? strOrSnake(obj, "pauseKind", "pause_kind") : null;
  const pauseKind: SignalPauseKind | null =
    pauseKindRaw === "limit_hit"
      ? "limit_hit"
      : pauseKindRaw === "automation_paused"
        ? "automation_paused"
        : null;

  const workItemNumberRaw = obj ? numOrSnake(obj, "workItemNumber", "work_item_number") : null;
  const workItemNumber =
    workItemNumberRaw !== null && workItemNumberRaw > 0 ? Math.floor(workItemNumberRaw) : null;
  const workItemVerifiedExplicit = obj
    ? boolOrSnake(obj, "workItemVerifiedByServer", "work_item_verified_by_server")
    : null;

  const prNumberRaw = obj ? numOrSnake(obj, "prNumber", "pr_number") : null;
  const prNumber = prNumberRaw !== null && prNumberRaw > 0 ? Math.floor(prNumberRaw) : null;
  const prVerifiedExplicit = obj
    ? boolOrSnake(obj, "prVerifiedByServer", "pr_verified_by_server")
    : null;
  const mergeVerifiedExplicit = obj
    ? boolOrSnake(obj, "mergeVerifiedByServer", "merge_verified_by_server")
    : null;

  // Fail closed: require BOTH explicit `statusOrigin === "server"` AND explicit `=== true` flag.
  const workItemVerifiedByServer =
    statusOrigin === "server" &&
    workItemNumber !== null &&
    workItemVerifiedExplicit === true;
  const prVerifiedByServer =
    statusOrigin === "server" &&
    prNumber !== null &&
    prVerifiedExplicit === true;
  const mergeVerifiedByServer =
    statusOrigin === "server" && mergeVerifiedExplicit === true;

  const duplicateOfMessageId = obj
    ? strOrSnake(obj, "duplicateOfMessageId", "duplicate_of_message_id")
    : null;
  const decisionReversible =
    (obj ? boolOrSnake(obj, "decisionReversible", "decision_reversible") : null) ??
    status === "dismissed";

  return {
    status,
    statusOrigin,
    ...(serverVerifiedStatus !== undefined ? { serverVerifiedStatus } : {}),
    agentMemberId: obj ? strOrSnake(obj, "agentMemberId", "agent_member_id") : null,
    agentName: obj ? strOrSnake(obj, "agentName", "agent_name") : null,
    assigneeMemberId: obj ? strOrSnake(obj, "assigneeMemberId", "assignee_member_id") : null,
    assigneeName: obj ? strOrSnake(obj, "assigneeName", "assignee_name") : null,
    workItemNumber,
    workItemVerifiedByServer,
    prNumber,
    prVerifiedByServer,
    mergeVerifiedByServer,
    agentStep: obj ? strOrSnake(obj, "agentStep", "agent_step") : null,
    dismissKind: dismissKind ?? (duplicateOfMessageId ? "duplicate" : null),
    dismissReason: obj ? strOrSnake(obj, "dismissReason", "dismiss_reason") : null,
    duplicateOfMessageId,
    decisionReversible,
    pauseKind,
    failureReason: obj ? strOrSnake(obj, "failureReason", "failure_reason") : null,
  };
}

/**
 * Parses a standalone server `signal_state` snapshot (ADR-0235 D1 · D5).
 * Returns `null` when `raw` is not an object or lacks a recognized `status`.
 */
export function parseSignalStateSnapshot(raw: unknown): SignalStateSnapshot | null {
  const obj = record(raw);
  if (obj === null) return null;
  if (parseSignalStatus(obj.status) === null) return null;
  return parseStateSnapshot(obj);
}

/**
 * Resolves the active state snapshot for an immutable signal message by overlaying
 * a separate server `signal_state` projection when supplied (ADR-0235 D1).
 */
export function resolveSignalState(
  base: SignalStateSnapshot,
  externalState?: SignalStateSnapshot | null
): SignalStateSnapshot {
  return externalState ?? base;
}

/**
 * Looks up an external `signal_state` snapshot by `signalId` or `messageId`
 * (tolerating UUID case differences across REST/realtime sources).
 */
export function lookupSignalState(
  states: ReadonlyMap<string, SignalStateSnapshot> | null | undefined,
  signalId: string,
  messageId: string
): SignalStateSnapshot | undefined {
  if (!states || states.size === 0) return undefined;
  const direct =
    states.get(signalId) ??
    states.get(messageId) ??
    states.get(signalId.toLowerCase()) ??
    states.get(messageId.toLowerCase());
  if (direct !== undefined) return direct;
  for (const [key, value] of states) {
    if (uuidEq(key, signalId) || uuidEq(key, messageId)) return value;
  }
  return undefined;
}

/**
 * Convenience lookup from a channel/thread message and an external `signal_state` map.
 * Returns `undefined` immediately for non-signal messages or empty maps.
 */
export function lookupMessageSignalState(
  message: Pick<Message, "id" | "props" | "state">,
  states: ReadonlyMap<string, SignalStateSnapshot> | null | undefined
): SignalStateSnapshot | undefined {
  if (!states || states.size === 0) return undefined;
  const sig = parseSignalMessage(message);
  if (sig === null) return undefined;
  return lookupSignalState(states, sig.id, message.id);
}

export type SignalControlAction = "pause" | "takeOver" | "revert";

/**
 * Validates the server-confirmed state returned by a signal control action
 * (`pause` / `takeOver` / `revert`, ADR-0235 D5).
 *
 * Security invariant:
 *   - Never synthesizes an optimistic local state transition when the handler
 *     returns `undefined` (void).
 *   - Rejects (`ok: false`, preserving `current`) any `null`, non-server origin,
 *     unverified status claim, or mismatched post-action status so a refused or
 *     spoofed response NEVER appears as a successful transition.
 */
export function applySignalControlResult(
  current: SignalStateSnapshot,
  action: SignalControlAction,
  result: SignalStateSnapshot | null | undefined | void
): { ok: boolean; state: SignalStateSnapshot } {
  if (result === undefined) {
    return { ok: true, state: current };
  }
  if (result === null) {
    return { ok: false, state: current };
  }
  if (result.statusOrigin !== "server") {
    return { ok: false, state: current };
  }
  const effective = resolveEffectiveSignalStatus(result);
  if (effective !== result.status) {
    return { ok: false, state: current };
  }
  if (action === "pause" && effective !== "paused") {
    return { ok: false, state: current };
  }
  if (action === "takeOver" && effective !== "handed_off") {
    return { ok: false, state: current };
  }
  if (action === "revert" && effective === "dismissed") {
    return { ok: false, state: current };
  }
  return { ok: true, state: result };
}

/**
 * Parses a server-owned inbound signal from either:
 *   1. ADR-0235 D1 `props.signal` envelope (`v: 1`, `trust: "external"`), or
 *   2. Live engine `webhook_ingress.rs` server-owned provenance (`props.source === "external_webhook"`
 *      with `webhook_installation_id`, `webhook_label`, `webhook_mode`, `webhook_has_raw_payload`,
 *      `webhook_redacted_count`, `webhook_truncated_string_count`).
 *
 * Returns `null` for ordinary human/agent messages, deleted rows, or malformed envelopes.
 */
export function parseSignalMessage(
  message: Pick<Message, "props" | "state"> & { id?: string }
): SignalMessageInfo | null {
  if (message.state === "deleted") return null;
  const props = record(message.props);
  if (props === null) return null;

  const sig = record(props.signal);
  if (sig !== null) {
    if (num(sig, "v") !== 1) return null;
    if (str(sig, "trust") !== "external") return null;
    const id = str(sig, "id")?.trim();
    const origin = record(sig.origin);
    const addressLabel = origin ? str(origin, "label")?.trim() : undefined;
    const addressId = origin ? (strOrSnake(origin, "addressId", "address_id") ?? "") : "";
    if (!id || !addressLabel) return null;

    const payloadObj = record(sig.payload);
    const maskedCount = Math.max(
      0,
      Math.floor(
        (payloadObj
          ? (numOrSnake(payloadObj, "redactedCount", "redacted_count") ??
            numOrSnake(payloadObj, "maskedCount", "masked"))
          : null) ?? 0
      )
    );
    const bytes = Math.max(
      0,
      Math.floor((payloadObj ? numOrSnake(payloadObj, "payloadBytes", "bytes") : null) ?? 0)
    );
    const truncatedValues = payloadObj
      ? (numOrSnake(payloadObj, "truncatedStringCount", "truncated_string_count") ??
        numOrSnake(payloadObj, "truncatedValues", "truncated_values") ??
        0)
      : 0;
    const truncated16k =
      truncatedValues > 0 ||
      (payloadObj ? boolOrSnake(payloadObj, "truncated16k", "truncated") : null) === true;
    const expired30d =
      (payloadObj ? boolOrSnake(payloadObj, "expired30d", "expired") : null) === true;
    const expiresAtMs = payloadObj ? numOrSnake(payloadObj, "expiresAtMs", "expires_at_ms") : null;
    const stored = (payloadObj ? bool(payloadObj, "stored") : undefined) ?? !expired30d;

    const rawState = sig.state ?? props.signalState ?? props.signal_state;

    return {
      id,
      originKind: parseOriginKind(origin ? str(origin, "kind") : undefined),
      originFormat: "signal_envelope",
      addressId,
      addressLabel,
      signalType: str(sig, "type")?.trim() || "other",
      severity: parseSeverity(str(sig, "severity")),
      groupKey: strOrSnake(sig, "groupKey", "group_key"),
      sourceUrl: safeSignalSourceUrl(sig.sourceUrl ?? sig.source_url),
      trust: "external",
      isTest: boolOrSnake(sig, "isTest", "test") === true,
      payload: {
        stored,
        maskedCount,
        bytes,
        truncated16k,
        expired30d,
        ...(expiresAtMs !== null ? { expiresAtMs } : {}),
      },
      state: parseStateSnapshot(rawState),
    };
  }

  // Live engine webhook_ingress.rs format (`source: "external_webhook"` written LAST by server).
  if (str(props, "source") === "external_webhook") {
    const addressId = str(props, "webhook_installation_id")?.trim() ?? "";
    const addressLabel = str(props, "webhook_label")?.trim() ?? "";
    if (!addressId || !addressLabel) return null;

    const hasRawPayload = bool(props, "webhook_has_raw_payload") === true;
    const maskedCount = Math.max(0, Math.floor(num(props, "webhook_redacted_count") ?? 0));
    const truncatedStringCount = Math.max(
      0,
      Math.floor(num(props, "webhook_truncated_string_count") ?? 0)
    );
    const expiresAtMs = numOrSnake(
      props,
      "webhookRawPayloadExpiresAtMs",
      "webhook_raw_payload_expires_at_ms"
    );
    const rawState = props.signalState ?? props.signal_state;
    const parsedState =
      rawState !== undefined
        ? parseStateSnapshot(rawState)
        : {
            ...parseStateSnapshot(undefined),
            status: "received" as const,
            statusOrigin: "server" as const,
          };

    return {
      id: message.id?.trim() || addressId,
      originKind: "webhook",
      originFormat: "webhook_props",
      addressId,
      addressLabel,
      signalType: str(props, "webhook_signal_type")?.trim() || "other",
      severity: parseSeverity(str(props, "webhook_severity")),
      groupKey: strOrSnake(props, "webhookGroupKey", "webhook_group_key"),
      sourceUrl: safeSignalSourceUrl(props.webhook_source_url ?? props.source_url),
      trust: "external",
      isTest: boolOrSnake(props, "webhookIsTest", "webhook_is_test") === true,
      payload: {
        stored: hasRawPayload,
        maskedCount,
        bytes: 0,
        truncated16k: truncatedStringCount > 0,
        expired30d: false,
        ...(expiresAtMs !== null ? { expiresAtMs } : {}),
      },
      state: parsedState,
    };
  }

  return null;
}

/** True when the message is a server-tagged inbound external signal. */
export function isSignalMessage(
  message: Pick<Message, "props" | "state"> & { id?: string }
): boolean {
  return parseSignalMessage(message) !== null;
}

/**
 * Grouping identity for author-group and bubble-shape breaks:
 * prevents a signal from merging with an ordinary message, a different webhook
 * address, or a test signal with a production signal.
 */
export function signalGroupingKey(row: {
  props?: Message["props"];
  state?: Message["state"];
  id?: string;
  signalGroupKey?: string | null;
}): string | null {
  if (row.signalGroupKey !== undefined) return row.signalGroupKey;
  const sig = parseSignalMessage({ props: row.props, state: row.state, id: row.id });
  if (sig === null) return null;
  return `${sig.originKind}|${sig.addressId}|${sig.addressLabel}|${sig.isTest ? "1" : "0"}`;
}

/** True when this signal carries a raw payload (stored or recorded as 30d expired). */
export function hasSignalRawPayload(signal: SignalMessageInfo): boolean {
  return signal.payload.stored || signal.payload.expired30d;
}

/**
 * Determines 30-day raw-payload expiry strictly from metadata already delivered
 * to an authorized channel member (NEVER inferred from an HTTP 404).
 */
export function isSignalRawPayloadExpired(
  signal: Pick<SignalMessageInfo, "originFormat" | "payload">,
  messageCreatedAtMs?: number | null,
  nowMs: number = Date.now()
): boolean {
  if (signal.payload.expired30d) return true;
  if (
    signal.payload.expiresAtMs !== undefined &&
    signal.payload.expiresAtMs !== null &&
    Number.isFinite(signal.payload.expiresAtMs)
  ) {
    return nowMs >= signal.payload.expiresAtMs;
  }
  if (
    signal.originFormat === "webhook_props" &&
    signal.payload.stored &&
    typeof messageCreatedAtMs === "number" &&
    Number.isFinite(messageCreatedAtMs) &&
    messageCreatedAtMs > 0
  ) {
    return nowMs - messageCreatedAtMs >= SIGNAL_RAW_RETENTION_MS;
  }
  return false;
}

/** Code-point safe truncation without adding markup or altering plain text semantics. */
export function clampCodePoints(text: string, maxChars: number): string {
  const chars = Array.from(text);
  if (chars.length <= maxChars) return text;
  return chars.slice(0, maxChars).join("");
}

export interface SignalSummaryLines {
  /** First line (up to 120 code points), strictly plain text. */
  headline: string;
  /** Optional second line (up to 300 code points), strictly plain text. */
  detail: string | null;
}

/**
 * Formats a signal message's body as strictly plain-text 120-char headline +
 * 300-char detail (ADR-0235 D3). Falls back to localized "{label}에서 신호가 들어왔어요"
 * when body is empty. Never executes markdown, mentions, commands, or link previews.
 */
export function formatSignalSummary(
  formatMessage: FormatMessage,
  body: string | undefined,
  addressLabel: string
): SignalSummaryLines {
  const lines = (body ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  if (lines.length === 0) {
    return {
      headline: clampCodePoints(
        formatMessage("timeline.signal.fallbackSummary", { label: addressLabel }),
        SIGNAL_HEADLINE_MAX_CHARS
      ),
      detail: null,
    };
  }

  const headline = clampCodePoints(lines[0]!, SIGNAL_HEADLINE_MAX_CHARS);
  const rest = lines.slice(1).join(" ").trim();
  const detail = rest.length > 0 ? clampCodePoints(rest, SIGNAL_DETAIL_MAX_CHARS) : null;
  return { headline, detail };
}

/**
 * Grouping helper (ADR-0235 D4): server-assigned `rootId` is always authoritative
 * for actual thread placement. When `incoming.rootId` is absent, this pure helper
 * resolves a matching root signal by `(addressId, groupKey)` within the channel.
 */
export function resolveSignalGroupRootId(
  incoming: Pick<Message, "id" | "rootId" | "props" | "state">,
  channelMessages: readonly Pick<Message, "id" | "rootId" | "props" | "state">[]
): string | null {
  if (incoming.rootId) return incoming.rootId;
  const sig = parseSignalMessage(incoming);
  if (!sig || !sig.groupKey) return null;
  for (const existing of channelMessages) {
    if (existing.id === incoming.id || existing.rootId) continue;
    const existingSig = parseSignalMessage(existing);
    if (
      existingSig &&
      existingSig.groupKey === sig.groupKey &&
      existingSig.addressId === sig.addressId
    ) {
      return existing.id;
    }
  }
  return null;
}

export type SignalStatusKind =
  | "received"
  | "triaging"
  | "work_opened"
  | "working"
  | "pr_opened"
  | "awaiting_merge"
  | "resolved"
  | "dismissed_not_task"
  | "dismissed_duplicate"
  | "handed_off"
  | "paused_limit"
  | "paused_automation"
  | "failed";

export interface ResolvedSignalStatusLine {
  kind: SignalStatusKind;
  /** The single rendered status sentence. */
  text: string;
  /** Whether an agent-reported step/decision is included (drawn separately from server facts). */
  includesAgentReport: boolean;
  /** Non-null when `kind === "dismissed_duplicate"` and an earlier signal message id exists. */
  earlierSignalMessageId: string | null;
  /** True when the assignee/admin can revert this decision. */
  canRevertDecision: boolean;
}

function safeServerFallbackStatus(
  state: SignalStateSnapshot,
  defaultFallback: SignalStatus
): SignalStatus {
  const candidate = state.serverVerifiedStatus;
  if (!candidate) return defaultFallback;
  if (
    candidate === "work_opened" &&
    (!state.workItemVerifiedByServer || state.workItemNumber === null || state.workItemNumber <= 0)
  ) {
    return defaultFallback;
  }
  if (
    candidate === "pr_opened" &&
    (!state.prVerifiedByServer || state.prNumber === null || state.prNumber <= 0)
  ) {
    return defaultFallback;
  }
  if (candidate === "resolved" && !state.mergeVerifiedByServer) {
    return defaultFallback;
  }
  return candidate;
}

/**
 * Resolves the effective status after enforcing the ADR-0235 D5 server-truth
 * boundary. Shared by both status-line rendering AND control authorization so
 * an unverified report can NEVER claim work/PR/merge OR disable human controls.
 */
export function resolveEffectiveSignalStatus(state: SignalStateSnapshot): SignalStatus {
  let effectiveStatus: SignalStatus = state.status;
  if (
    effectiveStatus === "work_opened" &&
    (state.workItemVerifiedByServer !== true ||
      state.statusOrigin !== "server" ||
      state.workItemNumber === null ||
      state.workItemNumber <= 0)
  ) {
    effectiveStatus = safeServerFallbackStatus(state, "triaging");
  } else if (
    effectiveStatus === "pr_opened" &&
    (!state.prVerifiedByServer || state.statusOrigin !== "server" || state.prNumber === null)
  ) {
    effectiveStatus = safeServerFallbackStatus(state, "working");
  } else if (
    effectiveStatus === "resolved" &&
    (!state.mergeVerifiedByServer || state.statusOrigin !== "server")
  ) {
    effectiveStatus = safeServerFallbackStatus(state, "awaiting_merge");
  } else if (effectiveStatus === "paused" && state.statusOrigin !== "server") {
    effectiveStatus = safeServerFallbackStatus(state, "working");
  }
  return effectiveStatus;
}

/**
 * Resolves the single status line across all 13 S3 sentences (ADR-0235 D5):
 * 7 mainline stages + 6 side-path sentences (4 side-path kinds).
 *
 * Security invariant: an agent report or unverified/missing-origin payload can
 * NEVER produce `work_opened`, `pr_opened`, `resolved` (merged), or `paused`.
 */
export function resolveSignalStatusLine(
  formatMessage: FormatMessage,
  state: SignalStateSnapshot,
  names?: { agentName?: string | null; assigneeName?: string | null }
): ResolvedSignalStatusLine {
  const agent = (names?.agentName ?? state.agentName ?? "").trim() || "-";
  const assignee = (names?.assigneeName ?? state.assigneeName ?? "").trim() || "-";

  const effectiveStatus = resolveEffectiveSignalStatus(state);

  switch (effectiveStatus) {
    case "received":
      return {
        kind: "received",
        text: formatMessage("timeline.signal.statusReceived"),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "triaging":
      return {
        kind: "triaging",
        text: formatMessage("timeline.signal.statusTriaging", { agent }),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "work_opened":
      return {
        kind: "work_opened",
        text: formatMessage("timeline.signal.statusWorkOpened", {
          number: String(state.workItemNumber!),
          assignee,
        }),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "working": {
      const step = state.agentStep?.trim() ?? "";
      return {
        kind: "working",
        text:
          step.length > 0
            ? formatMessage("timeline.signal.statusWorkingStep", { agent, step })
            : formatMessage("timeline.signal.statusWorking", { agent }),
        includesAgentReport: step.length > 0,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    }
    case "pr_opened":
      return {
        kind: "pr_opened",
        text: formatMessage("timeline.signal.statusPrOpened", {
          number: String(state.prNumber!),
        }),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "awaiting_merge":
      return {
        kind: "awaiting_merge",
        text: formatMessage("timeline.signal.statusAwaitingMerge", { assignee }),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "resolved":
      return {
        kind: "resolved",
        text: formatMessage("timeline.signal.statusResolvedMerged"),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "dismissed": {
      if (state.dismissKind === "duplicate") {
        return {
          kind: "dismissed_duplicate",
          text: formatMessage("timeline.signal.statusDismissedDuplicate"),
          includesAgentReport: true,
          earlierSignalMessageId: state.duplicateOfMessageId,
          canRevertDecision: state.decisionReversible,
        };
      }
      return {
        kind: "dismissed_not_task",
        text: formatMessage("timeline.signal.statusDismissedNotTask", {
          reason: state.dismissReason?.trim() || "-",
        }),
        includesAgentReport: true,
        earlierSignalMessageId: null,
        canRevertDecision: state.decisionReversible,
      };
    }
    case "handed_off":
      return {
        kind: "handed_off",
        text: formatMessage("timeline.signal.statusHandedOff", { assignee }),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    case "paused": {
      if (state.pauseKind === "automation_paused") {
        return {
          kind: "paused_automation",
          text: formatMessage("timeline.signal.statusPausedAutomation"),
          includesAgentReport: false,
          earlierSignalMessageId: null,
          canRevertDecision: false,
        };
      }
      return {
        kind: "paused_limit",
        text: formatMessage("timeline.signal.statusPausedLimit"),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
    }
    case "failed":
      return {
        kind: "failed",
        text: formatMessage("timeline.signal.statusFailed", {
          reason: state.failureReason?.trim() || "-",
        }),
        includesAgentReport: false,
        earlierSignalMessageId: null,
        canRevertDecision: false,
      };
  }
}

export interface SignalViewerMembership {
  viewerMemberId: string | null;
  viewerRole: MembershipRole | null;
  viewerIsAgent: boolean;
  viewerIsHuman: boolean;
  viewerStatus: string | null;
  viewerWorkspaceId: string | null;
  isChannelActiveMember: boolean;
}

/**
 * Derives fail-closed viewer membership and channel eligibility from the loaded
 * workspace directory and session (ADR-0235 D2 · D3 · D5).
 *
 * When the roster is not loaded, the member is suspended/left/agent, the
 * workspace mismatches, or the channel is missing from `channelIds`, all
 * eligibility flags fail closed (`false` / `null`).
 */
export function resolveSignalViewerMembership(opts: {
  workspaceId: string | null | undefined;
  channelId: string | null | undefined;
  viewerMember: Pick<
    RosterMember,
    "id" | "workspaceId" | "kind" | "status" | "role" | "channelIds"
  > | null;
  sessionMember?: { id: string; workspaceId: string; kind: "human" | "agent" } | null;
  /** When true, skips session-id equality check (used only by unit tests overriding viewerId). */
  viewerIdOverridden?: boolean;
  /** Optional explicit host channel-membership signal; `false` always closes access. */
  hostChannelActive?: boolean;
}): SignalViewerMembership {
  const sessionIsAgent = opts.sessionMember?.kind === "agent";
  if (!opts.workspaceId || !opts.channelId || !opts.viewerMember) {
    return {
      viewerMemberId: opts.viewerMember?.id ?? null,
      viewerRole: null,
      viewerIsAgent: sessionIsAgent,
      viewerIsHuman: false,
      viewerStatus: null,
      viewerWorkspaceId: null,
      isChannelActiveMember: false,
    };
  }

  const sameWorkspace =
    uuidEq(opts.viewerMember.workspaceId, opts.workspaceId) &&
    (opts.sessionMember
      ? uuidEq(opts.sessionMember.workspaceId, opts.workspaceId) &&
        (opts.viewerIdOverridden === true || uuidEq(opts.sessionMember.id, opts.viewerMember.id))
      : true);

  const isAgent = opts.viewerMember.kind === "agent" || sessionIsAgent;
  const isHuman =
    !isAgent &&
    opts.viewerMember.kind === "human" &&
    (opts.sessionMember ? opts.sessionMember.kind === "human" : true);
  const isActive = opts.viewerMember.status === "active";
  const inChannel = opts.viewerMember.channelIds.some((id) => uuidEq(id, opts.channelId!));
  const hostAllowed = opts.hostChannelActive !== false;

  return {
    viewerMemberId: opts.viewerMember.id,
    viewerRole: sameWorkspace && isActive ? (opts.viewerMember.role ?? null) : null,
    viewerIsAgent: isAgent,
    viewerIsHuman: isHuman,
    viewerStatus: opts.viewerMember.status,
    viewerWorkspaceId: opts.viewerMember.workspaceId,
    isChannelActiveMember: sameWorkspace && isHuman && isActive && inChannel && hostAllowed,
  };
}

export interface SignalControlContext {
  viewerMemberId: string | null | undefined;
  viewerRole: MembershipRole | null | undefined;
  viewerIsAgent?: boolean;
  /** When provided, must be `true` (human); `false`/`null` fails closed. */
  viewerIsHuman?: boolean | null;
  /** When provided, must be `"active"`; missing/suspended fails closed. */
  viewerStatus?: string | null;
  /** When provided, viewer's workspace must match the current workspace. */
  workspaceId?: string | null;
  viewerWorkspaceId?: string | null;
  /** When explicitly `false`, control is denied even if role or assignee matches. */
  isChannelActiveMember?: boolean;
  assignedHumanId: string | null | undefined;
}

/**
 * Only the verified active assigned human or a verified active human workspace
 * owner/admin can pause, take over, or revert an agent decision (ADR-0235 D5).
 * Fails closed when role, human kind, active status, workspace, or channel
 * membership is unconfirmed or revoked.
 */
export function canControlSignal(ctx: SignalControlContext): boolean {
  if (ctx.viewerIsAgent === true) return false;
  if (ctx.viewerIsHuman !== undefined && ctx.viewerIsHuman !== true) return false;
  if (ctx.viewerStatus !== undefined && ctx.viewerStatus !== "active") return false;
  if (
    (ctx.workspaceId !== undefined || ctx.viewerWorkspaceId !== undefined) &&
    (!ctx.workspaceId || !ctx.viewerWorkspaceId || !uuidEq(ctx.workspaceId, ctx.viewerWorkspaceId))
  ) {
    return false;
  }
  if (ctx.isChannelActiveMember === false) return false;
  if (!ctx.viewerMemberId) return false;
  if (ctx.viewerRole === "owner" || ctx.viewerRole === "admin") return true;
  if (ctx.viewerRole !== "member") return false;
  return Boolean(ctx.assignedHumanId && uuidEq(ctx.viewerMemberId, ctx.assignedHumanId));
}

export interface SignalAvailableActions {
  canPause: boolean;
  canTakeOver: boolean;
  canRevertDecision: boolean;
  earlierSignalMessageId: string | null;
}

export function signalAvailableActions(
  state: SignalStateSnapshot,
  ctx: SignalControlContext
): SignalAvailableActions {
  const allowed = canControlSignal(ctx);
  const effectiveStatus = resolveEffectiveSignalStatus(state);
  const terminal = effectiveStatus === "resolved" || effectiveStatus === "handed_off";
  return {
    canPause: allowed && !terminal && effectiveStatus !== "paused",
    canTakeOver: allowed && !terminal,
    canRevertDecision: allowed && effectiveStatus === "dismissed" && state.decisionReversible,
    earlierSignalMessageId:
      effectiveStatus === "dismissed" && state.dismissKind === "duplicate"
        ? state.duplicateOfMessageId
        : null,
  };
}

export type SignalSurface = "web" | "desktop" | "phone";

/**
 * Raw masked payload viewing is allowed ONLY on web and desktop, and ONLY for
 * verified active human members of the signal's workspace & channel (ADR-0235 D3).
 * On phone, this always returns `false` (phone shows only a 1-line notice).
 */
export function canViewSignalRawPayload(opts: {
  surface: SignalSurface;
  isChannelActiveMember: boolean;
  viewerIsAgent?: boolean;
  viewerIsHuman?: boolean | null;
  viewerStatus?: string | null;
  workspaceId?: string | null;
  viewerWorkspaceId?: string | null;
}): boolean {
  if (opts.surface === "phone") return false;
  if (opts.viewerIsAgent === true) return false;
  if (opts.viewerIsHuman !== undefined && opts.viewerIsHuman !== true) return false;
  if (opts.viewerStatus !== undefined && opts.viewerStatus !== "active") return false;
  if (
    (opts.workspaceId !== undefined || opts.viewerWorkspaceId !== undefined) &&
    (!opts.workspaceId || !opts.viewerWorkspaceId || !uuidEq(opts.workspaceId, opts.viewerWorkspaceId))
  ) {
    return false;
  }
  return opts.isChannelActiveMember === true;
}

export interface SignalRawPayloadView {
  signalId: string;
  /** Message ID when returned by `GET /v1/workspaces/{ws}/messages/{id}/webhook-payload`. */
  messageId?: string | null;
  /** Masked JSON string (null when expired after 30 days). */
  maskedJson: string | null;
  maskedCount: number;
  truncated16k: boolean;
  expired30d: boolean;
  /** Plain-text validated http(s) URL, never a clickable link and zero copy buttons. */
  sourceUrl: string | null;
  /** Server-provided retention expiry timestamp (ms since epoch), when present. */
  expiresAtMs?: number | null;
}

/**
 * Parses the masked raw payload response from the server, supporting both the
 * live engine `WebhookRawPayloadResponse` (`messageId`, `payload`, `redactedCount`,
 * `truncatedStringCount`, `expiresAtMs`) and ADR-0235 signal raw payload fields.
 * Always validates `sourceUrl` via `safeSignalSourceUrl`.
 */
export function parseSignalRawPayload(
  raw: unknown,
  nowMs?: number
): SignalRawPayloadView | null {
  const obj = record(raw);
  if (obj === null) return null;
  const messageId = strOrSnake(obj, "messageId", "message_id");
  const signalId = strOrSnake(obj, "signalId", "signal_id") ?? messageId;
  if (!signalId) return null;

  const expiresAtMs = numOrSnake(obj, "expiresAtMs", "expires_at_ms");
  const expiredByTimestamp =
    expiresAtMs !== null && nowMs !== undefined && Number.isFinite(nowMs) && nowMs >= expiresAtMs;
  const expired30d =
    boolOrSnake(obj, "expired30d", "expired") === true ||
    str(obj, "status") === "expired" ||
    expiredByTimestamp;

  const maskedCount = Math.max(
    0,
    Math.floor(
      numOrSnake(obj, "redactedCount", "redacted_count") ??
        numOrSnake(obj, "maskedCount", "masked_count") ??
        num(obj, "masked") ??
        0
    )
  );
  const truncatedValues =
    numOrSnake(obj, "truncatedStringCount", "truncated_string_count") ??
    numOrSnake(obj, "truncatedValues", "truncated_values") ??
    0;
  const truncated16k =
    truncatedValues > 0 || boolOrSnake(obj, "truncated16k", "truncated") === true;
  const rawPayload = obj.maskedPayload ?? obj.masked_payload ?? obj.payload;
  let maskedJson: string | null = null;
  if (!expired30d && rawPayload !== undefined && rawPayload !== null) {
    maskedJson =
      typeof rawPayload === "string" ? rawPayload : JSON.stringify(rawPayload, null, 2);
  }
  return {
    signalId,
    ...(messageId !== null ? { messageId } : {}),
    maskedJson,
    maskedCount,
    truncated16k,
    expired30d,
    sourceUrl: safeSignalSourceUrl(obj.sourceUrl ?? obj.source_url),
    ...(expiresAtMs !== null ? { expiresAtMs } : {}),
  };
}

/**
 * Raw payload / signal-raw marker field names forbidden from projections destined
 * for search, push notifications, or team memory (ADR-0235 D3).
 */
export const SIGNAL_RAW_FORBIDDEN_FIELDS = [
  "rawPayload",
  "raw_payload",
  "maskedPayload",
  "masked_payload",
  "signalRaw",
  "signal_raw",
  "webhookRawPayload",
  "webhook_raw_payload",
] as const;

const FORBIDDEN_FIELD_SET: ReadonlySet<string> = new Set(SIGNAL_RAW_FORBIDDEN_FIELDS);

export function containsSignalRawMarker(value: unknown): boolean {
  if (value === null || value === undefined || typeof value !== "object") return false;
  const seen = new Set<object>();
  const stack: object[] = [value];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (seen.has(current)) continue;
    seen.add(current);
    if (Array.isArray(current)) {
      for (const item of current) {
        if (item !== null && typeof item === "object") stack.push(item);
      }
      continue;
    }
    const obj = current as Record<string, unknown>;
    for (const key of Object.keys(obj)) {
      const entry = obj[key];
      if (FORBIDDEN_FIELD_SET.has(key) && entry !== undefined) return true;
      if (entry !== null && typeof entry === "object") stack.push(entry);
    }
  }
  return false;
}
