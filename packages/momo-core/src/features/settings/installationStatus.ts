// =============================================================================
// 설치 상태 · 경보 주소 계약 (ADR-0234 D1~D4 · Q5 · #7472 wh-U5 · S12).
//
// 보안 경계:
//   1. `GET /v1/status`는 전용 헤더 `X-Oort-Status-Token`만 사용하며,
//      사용자 로그인 세션(`Authorization: Bearer <jwt>`)을 절대 싣지 않는다.
//   2. 운영자 상태 토큰은 상세 상태 읽기 전용이다. 경보 주소 쓰기·삭제·시험 발송은
//      `PLATFORM_ADMIN_EMAILS` 설치 운영자 로그인 세션(`settingsRequest`)으로만 열린다.
//   3. 파서는 닫힌 필드·닫힌 코드만 허용하고, 워크스페이스·채널 이름·오류 원문·
//      비밀 주소 원문·토큰을 모두 폐기한다.
//   4. 읽기 실패(네트워크 오류·401·404·429·500·파싱 실패)를 `ok`(정상)으로
//      접지 않는다.
// =============================================================================

import { AccountOriginRefused, originOfBase } from "../../lib/accountSet";
import { ApiError } from "../../lib/api";
import { fetchWithDeadline, NetworkError } from "../../lib/http";
import {
  AUTHED_REDIRECT,
  assertOwnOrigin,
  bindingOfAccount,
} from "../../lib/requestBinding";
import { absoluteApiBase, coreSession } from "../../runtime/host";
import { WireShapeError } from "../../lib/wire";
import { settingsRequest } from "./api";

/** Dedicated operator status header (ADR-0234 D1, status.rs `STATUS_TOKEN_HEADER`). */
export const STATUS_TOKEN_HEADER = "X-Oort-Status-Token";

/** Overall installation status values (ADR-0234 D1 · O2). */
export const OVERALL_STATUSES = ["ok", "degraded", "down"] as const;
export type OverallStatus = (typeof OVERALL_STATUSES)[number];

/** Per-component status values (ADR-0234 D1). */
export const COMPONENT_STATUSES = ["ok", "degraded", "down", "inactive"] as const;
export type ComponentStatus = (typeof COMPONENT_STATUSES)[number];

/** Closed error codes emitted by `GET /v1/status` (ADR-0234 D1, status.rs `StatusErrorCode`). */
export const STATUS_ERROR_CODES = [
  "db_error",
  "upstream_error",
  "publish_failed",
  "delivery_failed",
  "push_failed",
  "job_failed",
  "queue_lagging",
  "heartbeat_stale",
  "heartbeat_missing",
  "drain_stalled",
  "scheduler_blocked",
  "storage_unavailable",
] as const;
export type StatusErrorCode = (typeof STATUS_ERROR_CODES)[number];

/** Fixed component keys in operator detailed status (ADR-0234 D1 · D2). */
export const INSTALLATION_COMPONENT_KEYS = [
  "database",
  "relay",
  "webhook-sender",
  "notifier",
  "agent-worker",
  "scheduler",
  "storage",
] as const;
export type InstallationComponentKey = (typeof INSTALLATION_COMPONENT_KEYS)[number];

/** Queue/heartbeat worker component keys (those with pending/oldest/failures/lastSeen). */
export const WORKER_COMPONENT_KEYS = [
  "relay",
  "webhook-sender",
  "notifier",
  "agent-worker",
  "scheduler",
] as const;
export type WorkerComponentKey = (typeof WORKER_COMPONENT_KEYS)[number];

/** Alert delivery formats shared with ADR-0233 (ADR-0234 D4 · O3). */
export const ALERT_DELIVERY_FORMATS = ["oort", "slack", "discord"] as const;
export type AlertDeliveryFormat = (typeof ALERT_DELIVERY_FORMATS)[number];

/** Public unauthenticated summary (`GET /v1/status` without token). */
export interface PublicInstallationStatus {
  kind: "public";
  status: OverallStatus;
  checkedAt: string;
}

/** Database component snapshot. */
export interface DatabaseComponentStatus {
  status: ComponentStatus;
  migrationsApplied: number | null;
  lastErrorCode: StatusErrorCode | null;
  /** True when the server sent a non-empty error code outside the closed set (raw text discarded). */
  unknownErrorCode: boolean;
}

/** Worker component snapshot (`relay`, `webhook-sender`, `notifier`, `agent-worker`, `scheduler`). */
export interface WorkerComponentStatus {
  status: ComponentStatus;
  pending: number;
  oldestPendingSeconds: number;
  recentFailures: number;
  lastSeenSeconds: number | null;
  lastErrorCode: StatusErrorCode | null;
  unknownErrorCode: boolean;
}

/** Storage component snapshot. */
export interface StorageComponentStatus {
  status: ComponentStatus;
  /** Safe closed backend identifier (e.g. `local`, `s3`, `r2`, `gcs`); raw URLs/paths stripped. */
  backend: string | null;
  lastErrorCode: StatusErrorCode | null;
  unknownErrorCode: boolean;
}

/** Operator detailed response (`GET /v1/status` with `X-Oort-Status-Token`). */
export interface DetailedInstallationStatus {
  kind: "detailed";
  status: OverallStatus;
  version: string | null;
  checkedAt: string;
  components: {
    database: DatabaseComponentStatus;
    relay: WorkerComponentStatus;
    "webhook-sender": WorkerComponentStatus;
    notifier: WorkerComponentStatus;
    "agent-worker": WorkerComponentStatus;
    scheduler: WorkerComponentStatus;
    storage: StorageComponentStatus;
  };
}

export type InstallationStatusSnapshot =
  | PublicInstallationStatus
  | DetailedInstallationStatus;

/** Masked server-side installation alert configuration (ADR-0234 D4 · S12). */
export interface InstallationAlertConfig {
  configured: boolean;
  format: AlertDeliveryFormat | null;
  /** Host-only or server-masked summary; never a raw webhook URL or secret token. */
  maskedTarget: string | null;
  updatedAt: string | null;
  deadMansSwitchConfigured: boolean;
  deadMansSwitchMaskedTarget: string | null;
}

export interface InstallationAlertWriteInput {
  format: AlertDeliveryFormat;
  url: string;
}

/**
 * Authorization proof for installation alert mutations (ADR-0234 D4 · Acceptance 6).
 * Static operator status tokens are strictly read-only and must never authorize writes.
 */
export interface InstallationAlertWriteAuthContext {
  /** True only when the current user's installation operator session was approved by the server. */
  hasOperatorSession: boolean;
  /** True if the caller attempted to authorize with an `X-Oort-Status-Token` instead of a session. */
  usingStatusTokenOnly?: boolean;
}

export type AlertUrlValidationError =
  | "empty"
  | "invalid_url"
  | "https_required"
  | "credentials_forbidden"
  | "private_host_forbidden";

export type AlertUrlValidationResult =
  | { ok: true; normalizedUrl: string; maskedHost: string }
  | { ok: false; error: AlertUrlValidationError };

/** Client-side paths for S12 installation alert settings (wh-S3 ⑤ contract). */
export const INSTALLATION_STATUS_PATH = "/v1/status";
export const INSTALLATION_ALERT_CONFIG_PATH = "/v1/installation/alert-config";
export const INSTALLATION_ALERT_TEST_PATH = "/v1/installation/alert-config/test";

// --- Helpers -----------------------------------------------------------------

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asOverallStatus(value: unknown): OverallStatus | null {
  return typeof value === "string" && (OVERALL_STATUSES as readonly string[]).includes(value)
    ? (value as OverallStatus)
    : null;
}

function asComponentStatus(value: unknown): ComponentStatus | null {
  return typeof value === "string" && (COMPONENT_STATUSES as readonly string[]).includes(value)
    ? (value as ComponentStatus)
    : null;
}

function asAlertFormat(value: unknown): AlertDeliveryFormat | null {
  return typeof value === "string" && (ALERT_DELIVERY_FORMATS as readonly string[]).includes(value)
    ? (value as AlertDeliveryFormat)
    : null;
}

function parseErrorCode(value: unknown): { code: StatusErrorCode | null; unknown: boolean } {
  if (value === undefined || value === null || value === "") {
    return { code: null, unknown: false };
  }
  if (typeof value === "string" && (STATUS_ERROR_CODES as readonly string[]).includes(value)) {
    return { code: value as StatusErrorCode, unknown: false };
  }
  // Never echo unknown error strings: discard raw text and flag as unknown closed code.
  return { code: null, unknown: true };
}

function nonNegativeInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    throw new WireShapeError();
  }
  return Math.floor(value);
}

function optionalNonNegativeInt(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return null;
  return Math.floor(value);
}

const SAFE_VERSION_RE = /^[A-Za-z0-9._+-]{1,48}$/;
const SAFE_BACKEND_RE = /^[a-z0-9_-]{1,24}$/;
const RFC3339_TIMESTAMP_RE =
  /^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;
const SAFE_MASKED_HOSTNAME_RE =
  /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function daysInMonth(year: number, month: number): number {
  if (month === 2) {
    const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    return leap ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

/**
 * Validates an RFC3339 timestamp string (rejecting empty, non-date, or impossible calendar dates).
 */
export function parseRfc3339Timestamp(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  const match = RFC3339_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;
  if (!Number.isFinite(Date.parse(trimmed))) return null;
  return trimmed;
}

function assertStatusMatchesHttp(status: OverallStatus, httpStatus: number): void {
  if (httpStatus === 200 && (status === "ok" || status === "degraded")) return;
  if (httpStatus === 503 && status === "down") return;
  throw new WireShapeError();
}

function sanitizeSafeToken(value: unknown, pattern: RegExp): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return pattern.test(trimmed) ? trimmed : null;
}

/**
 * Masks any target summary so only a cleanly separated hostname (`<host>/…`)
 * is ever shown. Paths, query strings, credentials, and ambiguous values are
 * dropped completely (`null`) so secrets can never leak onto the screen.
 */
export function sanitizeMaskedTarget(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || /[\s\\@]/.test(trimmed)) return null;

  let candidate: string;
  if (/^https?:\/\//i.test(trimmed)) {
    candidate = trimmed;
  } else {
    // Reject non-http(s) schemes and scheme-relative or path-only values.
    if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed) || trimmed.startsWith("/")) {
      return null;
    }
    candidate = `https://${trimmed}`;
  }

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;
  const host = parsed.hostname.toLowerCase();
  if (!host || !SAFE_MASKED_HOSTNAME_RE.test(host)) return null;
  return `${host}/…`;
}

// --- Pure parsers (allow-list only; zero tenant names / raw errors) ----------

/**
 * Parses an unauthenticated `GET /v1/status` payload.
 * Throws `WireShapeError` on invalid shape, unparseable `checked_at`, or
 * HTTP status/body mismatch (`200` -> `ok|degraded`, `503` -> `down`).
 */
export function parsePublicInstallationStatus(
  raw: unknown,
  httpStatus?: number
): PublicInstallationStatus {
  if (!isPlainRecord(raw)) {
    throw new WireShapeError();
  }
  const status = asOverallStatus(raw.status);
  const checkedAt = parseRfc3339Timestamp(raw.checked_at);
  if (!status || !checkedAt) {
    throw new WireShapeError();
  }
  if (httpStatus !== undefined) {
    assertStatusMatchesHttp(status, httpStatus);
  }
  return { kind: "public", status, checkedAt };
}

function parseDatabaseComponent(raw: unknown): DatabaseComponentStatus {
  if (!isPlainRecord(raw)) {
    throw new WireShapeError();
  }
  const status = asComponentStatus(raw.status);
  if (!status) throw new WireShapeError();
  const err = parseErrorCode(raw.last_error_code);
  return {
    status,
    migrationsApplied: optionalNonNegativeInt(raw.migrations_applied),
    lastErrorCode: err.code,
    unknownErrorCode: err.unknown,
  };
}

function parseWorkerComponent(raw: unknown): WorkerComponentStatus {
  if (!isPlainRecord(raw)) {
    throw new WireShapeError();
  }
  const status = asComponentStatus(raw.status);
  if (!status) throw new WireShapeError();
  const err = parseErrorCode(raw.last_error_code);
  const oldestRaw =
    raw.oldest_pending_seconds !== undefined
      ? raw.oldest_pending_seconds
      : raw.oldest_job_seconds;
  return {
    status,
    pending: nonNegativeInt(raw.pending),
    oldestPendingSeconds: nonNegativeInt(oldestRaw),
    recentFailures: nonNegativeInt(raw.recent_failures),
    lastSeenSeconds: optionalNonNegativeInt(raw.last_seen_seconds),
    lastErrorCode: err.code,
    unknownErrorCode: err.unknown,
  };
}

function parseStorageComponent(raw: unknown): StorageComponentStatus {
  if (!isPlainRecord(raw)) {
    throw new WireShapeError();
  }
  const status = asComponentStatus(raw.status);
  if (!status) throw new WireShapeError();
  const err = parseErrorCode(raw.last_error_code);
  return {
    status,
    backend: sanitizeSafeToken(raw.backend, SAFE_BACKEND_RE),
    lastErrorCode: err.code,
    unknownErrorCode: err.unknown,
  };
}

/**
 * Parses an operator-token `GET /v1/status` payload.
 * Strict allow-list: any unexpected keys (workspace names, channel names, raw errors,
 * URLs, tokens) are dropped completely.
 */
export function parseDetailedInstallationStatus(
  raw: unknown,
  httpStatus?: number
): DetailedInstallationStatus {
  const summary = parsePublicInstallationStatus(raw, httpStatus);
  const rec = raw as Record<string, unknown>;
  if (!isPlainRecord(rec.components)) {
    throw new WireShapeError();
  }
  const comp = rec.components;
  return {
    kind: "detailed",
    status: summary.status,
    version: sanitizeSafeToken(rec.version, SAFE_VERSION_RE),
    checkedAt: summary.checkedAt,
    components: {
      database: parseDatabaseComponent(comp.database),
      relay: parseWorkerComponent(comp.relay),
      "webhook-sender": parseWorkerComponent(comp["webhook-sender"]),
      notifier: parseWorkerComponent(comp.notifier),
      "agent-worker": parseWorkerComponent(comp["agent-worker"]),
      scheduler: parseWorkerComponent(comp.scheduler),
      storage: parseStorageComponent(comp.storage),
    },
  };
}

/**
 * Parses `GET /v1/installation/alert-config` / `PUT /v1/installation/alert-config` response.
 * Fail-closed: rejects empty/unknown JSON objects (missing boolean `configured`, invalid format,
 * or invalid timestamps) so unrecognized responses never grant operator entry or report save success.
 * Never reads raw `url`, `secret`, or `token` fields.
 */
export function parseInstallationAlertConfig(raw: unknown): InstallationAlertConfig {
  if (!isPlainRecord(raw)) {
    throw new WireShapeError();
  }
  if (typeof raw.configured !== "boolean") {
    throw new WireShapeError();
  }
  const configured = raw.configured;
  const format = asAlertFormat(raw.format);
  if (configured && format === null) {
    throw new WireShapeError();
  }
  if (!configured && raw.format !== undefined && raw.format !== null) {
    throw new WireShapeError();
  }
  const maskedTarget = sanitizeMaskedTarget(
    raw.maskedTarget ?? raw.masked_target ?? raw.targetHost ?? raw.target_host
  );
  const updatedAtRaw = raw.updatedAt ?? raw.updated_at;
  let updatedAt: string | null = null;
  if (updatedAtRaw !== undefined && updatedAtRaw !== null) {
    updatedAt = parseRfc3339Timestamp(updatedAtRaw);
    if (updatedAt === null) {
      throw new WireShapeError();
    }
  }
  const dmsRaw =
    raw.deadMansSwitchConfigured !== undefined
      ? raw.deadMansSwitchConfigured
      : raw.dead_mans_switch_configured;
  if (dmsRaw !== undefined && dmsRaw !== null && typeof dmsRaw !== "boolean") {
    throw new WireShapeError();
  }
  const dmsConfigured = dmsRaw === true;
  const dmsMasked = sanitizeMaskedTarget(
    raw.deadMansSwitchMaskedTarget ?? raw.dead_mans_switch_masked_target
  );
  return {
    configured,
    format: configured ? format : null,
    maskedTarget: configured ? maskedTarget : null,
    updatedAt: configured ? updatedAt : null,
    deadMansSwitchConfigured: dmsConfigured,
    deadMansSwitchMaskedTarget: dmsConfigured ? dmsMasked : null,
  };
}

// --- URL validation (ADR-0234 D4 · 불변식 8) ---------------------------------

function isPrivateOrLocalHostname(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host === "localhost.localdomain" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  // IPv6 loopback / link-local / unique-local / IPv4-mapped loopback
  if (
    host === "::1" ||
    host === "::" ||
    host.startsWith("fe80:") ||
    host.startsWith("fc") ||
    host.startsWith("fd") ||
    host.startsWith("::ffff:127.") ||
    host.startsWith("::ffff:10.") ||
    host.startsWith("::ffff:192.168.")
  ) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const a = Number(ipv4[1]);
    const b = Number(ipv4[2]);
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

/**
 * Validates an operator alert webhook URL on the client before sending.
 * Enforces HTTPS, no embedded credentials, and no loopback/private/local hosts.
 * Never echoes the raw URL in error results.
 */
export function validateAlertTargetUrl(rawUrl: string): AlertUrlValidationResult {
  const trimmed = rawUrl.trim();
  if (!trimmed) return { ok: false, error: "empty" };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: "invalid_url" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, error: "https_required" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: "credentials_forbidden" };
  }
  if (!parsed.hostname || isPrivateOrLocalHostname(parsed.hostname)) {
    return { ok: false, error: "private_host_forbidden" };
  }
  return {
    ok: true,
    normalizedUrl: parsed.toString(),
    maskedHost: `${parsed.hostname}/…`,
  };
}

// --- Auth boundary guard (ADR-0234 D1 · D4 · Acceptance 6) -------------------

/**
 * Enforces that installation alert writes only proceed with an approved
 * installation operator login session — never with a read-only status token.
 */
export function assertInstallationAlertWriteAllowed(
  auth: InstallationAlertWriteAuthContext
): void {
  if (auth.usingStatusTokenOnly === true) {
    throw new ApiError(403, "status_token_read_only", "status_token_read_only");
  }
  if (auth.hasOperatorSession !== true) {
    throw new ApiError(403, "operator_session_required", "operator_session_required");
  }
}

// --- URL helper --------------------------------------------------------------

/** Builds the displayable `GET /v1/status` endpoint URL for the active server origin. */
export function buildInstallationStatusUrl(baseUrl?: string): string {
  const base = (baseUrl ?? absoluteApiBase()).replace(/\/+$/, "");
  return `${base}${INSTALLATION_STATUS_PATH}`;
}

// --- Network transport -------------------------------------------------------

/**
 * Fetches `GET /v1/status`.
 *
 * Security contract:
 * - Never attaches `Authorization` (server rejects mixed Bearer sessions with 401).
 * - Attaches `X-Oort-Status-Token` only when `statusToken` is non-empty.
 * - Accepts HTTP 200 (`ok` | `degraded`) and HTTP 503 (`down`) ONLY when the JSON body
 *   parses cleanly as the expected status payload; any other status, malformed body, or
 *   network failure throws so a failed read is never rendered as `ok`.
 */
export async function fetchInstallationStatus(options: {
  statusToken?: string;
  signal?: AbortSignal;
  baseUrl?: string;
  pinnedOrigin?: string | null;
} = {}): Promise<InstallationStatusSnapshot> {
  const trimmedToken = options.statusToken?.trim() ?? "";
  const hasToken = trimmedToken.length > 0;
  const bound = bindingOfAccount(coreSession());
  const rawBase = options.baseUrl !== undefined ? options.baseUrl : bound.base;
  const url = `${rawBase.replace(/\/+$/, "")}${INSTALLATION_STATUS_PATH}`;

  if (hasToken) {
    assertOwnOrigin(url, bound.pin);
    if (options.pinnedOrigin !== undefined) {
      if (!options.pinnedOrigin) {
        throw new AccountOriginRefused();
      }
      assertOwnOrigin(url, { origin: options.pinnedOrigin, pageOrigin: bound.pin.pageOrigin });
    } else if (bound.pin.origin === null && (!url.startsWith("/") || url.startsWith("//"))) {
      const fallbackOrigin = originOfBase(bound.base);
      if (!fallbackOrigin) {
        throw new AccountOriginRefused();
      }
      assertOwnOrigin(url, { origin: fallbackOrigin, pageOrigin: bound.pin.pageOrigin });
    }
  }

  const headers = new Headers();
  headers.set("Accept", "application/json");
  if (hasToken) {
    headers.set(STATUS_TOKEN_HEADER, trimmedToken);
  }
  // Explicitly guarantee Authorization is absent even if defaults ever change.
  headers.delete("Authorization");

  const res = await fetchWithDeadline(url, {
    method: "GET",
    headers,
    signal: options.signal,
    ...(hasToken ? { redirect: AUTHED_REDIRECT } : {}),
  });

  // HTTP 200 (ok | degraded) and HTTP 503 (down) both carry valid status JSON per ADR-0234 D1.
  if (res.status === 200 || res.status === 503) {
    const parsed = res.jsonOrNull<unknown>();
    if (parsed !== null) {
      if (hasToken) {
        return parseDetailedInstallationStatus(parsed, res.status);
      }
      return parsePublicInstallationStatus(parsed, res.status);
    }
    throw new WireShapeError();
  }

  const errBody = res.jsonOrNull<{ error?: { code?: unknown } }>();
  const code = errBody?.error?.code;
  // Never include raw server error text or tokens in the thrown ApiError message.
  throw new ApiError(
    res.status,
    `HTTP ${res.status}`,
    typeof code === "string" && code !== "" ? code : undefined
  );
}

/**
 * Reads the installation alert configuration using the signed-in operator session.
 * Non-operators receive 403; servers without the route return 404/405/501.
 * Never sends `X-Oort-Status-Token`.
 */
export async function fetchInstallationAlertConfig(
  signal?: AbortSignal
): Promise<InstallationAlertConfig> {
  const raw = await settingsRequest<unknown>(INSTALLATION_ALERT_CONFIG_PATH, {
    method: "GET",
    signal,
  });
  return parseInstallationAlertConfig(raw);
}

/**
 * Saves the installation alert target URL and format using the approved operator session.
 * Rejects status-token-only callers and invalid/private URLs before any network request.
 */
export async function saveInstallationAlertConfig(
  input: InstallationAlertWriteInput,
  auth: InstallationAlertWriteAuthContext
): Promise<InstallationAlertConfig> {
  assertInstallationAlertWriteAllowed(auth);
  const check = validateAlertTargetUrl(input.url);
  if (!check.ok) {
    throw new ApiError(400, check.error, check.error);
  }
  const raw = await settingsRequest<unknown>(INSTALLATION_ALERT_CONFIG_PATH, {
    method: "PUT",
    body: JSON.stringify({
      format: input.format,
      url: check.normalizedUrl,
    }),
  });
  const parsed = parseInstallationAlertConfig(raw);
  if (!parsed.configured || parsed.format !== input.format) {
    throw new WireShapeError();
  }
  return parsed;
}

/** Clears the saved installation alert configuration using the approved operator session. */
export async function deleteInstallationAlertConfig(
  auth: InstallationAlertWriteAuthContext
): Promise<void> {
  assertInstallationAlertWriteAllowed(auth);
  const raw = await settingsRequest<unknown>(INSTALLATION_ALERT_CONFIG_PATH, {
    method: "DELETE",
  });
  if (!isPlainRecord(raw)) {
    throw new WireShapeError();
  }
  if (raw.deleted === true) return;
  const parsed = parseInstallationAlertConfig(raw);
  if (parsed.configured !== false) {
    throw new WireShapeError();
  }
}

/** Sends one test alert through the saved installation alert target using the operator session. */
export async function sendTestInstallationAlert(
  auth: InstallationAlertWriteAuthContext
): Promise<{ sent: boolean }> {
  assertInstallationAlertWriteAllowed(auth);
  const raw = await settingsRequest<unknown>(INSTALLATION_ALERT_TEST_PATH, {
    method: "POST",
    body: JSON.stringify({}),
  });
  if (!isPlainRecord(raw) || typeof raw.sent !== "boolean") {
    throw new WireShapeError();
  }
  return { sent: raw.sent };
}

// --- Error classification (no raw error text, no secret leakage) -------------

export type StatusReadFailureKind =
  | "invalid_token"
  | "rate_limited"
  | "disabled"
  | "network"
  | "unavailable";

export function classifyStatusReadFailure(error: unknown): StatusReadFailureKind {
  if (error instanceof NetworkError) return "network";
  if (error instanceof ApiError) {
    if (error.status === 401 || error.status === 403) return "invalid_token";
    if (error.status === 429) return "rate_limited";
    if (error.status === 404 || error.status === 405 || error.status === 501) return "disabled";
  }
  return "unavailable";
}

export type AlertWriteFailureKind =
  | "forbidden"
  | "status_token_read_only"
  | "invalid_url"
  | "network"
  | "unavailable";

export function classifyAlertWriteFailure(error: unknown): AlertWriteFailureKind {
  if (error instanceof NetworkError) return "network";
  if (error instanceof ApiError) {
    if (error.code === "status_token_read_only") return "status_token_read_only";
    if (error.status === 401 || error.status === 403) return "forbidden";
    if (error.status === 400 || error.status === 422) return "invalid_url";
  }
  return "unavailable";
}
