//! Role-scoped read-only vault status (`GET /v1/workspaces/{ws}/vault/status`).
//!
//! Implements ADR-0228 D5 · 「로3 · 금고 읽기」, D4 「감사」, and ADR-0229 R35 · R42 · R46.
//!
//! ## Three scopes, one read-only endpoint
//!
//! | scope | granted when | connected sources today | `no_data` rows (future slices) |
//! |---|---|---|---|
//! | `installation` | active non-guest human with `platform:read` OR (`role.is_admin()` AND verified email in `PLATFORM_ADMIN_EMAILS`) | `provider_link` + `provider_link_chain` + `env_provider` metadata and stored envelope format counts | `installation.key_generations` (금1·금3), `installation.reseal_status` (금2·금7), `installation.last_inspection_and_restore` (금2·금7) |
//! | `workspace` | active `owner`/`admin` of THIS workspace (never granted by `platform:read` alone) | visible server-config team key references (`origin = server_config`), `personal_provider_link` assignment/revocation status (no personal alias) | `workspace.owned_team_keys` (발1), `workspace.key_issuance` (발2·로7), `workspace.direct_personal_key_suspensions` (로6) |
//! | `personal` | authenticated active human caller (own rows only, `owner_member_id = caller`) | own `personal_provider_link` rows with status, own `alias`, `lastUsedAtMs = null`, `checkedAtMs` | `personal.direct_keys` (로6), `personal.app_connections` (금5) |
//!
//! ## Hard invariants enforced here
//!
//! 1. **Zero decryption**: no ciphertext bytes leave PostgreSQL and `open_bearer` is never called.
//! 2. **Zero outbound HTTP**: no provider probe or network client is invoked.
//! 3. **Zero DB writes**: every transaction runs `SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`
//!    before its first query so PostgreSQL itself refuses writes.
//! 4. **Narrowed workspace-admin DB door (#6517)**: workspace-admin-only callers never enable
//!    `app.provider_link_admin`; they read server-configured team key references through
//!    `momo_vault_private.workspace_visible_server_team_keys()` (owned by the least-privilege
//!    `NOLOGIN NOSUPERUSER NOBYPASSRLS` role `momo_vault_ref_definer`, which holds column-level
//!    `SELECT` on reference columns only and cannot read ciphertext, `mode`, `updated_by`, or
//!    disabled backups).
//! 5. **Zero secrets or fingerprints**: responses and logs never carry raw keys, masked tails,
//!    master keys, or `key_fingerprint`.
//! 6. **Honest state distinction & no unmeasured zero (#6517)**: `ok`, `empty` (real 0 count —
//!    requires non-null `source` and `checkedAtMs`), `no_data` (backing ledger not implemented
//!    yet — `source = null`, `checkedAtMs = null`, `value = null`), and `no_permission` (caller
//!    lacks scope — `rows = []`, `source = null`, `checkedAtMs = null`). Authority and verified
//!    backing data are paired in [`InstallationScopeInput`] and [`WorkspaceScopeInput`] so an
//!    authorized scope without data cannot compile or fabricate an `empty` row. Issuance
//!    timestamps are never substituted for `lastUsedAtMs`.
//! 7. **Response caching & per-member read rate-limit decision (#6517)**:
//!    - `Cache-Control: no-store` (+ `Pragma: no-cache`, via [`crate::routes::webhooks::no_store`])
//!      IS applied so role-scoped vault state and personal aliases never linger in intermediary or
//!      browser caches.
//!    - No per-member read rate limit is added here: the route requires a full human app session,
//!      performs zero decrypts / zero outbound HTTP / zero DB writes over small metadata tables,
//!      matches the server's `rate_limit.rs` policy (per-member budgets cover writes and remote
//!      fetches, not lightweight authenticated metadata reads), and avoids 429 audit writes on a
//!      zero-write inspection endpoint.

use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::Utc;
use momo_auth::{active_workspace_role, verified_operator_email, Principal, WorkspaceRole};
use momo_db::{with_provider_link_admin_readonly_tx, with_tenant_tx_prelude, DbError, PgPool};
use momo_settings::{
    read_installation_vault_team_keys_in_tx, read_self_legacy_assigned_keys_in_tx,
    read_workspace_legacy_assigned_keys_in_tx, read_workspace_visible_server_team_keys_in_tx,
    redacted_endpoint_label, EnvelopeFormatKind, InstallationVaultTeamKeys, ProviderConfig,
    ProviderMode, SelfLegacyAssignedKeys, WorkspaceLegacyAssignedKeys, WorkspaceServerTeamKeys,
};
use serde::Serialize;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    epoch_ms, has_platform_read_scope, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::routes::webhooks::no_store;
use crate::AppState;

pub const VAULT_STATUS_SCHEMA: &str = "momo.vault.status.v0";

pub const ROW_INSTALLATION_SERVER_TEAM_KEYS: &str = "installation.server_team_keys";
pub const ROW_INSTALLATION_ENVELOPE_FORMATS: &str = "installation.envelope_formats";
pub const ROW_INSTALLATION_KEY_GENERATIONS: &str = "installation.key_generations";
pub const ROW_INSTALLATION_RESEAL_STATUS: &str = "installation.reseal_status";
pub const ROW_INSTALLATION_LAST_INSPECTION_AND_RESTORE: &str =
    "installation.last_inspection_and_restore";

pub const ROW_WORKSPACE_VISIBLE_TEAM_KEYS: &str = "workspace.visible_team_keys";
pub const ROW_WORKSPACE_LEGACY_ASSIGNED_KEYS: &str = "workspace.legacy_assigned_keys";
pub const ROW_WORKSPACE_OWNED_TEAM_KEYS: &str = "workspace.owned_team_keys";
pub const ROW_WORKSPACE_KEY_ISSUANCE: &str = "workspace.key_issuance";
pub const ROW_WORKSPACE_DIRECT_PERSONAL_KEY_SUSPENSIONS: &str =
    "workspace.direct_personal_key_suspensions";

pub const ROW_PERSONAL_ASSIGNED_KEYS: &str = "personal.assigned_keys";
pub const ROW_PERSONAL_DIRECT_KEYS: &str = "personal.direct_keys";
pub const ROW_PERSONAL_APP_CONNECTIONS: &str = "personal.app_connections";

/// Closed section-level access status.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultSectionStatus {
    Ok,
    NoPermission,
}

/// Closed row-level status distinguishing present data, verified zero count,
/// unimplemented/missing backing data, and lack of permission.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum VaultRowStatus {
    Ok,
    Empty,
    NoData,
    NoPermission,
}

/// Top-level response of `GET /v1/workspaces/{ws}/vault/status`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultStatusResponse {
    pub schema: &'static str,
    pub workspace_id: String,
    pub observed_at_ms: i64,
    pub viewer: VaultViewerDto,
    pub sections: VaultSectionsDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultViewerDto {
    pub member_id: String,
    pub workspace_role: &'static str,
    pub is_installation_operator: bool,
    pub is_workspace_admin: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultSectionsDto {
    pub installation: VaultInstallationSectionDto,
    pub workspace: VaultWorkspaceSectionDto,
    pub personal: VaultPersonalSectionDto,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInstallationSectionDto {
    pub status: VaultSectionStatus,
    pub source: Option<&'static str>,
    pub checked_at_ms: Option<i64>,
    pub rows: Vec<VaultInstallationRowDto>,
}

impl VaultInstallationSectionDto {
    fn no_permission() -> Self {
        Self {
            status: VaultSectionStatus::NoPermission,
            source: None,
            checked_at_ms: None,
            rows: Vec::new(),
        }
    }

    fn allowed(checked_at_ms: i64, rows: Vec<VaultInstallationRowDto>) -> Self {
        Self {
            status: VaultSectionStatus::Ok,
            source: Some("installation_vault"),
            checked_at_ms: Some(checked_at_ms),
            rows,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultWorkspaceSectionDto {
    pub status: VaultSectionStatus,
    pub source: Option<&'static str>,
    pub checked_at_ms: Option<i64>,
    pub rows: Vec<VaultWorkspaceRowDto>,
}

impl VaultWorkspaceSectionDto {
    fn no_permission() -> Self {
        Self {
            status: VaultSectionStatus::NoPermission,
            source: None,
            checked_at_ms: None,
            rows: Vec::new(),
        }
    }

    fn allowed(checked_at_ms: i64, rows: Vec<VaultWorkspaceRowDto>) -> Self {
        Self {
            status: VaultSectionStatus::Ok,
            source: Some("workspace_vault"),
            checked_at_ms: Some(checked_at_ms),
            rows,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPersonalSectionDto {
    pub status: VaultSectionStatus,
    pub source: Option<&'static str>,
    pub checked_at_ms: Option<i64>,
    pub rows: Vec<VaultPersonalRowDto>,
}

impl VaultPersonalSectionDto {
    fn allowed(checked_at_ms: i64, rows: Vec<VaultPersonalRowDto>) -> Self {
        Self {
            status: VaultSectionStatus::Ok,
            source: Some("personal_vault"),
            checked_at_ms: Some(checked_at_ms),
            rows,
        }
    }
}

/// Generic verified-source row envelope. `status` is strictly `Ok` or `Empty`,
/// and both `source` and `checked_at_ms` are structurally non-optional so an
/// `Empty` (실제 0건) row can never be emitted without provenance and timestamp.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultMeasuredRowDto<T> {
    pub key: &'static str,
    pub scope: &'static str,
    pub status: VaultRowStatus,
    pub source: &'static str,
    pub checked_at_ms: i64,
    pub value: T,
}

impl<T> VaultMeasuredRowDto<T> {
    fn new(
        key: &'static str,
        scope: &'static str,
        is_empty: bool,
        source: &'static str,
        checked_at_ms: i64,
        value: T,
    ) -> Self {
        debug_assert!(!source.is_empty(), "measured row must name a source");
        Self {
            key,
            scope,
            status: if is_empty {
                VaultRowStatus::Empty
            } else {
                VaultRowStatus::Ok
            },
            source,
            checked_at_ms,
            value,
        }
    }
}

/// Row envelope for slices whose backing ledger does not exist yet (`no_data`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultNoDataRowDto {
    pub key: &'static str,
    pub scope: &'static str,
    pub status: VaultRowStatus,
    pub source: Option<&'static str>,
    pub checked_at_ms: Option<i64>,
    pub value: Option<serde_json::Value>,
}

impl VaultNoDataRowDto {
    fn new(key: &'static str, scope: &'static str) -> Self {
        Self {
            key,
            scope,
            status: VaultRowStatus::NoData,
            source: None,
            checked_at_ms: None,
            value: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum VaultInstallationRowDto {
    ServerTeamKeys(VaultMeasuredRowDto<VaultServerTeamKeysValue>),
    EnvelopeFormats(VaultMeasuredRowDto<VaultEnvelopeFormatsValue>),
    NoData(VaultNoDataRowDto),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum VaultWorkspaceRowDto {
    VisibleTeamKeys(VaultMeasuredRowDto<VaultWorkspaceVisibleTeamKeysValue>),
    LegacyAssignedKeys(VaultMeasuredRowDto<VaultWorkspaceLegacyAssignedKeysValue>),
    NoData(VaultNoDataRowDto),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum VaultPersonalRowDto {
    AssignedKeys(VaultMeasuredRowDto<VaultPersonalAssignedKeysValue>),
    NoData(VaultNoDataRowDto),
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultServerTeamKeysValue {
    pub primary_count: usize,
    pub backup_count: usize,
    pub enabled_backup_count: usize,
    pub disabled_backup_count: usize,
    pub items: Vec<VaultInstallationTeamKeyItemDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultInstallationTeamKeyItemDto {
    pub key_ref: String,
    pub role: &'static str,
    pub position: i32,
    pub source: &'static str,
    pub endpoint_label: String,
    pub mode: String,
    pub enabled: bool,
    pub state: &'static str,
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultEnvelopeFormatsValue {
    pub total_sealed: usize,
    pub legacy_v1: usize,
    pub envelope_v2: usize,
    pub unknown_format: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultWorkspaceVisibleTeamKeysValue {
    pub total_count: usize,
    pub items: Vec<VaultWorkspaceTeamKeyItemDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultWorkspaceTeamKeyItemDto {
    pub key_ref: String,
    pub origin: &'static str,
    pub role: &'static str,
    pub endpoint_label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultWorkspaceLegacyAssignedKeysValue {
    pub active_count: usize,
    pub revoked_count: usize,
    pub items: Vec<VaultWorkspaceLegacyAssignedKeyItemDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultWorkspaceLegacyAssignedKeyItemDto {
    pub key_ref: String,
    pub owner_member_id: String,
    pub format: String,
    pub endpoint_label: String,
    pub assignment_status: &'static str,
    pub issued_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPersonalAssignedKeysValue {
    pub active_count: usize,
    pub revoked_count: usize,
    pub items: Vec<VaultPersonalAssignedKeyItemDto>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VaultPersonalAssignedKeyItemDto {
    pub key_ref: String,
    pub origin: &'static str,
    pub format: String,
    pub endpoint_label: String,
    pub alias: Option<String>,
    pub billing_account: Option<String>,
    pub status: &'static str,
    pub issued_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
    /// Always `None` (`null`) until actual per-key usage tracking lands.
    /// Never populated from `issued_at_ms` (ADR-0228 D5).
    pub last_used_at_ms: Option<i64>,
    pub checked_at_ms: i64,
}

/// Orthogonal role capabilities computed from the caller's server-verified
/// workspace membership, token scope, and operator email allow-list.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultViewerCapabilities {
    pub workspace_role: WorkspaceRole,
    pub is_installation_operator: bool,
    pub is_workspace_admin: bool,
}

/// Pure role decision (ADR-0228 D5 · ADR-0229 D1-1 · D2).
///
/// * `is_workspace_admin` depends strictly on the caller's role in THIS
///   workspace (`Owner` or `Admin`), never on `platform:read`.
/// * `is_installation_operator` requires an active non-guest member carrying
///   `platform:read`, OR an owner/admin whose verified email is listed in
///   `PLATFORM_ADMIN_EMAILS`.
pub fn resolve_viewer_capabilities(
    workspace_role: WorkspaceRole,
    has_platform_read: bool,
    verified_email: Option<&str>,
    platform_admin_emails: &[String],
) -> VaultViewerCapabilities {
    let is_workspace_admin = workspace_role.is_admin();
    let is_installation_operator = if workspace_role == WorkspaceRole::Guest {
        false
    } else if has_platform_read {
        true
    } else if is_workspace_admin {
        verified_email.is_some_and(|email| platform_admin_emails.iter().any(|item| item == email))
    } else {
        false
    };
    VaultViewerCapabilities {
        workspace_role,
        is_installation_operator,
        is_workspace_admin,
    }
}

/// Installation-scope authority paired with its verified DB snapshot (#6517, #6562).
///
/// Couples installation-operator permission and a DB-backed [`InstallationVaultTeamKeys`]
/// snapshot into one sum type so "authorized operator with missing or fabricated-empty
/// data" is unrepresentable at compile time and can never degrade into a fabricated
/// `status: "empty"` (verified 0) row.
///
/// Structural guarantees & pinned rustc error codes (`text` illustrations rather than
/// `compile_fail` doc fences because PR CI runs `cargo nextest` without `--doc` — enforced
/// by `scripts/tests/pr_ci_rust_external_inputs.py` — and stable `rustdoc` ignores the
/// `E0xxx` error code in `compile_fail,E0xxx`; see `#6570` `card_suggest.rs`):
///
/// ```text
/// use momo_server::routes::vault_status::InstallationScopeInput;
/// use momo_settings::InstallationVaultTeamKeys;
///
/// // 1. Missing `team_keys` for an allowed installation scope fails with `E0063`:
/// let _missing = InstallationScopeInput::Allowed {};
///
/// // 2. Fabricating an unmeasured empty snapshot via `Default` fails with `E0599`:
/// let _default = InstallationVaultTeamKeys::default();
///
/// // 3. Forging a struct literal outside `momo-settings` fails with `E0451` (private fields):
/// let _forged = InstallationVaultTeamKeys { primary: None, backups: Vec::new() };
///
/// // 4. Test-only constructors do not exist in production builds (`E0599`):
/// let _test_only = InstallationVaultTeamKeys::from_parts_for_test(None, Vec::new());
/// ```
#[derive(Debug, Clone, Copy)]
pub enum InstallationScopeInput<'a> {
    NoPermission,
    Allowed {
        team_keys: &'a InstallationVaultTeamKeys,
    },
}

/// Workspace-scope authority paired with its verified DB snapshots (#6517, #6562).
///
/// Couples workspace-admin permission with both DB-backed snapshots
/// (`server_team_keys: &WorkspaceServerTeamKeys` and
/// `legacy_keys: &WorkspaceLegacyAssignedKeys`) into one sum type so "authorized
/// workspace admin with missing or fabricated-empty data" is unrepresentable at compile
/// time and can never degrade into a fabricated `status: "empty"` (verified 0) row.
///
/// Structural guarantees & pinned rustc error codes (`text` illustrations; see
/// [`InstallationScopeInput`] for why executable `compile_fail` fences are not used):
///
/// ```text
/// use momo_server::routes::vault_status::WorkspaceScopeInput;
/// use momo_settings::{WorkspaceLegacyAssignedKeys, WorkspaceServerTeamKeys};
///
/// // 1. Fabricating unmeasured empty snapshots via `Default` fails with `E0599`:
/// let _default_srv = WorkspaceServerTeamKeys::default();
/// let _default_leg = WorkspaceLegacyAssignedKeys::default();
///
/// // 2. Forging struct literals outside `momo-settings` fails with `E0451` (private fields):
/// let _forged_srv = WorkspaceServerTeamKeys { primary: None, enabled_backups: Vec::new() };
/// let _forged_leg = WorkspaceLegacyAssignedKeys { items: Vec::new() };
///
/// // 3. Omitting `legacy_keys` for an allowed workspace scope fails with `E0063`:
/// fn missing_field<'a>(srv: &'a WorkspaceServerTeamKeys) -> WorkspaceScopeInput<'a> {
///     WorkspaceScopeInput::Allowed { server_team_keys: srv }
/// }
/// ```
#[derive(Debug, Clone, Copy)]
pub enum WorkspaceScopeInput<'a> {
    NoPermission,
    Allowed {
        server_team_keys: &'a WorkspaceServerTeamKeys,
        legacy_keys: &'a WorkspaceLegacyAssignedKeys,
    },
}

impl VaultViewerCapabilities {
    /// Gate installation data through the resolved installation-operator capability.
    ///
    /// Unauthorized callers always receive [`InstallationScopeInput::NoPermission`];
    /// authorized callers must supply the verified snapshot at compile time.
    pub fn installation_scope<'a>(
        &self,
        team_keys: &'a InstallationVaultTeamKeys,
    ) -> InstallationScopeInput<'a> {
        if self.is_installation_operator {
            InstallationScopeInput::Allowed { team_keys }
        } else {
            InstallationScopeInput::NoPermission
        }
    }

    /// Gate workspace data through the resolved workspace-admin capability.
    ///
    /// Unauthorized callers always receive [`WorkspaceScopeInput::NoPermission`];
    /// authorized callers must supply both verified snapshots at compile time.
    pub fn workspace_scope<'a>(
        &self,
        server_team_keys: &'a WorkspaceServerTeamKeys,
        legacy_keys: &'a WorkspaceLegacyAssignedKeys,
    ) -> WorkspaceScopeInput<'a> {
        if self.is_workspace_admin {
            WorkspaceScopeInput::Allowed {
                server_team_keys,
                legacy_keys,
            }
        } else {
            WorkspaceScopeInput::NoPermission
        }
    }
}

/// Snapshot passed to the pure projection [`build_vault_status`].
///
/// Authority and DB-backed snapshots are paired inside [`InstallationScopeInput`],
/// [`WorkspaceScopeInput`], and [`SelfLegacyAssignedKeys`], eliminating both the
/// "authorized but data missing" and "unmeasured empty default" states at compile time.
pub struct VaultStatusInput<'a> {
    pub workspace_id: Uuid,
    pub viewer_member_id: Uuid,
    pub workspace_role: WorkspaceRole,
    pub observed_at_ms: i64,
    pub env_provider: &'a ProviderConfig,
    pub installation: InstallationScopeInput<'a>,
    pub workspace: WorkspaceScopeInput<'a>,
    pub self_legacy_keys: &'a SelfLegacyAssignedKeys,
}

fn workspace_role_label(role: WorkspaceRole) -> &'static str {
    match role {
        WorkspaceRole::Owner => "owner",
        WorkspaceRole::Admin => "admin",
        WorkspaceRole::Member => "member",
        WorkspaceRole::Guest => "guest",
    }
}

fn db_key_state(envelope_format: EnvelopeFormatKind, enabled: bool, mode: &str) -> &'static str {
    if envelope_format == EnvelopeFormatKind::Unknown {
        "unreadable_envelope"
    } else if !enabled {
        "disabled"
    } else if mode != ProviderMode::ExternalHermes.as_str() {
        "mock"
    } else {
        "configured"
    }
}

fn env_primary_is_usable(env_provider: &ProviderConfig) -> bool {
    env_provider.key_configured() && !env_provider.base_url.trim().is_empty()
}

fn build_installation_section(
    observed_at_ms: i64,
    env_provider: &ProviderConfig,
    installation_team_keys: &InstallationVaultTeamKeys,
) -> VaultInstallationSectionDto {
    let mut items = Vec::new();
    let mut primary_count = 0usize;
    let mut total_sealed = 0usize;
    let mut legacy_v1 = 0usize;
    let mut envelope_v2 = 0usize;
    let mut unknown_format = 0usize;

    if let Some(primary) = installation_team_keys.primary() {
        primary_count = 1;
        total_sealed += 1;
        match primary.envelope_format {
            EnvelopeFormatKind::LegacyV1 => legacy_v1 += 1,
            EnvelopeFormatKind::EnvelopeV2 => envelope_v2 += 1,
            EnvelopeFormatKind::Unknown => unknown_format += 1,
        }
        items.push(VaultInstallationTeamKeyItemDto {
            key_ref: "installation:primary:db".to_string(),
            role: "primary",
            position: 0,
            source: "provider_link",
            endpoint_label: primary.endpoint_label.clone(),
            mode: primary.mode.clone(),
            enabled: true,
            state: db_key_state(primary.envelope_format, true, &primary.mode),
            updated_at_ms: Some(primary.updated_at_ms),
        });
    } else if env_primary_is_usable(env_provider) {
        primary_count = 1;
        items.push(VaultInstallationTeamKeyItemDto {
            key_ref: "installation:primary:env".to_string(),
            role: "primary",
            position: 0,
            source: "environment",
            endpoint_label: redacted_endpoint_label(&env_provider.base_url),
            mode: env_provider.mode.as_str().to_string(),
            enabled: true,
            state: if env_provider.mode == ProviderMode::ExternalHermes {
                "configured"
            } else {
                "mock"
            },
            updated_at_ms: None,
        });
    }

    let mut enabled_backup_count = 0usize;
    let mut disabled_backup_count = 0usize;
    for backup in installation_team_keys.backups() {
        total_sealed += 1;
        match backup.envelope_format {
            EnvelopeFormatKind::LegacyV1 => legacy_v1 += 1,
            EnvelopeFormatKind::EnvelopeV2 => envelope_v2 += 1,
            EnvelopeFormatKind::Unknown => unknown_format += 1,
        }
        if backup.enabled {
            enabled_backup_count += 1;
        } else {
            disabled_backup_count += 1;
        }
        items.push(VaultInstallationTeamKeyItemDto {
            key_ref: format!("installation:backup:{}", backup.id),
            role: "backup",
            position: backup.position,
            source: "provider_link_chain",
            endpoint_label: backup.endpoint_label.clone(),
            mode: backup.mode.clone(),
            enabled: backup.enabled,
            state: db_key_state(backup.envelope_format, backup.enabled, &backup.mode),
            updated_at_ms: Some(backup.updated_at_ms),
        });
    }

    let backup_count = installation_team_keys.backups().len();
    let team_keys_row = VaultInstallationRowDto::ServerTeamKeys(VaultMeasuredRowDto::new(
        ROW_INSTALLATION_SERVER_TEAM_KEYS,
        "installation",
        items.is_empty(),
        "provider_link,provider_link_chain,environment",
        observed_at_ms,
        VaultServerTeamKeysValue {
            primary_count,
            backup_count,
            enabled_backup_count,
            disabled_backup_count,
            items,
        },
    ));

    let envelope_formats_row = VaultInstallationRowDto::EnvelopeFormats(VaultMeasuredRowDto::new(
        ROW_INSTALLATION_ENVELOPE_FORMATS,
        "installation",
        total_sealed == 0,
        "provider_link,provider_link_chain",
        observed_at_ms,
        VaultEnvelopeFormatsValue {
            total_sealed,
            legacy_v1,
            envelope_v2,
            unknown_format,
        },
    ));

    let rows = vec![
        team_keys_row,
        envelope_formats_row,
        VaultInstallationRowDto::NoData(VaultNoDataRowDto::new(
            ROW_INSTALLATION_KEY_GENERATIONS,
            "installation",
        )),
        VaultInstallationRowDto::NoData(VaultNoDataRowDto::new(
            ROW_INSTALLATION_RESEAL_STATUS,
            "installation",
        )),
        VaultInstallationRowDto::NoData(VaultNoDataRowDto::new(
            ROW_INSTALLATION_LAST_INSPECTION_AND_RESTORE,
            "installation",
        )),
    ];

    VaultInstallationSectionDto::allowed(observed_at_ms, rows)
}

fn build_workspace_section(
    observed_at_ms: i64,
    env_provider: &ProviderConfig,
    workspace_server_team_keys: &WorkspaceServerTeamKeys,
    workspace_legacy_keys: &WorkspaceLegacyAssignedKeys,
) -> VaultWorkspaceSectionDto {
    let mut visible_items = Vec::new();
    if let Some(primary) = workspace_server_team_keys.primary() {
        visible_items.push(VaultWorkspaceTeamKeyItemDto {
            key_ref: "server_config:primary".to_string(),
            origin: "server_config",
            role: "primary",
            endpoint_label: primary.endpoint_label.clone(),
        });
    } else if env_primary_is_usable(env_provider) {
        visible_items.push(VaultWorkspaceTeamKeyItemDto {
            key_ref: "server_config:primary".to_string(),
            origin: "server_config",
            role: "primary",
            endpoint_label: redacted_endpoint_label(&env_provider.base_url),
        });
    }

    for backup in workspace_server_team_keys.enabled_backups() {
        visible_items.push(VaultWorkspaceTeamKeyItemDto {
            key_ref: format!("server_config:backup:{}", backup.id),
            origin: "server_config",
            role: "backup",
            endpoint_label: backup.endpoint_label.clone(),
        });
    }

    let visible_total = visible_items.len();
    let visible_team_keys_row = VaultWorkspaceRowDto::VisibleTeamKeys(VaultMeasuredRowDto::new(
        ROW_WORKSPACE_VISIBLE_TEAM_KEYS,
        "workspace",
        visible_total == 0,
        "server_team_key_catalog",
        observed_at_ms,
        VaultWorkspaceVisibleTeamKeysValue {
            total_count: visible_total,
            items: visible_items,
        },
    ));

    let mut active_count = 0usize;
    let mut revoked_count = 0usize;
    let legacy_items: Vec<VaultWorkspaceLegacyAssignedKeyItemDto> = workspace_legacy_keys
        .items()
        .iter()
        .map(|row| {
            let assignment_status = if row.revoked_at_ms.is_some() {
                revoked_count += 1;
                "revoked"
            } else {
                active_count += 1;
                "active"
            };
            VaultWorkspaceLegacyAssignedKeyItemDto {
                key_ref: format!("legacy_personal:{}", row.id),
                owner_member_id: row.owner_member_id.to_string(),
                format: row.format.clone(),
                endpoint_label: row.endpoint_label.clone(),
                assignment_status,
                issued_at_ms: row.issued_at_ms,
                revoked_at_ms: row.revoked_at_ms,
            }
        })
        .collect();

    let legacy_assigned_row = VaultWorkspaceRowDto::LegacyAssignedKeys(VaultMeasuredRowDto::new(
        ROW_WORKSPACE_LEGACY_ASSIGNED_KEYS,
        "workspace",
        legacy_items.is_empty(),
        "personal_provider_link",
        observed_at_ms,
        VaultWorkspaceLegacyAssignedKeysValue {
            active_count,
            revoked_count,
            items: legacy_items,
        },
    ));

    let rows = vec![
        visible_team_keys_row,
        legacy_assigned_row,
        VaultWorkspaceRowDto::NoData(VaultNoDataRowDto::new(
            ROW_WORKSPACE_OWNED_TEAM_KEYS,
            "workspace",
        )),
        VaultWorkspaceRowDto::NoData(VaultNoDataRowDto::new(
            ROW_WORKSPACE_KEY_ISSUANCE,
            "workspace",
        )),
        VaultWorkspaceRowDto::NoData(VaultNoDataRowDto::new(
            ROW_WORKSPACE_DIRECT_PERSONAL_KEY_SUSPENSIONS,
            "workspace",
        )),
    ];

    VaultWorkspaceSectionDto::allowed(observed_at_ms, rows)
}

fn build_personal_section(
    observed_at_ms: i64,
    self_legacy_keys: &SelfLegacyAssignedKeys,
) -> VaultPersonalSectionDto {
    let mut active_count = 0usize;
    let mut revoked_count = 0usize;
    let items: Vec<VaultPersonalAssignedKeyItemDto> = self_legacy_keys
        .items()
        .iter()
        .map(|row| {
            let status = if row.revoked_at_ms.is_some() {
                revoked_count += 1;
                "revoked"
            } else {
                active_count += 1;
                "active"
            };
            VaultPersonalAssignedKeyItemDto {
                key_ref: format!("legacy_personal:{}", row.id),
                origin: "organization_assigned",
                format: row.format.clone(),
                endpoint_label: row.endpoint_label.clone(),
                alias: row.alias.clone(),
                billing_account: None,
                status,
                issued_at_ms: row.issued_at_ms,
                revoked_at_ms: row.revoked_at_ms,
                // Never copy issued_at_ms into last_used_at_ms (ADR-0228 D5).
                last_used_at_ms: None,
                checked_at_ms: observed_at_ms,
            }
        })
        .collect();

    let assigned_keys_row = VaultPersonalRowDto::AssignedKeys(VaultMeasuredRowDto::new(
        ROW_PERSONAL_ASSIGNED_KEYS,
        "personal",
        items.is_empty(),
        "personal_provider_link",
        observed_at_ms,
        VaultPersonalAssignedKeysValue {
            active_count,
            revoked_count,
            items,
        },
    ));

    let rows = vec![
        assigned_keys_row,
        VaultPersonalRowDto::NoData(VaultNoDataRowDto::new(ROW_PERSONAL_DIRECT_KEYS, "personal")),
        VaultPersonalRowDto::NoData(VaultNoDataRowDto::new(
            ROW_PERSONAL_APP_CONNECTIONS,
            "personal",
        )),
    ];

    VaultPersonalSectionDto::allowed(observed_at_ms, rows)
}

/// Pure role-scoped vault projection.
///
/// Because [`InstallationScopeInput`] and [`WorkspaceScopeInput`] pair authority
/// with verified backing snapshots in one enum, there is no fallback branch that
/// can turn missing data into a fabricated `status: "empty"` (verified 0) row,
/// and `viewer.is_installation_operator` / `viewer.is_workspace_admin` stay
/// structurally consistent with the emitted sections.
pub fn build_vault_status(input: VaultStatusInput<'_>) -> VaultStatusResponse {
    let (is_installation_operator, installation) = match input.installation {
        InstallationScopeInput::Allowed { team_keys } => (
            true,
            build_installation_section(input.observed_at_ms, input.env_provider, team_keys),
        ),
        InstallationScopeInput::NoPermission => {
            (false, VaultInstallationSectionDto::no_permission())
        }
    };

    let (is_workspace_admin, workspace) = match input.workspace {
        WorkspaceScopeInput::Allowed {
            server_team_keys,
            legacy_keys,
        } => (
            true,
            build_workspace_section(
                input.observed_at_ms,
                input.env_provider,
                server_team_keys,
                legacy_keys,
            ),
        ),
        WorkspaceScopeInput::NoPermission => (false, VaultWorkspaceSectionDto::no_permission()),
    };

    let personal = build_personal_section(input.observed_at_ms, input.self_legacy_keys);

    VaultStatusResponse {
        schema: VAULT_STATUS_SCHEMA,
        workspace_id: input.workspace_id.to_string(),
        observed_at_ms: input.observed_at_ms,
        viewer: VaultViewerDto {
            member_id: input.viewer_member_id.to_string(),
            workspace_role: workspace_role_label(input.workspace_role),
            is_installation_operator,
            is_workspace_admin,
        },
        sections: VaultSectionsDto {
            installation,
            workspace,
            personal,
        },
    }
}

enum TenantVaultScope {
    /// Regular member or guest: neither installation operator nor workspace admin.
    PersonalOnly,
    /// Pure installation operator (`platform:read` non-guest member, not workspace admin).
    InstallationOperatorOnly,
    /// Workspace owner/admin without installation-operator scope.
    /// Reads server-configured team key references inside the plain `READ ONLY` tenant tx
    /// via `momo_vault_private.workspace_visible_server_team_keys()` — never opens an
    /// `app.provider_link_admin` transaction.
    WorkspaceAdminOnly {
        server_team_keys: WorkspaceServerTeamKeys,
        legacy_keys: WorkspaceLegacyAssignedKeys,
    },
    /// Caller holds both installation-operator and workspace-admin scopes.
    InstallationAndWorkspaceAdmin {
        legacy_keys: WorkspaceLegacyAssignedKeys,
    },
}

struct TenantVaultSnapshot {
    workspace_role: WorkspaceRole,
    scope: TenantVaultScope,
    self_legacy_keys: SelfLegacyAssignedKeys,
}

/// Single site in this module that opens [`with_provider_link_admin_readonly_tx`].
/// Called ONLY for installation-operator callers (`InstallationOperatorOnly` and
/// `InstallationAndWorkspaceAdmin`); workspace-admin-only callers never reach here.
async fn read_installation_snapshot(
    pool: &PgPool,
    workspace_id: Uuid,
) -> Result<InstallationVaultTeamKeys, ApiError> {
    with_provider_link_admin_readonly_tx(pool, workspace_id, |conn| {
        Box::pin(async move { read_installation_vault_team_keys_in_tx(conn).await })
    })
    .await
    .map_err(|error| ApiError::internal("vault_status.read_installation", error))
}

/// Encode a [`VaultStatusResponse`] with `Cache-Control: no-store` and `Pragma: no-cache`
/// (#6517, inheriting [`crate::routes::webhooks::no_store`]).
fn vault_status_http_response(response: VaultStatusResponse) -> Response {
    no_store(Json(response).into_response())
}

/// `GET /v1/workspaces/{ws}/vault/status` — role-scoped read-only vault status.
pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Response, ApiError> {
    require_human(&principal, "human member required")?;
    if full.is_none() {
        return Err(ApiError::forbidden("full human app session required"));
    }
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;
    let has_platform_read = has_platform_read_scope(&principal);
    let operator_emails = state.settings.platform_admin_emails.clone();

    let tenant_outcome: DbRejectable<TenantVaultSnapshot> = with_tenant_tx_prelude(
        &state.pool,
        workspace_id,
        |conn| {
            Box::pin(async move {
                momo_db::sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY")
                    .execute(&mut *conn)
                    .await
                    .map_err(DbError::from)?;
                Ok(())
            })
        },
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let Some(role) = active_workspace_role(conn, workspace_id, actor).await? else {
                    return Ok(Err(ApiError::forbidden("active workspace member required")));
                };
                let verified_email = if !has_platform_read && role.is_admin() {
                    verified_operator_email(conn, workspace_id, actor).await?
                } else {
                    None
                };
                let capabilities = resolve_viewer_capabilities(
                    role,
                    has_platform_read,
                    verified_email.as_deref(),
                    &operator_emails,
                );
                let scope = match (
                    capabilities.is_installation_operator,
                    capabilities.is_workspace_admin,
                ) {
                    (false, false) => TenantVaultScope::PersonalOnly,
                    (true, false) => TenantVaultScope::InstallationOperatorOnly,
                    (false, true) => {
                        let server_team_keys =
                            read_workspace_visible_server_team_keys_in_tx(conn).await?;
                        let legacy_keys =
                            read_workspace_legacy_assigned_keys_in_tx(conn, workspace_id).await?;
                        TenantVaultScope::WorkspaceAdminOnly {
                            server_team_keys,
                            legacy_keys,
                        }
                    }
                    (true, true) => {
                        let legacy_keys =
                            read_workspace_legacy_assigned_keys_in_tx(conn, workspace_id).await?;
                        TenantVaultScope::InstallationAndWorkspaceAdmin { legacy_keys }
                    }
                };
                let self_legacy_keys =
                    read_self_legacy_assigned_keys_in_tx(conn, workspace_id, actor).await?;
                Ok(Ok(TenantVaultSnapshot {
                    workspace_role: capabilities.workspace_role,
                    scope,
                    self_legacy_keys,
                }))
            })
        },
    )
    .await;

    let tenant = settle_db("vault_status.read_tenant", tenant_outcome)?;
    let env_provider = &state.settings.env_provider;
    // Status describes recorded configuration only. Worker readiness is not measured here.

    let response = match tenant.scope {
        TenantVaultScope::PersonalOnly => build_vault_status(VaultStatusInput {
            workspace_id,
            viewer_member_id: actor,
            workspace_role: tenant.workspace_role,
            observed_at_ms: epoch_ms(Utc::now()),
            env_provider,
            installation: InstallationScopeInput::NoPermission,
            workspace: WorkspaceScopeInput::NoPermission,
            self_legacy_keys: &tenant.self_legacy_keys,
        }),
        TenantVaultScope::WorkspaceAdminOnly {
            server_team_keys,
            legacy_keys,
        } => build_vault_status(VaultStatusInput {
            workspace_id,
            viewer_member_id: actor,
            workspace_role: tenant.workspace_role,
            observed_at_ms: epoch_ms(Utc::now()),
            env_provider,
            installation: InstallationScopeInput::NoPermission,
            workspace: WorkspaceScopeInput::Allowed {
                server_team_keys: &server_team_keys,
                legacy_keys: &legacy_keys,
            },
            self_legacy_keys: &tenant.self_legacy_keys,
        }),
        TenantVaultScope::InstallationOperatorOnly => {
            let inst = read_installation_snapshot(&state.pool, workspace_id).await?;
            build_vault_status(VaultStatusInput {
                workspace_id,
                viewer_member_id: actor,
                workspace_role: tenant.workspace_role,
                observed_at_ms: epoch_ms(Utc::now()),
                env_provider,
                installation: InstallationScopeInput::Allowed { team_keys: &inst },
                workspace: WorkspaceScopeInput::NoPermission,
                self_legacy_keys: &tenant.self_legacy_keys,
            })
        }
        TenantVaultScope::InstallationAndWorkspaceAdmin { legacy_keys } => {
            let inst = read_installation_snapshot(&state.pool, workspace_id).await?;
            let ws_server = WorkspaceServerTeamKeys::from_installation(&inst);
            build_vault_status(VaultStatusInput {
                workspace_id,
                viewer_member_id: actor,
                workspace_role: tenant.workspace_role,
                observed_at_ms: epoch_ms(Utc::now()),
                env_provider,
                installation: InstallationScopeInput::Allowed { team_keys: &inst },
                workspace: WorkspaceScopeInput::Allowed {
                    server_team_keys: &ws_server,
                    legacy_keys: &legacy_keys,
                },
                self_legacy_keys: &tenant.self_legacy_keys,
            })
        }
    };

    Ok(vault_status_http_response(response))
}

#[cfg(test)]
mod tests {
    use std::io;
    use std::sync::{Arc, Mutex};

    use axum::http::header;
    use momo_settings::{
        key_fingerprint, seal_bearer, thread_open_bearer_call_count, InstallationBackupKeyMeta,
        InstallationPrimaryKeyMeta, SelfLegacyAssignedKeyMeta, WorkspaceLegacyAssignedKeyMeta,
        WorkspaceServerBackupMeta, WorkspaceServerPrimaryMeta,
    };
    use serde_json::Value;
    use tracing_subscriber::fmt::MakeWriter;

    use super::*;

    const SENTINEL_ENV_KEY: &str = "sk-live-env-sentinel-secret-99887766";
    const SENTINEL_PRIMARY_KEY: &str = "sk-live-primary-sentinel-secret-11223344";
    const SENTINEL_PERSONAL_KEY: &str = "sk-live-personal-sentinel-secret-55667788";
    const SENTINEL_MASTER_KEY: &str = "vault-status-test-master-secret-key-0001";
    const BOB_SECRET_ALIAS: &str = "bob-private-billing-alias-9182";
    const ALICE_SECRET_ALIAS: &str = "alice-private-key-alias-4455";
    const WS2_ENDPOINT_MARKER: &str = "ws2-isolated.example.test";

    #[derive(Clone)]
    struct BufferWriter(Arc<Mutex<Vec<u8>>>);

    struct GuardWriter(Arc<Mutex<Vec<u8>>>);

    impl io::Write for GuardWriter {
        fn write(&mut self, buf: &[u8]) -> io::Result<usize> {
            self.0.lock().expect("log lock").extend_from_slice(buf);
            Ok(buf.len())
        }

        fn flush(&mut self) -> io::Result<()> {
            Ok(())
        }
    }

    impl<'a> MakeWriter<'a> for BufferWriter {
        type Writer = GuardWriter;

        fn make_writer(&'a self) -> Self::Writer {
            GuardWriter(self.0.clone())
        }
    }

    struct Fixture {
        ws1: Uuid,
        operator_id: Uuid,
        admin_id: Uuid,
        alice_id: Uuid,
        bob_id: Uuid,
        env_provider: ProviderConfig,
        installation_keys: InstallationVaultTeamKeys,
        ws1_server_keys: WorkspaceServerTeamKeys,
        ws1_legacy_keys: WorkspaceLegacyAssignedKeys,
        alice_self_keys: SelfLegacyAssignedKeys,
        bob_self_keys: SelfLegacyAssignedKeys,
        empty_self_keys: SelfLegacyAssignedKeys,
        personal_fingerprint: String,
    }

    fn populated_fixture() -> Fixture {
        let ws1 = Uuid::from_u128(0x1001);
        let operator_id = Uuid::from_u128(0x2001);
        let admin_id = Uuid::from_u128(0x2002);
        let alice_id = Uuid::from_u128(0x2003);
        let bob_id = Uuid::from_u128(0x2004);
        let backup_enabled_id = Uuid::from_u128(0x3001);
        let backup_disabled_id = Uuid::from_u128(0x3002);
        let alice_key_id = Uuid::from_u128(0x4001);
        let bob_key_id = Uuid::from_u128(0x4002);

        // Seal real boxes to prove we never open them and never leak bytes/fingerprints.
        let _sealed_primary =
            seal_bearer(SENTINEL_PRIMARY_KEY, SENTINEL_MASTER_KEY).expect("seal primary");
        let _sealed_personal =
            seal_bearer(SENTINEL_PERSONAL_KEY, SENTINEL_MASTER_KEY).expect("seal personal");
        let personal_fingerprint = key_fingerprint(SENTINEL_PERSONAL_KEY, SENTINEL_MASTER_KEY);

        let installation_keys = InstallationVaultTeamKeys::from_parts_for_test(
            Some(InstallationPrimaryKeyMeta {
                endpoint_label: "api.openai.com".into(),
                mode: "external-hermes".into(),
                envelope_format: EnvelopeFormatKind::LegacyV1,
                updated_at_ms: 1_765_000_000_100,
            }),
            vec![
                InstallationBackupKeyMeta {
                    id: backup_enabled_id,
                    position: 1,
                    endpoint_label: "api.anthropic.com".into(),
                    mode: "external-hermes".into(),
                    enabled: true,
                    envelope_format: EnvelopeFormatKind::LegacyV1,
                    updated_at_ms: 1_765_000_000_200,
                },
                InstallationBackupKeyMeta {
                    id: backup_disabled_id,
                    position: 2,
                    endpoint_label: "parked-backup.example.test".into(),
                    mode: "external-hermes".into(),
                    enabled: false,
                    envelope_format: EnvelopeFormatKind::Unknown,
                    updated_at_ms: 1_765_000_000_300,
                },
            ],
        );
        let ws1_server_keys = WorkspaceServerTeamKeys::from_installation(&installation_keys);

        let ws1_legacy_keys = WorkspaceLegacyAssignedKeys::from_rows_for_test(vec![
            WorkspaceLegacyAssignedKeyMeta {
                id: alice_key_id,
                owner_member_id: alice_id,
                format: "openai".into(),
                endpoint_label: "api.openai.com".into(),
                issued_at_ms: 1_765_000_000_400,
                revoked_at_ms: None,
            },
            WorkspaceLegacyAssignedKeyMeta {
                id: bob_key_id,
                owner_member_id: bob_id,
                format: "anthropic".into(),
                endpoint_label: "api.anthropic.com".into(),
                issued_at_ms: 1_765_000_000_500,
                revoked_at_ms: Some(1_765_000_000_600),
            },
        ]);

        let alice_self_keys =
            SelfLegacyAssignedKeys::from_rows_for_test(vec![SelfLegacyAssignedKeyMeta {
                id: alice_key_id,
                format: "openai".into(),
                endpoint_label: "api.openai.com".into(),
                alias: Some(ALICE_SECRET_ALIAS.into()),
                issued_at_ms: 1_765_000_000_400,
                revoked_at_ms: None,
            }]);
        let bob_self_keys =
            SelfLegacyAssignedKeys::from_rows_for_test(vec![SelfLegacyAssignedKeyMeta {
                id: bob_key_id,
                format: "anthropic".into(),
                endpoint_label: "api.anthropic.com".into(),
                alias: Some(BOB_SECRET_ALIAS.into()),
                issued_at_ms: 1_765_000_000_500,
                revoked_at_ms: Some(1_765_000_000_600),
            }]);
        let empty_self_keys = SelfLegacyAssignedKeys::from_rows_for_test(Vec::new());

        Fixture {
            ws1,
            operator_id,
            admin_id,
            alice_id,
            bob_id,
            env_provider: ProviderConfig {
                mode: ProviderMode::ExternalHermes,
                base_url: "https://env.provider.example.test/v1".into(),
                bearer: SENTINEL_ENV_KEY.into(),
                allow_local_loopback: false,
            },
            installation_keys,
            ws1_server_keys,
            ws1_legacy_keys,
            alice_self_keys,
            bob_self_keys,
            empty_self_keys,
            personal_fingerprint,
        }
    }

    fn row_keys(section: &Value) -> Vec<String> {
        section["rows"]
            .as_array()
            .expect("rows array")
            .iter()
            .map(|row| row["key"].as_str().expect("row key").to_string())
            .collect()
    }

    fn assert_row_state_invariants(response: &Value) {
        for section_name in ["installation", "workspace", "personal"] {
            let section = &response["sections"][section_name];
            let status = section["status"].as_str().expect("section status");
            match status {
                "no_permission" => {
                    assert!(section["source"].is_null(), "{section_name}: {section}");
                    assert!(
                        section["checkedAtMs"].is_null(),
                        "{section_name}: {section}"
                    );
                    assert_eq!(
                        section["rows"].as_array().expect("rows").len(),
                        0,
                        "{section_name} with no_permission must carry 0 rows"
                    );
                }
                "ok" => {
                    assert!(
                        section["source"].as_str().is_some_and(|s| !s.is_empty()),
                        "{section_name} ok must carry source"
                    );
                    assert!(
                        section["checkedAtMs"].as_i64().is_some_and(|ts| ts > 0),
                        "{section_name} ok must carry checkedAtMs"
                    );
                }
                other => panic!("unexpected section status `{other}`"),
            }
            for row in section["rows"].as_array().expect("rows") {
                assert_eq!(
                    row["scope"].as_str(),
                    Some(section_name),
                    "row scope must match enclosing section"
                );
                match row["status"].as_str().expect("row status") {
                    "ok" | "empty" => {
                        assert!(
                            row["source"].as_str().is_some_and(|s| !s.is_empty()),
                            "ok/empty row must carry non-empty source: {row}"
                        );
                        assert!(
                            row["checkedAtMs"].as_i64().is_some_and(|ts| ts > 0),
                            "ok/empty row must carry positive checkedAtMs: {row}"
                        );
                        assert!(
                            !row["value"].is_null(),
                            "ok/empty row must carry non-null value: {row}"
                        );
                    }
                    "no_data" | "no_permission" => {
                        assert!(row["source"].is_null(), "no_data row source must be null");
                        assert!(
                            row["checkedAtMs"].is_null(),
                            "no_data row checkedAtMs must be null"
                        );
                        assert!(row["value"].is_null(), "no_data row value must be null");
                    }
                    other => panic!("unexpected row status `{other}`"),
                }
            }
        }
    }

    fn assert_no_secret_material(text: &str, fingerprint: Option<&str>) {
        for needle in [
            SENTINEL_ENV_KEY,
            SENTINEL_PRIMARY_KEY,
            SENTINEL_PERSONAL_KEY,
            SENTINEL_MASTER_KEY,
            "99887766",
            "11223344",
            "55667788",
            "7766",
            "3344",
            "7788",
            WS2_ENDPOINT_MARKER,
        ] {
            assert!(
                !text.contains(needle),
                "secret/fingerprint/cross-ws needle `{needle}` leaked"
            );
        }
        if let Some(fp) = fingerprint {
            assert!(!fp.is_empty(), "fingerprint needle must be non-empty");
            assert!(!text.contains(fp), "fingerprint needle `{fp}` leaked");
        }
    }

    #[test]
    fn role_capability_matrix_separates_operator_workspace_admin_member_and_guest() {
        let emails = vec!["ops@example.test".to_string()];

        // Pure operator: Member role + platform:read -> installation ONLY, NOT workspace admin.
        let pure_op = resolve_viewer_capabilities(WorkspaceRole::Member, true, None, &emails);
        assert!(pure_op.is_installation_operator);
        assert!(!pure_op.is_workspace_admin);

        // Listed operator + workspace Owner -> both installation AND workspace admin.
        let combined = resolve_viewer_capabilities(
            WorkspaceRole::Owner,
            false,
            Some("ops@example.test"),
            &emails,
        );
        assert!(combined.is_installation_operator);
        assert!(combined.is_workspace_admin);

        // Workspace Admin NOT on allow-list and without platform:read -> workspace ONLY.
        let pure_admin = resolve_viewer_capabilities(
            WorkspaceRole::Admin,
            false,
            Some("admin@example.test"),
            &emails,
        );
        assert!(!pure_admin.is_installation_operator);
        assert!(pure_admin.is_workspace_admin);

        // Regular Member -> neither installation nor workspace admin (even if email matches list).
        let member = resolve_viewer_capabilities(
            WorkspaceRole::Member,
            false,
            Some("ops@example.test"),
            &emails,
        );
        assert!(!member.is_installation_operator);
        assert!(!member.is_workspace_admin);

        // Guest -> NEVER installation operator and NEVER workspace admin, even with platform:read.
        let guest = resolve_viewer_capabilities(
            WorkspaceRole::Guest,
            true,
            Some("ops@example.test"),
            &emails,
        );
        assert!(!guest.is_installation_operator);
        assert!(!guest.is_workspace_admin);
    }

    /// AC1 & AC2: Compare field sets across installation operator (operator-only),
    /// workspace admin (admin-only), and regular member. Also proves that even when
    /// all snapshots are passed into [`VaultViewerCapabilities::installation_scope`] /
    /// [`VaultViewerCapabilities::workspace_scope`], unauthorized scopes collapse to
    /// `NoPermission` (0 rows).
    ///
    /// Breaks red if `installation_scope`, `workspace_scope`, or `build_vault_status`
    /// drops a permission check or exposes unauthorized fields.
    #[test]
    fn three_roles_receive_only_their_permitted_sections_and_fields() {
        let fx = populated_fixture();
        let now = 1_765_000_001_000;

        // 1. Operator ONLY (`Member` + `platform:read`): installation OK, workspace = 0 rows.
        let op_caps = resolve_viewer_capabilities(WorkspaceRole::Member, true, None, &[]);
        let op_resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: fx.ws1,
            viewer_member_id: fx.operator_id,
            workspace_role: op_caps.workspace_role,
            observed_at_ms: now,
            env_provider: &fx.env_provider,
            installation: op_caps.installation_scope(&fx.installation_keys),
            // Deliberately pass workspace snapshots through the capability gate to prove it drops them.
            workspace: op_caps.workspace_scope(&fx.ws1_server_keys, &fx.ws1_legacy_keys),
            self_legacy_keys: &fx.empty_self_keys,
        }))
        .expect("serialize operator");
        assert_row_state_invariants(&op_resp);
        assert_eq!(op_resp["sections"]["installation"]["status"], "ok");
        assert_eq!(
            row_keys(&op_resp["sections"]["installation"]),
            vec![
                ROW_INSTALLATION_SERVER_TEAM_KEYS,
                ROW_INSTALLATION_ENVELOPE_FORMATS,
                ROW_INSTALLATION_KEY_GENERATIONS,
                ROW_INSTALLATION_RESEAL_STATUS,
                ROW_INSTALLATION_LAST_INSPECTION_AND_RESTORE,
            ]
        );
        assert_eq!(op_resp["sections"]["workspace"]["status"], "no_permission");
        assert_eq!(
            op_resp["sections"]["workspace"]["rows"]
                .as_array()
                .unwrap()
                .len(),
            0,
            "operator-only caller must receive 0 workspace rows (breaks if `workspace_scope` or `build_vault_status` leaks workspace data)"
        );
        let op_text = op_resp.to_string();
        assert!(!op_text.contains(ALICE_SECRET_ALIAS));
        assert!(!op_text.contains(BOB_SECRET_ALIAS));
        assert_no_secret_material(&op_text, Some(&fx.personal_fingerprint));

        // Check installation envelope format counts: 1 primary (v1) + 1 enabled backup (v1) + 1 disabled backup (unknown)
        let env_fmt = &op_resp["sections"]["installation"]["rows"][1];
        assert_eq!(env_fmt["status"], "ok");
        assert_eq!(env_fmt["value"]["totalSealed"], 3);
        assert_eq!(env_fmt["value"]["legacyV1"], 2);
        assert_eq!(env_fmt["value"]["envelopeV2"], 0);
        assert_eq!(env_fmt["value"]["unknownFormat"], 1);

        // 2. Workspace Admin ONLY: installation = 0 rows, workspace OK, personal = own only (0 others).
        let admin_caps = resolve_viewer_capabilities(WorkspaceRole::Admin, false, None, &[]);
        let admin_resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: fx.ws1,
            viewer_member_id: fx.admin_id,
            workspace_role: admin_caps.workspace_role,
            observed_at_ms: now,
            env_provider: &fx.env_provider,
            // Deliberately pass installation snapshot through the capability gate to prove it drops it.
            installation: admin_caps.installation_scope(&fx.installation_keys),
            workspace: admin_caps.workspace_scope(&fx.ws1_server_keys, &fx.ws1_legacy_keys),
            self_legacy_keys: &fx.empty_self_keys,
        }))
        .expect("serialize admin");
        assert_row_state_invariants(&admin_resp);
        assert_eq!(
            admin_resp["sections"]["installation"]["status"],
            "no_permission"
        );
        assert_eq!(
            admin_resp["sections"]["installation"]["rows"]
                .as_array()
                .unwrap()
                .len(),
            0,
            "workspace-admin-only caller must receive 0 installation rows (breaks if `installation_scope` or `build_vault_status` leaks installation data)"
        );
        assert_eq!(admin_resp["sections"]["workspace"]["status"], "ok");
        assert_eq!(
            row_keys(&admin_resp["sections"]["workspace"]),
            vec![
                ROW_WORKSPACE_VISIBLE_TEAM_KEYS,
                ROW_WORKSPACE_LEGACY_ASSIGNED_KEYS,
                ROW_WORKSPACE_OWNED_TEAM_KEYS,
                ROW_WORKSPACE_KEY_ISSUANCE,
                ROW_WORKSPACE_DIRECT_PERSONAL_KEY_SUSPENSIONS,
            ]
        );
        // Workspace visible team keys must omit disabled backup hop and installation internals.
        let ws_team = &admin_resp["sections"]["workspace"]["rows"][0];
        assert_eq!(ws_team["value"]["totalCount"], 2);
        assert_eq!(ws_team["value"]["items"][0]["origin"], "server_config");
        assert!(ws_team["value"]["items"][0].get("mode").is_none());
        let admin_text = admin_resp.to_string();
        assert!(
            !admin_text.contains("parked-backup.example.test"),
            "disabled installation backup must not leak to workspace admin"
        );
        // Workspace legacy assigned keys show active/revoked status WITHOUT personal alias/billing/appName.
        let ws_legacy = &admin_resp["sections"]["workspace"]["rows"][1];
        assert_eq!(ws_legacy["value"]["activeCount"], 1);
        assert_eq!(ws_legacy["value"]["revokedCount"], 1);
        for item in ws_legacy["value"]["items"].as_array().unwrap() {
            assert!(item.get("alias").is_none());
            assert!(item.get("label").is_none());
            assert!(item.get("billingAccount").is_none());
            assert!(item.get("appName").is_none());
        }
        assert!(!admin_text.contains(ALICE_SECRET_ALIAS));
        assert!(!admin_text.contains(BOB_SECRET_ALIAS));
        assert_no_secret_material(&admin_text, Some(&fx.personal_fingerprint));

        // 3. Regular Member (Alice): installation = 0 rows, workspace = 0 rows, personal = Alice's own ONLY.
        let alice_caps = resolve_viewer_capabilities(WorkspaceRole::Member, false, None, &[]);
        let alice_resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: fx.ws1,
            viewer_member_id: fx.alice_id,
            workspace_role: alice_caps.workspace_role,
            observed_at_ms: now,
            env_provider: &fx.env_provider,
            installation: alice_caps.installation_scope(&fx.installation_keys),
            workspace: alice_caps.workspace_scope(&fx.ws1_server_keys, &fx.ws1_legacy_keys),
            self_legacy_keys: &fx.alice_self_keys,
        }))
        .expect("serialize member alice");
        assert_row_state_invariants(&alice_resp);
        assert_eq!(
            alice_resp["sections"]["installation"]["status"],
            "no_permission"
        );
        assert_eq!(
            alice_resp["sections"]["workspace"]["status"],
            "no_permission"
        );
        assert_eq!(alice_resp["sections"]["personal"]["status"], "ok");
        assert_eq!(
            row_keys(&alice_resp["sections"]["personal"]),
            vec![
                ROW_PERSONAL_ASSIGNED_KEYS,
                ROW_PERSONAL_DIRECT_KEYS,
                ROW_PERSONAL_APP_CONNECTIONS,
            ]
        );
        let alice_keys = &alice_resp["sections"]["personal"]["rows"][0];
        assert_eq!(alice_keys["status"], "ok");
        assert_eq!(alice_keys["value"]["activeCount"], 1);
        assert_eq!(alice_keys["value"]["revokedCount"], 0);
        let alice_item = &alice_keys["value"]["items"][0];
        assert_eq!(alice_item["alias"], ALICE_SECRET_ALIAS);
        assert_eq!(alice_item["origin"], "organization_assigned");
        assert_eq!(alice_item["status"], "active");
        assert_eq!(alice_item["checkedAtMs"], now);
        // AC3: issuedAtMs must NEVER be used as lastUsedAtMs.
        assert!(
            alice_item["lastUsedAtMs"].is_null(),
            "issuedAtMs must never be copied into lastUsedAtMs"
        );
        assert_ne!(alice_item["lastUsedAtMs"], alice_item["issuedAtMs"]);
        let alice_text = alice_resp.to_string();
        assert!(!alice_text.contains(BOB_SECRET_ALIAS));
        assert!(!alice_text.contains(&fx.bob_id.to_string()));
        assert_no_secret_material(&alice_text, Some(&fx.personal_fingerprint));

        // Bob sees his own revoked key with his own alias, never Alice's.
        let bob_resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: fx.ws1,
            viewer_member_id: fx.bob_id,
            workspace_role: WorkspaceRole::Member,
            observed_at_ms: now,
            env_provider: &fx.env_provider,
            installation: InstallationScopeInput::NoPermission,
            workspace: WorkspaceScopeInput::NoPermission,
            self_legacy_keys: &fx.bob_self_keys,
        }))
        .expect("serialize member bob");
        let bob_item = &bob_resp["sections"]["personal"]["rows"][0]["value"]["items"][0];
        assert_eq!(bob_item["alias"], BOB_SECRET_ALIAS);
        assert_eq!(bob_item["status"], "revoked");
        assert!(bob_item["lastUsedAtMs"].is_null());
        assert!(!bob_resp.to_string().contains(ALICE_SECRET_ALIAS));
    }

    /// AC3 & AC6: Distinct states for `no_data`, `no_permission`, and `empty` (real 0 count),
    /// with 0 empty rows lacking provenance/timestamp and 0 issuedAtMs reused as lastUsedAtMs.
    #[test]
    fn no_data_no_permission_and_real_zero_are_distinct_states() {
        let ws = Uuid::from_u128(0x9001);
        let member = Uuid::from_u128(0x9002);
        let now = 1_765_000_002_000;
        // Default env provider uses placeholder bearer -> key_configured() == false -> real 0 keys.
        let unconfigured_env = ProviderConfig::default();
        assert!(!unconfigured_env.key_configured());

        // Combined operator + admin on an empty installation & workspace -> real `empty` rows AND `no_data` rows.
        let empty_inst = InstallationVaultTeamKeys::from_parts_for_test(None, Vec::new());
        let empty_ws = WorkspaceServerTeamKeys::from_parts_for_test(None, Vec::new());
        let empty_ws_legacy = WorkspaceLegacyAssignedKeys::from_rows_for_test(Vec::new());
        let empty_self_legacy = SelfLegacyAssignedKeys::from_rows_for_test(Vec::new());
        let combined = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: ws,
            viewer_member_id: member,
            workspace_role: WorkspaceRole::Owner,
            observed_at_ms: now,
            env_provider: &unconfigured_env,
            installation: InstallationScopeInput::Allowed {
                team_keys: &empty_inst,
            },
            workspace: WorkspaceScopeInput::Allowed {
                server_team_keys: &empty_ws,
                legacy_keys: &empty_ws_legacy,
            },
            self_legacy_keys: &empty_self_legacy,
        }))
        .expect("serialize empty combined");
        assert_row_state_invariants(&combined);

        // Real 0 counts -> status == "empty" WITH non-null source & checkedAtMs.
        assert_eq!(
            combined["sections"]["installation"]["rows"][0]["status"],
            "empty"
        );
        assert_eq!(
            combined["sections"]["installation"]["rows"][1]["status"],
            "empty"
        );
        assert_eq!(
            combined["sections"]["workspace"]["rows"][0]["status"],
            "empty"
        );
        assert_eq!(
            combined["sections"]["workspace"]["rows"][1]["status"],
            "empty"
        );
        assert_eq!(
            combined["sections"]["personal"]["rows"][0]["status"],
            "empty"
        );

        // Future-slice rows -> status == "no_data" WITH source == null & checkedAtMs == null.
        for (section, idx) in [
            ("installation", 2),
            ("installation", 3),
            ("installation", 4),
            ("workspace", 2),
            ("workspace", 3),
            ("workspace", 4),
            ("personal", 1),
            ("personal", 2),
        ] {
            let row = &combined["sections"][section]["rows"][idx];
            assert_eq!(row["status"], "no_data", "{section}[{idx}]: {row}");
            assert!(row["source"].is_null());
            assert!(row["checkedAtMs"].is_null());
            assert!(row["value"].is_null());
        }

        // Unprivileged member sees `no_permission` on installation & workspace, distinct from both `empty` and `no_data`.
        let member_resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: ws,
            viewer_member_id: member,
            workspace_role: WorkspaceRole::Member,
            observed_at_ms: now,
            env_provider: &unconfigured_env,
            installation: InstallationScopeInput::NoPermission,
            workspace: WorkspaceScopeInput::NoPermission,
            self_legacy_keys: &empty_self_legacy,
        }))
        .expect("serialize empty member");
        assert_row_state_invariants(&member_resp);
        let perm = member_resp["sections"]["installation"]["status"]
            .as_str()
            .unwrap();
        let empty = member_resp["sections"]["personal"]["rows"][0]["status"]
            .as_str()
            .unwrap();
        let no_data = member_resp["sections"]["personal"]["rows"][1]["status"]
            .as_str()
            .unwrap();
        assert_eq!(perm, "no_permission");
        assert_eq!(empty, "empty");
        assert_eq!(no_data, "no_data");
        assert_ne!(perm, empty);
        assert_ne!(perm, no_data);
        assert_ne!(empty, no_data);
    }

    /// Runtime unit instrumentation (#6517): 100 consecutive projection reads across
    /// all three roles trigger 0 envelope decryptions (live `thread_open_bearer_call_count`
    /// counter) and 0 secret/tail/fingerprint occurrences across serialized responses and
    /// captured `tracing` logs.
    ///
    /// Note: outbound HTTP 0 and DB write 0 are not measured on the pure projection
    /// `build_vault_status` (which takes no HTTP client or DB pool); those two zero
    /// guarantees are enforced offline by [`static_source_guard_forbids_decrypt_http_and_writes_in_route`]
    /// and `momo_settings::vault_read::tests::static_sql_guard_prevents_decrypt_fingerprint_and_alias_leakage`,
    /// and measured live against PostgreSQL 18 in `vault_status_conformance_pg`.
    ///
    /// Failure map (every 0-assertion below):
    /// * `opens_after - opens_before == 0` -> red if `build_vault_status` (or any helper it calls)
    ///   invokes `momo_settings::open_bearer`.
    /// * `assert_no_secret_material(&json, ...)` -> red if `build_vault_status` emits plaintext,
    ///   masked 4-char tail, master key, or fingerprint into the response.
    /// * `assert_no_secret_material(&logs, ...)` -> red if `build_vault_status` logs plaintext,
    ///   masked 4-char tail, master key, or fingerprint via `tracing`.
    #[test]
    fn hundred_projection_reads_perform_zero_decrypts_and_zero_secret_logs() {
        let fx = populated_fixture();
        let log_buf = Arc::new(Mutex::new(Vec::<u8>::new()));
        let subscriber = tracing_subscriber::fmt()
            .with_writer(BufferWriter(log_buf.clone()))
            .with_max_level(tracing::Level::TRACE)
            .with_ansi(false)
            .finish();

        let opens_before = thread_open_bearer_call_count();
        tracing::subscriber::with_default(subscriber, || {
            for i in 0..100usize {
                let (viewer, role, inst, ws, self_leg) = match i % 3 {
                    0 => (
                        fx.operator_id,
                        WorkspaceRole::Member,
                        InstallationScopeInput::Allowed {
                            team_keys: &fx.installation_keys,
                        },
                        WorkspaceScopeInput::NoPermission,
                        &fx.empty_self_keys,
                    ),
                    1 => (
                        fx.admin_id,
                        WorkspaceRole::Admin,
                        InstallationScopeInput::NoPermission,
                        WorkspaceScopeInput::Allowed {
                            server_team_keys: &fx.ws1_server_keys,
                            legacy_keys: &fx.ws1_legacy_keys,
                        },
                        &fx.empty_self_keys,
                    ),
                    _ => (
                        fx.alice_id,
                        WorkspaceRole::Member,
                        InstallationScopeInput::NoPermission,
                        WorkspaceScopeInput::NoPermission,
                        &fx.alice_self_keys,
                    ),
                };
                let resp = build_vault_status(VaultStatusInput {
                    workspace_id: fx.ws1,
                    viewer_member_id: viewer,
                    workspace_role: role,
                    observed_at_ms: 1_765_000_003_000 + i as i64,
                    env_provider: &fx.env_provider,
                    installation: inst,
                    workspace: ws,
                    self_legacy_keys: self_leg,
                });
                let json = serde_json::to_string(&resp).expect("serialize");
                assert_no_secret_material(&json, Some(&fx.personal_fingerprint));
            }
        });
        let opens_after = thread_open_bearer_call_count();
        assert_eq!(
            opens_after - opens_before,
            0,
            "100 vault projections must perform 0 envelope decryptions (breaks if `build_vault_status` calls `open_bearer`)"
        );

        let logs = String::from_utf8_lossy(&log_buf.lock().expect("log lock")).to_string();
        assert_no_secret_material(&logs, Some(&fx.personal_fingerprint));
    }

    /// Static source guard (#6484 + #6517): enforces zero decryption, zero outbound HTTP,
    /// zero DB writes, narrowed workspace-admin DB access (no `app.provider_link_admin`),
    /// no `unwrap_or` fallback in `build_vault_status`, and `Cache-Control: no-store`.
    ///
    /// Every assertion below maps 1:1 to the production line whose mutation turns it red:
    /// * Decryption / secret symbols == 0 -> red if `vault_status.rs` production code calls any
    ///   decryptor or mentions `masked_tail` / `key_fingerprint` / `bearer_ciphertext` / `sealed_envelope`.
    /// * Outbound HTTP symbols == 0 -> red if `vault_status.rs` production code touches
    ///   `provider_probe`, `reqwest`, `TcpStream`, or `.probe(`.
    /// * DB write symbols == 0 & `REPEATABLE READ, READ ONLY` present -> red if `vault_status.rs`
    ///   opens a writable transaction, calls `write_audit`/`emit_outbox`, runs DML, or drops `READ ONLY`.
    /// * `with_provider_link_admin_readonly_tx(` count == 1 (only in `read_installation_snapshot`) and
    ///   `WorkspaceAdminOnly` arm contains 0 calls to `read_installation_snapshot` -> red if the
    ///   workspace-admin path re-introduces `app.provider_link_admin`.
    /// * `build_vault_status` contains 0 `unwrap_or` -> red if an unmeasured-zero fallback is re-added.
    /// * `no_store(` present -> red if `vault_status_http_response` stops setting `Cache-Control: no-store`.
    #[test]
    fn static_source_guard_forbids_decrypt_http_and_writes_in_route() {
        let src = include_str!("vault_status.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("production section")
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n");

        // 0 decrypt / secret / fingerprint references in route & projection code.
        for forbidden in [
            "open_bearer",
            "open_domain",
            "open_model_envelope",
            "decrypt_link",
            "decrypt_chain_entry",
            "decrypt_personal_link",
            "masked_tail",
            "key_fingerprint",
            "bearer_ciphertext",
            "sealed_envelope",
        ] {
            assert_eq!(
                src.matches(forbidden).count(),
                0,
                "vault_status.rs production code must have 0 occurrences of `{forbidden}` (breaks if route/projection touches decryption or secret columns)"
            );
        }

        // 0 outbound HTTP / provider-probe references in route & projection code.
        for forbidden_http in ["provider_probe", "reqwest", "TcpStream", ".probe("] {
            assert_eq!(
                src.matches(forbidden_http).count(),
                0,
                "vault_status.rs production code must have 0 occurrences of outbound HTTP token `{forbidden_http}` (breaks if handler dials a provider or HTTP client)"
            );
        }

        // 0 DB write primitives or direct operator-session GUC toggles (#6562 AC3)
        // in route & projection code.
        for forbidden_write in [
            "write_audit",
            "emit_outbox",
            "with_tenant_tx(",
            "with_provider_link_admin_tx(",
            "INSERT INTO",
            "UPDATE ",
            "DELETE FROM",
            // #6562 AC3: forbid setting operator session GUC directly in SQL
            // (e.g. `set_config('app.provider_link_admin', 'on', true)` or
            // `SET LOCAL app.provider_link_admin = 'on'`).
            "app.provider_link_admin",
            "set_config(",
            "SET LOCAL ",
            "SET SESSION ",
            // #6562 AC1: test-only snapshot constructors must never appear in production code.
            "for_test",
        ] {
            assert_eq!(
                src.matches(forbidden_write).count(),
                0,
                "vault_status.rs production code must have 0 occurrences of `{forbidden_write}` (breaks if handler writes DB rows, toggles operator GUC directly, or fabricates test snapshots)"
            );
        }

        assert!(
            src.contains("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY"),
            "tenant transaction must enforce READ ONLY at PostgreSQL level (breaks if prelude drops READ ONLY)"
        );

        // Exactly 1 operator readonly tx call site (inside `read_installation_snapshot`),
        // and 0 operator-GUC calls inside either workspace-admin branch:
        //   (a) inside the tenant tx `(false, true) => { ... }` branch, and
        //   (b) inside the `TenantVaultScope::WorkspaceAdminOnly` projection match arm.
        assert_eq!(
            src.matches("with_provider_link_admin_readonly_tx(").count(),
            1,
            "with_provider_link_admin_readonly_tx must appear at exactly 1 installation-operator call site (breaks if workspace-admin path re-opens operator GUC)"
        );
        let ws_admin_tx_arm = src
            .split("(false, true) => {")
            .nth(1)
            .expect("workspace-admin-only branch inside tenant tx")
            .split("(true, true) => {")
            .next()
            .expect("end of workspace-admin-only branch inside tenant tx");
        for forbidden_in_ws_admin in [
            "app.provider_link_admin",
            "set_config",
            "SET LOCAL",
            "with_provider_link_admin",
            "read_installation_snapshot",
        ] {
            assert_eq!(
                ws_admin_tx_arm.matches(forbidden_in_ws_admin).count(),
                0,
                "workspace-admin tenant tx branch must make 0 mentions of `{forbidden_in_ws_admin}`"
            );
        }
        let ws_admin_arm = src
            .split("TenantVaultScope::WorkspaceAdminOnly {")
            .nth(2)
            .expect("WorkspaceAdminOnly match arm in get()")
            .split("TenantVaultScope::InstallationOperatorOnly")
            .next()
            .expect("end of WorkspaceAdminOnly match arm");
        for forbidden_in_ws_admin in [
            "app.provider_link_admin",
            "set_config",
            "SET LOCAL",
            "read_installation_snapshot",
            "with_provider_link_admin_readonly_tx",
        ] {
            assert_eq!(
                ws_admin_arm.matches(forbidden_in_ws_admin).count(),
                0,
                "WorkspaceAdminOnly arm must make 0 calls/mentions of `{forbidden_in_ws_admin}` (breaks if workspace-admin path opens operator tx or GUC)"
            );
        }

        // No `unwrap_or` fallback in `build_vault_status` (type-level prevention of unmeasured 0).
        let build_fn = src
            .split("pub fn build_vault_status(")
            .nth(1)
            .expect("build_vault_status definition")
            .split("enum TenantVaultScope")
            .next()
            .expect("end of build_vault_status");
        assert_eq!(
            build_fn.matches("unwrap_or").count(),
            0,
            "build_vault_status must have 0 unwrap_or fallbacks (breaks if missing data can degrade into status=empty)"
        );

        assert!(
            src.contains("no_store("),
            "route must wrap HTTP response with no_store() for Cache-Control: no-store (breaks if no_store is removed)"
        );
        assert!(
            src.contains("FullPersonSession"),
            "route must require a full human app session (breaks if FullPersonSession guard is removed)"
        );
    }

    /// #6517 scope 5: `vault_status_http_response` attaches `Cache-Control: no-store`
    /// and `Pragma: no-cache` without altering the response payload.
    ///
    /// Breaks red if `vault_status_http_response` stops calling `no_store(...)`.
    #[test]
    fn vault_status_http_response_sets_cache_control_no_store() {
        let fx = populated_fixture();
        let dto = build_vault_status(VaultStatusInput {
            workspace_id: fx.ws1,
            viewer_member_id: fx.alice_id,
            workspace_role: WorkspaceRole::Member,
            observed_at_ms: 1_765_000_005_000,
            env_provider: &fx.env_provider,
            installation: InstallationScopeInput::NoPermission,
            workspace: WorkspaceScopeInput::NoPermission,
            self_legacy_keys: &fx.alice_self_keys,
        });
        let response = vault_status_http_response(dto);
        assert_eq!(
            response
                .headers()
                .get(header::CACHE_CONTROL)
                .and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "vault status response must carry Cache-Control: no-store"
        );
        assert_eq!(
            response
                .headers()
                .get(header::PRAGMA)
                .and_then(|v| v.to_str().ok()),
            Some("no-cache"),
            "vault status response must carry Pragma: no-cache"
        );
    }

    /// Env-fallback primary key without any DB rows reports `ok` on server_team_keys
    /// and `empty` (0 sealed DB rows) on envelope_formats, and workspace admin sees
    /// `origin = server_config`.
    #[test]
    fn env_only_server_key_is_visible_as_server_config_with_zero_sealed_db_rows() {
        let ws = Uuid::from_u128(0x5001);
        let op_admin = Uuid::from_u128(0x5002);
        let now = 1_765_000_004_000;
        let env_provider = ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://user:secret-pass@api.openrouter.ai/api/v1?api_key=leak-me#frag"
                .into(),
            bearer: SENTINEL_ENV_KEY.into(),
            allow_local_loopback: false,
        };
        let empty_db_inst = InstallationVaultTeamKeys::from_parts_for_test(None, Vec::new());
        let empty_db_ws = WorkspaceServerTeamKeys::from_parts_for_test(
            None,
            vec![WorkspaceServerBackupMeta {
                id: Uuid::from_u128(0x6001),
                position: 1,
                endpoint_label: "api.anthropic.com".into(),
                updated_at_ms: now - 10,
            }],
        );
        let empty_ws_legacy = WorkspaceLegacyAssignedKeys::from_rows_for_test(Vec::new());
        let empty_self_legacy = SelfLegacyAssignedKeys::from_rows_for_test(Vec::new());
        let _unused = WorkspaceServerPrimaryMeta {
            endpoint_label: "unused".into(),
            updated_at_ms: 0,
        };

        let resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: ws,
            viewer_member_id: op_admin,
            workspace_role: WorkspaceRole::Owner,
            observed_at_ms: now,
            env_provider: &env_provider,
            installation: InstallationScopeInput::Allowed {
                team_keys: &empty_db_inst,
            },
            workspace: WorkspaceScopeInput::Allowed {
                server_team_keys: &empty_db_ws,
                legacy_keys: &empty_ws_legacy,
            },
            self_legacy_keys: &empty_self_legacy,
        }))
        .expect("serialize env-only");

        assert_row_state_invariants(&resp);
        let inst_keys = &resp["sections"]["installation"]["rows"][0];
        assert_eq!(inst_keys["status"], "ok");
        assert_eq!(inst_keys["value"]["primaryCount"], 1);
        assert_eq!(inst_keys["value"]["items"][0]["source"], "environment");
        assert_eq!(
            inst_keys["value"]["items"][0]["keyRef"],
            "installation:primary:env"
        );
        assert!(inst_keys["value"]["items"][0]["updatedAtMs"].is_null());

        let env_formats = &resp["sections"]["installation"]["rows"][1];
        assert_eq!(env_formats["status"], "empty");
        assert_eq!(env_formats["value"]["totalSealed"], 0);

        let ws_keys = &resp["sections"]["workspace"]["rows"][0];
        assert_eq!(ws_keys["status"], "ok");
        assert_eq!(ws_keys["value"]["totalCount"], 2);
        assert_eq!(
            ws_keys["value"]["items"][0]["keyRef"],
            "server_config:primary"
        );
        assert_eq!(ws_keys["value"]["items"][0]["origin"], "server_config");
        assert_eq!(
            ws_keys["value"]["items"][0]["endpointLabel"],
            "https://api.openrouter.ai/api/v1"
        );
        let serialized = resp.to_string();
        assert!(!serialized.contains("secret-pass"));
        assert!(!serialized.contains("leak-me"));
        assert_no_secret_material(&serialized, None);
    }

    /// #7793 Goal & AC1: `build_vault_status` reports v2 envelopes as configured/disabled
    /// (never `unreadable_envelope`) and matches `ModelVaultLegacyInventory` remaining counts.
    #[test]
    fn build_vault_status_envelope_v2_and_remaining_counts_match_inventory() {
        let ws = Uuid::from_u128(0x0077_9301);
        let op = Uuid::from_u128(0x0077_9302);
        let b1 = Uuid::from_u128(0x0077_9303);
        let b2 = Uuid::from_u128(0x0077_9304);
        let now = 1_765_000_005_000;
        let inst = InstallationVaultTeamKeys::from_parts_for_test(
            Some(InstallationPrimaryKeyMeta {
                endpoint_label: "https://api.openai.com/v1".into(),
                mode: "external-hermes".into(),
                envelope_format: EnvelopeFormatKind::EnvelopeV2,
                updated_at_ms: now - 10,
            }),
            vec![
                InstallationBackupKeyMeta {
                    id: b1,
                    position: 1,
                    endpoint_label: "https://api.anthropic.com/v1".into(),
                    mode: "external-hermes".into(),
                    enabled: false,
                    envelope_format: EnvelopeFormatKind::EnvelopeV2,
                    updated_at_ms: now - 20,
                },
                InstallationBackupKeyMeta {
                    id: b2,
                    position: 2,
                    endpoint_label: "https://unknown.example.test/v1".into(),
                    mode: "external-hermes".into(),
                    enabled: false,
                    envelope_format: EnvelopeFormatKind::Unknown,
                    updated_at_ms: now - 30,
                },
            ],
        );
        let empty_self = SelfLegacyAssignedKeys::from_rows_for_test(Vec::new());
        let resp = serde_json::to_value(build_vault_status(VaultStatusInput {
            workspace_id: ws,
            viewer_member_id: op,
            workspace_role: WorkspaceRole::Member,
            observed_at_ms: now,
            env_provider: &ProviderConfig::default(),
            installation: InstallationScopeInput::Allowed { team_keys: &inst },
            workspace: WorkspaceScopeInput::NoPermission,
            self_legacy_keys: &empty_self,
        }))
        .expect("serialize v2 status");
        assert_row_state_invariants(&resp);
        let items = resp["sections"]["installation"]["rows"][0]["value"]["items"]
            .as_array()
            .unwrap();
        assert_eq!(items[0]["state"], "configured");
        assert_eq!(items[1]["state"], "disabled");
        assert_eq!(items[2]["state"], "unreadable_envelope");
        let fmt = &resp["sections"]["installation"]["rows"][1]["value"];
        assert_eq!(fmt["totalSealed"], 3);
        assert_eq!(fmt["legacyV1"], 0);
        assert_eq!(fmt["envelopeV2"], 2);
        assert_eq!(fmt["unknownFormat"], 1);
    }
}
