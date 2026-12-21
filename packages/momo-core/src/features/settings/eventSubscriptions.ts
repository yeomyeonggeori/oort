// =============================================================================
// 이벤트 구독 — outbound event subscriptions (#1202 워커 V).
//
// Wire contract: docs/api/openapi.yaml `event-subscriptions` (4 operations,
// nothing new added here), server/Sources/MomoServer/Routes/EventSubscriptionRoutes.swift,
// server/Migrations/033_event_subscription.sql. Ported from the macOS client
// (MomoEventSubscriptionModels.swift + MomoEventSubscriptionSettingsView.swift),
// which stays the reference for the state machine and the failure copy.
//
// Its own file rather than an addition to ./api.ts and ./model.ts, for the same
// reason ./api.ts states about ./lib/api.ts: two #1202 workers edit the settings
// surface in one batch, and the shared modules are the files most likely to
// collide. It reuses `settingsRequest`, so there is still one transport and one
// auth path.
//
// Three boundaries this module exists to keep honest, all three read out of the
// migration rather than assumed:
//
//   1. SCOPE IS THE WORKSPACE. `enqueue_event_subscription_delivery` selects
//      `WHERE s.workspace_id = event_workspace_id` with no channel predicate, so
//      a subscription cannot be narrowed to one channel. A picker would be a
//      lie; the panel states the scope instead.
//   2. THE PAYLOAD LEAVES THE WORKSPACE. The mention and approval projections
//      carry `body` — the message text itself — to a third-party address. The
//      per-event copy below says so, because "멘션" alone does not.
//   3. THE SIGNING SECRET IS ANSWERED ONCE. `secret_ref` is derivation material
//      and the secret is never persisted, so the create response is the only
//      time it exists on this client. Nothing here logs it, stores it, or reads
//      it back, and no other response carries it.
// =============================================================================

import type { MessageService } from "../../i18n/types";
import { ApiError, uuidEq, type Channel } from "../../lib/api";
import { NetworkError, networkErrorMessage } from "../../lib/http";
import {
  bool,
  num,
  record,
  str,
  stringArrayField,
  WireShapeError,
} from "../../lib/wire";
import { settingsRequest } from "./api";

// --- 보내는 꼴 · 범위 · 상수 (ADR-0233 D2~D9) --------------------------------

export const SUBSCRIPTION_FORMATS = ["oort", "slack", "discord"] as const;
export type EventSubscriptionFormat = (typeof SUBSCRIPTION_FORMATS)[number];

export function isSubscriptionFormat(
  value: string | undefined
): value is EventSubscriptionFormat {
  return value === "oort" || value === "slack" || value === "discord";
}

export type EventSubscriptionScope = "workspace" | "channels";

export const DELIVERY_LOG_LIMIT = 50;
export const DELIVERY_REDELIVER_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
export const EVENT_SUBSCRIPTION_ROTATE_OVERLAP_SECONDS = 86_400;

/**
 * Whether the live server accepts wh-W3/W4 extended outbound fields (`scope`,
 * `channelIds`, `includeBody`) and `oort` v1 extended kinds
 * (`message.created`, `approval.resolved`, `subscription.disabled`).
 * Landed in `origin/track/uxui` via migrations 270 · 278 · 279 · 285 · 289
 * (`dto.rs` `CreateEventSubscriptionRequest`, `momo-webhook` `EVENT_KINDS`).
 */
export const OUTBOUND_EVENT_SCOPE_SUPPORTED = true;

/**
 * Closed set of event kinds accepted by the live server for `oort` v1
 * subscriptions (`momo-webhook/src/subscriptions.rs` `EVENT_KINDS`,
 * migrations 279 · 285). `slack` and `discord` only accept the 3 core
 * `EVENT_SUBSCRIPTION_KINDS`.
 */
export const OUTBOUND_SERVER_OORT_EVENT_KINDS = [
  "mention",
  "approval_request",
  "work.status_changed",
  "message.created",
  "approval.resolved",
  "subscription.disabled",
] as const;

export function offeredOutboundEventKinds(
  format: EventSubscriptionFormat,
  extendedScopeSupported: boolean = OUTBOUND_EVENT_SCOPE_SUPPORTED
): readonly OutboundStage1EventKind[] {
  if (!extendedScopeSupported || format !== "oort") {
    return EVENT_SUBSCRIPTION_KINDS;
  }
  return OUTBOUND_SERVER_OORT_EVENT_KINDS;
}

/** Stage-1 outbound event kinds offered on the create form (ADR-0233 D2). */
export const OUTBOUND_STAGE1_EVENT_KINDS = [
  "mention",
  "approval_request",
  "work.status_changed",
  "message.created",
  "approval.resolved",
  "signal.received",
  "signal.claimed",
  "signal.resolved",
  "system.signal.paused",
  "work_item.created",
  "work_item.assigned",
  "work_item.closed",
  "subscription.disabled",
] as const;

export type OutboundStage1EventKind = (typeof OUTBOUND_STAGE1_EVENT_KINDS)[number];

export function isBodyAlwaysIncludedKind(kind: string): boolean {
  return (
    kind === "mention" ||
    kind === "mention.created" ||
    kind === "approval_request" ||
    kind === "approval.requested"
  );
}

export function isBodyOptionalKind(kind: string): boolean {
  return kind === "message.created";
}

/** Whether a given kind carries message body text under the given includeBody and format settings. */
export function isBodyIncludedForKind(
  kind: string,
  includeBody: boolean,
  format: EventSubscriptionFormat = "oort"
): boolean {
  if (isBodyAlwaysIncludedKind(kind)) return true;
  if (format === "slack" || format === "discord") return false;
  if (isBodyOptionalKind(kind)) return includeBody;
  return false;
}

/** True if any subscribed kind on this subscription sends message body text. */
export function hasBodyEgress(subscription: {
  eventKinds: readonly string[];
  includeBody?: boolean;
  format?: EventSubscriptionFormat;
}): boolean {
  const includeBody = subscription.includeBody === true;
  const format = effectiveSubscriptionFormat(subscription);
  return subscription.eventKinds.some((kind) =>
    isBodyIncludedForKind(kind, includeBody, format)
  );
}

// --- 이벤트 종류 -------------------------------------------------------------

/**
 * The three kinds the server accepts, in the order they are offered.
 *
 * Closed set on the wire (`event_subscription_event_kinds_ck`), so the create
 * form offers exactly these. A subscription that came BACK carrying something
 * else is still rendered — see `eventKindLabel`.
 */
export const EVENT_SUBSCRIPTION_KINDS = [
  "mention",
  "approval_request",
  "work.status_changed",
] as const;

export type EventSubscriptionKind = (typeof EVENT_SUBSCRIPTION_KINDS)[number];

export function isEventSubscriptionKind(
  value: string
): value is EventSubscriptionKind {
  return (EVENT_SUBSCRIPTION_KINDS as readonly string[]).includes(value);
}

/**
 * Korean name for one event kind, falling back to the raw token.
 *
 * The fallback is the point. A server one version ahead can send a fourth kind,
 * and this surface exists to say what is being sent OUT of the workspace: a
 * label that quietly dropped the unknown one would understate that, and a
 * decoder that threw would take the whole panel down over an addition it was
 * always going to survive.
 */
export function eventKindLabel(kind: string): string {
  switch (kind) {
    case "mention":
      return "멘션";
    case "approval_request":
      return "승인 요청";
    case "work.status_changed":
      return "작업 상태 변경";
    default:
      return kind;
  }
}

export function eventKindsLabel(kinds: readonly string[]): string {
  return kinds.map(eventKindLabel).join(" · ");
}

/** What one event kind puts on the wire, in two clauses. See `eventKindPayload`. */
export interface EventKindPayload {
  /** The content — what a person would recognise as their own words or work. */
  content: string;
  /** The identifiers riding along. Same clause shape for every kind. */
  identifiers: string;
}

/**
 * What the destination actually receives, transcribed field by field from the
 * `jsonb_build_object` calls in 033_event_subscription.sql.
 *
 * TWO CLAUSES, AND EVERY KIND GETS BOTH. The first names the content, the
 * second names the identifiers. That split is what keeps the sentence honest:
 * an enumeration is read as a complete list, so a partial enumeration in a
 * complete list's grammar says "this is everything" while being less than
 * everything — and a panel whose entire job is naming what leaves the workspace
 * cannot afford that. It also stops the kinds from being described in different
 * grammars: 멘션 naming 채널 ID while 승인 요청 stays silent about the same
 * field reads as "승인 요청 does not send it", which is false.
 *
 * The full projections, for the next person who has to check this against the
 * migration:
 *   mention           message_id, channel_id, seq, author_member_id,
 *                     message_type, body, mention_member_ids, root_id, run_id
 *   approval_request  message_id, channel_id, seq, author_member_id, body,
 *                     props (the whole object), run_id
 *   work.status_changed
 *                     work_session_id, channel_id, root_message_id, member_id,
 *                     tool, previous_status, status, started_at, ended_at,
 *                     exit_code, end_reason, resumed_from_session_id
 *
 * `props` on the approval projection is the message's entire property bag, so
 * it carries `mention_member_ids` too. It is named rather than glossed as
 * "속성": the whole point is that the reader can tell whether their own data is
 * in there.
 */
export function eventKindPayload(kind: EventSubscriptionKind): EventKindPayload {
  switch (kind) {
    case "mention":
      return {
        content: "메시지 본문과 멘션된 멤버 ID가 나가요.",
        identifiers:
          "메시지·채널·작성자·스레드·실행 ID, 메시지 종류, 순번이 함께 붙어요.",
      };
    case "approval_request":
      return {
        content:
          "메시지 본문과 속성 전체가 나가요. 속성에는 멘션된 멤버 ID처럼 메시지에 붙은 값이 모두 들어 있어요.",
        identifiers: "메시지·채널·작성자·실행 ID, 순번이 함께 붙어요.",
      };
    case "work.status_changed":
      return {
        content:
          "이전 상태와 새 상태, 도구 이름, 시작·끝 시각, 종료 코드, 종료 사유가 나가요. 메시지 본문은 들어 있지 않아요.",
        // `resumed_from_session_id` is named too. It is not personal data, but
        // the rule this panel set for itself is that the enumeration is
        // COMPLETE, and 11 of 12 is the same kind of gap the two message kinds
        // were sent back for (R2 N-R1).
        identifiers:
          "작업 세션·이어받은 세션·채널·스레드·멤버 ID가 함께 붙어요.",
      };
  }
}

// --- 구독 행 ----------------------------------------------------------------

export interface EventSubscription {
  id: string;
  workspaceId: string;
  format?: EventSubscriptionFormat;
  url: string;
  /** Masked destination returned by the server for sealed formats (host + last 4). */
  urlMasked?: string;
  /**
   * Raw wire strings, not a narrowed union: an unknown kind has to survive the
   * trip to the screen (see `eventKindLabel`).
   */
  eventKinds: string[];
  scope?: EventSubscriptionScope;
  channelIds?: string[];
  channelKind?: "public" | "private";
  includeBody?: boolean;
  ownerOrphaned?: boolean;
  enabled: boolean;
  deliveryFailureCount: number;
  disabledAtMs?: number;
  /** `disabled_by_admin` | `server_5xx_threshold` | `consecutive_failures` | `destination_gone` | `private_channel_admin_absent`. */
  disabledReason?: string;
  createdAtMs: number;
  updatedAtMs: number;
}

/** The one response that ever carries signing material. Never re-fetchable. */
export interface CreatedEventSubscription {
  eventSubscription: EventSubscription;
  /** Present for `oort` format; omitted for unsigned `slack`/`discord`. */
  secret?: string;
  signatureVersion?: string;
  algorithm?: string;
}

export interface RotatedEventSubscription {
  id: string;
  secret: string;
  signatureVersion: string;
  algorithm: string;
  previousSecretExpiresAtMs?: number;
}

export type DeliveryOutcome =
  | "pending"
  | "delivered"
  | "retrying"
  | "failed"
  | "skipped";

export type DeliveryFailureClass =
  | "gone"
  | "client_error"
  | "timeout"
  | "connect"
  | "server_error"
  | "refused"
  | "rate_limited";

/** Metadata-only delivery log line (ADR-0233 D8). Never holds body, URL, or secret. */
export interface EventSubscriptionDelivery {
  id: string;
  subscriptionId: string;
  eventKind: string;
  eventId?: string;
  redeliveryOf?: string;
  test: boolean;
  outcome: DeliveryOutcome;
  attempts: number;
  httpStatus?: number;
  durationMs?: number;
  failureClass?: DeliveryFailureClass;
  createdAtMs: number;
  lastAttemptAtMs?: number;
  finishedAtMs?: number;
}

export interface EventSubscriptionTestResult {
  delivery: EventSubscriptionDelivery;
  completed: boolean;
}

export interface EventSubscriptionInput {
  url: string;
  eventKinds: readonly string[];
  format?: EventSubscriptionFormat;
  scope?: EventSubscriptionScope;
  channelIds?: readonly string[];
  includeBody?: boolean;
}

export function effectiveSubscriptionFormat(subscription: {
  format?: EventSubscriptionFormat;
}): EventSubscriptionFormat {
  return subscription.format ?? "oort";
}

const DISCORD_WEBHOOK_HOSTS = new Set([
  "discord.com",
  "discordapp.com",
  "canary.discord.com",
  "ptb.discord.com",
  "canary.discordapp.com",
  "ptb.discordapp.com",
]);

function sealedProviderOfParsedUrl(parsed: URL): "slack" | "discord" | null {
  // A DNS root dot or escaped path segment must not downgrade a bearer
  // destination to a plaintext oort URL. Adapter validation remains strict.
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  if (host === "hooks.slack.com" || host === "hooks.slack-gov.com") {
    return "slack";
  }
  if (!DISCORD_WEBHOOK_HOSTS.has(host)) return null;
  try {
    const path = decodeURIComponent(parsed.pathname).replace(/\/{2,}/g, "/");
    return /^\/api\/(?:v\d+\/)?webhooks(?:\/|$)/i.test(path) ? "discord" : null;
  } catch {
    return "discord";
  }
}

/** Detects Slack/Discord bearer-secret webhook URLs regardless of declared format. */
export function sealedProviderOfUrl(raw: string): "slack" | "discord" | null {
  // An address pasted into an existing path/query is still a credential.
  // Inspect each URL, including a scheme-less draft at the start.
  for (const part of raw.trim().split(/(?=https?:\/\/)/i)) {
    if (!part) continue;
    try {
      const parsed = new URL(/^(?:https?:|[a-z][\w+.-]*:\/\/)/i.test(part) ? part : `https://${part}`);
      const provider = sealedProviderOfParsedUrl(parsed);
      if (provider) return provider;
    } catch {
      // An incomplete prefix must not hide a subsequent pasted URL.
    }
  }
  return null;
}

const CANONICAL_MASKED_SEALED_URL_RE =
  /^([a-z0-9](?:[a-z0-9.-]*[a-z0-9])?)\/(••••|…)([A-Za-z0-9._-]{4})?$/i;

interface ParsedMaskedSealedUrl {
  host: string;
  mask: "••••" | "…";
  tail: string;
}

function parseCanonicalMaskedSealedUrl(value: string): ParsedMaskedSealedUrl | null {
  const match = CANONICAL_MASKED_SEALED_URL_RE.exec(value);
  if (!match) return null;
  const host = match[1].toLowerCase();
  if (host.includes("..")) return null;
  const mask = match[2] === "••••" ? "••••" : "…";
  const tail = match[3] ?? "";
  return { host, mask, tail };
}

function rebuildCanonicalMaskedSealedUrl(parsed: ParsedMaskedSealedUrl): string {
  return `${parsed.host}/${parsed.mask}${parsed.tail}`;
}

function isAllowedMaskedHostForFormat(
  host: string,
  format: EventSubscriptionFormat
): boolean {
  if (format === "slack") {
    return host === "hooks.slack.com" || host === "hooks.slack-gov.com";
  }
  if (format === "discord") {
    return DISCORD_WEBHOOK_HOSTS.has(host);
  }
  return (
    host === "hooks.slack.com" ||
    host === "hooks.slack-gov.com" ||
    DISCORD_WEBHOOK_HOSTS.has(host)
  );
}

function knownSealedHostPrefix(raw: string): string | null {
  const slash = raw.indexOf("/");
  if (slash <= 0) return null;
  const host = raw.slice(0, slash).trim().toLowerCase();
  if (
    host === "hooks.slack.com" ||
    host === "hooks.slack-gov.com" ||
    DISCORD_WEBHOOK_HOSTS.has(host)
  ) {
    return host;
  }
  return null;
}

function maskSealedUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
    if (!isAllowedMaskedHostForFormat(host, "oort")) return "…";
    const segments = parsed.pathname.split("/").filter((seg) => seg.length > 0);
    const token = segments.length > 0 ? segments[segments.length - 1] : "";
    if (token.length < 8) {
      return `${host}/…`;
    }
    return `${host}/…${token.slice(-4)}`;
  } catch {
    const knownHost = knownSealedHostPrefix(raw);
    return knownHost ? `${knownHost}/…` : "…";
  }
}

function matchesSealedDestination(
  returnedMasked: string,
  requestedRawUrl: string
): boolean {
  const parsedMask = parseCanonicalMaskedSealedUrl(returnedMasked);
  if (!parsedMask) return false;
  let parsed: URL;
  try {
    parsed = new URL(requestedRawUrl);
  } catch {
    return false;
  }
  if (parsedMask.host !== parsed.hostname.toLowerCase()) return false;
  const segments = parsed.pathname.split("/").filter((seg) => seg.length > 0);
  const token = segments.length > 0 ? segments[segments.length - 1] : "";
  if (token.length >= 8) {
    return parsedMask.tail === token.slice(-4);
  }
  return parsedMask.tail === "";
}

/**
 * Masks Slack/Discord bearer URLs down to host + last 4 characters even if a
 * raw URL slips into `url` or an existing `oort` row stores a Slack/Discord
 * webhook URL. Only canonical masked shapes are accepted and always rebuilt
 * from parsed host + mask + tail. Strips embedded userinfo on `oort` URLs.
 */
export function maskSubscriptionDestination(
  url: string,
  format: EventSubscriptionFormat = "oort",
  urlMasked?: string
): string {
  const sealed =
    format === "slack" ||
    format === "discord" ||
    sealedProviderOfUrl(url) !== null ||
    (urlMasked !== undefined && sealedProviderOfUrl(urlMasked) !== null);
  if (sealed) {
    if (urlMasked) {
      const parsedMasked = parseCanonicalMaskedSealedUrl(urlMasked);
      if (parsedMasked && isAllowedMaskedHostForFormat(parsedMasked.host, format)) {
        return rebuildCanonicalMaskedSealedUrl(parsedMasked);
      }
    }
    const parsedUrl = parseCanonicalMaskedSealedUrl(url);
    if (parsedUrl && isAllowedMaskedHostForFormat(parsedUrl.host, format)) {
      return rebuildCanonicalMaskedSealedUrl(parsedUrl);
    }
    return maskSealedUrl(urlMasked ?? url);
  }
  try {
    const parsed = new URL(url);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
    return url;
  } catch {
    return url;
  }
}

function subscriptionFromWire(value: unknown): EventSubscription {
  const row = record(value);
  if (!row) throw new WireShapeError();
  const id = str(row, "id");
  const workspaceId = str(row, "workspaceId");

  // Distinguish omitted/null (older server) from an explicitly unknown/invalid format.
  let format: EventSubscriptionFormat = "oort";
  if (row.format !== undefined && row.format !== null) {
    if (typeof row.format !== "string" || !isSubscriptionFormat(row.format)) {
      throw new WireShapeError();
    }
    format = row.format;
  }

  const urlMasked = str(row, "urlMasked");
  const rawUrl = str(row, "url") ?? urlMasked;
  const eventKinds = stringArrayField(row, "eventKinds");
  const enabled = bool(row, "enabled");
  const deliveryFailureCount = num(row, "deliveryFailureCount");
  const createdAtMs = num(row, "createdAtMs");
  const updatedAtMs = num(row, "updatedAtMs");
  if (
    !id ||
    !workspaceId ||
    !rawUrl ||
    eventKinds === null ||
    eventKinds.length === 0 ||
    enabled === undefined ||
    deliveryFailureCount === undefined ||
    createdAtMs === undefined ||
    updatedAtMs === undefined
  ) {
    throw new WireShapeError();
  }

  // Distinguish omitted/null from an explicitly unknown/invalid scope.
  let explicitScope: EventSubscriptionScope | undefined;
  if (row.scope !== undefined && row.scope !== null) {
    if (row.scope !== "workspace" && row.scope !== "channels") {
      throw new WireShapeError();
    }
    explicitScope = row.scope;
  }

  let channelIds: string[] | undefined;
  if (row.channelIds !== undefined && row.channelIds !== null) {
    const parsedIds = stringArrayField(row, "channelIds");
    if (parsedIds === null || parsedIds.some((cid) => cid.trim().length === 0)) {
      throw new WireShapeError();
    }
    channelIds = parsedIds.length > 0 ? parsedIds : undefined;
  }

  let channelKind: "public" | "private" | undefined;
  if (row.channelKind !== undefined && row.channelKind !== null) {
    if (row.channelKind !== "public" && row.channelKind !== "private") {
      throw new WireShapeError();
    }
    channelKind = row.channelKind;
  }

  let includeBody: boolean | undefined;
  if (row.includeBody !== undefined && row.includeBody !== null) {
    if (typeof row.includeBody !== "boolean") {
      throw new WireShapeError();
    }
    includeBody = row.includeBody;
  }

  if (
    explicitScope === "workspace" &&
    ((channelIds && channelIds.length > 0) || channelKind === "private")
  ) {
    throw new WireShapeError();
  }

  // createdBy identifies the original author. Neither that ID nor a
  // missing directory entry attests to their current administrative role.
  const ownerOrphaned = bool(row, "ownerOrphaned");
  if (row.ownerOrphaned != null && ownerOrphaned === undefined) throw new WireShapeError();
  const isSealed =
    format === "slack" ||
    format === "discord" ||
    sealedProviderOfUrl(rawUrl) !== null ||
    (urlMasked !== undefined && sealedProviderOfUrl(urlMasked) !== null);
  const displayUrl = maskSubscriptionDestination(rawUrl, format, urlMasked);
  return {
    id,
    workspaceId,
    format,
    url: displayUrl,
    urlMasked: isSealed ? displayUrl : urlMasked,
    eventKinds,
    scope: explicitScope ?? (channelIds && channelIds.length > 0 ? "channels" : "workspace"),
    channelIds,
    channelKind,
    includeBody,
    ownerOrphaned,
    enabled,
    deliveryFailureCount,
    disabledAtMs: num(row, "disabledAtMs"),
    disabledReason: str(row, "disabledReason"),
    createdAtMs,
    updatedAtMs,
  };
}

function isDeletedRow(value: unknown): boolean {
  const row = record(value);
  if (!row) return false;
  return num(row, "deletedAtMs") !== undefined || bool(row, "deleted") === true;
}

/** Newest first, id as the tie-break so two rows born in one ms hold still. */
export function sortEventSubscriptions(
  rows: readonly EventSubscription[]
): EventSubscription[] {
  return [...rows].sort((a, b) =>
    a.createdAtMs === b.createdAtMs
      ? a.id.localeCompare(b.id)
      : b.createdAtMs - a.createdAtMs
  );
}

// --- 상태 --------------------------------------------------------------------

export type EventSubscriptionState =
  | "enabled"
  | "owner_orphaned"
  | "disabled_by_admin"
  | "auto_disabled"
  | "needs_review";

/**
 * Derived from the row, never guessed.
 *
 * `needs_review` is the case a naive mapping loses: a row that is off with no
 * reason recorded. Calling that 관리자 중지 tells an operator a person did it,
 * which is a claim this client cannot support and the wrong next move (they
 * would go looking for who, instead of re-enabling or deleting).
 */
export function eventSubscriptionState(subscription: {
  enabled: boolean;
  disabledReason?: string;
  ownerOrphaned?: boolean;
}): EventSubscriptionState {
  if (subscription.enabled) {
    return subscription.ownerOrphaned === true ? "owner_orphaned" : "enabled";
  }
  switch (subscription.disabledReason) {
    case "disabled_by_admin":
      return "disabled_by_admin";
    case "server_5xx_threshold":
    case "consecutive_failures":
    case "destination_gone":
    case "private_channel_admin_absent":
    case "no_channel_admin":
      return "auto_disabled";
    default:
      return "needs_review";
  }
}

/** Text-first chip: tone never carries the meaning on its own. */
export function eventSubscriptionStatus(subscription: {
  enabled: boolean;
  disabledReason?: string;
  ownerOrphaned?: boolean;
}): { tone: "ok" | "warn" | "danger" | "muted"; label: string } {
  switch (eventSubscriptionState(subscription)) {
    case "enabled":
      return { tone: "ok", label: "사용 중" };
    case "disabled_by_admin":
      return { tone: "muted", label: "관리자 중지" };
    case "auto_disabled":
      return { tone: "warn", label: "자동 중지" };
    case "owner_orphaned":
    case "needs_review":
      return { tone: "danger", label: "상태 확인 필요" };
  }
}

/** Why delivery stopped, and the next move. Null while it is running. */
export function disabledReasonLine(subscription: {
  enabled: boolean;
  disabledReason?: string;
  ownerOrphaned?: boolean;
}): string | null {
  switch (eventSubscriptionState(subscription)) {
    case "enabled":
      return null;
    case "owner_orphaned":
      return null;
    case "disabled_by_admin":
      return "관리자가 전송을 멈췄어요.";
    case "auto_disabled":
      return "받는 서버가 오류를 반복해서 자동으로 멈췄어요. 주소를 고친 뒤 다시 사용하면 실패 횟수가 0으로 돌아가요.";
    case "needs_review":
      return "멈춘 이유가 기록되지 않았어요. 다시 사용하거나 지우세요.";
  }
}

export function deliveryFailureLine(count: number): string | null {
  return count > 0 ? `연속 전송 실패 ${count}회` : null;
}

// --- 주소 --------------------------------------------------------------------

export const DESTINATION_MAX_LENGTH = 2048;

export type DestinationProblem =
  | "empty"
  | "unparsable"
  | "scheme"
  | "credentials"
  | "fragment"
  | "too_long"
  | "slack_host"
  | "discord_host"
  | "use_slack_format"
  | "use_discord_format";

function hasForbiddenAdapterUrlChars(raw: string, parsed: URL): boolean {
  if (parsed.port !== "" || parsed.search !== "") return true;
  if (raw.includes("?") || raw.includes("%") || raw.includes("\\")) return true;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f) return true;
  }
  return false;
}

function isValidSlackWebhookUrl(raw: string, parsed: URL): boolean {
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "hooks.slack.com" ||
    hasForbiddenAdapterUrlChars(raw, parsed)
  ) {
    return false;
  }
  if (!parsed.pathname.startsWith("/services/")) return false;
  const rest = parsed.pathname.slice("/services/".length);
  const segments = rest.split("/");
  if (segments.length !== 3) return false;
  const [workspaceSeg, botSeg, token] = segments;
  const validId = (seg: string) => /^[A-Za-z0-9]{2,}$/.test(seg);
  const validToken = /^[A-Za-z0-9_-]{8,}$/.test(token);
  return validId(workspaceSeg) && validId(botSeg) && validToken;
}

function isValidDiscordWebhookUrl(raw: string, parsed: URL): boolean {
  if (
    parsed.protocol !== "https:" ||
    parsed.hostname.toLowerCase() !== "discord.com" ||
    hasForbiddenAdapterUrlChars(raw, parsed)
  ) {
    return false;
  }
  const rest = parsed.pathname.startsWith("/") ? parsed.pathname.slice(1) : parsed.pathname;
  const segments = rest.split("/");
  let webhookId: string;
  let webhookToken: string;
  if (segments.length === 4 && segments[0] === "api" && segments[1] === "webhooks") {
    webhookId = segments[2];
    webhookToken = segments[3];
  } else if (
    segments.length === 5 &&
    segments[0] === "api" &&
    /^v[1-9]\d?$/.test(segments[1]) &&
    segments[2] === "webhooks"
  ) {
    webhookId = segments[3];
    webhookToken = segments[4];
  } else {
    return false;
  }
  const validSnowflake = /^\d{10,22}$/.test(webhookId);
  const validToken =
    webhookToken.length >= 8 &&
    !webhookToken.startsWith(".") &&
    !webhookToken.endsWith(".") &&
    !webhookToken.includes("..") &&
    /^[A-Za-z0-9._-]+$/.test(webhookToken);
  return validSnowflake && validToken;
}

/**
 * Format check only. Whether a destination is REACHABLE and SAFE is the
 * server's call (it resolves DNS and refuses private, loopback, link-local,
 * multicast and reserved ranges), and this client does not second-guess it: an
 * invented gate here would refuse addresses the server accepts.
 *
 * For `slack` and `discord` formats (ADR-0233 D9), only the provider's official
 * HTTPS webhook host/path is accepted (`hooks.slack.com/services/...` and
 * `discord.com/api/webhooks/...`). Conversely, Slack/Discord bearer URLs are
 * refused under `oort` format so they can never be stored or echoed in plaintext.
 */
export function destinationProblem(
  raw: string,
  format: EventSubscriptionFormat = "oort"
): DestinationProblem | null {
  const value = raw.trim();
  if (!value) return "empty";
  if (new TextEncoder().encode(value).length > DESTINATION_MAX_LENGTH) {
    return "too_long";
  }
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return "unparsable";
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    return "scheme";
  }
  if (!parsed.hostname) return "unparsable";
  if (parsed.username || parsed.password) return "credentials";
  if (parsed.hash) return "fragment";
  const detectedProvider = sealedProviderOfParsedUrl(parsed) ?? sealedProviderOfUrl(value);
  if (format === "oort") {
    if (detectedProvider === "slack") return "use_slack_format";
    if (detectedProvider === "discord") return "use_discord_format";
  } else if (format === "slack") {
    if (detectedProvider === "discord") return "use_discord_format";
    if (!isValidSlackWebhookUrl(value, parsed)) {
      return "slack_host";
    }
  } else if (format === "discord") {
    if (detectedProvider === "slack") return "use_slack_format";
    if (!isValidDiscordWebhookUrl(value, parsed)) {
      return "discord_host";
    }
  }
  return null;
}

/** The trimmed address to send, or null when it is not one. */
export function normalizeDestination(
  raw: string,
  format: EventSubscriptionFormat = "oort"
): string | null {
  return destinationProblem(raw, format) === null ? raw.trim() : null;
}

/** What is wrong and what to type instead. Null while the draft is usable. */
export function destinationError(
  raw: string,
  format: EventSubscriptionFormat = "oort"
): string | null {
  switch (destinationProblem(raw, format)) {
    case null:
      return null;
    case "empty":
      return "이벤트를 받을 주소를 입력하세요.";
    // 자가 아니라 바이트다. 게이트는 `TextEncoder`로 재고 서버도 그렇게 재는데
    // (EventSubscriptionRoutes.swift `value.utf8.count`), 문구만 "자"라고 말하면
    // 한글 경로를 683자 넣은 사람이 2048자 제한에 걸린 이유를 알 수 없다 — 한영
    // 혼용이 기본값인 코드베이스에서 두 단위는 3배 어긋난다.
    case "too_long":
      return `주소는 ${DESTINATION_MAX_LENGTH}바이트를 넘을 수 없어요. 한글은 한 자에 3바이트를 써요.`;
    case "unparsable":
    case "slack_host":
    case "discord_host":
    case "use_slack_format":
    case "use_discord_format":
      return "주소를 읽지 못했어요. https://hooks.example.com/oort 형태로 입력하세요.";
    case "scheme":
      return "https:// 또는 http:// 로 시작하는 주소만 등록돼요. 운영 서버는 공개 https 주소만 받아요.";
    case "credentials":
      return "주소에 아이디와 비밀번호를 넣을 수 없어요. 받는 쪽 인증은 서명 비밀로 해요.";
    case "fragment":
      return "# 뒤쪽은 서버로 전송되지 않아요. # 없이 입력하세요.";
  }
}

// --- 오류 문구 ---------------------------------------------------------------

export type EventSubscriptionAction =
  | "load"
  | "create"
  | "enable"
  | "disable"
  | "delete";

function actionFailed(action: EventSubscriptionAction): string {
  switch (action) {
    case "load":
      return "구독 목록을 불러오지 못했어요.";
    case "create":
      return "구독을 만들지 못했어요.";
    case "enable":
      return "구독을 다시 사용하지 못했어요.";
    case "disable":
      return "구독을 멈추지 못했어요.";
    case "delete":
      return "구독을 지우지 못했어요.";
  }
}

/**
 * A create that answered 2xx with a body this client could not verify.
 *
 * Its own sentence because its next move is unlike every other failure: the row
 * may well EXIST on the server, and the signing secret that came with it is
 * already gone (the server derives it and never stores it). Telling someone to
 * "다시 시도" without saying that leaves a live, unusable destination behind.
 */
export const UNVERIFIED_CREATE_MESSAGE =
  "구독이 만들어졌는지 확인하지 못했어요. 서명 비밀은 다시 받을 수 없으니, 목록을 새로 불러와 같은 주소가 있으면 지운 뒤 다시 만드세요.";

function failureDetail(
  formatMessage: MessageService["formatMessage"],
  action: EventSubscriptionAction,
  error: unknown
): string {
  if (error instanceof WireShapeError) {
    return action === "create"
      ? UNVERIFIED_CREATE_MESSAGE
      : "서버 응답을 읽지 못했어요. 목록을 다시 불러오세요.";
  }
  if (error instanceof NetworkError) {
    return networkErrorMessage(formatMessage, error);
  }
  if (!(error instanceof ApiError)) {
    return error instanceof Error && error.message
      ? error.message
      : "잠시 뒤에 다시 시도하세요.";
  }
  switch (error.status) {
    case 400:
      return "서버가 주소나 이벤트 선택을 거절했어요. 공개 https 주소인지 확인한 뒤 다시 시도하세요.";
    case 401:
      return "로그인이 만료되었어요. 다시 로그인한 뒤 시도하세요.";
    case 403:
      return "밖으로 보내는 알림은 워크스페이스 소유자나 관리자만 관리할 수 있어요.";
    case 404:
      return "이 구독은 이미 바뀌었거나 지워졌어요. 목록을 다시 불러오세요.";
    case 429:
      return "요청이 너무 잦아요. 잠시 뒤에 다시 시도하세요.";
    default:
      return "잠시 뒤에 다시 시도하세요.";
  }
}

/** "{무엇이 안 됐는지}. {왜, 그리고 다음에 뭘 할지}" — macOS와 같은 조립. */
export function eventSubscriptionErrorMessage(
  formatMessage: MessageService["formatMessage"],
  action: EventSubscriptionAction,
  error: unknown
): string {
  const detail = failureDetail(formatMessage, action, error);
  return detail === UNVERIFIED_CREATE_MESSAGE
    ? detail
    : `${actionFailed(action)} ${detail}`;
}

// --- REST --------------------------------------------------------------------

function basePath(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/event-subscriptions`;
}

function rowPath(workspaceId: string, subscriptionId: string): string {
  return `${basePath(workspaceId)}/${encodeURIComponent(subscriptionId)}`;
}

/**
 * RLS already scopes the read to one workspace. This asserts it anyway, because
 * the failure it guards against is not "a wrong row renders" but "a row from
 * another tenant is offered a delete button on this panel".
 */
function requireWorkspace(
  subscription: EventSubscription,
  workspaceId: string
): EventSubscription {
  if (!uuidEq(subscription.workspaceId, workspaceId)) throw new WireShapeError();
  return subscription;
}

export async function listEventSubscriptions(
  workspaceId: string
): Promise<EventSubscription[]> {
  const res = await settingsRequest<unknown>(basePath(workspaceId));
  const rows = record(res)?.eventSubscriptions;
  if (!Array.isArray(rows)) throw new WireShapeError();
  return sortEventSubscriptions(
    rows
      .filter((row) => !isDeletedRow(row))
      .map((row) => requireWorkspace(subscriptionFromWire(row), workspaceId))
  );
}

function sameNormalizedIdSet(
  actual: readonly string[] | undefined,
  expected: readonly string[]
): boolean {
  if (!actual) return expected.length === 0;
  const a = [...new Set(actual.map((id) => id.trim().toLowerCase()))].sort();
  const b = [...new Set(expected.map((id) => id.trim().toLowerCase()))].sort();
  return a.length === b.length && a.every((id, idx) => id === b[idx]);
}

/**
 * The created row is checked against what was ASKED for, not merely parsed.
 *
 * A one-time secret is only worth saving if it belongs to the destination,
 * format, scope, channel set, body policy, and events the operator chose. If
 * the server answered something else, the honest outcome is the
 * unverified-create sentence above, not a copyable secret beside a
 * subscription nobody asked for.
 */
export async function createEventSubscription(
  workspaceId: string,
  input: EventSubscriptionInput
): Promise<CreatedEventSubscription> {
  const format: EventSubscriptionFormat = input.format ?? "oort";
  const url = normalizeDestination(input.url, format);
  const kinds = [...new Set(input.eventKinds.map((k) => k.trim()).filter(Boolean))].sort();
  if (!url || kinds.length === 0) throw new WireShapeError();

  const requestedScope: EventSubscriptionScope = input.scope ?? "workspace";
  const rawChannelIds = input.channelIds ?? [];
  const requestedChannelIds = [
    ...new Set(rawChannelIds.map((id) => id.trim()).filter(Boolean)),
  ];
  // Never silently widen an incomplete channel-scoped request to workspace scope.
  if (requestedScope === "channels") {
    if (
      requestedChannelIds.length === 0 ||
      rawChannelIds.some((id) => id.trim().length === 0)
    ) {
      throw new WireShapeError();
    }
  } else if (requestedChannelIds.length > 0) {
    throw new WireShapeError();
  }

  const payload: Record<string, unknown> = {
    url,
    eventKinds: kinds,
    enabled: true,
  };
  if (format !== "oort") {
    payload.format = format;
  }
  if (requestedScope === "channels") {
    payload.scope = "channels";
    payload.channelIds = requestedChannelIds;
  }
  if (input.includeBody === true) {
    payload.includeBody = true;
  }
  const res = await settingsRequest<unknown>(basePath(workspaceId), {
    method: "POST",
    cache: "no-store",
    body: JSON.stringify(payload),
  });
  const created = record(res);
  const rawSub = record(created?.eventSubscription);
  const eventSubscription = requireWorkspace(
    subscriptionFromWire(rawSub),
    workspaceId
  );
  const secret = str(created, "secret");
  const signatureVersion = str(created, "signatureVersion");
  const algorithm = str(created, "algorithm");

  const sameKinds =
    eventSubscription.eventKinds.length === kinds.length &&
    [...eventSubscription.eventKinds].sort().every((k, i) => k === kinds[i]);

  const rawFormatValue = rawSub?.format;
  const formatMatches =
    format === "oort"
      ? (rawFormatValue === undefined ||
          rawFormatValue === null ||
          rawFormatValue === "oort") &&
        effectiveSubscriptionFormat(eventSubscription) === "oort"
      : rawFormatValue === format;

  const rawReturnedUrl = str(rawSub, "url");
  const rawReturnedMasked = str(rawSub, "urlMasked");
  const expectedUrlMatches =
    format === "oort"
      ? rawReturnedUrl === url && eventSubscription.url === url
      : (rawReturnedMasked !== undefined || rawReturnedUrl !== undefined) &&
        (rawReturnedMasked === undefined ||
          matchesSealedDestination(rawReturnedMasked, url)) &&
        (rawReturnedUrl === undefined ||
          matchesSealedDestination(rawReturnedUrl, url));

  const rawScopeValue = rawSub?.scope;
  const scopeMatches =
    requestedScope === "channels"
      ? rawScopeValue === "channels" &&
        eventSubscription.scope === "channels" &&
        sameNormalizedIdSet(eventSubscription.channelIds, requestedChannelIds)
      : (rawScopeValue === undefined ||
          rawScopeValue === null ||
          rawScopeValue === "workspace") &&
        eventSubscription.scope === "workspace" &&
        (!eventSubscription.channelIds || eventSubscription.channelIds.length === 0) &&
        eventSubscription.channelKind !== "private";

  const includeBodyMatches =
    input.includeBody === true
      ? eventSubscription.includeBody === true
      : eventSubscription.includeBody !== true;

  if (
    !eventSubscription.enabled ||
    !formatMatches ||
    !expectedUrlMatches ||
    !sameKinds ||
    !scopeMatches ||
    !includeBodyMatches
  ) {
    throw new WireShapeError();
  }
  if (format === "oort" && (!secret || !signatureVersion || !algorithm)) {
    throw new WireShapeError();
  }
  return { eventSubscription, secret, signatureVersion, algorithm };
}

function singleFromWire(value: unknown, workspaceId: string): EventSubscription {
  return requireWorkspace(
    subscriptionFromWire(record(value)?.eventSubscription),
    workspaceId
  );
}

/**
 * Only `enabled` is sent. Editing the destination or the event set of a LIVE
 * subscription is deliberately not offered: the secret already lives in the old
 * destination's config, and silently re-pointing it at another host is a change
 * the receiving side cannot notice. Delete and create instead, which forces a
 * new secret.
 */
export async function setEventSubscriptionEnabled(
  workspaceId: string,
  subscriptionId: string,
  enabled: boolean
): Promise<EventSubscription> {
  const res = await settingsRequest<unknown>(
    rowPath(workspaceId, subscriptionId),
    { method: "PUT", body: JSON.stringify({ enabled }) }
  );
  const updated = singleFromWire(res, workspaceId);
  if (!uuidEq(updated.id, subscriptionId) || updated.enabled !== enabled) {
    throw new WireShapeError();
  }
  return updated;
}

export async function deleteEventSubscription(
  workspaceId: string,
  subscriptionId: string
): Promise<EventSubscription> {
  const res = await settingsRequest<unknown>(
    rowPath(workspaceId, subscriptionId),
    { method: "DELETE" }
  );
  const deleted = singleFromWire(res, workspaceId);
  if (!uuidEq(deleted.id, subscriptionId)) throw new WireShapeError();
  return deleted;
}

// --- 전달 기록 · 시험 보내기 · 다시 보내기 · 비밀 회전 (ADR-0233 D6~D8) ------

function toOutcome(raw: string | undefined): DeliveryOutcome | null {
  switch (raw) {
    case "pending":
    case "delivered":
    case "retrying":
    case "failed":
    case "skipped":
      return raw;
    default:
      return null;
  }
}

function toFailureClass(raw: string | undefined): DeliveryFailureClass | undefined {
  switch (raw) {
    case "gone":
    case "client_error":
    case "timeout":
    case "connect":
    case "server_error":
    case "refused":
    case "rate_limited":
      return raw;
    default:
      return undefined;
  }
}

/**
 * Parses one delivery metadata row field by field. Intentionally drops any
 * unexpected body/payload/url/secret keys so message text can never reach UI.
 */
export function deliveryFromWire(value: unknown): EventSubscriptionDelivery {
  const row = record(value);
  const id = str(row, "id");
  const subscriptionId = str(row, "subscriptionId");
  const eventKind = str(row, "eventKind");
  const outcome = toOutcome(str(row, "outcome"));
  const attempts = num(row, "attempts");
  const createdAtMs = num(row, "createdAtMs");
  if (
    !id ||
    !subscriptionId ||
    !eventKind ||
    !outcome ||
    attempts === undefined ||
    createdAtMs === undefined
  ) {
    throw new WireShapeError();
  }
  return {
    id,
    subscriptionId,
    eventKind,
    eventId: str(row, "eventId"),
    redeliveryOf: str(row, "redeliveryOf"),
    test: bool(row, "test") ?? false,
    outcome,
    attempts,
    httpStatus: num(row, "httpStatus"),
    durationMs: num(row, "durationMs"),
    failureClass: toFailureClass(str(row, "failureClass")),
    createdAtMs,
    lastAttemptAtMs: num(row, "lastAttemptAtMs"),
    finishedAtMs: num(row, "finishedAtMs"),
  };
}

/**
 * True only for non-test failed deliveries on an enabled subscription whose
 * terminal failure timestamp (`finishedAtMs`, matching server `processed_at`)
 * is within the 7-day retention window.
 */
export function canRedeliverDelivery(
  delivery: Pick<
    EventSubscriptionDelivery,
    "outcome" | "test" | "createdAtMs" | "finishedAtMs"
  >,
  options: number | { nowMs?: number; subscriptionEnabled?: boolean } = Date.now()
): boolean {
  const nowMs = typeof options === "number" ? options : (options.nowMs ?? Date.now());
  const subscriptionEnabled =
    typeof options === "number" ? true : (options.subscriptionEnabled ?? true);
  if (!subscriptionEnabled) return false;
  if (delivery.outcome !== "failed") return false;
  if (delivery.test) return false;
  if (delivery.finishedAtMs === undefined) return false;
  const ageMs = nowMs - delivery.finishedAtMs;
  return ageMs >= 0 && ageMs <= DELIVERY_REDELIVER_WINDOW_MS;
}

export async function listEventSubscriptionDeliveries(
  workspaceId: string,
  subscriptionId: string
): Promise<EventSubscriptionDelivery[]> {
  const res = await settingsRequest<unknown>(
    `${rowPath(workspaceId, subscriptionId)}/deliveries`,
    { cache: "no-store" }
  );
  const rows = record(res)?.deliveries;
  if (!Array.isArray(rows)) throw new WireShapeError();
  return rows
    .slice(0, DELIVERY_LOG_LIMIT)
    .map(deliveryFromWire)
    .filter((d) => uuidEq(d.subscriptionId, subscriptionId));
}

export async function testEventSubscription(
  workspaceId: string,
  subscriptionId: string
): Promise<EventSubscriptionTestResult> {
  const res = await settingsRequest<unknown>(
    `${rowPath(workspaceId, subscriptionId)}/test`,
    { method: "POST", cache: "no-store" }
  );
  const row = record(res);
  const delivery = deliveryFromWire(row?.delivery);
  const completed = bool(row, "completed");
  if (!uuidEq(delivery.subscriptionId, subscriptionId) || completed === undefined) {
    throw new WireShapeError();
  }
  return { delivery, completed };
}

export async function redeliverEventSubscriptionDelivery(
  workspaceId: string,
  subscriptionId: string,
  deliveryId: string
): Promise<EventSubscriptionDelivery> {
  const res = await settingsRequest<unknown>(
    `${rowPath(workspaceId, subscriptionId)}/deliveries/${encodeURIComponent(deliveryId)}/redeliver`,
    { method: "POST", cache: "no-store" }
  );
  const delivery = deliveryFromWire(record(res)?.delivery);
  if (!uuidEq(delivery.subscriptionId, subscriptionId)) {
    throw new WireShapeError();
  }
  return delivery;
}

export async function rotateEventSubscriptionSecret(
  workspaceId: string,
  subscriptionId: string,
  overlapSeconds: number = EVENT_SUBSCRIPTION_ROTATE_OVERLAP_SECONDS
): Promise<RotatedEventSubscription> {
  const res = await settingsRequest<unknown>(
    `${rowPath(workspaceId, subscriptionId)}/rotate`,
    {
      method: "POST",
      cache: "no-store",
      body: JSON.stringify({ overlapSeconds }),
    }
  );
  const row = record(res);
  const id = str(row, "id");
  const secret = str(row, "secret");
  const signatureVersion = str(row, "signatureVersion");
  const algorithm = str(row, "algorithm");
  if (!id || !uuidEq(id, subscriptionId) || !secret || !signatureVersion || !algorithm) {
    throw new WireShapeError();
  }
  return {
    id,
    secret,
    signatureVersion,
    algorithm,
    previousSecretExpiresAtMs: num(row, "previousSecretExpiresAtMs"),
  };
}

// --- 채널 범위 · 비공개 채널 보호 (ADR-0233 D4) ------------------------------

export type SelectableChannel = Pick<
  Channel,
  "id" | "kind" | "name" | "archivedAtMs" | "memberIds"
> & {
  workspaceId?: string;
  confidential?: boolean;
};

/** True when a subscription targets specific channels (or a private channel) rather than workspace-wide. */
export function isChannelScopedSubscription(
  subscription: Pick<EventSubscription, "scope" | "channelIds" | "channelKind">
): boolean {
  return (
    subscription.scope === "channels" ||
    subscription.channelKind === "private" ||
    (subscription.channelIds !== undefined && subscription.channelIds.length > 0)
  );
}

/**
 * Only non-archived public and private channels are eligible.
 * DMs, group DMs, and confidential channels are strictly excluded (0 exposure).
 * Private channels additionally require the current member to belong to them.
 */
export function isSelectableSubscriptionChannel(
  channel: SelectableChannel,
  memberId?: string,
  workspaceId?: string
): boolean {
  if (workspaceId !== undefined) {
    if (!channel.workspaceId || !uuidEq(channel.workspaceId, workspaceId)) {
      return false;
    }
  }
  if (channel.archivedAtMs !== undefined) return false;
  if (channel.confidential === true) return false;
  const rawKind = channel.kind as string;
  if (rawKind === "public") return true;
  if (rawKind === "private") {
    if (!memberId) return false;
    if (channel.memberIds && channel.memberIds.length > 0) {
      return channel.memberIds.some((id) => uuidEq(id, memberId));
    }
    return true;
  }
  return false;
}

/**
 * Enforces ADR-0233 D4 selection rule:
 * - Public channels can be multi-selected.
 * - A private channel can only be selected alone (single channel).
 */
export function nextSelectedChannelIds(
  currentIds: readonly string[],
  target: Pick<SelectableChannel, "id" | "kind">,
  allChannels: readonly Pick<SelectableChannel, "id" | "kind">[]
): string[] {
  const already = currentIds.some((id) => uuidEq(id, target.id));
  if (already) {
    return currentIds.filter((id) => !uuidEq(id, target.id));
  }
  if (target.kind === "private") {
    return [target.id];
  }
  const byId = new Map(allChannels.map((c) => [c.id.toLowerCase(), c]));
  const onlyPublic = currentIds.filter((id) => byId.get(id.toLowerCase())?.kind === "public");
  return [...onlyPublic, target.id];
}

/**
 * Defensive visibility filter (ADR-0233 D4 / ADR-0229 R19):
 * Shows channel-scoped subscriptions ONLY after the current workspace's
 * accessible channel list is confirmed (`channelsLoaded === true`), and hides
 * any subscription targeting an inaccessible, left, archived, confidential, or
 * missing channel. Empty `memberIds` on non-DM channels is valid because
 * `GET /v1/workspaces/{ws}/channels` already filters private channels by
 * membership (`channels.rs:149-158`).
 */
export function filterVisibleSubscriptions(
  subscriptions: readonly EventSubscription[],
  channels: readonly SelectableChannel[],
  channelsLoaded: boolean,
  memberId?: string
): EventSubscription[] {
  return subscriptions.filter((sub) => {
    if (!isChannelScopedSubscription(sub)) {
      return true;
    }
    if (!channelsLoaded) {
      return false;
    }
    if (!sub.channelIds || sub.channelIds.length === 0) {
      return false;
    }
    const selectable = channels.filter((channel) =>
      isSelectableSubscriptionChannel(channel, memberId, sub.workspaceId)
    );
    const accessiblePrivateIds = new Set(
      selectable.filter((c) => c.kind === "private").map((c) => c.id.toLowerCase())
    );
    const publicIds = new Set(
      selectable.filter((c) => c.kind === "public").map((c) => c.id.toLowerCase())
    );
    if (sub.channelKind === "private") {
      return (
        sub.channelIds.length === 1 &&
        accessiblePrivateIds.has(sub.channelIds[0].toLowerCase())
      );
    }
    if (sub.channelKind === "public") {
      return sub.channelIds.every((id) => publicIds.has(id.toLowerCase()));
    }
    const keys = sub.channelIds.map((id) => id.toLowerCase());
    if (keys.some((key) => accessiblePrivateIds.has(key))) {
      return keys.length === 1 && accessiblePrivateIds.has(keys[0]);
    }
    return keys.every((key) => publicIds.has(key));
  });
}

// --- 다국어 메시지 헬퍼 (7개 언어 사전 전용, 직접 문구 0개) ------------------

export type ExtendedSubscriptionAction =
  | EventSubscriptionAction
  | "test"
  | "rotate"
  | "deliveries"
  | "redeliver";

export function formatFormatLabel(
  formatMessage: MessageService["formatMessage"],
  format: EventSubscriptionFormat
): string {
  switch (format) {
    case "oort":
      return formatMessage("outboundNotifications.format.oortLabel");
    case "slack":
      return formatMessage("outboundNotifications.format.slackLabel");
    case "discord":
      return formatMessage("outboundNotifications.format.discordLabel");
  }
}

export function formatFormatDetail(
  formatMessage: MessageService["formatMessage"],
  format: EventSubscriptionFormat
): string {
  switch (format) {
    case "oort":
      return formatMessage("outboundNotifications.format.oortDetail");
    case "slack":
      return formatMessage("outboundNotifications.format.slackDetail");
    case "discord":
      return formatMessage("outboundNotifications.format.discordDetail");
  }
}

export function formatDestinationError(
  formatMessage: MessageService["formatMessage"],
  raw: string,
  format: EventSubscriptionFormat = "oort"
): string | null {
  switch (destinationProblem(raw, format)) {
    case null:
      return null;
    case "empty":
      return formatMessage("outboundNotifications.url.empty");
    case "too_long":
      return formatMessage("outboundNotifications.url.tooLong", {
        max: String(DESTINATION_MAX_LENGTH),
      });
    case "unparsable":
      return formatMessage("outboundNotifications.url.unparsable");
    case "scheme":
      return formatMessage("outboundNotifications.url.scheme");
    case "credentials":
      return formatMessage("outboundNotifications.url.credentials");
    case "fragment":
      return formatMessage("outboundNotifications.url.fragment");
    case "slack_host":
      return formatMessage("outboundNotifications.url.slackHost");
    case "discord_host":
      return formatMessage("outboundNotifications.url.discordHost");
    case "use_slack_format":
      return formatMessage("outboundNotifications.url.useSlackFormat");
    case "use_discord_format":
      return formatMessage("outboundNotifications.url.useDiscordFormat");
  }
}

export function formatEventKindLabel(
  formatMessage: MessageService["formatMessage"],
  kind: string
): string {
  switch (kind) {
    case "mention":
    case "mention.created":
      return formatMessage("outboundNotifications.kind.mentionLabel");
    case "approval_request":
    case "approval.requested":
      return formatMessage("outboundNotifications.kind.approvalRequestLabel");
    case "approval.resolved":
      return formatMessage("outboundNotifications.kind.approvalResolvedLabel");
    case "work.status_changed":
    case "work.session.status_changed":
      return formatMessage("outboundNotifications.kind.workStatusChangedLabel");
    case "message.created":
      return formatMessage("outboundNotifications.kind.messageCreatedLabel");
    case "signal.received":
      return formatMessage("outboundNotifications.kind.signalReceivedLabel");
    case "signal.claimed":
      return formatMessage("outboundNotifications.kind.signalClaimedLabel");
    case "signal.resolved":
      return formatMessage("outboundNotifications.kind.signalResolvedLabel");
    case "system.signal.paused":
      return formatMessage("outboundNotifications.kind.systemSignalPausedLabel");
    case "work_item.created":
      return formatMessage("outboundNotifications.kind.workItemCreatedLabel");
    case "work_item.assigned":
      return formatMessage("outboundNotifications.kind.workItemAssignedLabel");
    case "work_item.closed":
      return formatMessage("outboundNotifications.kind.workItemClosedLabel");
    case "subscription.disabled":
      return formatMessage("outboundNotifications.kind.subscriptionDisabledLabel");
    default:
      return kind;
  }
}

export function formatEventKindsLabel(
  formatMessage: MessageService["formatMessage"],
  kinds: readonly string[]
): string {
  return kinds.map((k) => formatEventKindLabel(formatMessage, k)).join(" · ");
}

export function formatEventKindPayload(
  formatMessage: MessageService["formatMessage"],
  kind: OutboundStage1EventKind,
  includeBody: boolean,
  format: EventSubscriptionFormat = "oort"
): EventKindPayload {
  if (format === "slack" || format === "discord") {
    switch (kind) {
      case "mention":
        return {
          content: formatMessage("outboundNotifications.kind.adapterMentionContent"),
          identifiers: formatMessage("outboundNotifications.kind.adapterMentionIdentifiers"),
        };
      case "approval_request":
        return {
          content: formatMessage("outboundNotifications.kind.adapterApprovalRequestContent"),
          identifiers: formatMessage("outboundNotifications.kind.adapterApprovalRequestIdentifiers"),
        };
      case "work.status_changed":
        return {
          content: formatMessage("outboundNotifications.kind.adapterWorkStatusChangedContent"),
          identifiers: formatMessage("outboundNotifications.kind.adapterWorkStatusChangedIdentifiers"),
        };
      default:
        return {
          content: formatMessage("outboundNotifications.kind.adapterOtherContent"),
          identifiers: formatMessage("outboundNotifications.kind.adapterOtherIdentifiers"),
        };
    }
  }
  switch (kind) {
    case "mention":
      return {
        content: formatMessage("outboundNotifications.kind.mentionContent"),
        identifiers: formatMessage("outboundNotifications.kind.mentionIdentifiers"),
      };
    case "approval_request":
      return {
        content: formatMessage("outboundNotifications.kind.approvalRequestContent"),
        identifiers: formatMessage("outboundNotifications.kind.approvalRequestIdentifiers"),
      };
    case "approval.resolved":
      return {
        content: formatMessage("outboundNotifications.kind.approvalResolvedContent"),
        identifiers: formatMessage("outboundNotifications.kind.approvalResolvedIdentifiers"),
      };
    case "work.status_changed":
      return {
        content: formatMessage("outboundNotifications.kind.workStatusChangedContent"),
        identifiers: formatMessage("outboundNotifications.kind.workStatusChangedIdentifiers"),
      };
    case "message.created":
      return {
        content: includeBody
          ? formatMessage("outboundNotifications.kind.messageCreatedContentWithBody")
          : formatMessage("outboundNotifications.kind.messageCreatedContentIdOnly"),
        identifiers: formatMessage("outboundNotifications.kind.messageCreatedIdentifiers"),
      };
    case "signal.received":
      return {
        content: formatMessage("outboundNotifications.kind.signalReceivedContent"),
        identifiers: formatMessage("outboundNotifications.kind.signalReceivedIdentifiers"),
      };
    case "signal.claimed":
      return {
        content: formatMessage("outboundNotifications.kind.signalClaimedContent"),
        identifiers: formatMessage("outboundNotifications.kind.signalClaimedIdentifiers"),
      };
    case "signal.resolved":
      return {
        content: formatMessage("outboundNotifications.kind.signalResolvedContent"),
        identifiers: formatMessage("outboundNotifications.kind.signalResolvedIdentifiers"),
      };
    case "system.signal.paused":
      return {
        content: formatMessage("outboundNotifications.kind.systemSignalPausedContent"),
        identifiers: formatMessage("outboundNotifications.kind.systemSignalPausedIdentifiers"),
      };
    case "work_item.created":
      return {
        content: formatMessage("outboundNotifications.kind.workItemCreatedContent"),
        identifiers: formatMessage("outboundNotifications.kind.workItemCreatedIdentifiers"),
      };
    case "work_item.assigned":
      return {
        content: formatMessage("outboundNotifications.kind.workItemAssignedContent"),
        identifiers: formatMessage("outboundNotifications.kind.workItemAssignedIdentifiers"),
      };
    case "work_item.closed":
      return {
        content: formatMessage("outboundNotifications.kind.workItemClosedContent"),
        identifiers: formatMessage("outboundNotifications.kind.workItemClosedIdentifiers"),
      };
    case "subscription.disabled":
      return {
        content: formatMessage("outboundNotifications.kind.subscriptionDisabledContent"),
        identifiers: formatMessage("outboundNotifications.kind.subscriptionDisabledIdentifiers"),
      };
  }
}

export function formatSubscriptionStatus(
  formatMessage: MessageService["formatMessage"],
  subscription: {
    enabled: boolean;
    disabledReason?: string;
    ownerOrphaned?: boolean;
  }
): { tone: "ok" | "warn" | "danger" | "muted"; label: string } {
  switch (eventSubscriptionState(subscription)) {
    case "enabled":
      return {
        tone: "ok",
        label: formatMessage("outboundNotifications.status.enabled"),
      };
    case "owner_orphaned":
      return {
        tone: "warn",
        label: formatMessage("outboundNotifications.status.ownerOrphaned"),
      };
    case "disabled_by_admin":
      return {
        tone: "muted",
        label: formatMessage("outboundNotifications.status.disabledByAdmin"),
      };
    case "auto_disabled":
      return {
        tone: "warn",
        label: formatMessage("outboundNotifications.status.autoDisabled"),
      };
    case "needs_review":
      return {
        tone: "danger",
        label: formatMessage("outboundNotifications.status.needsReview"),
      };
  }
}

export function formatDisabledReason(
  formatMessage: MessageService["formatMessage"],
  subscription: {
    enabled: boolean;
    disabledReason?: string;
    ownerOrphaned?: boolean;
  }
): string | null {
  const state = eventSubscriptionState(subscription);
  if (state === "enabled") return null;
  if (state === "owner_orphaned") {
    return formatMessage("outboundNotifications.reason.ownerOrphaned");
  }
  if (state === "disabled_by_admin") {
    return formatMessage("outboundNotifications.reason.disabledByAdmin");
  }
  if (state === "auto_disabled") {
    switch (subscription.disabledReason) {
      case "destination_gone":
        return formatMessage("outboundNotifications.reason.destinationGone");
      case "consecutive_failures":
        return formatMessage("outboundNotifications.reason.consecutiveFailures");
      case "private_channel_admin_absent":
      case "no_channel_admin":
        return formatMessage("outboundNotifications.reason.adminAbsent");
      default:
        return formatMessage("outboundNotifications.reason.server5xx");
    }
  }
  return formatMessage("outboundNotifications.reason.needsReview");
}

export function formatDeliveryFailureLine(
  formatMessage: MessageService["formatMessage"],
  count: number
): string | null {
  return count > 0
    ? formatMessage("outboundNotifications.status.failureStreak", {
        count: String(count),
      })
    : null;
}

export function formatDeliveryOutcome(
  formatMessage: MessageService["formatMessage"],
  outcome: DeliveryOutcome
): string {
  switch (outcome) {
    case "delivered":
      return formatMessage("outboundNotifications.deliveries.outcomeDelivered");
    case "failed":
      return formatMessage("outboundNotifications.deliveries.outcomeFailed");
    case "retrying":
      return formatMessage("outboundNotifications.deliveries.outcomeRetrying");
    case "pending":
      return formatMessage("outboundNotifications.deliveries.outcomePending");
    case "skipped":
      return formatMessage("outboundNotifications.deliveries.outcomeSkipped");
  }
}

export function formatDeliveryFailureClass(
  formatMessage: MessageService["formatMessage"],
  failureClass: DeliveryFailureClass
): string {
  switch (failureClass) {
    case "gone":
      return formatMessage("outboundNotifications.deliveries.failureGone");
    case "client_error":
      return formatMessage("outboundNotifications.deliveries.failureClientError");
    case "timeout":
      return formatMessage("outboundNotifications.deliveries.failureTimeout");
    case "connect":
      return formatMessage("outboundNotifications.deliveries.failureConnect");
    case "server_error":
      return formatMessage("outboundNotifications.deliveries.failureServerError");
    case "refused":
      return formatMessage("outboundNotifications.deliveries.failureRefused");
    case "rate_limited":
      return formatMessage("outboundNotifications.deliveries.failureRateLimited");
  }
}

function formatActionErrorHead(
  formatMessage: MessageService["formatMessage"],
  action: ExtendedSubscriptionAction
): string {
  switch (action) {
    case "load":
      return formatMessage("outboundNotifications.error.load");
    case "create":
      return formatMessage("outboundNotifications.error.create");
    case "enable":
      return formatMessage("outboundNotifications.error.enable");
    case "disable":
      return formatMessage("outboundNotifications.error.disable");
    case "delete":
      return formatMessage("outboundNotifications.error.delete");
    case "test":
      return formatMessage("outboundNotifications.error.test");
    case "rotate":
      return formatMessage("outboundNotifications.error.rotate");
    case "deliveries":
      return formatMessage("outboundNotifications.error.deliveries");
    case "redeliver":
      return formatMessage("outboundNotifications.error.redeliver");
  }
}

function joinParts(head: string, detail: string): string {
  return [head, detail].join(" ");
}

export function formatSubscriptionError(
  formatMessage: MessageService["formatMessage"],
  action: ExtendedSubscriptionAction,
  error: unknown
): string {
  if (error instanceof WireShapeError) {
    if (action === "create") {
      return formatMessage("outboundNotifications.error.detailUnverifiedCreate");
    }
    return joinParts(
      formatActionErrorHead(formatMessage, action),
      formatMessage("outboundNotifications.error.detailWireShape")
    );
  }
  const head = formatActionErrorHead(formatMessage, action);
  if (error instanceof NetworkError) {
    return joinParts(head, networkErrorMessage(formatMessage, error));
  }
  if (!(error instanceof ApiError)) {
    return joinParts(head, formatMessage("outboundNotifications.error.detailGeneric"));
  }
  switch (error.status) {
    case 400:
      return joinParts(head, formatMessage("outboundNotifications.error.detailBadRequest"));
    case 401:
      return joinParts(head, formatMessage("outboundNotifications.error.detailUnauthorized"));
    case 403:
      return joinParts(head, formatMessage("outboundNotifications.error.detailForbidden"));
    case 404:
      return joinParts(head, formatMessage("outboundNotifications.error.detailNotFound"));
    case 409:
      return joinParts(
        head,
        action === "redeliver"
          ? formatMessage("outboundNotifications.error.detailRedeliverDisabled")
          : formatMessage("outboundNotifications.error.detailGeneric")
      );
    case 429:
      return joinParts(head, formatMessage("outboundNotifications.error.detailTooMany"));
    default:
      return joinParts(head, formatMessage("outboundNotifications.error.detailGeneric"));
  }
}
