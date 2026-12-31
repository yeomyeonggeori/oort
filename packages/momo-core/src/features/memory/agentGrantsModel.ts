import { ApiError, type MembershipRole } from "../../lib/api";
import { NetworkError } from "../../lib/http";
import {
  arrayField,
  bool,
  num,
  record,
  str,
  WireShapeError,
} from "../../lib/wire";
import { serverSaysAbsent } from "../capabilities/serverSurfaces";
import { isPlaceholderModel } from "../routing/routingModel";
import type { MemoryOperatorSwitches } from "./model";

// =============================================================================
// Per-agent team-memory read grants (ADR-0196 증보 2026-12-02 · ADR-0229 D2 · D3,
// #7390). Shared pure model for web, desktop, and mobile screens.
//
// Invariants:
//   1. Closed four-state grant status: `not_granted | granted | revoked |
//      owner_opted_out`. (Re-grant-required state is out of scope here.)
//   2. Never invent values the server omitted. Optional fields (`classification`,
//      `owner`, grant/revoke/opt-out timestamps and actor ids) stay `undefined`
//      when absent, and missing/unknown required enum values throw `WireShapeError`.
//   3. Old servers without these routes (404/405/501 on list or read, or static
//      `teamMemory` surface disabled) fold quietly into `not_provided` so screen
//      entry points disappear without showing a failure banner. Transient 5xx,
//      429, 401, and network faults never fold into `not_provided`.
//   4. Action/mutation errors map into a closed kind union where `403`
//      (forbidden) and `404` (missing target) share one kind so callers never
//      distinguish hidden/unauthorized targets from nonexistent ones.
// =============================================================================

export const AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA = "momo.memory.agent_grants.v1" as const;
export const AGENT_TEAM_MEMORY_GRANT_SCHEMA = "momo.memory.agent_grant.v1" as const;

/** Server 409 `error.code` when an owner tries to resume without a live admin grant (R56). */
export const TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE = "team_memory_admin_grant_required" as const;

export const AGENT_TEAM_MEMORY_GRANT_STATES = [
  "not_granted",
  "granted",
  "revoked",
  "owner_opted_out",
] as const;
export type AgentTeamMemoryGrantState = (typeof AGENT_TEAM_MEMORY_GRANT_STATES)[number];

export const AGENT_TEAM_MEMORY_CLASSIFICATIONS = ["personal", "team"] as const;
export type AgentTeamMemoryClassification = (typeof AGENT_TEAM_MEMORY_CLASSIFICATIONS)[number];

export const AGENT_TEAM_MEMORY_CLASSIFICATION_STATUSES = ["classified", "pending"] as const;
export type AgentTeamMemoryClassificationStatus =
  (typeof AGENT_TEAM_MEMORY_CLASSIFICATION_STATUSES)[number];

export const AGENT_TEAM_MEMORY_EXECUTION_PLACES = [
  "local_machine",
  "same_server",
  "shared_runner",
  "dedicated_runner",
  "external_connection",
] as const;
export type AgentTeamMemoryExecutionPlace = (typeof AGENT_TEAM_MEMORY_EXECUTION_PLACES)[number];

/** Whether the execution place runs inside the oort server or outside it (ADR-0196 · ADR-0228). */
export const AGENT_TEAM_MEMORY_EXECUTION_SIDES = ["inside_server", "outside_server"] as const;
export type AgentTeamMemoryExecutionSide = (typeof AGENT_TEAM_MEMORY_EXECUTION_SIDES)[number];

export const AGENT_TEAM_MEMORY_AUTH_LOCATIONS = [
  "local_device",
  "hermes",
  "server_vault",
  "external_provider",
] as const;
export type AgentTeamMemoryAuthLocation = (typeof AGENT_TEAM_MEMORY_AUTH_LOCATIONS)[number];

export const AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS = [
  "owner",
  "team",
  "external_runtime",
] as const;
export type AgentTeamMemoryModelLicenseOwner =
  (typeof AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS)[number];

export const AGENT_TEAM_MEMORY_INVOCATION_SCOPES = ["owner_only", "workspace"] as const;
export type AgentTeamMemoryInvocationScope = (typeof AGENT_TEAM_MEMORY_INVOCATION_SCOPES)[number];

export const AGENT_TEAM_MEMORY_CALLABLE_BY = ["owner_only", "teammates"] as const;
export type AgentTeamMemoryCallableBy = (typeof AGENT_TEAM_MEMORY_CALLABLE_BY)[number];

export interface AgentTeamMemoryGrantOwner {
  id: string;
  displayName: string;
}

/**
 * One agent's team-memory read grant view as returned by the server
 * (`docs/api/openapi.yaml` → `AgentTeamMemoryGrant`). Never carries memory
 * titles, bodies, or counts.
 */
export interface AgentTeamMemoryGrant {
  agentId: string;
  handle: string;
  displayName: string;
  status: string;
  /** Absent when the server did not send a settled classification (e.g. `pending`). */
  classification?: AgentTeamMemoryClassification;
  classificationStatus: AgentTeamMemoryClassificationStatus;
  /** Absent when the agent has no individual human owner. */
  owner?: AgentTeamMemoryGrantOwner;
  invocationScope: AgentTeamMemoryInvocationScope;
  callableBy: AgentTeamMemoryCallableBy;
  executionPlace: AgentTeamMemoryExecutionPlace;
  authLocation: AgentTeamMemoryAuthLocation;
  modelLicenseOwner: AgentTeamMemoryModelLicenseOwner;
  /** Verified model name (#7428). Absent when the server does not know it or predates the field; never guessed. */
  modelName?: string;
  modelProvider?: string;
  reason?: string;
  defaultEligible?: boolean;
  grantState: AgentTeamMemoryGrantState;
  adminGranted: boolean;
  grantedByMemberId?: string;
  grantedAtMs?: number;
  revokedByMemberId?: string;
  revokedAtMs?: number;
  ownerOptedOut: boolean;
  ownerOptedOutAtMs?: number;
  canReadTeamMemory: boolean;
}

export interface AgentTeamMemoryGrantMutation {
  grant: AgentTeamMemoryGrant;
  changed: boolean;
}

// ---- enum classification helpers --------------------------------------------

/**
 * Maps each server `executionPlace` into the two-sided trust boundary
 * (inside server vs outside server). `local_machine` and `external_connection`
 * leave the server; the three server-hosted places stay inside.
 */
export function agentExecutionSide(
  place: AgentTeamMemoryExecutionPlace
): AgentTeamMemoryExecutionSide {
  switch (place) {
    case "same_server":
    case "shared_runner":
    case "dedicated_runner":
      return "inside_server";
    case "local_machine":
    case "external_connection":
      return "outside_server";
  }
}

/**
 * Three-way display grouping confirmed by owner (2026-12-14, G1):
 * server-hosted places render as 「서버 안」, local machines as 「주인 컴퓨터」,
 * and external connections as 「외부 연결」.
 */
export const AGENT_TEAM_MEMORY_EXECUTION_PLACE_GROUPS = [
  "inside_server",
  "local_machine",
  "external_connection",
] as const;
export type AgentTeamMemoryExecutionPlaceGroup =
  (typeof AGENT_TEAM_MEMORY_EXECUTION_PLACE_GROUPS)[number];

export function agentExecutionPlaceGroup(
  place: AgentTeamMemoryExecutionPlace
): AgentTeamMemoryExecutionPlaceGroup {
  switch (place) {
    case "same_server":
    case "shared_runner":
    case "dedicated_runner":
      return "inside_server";
    case "local_machine":
      return "local_machine";
    case "external_connection":
      return "external_connection";
  }
}

export const MEMORY_OPERATOR_SWITCH_NOTICE_KINDS = [
  "both_off",
  "read_tools_off",
  "off_server_off",
] as const;
export type MemoryOperatorSwitchNoticeKind =
  (typeof MEMORY_OPERATOR_SWITCH_NOTICE_KINDS)[number];

/**
 * Returns which operator-disabled notice line to display to workspace admins,
 * or `null` when both operator switches are on or when the server did not send
 * `operatorSwitches` (never invents an off-state for older servers).
 */
export function deriveMemoryOperatorSwitchNotice(
  switches: MemoryOperatorSwitches | undefined
): MemoryOperatorSwitchNoticeKind | null {
  if (switches === undefined) return null;
  if (!switches.readToolsEnabled && !switches.offServerDeliveryEnabled) {
    return "both_off";
  }
  if (!switches.readToolsEnabled) return "read_tools_off";
  if (!switches.offServerDeliveryEnabled) return "off_server_off";
  return null;
}

export type AgentTeamMemoryClassificationDisplay =
  | AgentTeamMemoryClassification
  | "pending";

/**
 * Display-ready classification value. Returns `"personal"` or `"team"` only when
 * the server supplied it, and `"pending"` when `classification` is absent —
 * never guesses from `owner` or `invocationScope`.
 */
export function agentClassificationDisplay(
  grant: Pick<AgentTeamMemoryGrant, "classification" | "classificationStatus">
): AgentTeamMemoryClassificationDisplay {
  if (grant.classification !== undefined) return grant.classification;
  return "pending";
}

// ---- wire parsers (total + fail-closed; never fabricate missing fields) -----

function enumOf<const T extends readonly string[]>(
  allowed: T,
  value: string | undefined
): T[number] | undefined {
  if (value === undefined) return undefined;
  return (allowed as readonly string[]).includes(value) ? (value as T[number]) : undefined;
}

function requiredNonEmptyString(source: unknown, key: string): string {
  const value = str(source, key);
  if (value === undefined || value.length === 0) throw new WireShapeError();
  return value;
}

function optionalNonEmptyString(source: unknown, key: string): string | undefined {
  const rec = record(source);
  if (rec === null || !(key in rec) || rec[key] === undefined) return undefined;
  const value = rec[key];
  if (typeof value !== "string" || value.length === 0) throw new WireShapeError();
  return value;
}

function optionalSafeInt(source: unknown, key: string): number | undefined {
  const rec = record(source);
  if (rec === null || !(key in rec) || rec[key] === undefined) return undefined;
  const value = num(rec, key);
  if (value === undefined || !Number.isSafeInteger(value)) throw new WireShapeError();
  return value;
}

function optionalOwner(source: unknown): AgentTeamMemoryGrantOwner | undefined {
  const rec = record(source);
  if (rec === null || !("owner" in rec) || rec.owner === undefined) return undefined;
  const owner = record(rec.owner);
  if (owner === null) throw new WireShapeError();
  const id = requiredNonEmptyString(owner, "id");
  const displayName = requiredNonEmptyString(owner, "displayName");
  return { id, displayName };
}

/**
 * `modelName` and `modelUnknownReason` are exclusive and explicitly `null` when unset (ADR-0229 2026-12-15). A placeholder name is not a model and is dropped (#8126).
 * Old servers omit both. The reason itself is not shown, so an unfamiliar reason is not an error.
 */
function optionalModelName(source: unknown): string | undefined {
  const rec = record(source);
  const name = rec?.modelName ?? undefined;
  const reason = rec?.modelUnknownReason ?? undefined;
  if (name !== undefined && (typeof name !== "string" || name.trim() === "")) throw new WireShapeError();
  if (reason !== undefined && typeof reason !== "string") throw new WireShapeError();
  if (name !== undefined && reason !== undefined) throw new WireShapeError();
  return isPlaceholderModel(name) ? undefined : name;
}

function optionalClassification(source: unknown): AgentTeamMemoryClassification | undefined {
  const rec = record(source);
  if (rec === null || !("classification" in rec) || rec.classification === undefined) {
    return undefined;
  }
  const value = enumOf(AGENT_TEAM_MEMORY_CLASSIFICATIONS, str(rec, "classification"));
  if (value === undefined) throw new WireShapeError();
  return value;
}

export function parseAgentTeamMemoryGrant(raw: unknown): AgentTeamMemoryGrant {
  const rec = record(raw);
  if (rec === null) throw new WireShapeError();

  const agentId = requiredNonEmptyString(rec, "agentId");
  const handle = requiredNonEmptyString(rec, "handle");
  const displayName = requiredNonEmptyString(rec, "displayName");
  const status = requiredNonEmptyString(rec, "status");

  const classification = optionalClassification(rec);
  const classificationStatus = enumOf(
    AGENT_TEAM_MEMORY_CLASSIFICATION_STATUSES,
    str(rec, "classificationStatus")
  );
  const owner = optionalOwner(rec);
  const invocationScope = enumOf(
    AGENT_TEAM_MEMORY_INVOCATION_SCOPES,
    str(rec, "invocationScope")
  );
  const callableBy = enumOf(AGENT_TEAM_MEMORY_CALLABLE_BY, str(rec, "callableBy"));
  const executionPlace = enumOf(AGENT_TEAM_MEMORY_EXECUTION_PLACES, str(rec, "executionPlace"));
  const authLocation = enumOf(AGENT_TEAM_MEMORY_AUTH_LOCATIONS, str(rec, "authLocation"));
  const modelLicenseOwner = enumOf(
    AGENT_TEAM_MEMORY_MODEL_LICENSE_OWNERS,
    str(rec, "modelLicenseOwner")
  );
  const modelName = optionalModelName(rec);
  const modelProvider = str(rec, "modelProvider")?.trim();
  const grantState = enumOf(AGENT_TEAM_MEMORY_GRANT_STATES, str(rec, "grantState"));

  const adminGranted = bool(rec, "adminGranted");
  const ownerOptedOut = bool(rec, "ownerOptedOut");
  const canReadTeamMemory = bool(rec, "canReadTeamMemory");

  if (
    classificationStatus === undefined ||
    invocationScope === undefined ||
    callableBy === undefined ||
    executionPlace === undefined ||
    authLocation === undefined ||
    modelLicenseOwner === undefined ||
    grantState === undefined ||
    adminGranted === undefined ||
    ownerOptedOut === undefined ||
    canReadTeamMemory === undefined
  ) {
    throw new WireShapeError();
  }

  const grantedByMemberId = optionalNonEmptyString(rec, "grantedByMemberId");
  const grantedAtMs = optionalSafeInt(rec, "grantedAtMs");
  const revokedByMemberId = optionalNonEmptyString(rec, "revokedByMemberId");
  const revokedAtMs = optionalSafeInt(rec, "revokedAtMs");
  const ownerOptedOutAtMs = optionalSafeInt(rec, "ownerOptedOutAtMs");

  return {
    agentId,
    handle,
    displayName,
    status,
    ...(classification !== undefined ? { classification } : {}),
    classificationStatus,
    ...(owner !== undefined ? { owner } : {}),
    invocationScope,
    callableBy,
    executionPlace,
    authLocation,
    modelLicenseOwner,
    ...(modelName !== undefined ? { modelName } : {}),
    ...(modelProvider ? { modelProvider } : {}),
    ...("reason" in rec ? { reason: str(rec, "reason") ?? "unknown" } : {}),
    ...(typeof rec.defaultEligible === "boolean" ? { defaultEligible: rec.defaultEligible } : {}),
    grantState,
    adminGranted,
    ...(grantedByMemberId !== undefined ? { grantedByMemberId } : {}),
    ...(grantedAtMs !== undefined ? { grantedAtMs } : {}),
    ...(revokedByMemberId !== undefined ? { revokedByMemberId } : {}),
    ...(revokedAtMs !== undefined ? { revokedAtMs } : {}),
    ownerOptedOut,
    ...(ownerOptedOutAtMs !== undefined ? { ownerOptedOutAtMs } : {}),
    canReadTeamMemory,
  };
}

export interface AgentDefault {
  defaultOn: boolean | null;
  seq: number;
  operatorEnabled: boolean;
  keptOffCount: number;
  eligibleCount: number;
}

export interface AgentGrantList {
  agents: AgentTeamMemoryGrant[];
  agentDefault?: AgentDefault;
}

export function parseAgentDefault(raw: unknown): AgentDefault {
  const item = record(record(raw)?.agentDefault);
  const seq = optionalSafeInt(item, "seq");
  const keptOffCount = optionalSafeInt(item, "keptOffCount");
  const eligibleCount = optionalSafeInt(item, "eligibleCount");
  if (!item || (item.defaultOn !== null && typeof item.defaultOn !== "boolean") ||
      typeof item.operatorEnabled !== "boolean" || seq === undefined || seq < 0 ||
      keptOffCount === undefined || keptOffCount < 0 || eligibleCount === undefined || eligibleCount < 0) {
    throw new WireShapeError();
  }
  return { defaultOn: item.defaultOn, seq, operatorEnabled: item.operatorEnabled, keptOffCount, eligibleCount };
}

export function parseAgentTeamMemoryGrantListResponse(raw: unknown): AgentGrantList {
  if (str(raw, "schema") !== AGENT_TEAM_MEMORY_GRANTS_LIST_SCHEMA) throw new WireShapeError();
  const agents = arrayField(raw, "agents");
  if (agents === null) throw new WireShapeError();
  return {
    agents: agents.map(parseAgentTeamMemoryGrant),
    ...(record(raw)?.agentDefault != null ? { agentDefault: parseAgentDefault(raw) } : {}),
  };
}

export function parseAgentTeamMemoryGrantResponse(raw: unknown): AgentTeamMemoryGrant {
  if (str(raw, "schema") !== AGENT_TEAM_MEMORY_GRANT_SCHEMA) throw new WireShapeError();
  const grant = record(raw)?.grant;
  return parseAgentTeamMemoryGrant(grant);
}

export function parseAgentTeamMemoryGrantMutationResponse(
  raw: unknown
): AgentTeamMemoryGrantMutation {
  if (str(raw, "schema") !== AGENT_TEAM_MEMORY_GRANT_SCHEMA) throw new WireShapeError();
  const changed = bool(raw, "changed");
  if (changed === undefined) throw new WireShapeError();
  const grant = parseAgentTeamMemoryGrant(record(raw)?.grant);
  return { grant, changed };
}

// ---- closed error kinds (403 & 404 share one kind) --------------------------

export const AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS = [
  "unavailable_or_forbidden",
  "admin_grant_required",
  "not_provided",
  "unauthorized",
  "rate_limited",
  "offline",
  "failed",
] as const;
export type AgentTeamMemoryGrantErrorKind = (typeof AGENT_TEAM_MEMORY_GRANT_ERROR_KINDS)[number];

/**
 * Classifies any grant read/write error into a closed kind union.
 *
 * Security invariant: `403` (forbidden) and `404` (target not found) always
 * map to the same kind (`"unavailable_or_forbidden"`) so UI copy never reveals
 * whether a target agent exists vs whether the caller lacks permission.
 * Raw server messages are never returned.
 */
export function classifyAgentTeamMemoryGrantError(error: unknown): AgentTeamMemoryGrantErrorKind {
  if (error instanceof NetworkError) return "offline";
  if (error instanceof ApiError) {
    if (error.status === 401) return "unauthorized";
    if (error.status === 403 || error.status === 404) return "unavailable_or_forbidden";
    if (error.status === 405 || error.status === 501) return "not_provided";
    if (error.status === 409 && error.code === TEAM_MEMORY_ADMIN_GRANT_REQUIRED_CODE) {
      return "admin_grant_required";
    }
    if (error.status === 429) return "rate_limited";
    return "failed";
  }
  return "failed";
}

// ---- old-server folding & entry-point visibility ----------------------------

/**
 * True when an error proves this server does not mount the team-memory grant
 * routes (`404 | 405 | 501` via `serverSaysAbsent`). Permission refusals
 * (`401/403`), conflicts (`409`), rate limits (`429`), transient `5xx`, and
 * network errors are never treated as "server does not provide this".
 */
export function isAgentTeamMemoryGrantsAbsent(error: unknown): boolean {
  return serverSaysAbsent(error);
}

/** Whether a workspace role may access the R55 admin grant list and actions. */
export function isTeamMemoryAdminRole(role: MembershipRole | undefined): boolean {
  return role === "owner" || role === "admin";
}

/** Query snapshot shape shared across web, desktop, and mobile (no React Query import). */
export type AgentTeamMemoryGrantQueryView<T> =
  | { status: "idle" }
  | { status: "pending" }
  | { status: "success"; data: T }
  | { status: "error"; error: unknown };

export type AdminTeamMemoryGrantsEntryState =
  | { kind: "not_provided"; showEntry: false }
  | { kind: "hidden"; showEntry: false }
  | { kind: "loading"; showEntry: true }
  | { kind: "ready"; showEntry: true; agents: AgentTeamMemoryGrant[] }
  | { kind: "error"; showEntry: true; errorKind: AgentTeamMemoryGrantErrorKind };

/**
 * Decides whether the workspace-admin 「허용할 에이전트」 entry point should be
 * shown or folded away quietly (ADR-0196 · ADR-0229 R55).
 *
 * - Static surface off (`teamMemoryProvided: false`) → `not_provided` (hidden)
 * - Non-admin role (member / guest / unknown) → `hidden`
 * - Old server (`404 | 405 | 501` on list route) → `not_provided` (hidden)
 * - Server `403` refusal → `hidden`
 * - Transient error (`401 | 429 | 5xx | NetworkError`) → `error` (entry stays visible)
 */
export function deriveAdminTeamMemoryGrantsEntry(input: {
  teamMemoryProvided: boolean;
  role: MembershipRole | undefined;
  query: AgentTeamMemoryGrantQueryView<AgentTeamMemoryGrant[]>;
}): AdminTeamMemoryGrantsEntryState {
  if (!input.teamMemoryProvided) {
    return { kind: "not_provided", showEntry: false };
  }
  if (!isTeamMemoryAdminRole(input.role)) {
    return { kind: "hidden", showEntry: false };
  }
  const { query } = input;
  if (query.status === "idle" || query.status === "pending") {
    return { kind: "loading", showEntry: true };
  }
  if (query.status === "error") {
    if (isAgentTeamMemoryGrantsAbsent(query.error)) {
      return { kind: "not_provided", showEntry: false };
    }
    if (query.error instanceof ApiError && query.error.status === 403) {
      return { kind: "hidden", showEntry: false };
    }
    return {
      kind: "error",
      showEntry: true,
      errorKind: classifyAgentTeamMemoryGrantError(query.error),
    };
  }
  return { kind: "ready", showEntry: true, agents: query.data };
}

export type OwnerTeamMemoryGrantEntryState =
  | { kind: "not_provided"; showEntry: false }
  | { kind: "hidden"; showEntry: false }
  | { kind: "loading"; showEntry: true }
  | { kind: "ready"; showEntry: true; grant: AgentTeamMemoryGrant }
  | { kind: "error"; showEntry: true; errorKind: AgentTeamMemoryGrantErrorKind };

/**
 * Decides whether the agent owner's 「팀 기억 끄기/다시 받기」 entry point
 * should be shown or folded away quietly (ADR-0229 R56).
 *
 * Only the agent's active non-guest human owner may use R56 (even a workspace
 * admin who does not own the agent cannot toggle owner opt-out).
 */
export function deriveOwnerTeamMemoryGrantEntry(input: {
  teamMemoryProvided: boolean;
  isAgentOwner: boolean;
  isGuest?: boolean;
  query: AgentTeamMemoryGrantQueryView<AgentTeamMemoryGrant>;
}): OwnerTeamMemoryGrantEntryState {
  if (!input.teamMemoryProvided) {
    return { kind: "not_provided", showEntry: false };
  }
  if (!input.isAgentOwner || input.isGuest === true) {
    return { kind: "hidden", showEntry: false };
  }
  const { query } = input;
  if (query.status === "idle" || query.status === "pending") {
    return { kind: "loading", showEntry: true };
  }
  if (query.status === "error") {
    if (isAgentTeamMemoryGrantsAbsent(query.error)) {
      return { kind: "not_provided", showEntry: false };
    }
    if (query.error instanceof ApiError && query.error.status === 403) {
      return { kind: "hidden", showEntry: false };
    }
    return {
      kind: "error",
      showEntry: true,
      errorKind: classifyAgentTeamMemoryGrantError(query.error),
    };
  }
  return { kind: "ready", showEntry: true, grant: query.data };
}

/** Convenience predicate for screens deciding whether to mount the entry point. */
export function shouldShowTeamMemoryGrantEntry(
  state: Pick<AdminTeamMemoryGrantsEntryState | OwnerTeamMemoryGrantEntryState, "showEntry">
): boolean {
  return state.showEntry;
}

// ---- pure action capability predicates (server remains the sole authority) --

export function canAdminGrantTeamMemory(
  grant: Pick<AgentTeamMemoryGrant, "adminGranted">
): boolean {
  return !grant.adminGranted;
}

export function canAdminRevokeTeamMemory(
  grant: Pick<AgentTeamMemoryGrant, "adminGranted">
): boolean {
  return grant.adminGranted;
}

export function canOwnerTurnOffTeamMemory(
  grant: Pick<AgentTeamMemoryGrant, "ownerOptedOut">
): boolean {
  return !grant.ownerOptedOut;
}

/** R56: owner may resume only while a workspace administrator grant is live. */
export function canOwnerResumeTeamMemory(
  grant: Pick<AgentTeamMemoryGrant, "adminGranted" | "ownerOptedOut">
): boolean {
  return grant.adminGranted && grant.ownerOptedOut;
}
