// Developer access: the developer tokens a person makes for command-line and AI
// tools (ADR-0216 D2, D3, D6, D7). The server is #4660, the settings screen is
// #4663. Transport is the shared rotating client (`authedRequest` in lib/api.ts):
// a 401 rotates once, and only a 401 that survives rotation may mean expiry.
// `updateDevAccessPolicy` uses `authedRequestOnce` so a 401 never auto-replays PATCH.
//
// GET    /v1/workspaces/{ws}/dev-access
//          { policy: "admins" | "members" | "off", allowedScopes?, guestsAllowed?,
//            canCreate, canManageAll }
// PATCH  /v1/workspaces/{ws}/dev-access
//          { policy?, allowedScopes?, guestsAllowed? }
//          -> { policy, allowedScopes, guestsAllowed, revokedTokens }
// POST   /v1/workspaces/{ws}/dev-access/preview
//          { current, proposed, totalConnections, unchangedConnections, partiallyBlockedConnections,
//            suspendedConnections, revokedConnections, revokedTokens, revokedPendingLogins }
// POST   /v1/workspaces/{ws}/dev-access/credentials
//          201 { id, kind: "card", name, tool, scopes, channelIds?, projectId?, createdAtMs,
//                expiresAtMs, token }
// GET    /v1/workspaces/{ws}/dev-access/credentials[?scope=all]
//          { credentials: DevCredential[] }   (live ones only, newest first)
// GET    /v1/workspaces/{ws}/dev-access/credentials/{credentialId}/calls
//          { calls: DevCredentialCall[] }     (latest 20, newest first, on demand)
// DELETE /v1/workspaces/{ws}/dev-access/credentials/{id}
//          { id, kind, revokedNow }           (idempotent, a repeat is 200)
// POST   /v1/workspaces/{ws}/dev-access/credentials/revoke-member
//          { memberId } -> { memberId, revokedTokens, revokedPendingLogins }
//          (idempotent, a repeat is 200 with 0 and 0; ADR-0216 D25)
//
// Not here: GET and DELETE `.../dev-access/self`. A developer token calls those
// (`oort whoami`, `oort logout`), the app never does.
//
// ## The secret
//
// `CreatedDevCredential.token` is the only copy of a secret that exists. The server
// keeps a hash, no route shows it again, and this file never logs, stores or echoes
// it. The caller keeps it in one place that dies with the screen (a mutation result)
// and never in a query cache, storage, a URL or a log. The same goes for the
// password typed into `CreateDevCredentialInput.currentPassword`.
//
// A create response is never rejected for the shape of `token` itself. The envelope
// is `momo_dev_v1.<workspace>.<secret>` today, but a stricter check here would turn a
// future prefix into a lost secret that exists on the server and can no longer be
// shown. `token` only has to be a non-empty string.
//
// ## What the parsers tolerate
//
// A field the server sent must have its documented type, or the answer is a
// `WireShapeError`. Two open vocabularies are read leniently, because rejecting them
// would hide the whole list, and a list that cannot be read cannot be revoked from:
//   - `tool`: a value this client does not know reads as `other`. It is a label the
//     maker chose, never a verified fact.
//   - `scopes`: an unknown name stays in the array as a string. The label then says
//     the combination is not one this app names, instead of dropping a power it
//     cannot describe.
// `kind` is closed (it decides which actions exist), so an unknown kind is an error.

import { ApiError, authedRequest, authedRequestOnce, uuidEq } from "../../lib/api";
import { createGuardedQuery, type GuardedQueryOptions, type GuardedQuerySettleResult, type GuardedQueryState } from "../../lib/guardedQuery";
import { NetworkError } from "../../lib/http";
import { isCurrentSession, sessionStamp } from "../../lib/sessionStamp";
import {
  arrayField,
  bool,
  num,
  record,
  str,
  stringArrayField,
  WireShapeError,
} from "../../lib/wire";

// ---- vocabulary --------------------------------------------------------------

export const DEV_TOOLS = [
  "claude_code",
  "codex",
  "grok_build",
  "antigravity",
  "cli",
  "other",
] as const;
/** What the maker says a token is for. A value they chose, never a verified fact. */
export type DevTool = (typeof DEV_TOOLS)[number];

export function isDevTool(value: unknown): value is DevTool {
  return typeof value === "string" && (DEV_TOOLS as readonly string[]).includes(value);
}

export const DEV_SCOPES = [
  "dev:identity",
  "dev:channels:read",
  "dev:messages:read",
  "dev:messages:write",
  "dev:inbox:read",
] as const;
export type DevScope = (typeof DEV_SCOPES)[number];

/** Base seven selectable scope groups on the server (10 wire names including `dev:identity`, ADR-0216 D15). */
export const DEV_BASE_SCOPES = [
  "dev:identity",
  "dev:channels:read",
  "dev:messages:read",
  "dev:messages:write",
  "dev:inbox:read",
  "dev:search",
  "dev:reactions:write",
  "dev:dms:open",
  "dev:read-state:write",
  "dev:members:read",
] as const;

/** Three work scopes added when the work surface ships (ADR-0216 D15 / D19 · ADR-0222 증보 K5, making ten selectable groups). */
export const DEV_WORK_SCOPES = ["dev:work:read", "dev:work:write", "dev:work:report"] as const;

/** Work scopes that need `dev:work:read` beside them. */
const DEV_WORK_READ_DEPENDENT_SCOPES = ["dev:work:write", "dev:work:report"] as const satisfies readonly DevWorkScope[];

/** All known wire scopes across the base seven and work-enabled ten selectable groups. */
export const DEV_ALL_KNOWN_SCOPES = [...DEV_BASE_SCOPES, ...DEV_WORK_SCOPES] as const;
export type DevBaseScope = (typeof DEV_BASE_SCOPES)[number];
export type DevWorkScope = (typeof DEV_WORK_SCOPES)[number];
export type DevKnownScope = (typeof DEV_ALL_KNOWN_SCOPES)[number];

/** Three read scopes every read-dependent scope needs together (ADR-0216 D15). */
export const DEV_REQUIRED_READ_SCOPES = [
  "dev:channels:read",
  "dev:messages:read",
  "dev:inbox:read",
] as const satisfies readonly DevScope[];

/** Five scopes requiring all three read scopes (`dev:members:read` has no read dependency). */
export const DEV_READ_DEPENDENT_SCOPES = [
  "dev:messages:write",
  "dev:search",
  "dev:reactions:write",
  "dev:dms:open",
  "dev:read-state:write",
] as const satisfies readonly DevBaseScope[];

/** Scopes forbidden when a credential is limited to chosen channels (ADR-0216 D22 · D28). */
export const DEV_UNRESTRICTED_ONLY_SCOPES = [
  "dev:dms:open",
  "dev:members:read",
] as const satisfies readonly DevBaseScope[];

function inList(list: readonly string[], value: string): boolean {
  return list.includes(value);
}

export function isDevScope(value: unknown): value is DevScope {
  return typeof value === "string" && inList(DEV_SCOPES, value);
}

export function isDevKnownScope(value: unknown): value is DevKnownScope {
  return typeof value === "string" && inList(DEV_ALL_KNOWN_SCOPES, value);
}

/** The two presets a screen offers. The server only ever sees the scope list. */
export type DevPresetId = "read" | "read_write";
export type DevScopeSelectionId = DevPresetId | "custom";

/**
 * 「읽기만」: what the server grants when `scopes` is omitted. `dev:identity` is always
 * included by the server, so it is part of both sets.
 */
export const DEV_READ_SCOPES: readonly DevScope[] = [
  "dev:identity",
  "dev:channels:read",
  "dev:messages:read",
  "dev:inbox:read",
];

/** 「읽기 + 보내기」: the read set plus `dev:messages:write`, the scope that speaks as the person. */
export const DEV_READ_WRITE_SCOPES: readonly DevScope[] = [
  ...DEV_READ_SCOPES,
  "dev:messages:write",
];

export type DevCustomScopeErrorReason =
  | "empty" | "unknown_scope" | "work_unavailable"
  | "policy_denied" | "scope_capped" | "guest_read_only"
  | "missing_read_scopes" | "missing_work_read" | "channel_restricted_scope";

export interface DevAllowedScopesOptions {
  channelRestricted?: boolean;
  isGuest?: boolean;
  includeWorkScopes?: boolean;
}

export interface ValidateDevCustomScopesOptions extends DevAllowedScopesOptions {
  policy?: DevAccessPolicy;
}

export type DevCustomScopesResult =
  | { ok: true; scopes: DevKnownScope[] }
  | { ok: false; reason: DevCustomScopeErrorReason; scopes: string[] };

export class DevCustomScopesError extends Error {
  readonly reason: DevCustomScopeErrorReason;
  readonly scopes: readonly string[];
  constructor(reason: DevCustomScopeErrorReason, scopes: readonly string[]) {
    super(`Invalid custom developer scopes: ${reason}`);
    this.name = "DevCustomScopesError";
    this.reason = reason;
    this.scopes = scopes;
  }
}

function scopeVocabulary(includeWorkScopes: boolean | undefined): readonly DevKnownScope[] {
  return includeWorkScopes === true ? DEV_ALL_KNOWN_SCOPES : DEV_BASE_SCOPES;
}

function isPolicyOpenForCaller(policy: DevAccessPolicy, isGuest: boolean | undefined): boolean {
  if (!policy.canCreate || policy.policy === "off") return false;
  return !(isGuest === true && (policy.policy !== "members" || policy.guestsAllowed !== true));
}

/** Pure projection of selectable known scopes under `getDevAccessPolicy` (ADR-0216 D15–D16 · D22 · D28–D29). */
export function allowedDevScopesForPolicy(
  policy: DevAccessPolicy,
  options: DevAllowedScopesOptions = {}
): DevKnownScope[] {
  if (!isPolicyOpenForCaller(policy, options.isGuest)) return [];
  const serverCap = new Set<string>(policy.allowedScopes ?? DEV_SCOPES);
  const candidates = scopeVocabulary(options.includeWorkScopes).filter(
    (s) =>
      serverCap.has(s) &&
      (options.isGuest !== true || inList(DEV_READ_SCOPES, s)) &&
      (options.channelRestricted !== true || !inList(DEV_UNRESTRICTED_ONLY_SCOPES, s))
  );
  const set = new Set<DevKnownScope>(candidates);
  const hasAllReads = DEV_REQUIRED_READ_SCOPES.every((s) => set.has(s));
  const hasWorkRead = set.has("dev:work:read");
  return candidates.filter(
    (s) => (hasAllReads || !inList(DEV_READ_DEPENDENT_SCOPES, s)) && (hasWorkRead || !inList(DEV_WORK_READ_DEPENDENT_SCOPES, s))
  );
}

/** Pure custom-scope validator beside the two presets: deduplicates, never silently adds scopes (ADR-0216 D15–D16 · D22 · D28–D29). */
export function validateDevCustomScopes(
  selectedScopes: readonly string[],
  options: ValidateDevCustomScopesOptions = {}
): DevCustomScopesResult {
  if (selectedScopes.length === 0) return { ok: false, reason: "empty", scopes: [] };
  const unknown: string[] = [];
  const selected = new Set<DevKnownScope>();
  for (const raw of selectedScopes) {
    const scope = raw.trim().toLowerCase();
    if (isDevKnownScope(scope)) selected.add(scope);
    else if (!unknown.includes(scope)) unknown.push(scope);
  }
  if (unknown.length > 0) return { ok: false, reason: "unknown_scope", scopes: unknown };
  if (options.includeWorkScopes !== true) {
    const work = DEV_WORK_SCOPES.filter((s) => selected.has(s));
    if (work.length > 0) return { ok: false, reason: "work_unavailable", scopes: work };
  }
  const canonical = scopeVocabulary(options.includeWorkScopes).filter((s) => selected.has(s));
  if (DEV_READ_DEPENDENT_SCOPES.some((s) => selected.has(s))) {
    const missing = DEV_REQUIRED_READ_SCOPES.filter((s) => !selected.has(s));
    if (missing.length > 0) return { ok: false, reason: "missing_read_scopes", scopes: missing };
  }
  if (DEV_WORK_READ_DEPENDENT_SCOPES.some((s) => selected.has(s)) && !selected.has("dev:work:read")) {
    return { ok: false, reason: "missing_work_read", scopes: ["dev:work:read"] };
  }
  if (options.channelRestricted === true) {
    const blocked = DEV_UNRESTRICTED_ONLY_SCOPES.filter((s) => selected.has(s));
    if (blocked.length > 0) return { ok: false, reason: "channel_restricted_scope", scopes: blocked };
  }
  if (options.isGuest === true) {
    const denied = canonical.filter((s) => !inList(DEV_READ_SCOPES, s));
    if (denied.length > 0) return { ok: false, reason: "guest_read_only", scopes: denied };
  }
  if (options.policy !== undefined) {
    if (!isPolicyOpenForCaller(options.policy, options.isGuest)) {
      return { ok: false, reason: "policy_denied", scopes: [] };
    }
    const allowedSet = new Set<string>(options.policy.allowedScopes ?? DEV_SCOPES);
    const capped = canonical.filter((s) => !allowedSet.has(s));
    if (capped.length > 0) return { ok: false, reason: "scope_capped", scopes: capped };
  }
  return { ok: true, scopes: canonical };
}

/**
 * What a connection narrowed to one project may hold (ADR-0236 D9): work scopes only, never beside a
 * message scope or a channel restriction. Without a project a connection reaches no project's work, and
 * the presets still carry no work scope.
 *
 * The scopes to ask for under this workspace's ceiling. Empty means a project cannot be offered: the
 * ceiling closes work, the caller is a guest, or the server is too old to say what it allows.
 */
export function devProjectScopes(policy: DevAccessPolicy | undefined, isGuest = false): DevKnownScope[] {
  if (policy?.allowedScopes === undefined || isGuest || !policy.canCreate) return [];
  const allowed = DEV_WORK_SCOPES.filter((scope) => inList(policy.allowedScopes ?? [], scope));
  return allowed.includes("dev:work:read") ? ["dev:identity", ...allowed] : [];
}

/** The server's default lifetime. Omitting `expiresInDays` is how a caller asks for it. */
export const DEV_EXPIRY_DEFAULT_DAYS = 30;
/** The longest lifetime the server accepts (a database CHECK holds it too). */
export const DEV_EXPIRY_MAX_DAYS = 90;

export type DevAccessPolicyValue = "admins" | "members" | "off";

export interface DevAccessPolicy {
  /** The workspace switch. */
  policy: DevAccessPolicyValue;
  /** Effective ceiling, including identity. Missing on older servers means unknown. */
  allowedScopes?: string[];
  /** Independent of the switch. An older server may omit this flag. */
  guestsAllowed?: boolean;
  /** The switch admits the caller's role today, so making a token is open to them. */
  canCreate: boolean;
  /** The caller is an owner or admin: may list everyone's tokens (`?scope=all`). */
  canManageAll: boolean;
}

/** Partial update for `PATCH /v1/workspaces/{ws}/dev-access`. Only provided fields are sent. */
export interface UpdateDevAccessPolicyInput {
  policy?: DevAccessPolicyValue;
  allowedScopes?: readonly string[];
  guestsAllowed?: boolean;
}

/** Closed JSON body of `PATCH /v1/workspaces/{ws}/dev-access`. */
export interface UpdateDevAccessPolicyBody {
  policy?: DevAccessPolicyValue;
  allowedScopes?: string[];
  guestsAllowed?: boolean;
}

/** 200 answer of `PATCH /v1/workspaces/{ws}/dev-access`. Never carries or guesses `canCreate`/`canManageAll`. */
export interface UpdatedDevAccessPolicy {
  policy: DevAccessPolicyValue;
  allowedScopes: string[];
  guestsAllowed: boolean;
  revokedTokens: number;
}

export type DevAccessPolicyUpdateErrorReason =
  | "empty_update"
  | "explicit_null"
  | "invalid_policy"
  | "invalid_allowed_scopes"
  | "identity_required"
  | "invalid_guests_allowed";

export class DevAccessPolicyUpdateError extends Error {
  readonly reason: DevAccessPolicyUpdateErrorReason;
  constructor(reason: DevAccessPolicyUpdateErrorReason, message: string) {
    super(message);
    this.name = "DevAccessPolicyUpdateError";
    this.reason = reason;
  }
}

export interface DevAccessPolicySnapshot {
  policy: DevAccessPolicyValue;
  allowedScopes: string[];
  guestsAllowed: boolean;
}
/** Read-only impact summary for `POST .../dev-access/preview` (ADR-0216 D16 · D29). */
export interface DevAccessPolicyPreview {
  current: DevAccessPolicySnapshot;
  proposed: DevAccessPolicySnapshot;
  totalConnections: number;
  unchangedConnections: number;
  partiallyBlockedConnections: number;
  suspendedConnections: number;
  revokedConnections: number;
  revokedTokens: number;
  revokedPendingLogins: number;
}
export interface DevAccessPolicyPreviewInput {
  policy?: DevAccessPolicyValue;
  allowedScopes?: readonly string[];
  guestsAllowed?: boolean;
}
export type DevAccessPolicyPreviewBody = Partial<DevAccessPolicySnapshot>;
export interface PreviewDevAccessPolicyOptions { current?: Partial<DevAccessPolicySnapshot>; signal?: AbortSignal; }
export type DevAccessPolicyPreviewState =
  | { status: "idle" | "loading"; preview: null; failure: null }
  | { status: "ready"; preview: DevAccessPolicyPreview; failure: null }
  | { status: "error"; preview: null; failure: DevAccessFailure };
export interface DevAccessPolicyPreviewTracker {
  state(): DevAccessPolicyPreviewState;
  preview(workspaceId: string, input: DevAccessPolicyPreviewInput, options?: PreviewDevAccessPolicyOptions): Promise<{ applied: boolean; state: DevAccessPolicyPreviewState }>;
  reset(): DevAccessPolicyPreviewState;
}

export type DevCredentialKind = "card" | "session";

/** One live developer token. Never carries the secret, its hash or the channel ids. */
export interface DevCredential {
  id: string;
  /** The member the token acts as. Compare ids case-insensitively (`uuidEq`). */
  memberId: string;
  kind: DevCredentialKind;
  name: string;
  /** Absent for a login session, which has no maker-chosen tool. */
  tool?: DevTool;
  /** Known names are `DevKnownScope`; an unknown name is kept as it arrived. */
  scopes: string[];
  /** Scopes currently blocked by workspace ceiling or role cap (mcp-E3 #7446). Absent on older servers. */
  cappedScopes?: string[];
  channelRestricted: boolean;
  /** Narrowed to one project (ADR-0236 D9). Anyone who sees the row is told this much. */
  projectRestricted?: true;
  /** Which project. The server sends it on the caller's own rows only. */
  projectId?: string;
  /** A login session's device name, a label the connecting side chose. Never on a card. */
  deviceName?: string;
  createdAtMs: number;
  /** Absent means the token was never used, unless `unusedOver30Days` is there. */
  lastUsedAtMs?: number;
  /** On someone else's connection to a project, instead of the time (ADR-0236 D8). */
  unusedOver30Days?: boolean;
  expiresAtMs: number;
  /** A login session's absolute cap. Absent on a card. */
  lineageExpiresAtMs?: number;
}

export interface CreateDevCredentialInput {
  /** Trimmed before sending. Validate with the model's `validateDevName` first. */
  name: string;
  tool: DevTool;
  preset: DevScopeSelectionId;
  /** Custom wire scopes used only when `preset === "custom"`. Validated before sending. */
  scopes?: readonly string[];
  /** Optional policy snapshot checked against custom scopes. */
  policy?: DevAccessPolicy;
  /** Caller is a workspace guest (ADR-0216 D29: read scopes only). */
  isGuest?: boolean;
  /** Allow `DEV_WORK_SCOPES` (ten selectable groups) for custom selection. Defaults to `false`. */
  includeWorkScopes?: boolean;
  /** Empty or absent means no channel restriction. */
  channelIds?: readonly string[];
  /** Narrow to this project: the scopes then come from `devProjectScopes(policy)`, not from `preset`. */
  projectId?: string;
  /** Absent or the default means the server's default lifetime. */
  expiresInDays?: number;
  /** Typed again on every create. Never trimmed, never kept after the call. */
  currentPassword: string;
}

/** The JSON body of `POST .../dev-access/credentials`. A key is absent when the default applies. */
export interface CreateDevCredentialBody {
  name: string;
  tool: DevTool;
  scopes?: DevKnownScope[];
  channelIds?: string[];
  projectId?: string;
  expiresInDays?: number;
  currentPassword: string;
}

/** The 201 answer. `token` is the only copy of the secret. */
export interface CreatedDevCredential {
  id: string;
  kind: "card";
  name: string;
  tool: DevTool;
  scopes: string[];
  /** The caller's own choice, echoed once. Absent when there is no restriction. */
  channelIds?: string[];
  /** The project it was narrowed to. Absent means the server did not narrow it. */
  projectId?: string;
  createdAtMs: number;
  expiresAtMs: number;
  token: string;
}

export interface RevokeDevCredentialResult {
  id: string;
  kind: DevCredentialKind;
  /** False when it had already ended (a repeated call, or a sweep got there first). */
  revokedNow: boolean;
}

/** Server cap on recent call history rows per connection (ADR-0216 D25, OpenAPI `maxItems: 20`). */
export const DEV_CREDENTIAL_CALLS_MAX = 20;
/** Closed wire vocabulary for a recorded call result (OpenAPI `DevCredentialCall.result`). */
export const DEV_CREDENTIAL_CALL_RESULTS = [
  "success", "scope_denied", "scope_capped", "role_denied", "rate_limited",
] as const;
export type DevCredentialCallResult = (typeof DEV_CREDENTIAL_CALL_RESULTS)[number];
export function isDevCredentialCallResult(value: unknown): value is DevCredentialCallResult {
  return typeof value === "string" && (DEV_CREDENTIAL_CALL_RESULTS as readonly string[]).includes(value);
}

/** One diagnostic call entry for a developer connection (no args, resolved paths, or secrets). */
export interface DevCredentialCall {
  name: string;
  result: DevCredentialCallResult;
  /** 없을 수 있다: 프로젝트로 좁힌 남의 연결이면 서버가 이 칸을 빼고 준다(ADR-0236 불변식 10). 비운 값(null)은 오지 않는다. */
  calledAtMs?: number;
}
export interface ListDevCredentialCallsOptions { signal?: AbortSignal }
/** Distinguishes a revoked connection's past history from an empty 200 call log (ADR-0216 D25). */
export type DevCredentialCallsStateKind = "empty" | "active_history" | "revoked_history";

export function devCredentialCallsKind(
  calls: readonly DevCredentialCall[],
  options: { revoked?: boolean } = {}
): DevCredentialCallsStateKind {
  if (calls.length === 0) return "empty";
  return options.revoked === true ? "revoked_history" : "active_history";
}

/** Closed JSON body of `POST .../dev-access/credentials/revoke-member` (ADR-0216 D25). */
export interface RevokeMemberDevCredentialsBody {
  memberId: string;
}

/** Counts ended by one member-wide revoke call (0 and 0 on an idempotent repeat). */
export interface RevokeMemberDevCredentialsResult {
  memberId: string;
  /** Developer token rows ended now (a card is one, a login session two). */
  revokedTokens: number;
  /** Approved browser-login codes burned before their exchange. */
  revokedPendingLogins: number;
}

// ---- parsers -------------------------------------------------------------------

function required(source: unknown, key: string): string {
  const value = str(source, key);
  if (value === undefined || value === "") throw new WireShapeError();
  return value;
}

function requiredNumber(source: unknown, key: string): number {
  const value = num(source, key);
  if (value === undefined) throw new WireShapeError();
  return value;
}

function requiredNonNegativeInt(source: unknown, key: string): number {
  const value = num(source, key);
  if (value === undefined || !Number.isSafeInteger(value) || value < 0) {
    throw new WireShapeError();
  }
  return value;
}

function requiredBool(source: unknown, key: string): boolean {
  const value = bool(source, key);
  if (value === undefined) throw new WireShapeError();
  return value;
}

/** Absent or `null` is absence. A value of the wrong type is a broken answer. */
function optionalNumber(source: unknown, key: string): number | undefined {
  const raw = record(source)?.[key];
  if (raw === undefined || raw === null) return undefined;
  return requiredNumber(source, key);
}

function optionalString(source: unknown, key: string): string | undefined {
  const raw = record(source)?.[key];
  if (raw === undefined || raw === null) return undefined;
  const value = str(source, key);
  if (value === undefined) throw new WireShapeError();
  return value === "" ? undefined : value;
}

function requiredScopes(source: unknown): string[] {
  const scopes = stringArrayField(source, "scopes");
  if (scopes === null) throw new WireShapeError();
  return scopes;
}

/** Absent stays absent. A value this client does not know is `other`. */
function readTool(source: unknown): DevTool | undefined {
  const raw = record(source)?.["tool"];
  if (raw === undefined || raw === null) return undefined;
  return isDevTool(raw) ? raw : "other";
}

function readKind(source: unknown): DevCredentialKind {
  const kind = str(source, "kind");
  if (kind !== "card" && kind !== "session") throw new WireShapeError();
  return kind;
}

function isDevAccessPolicyValue(value: unknown): value is DevAccessPolicyValue {
  return value === "admins" || value === "members" || value === "off";
}

export function parseDevAccessPolicy(value: unknown): DevAccessPolicy {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const policy = str(source, "policy");
  if (!isDevAccessPolicyValue(policy)) throw new WireShapeError();
  const result: DevAccessPolicy = {
    policy,
    canCreate: requiredBool(source, "canCreate"),
    canManageAll: requiredBool(source, "canManageAll"),
  };
  if ("allowedScopes" in source) {
    const scopes = stringArrayField(source, "allowedScopes");
    if (scopes === null) throw new WireShapeError();
    result.allowedScopes = scopes;
  }
  if ("guestsAllowed" in source) result.guestsAllowed = requiredBool(source, "guestsAllowed");
  return result;
}

export function parseUpdateDevAccessPolicy(value: unknown): UpdatedDevAccessPolicy {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const policy = str(source, "policy");
  if (!isDevAccessPolicyValue(policy)) throw new WireShapeError();
  const allowedScopes = stringArrayField(source, "allowedScopes");
  if (allowedScopes === null) throw new WireShapeError();
  const guestsAllowed = requiredBool(source, "guestsAllowed");
  const revokedTokens = requiredNumber(source, "revokedTokens");
  if (!Number.isInteger(revokedTokens) || revokedTokens < 0) throw new WireShapeError();
  return { policy, allowedScopes: [...allowedScopes], guestsAllowed, revokedTokens };
}

function parseDevAccessPolicySnapshot(value: unknown): DevAccessPolicySnapshot {
  const source = record(value);
  const policy = str(source, "policy");
  const allowedScopes = stringArrayField(source, "allowedScopes");
  if (!source || !isDevAccessPolicyValue(policy) || !allowedScopes || allowedScopes.some((s) => s === "")) {
    throw new WireShapeError();
  }
  return { policy, allowedScopes: [...allowedScopes], guestsAllowed: requiredBool(source, "guestsAllowed") };
}
/** Parses `DevAccessPolicyPreviewResponse` into aggregate counts only (no ids; 4 buckets === total). */
export function parseDevAccessPolicyPreview(value: unknown): DevAccessPolicyPreview {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const preview: DevAccessPolicyPreview = {
    current: parseDevAccessPolicySnapshot(source["current"]),
    proposed: parseDevAccessPolicySnapshot(source["proposed"]),
    totalConnections: requiredNonNegativeInt(source, "totalConnections"),
    unchangedConnections: requiredNonNegativeInt(source, "unchangedConnections"),
    partiallyBlockedConnections: requiredNonNegativeInt(source, "partiallyBlockedConnections"),
    suspendedConnections: requiredNonNegativeInt(source, "suspendedConnections"),
    revokedConnections: requiredNonNegativeInt(source, "revokedConnections"),
    revokedTokens: requiredNonNegativeInt(source, "revokedTokens"),
    revokedPendingLogins: requiredNonNegativeInt(source, "revokedPendingLogins"),
  };
  const bucketSum = preview.unchangedConnections + preview.partiallyBlockedConnections
    + preview.suspendedConnections + preview.revokedConnections;
  if (bucketSum !== preview.totalConnections) throw new WireShapeError();
  return preview;
}

function optionalStringArray(source: unknown, key: string): string[] | undefined {
  const raw = record(source)?.[key];
  if (raw === undefined || raw === null) return undefined;
  const parsed = stringArrayField(source, key);
  if (parsed === null) throw new WireShapeError();
  return parsed;
}

export function parseDevCredential(value: unknown): DevCredential {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = required(source, "id");
  const memberId = required(source, "memberId");
  const kind = readKind(source);
  const name = required(source, "name");
  const scopes = requiredScopes(source);
  const cappedScopes = optionalStringArray(source, "cappedScopes");
  const channelRestricted = requiredBool(source, "channelRestricted");
  const createdAtMs = requiredNumber(source, "createdAtMs");
  const expiresAtMs = requiredNumber(source, "expiresAtMs");
  const tool = readTool(source);
  const deviceName = optionalString(source, "deviceName");
  const projectId = optionalString(source, "projectId");
  const projectRestricted = bool(source, "projectRestricted") === true || projectId !== undefined;
  const lastUsedAtMs = optionalNumber(source, "lastUsedAtMs");
  const unusedOver30Days = bool(source, "unusedOver30Days");
  const lineageExpiresAtMs = optionalNumber(source, "lineageExpiresAtMs");
  return {
    id,
    memberId,
    kind,
    name,
    ...(tool === undefined ? {} : { tool }),
    scopes,
    ...(cappedScopes === undefined ? {} : { cappedScopes }),
    channelRestricted,
    ...(projectRestricted ? { projectRestricted } : {}),
    ...(projectId === undefined ? {} : { projectId }),
    ...(deviceName === undefined ? {} : { deviceName }),
    createdAtMs,
    ...(lastUsedAtMs === undefined ? {} : { lastUsedAtMs }),
    ...(unusedOver30Days === undefined ? {} : { unusedOver30Days }),
    expiresAtMs,
    ...(lineageExpiresAtMs === undefined ? {} : { lineageExpiresAtMs }),
  };
}

export function parseDevCredentialList(value: unknown): DevCredential[] {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const rows = arrayField(source, "credentials");
  if (rows === null) throw new WireShapeError();
  return rows.map(parseDevCredential);
}

export function parseCreatedDevCredential(value: unknown): CreatedDevCredential {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const id = required(source, "id");
  if (str(source, "kind") !== "card") throw new WireShapeError();
  const name = required(source, "name");
  const tool = readTool(source);
  if (tool === undefined) throw new WireShapeError();
  const scopes = requiredScopes(source);
  const createdAtMs = requiredNumber(source, "createdAtMs");
  const expiresAtMs = requiredNumber(source, "expiresAtMs");
  const token = required(source, "token");
  // Read leniently: a broken echo must not lose the only copy of the token.
  const projectId = str(source, "projectId") || undefined;
  let channelIds: string[] | undefined;
  const rawChannels = record(source)?.["channelIds"];
  if (rawChannels !== undefined && rawChannels !== null) {
    const parsed = stringArrayField(source, "channelIds");
    if (parsed === null) throw new WireShapeError();
    if (parsed.length > 0) channelIds = parsed;
  }
  return {
    id,
    kind: "card",
    name,
    tool,
    scopes,
    ...(channelIds === undefined ? {} : { channelIds }),
    ...(projectId === undefined ? {} : { projectId }),
    createdAtMs,
    expiresAtMs,
    token,
  };
}

export function parseRevokeDevCredential(value: unknown): RevokeDevCredentialResult {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  return {
    id: required(source, "id"),
    kind: readKind(source),
    revokedNow: requiredBool(source, "revokedNow"),
  };
}

const CALL_NAME_FORBIDDEN =
  /[?\r\n]|momo_dev_v\d+\.|bearer\s+|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;

/** Keeps only `{ name, result, calledAtMs? }` and fails closed on query strings, resolved UUID paths, or secret markers. Only a missing time is allowed: a null or malformed one is not. */
export function parseDevCredentialCall(value: unknown): DevCredentialCall {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const name = required(source, "name"), result = str(source, "result");
  const calledAtMs = source.calledAtMs === undefined ? undefined : requiredNumber(source, "calledAtMs");
  if (name.trim() === "" || CALL_NAME_FORBIDDEN.test(name) || !isDevCredentialCallResult(result) || (calledAtMs !== undefined && (!Number.isSafeInteger(calledAtMs) || calledAtMs < 0))) {
    throw new WireShapeError();
  }
  return { name, result, ...(calledAtMs === undefined ? {} : { calledAtMs }) };
}

/** Preserves server order and same-millisecond distinct calls; enforces OpenAPI `maxItems: 20`. */
export function parseDevCredentialCallList(value: unknown): DevCredentialCall[] {
  const source = record(value);
  const rows = source === null ? null : arrayField(source, "calls");
  if (rows === null || rows.length > DEV_CREDENTIAL_CALLS_MAX) throw new WireShapeError();
  return rows.map(parseDevCredentialCall);
}

export function parseRevokeMemberDevCredentials(
  value: unknown,
  expectedMemberId?: string
): RevokeMemberDevCredentialsResult {
  const source = record(value);
  if (source === null) throw new WireShapeError();
  const memberId = required(source, "memberId");
  if (expectedMemberId !== undefined && !uuidEq(memberId, expectedMemberId)) {
    throw new WireShapeError();
  }
  return {
    memberId,
    revokedTokens: requiredNonNegativeInt(source, "revokedTokens"),
    revokedPendingLogins: requiredNonNegativeInt(source, "revokedPendingLogins"),
  };
}

// ---- request body ----------------------------------------------------------------

/**
 * The create body, with every default left out.
 *
 * The server tells "omitted" from an explicit value on purpose: `scopes`, `channelIds`
 * and `expiresInDays` as `null`, `[]`, `0` or `91` are a 400, because a `null` must
 * not quietly become 30 days, "every channel" or "identity only". So the default is
 * expressed as a missing key, never as a neutral value:
 *   - 「읽기만」 sends no `scopes` (the server's default is exactly that preset);
 *   - 「읽기 + 보내기」 sends the five scopes, spelled out;
 *   - no channel restriction sends no `channelIds`;
 *   - the default lifetime sends no `expiresInDays`;
 *   - a project sends `projectId` with its work scopes spelled out and no `channelIds`, because the
 *     omitted-scopes default is a set the server refuses beside a project.
 * Input is assumed to have passed the model's validators already.
 */
export function buildCreateDevCredentialBody(
  input: CreateDevCredentialInput
): CreateDevCredentialBody {
  const body: CreateDevCredentialBody = {
    name: input.name.trim(),
    tool: input.tool,
    currentPassword: input.currentPassword,
  };
  // A project's scopes are its own: neither a preset nor a channel choice is read beside it.
  const channelIds = input.projectId === undefined ? uniqueIds(input.channelIds ?? []) : [];
  if (input.projectId !== undefined) {
    const scopes = devProjectScopes(input.policy, input.isGuest);
    if (scopes.length === 0) throw new DevCustomScopesError("work_unavailable", [...DEV_WORK_SCOPES]);
    body.projectId = input.projectId;
    body.scopes = scopes;
  } else if (input.preset === "read_write") {
    body.scopes = [...DEV_READ_WRITE_SCOPES];
  } else if (input.preset === "custom") {
    const checked = validateDevCustomScopes(input.scopes ?? [], {
      policy: input.policy,
      channelRestricted: channelIds.length > 0,
      isGuest: input.isGuest,
      includeWorkScopes: input.includeWorkScopes,
    });
    if (!checked.ok) throw new DevCustomScopesError(checked.reason, checked.scopes);
    body.scopes = checked.scopes;
  }
  if (channelIds.length > 0) body.channelIds = channelIds;
  if (input.expiresInDays !== undefined && input.expiresInDays !== DEV_EXPIRY_DEFAULT_DAYS) {
    body.expiresInDays = input.expiresInDays;
  }
  return body;
}

/** Closed request body for member-wide revoke: `{ memberId }` only (ADR-0216 D25). */
export function buildRevokeMemberDevCredentialsBody(
  memberId: string
): RevokeMemberDevCredentialsBody {
  const trimmed = typeof memberId === "string" ? memberId.trim() : "";
  if (trimmed === "") throw new RangeError("memberId is required");
  return { memberId: trimmed };
}

/** Ids cross the wire in mixed case. A repeat counts against the server's 50, so drop it. */
function uniqueIds(ids: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of ids) {
    const key = id.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(id);
  }
  return out;
}

function rejectPolicyUpdate(reason: DevAccessPolicyUpdateErrorReason, message: string): never {
  throw new DevAccessPolicyUpdateError(reason, message);
}

function uniqueScopes(raw: readonly unknown[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== "string" || item === "" || item.trim() !== item) {
      rejectPolicyUpdate("invalid_allowed_scopes", "each scope must be a non-empty string");
    }
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

/** Closed partial body for `PATCH /v1/workspaces/{ws}/dev-access` (ADR-0216 D16 · D29). */
export function buildUpdateDevAccessPolicyBody(
  input: UpdateDevAccessPolicyInput
): UpdateDevAccessPolicyBody {
  const source = record(input);
  if (source === null) rejectPolicyUpdate("empty_update", "policy update must be an object");
  const body: UpdateDevAccessPolicyBody = {};

  if ("policy" in source && source.policy !== undefined) {
    if (source.policy === null) rejectPolicyUpdate("explicit_null", "policy cannot be null");
    if (!isDevAccessPolicyValue(source.policy)) rejectPolicyUpdate("invalid_policy", "invalid policy");
    body.policy = source.policy;
  }
  if ("allowedScopes" in source && source.allowedScopes !== undefined) {
    if (source.allowedScopes === null) rejectPolicyUpdate("explicit_null", "allowedScopes cannot be null");
    if (!Array.isArray(source.allowedScopes)) rejectPolicyUpdate("invalid_allowed_scopes", "allowedScopes must be an array");
    const scopes = uniqueScopes(source.allowedScopes);
    if (!scopes.includes("dev:identity")) rejectPolicyUpdate("identity_required", "allowedScopes must include dev:identity");
    body.allowedScopes = scopes;
  }
  if ("guestsAllowed" in source && source.guestsAllowed !== undefined) {
    if (source.guestsAllowed === null) rejectPolicyUpdate("explicit_null", "guestsAllowed cannot be null");
    if (typeof source.guestsAllowed !== "boolean") rejectPolicyUpdate("invalid_guests_allowed", "guestsAllowed must be a boolean");
    body.guestsAllowed = source.guestsAllowed;
  }
  if (body.policy === undefined && body.allowedScopes === undefined && body.guestsAllowed === undefined) {
    rejectPolicyUpdate("empty_update", "at least one policy field is required");
  }
  return body;
}

function sameScopeSet(a: readonly string[], b: readonly string[]): boolean {
  const setA = new Set(a), setB = new Set(b);
  return setA.size === setB.size && [...setA].every((scope) => setB.has(scope));
}
/** Closed partial body for `POST .../dev-access/preview`: changed fields only, never null/empty. */
export function buildDevAccessPolicyPreviewBody(
  input: DevAccessPolicyPreviewInput,
  current?: Partial<DevAccessPolicySnapshot>
): DevAccessPolicyPreviewBody {
  const body: DevAccessPolicyPreviewBody = {};
  if (input.policy !== undefined) {
    if (!isDevAccessPolicyValue(input.policy)) throw new RangeError("Invalid policy value");
    if (current?.policy === undefined || input.policy !== current.policy) body.policy = input.policy;
  }
  if (input.allowedScopes !== undefined) {
    if (!Array.isArray(input.allowedScopes) || input.allowedScopes.some((s) => typeof s !== "string" || s === "")) {
      throw new RangeError("Invalid allowedScopes");
    }
    const scopes = Array.from(new Set(input.allowedScopes));
    if (!scopes.includes("dev:identity")) throw new RangeError("allowedScopes must include dev:identity");
    if (current?.allowedScopes === undefined || !sameScopeSet(scopes, current.allowedScopes)) body.allowedScopes = scopes;
  }
  if (input.guestsAllowed !== undefined) {
    if (typeof input.guestsAllowed !== "boolean") throw new RangeError("Invalid guestsAllowed");
    if (current?.guestsAllowed === undefined || input.guestsAllowed !== current.guestsAllowed) body.guestsAllowed = input.guestsAllowed;
  }
  if (Object.keys(body).length === 0) throw new RangeError("At least one policy field must change");
  return body;
}

// ---- client ------------------------------------------------------------------------
//
// A body that is empty or not JSON reads as `null` here, and every parser refuses `null`
// with a `WireShapeError`, so a gateway's HTML page never surfaces as a `SyntaxError`.

function root(workspaceId: string): string {
  return `/v1/workspaces/${encodeURIComponent(workspaceId)}/dev-access`;
}

export async function getDevAccessPolicy(workspaceId: string): Promise<DevAccessPolicy> {
  const res = await authedRequest(root(workspaceId), { cache: "no-store" });
  return parseDevAccessPolicy(res.jsonOrNull<unknown>());
}

/**
 * Updates supplied workspace developer-access fields once (`PATCH /v1/workspaces/{ws}/dev-access`).
 * Never auto-retries on failure, never guesses `canCreate`/`canManageAll`, and never accumulates `revokedTokens`.
 */
export async function updateDevAccessPolicy(
  workspaceId: string,
  input: UpdateDevAccessPolicyInput
): Promise<UpdatedDevAccessPolicy> {
  const body = buildUpdateDevAccessPolicyBody(input);
  const res = await authedRequestOnce(root(workspaceId), {
    method: "PATCH",
    body: JSON.stringify(body),
    cache: "no-store",
  });
  return parseUpdateDevAccessPolicy(res.jsonOrNull<unknown>());
}

/** Read-only impact preview for a proposed policy update; never mutates or calls PATCH. */
export async function previewDevAccessPolicy(
  workspaceId: string,
  input: DevAccessPolicyPreviewInput,
  options: PreviewDevAccessPolicyOptions = {}
): Promise<DevAccessPolicyPreview> {
  const body = buildDevAccessPolicyPreviewBody(input, options.current);
  const init: RequestInit = { method: "POST", body: JSON.stringify(body), cache: "no-store" };
  if (options.signal !== undefined) init.signal = options.signal;
  return parseDevAccessPolicyPreview((await authedRequest(`${root(workspaceId)}/preview`, init)).jsonOrNull<unknown>());
}
/** Tracks preview requests so out-of-order answers and 403 failures never reuse stale counts. */
export function createDevAccessPolicyPreviewTracker(
  fetcher: typeof previewDevAccessPolicy = previewDevAccessPolicy
): DevAccessPolicyPreviewTracker {
  const idle: DevAccessPolicyPreviewState = { status: "idle", preview: null, failure: null };
  let latestSeq = 0, current: DevAccessPolicyPreviewState = idle;
  return {
    state: () => current,
    reset: () => { latestSeq += 1; return (current = idle); },
    async preview(workspaceId, input, options) {
      const seq = ++latestSeq;
      current = { status: "loading", preview: null, failure: null };
      try {
        const preview = await fetcher(workspaceId, input, options);
        if (seq !== latestSeq) return { applied: false, state: current };
        current = { status: "ready", preview, failure: null };
      } catch (error) {
        if (seq !== latestSeq) return { applied: false, state: current };
        current = { status: "error", preview: null, failure: devAccessError(error) };
      }
      return { applied: true, state: current };
    },
  };
}

/** The caller's own tokens, or with `all` every member's (owner and admin only). */
export async function listDevCredentials(
  workspaceId: string,
  options: { all?: boolean } = {}
): Promise<DevCredential[]> {
  const query = options.all === true ? "?scope=all" : "";
  const res = await authedRequest(`${root(workspaceId)}/credentials${query}`, {
    cache: "no-store",
  });
  return parseDevCredentialList(res.jsonOrNull<unknown>());
}

/**
 * Makes one card token. The 201 holds the only copy of the secret: keep it in the
 * mutation result and nowhere else.
 */
export async function createDevCredential(
  workspaceId: string,
  input: CreateDevCredentialInput
): Promise<CreatedDevCredential> {
  const res = await authedRequest(`${root(workspaceId)}/credentials`, {
    method: "POST",
    body: JSON.stringify(buildCreateDevCredentialBody(input)),
    cache: "no-store",
  });
  return parseCreatedDevCredential(res.jsonOrNull<unknown>());
}

export async function revokeDevCredential(
  workspaceId: string,
  id: string
): Promise<RevokeDevCredentialResult> {
  const res = await authedRequest(
    `${root(workspaceId)}/credentials/${encodeURIComponent(id)}`,
    { method: "DELETE" }
  );
  return parseRevokeDevCredential(res.jsonOrNull<unknown>());
}

function callsSessionAbortError(): Error {
  return typeof DOMException === "function"
    ? new DOMException("dev_credential_calls_aborted", "AbortError")
    : Object.assign(new Error("dev_credential_calls_aborted"), { name: "AbortError" });
}

/** Latest 20 calls for one connection (ADR-0216 D25–D26), separate from `listDevCredentials`. */
export async function listDevCredentialCalls(
  workspaceId: string,
  credentialId: string,
  options: ListDevCredentialCallsOptions = {}
): Promise<DevCredentialCall[]> {
  if (workspaceId.trim() === "" || credentialId.trim() === "") throw new WireShapeError();
  const startedAs = sessionStamp();
  const res = await authedRequest(
    `${root(workspaceId)}/credentials/${encodeURIComponent(credentialId)}/calls`,
    { cache: "no-store", ...(options.signal === undefined ? {} : { signal: options.signal }) }
  );
  if (!isCurrentSession(startedAs)) throw callsSessionAbortError();
  return parseDevCredentialCallList(res.jsonOrNull<unknown>());
}

/** Scope key isolating call-history reads per workspace and connection (case-insensitive UUIDs). */
export function devCredentialCallsScopeKey(workspaceId: string, credentialId: string): string {
  return `dev-credential-calls:${workspaceId.trim().toLowerCase()}:${credentialId.trim().toLowerCase()}`;
}

export interface DevCredentialCallsReader {
  getState(): GuardedQueryState<DevCredentialCall[]>;
  calls(): DevCredentialCall[];
  subscribe(listener: (state: GuardedQueryState<DevCredentialCall[]>) => void): () => void;
  read(workspaceId: string, credentialId: string): Promise<GuardedQuerySettleResult<DevCredentialCall[]>>;
  purgeScope(nextScopeKey?: string): void;
  syncSession(): GuardedQueryState<DevCredentialCall[]>;
}

/** Guarded reader blocking stale 200s after connection switch, permission denial, duplicate race, or session change. */
export function createDevCredentialCallsReader(options: GuardedQueryOptions = {}): DevCredentialCallsReader {
  const query = createGuardedQuery<DevCredentialCall[]>(options);
  return {
    getState: () => query.getState(),
    calls: () => { const s = query.getState(); return s.status === "granted" ? s.data : []; },
    subscribe: (listener) => query.subscribe(listener),
    read: (workspaceId, credentialId) =>
      query.run(({ signal }) => listDevCredentialCalls(workspaceId, credentialId, { signal }), {
        scopeKey: devCredentialCallsScopeKey(workspaceId, credentialId),
      }),
    purgeScope: (nextScopeKey) => { query.purgeScope(nextScopeKey); },
    syncSession: () => query.syncSession(),
  };
}

/**
 * Ends every developer connection and approved pending login of one member in one
 * request (ADR-0216 D25). Kept separate from per-credential DELETE (`revokeDevCredential`):
 * never loops over credentials, never auto-retries, and never sums counts across calls.
 */
export async function revokeMemberDevCredentials(
  workspaceId: string,
  memberId: string
): Promise<RevokeMemberDevCredentialsResult> {
  const body = buildRevokeMemberDevCredentialsBody(memberId);
  const res = await authedRequest(`${root(workspaceId)}/credentials/revoke-member`, {
    method: "POST",
    body: JSON.stringify(body),
    cache: "no-store",
  });
  return parseRevokeMemberDevCredentials(res.jsonOrNull<unknown>(), body.memberId);
}

// ---- failures ------------------------------------------------------------------------

export type DevAccessFailureKind =
  /** 403 `current_password_incorrect`: the one failure that belongs to a field. */
  | "password_incorrect"
  /** 403 `current_password_unavailable`: the account has no password to confirm. */
  | "password_unavailable"
  /** 403 `dev_access_denied`: the workspace switch does not admit this role. */
  | "access_denied"
  /** 409 `dev_credential_limit`: 20 card tokens are already live. */
  | "limit"
  /** 429. */
  | "rate_limited"
  /** 503: a membership change holds the lock. Retrying is safe. */
  | "busy"
  /** 400: the server refused a value. It never quotes the body. */
  | "invalid"
  /** 401 that survived rotation, or from a single-shot call. */
  | "unauthorized"
  /** Any other 403, including a refused revoke of an owner's or another admin's token. */
  | "forbidden"
  | "not_found"
  /** Nothing answered: no connection, or a blown deadline. */
  | "network"
  | "unknown";

export interface DevAccessFailure {
  kind: DevAccessFailureKind;
  /**
   * 429 and 503 only: the whole seconds the server asked for. Absent when it did not
   * send an integer `Retry-After`, which is not the same as "no wait".
   */
  retryAfterSeconds?: number;
}

/**
 * Classifies an error from the five calls above. Decides on `ApiError.status` and
 * `.code` only, never on message text (a server may reword a message, not a code).
 * Pure.
 */
export function devAccessError(error: unknown): DevAccessFailure {
  if (error instanceof NetworkError) return { kind: "network" };
  if (!(error instanceof ApiError)) return { kind: "unknown" };
  switch (error.status) {
    case 400:
      return { kind: "invalid" };
    case 401:
      return { kind: "unauthorized" };
    case 403:
      if (error.code === "current_password_incorrect") return { kind: "password_incorrect" };
      if (error.code === "current_password_unavailable") return { kind: "password_unavailable" };
      if (error.code === "dev_access_denied") return { kind: "access_denied" };
      return { kind: "forbidden" };
    case 404:
      return { kind: "not_found" };
    case 409:
      return error.code === "dev_credential_limit" ? { kind: "limit" } : { kind: "unknown" };
    case 429:
      return withRetryAfter("rate_limited", error.retryAfterSeconds);
    case 503:
      return withRetryAfter("busy", error.retryAfterSeconds);
    default:
      return { kind: "unknown" };
  }
}

function withRetryAfter(
  kind: "rate_limited" | "busy",
  retryAfterSeconds: number | undefined
): DevAccessFailure {
  return retryAfterSeconds === undefined ? { kind } : { kind, retryAfterSeconds };
}
