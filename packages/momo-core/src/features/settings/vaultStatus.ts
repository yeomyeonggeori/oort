import { ApiError } from "../../lib/api";
import { settingsRequest, type ProviderFormat } from "./api";

// =============================================================================
// Role-scoped vault status reader & read-only security audit model
// (ADR-0228 D4~D5 · ADR-0229 R35 · R42 · R46 · #6484 -> #7475).
//
// Hard invariants enforced here:
// 1. Read-only: `fetchVaultStatus` only performs GET and never mutates state.
// 2. Zero secrets / fingerprints / other people's aliases / operator-only metrics:
//    the parser whitelists only allowed non-secret metadata fields and drops
//    everything else (including installation envelope counts, mode, disabled
//    backup counts, raw keys, masked tails, fingerprints, and other members'
//    aliases/billing accounts/app names).
// 3. Honest provenance: a row or audit item can only be `ok` / `empty` / `warn`
//    / `danger` when backed by a non-empty `source` and finite `checkedAtMs`.
//    Missing provenance always degrades to `no_data` ("확인할 자료 없음").
// 4. Issuance timestamps (`issuedAtMs`) are never substituted for `lastUsedAtMs`.
// 5. Private agents are never counted or listed in security audit items.
// =============================================================================

export const VAULT_STATUS_SCHEMA = "momo.vault.status.v0";

export const STALE_CREDENTIAL_WARN_MS = 90 * 24 * 60 * 60 * 1000;
export const STALE_CREDENTIAL_DANGER_MS = 180 * 24 * 60 * 60 * 1000;

export type VaultSectionStatus = "ok" | "no_permission";
export type VaultRowStatus = "ok" | "empty" | "no_data" | "no_permission";
export type VaultWorkspaceRole = "owner" | "admin" | "member" | "guest";

export interface VaultViewer {
  memberId: string;
  workspaceRole: VaultWorkspaceRole;
  isInstallationOperator: boolean;
  isWorkspaceAdmin: boolean;
}

export interface VaultRowMeta {
  key: string;
  status: VaultRowStatus;
  source: string | null;
  checkedAtMs: number | null;
}

export interface VaultWorkspaceTeamKeyItem {
  keyRef: string;
  origin: "server_config" | "workspace";
  role: "primary" | "backup";
  endpointLabel: string;
}

export interface VaultWorkspaceAssignedKeyItem {
  keyRef: string;
  ownerMemberId: string;
  format: ProviderFormat;
  endpointLabel: string;
  assignmentStatus: "active" | "revoked";
  issuedAtMs: number;
  revokedAtMs: number | null;
}

/**
 * R46: Workspace admins may only see whether a member has a direct personal
 * connection and whether its workspace use is suspended. Never alias, billing
 * account, app name, or secret.
 */
export interface VaultWorkspacePersonalPresenceItem {
  ownerMemberId: string;
  hasPersonalConnection: boolean;
  workspaceSuspended: boolean;
}

export interface VaultPersonalAssignedKeyItem {
  keyRef: string;
  origin: string;
  format: ProviderFormat;
  endpointLabel: string;
  alias: string | null;
  billingAccount: string | null;
  status: "active" | "revoked";
  issuedAtMs: number;
  revokedAtMs: number | null;
  /** Never populated from `issuedAtMs`. Null when usage history is unavailable. */
  lastUsedAtMs: number | null;
  checkedAtMs: number;
}

export interface VaultPersonalDirectKeyItem {
  keyRef: string;
  endpointLabel: string;
  alias: string | null;
  workspaceSuspended: boolean;
  lastUsedAtMs: number | null;
  checkedAtMs: number;
}

export interface VaultPersonalAppConnectionItem {
  connectionRef: string;
  appName: string;
  status: "active" | "revoked" | "expired";
  lastUsedAtMs: number | null;
  checkedAtMs: number;
}

export interface VaultKeyGenerationSignal {
  meta: VaultRowMeta;
  /** Non-numeric state only (no operator-only envelope counts). */
  state: "current" | "rotation_recommended" | "action_required" | null;
}

export interface VaultWorkspaceSection {
  status: VaultSectionStatus;
  source: string | null;
  checkedAtMs: number | null;
  visibleTeamKeys: {
    meta: VaultRowMeta;
    items: VaultWorkspaceTeamKeyItem[];
  };
  legacyAssignedKeys: {
    meta: VaultRowMeta;
    activeCount: number;
    revokedCount: number;
    items: VaultWorkspaceAssignedKeyItem[];
  };
  directPersonalPresence: {
    meta: VaultRowMeta;
    items: VaultWorkspacePersonalPresenceItem[];
  };
}

export interface VaultPersonalSection {
  status: VaultSectionStatus;
  source: string | null;
  checkedAtMs: number | null;
  assignedKeys: {
    meta: VaultRowMeta;
    activeCount: number;
    revokedCount: number;
    items: VaultPersonalAssignedKeyItem[];
  };
  directKeys: {
    meta: VaultRowMeta;
    items: VaultPersonalDirectKeyItem[];
  };
  appConnections: {
    meta: VaultRowMeta;
    items: VaultPersonalAppConnectionItem[];
  };
}

export interface VaultStatusSnapshot {
  schema: typeof VAULT_STATUS_SCHEMA;
  workspaceId: string;
  observedAtMs: number;
  viewer: VaultViewer;
  /**
   * Installation operator-only numeric metrics (envelope counts, disabled backup
   * counts, mode, master key details) are intentionally never retained here.
   */
  keyGenerations: VaultKeyGenerationSignal;
  workspace: VaultWorkspaceSection;
  personal: VaultPersonalSection;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asFiniteNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === "string" && value.trim() !== "" ? value.trim() : null;
}

function parseRole(value: unknown): VaultWorkspaceRole {
  if (value === "owner" || value === "admin" || value === "member" || value === "guest") {
    return value;
  }
  return "member";
}

function parseRowStatus(value: unknown): VaultRowStatus {
  if (value === "ok" || value === "empty" || value === "no_data" || value === "no_permission") {
    return value;
  }
  return "no_data";
}

function noDataMeta(key: string): VaultRowMeta {
  return { key, status: "no_data", source: null, checkedAtMs: null };
}

function noPermissionMeta(key: string): VaultRowMeta {
  return { key, status: "no_permission", source: null, checkedAtMs: null };
}

/**
 * Enforces ADR-0228 D5 provenance rule: `ok` and `empty` require both a
 * non-empty `source` and a finite `checkedAtMs`. Otherwise downgrade to `no_data`.
 */
function parseRowMeta(row: Record<string, unknown> | null, expectedKey: string): VaultRowMeta {
  if (!row) return noDataMeta(expectedKey);
  const rawStatus = parseRowStatus(row.status);
  if (rawStatus === "no_permission") return noPermissionMeta(expectedKey);
  if (rawStatus === "no_data") return noDataMeta(expectedKey);
  const source = asNonEmptyString(row.source);
  const checkedAtMs = asFiniteNumber(row.checkedAtMs);
  if (!source || checkedAtMs === null) {
    return noDataMeta(expectedKey);
  }
  return { key: expectedKey, status: rawStatus, source, checkedAtMs };
}

function findRow(rows: unknown, key: string): Record<string, unknown> | null {
  if (!Array.isArray(rows)) return null;
  for (const item of rows) {
    const rec = asRecord(item);
    if (rec && rec.key === key) return rec;
  }
  return null;
}

function parseFormat(value: unknown): ProviderFormat {
  return value === "anthropic" ? "anthropic" : "openai";
}

function parseWorkspaceVisibleTeamKeys(row: Record<string, unknown> | null): VaultWorkspaceSection["visibleTeamKeys"] {
  const meta = parseRowMeta(row, "workspace.visible_team_keys");
  if (meta.status !== "ok" && meta.status !== "empty") {
    return { meta, items: [] };
  }
  const value = asRecord(row?.value);
  const rawItems = Array.isArray(value?.items) ? value.items : [];
  const items: VaultWorkspaceTeamKeyItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const keyRef = asNonEmptyString(rec.keyRef);
    const endpointLabel = asNonEmptyString(rec.endpointLabel);
    if (!keyRef || !endpointLabel) continue;
    items.push({
      keyRef,
      origin: rec.origin === "workspace" ? "workspace" : "server_config",
      role: rec.role === "backup" ? "backup" : "primary",
      endpointLabel,
    });
  }
  return { meta, items };
}

function parseWorkspaceLegacyAssignedKeys(
  row: Record<string, unknown> | null
): VaultWorkspaceSection["legacyAssignedKeys"] {
  const meta = parseRowMeta(row, "workspace.legacy_assigned_keys");
  if (meta.status !== "ok" && meta.status !== "empty") {
    return { meta, activeCount: 0, revokedCount: 0, items: [] };
  }
  const value = asRecord(row?.value);
  const rawItems = Array.isArray(value?.items) ? value.items : [];
  const items: VaultWorkspaceAssignedKeyItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const keyRef = asNonEmptyString(rec.keyRef);
    const ownerMemberId = asNonEmptyString(rec.ownerMemberId);
    const endpointLabel = asNonEmptyString(rec.endpointLabel);
    const issuedAtMs = asFiniteNumber(rec.issuedAtMs);
    const assignmentStatus = rec.assignmentStatus;
    if (
      !keyRef ||
      !ownerMemberId ||
      !endpointLabel ||
      issuedAtMs === null ||
      (assignmentStatus !== "active" && assignmentStatus !== "revoked")
    ) {
      continue;
    }
    // Intentionally ignore any alias, label, billingAccount, appName, or secret fields.
    items.push({
      keyRef: keyRef.toLowerCase(),
      ownerMemberId: ownerMemberId.toLowerCase(),
      format: parseFormat(rec.format),
      endpointLabel,
      assignmentStatus,
      issuedAtMs,
      revokedAtMs: asFiniteNumber(rec.revokedAtMs),
    });
  }
  const activeCount = items.filter((item) => item.assignmentStatus === "active").length;
  const revokedCount = items.filter((item) => item.assignmentStatus === "revoked").length;
  return { meta, activeCount, revokedCount, items };
}

function parseWorkspacePersonalPresence(
  row: Record<string, unknown> | null
): VaultWorkspaceSection["directPersonalPresence"] {
  const meta = parseRowMeta(row, "workspace.direct_personal_key_suspensions");
  if (meta.status !== "ok" && meta.status !== "empty") {
    return { meta, items: [] };
  }
  const value = asRecord(row?.value);
  const rawItems = Array.isArray(value?.items) ? value.items : [];
  const items: VaultWorkspacePersonalPresenceItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const ownerMemberId = asNonEmptyString(rec.ownerMemberId);
    if (!ownerMemberId) continue;
    // R46: presence boolean & workspace suspension boolean only.
    const hasPersonalConnection = rec.hasPersonalConnection !== false;
    const workspaceSuspended = rec.workspaceSuspended === true;
    items.push({
      ownerMemberId: ownerMemberId.toLowerCase(),
      hasPersonalConnection,
      workspaceSuspended,
    });
  }
  return { meta, items };
}

function parsePersonalAssignedKeys(row: Record<string, unknown> | null): VaultPersonalSection["assignedKeys"] {
  const meta = parseRowMeta(row, "personal.assigned_keys");
  if (meta.status !== "ok" && meta.status !== "empty") {
    return { meta, activeCount: 0, revokedCount: 0, items: [] };
  }
  const value = asRecord(row?.value);
  const rawItems = Array.isArray(value?.items) ? value.items : [];
  const items: VaultPersonalAssignedKeyItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const keyRef = asNonEmptyString(rec.keyRef);
    const endpointLabel = asNonEmptyString(rec.endpointLabel);
    const issuedAtMs = asFiniteNumber(rec.issuedAtMs);
    const checkedAtMs = asFiniteNumber(rec.checkedAtMs) ?? meta.checkedAtMs;
    const status = rec.status;
    if (
      !keyRef ||
      !endpointLabel ||
      issuedAtMs === null ||
      checkedAtMs === null ||
      (status !== "active" && status !== "revoked")
    ) {
      continue;
    }
    // Never substitute issuedAtMs for lastUsedAtMs.
    const lastUsedAtMs = asFiniteNumber(rec.lastUsedAtMs);
    items.push({
      keyRef: keyRef.toLowerCase(),
      origin: asNonEmptyString(rec.origin) ?? "legacy_assigned",
      format: parseFormat(rec.format),
      endpointLabel,
      alias: asNonEmptyString(rec.alias),
      billingAccount: asNonEmptyString(rec.billingAccount),
      status,
      issuedAtMs,
      revokedAtMs: asFiniteNumber(rec.revokedAtMs),
      lastUsedAtMs,
      checkedAtMs,
    });
  }
  const activeCount = items.filter((item) => item.status === "active").length;
  const revokedCount = items.filter((item) => item.status === "revoked").length;
  return { meta, activeCount, revokedCount, items };
}

function parsePersonalDirectKeys(row: Record<string, unknown> | null): VaultPersonalSection["directKeys"] {
  const meta = parseRowMeta(row, "personal.direct_keys");
  if (meta.status !== "ok" && meta.status !== "empty") {
    return { meta, items: [] };
  }
  const value = asRecord(row?.value);
  const rawItems = Array.isArray(value?.items) ? value.items : [];
  const items: VaultPersonalDirectKeyItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const keyRef = asNonEmptyString(rec.keyRef);
    const endpointLabel = asNonEmptyString(rec.endpointLabel);
    const checkedAtMs = asFiniteNumber(rec.checkedAtMs) ?? meta.checkedAtMs;
    if (!keyRef || !endpointLabel || checkedAtMs === null) continue;
    items.push({
      keyRef: keyRef.toLowerCase(),
      endpointLabel,
      alias: asNonEmptyString(rec.alias),
      workspaceSuspended: rec.workspaceSuspended === true,
      lastUsedAtMs: asFiniteNumber(rec.lastUsedAtMs),
      checkedAtMs,
    });
  }
  return { meta, items };
}

function parsePersonalAppConnections(row: Record<string, unknown> | null): VaultPersonalSection["appConnections"] {
  const meta = parseRowMeta(row, "personal.app_connections");
  if (meta.status !== "ok" && meta.status !== "empty") {
    return { meta, items: [] };
  }
  const value = asRecord(row?.value);
  const rawItems = Array.isArray(value?.items) ? value.items : [];
  const items: VaultPersonalAppConnectionItem[] = [];
  for (const raw of rawItems) {
    const rec = asRecord(raw);
    if (!rec) continue;
    const connectionRef = asNonEmptyString(rec.connectionRef);
    const appName = asNonEmptyString(rec.appName);
    const checkedAtMs = asFiniteNumber(rec.checkedAtMs) ?? meta.checkedAtMs;
    const status = rec.status;
    if (
      !connectionRef ||
      !appName ||
      checkedAtMs === null ||
      (status !== "active" && status !== "revoked" && status !== "expired")
    ) {
      continue;
    }
    items.push({
      connectionRef,
      appName,
      status,
      lastUsedAtMs: asFiniteNumber(rec.lastUsedAtMs),
      checkedAtMs,
    });
  }
  return { meta, items };
}

function parseKeyGenerationSignal(installationSection: Record<string, unknown> | null): VaultKeyGenerationSignal {
  if (!installationSection || installationSection.status !== "ok") {
    return { meta: noPermissionMeta("installation.key_generations"), state: null };
  }
  const row = findRow(installationSection.rows, "installation.key_generations");
  const meta = parseRowMeta(row, "installation.key_generations");
  if (meta.status !== "ok") {
    return { meta, state: null };
  }
  const value = asRecord(row?.value);
  const rawState = value?.state;
  const state =
    rawState === "current" || rawState === "rotation_recommended" || rawState === "action_required"
      ? rawState
      : null;
  if (!state) {
    return { meta: noDataMeta("installation.key_generations"), state: null };
  }
  return { meta, state };
}

export function parseVaultStatus(raw: unknown): VaultStatusSnapshot | null {
  const root = asRecord(raw);
  if (!root || root.schema !== VAULT_STATUS_SCHEMA) return null;
  const workspaceId = asNonEmptyString(root.workspaceId);
  const observedAtMs = asFiniteNumber(root.observedAtMs);
  const viewerRec = asRecord(root.viewer);
  const sectionsRec = asRecord(root.sections);
  if (!workspaceId || observedAtMs === null || !viewerRec || !sectionsRec) return null;
  const memberId = asNonEmptyString(viewerRec.memberId);
  if (!memberId) return null;

  const viewer: VaultViewer = {
    memberId: memberId.toLowerCase(),
    workspaceRole: parseRole(viewerRec.workspaceRole),
    isInstallationOperator: viewerRec.isInstallationOperator === true,
    isWorkspaceAdmin: viewerRec.isWorkspaceAdmin === true,
  };

  const installationRec = asRecord(sectionsRec.installation);
  const workspaceRec = asRecord(sectionsRec.workspace);
  const personalRec = asRecord(sectionsRec.personal);

  const workspaceAllowed = workspaceRec?.status === "ok" && viewer.isWorkspaceAdmin;
  const workspace: VaultWorkspaceSection = workspaceAllowed
    ? {
        status: "ok",
        source: asNonEmptyString(workspaceRec?.source),
        checkedAtMs: asFiniteNumber(workspaceRec?.checkedAtMs),
        visibleTeamKeys: parseWorkspaceVisibleTeamKeys(findRow(workspaceRec?.rows, "workspace.visible_team_keys")),
        legacyAssignedKeys: parseWorkspaceLegacyAssignedKeys(
          findRow(workspaceRec?.rows, "workspace.legacy_assigned_keys")
        ),
        directPersonalPresence: parseWorkspacePersonalPresence(
          findRow(workspaceRec?.rows, "workspace.direct_personal_key_suspensions")
        ),
      }
    : {
        status: "no_permission",
        source: null,
        checkedAtMs: null,
        visibleTeamKeys: { meta: noPermissionMeta("workspace.visible_team_keys"), items: [] },
        legacyAssignedKeys: {
          meta: noPermissionMeta("workspace.legacy_assigned_keys"),
          activeCount: 0,
          revokedCount: 0,
          items: [],
        },
        directPersonalPresence: {
          meta: noPermissionMeta("workspace.direct_personal_key_suspensions"),
          items: [],
        },
      };

  const personalAllowed = personalRec?.status === "ok";
  const personal: VaultPersonalSection = personalAllowed
    ? {
        status: "ok",
        source: asNonEmptyString(personalRec?.source),
        checkedAtMs: asFiniteNumber(personalRec?.checkedAtMs),
        assignedKeys: parsePersonalAssignedKeys(findRow(personalRec?.rows, "personal.assigned_keys")),
        directKeys: parsePersonalDirectKeys(findRow(personalRec?.rows, "personal.direct_keys")),
        appConnections: parsePersonalAppConnections(findRow(personalRec?.rows, "personal.app_connections")),
      }
    : {
        status: "no_permission",
        source: null,
        checkedAtMs: null,
        assignedKeys: {
          meta: noPermissionMeta("personal.assigned_keys"),
          activeCount: 0,
          revokedCount: 0,
          items: [],
        },
        directKeys: { meta: noPermissionMeta("personal.direct_keys"), items: [] },
        appConnections: { meta: noPermissionMeta("personal.app_connections"), items: [] },
      };

  return {
    schema: VAULT_STATUS_SCHEMA,
    workspaceId: workspaceId.toLowerCase(),
    observedAtMs,
    viewer,
    keyGenerations: parseKeyGenerationSignal(installationRec),
    workspace,
    personal,
  };
}

export function vaultStatusQueryKey(workspaceId: string) {
  return ["settings", "vault-status", workspaceId] as const;
}

/** Read-only GET for role-scoped vault status (#6484). */
export async function fetchVaultStatus(workspaceId: string): Promise<VaultStatusSnapshot> {
  const path = `/v1/workspaces/${encodeURIComponent(workspaceId)}/vault/status`;
  const raw = await settingsRequest<unknown>(path);
  const parsed = parseVaultStatus(raw);
  if (!parsed) throw new ApiError(502, "vault status response could not be read");
  return parsed;
}

export function isVaultStatusForbidden(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

export function isVaultStatusUnavailable(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 501);
}

// -----------------------------------------------------------------------------
// Existing revoke-path permission gates (ADR-0228 D4 · ADR-0229 R42 · R46)
// -----------------------------------------------------------------------------

/**
 * Existing personal-key revoke path opens only for the caller's own active
 * assigned key. Revoked keys and non-owner keys are closed.
 */
export function canRevokePersonalAssignedKey(
  item: Pick<VaultPersonalAssignedKeyItem, "status">,
  snapshot: Pick<VaultStatusSnapshot, "personal">
): boolean {
  return snapshot.personal.status === "ok" && item.status === "active";
}

/**
 * Existing team revoke path opens only when the server granted workspace admin
 * vault access AND the assigned key is still active.
 */
export function canRevokeTeamAssignedKey(
  item: Pick<VaultWorkspaceAssignedKeyItem, "assignmentStatus">,
  snapshot: Pick<VaultStatusSnapshot, "viewer" | "workspace">
): boolean {
  return (
    snapshot.viewer.isWorkspaceAdmin &&
    snapshot.workspace.status === "ok" &&
    item.assignmentStatus === "active"
  );
}

// -----------------------------------------------------------------------------
// Security audit evaluation (Admin 7 items · Personal 5 items · 3 signals + no_data)
// -----------------------------------------------------------------------------

export type AuditSignal = "ok" | "warn" | "danger" | "no_data";

export const ADMIN_AUDIT_ITEM_IDS = [
  "stale_credentials",
  "broad_permissions",
  "unowned_resources",
  "revocation_failures",
  "two_factor_auth",
  "key_generations",
  "billing_owner",
] as const;

export type AdminAuditItemId = (typeof ADMIN_AUDIT_ITEM_IDS)[number];

export const PERSONAL_AUDIT_ITEM_IDS = [
  "my_tools",
  "my_devices",
  "my_entitlements",
  "my_app_permissions",
  "recent_credential_use",
] as const;

export type PersonalAuditItemId = (typeof PERSONAL_AUDIT_ITEM_IDS)[number];

export interface ProvenancedSignalEvidence {
  signal: Exclude<AuditSignal, "no_data">;
  source: string;
  checkedAtMs: number;
  count?: number;
}

export interface AuditRosterMember {
  id: string;
  kind: "human" | "agent";
  status: string;
}

export interface SecurityAuditContext {
  /** Active human members from workspace directory. Private agents are filtered out. */
  roster?: readonly AuditRosterMember[];
  /** Optional provenanced signals when a dedicated read-only ledger supplies them. */
  broadPermissions?: ProvenancedSignalEvidence | null;
  revocationFailures?: ProvenancedSignalEvidence | null;
  twoFactorAuth?: ProvenancedSignalEvidence | null;
  myTools?: ProvenancedSignalEvidence | null;
  myDevices?: ProvenancedSignalEvidence | null;
}

export type AuditDetailKind =
  | "no_data"
  | "verified_ok"
  | "verified_zero"
  | "count_found"
  | "server_config_origin"
  | "rotation_recommended"
  | "action_required";

export interface SecurityAuditItem<Id extends string = string> {
  id: Id;
  scope: "admin" | "personal";
  signal: AuditSignal;
  source: string | null;
  checkedAtMs: number | null;
  detailKind: AuditDetailKind;
  count: number | null;
  /** Settings or AI Hub destination for manual follow-up (never mutates from audit). */
  actionPath: string;
}

export interface SecurityAuditReport {
  adminItems: SecurityAuditItem<AdminAuditItemId>[];
  personalItems: SecurityAuditItem<PersonalAuditItemId>[];
}

/**
 * Keeps only active human members for ownership cross-checks.
 * Guarantees private agents (and all agent rows) contribute 0 rows and 0 count.
 */
export function filterActiveHumanMemberIds(roster: readonly AuditRosterMember[]): Set<string> {
  const ids = new Set<string>();
  for (const member of roster) {
    if (member.kind !== "human") continue;
    if (member.status !== "active") continue;
    ids.add(member.id.toLowerCase());
  }
  return ids;
}

function isMeasured(meta: VaultRowMeta): meta is VaultRowMeta & { source: string; checkedAtMs: number } {
  return (
    (meta.status === "ok" || meta.status === "empty") &&
    meta.source !== null &&
    meta.source !== "" &&
    meta.checkedAtMs !== null
  );
}

function fromProvenancedEvidence<Id extends string>(
  id: Id,
  scope: "admin" | "personal",
  actionPath: string,
  evidence: ProvenancedSignalEvidence | null | undefined
): SecurityAuditItem<Id> {
  if (!evidence || !evidence.source.trim() || !Number.isFinite(evidence.checkedAtMs)) {
    return {
      id,
      scope,
      signal: "no_data",
      source: null,
      checkedAtMs: null,
      detailKind: "no_data",
      count: null,
      actionPath,
    };
  }
  const count = typeof evidence.count === "number" && Number.isFinite(evidence.count) ? evidence.count : null;
  return {
    id,
    scope,
    signal: evidence.signal,
    source: evidence.source.trim(),
    checkedAtMs: evidence.checkedAtMs,
    detailKind: count === 0 ? "verified_zero" : count !== null && count > 0 ? "count_found" : "verified_ok",
    count,
    actionPath,
  };
}

function noDataAuditItem<Id extends string>(
  id: Id,
  scope: "admin" | "personal",
  actionPath: string
): SecurityAuditItem<Id> {
  return {
    id,
    scope,
    signal: "no_data",
    source: null,
    checkedAtMs: null,
    detailKind: "no_data",
    count: null,
    actionPath,
  };
}

function evaluateStaleCredentials(snapshot: VaultStatusSnapshot): SecurityAuditItem<"stale_credentials"> {
  const row = snapshot.workspace.legacyAssignedKeys;
  if (!isMeasured(row.meta)) {
    return noDataAuditItem("stale_credentials", "admin", "/ai/team-keys");
  }
  let dangerCount = 0;
  let warnCount = 0;
  for (const item of row.items) {
    if (item.assignmentStatus !== "active") continue;
    const age = snapshot.observedAtMs - item.issuedAtMs;
    if (age >= STALE_CREDENTIAL_DANGER_MS) dangerCount += 1;
    else if (age >= STALE_CREDENTIAL_WARN_MS) warnCount += 1;
  }
  const totalStale = dangerCount + warnCount;
  const signal: AuditSignal = dangerCount > 0 ? "danger" : warnCount > 0 ? "warn" : "ok";
  return {
    id: "stale_credentials",
    scope: "admin",
    signal,
    source: row.meta.source,
    checkedAtMs: row.meta.checkedAtMs,
    detailKind: totalStale > 0 ? "count_found" : "verified_zero",
    count: totalStale,
    actionPath: "/ai/team-keys",
  };
}

function evaluateUnownedResources(
  snapshot: VaultStatusSnapshot,
  roster: readonly AuditRosterMember[] | undefined
): SecurityAuditItem<"unowned_resources"> {
  const row = snapshot.workspace.legacyAssignedKeys;
  if (!isMeasured(row.meta) || !roster) {
    return noDataAuditItem("unowned_resources", "admin", "/settings?section=members");
  }
  const activeHumans = filterActiveHumanMemberIds(roster);
  let unownedCount = 0;
  for (const item of row.items) {
    if (item.assignmentStatus !== "active") continue;
    if (!activeHumans.has(item.ownerMemberId.toLowerCase())) {
      unownedCount += 1;
    }
  }
  return {
    id: "unowned_resources",
    scope: "admin",
    signal: unownedCount > 0 ? "danger" : "ok",
    source: row.meta.source,
    checkedAtMs: row.meta.checkedAtMs,
    detailKind: unownedCount > 0 ? "count_found" : "verified_zero",
    count: unownedCount,
    actionPath: "/settings?section=members",
  };
}

function evaluateKeyGenerations(snapshot: VaultStatusSnapshot): SecurityAuditItem<"key_generations"> {
  const gen = snapshot.keyGenerations;
  if (!isMeasured(gen.meta) || !gen.state) {
    return noDataAuditItem("key_generations", "admin", "/ai/team-keys");
  }
  if (gen.state === "action_required") {
    return {
      id: "key_generations",
      scope: "admin",
      signal: "danger",
      source: gen.meta.source,
      checkedAtMs: gen.meta.checkedAtMs,
      detailKind: "action_required",
      count: null,
      actionPath: "/ai/team-keys",
    };
  }
  if (gen.state === "rotation_recommended") {
    return {
      id: "key_generations",
      scope: "admin",
      signal: "warn",
      source: gen.meta.source,
      checkedAtMs: gen.meta.checkedAtMs,
      detailKind: "rotation_recommended",
      count: null,
      actionPath: "/ai/team-keys",
    };
  }
  return {
    id: "key_generations",
    scope: "admin",
    signal: "ok",
    source: gen.meta.source,
    checkedAtMs: gen.meta.checkedAtMs,
    detailKind: "verified_ok",
    count: null,
    actionPath: "/ai/team-keys",
  };
}

function evaluateBillingOwner(snapshot: VaultStatusSnapshot): SecurityAuditItem<"billing_owner"> {
  const row = snapshot.workspace.visibleTeamKeys;
  if (!isMeasured(row.meta)) {
    return noDataAuditItem("billing_owner", "admin", "/ai/team-keys");
  }
  if (row.items.length === 0) {
    return {
      id: "billing_owner",
      scope: "admin",
      signal: "warn",
      source: row.meta.source,
      checkedAtMs: row.meta.checkedAtMs,
      detailKind: "verified_zero",
      count: 0,
      actionPath: "/ai/team-keys",
    };
  }
  const hasServerConfig = row.items.some((item) => item.origin === "server_config");
  return {
    id: "billing_owner",
    scope: "admin",
    signal: "ok",
    source: row.meta.source,
    checkedAtMs: row.meta.checkedAtMs,
    detailKind: hasServerConfig ? "server_config_origin" : "count_found",
    count: row.items.length,
    actionPath: "/ai/team-keys",
  };
}

function evaluatePersonalEntitlements(snapshot: VaultStatusSnapshot): SecurityAuditItem<"my_entitlements"> {
  const row = snapshot.personal.assignedKeys;
  if (!isMeasured(row.meta)) {
    return noDataAuditItem("my_entitlements", "personal", "/ai/accounts");
  }
  return {
    id: "my_entitlements",
    scope: "personal",
    signal: "ok",
    source: row.meta.source,
    checkedAtMs: row.meta.checkedAtMs,
    detailKind: row.activeCount > 0 ? "count_found" : "verified_zero",
    count: row.activeCount,
    actionPath: "/ai/accounts",
  };
}

function evaluatePersonalAppPermissions(snapshot: VaultStatusSnapshot): SecurityAuditItem<"my_app_permissions"> {
  const row = snapshot.personal.appConnections;
  if (!isMeasured(row.meta)) {
    return noDataAuditItem("my_app_permissions", "personal", "/ai/external/apps");
  }
  const expired = row.items.filter((item) => item.status === "expired").length;
  const active = row.items.filter((item) => item.status === "active").length;
  return {
    id: "my_app_permissions",
    scope: "personal",
    signal: expired > 0 ? "warn" : "ok",
    source: row.meta.source,
    checkedAtMs: row.meta.checkedAtMs,
    detailKind: expired > 0 ? "count_found" : active > 0 ? "count_found" : "verified_zero",
    count: expired > 0 ? expired : active,
    actionPath: "/ai/external/apps",
  };
}

function evaluateRecentCredentialUse(snapshot: VaultStatusSnapshot): SecurityAuditItem<"recent_credential_use"> {
  const row = snapshot.personal.assignedKeys;
  if (!isMeasured(row.meta)) {
    return noDataAuditItem("recent_credential_use", "personal", "/ai/accounts");
  }
  // Issuance date is NEVER treated as last used timestamp (ADR-0228 D5).
  const usedTimestamps = row.items
    .map((item) => item.lastUsedAtMs)
    .filter((value): value is number => value !== null && Number.isFinite(value));
  if (usedTimestamps.length === 0) {
    return noDataAuditItem("recent_credential_use", "personal", "/ai/accounts");
  }
  const latestUse = Math.max(...usedTimestamps);
  const age = snapshot.observedAtMs - latestUse;
  const signal: AuditSignal =
    age >= STALE_CREDENTIAL_DANGER_MS ? "danger" : age >= STALE_CREDENTIAL_WARN_MS ? "warn" : "ok";
  return {
    id: "recent_credential_use",
    scope: "personal",
    signal,
    source: row.meta.source,
    checkedAtMs: latestUse,
    detailKind: "verified_ok",
    count: usedTimestamps.length,
    actionPath: "/ai/accounts",
  };
}

export function evaluateSecurityAudit(
  snapshot: VaultStatusSnapshot,
  context: SecurityAuditContext = {}
): SecurityAuditReport {
  const adminItems: SecurityAuditItem<AdminAuditItemId>[] =
    snapshot.viewer.isWorkspaceAdmin && snapshot.workspace.status === "ok"
      ? [
          evaluateStaleCredentials(snapshot),
          fromProvenancedEvidence("broad_permissions", "admin", "/settings?section=members", context.broadPermissions),
          evaluateUnownedResources(snapshot, context.roster),
          fromProvenancedEvidence("revocation_failures", "admin", "/ai/team-keys", context.revocationFailures),
          fromProvenancedEvidence("two_factor_auth", "admin", "/settings?section=workspace", context.twoFactorAuth),
          evaluateKeyGenerations(snapshot),
          evaluateBillingOwner(snapshot),
        ]
      : [];

  const personalItems: SecurityAuditItem<PersonalAuditItemId>[] = [
    fromProvenancedEvidence("my_tools", "personal", "/settings?section=devTools", context.myTools),
    fromProvenancedEvidence("my_devices", "personal", "/settings?section=devices", context.myDevices),
    evaluatePersonalEntitlements(snapshot),
    evaluatePersonalAppPermissions(snapshot),
    evaluateRecentCredentialUse(snapshot),
  ];

  return { adminItems, personalItems };
}
