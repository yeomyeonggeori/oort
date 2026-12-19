import type { LocaleService } from "../../i18n/context";
import type { Message, MembershipRole } from "../../lib/api";
import { uuidEq } from "../../lib/api";
import { bool, num, record, str } from "../../lib/wire";

// =============================================================================
// Inbound signal message model (ADR-0235 D1 · D3 · D5 · D7 · D10, #7468 wh-U1).
//
// Pure, platform-agnostic rules shared by web, desktop, and phone:
//   - Server-owned `props.signal` envelope parsing (`v: 1`, `trust: "external"`).
//   - Plaintext summary clamping (120-char headline + 300-char detail) with
//     zero markdown/mention/command/unfurl execution.
//   - 13 status sentences (7 mainline + 4 side-path kinds) with strict server
//     vs agent-report separation: an agent report alone can NEVER display PR
//     opened or merge completed.
//   - Authorization for signal actions (assigned human + workspace owner/admin)
//     and masked raw payload viewing (web/desktop active channel member only;
//     phone shows only a 1-line notice).
//   - Safe `source_url` validation (`http:`/`https:` only, plain text, no copy).
// =============================================================================

type FormatMessage = LocaleService["formatMessage"];

export type SignalOriginKind = "webhook" | "github" | "connector";
export type SignalTrust = "external";
export type SignalSeverity = "notice" | "normal" | "urgent";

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
export type SignalStatusOrigin = "server" | "agent_report";

export const SIGNAL_HEADLINE_MAX_CHARS = 120;
export const SIGNAL_DETAIL_MAX_CHARS = 300;
export const SIGNAL_RAW_RETENTION_DAYS = 30;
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
}

export interface SignalStateSnapshot {
  status: SignalStatus;
  /** Server fact vs agent self-report. Agent report alone cannot assert PR or merge. */
  statusOrigin: SignalStatusOrigin;
  /** Last server-verified status to fall back to when an agent report tries to assert PR/merge. */
  serverVerifiedStatus?: SignalStatus;
  agentMemberId: string | null;
  agentName: string | null;
  assigneeMemberId: string | null;
  assigneeName: string | null;
  workItemNumber: number | null;
  /** PR number recorded by the server's branch/PR gate (never from agent report alone). */
  prNumber: number | null;
  /** True only when the server verified the PR creation. */
  prVerifiedByServer: boolean;
  /** True only when the server verified the merge/resolution. */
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
  if (raw === "notice" || raw === "normal" || raw === "urgent") return raw;
  return "normal";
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
  const statusOrigin: SignalStatusOrigin =
    statusOriginRaw === "agent_report" ? "agent_report" : "server";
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

  const prNumber = obj ? numOrSnake(obj, "prNumber", "pr_number") : null;
  const prVerifiedExplicit = obj
    ? boolOrSnake(obj, "prVerifiedByServer", "pr_verified_by_server")
    : null;
  const mergeVerifiedExplicit = obj
    ? boolOrSnake(obj, "mergeVerifiedByServer", "merge_verified_by_server")
    : null;

  const prVerifiedByServer =
    statusOrigin !== "agent_report" &&
    prNumber !== null &&
    prNumber > 0 &&
    prVerifiedExplicit !== false;
  const mergeVerifiedByServer =
    statusOrigin !== "agent_report" && mergeVerifiedExplicit !== false;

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
    workItemNumber: obj ? numOrSnake(obj, "workItemNumber", "work_item_number") : null,
    prNumber: prNumber !== null && prNumber > 0 ? Math.floor(prNumber) : null,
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
 * Parses the server-owned `props.signal` envelope on a message (ADR-0235 D1).
 * Returns `null` for ordinary human/agent messages or malformed envelopes.
 */
export function parseSignalMessage(message: Pick<Message, "props" | "state">): SignalMessageInfo | null {
  if (message.state === "deleted") return null;
  const props = record(message.props);
  if (props === null) return null;
  const sig = record(props.signal);
  if (sig === null) return null;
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
      (payloadObj ? numOrSnake(payloadObj, "maskedCount", "masked") : null) ?? 0
    )
  );
  const bytes = Math.max(0, Math.floor((payloadObj ? num(payloadObj, "bytes") : undefined) ?? 0));
  const truncatedValues = payloadObj
    ? (numOrSnake(payloadObj, "truncatedValues", "truncated_values") ?? 0)
    : 0;
  const truncated16k =
    truncatedValues > 0 ||
    (payloadObj ? boolOrSnake(payloadObj, "truncated16k", "truncated") : null) === true;
  const expired30d =
    (payloadObj ? boolOrSnake(payloadObj, "expired30d", "expired") : null) === true;
  const stored = (payloadObj ? bool(payloadObj, "stored") : undefined) ?? !expired30d;

  const rawState = sig.state ?? props.signalState ?? props.signal_state;

  return {
    id,
    originKind: parseOriginKind(origin ? str(origin, "kind") : undefined),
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
    },
    state: parseStateSnapshot(rawState),
  };
}

/** True when the message is a server-tagged inbound external signal. */
export function isSignalMessage(message: Pick<Message, "props" | "state">): boolean {
  return parseSignalMessage(message) !== null;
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
 * Grouping helper (ADR-0235 D4): when a second signal arrives with the same
 * `group_key` as an existing root signal in the channel, returns that first
 * signal's message id so it lands in the first signal's thread.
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

/**
 * Resolves the single status line across all 13 S3 sentences (ADR-0235 D5):
 * 7 mainline stages + 6 side-path sentences (4 side-path kinds).
 *
 * Security invariant: an agent report alone (`statusOrigin === "agent_report"` or
 * unverified server flag) can NEVER produce `pr_opened` or `resolved` (merged).
 */
export function resolveSignalStatusLine(
  formatMessage: FormatMessage,
  state: SignalStateSnapshot,
  names?: { agentName?: string | null; assigneeName?: string | null }
): ResolvedSignalStatusLine {
  const agent = (names?.agentName ?? state.agentName ?? "").trim() || "-";
  const assignee = (names?.assigneeName ?? state.assigneeName ?? "").trim() || "-";

  // Enforce server-truth boundary: agent report alone cannot claim PR opened or merge done.
  let effectiveStatus: SignalStatus = state.status;
  if (
    effectiveStatus === "pr_opened" &&
    (!state.prVerifiedByServer || state.statusOrigin === "agent_report" || state.prNumber === null)
  ) {
    effectiveStatus =
      state.serverVerifiedStatus &&
      state.serverVerifiedStatus !== "pr_opened" &&
      state.serverVerifiedStatus !== "resolved"
        ? state.serverVerifiedStatus
        : "working";
  } else if (
    effectiveStatus === "resolved" &&
    (!state.mergeVerifiedByServer || state.statusOrigin === "agent_report")
  ) {
    effectiveStatus =
      state.serverVerifiedStatus &&
      state.serverVerifiedStatus !== "resolved" &&
      state.serverVerifiedStatus !== "pr_opened"
        ? state.serverVerifiedStatus
        : "awaiting_merge";
  }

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
          number: String(state.workItemNumber ?? 0),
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

export interface SignalControlContext {
  viewerMemberId: string | null | undefined;
  viewerRole: MembershipRole | null | undefined;
  viewerIsAgent?: boolean;
  assignedHumanId: string | null | undefined;
}

/**
 * Only the assigned human or a human workspace owner/admin can pause, take over,
 * or revert an agent decision on a signal (ADR-0235 D5).
 */
export function canControlSignal(ctx: SignalControlContext): boolean {
  if (ctx.viewerIsAgent === true) return false;
  if (!ctx.viewerMemberId) return false;
  if (ctx.viewerRole === "owner" || ctx.viewerRole === "admin") return true;
  if (ctx.viewerRole === "guest") return false;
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
  const terminal = state.status === "resolved" || state.status === "handed_off";
  return {
    canPause: allowed && !terminal && state.status !== "paused",
    canTakeOver: allowed && !terminal,
    canRevertDecision: allowed && state.status === "dismissed" && state.decisionReversible,
    earlierSignalMessageId:
      state.status === "dismissed" && state.dismissKind === "duplicate"
        ? state.duplicateOfMessageId
        : null,
  };
}

export type SignalSurface = "web" | "desktop" | "phone";

/**
 * Raw masked payload viewing is allowed ONLY on web and desktop, and ONLY for
 * current active members of the signal's channel (ADR-0235 D3).
 * On phone, this always returns `false` (phone shows only a 1-line notice).
 */
export function canViewSignalRawPayload(opts: {
  surface: SignalSurface;
  isChannelActiveMember: boolean;
}): boolean {
  if (opts.surface === "phone") return false;
  return opts.isChannelActiveMember === true;
}

export interface SignalRawPayloadView {
  signalId: string;
  /** Masked JSON string (null when expired after 30 days). */
  maskedJson: string | null;
  maskedCount: number;
  truncated16k: boolean;
  expired30d: boolean;
  /** Plain-text validated http(s) URL, never a clickable link and zero copy buttons. */
  sourceUrl: string | null;
}

/**
 * Parses the masked raw payload response from the server.
 * Always validates `sourceUrl` via `safeSignalSourceUrl` and distinguishes
 * masked count, 16KiB string truncation, and 30-day expiry.
 */
export function parseSignalRawPayload(raw: unknown): SignalRawPayloadView | null {
  const obj = record(raw);
  if (obj === null) return null;
  const signalId = strOrSnake(obj, "signalId", "signal_id");
  if (!signalId) return null;
  const expired30d =
    boolOrSnake(obj, "expired30d", "expired") === true || str(obj, "status") === "expired";
  const maskedCount = Math.max(
    0,
    Math.floor(numOrSnake(obj, "maskedCount", "masked_count") ?? num(obj, "masked") ?? 0)
  );
  const truncatedValues = numOrSnake(obj, "truncatedValues", "truncated_values") ?? 0;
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
    maskedJson,
    maskedCount,
    truncated16k,
    expired30d,
    sourceUrl: safeSignalSourceUrl(obj.sourceUrl ?? obj.source_url),
  };
}

/**
 * Strips any raw payload or signal-raw marker fields from projections destined
 * for search, push notifications, or team memory (ADR-0235 D3).
 */
export const SIGNAL_RAW_FORBIDDEN_FIELDS = [
  "rawPayload",
  "raw_payload",
  "maskedPayload",
  "masked_payload",
  "signalRaw",
  "signal_raw",
] as const;

export function containsSignalRawMarker(recordObj: Record<string, unknown> | null | undefined): boolean {
  if (!recordObj) return false;
  return SIGNAL_RAW_FORBIDDEN_FIELDS.some((key) => key in recordObj && recordObj[key] !== undefined);
}
