//! Read-only metadata queries for role-scoped vault status (ADR-0228 D5 · 로3).
//!
//! Four structural guarantees hold on every statement here:
//!
//! 1. **Zero ciphertext access, zero decryption.** Read only the generated format verdict.
//!    The API role cannot inspect a sealed header or establish worker readiness.
//! 2. **Zero fingerprints.** `personal_provider_link.key_fingerprint` is never
//!    selected by any statement in this module.
//! 3. **Personal aliases stay owner-only.** `read_workspace_legacy_assigned_keys_in_tx`
//!    omits `personal_provider_link.label` from its SQL projection entirely; only
//!    `read_self_legacy_assigned_keys_in_tx` (strictly filtered by
//!    `owner_member_id = $2`) reads a member's own alias.
//! 4. **Read-only.** Every statement is a plain `SELECT`; callers run these inside
//!    `READ ONLY` transactions.

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::crypto::EnvelopeFormatKind;
use crate::provider::redacted_endpoint_label;

/// Installation-operator metadata for the singleton `provider_link` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationPrimaryKeyMeta {
    pub endpoint_label: String,
    pub mode: String,
    pub envelope_format: EnvelopeFormatKind,
    pub updated_at_ms: i64,
}

/// Installation-operator metadata for one `provider_link_chain` backup row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationBackupKeyMeta {
    pub id: Uuid,
    pub position: i32,
    pub endpoint_label: String,
    pub mode: String,
    pub enabled: bool,
    pub envelope_format: EnvelopeFormatKind,
    pub updated_at_ms: i64,
}

/// Installation-level server-configured team keys (DB primary + all backups).
///
/// Sealed (#6562): does NOT implement `Default` and keeps all fields private so
/// production callers can only construct it from PostgreSQL via
/// [`read_installation_vault_team_keys_in_tx`] — never as an unmeasured empty default.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InstallationVaultTeamKeys {
    primary: Option<InstallationPrimaryKeyMeta>,
    backups: Vec<InstallationBackupKeyMeta>,
}

impl InstallationVaultTeamKeys {
    pub fn primary(&self) -> Option<&InstallationPrimaryKeyMeta> {
        self.primary.as_ref()
    }

    pub fn backups(&self) -> &[InstallationBackupKeyMeta] {
        &self.backups
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn from_parts_for_test(
        primary: Option<InstallationPrimaryKeyMeta>,
        backups: Vec<InstallationBackupKeyMeta>,
    ) -> Self {
        Self { primary, backups }
    }
}

/// Workspace-admin-visible metadata for the server-configured primary team key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceServerPrimaryMeta {
    pub endpoint_label: String,
    pub updated_at_ms: i64,
}

/// Workspace-admin-visible metadata for one enabled server-configured backup team key.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceServerBackupMeta {
    pub id: Uuid,
    pub position: i32,
    pub endpoint_label: String,
    pub updated_at_ms: i64,
}

/// Server-configured team keys visible inside a workspace's admin vault view.
///
/// Deliberately excludes installation-only fields (`mode`, envelope format,
/// disabled backup hops, `updated_by`).
///
/// Sealed (#6562): does NOT implement `Default` and keeps all fields private so
/// production callers can only construct it from PostgreSQL via
/// [`read_workspace_visible_server_team_keys_in_tx`] or derive it from a
/// DB-backed [`InstallationVaultTeamKeys`] via [`Self::from_installation`].
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceServerTeamKeys {
    primary: Option<WorkspaceServerPrimaryMeta>,
    enabled_backups: Vec<WorkspaceServerBackupMeta>,
}

impl WorkspaceServerTeamKeys {
    pub fn primary(&self) -> Option<&WorkspaceServerPrimaryMeta> {
        self.primary.as_ref()
    }

    pub fn enabled_backups(&self) -> &[WorkspaceServerBackupMeta] {
        &self.enabled_backups
    }

    /// Derive the workspace-admin projection from an already-read installation
    /// snapshot so an overlapping caller (installation operator + workspace admin)
    /// reads one snapshot with identical semantics to the workspace-only query.
    pub fn from_installation(installation: &InstallationVaultTeamKeys) -> Self {
        Self {
            primary: installation
                .primary
                .as_ref()
                .map(|row| WorkspaceServerPrimaryMeta {
                    endpoint_label: row.endpoint_label.clone(),
                    updated_at_ms: row.updated_at_ms,
                }),
            enabled_backups: installation
                .backups
                .iter()
                .filter(|row| row.enabled)
                .map(|row| WorkspaceServerBackupMeta {
                    id: row.id,
                    position: row.position,
                    endpoint_label: row.endpoint_label.clone(),
                    updated_at_ms: row.updated_at_ms,
                })
                .collect(),
        }
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn from_parts_for_test(
        primary: Option<WorkspaceServerPrimaryMeta>,
        enabled_backups: Vec<WorkspaceServerBackupMeta>,
    ) -> Self {
        Self {
            primary,
            enabled_backups,
        }
    }
}

/// Workspace-admin metadata for a legacy assigned personal key (`personal_provider_link`).
///
/// Deliberately omits `label` (personal alias), `bearer_ciphertext`, and `key_fingerprint`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceLegacyAssignedKeyMeta {
    pub id: Uuid,
    pub owner_member_id: Uuid,
    pub format: String,
    pub endpoint_label: String,
    pub issued_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
}

/// DB-backed snapshot of legacy assigned personal keys visible to workspace admins.
///
/// Sealed (#6562): does NOT implement `Default` and keeps its vector private so
/// production callers can only produce it via [`read_workspace_legacy_assigned_keys_in_tx`]
/// rather than passing an unmeasured `&[]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceLegacyAssignedKeys {
    items: Vec<WorkspaceLegacyAssignedKeyMeta>,
}

impl WorkspaceLegacyAssignedKeys {
    pub fn items(&self) -> &[WorkspaceLegacyAssignedKeyMeta] {
        &self.items
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn from_rows_for_test(items: Vec<WorkspaceLegacyAssignedKeyMeta>) -> Self {
        Self { items }
    }
}

/// Self-only metadata for the caller's own legacy assigned personal key.
///
/// Includes the caller's own `alias` (`label`) while omitting `bearer_ciphertext`
/// and `key_fingerprint`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelfLegacyAssignedKeyMeta {
    pub id: Uuid,
    pub format: String,
    pub endpoint_label: String,
    pub alias: Option<String>,
    pub issued_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
}

/// DB-backed snapshot of the caller's own legacy assigned personal keys.
///
/// Sealed (#6562): does NOT implement `Default` and keeps its vector private so
/// production callers can only produce it via [`read_self_legacy_assigned_keys_in_tx`]
/// rather than passing an unmeasured `&[]`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SelfLegacyAssignedKeys {
    items: Vec<SelfLegacyAssignedKeyMeta>,
}

impl SelfLegacyAssignedKeys {
    pub fn items(&self) -> &[SelfLegacyAssignedKeyMeta] {
        &self.items
    }

    #[cfg(any(test, feature = "test-support"))]
    pub fn from_rows_for_test(items: Vec<SelfLegacyAssignedKeyMeta>) -> Self {
        Self { items }
    }
}

fn recorded_format(format: i16) -> EnvelopeFormatKind {
    match format {
        crate::MODEL_ENVELOPE_FORMAT_LEGACY => EnvelopeFormatKind::LegacyV1,
        crate::MODEL_ENVELOPE_FORMAT_V2 => EnvelopeFormatKind::EnvelopeV2,
        _ => EnvelopeFormatKind::Unknown,
    }
}

type InstallationPrimaryRow = (String, String, i16, i64);
type InstallationBackupRow = (Uuid, i32, String, String, bool, i16, i64);

/// Read non-secret installation-level server key metadata (ADR-0228 D4).
///
/// Call only after verifying installation-operator authority, inside
/// [`momo_db::with_provider_link_admin_readonly_tx`].
pub async fn read_installation_vault_team_keys_in_tx(
    conn: &mut PgConnection,
) -> Result<InstallationVaultTeamKeys, DbError> {
    let primary_row: Option<InstallationPrimaryRow> = sqlx::query_as(
        "SELECT base_url, \
                mode, \
                vault_status_format, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link \
          WHERE id = true \
          LIMIT 1",
    )
    .fetch_optional(&mut *conn)
    .await?;

    let backup_rows: Vec<InstallationBackupRow> = sqlx::query_as(
        "SELECT id, \
                position, \
                base_url, \
                mode, \
                enabled, \
                vault_status_format, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link_chain \
          ORDER BY position ASC",
    )
    .fetch_all(&mut *conn)
    .await?;

    let primary =
        primary_row.map(
            |(base_url, mode, format, updated_at_ms)| InstallationPrimaryKeyMeta {
                endpoint_label: redacted_endpoint_label(&base_url),
                mode,
                envelope_format: recorded_format(format),
                updated_at_ms,
            },
        );

    let backups = backup_rows
        .into_iter()
        .map(
            |(id, position, base_url, mode, enabled, format, updated_at_ms)| {
                InstallationBackupKeyMeta {
                    id,
                    position,
                    endpoint_label: redacted_endpoint_label(&base_url),
                    mode,
                    enabled,
                    envelope_format: recorded_format(format),
                    updated_at_ms,
                }
            },
        )
        .collect();

    Ok(InstallationVaultTeamKeys { primary, backups })
}

type WorkspaceVisibleServerKeyRow = (String, Option<Uuid>, i32, String, i64);

fn parse_workspace_visible_server_team_key_rows(
    rows: Vec<WorkspaceVisibleServerKeyRow>,
) -> Result<WorkspaceServerTeamKeys, DbError> {
    let mut primary: Option<WorkspaceServerPrimaryMeta> = None;
    let mut enabled_backups = Vec::new();

    for (entry_kind, backup_id, hop_position, base_url, updated_at_ms) in rows {
        match entry_kind.as_str() {
            "primary" => {
                if primary.is_some() {
                    return Err(DbError::Sqlx(sqlx::Error::Decode(
                        "workspace_visible_server_team_keys returned duplicate primary rows".into(),
                    )));
                }
                primary = Some(WorkspaceServerPrimaryMeta {
                    endpoint_label: redacted_endpoint_label(&base_url),
                    updated_at_ms,
                });
            }
            "backup" => {
                let id = backup_id.ok_or_else(|| {
                    DbError::Sqlx(sqlx::Error::Decode(
                        "workspace_visible_server_team_keys returned backup row without backup_id"
                            .into(),
                    ))
                })?;
                enabled_backups.push(WorkspaceServerBackupMeta {
                    id,
                    position: hop_position,
                    endpoint_label: redacted_endpoint_label(&base_url),
                    updated_at_ms,
                });
            }
            other => {
                return Err(DbError::Sqlx(sqlx::Error::Decode(
                    format!(
                        "workspace_visible_server_team_keys returned unexpected entry_kind `{other}`"
                    )
                    .into(),
                )));
            }
        }
    }

    Ok(WorkspaceServerTeamKeys {
        primary,
        enabled_backups,
    })
}

/// Read only the server-configured team key references visible to a workspace
/// owner/admin via the least-privilege `SECURITY DEFINER` function
/// `momo_vault_private.workspace_visible_server_team_keys()` (#6517).
///
/// The definer role (`momo_vault_ref_definer`, `NOLOGIN NOSUPERUSER NOBYPASSRLS`)
/// holds column-level `SELECT` only on reference columns (`base_url`, `updated_at`,
/// `id`, `position`, `enabled`) and row-level policies exposing only the singleton
/// primary and `enabled = true` backups. Ciphertext (`bearer_ciphertext`,
/// `sealed_envelope`), `mode`, `updated_by`, and disabled backup hops are closed
/// at the PostgreSQL privilege/RLS layer.
///
/// Runs inside a plain `READ ONLY` tenant transaction (`app.workspace_id` and
/// `app.requester_member_id` bound); never sets `app.provider_link_admin`.
pub async fn read_workspace_visible_server_team_keys_in_tx(
    conn: &mut PgConnection,
) -> Result<WorkspaceServerTeamKeys, DbError> {
    let rows: Vec<WorkspaceVisibleServerKeyRow> = sqlx::query_as(
        "SELECT entry_kind, backup_id, hop_position, base_url, updated_at_ms \
           FROM momo_vault_private.workspace_visible_server_team_keys()",
    )
    .fetch_all(&mut *conn)
    .await?;

    parse_workspace_visible_server_team_key_rows(rows)
}

type WorkspaceLegacyKeyRow = (Uuid, Uuid, String, String, i64, Option<i64>);

/// Read assignment and revocation metadata for legacy assigned personal keys in
/// `workspace_id`. Never selects `label` (personal alias), ciphertext, or fingerprint.
pub async fn read_workspace_legacy_assigned_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<WorkspaceLegacyAssignedKeys, DbError> {
    let rows: Vec<WorkspaceLegacyKeyRow> = sqlx::query_as(
        "SELECT id, \
                owner_member_id, \
                format, \
                base_url, \
                floor(extract(epoch from issued_at) * 1000)::bigint, \
                floor(extract(epoch from revoked_at) * 1000)::bigint \
           FROM personal_provider_link \
          WHERE workspace_id = $1 \
          ORDER BY issued_at DESC, id DESC",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;

    let items = rows
        .into_iter()
        .map(
            |(id, owner_member_id, format, base_url, issued_at_ms, revoked_at_ms)| {
                WorkspaceLegacyAssignedKeyMeta {
                    id,
                    owner_member_id,
                    format,
                    endpoint_label: redacted_endpoint_label(&base_url),
                    issued_at_ms,
                    revoked_at_ms,
                }
            },
        )
        .collect();

    Ok(WorkspaceLegacyAssignedKeys { items })
}

type SelfLegacyKeyRow = (Uuid, String, String, Option<String>, i64, Option<i64>);

/// Read the caller's own legacy assigned personal keys in `workspace_id`.
/// Strictly filtered by `owner_member_id = $2`; never selects ciphertext or fingerprint.
pub async fn read_self_legacy_assigned_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
) -> Result<SelfLegacyAssignedKeys, DbError> {
    let rows: Vec<SelfLegacyKeyRow> = sqlx::query_as(
        "SELECT id, \
                format, \
                base_url, \
                label, \
                floor(extract(epoch from issued_at) * 1000)::bigint, \
                floor(extract(epoch from revoked_at) * 1000)::bigint \
           FROM personal_provider_link \
          WHERE workspace_id = $1 \
            AND owner_member_id = $2 \
          ORDER BY issued_at DESC, id DESC",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_all(&mut *conn)
    .await?;

    let items = rows
        .into_iter()
        .map(
            |(id, format, base_url, alias, issued_at_ms, revoked_at_ms)| {
                SelfLegacyAssignedKeyMeta {
                    id,
                    format,
                    endpoint_label: redacted_endpoint_label(&base_url),
                    alias,
                    issued_at_ms,
                    revoked_at_ms,
                }
            },
        )
        .collect();

    Ok(SelfLegacyAssignedKeys { items })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::{MIN_V1_SEALED_BOX_LEN, SEALED_BOX_VERSION};

    fn production_source() -> String {
        include_str!("vault_read.rs")
            .split("\n#[cfg(test)]\nmod tests")
            .next()
            .expect("test module follows production code")
            .lines()
            .filter(|line| !line.trim_start().starts_with("//"))
            .collect::<Vec<_>>()
            .join("\n")
    }

    fn fn_region<'a>(source: &'a str, start: &str, end: &str) -> &'a str {
        let from = source
            .find(start)
            .unwrap_or_else(|| panic!("missing start marker `{start}`"));
        let rest = &source[from..];
        let to = rest[start.len()..]
            .find(end)
            .unwrap_or_else(|| panic!("missing end marker `{end}`"));
        &rest[..start.len() + to]
    }

    // Reference for the stored format verdict. The PG conformance test also
    // counts a malformed v1 row as unknown under the restricted API role.
    use crate::crypto::classify_sealed_box_header;

    fn classify_sql_header(version_byte: Option<i32>, byte_len: i64) -> EnvelopeFormatKind {
        let version = version_byte.and_then(|value| u8::try_from(value).ok());
        let len = usize::try_from(byte_len).unwrap_or(0);
        classify_sealed_box_header(version, len)
    }

    #[test]
    fn api_metadata_only_uses_the_recorded_format() {
        let src = production_source();
        for forbidden in ["bearer_ciphertext", "sealed_envelope"] {
            assert!(!src.contains(forbidden));
        }
        assert_eq!(recorded_format(1), EnvelopeFormatKind::LegacyV1);
        assert_eq!(recorded_format(2), EnvelopeFormatKind::EnvelopeV2);
        assert_eq!(recorded_format(99), EnvelopeFormatKind::Unknown);
    }

    #[test]
    fn sql_header_classification_handles_valid_truncated_unknown_and_negative() {
        assert_eq!(
            classify_sql_header(
                Some(i32::from(SEALED_BOX_VERSION)),
                MIN_V1_SEALED_BOX_LEN as i64
            ),
            EnvelopeFormatKind::LegacyV1
        );
        assert_eq!(
            classify_sql_header(
                Some(i32::from(SEALED_BOX_VERSION)),
                (MIN_V1_SEALED_BOX_LEN - 1) as i64
            ),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(
            classify_sql_header(Some(2), 64),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(
            classify_sql_header(Some(-1), 64),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(
            classify_sql_header(Some(256), 64),
            EnvelopeFormatKind::Unknown
        );
        assert_eq!(classify_sql_header(None, 0), EnvelopeFormatKind::Unknown);
        assert_eq!(
            classify_sql_header(Some(1), -5),
            EnvelopeFormatKind::Unknown
        );
    }

    #[test]
    fn workspace_projection_drops_disabled_backups_and_installation_only_fields() {
        let enabled_id = Uuid::from_u128(1);
        let disabled_id = Uuid::from_u128(2);
        let installation = InstallationVaultTeamKeys {
            primary: Some(InstallationPrimaryKeyMeta {
                endpoint_label: "api.openai.com".into(),
                mode: "external-hermes".into(),
                envelope_format: EnvelopeFormatKind::LegacyV1,
                updated_at_ms: 1000,
            }),
            backups: vec![
                InstallationBackupKeyMeta {
                    id: enabled_id,
                    position: 1,
                    endpoint_label: "api.anthropic.com".into(),
                    mode: "external-hermes".into(),
                    enabled: true,
                    envelope_format: EnvelopeFormatKind::LegacyV1,
                    updated_at_ms: 2000,
                },
                InstallationBackupKeyMeta {
                    id: disabled_id,
                    position: 2,
                    endpoint_label: "disabled.example.test".into(),
                    mode: "local-mock".into(),
                    enabled: false,
                    envelope_format: EnvelopeFormatKind::Unknown,
                    updated_at_ms: 3000,
                },
            ],
        };
        let workspace = WorkspaceServerTeamKeys::from_installation(&installation);
        assert_eq!(
            workspace.primary,
            Some(WorkspaceServerPrimaryMeta {
                endpoint_label: "api.openai.com".into(),
                updated_at_ms: 1000,
            })
        );
        assert_eq!(workspace.enabled_backups.len(), 1);
        assert_eq!(workspace.enabled_backups[0].id, enabled_id);
        assert_eq!(
            workspace.enabled_backups[0].endpoint_label,
            "api.anthropic.com"
        );
    }

    #[test]
    fn static_sql_guard_prevents_decrypt_fingerprint_and_alias_leakage() {
        let src = production_source();
        for forbidden in [
            "open_bearer",
            "open_domain",
            "decrypt_link",
            "decrypt_chain_entry",
            "decrypt_personal_link",
            "INSERT INTO",
            "UPDATE ",
            "DELETE FROM",
            // #6562 AC3: never toggle operator session GUC directly inside read helpers.
            "app.provider_link_admin",
            "set_config(",
            "SET LOCAL ",
            "SET SESSION ",
        ] {
            assert!(
                !src.contains(forbidden),
                "vault_read.rs must not contain `{forbidden}`"
            );
        }

        // #6562 AC1: DB-backed vault snapshot types must not derive/implement `Default`
        // or expose `pub` struct fields that let external callers fabricate an unmeasured 0.
        for forbidden_unsealed in [
            "Default",
            "pub primary:",
            "pub backups:",
            "pub enabled_backups:",
            "pub items:",
        ] {
            assert!(
                !src.contains(forbidden_unsealed),
                "vault_read.rs must keep DB-backed vault snapshots sealed (`{forbidden_unsealed}` forbidden)"
            );
        }
        // Workspace-admin server-key reader must call the narrowed SECURITY DEFINER
        // function and never query `provider_link` / `provider_link_chain` directly.
        // Fails red if `read_workspace_visible_server_team_keys_in_tx` reverts to
        // direct table SELECTs or references any sealed/installation-only column.
        let ws_server = fn_region(
            &src,
            "pub async fn read_workspace_visible_server_team_keys_in_tx",
            "type WorkspaceLegacyKeyRow",
        );
        for forbidden in [
            "FROM provider_link",
            "FROM provider_link_chain",
            "bearer_ciphertext",
            "sealed_envelope",
            "mode",
            "updated_by",
            "key_fingerprint",
        ] {
            assert!(
                !ws_server.contains(forbidden),
                "workspace server-key query must not reference `{forbidden}`"
            );
        }
        assert!(
            ws_server.contains("FROM momo_vault_private.workspace_visible_server_team_keys()"),
            "workspace server-key query must read through momo_vault_private.workspace_visible_server_team_keys()"
        );

        let ws_legacy_sql = fn_region(
            &src,
            "pub async fn read_workspace_legacy_assigned_keys_in_tx",
            ".bind(workspace_id)",
        );
        for forbidden in ["bearer_ciphertext", "key_fingerprint", "label"] {
            assert!(
                !ws_legacy_sql.contains(forbidden),
                "workspace legacy assigned-key SQL must not select `{forbidden}`"
            );
        }

        let self_legacy_sql = fn_region(
            &src,
            "pub async fn read_self_legacy_assigned_keys_in_tx",
            ".bind(workspace_id)",
        );
        for forbidden in ["bearer_ciphertext", "key_fingerprint"] {
            assert!(
                !self_legacy_sql.contains(forbidden),
                "self legacy assigned-key SQL must not select `{forbidden}`"
            );
        }
        assert!(
            self_legacy_sql.contains("AND owner_member_id = $2"),
            "self legacy assigned-key SQL must bind owner_member_id = $2"
        );
    }

    #[test]
    fn workspace_definer_row_parser_maps_primary_and_backups_and_redacts_urls() {
        let backup_id = Uuid::from_u128(0x7001);
        let parsed = parse_workspace_visible_server_team_key_rows(vec![
            (
                "primary".to_string(),
                None,
                0,
                "https://user:secret-pass@api.openai.com/v1?api_key=leak#frag".to_string(),
                1000,
            ),
            (
                "backup".to_string(),
                Some(backup_id),
                1,
                "https://api.anthropic.com/v1?token=hide".to_string(),
                2000,
            ),
        ])
        .expect("valid primary and backup rows");

        assert_eq!(
            parsed.primary,
            Some(WorkspaceServerPrimaryMeta {
                endpoint_label: "https://api.openai.com/v1".into(),
                updated_at_ms: 1000,
            })
        );
        assert_eq!(parsed.enabled_backups.len(), 1);
        assert_eq!(parsed.enabled_backups[0].id, backup_id);
        assert_eq!(parsed.enabled_backups[0].position, 1);
        assert_eq!(
            parsed.enabled_backups[0].endpoint_label,
            "https://api.anthropic.com/v1"
        );
        assert_eq!(parsed.enabled_backups[0].updated_at_ms, 2000);

        // Fail closed on unexpected entry kinds, missing backup_id, or duplicate primary.
        assert!(
            parse_workspace_visible_server_team_key_rows(vec![(
                "disabled_backup".to_string(),
                Some(backup_id),
                2,
                "https://disabled.example.test/v1".to_string(),
                3000,
            )])
            .is_err(),
            "unexpected entry_kind must fail closed"
        );
        assert!(
            parse_workspace_visible_server_team_key_rows(vec![(
                "backup".to_string(),
                None,
                1,
                "https://api.anthropic.com/v1".to_string(),
                2000,
            )])
            .is_err(),
            "backup row without backup_id must fail closed"
        );
        assert!(
            parse_workspace_visible_server_team_key_rows(vec![
                (
                    "primary".to_string(),
                    None,
                    0,
                    "https://a.example.test/v1".to_string(),
                    1000,
                ),
                (
                    "primary".to_string(),
                    None,
                    0,
                    "https://b.example.test/v1".to_string(),
                    2000,
                ),
            ])
            .is_err(),
            "duplicate primary rows must fail closed"
        );
    }
}
