//! Model key vault reseal, dual-generation fingerprint guard, and DB-external
//! change epoch / restore reconciliation gate (ADR-0228 D4 금2, #7793).
//!
//! Guarantees:
//! * Row-locked (`FOR UPDATE`) atomic reseal + `open_v2` verification + cutover
//!   latch inside a single transaction per row.
//! * Interrupted runs skip already-migrated rows on resume/rerun so every active
//!   row holds strictly one effective envelope (`bearer_ciphertext IS NULL`).
//! * Revoked personal keys and unknown-format rows are never decrypted or revived.
//! * Concurrent revocation or revision changes between snapshot and lock abort
//!   the row with zero writes.
//! * Old/new master key fingerprint collision detection prevents duplicate active
//!   issuance across mixed generations (and closes issuance when old masters are
//!   absent while mixed generations still exist).
//! * DB-external monotonic change epoch + revocation ledger blocks all outbound
//!   model calls and diagnostics after an isolated DB backup restore until the
//!   DB epoch and every recorded revocation are reconciled.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io::Write as _;
use std::path::{Path, PathBuf};

use momo_db::{run_as_worker_workspace_key_in_tx, DbError, PgPool};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use sqlx::{Connection as _, PgConnection};
use uuid::Uuid;

use crate::crypto::{open_bearer, SEALED_BOX_VERSION};
use crate::egress::EgressPolicy;
use crate::model_vault::{
    collect_model_vault_legacy_inventory, inventory_model_vault_rows, open_v2, parse_v2_header,
    seal_v2, validate_inventory_role, LegacyInventoryRow, LegacyOwnerScope, LegacyRowTable,
    ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns, ModelVaultBinding,
    ModelVaultKeyRing, ModelVaultLegacyInventory, ModelVaultMasterKey, QuarantineReason,
    VaultError, MODEL_ENVELOPE_FORMAT_V2, MODEL_ENVELOPE_VERSION_V2, MODEL_VAULT_INVENTORY_ROLE,
};
use crate::oauth::LinkCredential;
use crate::personal_link::key_fingerprint;

pub const EXTERNAL_EPOCH_LEDGER_SCHEMA: &str = "oort.model_vault.epoch.v1";

/// PostgreSQL advisory-lock domain serializing all external vault epoch ledger
/// read-modify-write transitions across concurrent tasks and worker replicas
/// (ADR-0228 D4 / #7793).
pub const MODEL_VAULT_EPOCH_LOCK_DOMAIN: &str = "model-vault-epoch-ledger";

/// Configuration for running row-locked model vault reseal (`momo_worker` only).
#[derive(Clone)]
pub struct ResealConfig {
    pub installation_id: String,
    pub active_master_key: ModelVaultMasterKey,
    pub legacy_master_key: String,
    pub old_key_ring: ModelVaultKeyRing,
    /// Previous master secrets used to verify old/new personal key fingerprint uniqueness.
    pub previous_fingerprint_masters: Vec<String>,
    pub environment: String,
    pub allow_local_loopback: bool,
    pub egress: EgressPolicy,
    /// Optional cap on rows resealed in this invocation (for interrupt/resume testing).
    pub max_rows: Option<usize>,
}

/// Symbolic error returned by reseal operations (never contains key material).
#[derive(Debug, thiserror::Error)]
pub enum ResealError {
    #[error("database error during model vault reseal: {0}")]
    Db(#[from] DbError),
    #[error("vault error during model vault reseal: {0}")]
    Vault(#[from] VaultError),
    #[error("reseal requires the designated operational role ({MODEL_VAULT_INVENTORY_ROLE})")]
    UnauthorizedRole,
}

/// Outcome of resealing one credential row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ResealRowOutcome {
    Resealed,
    AlreadyCurrent,
    SkippedRevoked,
    Quarantined(Vec<QuarantineReason>),
    ConflictRevoked,
    ConflictRevisionMismatch,
    ConflictFingerprintDuplicate,
    StoppedByLimit,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResealRowResult {
    pub table: LegacyRowTable,
    pub row_id: Uuid,
    pub outcome: ResealRowOutcome,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ResealReport {
    pub resealed: usize,
    pub already_current: usize,
    pub skipped_revoked: usize,
    pub quarantined: usize,
    pub conflicts: usize,
    pub stopped_early: bool,
    pub rows: Vec<ResealRowResult>,
}

impl ResealReport {
    fn push(&mut self, table: LegacyRowTable, row_id: Uuid, outcome: ResealRowOutcome) {
        match &outcome {
            ResealRowOutcome::Resealed => self.resealed += 1,
            ResealRowOutcome::AlreadyCurrent => self.already_current += 1,
            ResealRowOutcome::SkippedRevoked => self.skipped_revoked += 1,
            ResealRowOutcome::Quarantined(_) => self.quarantined += 1,
            ResealRowOutcome::ConflictRevoked
            | ResealRowOutcome::ConflictRevisionMismatch
            | ResealRowOutcome::ConflictFingerprintDuplicate => self.conflicts += 1,
            ResealRowOutcome::StoppedByLimit => self.stopped_early = true,
        }
        self.rows.push(ResealRowResult {
            table,
            row_id,
            outcome,
        });
    }
}

/// Result of checking old/new personal key fingerprints before issuance.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FingerprintReconcileBlocked {
    /// Active rows of another generation exist, but previous master secrets are
    /// not loaded to cross-check old vs new fingerprints (ADR-0228 line 175).
    PreviousMasterRequired,
    /// An active personal key row already holds the same key under the active or
    /// a previous master key fingerprint.
    DuplicateFingerprint,
}

/// Compute deduplicated HMAC fingerprints for `plaintext` under `active_master`
/// plus every previous master secret.
pub fn collect_candidate_fingerprints(
    plaintext: &str,
    active_master: &str,
    previous_masters: &[String],
) -> Vec<String> {
    let mut set = BTreeSet::new();
    set.insert(key_fingerprint(plaintext, active_master));
    for prev in previous_masters {
        if !prev.trim().is_empty() {
            set.insert(key_fingerprint(plaintext, prev));
        }
    }
    set.into_iter().collect()
}

/// Guard personal-key issuance against old/new fingerprint duplication across
/// mixed generations (ADR-0228 D4 line 175, #7793 AC1).
pub async fn check_personal_issue_fingerprints_in_tx(
    conn: &mut PgConnection,
    plaintext: &str,
    active_master: &str,
    active_key_ref: &str,
    active_wrap_gen: u32,
    previous_masters: &[String],
    excluding_row_id: Option<Uuid>,
) -> Result<(), Result<FingerprintReconcileBlocked, DbError>> {
    let fps = collect_candidate_fingerprints(plaintext, active_master, previous_masters);
    let has_prev = previous_masters.iter().any(|m| !m.trim().is_empty());
    check_personal_issue_fingerprints_precomputed_in_tx(
        conn,
        &fps,
        active_key_ref,
        active_wrap_gen,
        has_prev,
        excluding_row_id,
    )
    .await
}

/// Same guard as [`check_personal_issue_fingerprints_in_tx`] using precomputed
/// fingerprints so callers can drop plaintext before any `.await`.
pub async fn check_personal_issue_fingerprints_precomputed_in_tx(
    conn: &mut PgConnection,
    candidate_fingerprints: &[String],
    active_key_ref: &str,
    active_wrap_gen: u32,
    has_previous_masters: bool,
    excluding_row_id: Option<Uuid>,
) -> Result<(), Result<FingerprintReconcileBlocked, DbError>> {
    let target_wrap_i32 = i32::try_from(active_wrap_gen).unwrap_or(i32::MAX);
    let has_other_gen: bool = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 FROM personal_provider_link \
            WHERE revoked_at IS NULL \
              AND ($1::uuid IS NULL OR id <> $1) \
              AND ( \
                envelope_format <> $2 \
                OR envelope_wrap_generation IS DISTINCT FROM $3 \
                OR envelope_master_key_ref IS DISTINCT FROM $4 \
              ) \
         )",
    )
    .bind(excluding_row_id)
    .bind(MODEL_ENVELOPE_FORMAT_V2)
    .bind(target_wrap_i32)
    .bind(active_key_ref)
    .fetch_one(&mut *conn)
    .await
    .map_err(|e| Err(DbError::from(e)))?;

    if has_other_gen && !has_previous_masters {
        return Err(Ok(FingerprintReconcileBlocked::PreviousMasterRequired));
    }

    let duplicate: bool = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 FROM personal_provider_link \
            WHERE revoked_at IS NULL \
              AND ($1::uuid IS NULL OR id <> $1) \
              AND key_fingerprint = ANY($2) \
         )",
    )
    .bind(excluding_row_id)
    .bind(candidate_fingerprints)
    .fetch_one(&mut *conn)
    .await
    .map_err(|e| Err(DbError::from(e)))?;

    if duplicate {
        return Err(Ok(FingerprintReconcileBlocked::DuplicateFingerprint));
    }
    Ok(())
}

async fn assert_worker_role(conn: &mut PgConnection) -> Result<(), ResealError> {
    let (role_name, rolsuper, rolbypassrls): (String, bool, bool) = sqlx::query_as(
        "SELECT current_user::text, rolsuper, rolbypassrls \
           FROM pg_roles WHERE rolname = current_user",
    )
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)?;
    validate_inventory_role(&role_name, rolsuper, rolbypassrls)
        .map_err(|_| ResealError::UnauthorizedRole)
}

fn is_already_at_target(columns: &ModelEnvelopeColumns, target: &ModelVaultMasterKey) -> bool {
    let target_wrap = i32::try_from(target.wrap_generation()).ok();
    columns.envelope_format == MODEL_ENVELOPE_FORMAT_V2
        && columns.wrap_generation == target_wrap
        && columns.master_key_ref.as_deref() == Some(target.master_key_ref())
        && columns
            .sealed_envelope
            .as_deref()
            .and_then(|b| parse_v2_header(b).ok())
            .is_some_and(|h| {
                h.wrap_generation == target.wrap_generation()
                    && h.master_key_ref == target.master_key_ref()
            })
}

fn infer_provider_label(stored: Option<&str>, plaintext: &str) -> String {
    if let Some(p) = stored.filter(|v| matches!(*v, "openai" | "anthropic")) {
        return p.to_string();
    }
    match LinkCredential::parse(plaintext) {
        LinkCredential::AnthropicKey(_) => "anthropic".to_string(),
        LinkCredential::Bearer(_) | LinkCredential::OpenAiOAuth(_) => "openai".to_string(),
    }
}

fn open_existing_for_reseal(
    columns: &ModelEnvelopeColumns,
    legacy_ciphertext: &[u8],
    binding_without_body_gen: impl FnOnce(u32) -> ModelVaultBinding,
    cfg: &ResealConfig,
) -> Result<(String, u32), ResealRowOutcome> {
    if columns.is_confirmed_unmigrated() {
        if legacy_ciphertext.first().copied() != Some(SEALED_BOX_VERSION) {
            return Err(ResealRowOutcome::Quarantined(vec![
                QuarantineReason::UnknownEnvelopeFormat,
            ]));
        }
        let plain = open_bearer(legacy_ciphertext, &cfg.legacy_master_key).map_err(|_| {
            ResealRowOutcome::Quarantined(vec![QuarantineReason::UnknownEnvelopeFormat])
        })?;
        return Ok((plain, 1));
    }
    if columns.envelope_format != MODEL_ENVELOPE_FORMAT_V2 {
        return Err(ResealRowOutcome::Quarantined(vec![
            QuarantineReason::UnknownEnvelopeFormat,
        ]));
    }
    let Some(sealed) = columns.sealed_envelope.as_deref() else {
        return Err(ResealRowOutcome::Quarantined(vec![
            QuarantineReason::UnknownEnvelopeFormat,
        ]));
    };
    let Ok(header) = parse_v2_header(sealed) else {
        return Err(ResealRowOutcome::Quarantined(vec![
            QuarantineReason::UnknownEnvelopeFormat,
        ]));
    };
    let old_binding = binding_without_body_gen(header.body_generation);
    let opened = open_v2(sealed, &old_binding, &cfg.old_key_ring, None).map_err(|_| {
        ResealRowOutcome::Quarantined(vec![QuarantineReason::UnknownEnvelopeFormat])
    })?;
    let plain = opened.into_plaintext().map_err(|_| {
        ResealRowOutcome::Quarantined(vec![QuarantineReason::UnknownEnvelopeFormat])
    })?;
    Ok((plain, header.body_generation.saturating_add(1)))
}

fn seal_and_verify_v2(
    plaintext: &str,
    binding: &ModelVaultBinding,
    target_key: &ModelVaultMasterKey,
) -> Result<crate::SealedModelEnvelope, ResealError> {
    let sealed = seal_v2(plaintext, binding, target_key)?;
    let verify_ring = ModelVaultKeyRing::with_single(target_key.clone());
    let opened = open_v2(&sealed.bytes, binding, &verify_ring, None)?;
    if opened.plaintext_str()? != plaintext.trim() {
        return Err(ResealError::Vault(VaultError::AuthenticationFailed));
    }
    Ok(sealed)
}

async fn record_cutover_in_tx(conn: &mut PgConnection) -> Result<(), ResealError> {
    sqlx::query(
        "INSERT INTO model_vault_cutover_state (id) VALUES (true) ON CONFLICT (id) DO NOTHING",
    )
    .execute(&mut *conn)
    .await
    .map_err(DbError::from)?;
    Ok(())
}

type PrimaryLockRow = (
    Uuid,
    String,
    String,
    Option<String>,
    Vec<u8>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    i64,
);

/// Reseal the singleton `provider_link` row under `FOR UPDATE` lock with
/// revision and revocation re-verification.
pub async fn reseal_primary_row_in_pg(
    pool: &PgPool,
    cfg: &ResealConfig,
    expected_credential_id: Uuid,
    expected_updated_at_ms: i64,
) -> Result<ResealRowOutcome, ResealError> {
    let mut tx = pool.begin().await.map_err(DbError::from)?;
    assert_worker_role(&mut tx).await?;

    let locked: Option<PrimaryLockRow> = sqlx::query_as(
        "SELECT credential_id, base_url, mode, provider_format, \
                COALESCE(bearer_ciphertext, ''::bytea), \
                envelope_format, envelope_body_generation, envelope_wrap_generation, \
                envelope_master_key_ref, sealed_envelope, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link WHERE id = true FOR UPDATE",
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(DbError::from)?;

    let Some((
        cred_id,
        base_url,
        mode,
        provider_format,
        legacy_ct,
        env_fmt,
        body_gen,
        wrap_gen,
        key_ref,
        sealed_env,
        updated_at_ms,
    )) = locked
    else {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevoked);
    };

    if cred_id != expected_credential_id || updated_at_ms != expected_updated_at_ms {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevisionMismatch);
    }

    let columns = ModelEnvelopeColumns {
        envelope_format: env_fmt,
        body_generation: body_gen,
        wrap_generation: wrap_gen,
        master_key_ref: key_ref,
        sealed_envelope: sealed_env,
    };
    if is_already_at_target(&columns, &cfg.active_master_key) {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::AlreadyCurrent);
    }

    let inv = inventory_model_vault_rows(
        &[LegacyInventoryRow {
            source_table: LegacyRowTable::ProviderLink,
            row_id: cred_id,
            owner_scope: LegacyOwnerScope::Installation,
            owner_ledger_valid: true,
            base_url: base_url.clone(),
            expected_ledger_endpoint_label: None,
            mode: Some(mode),
            enabled: Some(true),
            personal_format: None,
            revoked: false,
            legacy_version_byte: legacy_ct.first().copied(),
            envelope: columns.clone(),
        }],
        &cfg.environment,
        cfg.allow_local_loopback,
        &cfg.egress,
    );
    if let Some(q) = inv.quarantine.first() {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::Quarantined(q.reasons.clone()));
    }

    let opened = open_existing_for_reseal(
        &columns,
        &legacy_ct,
        |old_body_gen| ModelVaultBinding {
            installation_id: cfg.installation_id.clone(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: cred_id,
            provider: provider_format
                .clone()
                .unwrap_or_else(|| "openai".to_string()),
            allowed_destination: base_url.clone(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: old_body_gen,
            scope: ModelCredentialScope::Installation,
        },
        cfg,
    );
    let (plaintext, next_body_gen) = match opened {
        Ok(v) => v,
        Err(outcome) => {
            tx.rollback().await.map_err(DbError::from)?;
            return Ok(outcome);
        }
    };

    let resolved_provider = infer_provider_label(provider_format.as_deref(), &plaintext);
    let new_binding = ModelVaultBinding {
        installation_id: cfg.installation_id.clone(),
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        credential_row_id: cred_id,
        provider: resolved_provider.clone(),
        allowed_destination: base_url.clone(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: next_body_gen,
        scope: ModelCredentialScope::Installation,
    };
    let sealed = seal_and_verify_v2(&plaintext, &new_binding, &cfg.active_master_key)?;

    let updated = sqlx::query(
        "UPDATE provider_link \
            SET bearer_ciphertext = NULL, \
                provider_format = $1, \
                envelope_format = $2, \
                envelope_body_generation = $3, \
                envelope_wrap_generation = $4, \
                envelope_master_key_ref = $5, \
                sealed_envelope = $6, \
                updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond') \
          WHERE id = true \
            AND credential_id = $7 \
            AND floor(extract(epoch from updated_at) * 1000)::bigint = $8",
    )
    .bind(&resolved_provider)
    .bind(sealed.format)
    .bind(sealed.body_generation)
    .bind(sealed.wrap_generation)
    .bind(&sealed.master_key_ref)
    .bind(&sealed.bytes)
    .bind(cred_id)
    .bind(expected_updated_at_ms)
    .execute(&mut *tx)
    .await
    .map_err(DbError::from)?;

    if updated.rows_affected() != 1 {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevisionMismatch);
    }
    record_cutover_in_tx(&mut tx).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(ResealRowOutcome::Resealed)
}

type ChainLockRow = (
    Uuid,
    String,
    String,
    bool,
    Option<String>,
    Vec<u8>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    i64,
);

/// Reseal one `provider_link_chain` hop (enabled OR disabled) under `FOR UPDATE`
/// lock, preserving its immutable row `id` regardless of `position`.
pub async fn reseal_chain_row_in_pg(
    pool: &PgPool,
    cfg: &ResealConfig,
    row_id: Uuid,
    expected_updated_at_ms: i64,
) -> Result<ResealRowOutcome, ResealError> {
    let mut tx = pool.begin().await.map_err(DbError::from)?;
    assert_worker_role(&mut tx).await?;

    let locked: Option<ChainLockRow> = sqlx::query_as(
        "SELECT id, base_url, mode, enabled, provider_format, \
                COALESCE(bearer_ciphertext, ''::bytea), \
                envelope_format, envelope_body_generation, envelope_wrap_generation, \
                envelope_master_key_ref, sealed_envelope, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link_chain WHERE id = $1 FOR UPDATE",
    )
    .bind(row_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(DbError::from)?;

    let Some((
        id,
        base_url,
        mode,
        enabled,
        provider_format,
        legacy_ct,
        env_fmt,
        body_gen,
        wrap_gen,
        key_ref,
        sealed_env,
        updated_at_ms,
    )) = locked
    else {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevoked);
    };

    if updated_at_ms != expected_updated_at_ms {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevisionMismatch);
    }

    let columns = ModelEnvelopeColumns {
        envelope_format: env_fmt,
        body_generation: body_gen,
        wrap_generation: wrap_gen,
        master_key_ref: key_ref,
        sealed_envelope: sealed_env,
    };
    if is_already_at_target(&columns, &cfg.active_master_key) {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::AlreadyCurrent);
    }

    let inv = inventory_model_vault_rows(
        &[LegacyInventoryRow {
            source_table: LegacyRowTable::ProviderLinkChain,
            row_id: id,
            owner_scope: LegacyOwnerScope::Installation,
            owner_ledger_valid: true,
            base_url: base_url.clone(),
            expected_ledger_endpoint_label: None,
            mode: Some(mode),
            enabled: Some(enabled),
            personal_format: None,
            revoked: false,
            legacy_version_byte: legacy_ct.first().copied(),
            envelope: columns.clone(),
        }],
        &cfg.environment,
        cfg.allow_local_loopback,
        &cfg.egress,
    );
    if let Some(q) = inv.quarantine.first() {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::Quarantined(q.reasons.clone()));
    }

    let opened = open_existing_for_reseal(
        &columns,
        &legacy_ct,
        |old_body_gen| ModelVaultBinding {
            installation_id: cfg.installation_id.clone(),
            purpose: ModelCredentialPurpose::InstanceTeamFallback,
            credential_row_id: id,
            provider: provider_format
                .clone()
                .unwrap_or_else(|| "openai".to_string()),
            allowed_destination: base_url.clone(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: old_body_gen,
            scope: ModelCredentialScope::Installation,
        },
        cfg,
    );
    let (plaintext, next_body_gen) = match opened {
        Ok(v) => v,
        Err(outcome) => {
            tx.rollback().await.map_err(DbError::from)?;
            return Ok(outcome);
        }
    };

    let resolved_provider = infer_provider_label(provider_format.as_deref(), &plaintext);
    let new_binding = ModelVaultBinding {
        installation_id: cfg.installation_id.clone(),
        purpose: ModelCredentialPurpose::InstanceTeamFallback,
        credential_row_id: id,
        provider: resolved_provider.clone(),
        allowed_destination: base_url.clone(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: next_body_gen,
        scope: ModelCredentialScope::Installation,
    };
    let sealed = seal_and_verify_v2(&plaintext, &new_binding, &cfg.active_master_key)?;

    let updated = sqlx::query(
        "UPDATE provider_link_chain \
            SET bearer_ciphertext = NULL, \
                provider_format = $1, \
                envelope_format = $2, \
                envelope_body_generation = $3, \
                envelope_wrap_generation = $4, \
                envelope_master_key_ref = $5, \
                sealed_envelope = $6, \
                updated_at = greatest(clock_timestamp(), updated_at + interval '1 millisecond') \
          WHERE id = $7 \
            AND floor(extract(epoch from updated_at) * 1000)::bigint = $8",
    )
    .bind(&resolved_provider)
    .bind(sealed.format)
    .bind(sealed.body_generation)
    .bind(sealed.wrap_generation)
    .bind(&sealed.master_key_ref)
    .bind(&sealed.bytes)
    .bind(id)
    .bind(expected_updated_at_ms)
    .execute(&mut *tx)
    .await
    .map_err(DbError::from)?;

    if updated.rows_affected() != 1 {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevisionMismatch);
    }
    record_cutover_in_tx(&mut tx).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(ResealRowOutcome::Resealed)
}

type PersonalLockRow = (
    Uuid,
    Uuid,
    Uuid,
    String,
    String,
    bool,
    bool,
    Vec<u8>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
);

/// Reseal one active `personal_provider_link` row under `FOR UPDATE` lock.
/// Re-checks `revoked_at IS NULL`, owner/destination ledger validity, revision,
/// and old/new master fingerprint uniqueness before committing.
pub async fn reseal_personal_row_in_pg(
    pool: &PgPool,
    cfg: &ResealConfig,
    row_id: Uuid,
    expected_envelope_format: i16,
    expected_wrap_gen: Option<i32>,
) -> Result<ResealRowOutcome, ResealError> {
    let mut tx = pool.begin().await.map_err(DbError::from)?;
    assert_worker_role(&mut tx).await?;
    sqlx::query("SET LOCAL app.model_vault_reseal = 'on'")
        .execute(&mut *tx)
        .await
        .map_err(DbError::from)?;

    let locked: Option<PersonalLockRow> = sqlx::query_as(
        "SELECT p.id, p.workspace_id, p.owner_member_id, p.format, p.base_url, \
                (p.revoked_at IS NOT NULL) AS revoked, \
                EXISTS ( \
                  SELECT 1 FROM member m \
                  JOIN workspace_membership wm \
                    ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                 WHERE m.id = p.owner_member_id \
                   AND m.workspace_id = p.workspace_id \
                   AND m.kind = 'human' \
                   AND m.status = 'active' \
                   AND m.deleted_at IS NULL \
                   AND wm.role <> 'guest' \
                ) AS owner_valid, \
                COALESCE(p.bearer_ciphertext, ''::bytea), \
                p.envelope_format, p.envelope_body_generation, p.envelope_wrap_generation, \
                p.envelope_master_key_ref, p.sealed_envelope \
           FROM personal_provider_link p \
          WHERE p.id = $1 FOR UPDATE",
    )
    .bind(row_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(DbError::from)?;

    let Some((
        id,
        workspace_id,
        owner_member_id,
        format,
        base_url,
        revoked,
        owner_valid,
        legacy_ct,
        env_fmt,
        body_gen,
        wrap_gen,
        key_ref,
        sealed_env,
    )) = locked
    else {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevoked);
    };

    if revoked {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevoked);
    }

    let columns = ModelEnvelopeColumns {
        envelope_format: env_fmt,
        body_generation: body_gen,
        wrap_generation: wrap_gen,
        master_key_ref: key_ref,
        sealed_envelope: sealed_env,
    };
    if is_already_at_target(&columns, &cfg.active_master_key) {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::AlreadyCurrent);
    }
    if env_fmt != expected_envelope_format || wrap_gen != expected_wrap_gen {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevisionMismatch);
    }

    let inv = inventory_model_vault_rows(
        &[LegacyInventoryRow {
            source_table: LegacyRowTable::PersonalProviderLink,
            row_id: id,
            owner_scope: LegacyOwnerScope::Personal {
                workspace_id,
                owner_member_id,
            },
            owner_ledger_valid: owner_valid,
            base_url: base_url.clone(),
            expected_ledger_endpoint_label: None,
            mode: None,
            enabled: None,
            personal_format: Some(format.clone()),
            revoked: false,
            legacy_version_byte: legacy_ct.first().copied(),
            envelope: columns.clone(),
        }],
        &cfg.environment,
        cfg.allow_local_loopback,
        &cfg.egress,
    );
    if let Some(q) = inv.quarantine.first() {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::Quarantined(q.reasons.clone()));
    }

    let opened = open_existing_for_reseal(
        &columns,
        &legacy_ct,
        |old_body_gen| ModelVaultBinding {
            installation_id: cfg.installation_id.clone(),
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            credential_row_id: id,
            provider: format.clone(),
            allowed_destination: base_url.clone(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: old_body_gen,
            scope: ModelCredentialScope::Personal {
                workspace_id,
                owner_member_id,
            },
        },
        cfg,
    );
    let (plaintext, next_body_gen) = match opened {
        Ok(v) => v,
        Err(outcome) => {
            tx.rollback().await.map_err(DbError::from)?;
            return Ok(outcome);
        }
    };

    let active_secret = cfg.active_master_key.secret_str()?;
    let mut prev_masters = cfg.previous_fingerprint_masters.clone();
    if !prev_masters.iter().any(|m| m == &cfg.legacy_master_key) {
        prev_masters.push(cfg.legacy_master_key.clone());
    }
    let candidate_fps = collect_candidate_fingerprints(&plaintext, active_secret, &prev_masters);
    let dup: bool = sqlx::query_scalar(
        "SELECT EXISTS( \
           SELECT 1 FROM personal_provider_link \
            WHERE revoked_at IS NULL \
              AND id <> $1 \
              AND key_fingerprint = ANY($2) \
         )",
    )
    .bind(id)
    .bind(&candidate_fps)
    .fetch_one(&mut *tx)
    .await
    .map_err(DbError::from)?;
    if dup {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictFingerprintDuplicate);
    }

    let new_fp = key_fingerprint(&plaintext, active_secret);
    let new_binding = ModelVaultBinding {
        installation_id: cfg.installation_id.clone(),
        purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
        credential_row_id: id,
        provider: format,
        allowed_destination: base_url,
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: next_body_gen,
        scope: ModelCredentialScope::Personal {
            workspace_id,
            owner_member_id,
        },
    };
    let sealed = seal_and_verify_v2(&plaintext, &new_binding, &cfg.active_master_key)?;

    let updated = sqlx::query(
        "UPDATE personal_provider_link \
            SET bearer_ciphertext = NULL, \
                key_fingerprint = $1, \
                envelope_format = $2, \
                envelope_body_generation = $3, \
                envelope_wrap_generation = $4, \
                envelope_master_key_ref = $5, \
                sealed_envelope = $6 \
          WHERE id = $7 \
            AND revoked_at IS NULL",
    )
    .bind(&new_fp)
    .bind(sealed.format)
    .bind(sealed.body_generation)
    .bind(sealed.wrap_generation)
    .bind(&sealed.master_key_ref)
    .bind(&sealed.bytes)
    .bind(id)
    .execute(&mut *tx)
    .await
    .map_err(DbError::from)?;

    if updated.rows_affected() != 1 {
        tx.rollback().await.map_err(DbError::from)?;
        return Ok(ResealRowOutcome::ConflictRevoked);
    }
    record_cutover_in_tx(&mut tx).await?;
    tx.commit().await.map_err(DbError::from)?;
    Ok(ResealRowOutcome::Resealed)
}

/// Reseal every eligible row across `provider_link`, `provider_link_chain`
/// (including disabled backups), and active `personal_provider_link`.
///
/// Interruptible via `cfg.max_rows`; resuming skips already-migrated rows and
/// never touches revoked or unknown-format rows.
pub async fn reseal_model_vault_in_pg(
    pool: &PgPool,
    cfg: &ResealConfig,
) -> Result<ResealReport, ResealError> {
    let mut conn = pool.acquire().await.map_err(DbError::from)?;
    assert_worker_role(&mut conn).await?;

    let primary: Option<(Uuid, i64)> = sqlx::query_as(
        "SELECT credential_id, floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link WHERE id = true",
    )
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let chains: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT id, floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link_chain ORDER BY position ASC, id ASC",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let personals: Vec<(Uuid, bool, i16, Option<i32>)> = sqlx::query_as(
        "SELECT id, (revoked_at IS NOT NULL), envelope_format, envelope_wrap_generation \
           FROM personal_provider_link ORDER BY issued_at ASC, id ASC",
    )
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)?;
    drop(conn);

    let mut report = ResealReport::default();

    if let Some((cred_id, updated_ms)) = primary {
        if cfg.max_rows.is_some_and(|cap| report.resealed >= cap) {
            report.push(
                LegacyRowTable::ProviderLink,
                cred_id,
                ResealRowOutcome::StoppedByLimit,
            );
            return Ok(report);
        }
        let outcome = reseal_primary_row_in_pg(pool, cfg, cred_id, updated_ms).await?;
        report.push(LegacyRowTable::ProviderLink, cred_id, outcome);
    }

    for (id, updated_ms) in chains {
        if cfg.max_rows.is_some_and(|cap| report.resealed >= cap) {
            report.push(
                LegacyRowTable::ProviderLinkChain,
                id,
                ResealRowOutcome::StoppedByLimit,
            );
            return Ok(report);
        }
        let outcome = reseal_chain_row_in_pg(pool, cfg, id, updated_ms).await?;
        report.push(LegacyRowTable::ProviderLinkChain, id, outcome);
    }

    for (id, revoked, env_fmt, wrap_gen) in personals {
        if revoked {
            report.push(
                LegacyRowTable::PersonalProviderLink,
                id,
                ResealRowOutcome::SkippedRevoked,
            );
            continue;
        }
        if cfg.max_rows.is_some_and(|cap| report.resealed >= cap) {
            report.push(
                LegacyRowTable::PersonalProviderLink,
                id,
                ResealRowOutcome::StoppedByLimit,
            );
            return Ok(report);
        }
        let outcome = reseal_personal_row_in_pg(pool, cfg, id, env_fmt, wrap_gen).await?;
        report.push(LegacyRowTable::PersonalProviderLink, id, outcome);
    }

    Ok(report)
}

// ---------------------------------------------------------------------------
// DB-external monotonic change epoch & revocation ledger (ADR-0228 line 176 & 285)
// ---------------------------------------------------------------------------

/// Workspace-scoped team key identity recorded in [`ExternalVaultEpochLedger`] (#7852).
///
/// Carrying `workspace_id` alongside `key_id` lets restore checks and reconciliation run
/// exclusively under `SET LOCAL ROLE momo_workspace_key_worker` + `SET LOCAL app.workspace_id`
/// under FORCE RLS while keeping BYPASSRLS `momo_worker` at zero direct privilege on
/// `workspace_provider_link`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokedWorkspaceTeamKey {
    pub workspace_id: Uuid,
    pub key_id: Uuid,
}

/// Non-secret DB-external ledger stored alongside the model master key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalVaultEpochLedger {
    pub schema: String,
    pub installation_id: String,
    pub change_epoch: u64,
    pub pending_epoch: Option<u64>,
    pub revoked_personal_link_ids: BTreeSet<Uuid>,
    pub revoked_primary_credential_ids: BTreeSet<Uuid>,
    pub revoked_chain_entry_ids: BTreeSet<Uuid>,
    #[serde(default)]
    pub revoked_workspace_team_keys: BTreeSet<RevokedWorkspaceTeamKey>,
}

impl ExternalVaultEpochLedger {
    pub fn empty(installation_id: impl Into<String>) -> Self {
        Self {
            schema: EXTERNAL_EPOCH_LEDGER_SCHEMA.to_string(),
            installation_id: installation_id.into(),
            change_epoch: 0,
            pending_epoch: None,
            revoked_personal_link_ids: BTreeSet::new(),
            revoked_primary_credential_ids: BTreeSet::new(),
            revoked_chain_entry_ids: BTreeSet::new(),
            revoked_workspace_team_keys: BTreeSet::new(),
        }
    }

    /// Deterministic SHA-256 hex digest over all recorded revocations.
    pub fn revocation_digest(&self) -> String {
        let mut h = Sha256::new();
        h.update(b"oort.model_vault.revocations.v1\0");
        h.update(self.installation_id.as_bytes());
        h.update(b"\0personal:");
        for id in &self.revoked_personal_link_ids {
            h.update(id.as_bytes());
        }
        h.update(b"\0primary:");
        for id in &self.revoked_primary_credential_ids {
            h.update(id.as_bytes());
        }
        h.update(b"\0chain:");
        for id in &self.revoked_chain_entry_ids {
            h.update(id.as_bytes());
        }
        // Only append the workspace_team section when non-empty so existing #7793
        // ledgers with zero workspace team key revocations preserve identical digests.
        if !self.revoked_workspace_team_keys.is_empty() {
            h.update(b"\0workspace_team:");
            for entry in &self.revoked_workspace_team_keys {
                h.update(entry.workspace_id.as_bytes());
                h.update(entry.key_id.as_bytes());
            }
        }
        let digest = h.finalize();
        let mut hex = String::with_capacity(64);
        for b in digest {
            hex.push_str(&format!("{b:02x}"));
        }
        hex
    }

    pub fn load(path: &Path) -> Result<Self, EpochLedgerError> {
        let bytes = fs::read(path).map_err(|_| EpochLedgerError::ExternalLedgerIo)?;
        let parsed: Self =
            serde_json::from_slice(&bytes).map_err(|_| EpochLedgerError::ExternalLedgerCorrupt)?;
        if parsed.schema != EXTERNAL_EPOCH_LEDGER_SCHEMA || parsed.installation_id.trim().is_empty()
        {
            return Err(EpochLedgerError::ExternalLedgerCorrupt);
        }
        Ok(parsed)
    }

    pub fn save_atomic(&self, path: &Path) -> Result<(), EpochLedgerError> {
        let bytes =
            serde_json::to_vec_pretty(self).map_err(|_| EpochLedgerError::ExternalLedgerCorrupt)?;
        let tmp_name = format!(
            ".{}.tmp.{}.{}",
            path.file_name().and_then(|s| s.to_str()).unwrap_or("epoch"),
            std::process::id(),
            Uuid::new_v4().simple()
        );
        let tmp_path = path
            .parent()
            .map(|p| p.join(&tmp_name))
            .unwrap_or_else(|| Path::new(&tmp_name).to_path_buf());
        let mut file =
            fs::File::create(&tmp_path).map_err(|_| EpochLedgerError::ExternalLedgerIo)?;
        file.write_all(&bytes)
            .map_err(|_| EpochLedgerError::ExternalLedgerIo)?;
        file.sync_all()
            .map_err(|_| EpochLedgerError::ExternalLedgerIo)?;
        drop(file);
        fs::rename(&tmp_path, path).map_err(|_| EpochLedgerError::ExternalLedgerIo)?;
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultRevocationEvent {
    PersonalKey(Uuid),
    TeamPrimary(Uuid),
    TeamFallback(Uuid),
    WorkspaceTeamKey { workspace_id: Uuid, key_id: Uuid },
    EpochBumpOnly,
}

#[derive(Debug, thiserror::Error)]
pub enum EpochLedgerError {
    #[error("external vault epoch ledger file could not be read or written")]
    ExternalLedgerIo,
    #[error("external vault epoch ledger file is malformed")]
    ExternalLedgerCorrupt,
    #[error("existing installation cannot initialize a fresh empty epoch ledger")]
    ExistingInstallationRefused,
    #[error("epoch ledger installation id does not match")]
    InstallationMismatch,
    #[error("unreconciled pending epoch mutation blocks further changes")]
    PendingMutationPresent,
    #[error(
        "model vault DB epoch and external ledger are out of sync; restore reconciliation required"
    )]
    RestoreSyncRequired,
    #[error("database error during epoch ledger operation: {0}")]
    Db(#[from] DbError),
    #[error("epoch ledger operation requires {MODEL_VAULT_INVENTORY_ROLE}")]
    UnauthorizedRole,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct VaultEpochStatus {
    pub change_epoch: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum VaultEpochBlocked {
    ExternalLedgerUnavailable,
    InstallationMismatch,
    PendingMutationUnreconciled,
    DbEpochMissing,
    DbEpochBehind { db_epoch: u64, external_epoch: u64 },
    DbEpochAhead { db_epoch: u64, external_epoch: u64 },
    RevocationDigestMismatch,
    UnappliedRevocations { count: usize },
    DbReadError,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RestoreReconcileReport {
    pub aligned_epoch: u64,
    pub personal_revocations_applied: u64,
    pub primary_revocations_applied: u64,
    pub chain_revocations_applied: u64,
    pub workspace_team_revocations_applied: u64,
    pub verified_active_rows: usize,
    pub quarantined_rows: usize,
    pub inventory: ModelVaultLegacyInventory,
}

/// Session-level PostgreSQL advisory lock guard on a single pooled connection
/// serializing external epoch ledger read → Phase 1 write → DB tx (`FOR UPDATE`)
/// → commit → Phase 2 finalize without requiring a second pool connection.
///
/// Dropping the guard without calling [`unlock`] detaches and closes the
/// underlying session so a locked connection is never returned to the pool.
pub struct VaultEpochLockGuard {
    conn: Option<sqlx::pool::PoolConnection<sqlx::Postgres>>,
}

impl VaultEpochLockGuard {
    pub async fn begin(
        &mut self,
    ) -> Result<sqlx::Transaction<'_, sqlx::Postgres>, EpochLedgerError> {
        let conn = self
            .conn
            .as_mut()
            .ok_or_else(|| EpochLedgerError::Db(DbError::Sqlx(sqlx::Error::PoolClosed)))?;
        conn.begin()
            .await
            .map_err(|e| EpochLedgerError::Db(e.into()))
    }

    pub async fn unlock(mut self) {
        if let Some(mut conn) = self.conn.take() {
            if sqlx::query("SELECT pg_advisory_unlock(hashtextextended($1, 0))")
                .bind(MODEL_VAULT_EPOCH_LOCK_DOMAIN)
                .execute(&mut *conn)
                .await
                .is_err()
            {
                drop(conn.detach());
            }
        }
    }
}

impl Drop for VaultEpochLockGuard {
    fn drop(&mut self) {
        if let Some(conn) = self.conn.take() {
            drop(conn.detach());
        }
    }
}

/// Acquire the installation-wide advisory lock serializing all external epoch
/// ledger transitions (ADR-0228 line 176 & #7793).
pub async fn acquire_vault_epoch_lock(
    pool: &PgPool,
) -> Result<VaultEpochLockGuard, EpochLedgerError> {
    let mut conn = pool.acquire().await.map_err(DbError::from)?;
    sqlx::query("SELECT pg_advisory_lock(hashtextextended($1, 0))")
        .bind(MODEL_VAULT_EPOCH_LOCK_DOMAIN)
        .execute(&mut *conn)
        .await
        .map_err(DbError::from)?;
    Ok(VaultEpochLockGuard { conn: Some(conn) })
}

async fn count_unapplied_revocations_in_conn(
    conn: &mut PgConnection,
    ledger: &ExternalVaultEpochLedger,
) -> Result<usize, DbError> {
    let mut unapplied = 0usize;
    if !ledger.revoked_personal_link_ids.is_empty() {
        let ids: Vec<Uuid> = ledger.revoked_personal_link_ids.iter().copied().collect();
        let active_revoked: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM personal_provider_link \
              WHERE id = ANY($1) AND revoked_at IS NULL",
        )
        .bind(&ids)
        .fetch_one(&mut *conn)
        .await?;
        unapplied += usize::try_from(active_revoked).unwrap_or(1);
    }
    if !ledger.revoked_primary_credential_ids.is_empty() {
        let ids: Vec<Uuid> = ledger
            .revoked_primary_credential_ids
            .iter()
            .copied()
            .collect();
        let active_primary: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM provider_link WHERE id = true AND credential_id = ANY($1)",
        )
        .bind(&ids)
        .fetch_one(&mut *conn)
        .await?;
        unapplied += usize::try_from(active_primary).unwrap_or(1);
    }
    if !ledger.revoked_chain_entry_ids.is_empty() {
        let ids: Vec<Uuid> = ledger.revoked_chain_entry_ids.iter().copied().collect();
        let active_chain: i64 =
            sqlx::query_scalar("SELECT count(*) FROM provider_link_chain WHERE id = ANY($1)")
                .bind(&ids)
                .fetch_one(&mut *conn)
                .await?;
        unapplied += usize::try_from(active_chain).unwrap_or(1);
    }
    if !ledger.revoked_workspace_team_keys.is_empty() {
        let mut by_ws: BTreeMap<Uuid, Vec<Uuid>> = BTreeMap::new();
        for entry in &ledger.revoked_workspace_team_keys {
            by_ws
                .entry(entry.workspace_id)
                .or_default()
                .push(entry.key_id);
        }
        for (ws_id, key_ids) in by_ws {
            let active_ws: i64 = run_as_worker_workspace_key_in_tx(conn, ws_id, move |ws_conn| {
                let key_ids = key_ids.clone();
                Box::pin(async move {
                    let count: i64 = sqlx::query_scalar(
                        "SELECT count(*) FROM workspace_provider_link \
                          WHERE workspace_id = $1 AND id = ANY($2) AND revoked_at IS NULL",
                    )
                    .bind(ws_id)
                    .bind(&key_ids)
                    .fetch_one(&mut *ws_conn)
                    .await?;
                    Ok(count)
                })
            })
            .await?;
            unapplied += usize::try_from(active_ws).unwrap_or(1);
        }
    }
    Ok(unapplied)
}

/// Verified, row-locked external epoch state ready to stage a monotonic bump
/// right before committing the surrounding DB transaction.
pub struct PreparedVaultEpoch {
    ledger: ExternalVaultEpochLedger,
    path: PathBuf,
}

/// External epoch mutation whose Phase 1 pending marker and DB row have been
/// written; call [`finalize`] immediately after `tx.commit()` while still
/// holding [`VaultEpochLockGuard`].
pub struct StagedVaultEpoch {
    ledger: ExternalVaultEpochLedger,
    path: PathBuf,
    next_epoch: u64,
}

/// Lock `model_vault_change_epoch FOR UPDATE` inside `tx` and verify the DB
/// matches the external ledger with zero pending or unapplied revocations.
/// Must be called while holding [`VaultEpochLockGuard`].
pub async fn prepare_vault_epoch_in_tx(
    conn: &mut PgConnection,
    path: &Path,
    installation_id: &str,
) -> Result<PreparedVaultEpoch, EpochLedgerError> {
    assert_worker_role(conn)
        .await
        .map_err(|_| EpochLedgerError::UnauthorizedRole)?;

    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT change_epoch, last_revocation_digest \
           FROM model_vault_change_epoch WHERE id = true FOR UPDATE",
    )
    .fetch_optional(&mut *conn)
    .await
    .map_err(DbError::from)?;

    let ledger = ExternalVaultEpochLedger::load(path)?;
    if ledger.installation_id != installation_id {
        return Err(EpochLedgerError::InstallationMismatch);
    }
    if ledger.pending_epoch.is_some() {
        return Err(EpochLedgerError::PendingMutationPresent);
    }
    let Some((db_epoch_raw, db_digest)) = row else {
        return Err(EpochLedgerError::RestoreSyncRequired);
    };
    let Ok(db_epoch) = u64::try_from(db_epoch_raw) else {
        return Err(EpochLedgerError::RestoreSyncRequired);
    };
    if db_epoch != ledger.change_epoch || db_digest != ledger.revocation_digest() {
        return Err(EpochLedgerError::RestoreSyncRequired);
    }
    if count_unapplied_revocations_in_conn(conn, &ledger).await? > 0 {
        return Err(EpochLedgerError::RestoreSyncRequired);
    }

    Ok(PreparedVaultEpoch {
        ledger,
        path: path.to_path_buf(),
    })
}

impl PreparedVaultEpoch {
    /// Persist Phase 1 (`pending_epoch`) to the external ledger and update DB
    /// `model_vault_change_epoch` in the active transaction.
    pub async fn stage_in_tx(
        mut self,
        conn: &mut PgConnection,
        events: &[VaultRevocationEvent],
    ) -> Result<StagedVaultEpoch, EpochLedgerError> {
        let next_epoch = self.ledger.change_epoch.saturating_add(1);
        self.ledger.pending_epoch = Some(next_epoch);
        for event in events {
            match *event {
                VaultRevocationEvent::PersonalKey(id) => {
                    self.ledger.revoked_personal_link_ids.insert(id);
                }
                VaultRevocationEvent::TeamPrimary(id) => {
                    self.ledger.revoked_primary_credential_ids.insert(id);
                }
                VaultRevocationEvent::TeamFallback(id) => {
                    self.ledger.revoked_chain_entry_ids.insert(id);
                }
                VaultRevocationEvent::WorkspaceTeamKey {
                    workspace_id,
                    key_id,
                } => {
                    self.ledger
                        .revoked_workspace_team_keys
                        .insert(RevokedWorkspaceTeamKey {
                            workspace_id,
                            key_id,
                        });
                }
                VaultRevocationEvent::EpochBumpOnly => {}
            }
        }
        let digest = self.ledger.revocation_digest();
        // Phase 1: persist pending epoch externally BEFORE committing DB.
        self.ledger.save_atomic(&self.path)?;

        sqlx::query(
            "INSERT INTO model_vault_change_epoch (id, change_epoch, last_revocation_digest, updated_at) \
             VALUES (true, $1, $2, now()) \
             ON CONFLICT (id) DO UPDATE \
                SET change_epoch = EXCLUDED.change_epoch, \
                    last_revocation_digest = EXCLUDED.last_revocation_digest, \
                    updated_at = now()",
        )
        .bind(i64::try_from(next_epoch).unwrap_or(i64::MAX))
        .bind(&digest)
        .execute(&mut *conn)
        .await
        .map_err(DbError::from)?;

        Ok(StagedVaultEpoch {
            ledger: self.ledger,
            path: self.path,
            next_epoch,
        })
    }
}

impl StagedVaultEpoch {
    /// Phase 2: finalize the external ledger after DB `tx.commit()` succeeded.
    pub fn finalize(mut self) -> Result<u64, EpochLedgerError> {
        self.ledger.change_epoch = self.next_epoch;
        self.ledger.pending_epoch = None;
        self.ledger.save_atomic(&self.path)?;
        Ok(self.next_epoch)
    }
}

/// Initialize a brand-new empty DB and external epoch ledger together.
/// Refuses if the DB already holds any keys or a non-zero epoch (ADR-0228 line 176).
pub async fn initialize_epoch_ledger_in_pg(
    pool: &PgPool,
    installation_id: &str,
    path: &Path,
) -> Result<ExternalVaultEpochLedger, EpochLedgerError> {
    let mut guard = acquire_vault_epoch_lock(pool).await?;
    let result = async {
        let mut tx = guard.begin().await?;
        assert_worker_role(&mut tx)
            .await
            .map_err(|_| EpochLedgerError::UnauthorizedRole)?;

        let mut existing_keys_or_epoch: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM provider_link) \
                 OR EXISTS(SELECT 1 FROM provider_link_chain) \
                 OR EXISTS(SELECT 1 FROM personal_provider_link) \
                 OR EXISTS(SELECT 1 FROM model_vault_change_epoch WHERE change_epoch > 0)",
        )
        .fetch_one(&mut *tx)
        .await
        .map_err(DbError::from)?;
        if !existing_keys_or_epoch {
            let workspace_ids: Vec<Uuid> = sqlx::query_scalar("SELECT id FROM workspace")
                .fetch_all(&mut *tx)
                .await
                .map_err(DbError::from)?;
            for ws_id in workspace_ids {
                let has_ws_key = run_as_worker_workspace_key_in_tx(&mut tx, ws_id, move |ws_conn| {
                    Box::pin(async move {
                        let exists: bool = sqlx::query_scalar(
                            "SELECT EXISTS(SELECT 1 FROM workspace_provider_link WHERE workspace_id = $1)",
                        )
                        .bind(ws_id)
                        .fetch_one(&mut *ws_conn)
                        .await?;
                        Ok(exists)
                    })
                })
                .await?;
                if has_ws_key {
                    existing_keys_or_epoch = true;
                    break;
                }
            }
        }
        if existing_keys_or_epoch {
            tx.rollback().await.map_err(DbError::from)?;
            return Err(EpochLedgerError::ExistingInstallationRefused);
        }

        let ledger = ExternalVaultEpochLedger::empty(installation_id);
        let digest = ledger.revocation_digest();
        sqlx::query(
            "INSERT INTO model_vault_change_epoch (id, change_epoch, last_revocation_digest) \
             VALUES (true, 0, $1) \
             ON CONFLICT (id) DO UPDATE \
                SET change_epoch = 0, last_revocation_digest = EXCLUDED.last_revocation_digest, updated_at = now()",
        )
        .bind(&digest)
        .execute(&mut *tx)
        .await
        .map_err(DbError::from)?;

        ledger.save_atomic(path)?;
        tx.commit().await.map_err(DbError::from)?;
        Ok(ledger)
    }
    .await;
    guard.unlock().await;
    result
}

/// Record a monotonic credential mutation / revocation in BOTH the external
/// ledger and DB using a crash-safe pending marker, serialized under both the
/// PostgreSQL advisory lock and `model_vault_change_epoch FOR UPDATE`.
pub async fn record_vault_revocation_epoch_in_pg(
    pool: &PgPool,
    path: &Path,
    installation_id: &str,
    event: VaultRevocationEvent,
) -> Result<u64, EpochLedgerError> {
    let mut guard = acquire_vault_epoch_lock(pool).await?;
    let result = async {
        let mut tx = guard.begin().await?;
        let prepared = prepare_vault_epoch_in_tx(&mut tx, path, installation_id).await?;

        match event {
            VaultRevocationEvent::PersonalKey(id) => {
                sqlx::query(
                    "UPDATE personal_provider_link SET revoked_at = COALESCE(revoked_at, now()) WHERE id = $1",
                )
                .bind(id)
                .execute(&mut *tx)
                .await
                .map_err(DbError::from)?;
            }
            VaultRevocationEvent::TeamPrimary(id) => {
                sqlx::query("DELETE FROM provider_link WHERE id = true AND credential_id = $1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(DbError::from)?;
            }
            VaultRevocationEvent::TeamFallback(id) => {
                sqlx::query("DELETE FROM provider_link_chain WHERE id = $1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(DbError::from)?;
            }
            VaultRevocationEvent::WorkspaceTeamKey {
                workspace_id,
                key_id,
            } => {
                run_as_worker_workspace_key_in_tx(&mut tx, workspace_id, move |ws_conn| {
                    Box::pin(async move {
                        sqlx::query(
                            "UPDATE workspace_provider_link \
                                SET revoked_at = now(), \
                                    enabled = false, \
                                    revision = revision + 1, \
                                    updated_at = now() \
                              WHERE workspace_id = $1 AND id = $2 AND revoked_at IS NULL",
                        )
                        .bind(workspace_id)
                        .bind(key_id)
                        .execute(&mut *ws_conn)
                        .await?;
                        Ok(())
                    })
                })
                .await?;
            }
            VaultRevocationEvent::EpochBumpOnly => {}
        }

        let staged = prepared.stage_in_tx(&mut tx, &[event]).await?;
        tx.commit().await.map_err(DbError::from)?;
        staged.finalize()
    }
    .await;
    guard.unlock().await;
    result
}

/// Fail-closed gate run before any outbound model call, probe, or photo request
/// when an external epoch ledger path is configured (ADR-0228 line 176 & 285).
pub async fn verify_vault_epoch_gate_in_pg(
    pool: &PgPool,
    expected_installation_id: Option<&str>,
    path: &Path,
) -> Result<VaultEpochStatus, VaultEpochBlocked> {
    let ledger = ExternalVaultEpochLedger::load(path)
        .map_err(|_| VaultEpochBlocked::ExternalLedgerUnavailable)?;
    if let Some(expected_inst) = expected_installation_id {
        if ledger.installation_id != expected_inst {
            return Err(VaultEpochBlocked::InstallationMismatch);
        }
    }
    if ledger.pending_epoch.is_some() {
        return Err(VaultEpochBlocked::PendingMutationUnreconciled);
    }

    // Run the read-only epoch + unapplied-revocation check inside a transaction so
    // `SET LOCAL ROLE momo_workspace_key_worker` + `SET LOCAL app.workspace_id`
    // inside `count_unapplied_revocations_in_conn` stay transaction-scoped and
    // never leak to the pool.
    let mut tx = pool
        .begin()
        .await
        .map_err(|_| VaultEpochBlocked::DbReadError)?;
    let row: Option<(i64, String)> = sqlx::query_as(
        "SELECT change_epoch, last_revocation_digest \
           FROM model_vault_change_epoch WHERE id = true",
    )
    .fetch_optional(&mut *tx)
    .await
    .map_err(|_| VaultEpochBlocked::DbReadError)?;

    let Some((db_epoch_raw, db_digest)) = row else {
        let _ = tx.rollback().await;
        return Err(VaultEpochBlocked::DbEpochMissing);
    };
    let Ok(db_epoch) = u64::try_from(db_epoch_raw) else {
        let _ = tx.rollback().await;
        return Err(VaultEpochBlocked::DbEpochMissing);
    };
    if db_epoch < ledger.change_epoch {
        let _ = tx.rollback().await;
        return Err(VaultEpochBlocked::DbEpochBehind {
            db_epoch,
            external_epoch: ledger.change_epoch,
        });
    }
    if db_epoch > ledger.change_epoch {
        let _ = tx.rollback().await;
        return Err(VaultEpochBlocked::DbEpochAhead {
            db_epoch,
            external_epoch: ledger.change_epoch,
        });
    }
    if db_digest != ledger.revocation_digest() {
        let _ = tx.rollback().await;
        return Err(VaultEpochBlocked::RevocationDigestMismatch);
    }

    let unapplied = count_unapplied_revocations_in_conn(&mut tx, &ledger)
        .await
        .map_err(|_| VaultEpochBlocked::DbReadError)?;
    let _ = tx.rollback().await;
    if unapplied > 0 {
        return Err(VaultEpochBlocked::UnappliedRevocations { count: unapplied });
    }

    Ok(VaultEpochStatus {
        change_epoch: db_epoch,
    })
}

/// Reconcile a restored isolated DB copy against the external epoch & revocation
/// ledger before re-opening external model use (ADR-0228 line 176 & #7793 AC3).
pub async fn reconcile_restored_vault_in_pg(
    pool: &PgPool,
    expected_installation_id: &str,
    path: &Path,
    environment: &str,
    allow_local_loopback: bool,
    egress: &EgressPolicy,
) -> Result<RestoreReconcileReport, EpochLedgerError> {
    let mut guard = acquire_vault_epoch_lock(pool).await?;
    let result = async {
        let mut ledger = ExternalVaultEpochLedger::load(path)?;
        if ledger.installation_id != expected_installation_id {
            return Err(EpochLedgerError::InstallationMismatch);
        }
        let target_epoch = ledger.pending_epoch.unwrap_or(ledger.change_epoch);
        let digest = ledger.revocation_digest();

        let mut tx = guard.begin().await?;
        assert_worker_role(&mut tx)
            .await
            .map_err(|_| EpochLedgerError::UnauthorizedRole)?;

        let _ = sqlx::query(
            "SELECT change_epoch FROM model_vault_change_epoch WHERE id = true FOR UPDATE",
        )
        .fetch_optional(&mut *tx)
        .await
        .map_err(DbError::from)?;

        let personal_ids: Vec<Uuid> = ledger.revoked_personal_link_ids.iter().copied().collect();
        let personal_revocations_applied = if personal_ids.is_empty() {
            0
        } else {
            sqlx::query(
                "UPDATE personal_provider_link SET revoked_at = now() \
                  WHERE id = ANY($1) AND revoked_at IS NULL",
            )
            .bind(&personal_ids)
            .execute(&mut *tx)
            .await
            .map_err(DbError::from)?
            .rows_affected()
        };

        let primary_ids: Vec<Uuid> = ledger
            .revoked_primary_credential_ids
            .iter()
            .copied()
            .collect();
        let primary_revocations_applied = if primary_ids.is_empty() {
            0
        } else {
            sqlx::query("DELETE FROM provider_link WHERE id = true AND credential_id = ANY($1)")
                .bind(&primary_ids)
                .execute(&mut *tx)
                .await
                .map_err(DbError::from)?
                .rows_affected()
        };

        let chain_ids: Vec<Uuid> = ledger.revoked_chain_entry_ids.iter().copied().collect();
        let chain_revocations_applied = if chain_ids.is_empty() {
            0
        } else {
            sqlx::query("DELETE FROM provider_link_chain WHERE id = ANY($1)")
                .bind(&chain_ids)
                .execute(&mut *tx)
                .await
                .map_err(DbError::from)?
                .rows_affected()
        };

        let mut workspace_team_revocations_applied: u64 = 0;
        if !ledger.revoked_workspace_team_keys.is_empty() {
            let mut by_ws: BTreeMap<Uuid, Vec<Uuid>> = BTreeMap::new();
            for entry in &ledger.revoked_workspace_team_keys {
                by_ws
                    .entry(entry.workspace_id)
                    .or_default()
                    .push(entry.key_id);
            }
            for (ws_id, key_ids) in by_ws {
                let applied: u64 =
                    run_as_worker_workspace_key_in_tx(&mut tx, ws_id, move |ws_conn| {
                        let key_ids = key_ids.clone();
                        Box::pin(async move {
                            let res = sqlx::query(
                                "UPDATE workspace_provider_link \
                                    SET revoked_at = now(), \
                                        enabled = false, \
                                        revision = revision + 1, \
                                        updated_at = now() \
                                  WHERE workspace_id = $1 AND id = ANY($2) AND revoked_at IS NULL",
                            )
                            .bind(ws_id)
                            .bind(&key_ids)
                            .execute(&mut *ws_conn)
                            .await?;
                            Ok(res.rows_affected())
                        })
                    })
                    .await?;
                workspace_team_revocations_applied =
                    workspace_team_revocations_applied.saturating_add(applied);
            }
        }

        sqlx::query(
            "INSERT INTO model_vault_change_epoch (id, change_epoch, last_revocation_digest, updated_at) \
             VALUES (true, $1, $2, now()) \
             ON CONFLICT (id) DO UPDATE \
                SET change_epoch = EXCLUDED.change_epoch, \
                    last_revocation_digest = EXCLUDED.last_revocation_digest, \
                    updated_at = now()",
        )
        .bind(i64::try_from(target_epoch).unwrap_or(i64::MAX))
        .bind(&digest)
        .execute(&mut *tx)
        .await
        .map_err(DbError::from)?;

        let inventory = collect_model_vault_legacy_inventory(
            &mut tx,
            environment,
            allow_local_loopback,
            egress,
        )
        .await?;

        tx.commit().await.map_err(DbError::from)?;

        if ledger.pending_epoch.is_some() {
            ledger.change_epoch = target_epoch;
            ledger.pending_epoch = None;
            ledger.save_atomic(path)?;
        }

        let quarantined_rows = inventory.quarantine.len();
        let total_active = inventory.remaining_active_legacy_count() + inventory.counts.migrated_v2;
        let verified_active_rows = total_active.saturating_sub(quarantined_rows);

        Ok(RestoreReconcileReport {
            aligned_epoch: target_epoch,
            personal_revocations_applied,
            primary_revocations_applied,
            chain_revocations_applied,
            workspace_team_revocations_applied,
            verified_active_rows,
            quarantined_rows,
            inventory,
        })
    }
    .await;
    guard.unlock().await;
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::seal_bearer;
    use crate::model_vault::{
        check_absent_master_key_with_policy, open_stored_model_secret, parse_legacy_read_enabled,
        LegacyCutoffBlocked, ModelVaultConfig, StoredRowBindingInput,
    };

    #[test]
    fn legacy_read_cutoff_closes_v1_and_downgrade_with_zero_successes() {
        assert!(parse_legacy_read_enabled(None));
        assert!(parse_legacy_read_enabled(Some("true")));
        assert!(!parse_legacy_read_enabled(Some("false")));
        assert!(!parse_legacy_read_enabled(Some(" false ")));

        let cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-7793".to_string()),
            master_key_ref: "m-ref-v2".to_string(),
            wrap_generation: 2,
        };
        let legacy_box = seal_bearer("syn-val-7793", "m-7793-a").expect("seal v1");
        let binding = StoredRowBindingInput {
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: Uuid::from_u128(0x7793),
            provider: Some("openai"),
            allowed_destination: "https://api.openai.com/v1",
            scope: ModelCredentialScope::Installation,
        };

        // Positive control: legacy read enabled opens confirmed v1.
        let open_reader = cfg
            .reader("m-7793-a")
            .unwrap()
            .with_legacy_read_enabled(true);
        assert_eq!(
            open_stored_model_secret(
                &ModelEnvelopeColumns::legacy_unmigrated(),
                &legacy_box,
                &binding,
                &open_reader,
            )
            .expect("legacy enabled opens v1")
            .plaintext_str()
            .unwrap(),
            "syn-val-7793"
        );

        // Negative control: legacy read closed rejects v1 (and v2->v1 downgrade) with 0 opens.
        let closed_reader = cfg
            .reader("m-7793-a")
            .unwrap()
            .with_legacy_read_enabled(false);
        assert_eq!(
            open_stored_model_secret(
                &ModelEnvelopeColumns::legacy_unmigrated(),
                &legacy_box,
                &binding,
                &closed_reader,
            )
            .expect_err("legacy closed rejects v1"),
            crate::ModelOpenError::VaultClosed(VaultError::LegacyReadClosed)
        );
        assert_eq!(
            check_absent_master_key_with_policy(
                &ModelEnvelopeColumns::legacy_unmigrated(),
                &legacy_box,
                false,
            ),
            Err(VaultError::LegacyReadClosed)
        );

        // Positive control: v2 still opens when legacy_read_enabled == false.
        let active_key = cfg.active_master_key("m-7793-a").unwrap();
        let v2_binding = ModelVaultBinding {
            installation_id: "inst-7793".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: Uuid::from_u128(0x7793),
            provider: "openai".to_string(),
            allowed_destination: "https://api.openai.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let sealed_v2 = seal_v2("syn-val-7793", &v2_binding, &active_key).unwrap();
        let opened_v2 =
            open_stored_model_secret(&sealed_v2.into_columns(), &[], &binding, &closed_reader)
                .expect("v2 opens with legacy closed");
        assert_eq!(opened_v2.plaintext_str().unwrap(), "syn-val-7793");
    }

    #[test]
    fn quarantine_approval_gate_requires_exact_match_and_zero_unapproved_legacy() {
        let q_id = Uuid::from_u128(0x0001);
        let p_id = Uuid::from_u128(0x0002);
        let rows = vec![
            LegacyInventoryRow {
                source_table: LegacyRowTable::ProviderLink,
                row_id: p_id,
                owner_scope: LegacyOwnerScope::Installation,
                owner_ledger_valid: true,
                base_url: "https://api.openai.com/v1".into(),
                expected_ledger_endpoint_label: None,
                mode: Some("external-hermes".into()),
                enabled: Some(true),
                personal_format: None,
                revoked: false,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            LegacyInventoryRow {
                source_table: LegacyRowTable::ProviderLinkChain,
                row_id: q_id,
                owner_scope: LegacyOwnerScope::Installation,
                owner_ledger_valid: true,
                base_url: "https://api.anthropic.com/v1".into(),
                expected_ledger_endpoint_label: None,
                mode: Some("external-hermes".into()),
                enabled: Some(false),
                personal_format: None,
                revoked: false,
                legacy_version_byte: Some(0x7f),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
        ];
        let inv = inventory_model_vault_rows(&rows, "local", false, &EgressPolicy::default());
        assert_eq!(inv.remaining_active_legacy_count(), 1);
        assert_eq!(inv.counts.unknown_format, 1);
        // Fails when quarantine row is unapproved.
        assert!(matches!(
            inv.check_legacy_cutoff_ready(&[]),
            Err(LegacyCutoffBlocked::QuarantineListMismatch { .. })
        ));
        // Still fails when quarantine row IS approved, because 1 unapproved legacy row remains.
        assert_eq!(
            inv.check_legacy_cutoff_ready(&[(LegacyRowTable::ProviderLinkChain, q_id)]),
            Err(LegacyCutoffBlocked::UnapprovedLegacyRemaining { remaining: 1 })
        );
        // Once only the approved unknown row remains (primary migrated to v2), cutoff passes.
        let after =
            inventory_model_vault_rows(&rows[1..], "local", false, &EgressPolicy::default());
        assert_eq!(after.remaining_active_legacy_count(), 0);
        assert_eq!(
            after.check_legacy_cutoff_ready(&[(LegacyRowTable::ProviderLinkChain, q_id)]),
            Ok(())
        );
    }

    #[test]
    fn external_epoch_ledger_round_trips_and_digest_changes_on_revocation() {
        let dir = std::env::temp_dir().join(format!("momo-epoch-7793-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join("epoch.json");

        let mut ledger = ExternalVaultEpochLedger::empty("inst-7793");
        let empty_digest = ledger.revocation_digest();
        ledger.change_epoch = 2;
        ledger.revoked_personal_link_ids.insert(Uuid::from_u128(99));
        let next_digest = ledger.revocation_digest();
        assert_ne!(empty_digest, next_digest);

        ledger.save_atomic(&path).unwrap();
        let loaded = ExternalVaultEpochLedger::load(&path).unwrap();
        assert_eq!(loaded, ledger);
        assert_eq!(loaded.revocation_digest(), next_digest);

        // #7852: adding a workspace team key revocation changes the digest and round-trips.
        let ws_rev = RevokedWorkspaceTeamKey {
            workspace_id: Uuid::from_u128(0x7852_0001),
            key_id: Uuid::from_u128(0x7852_0002),
        };
        ledger.revoked_workspace_team_keys.insert(ws_rev);
        let ws_digest = ledger.revocation_digest();
        assert_ne!(ws_digest, next_digest);
        ledger.save_atomic(&path).unwrap();
        let loaded_ws = ExternalVaultEpochLedger::load(&path).unwrap();
        assert_eq!(loaded_ws, ledger);
        assert_eq!(loaded_ws.revocation_digest(), ws_digest);

        // #7793 backward compatibility: loading a ledger JSON written before #7852
        // (without `revokedWorkspaceTeamKeys`) succeeds with an empty set and identical digest.
        let legacy_json = serde_json::json!({
            "schema": EXTERNAL_EPOCH_LEDGER_SCHEMA,
            "installationId": "inst-7793",
            "changeEpoch": 0,
            "pendingEpoch": null,
            "revokedPersonalLinkIds": [],
            "revokedPrimaryCredentialIds": [],
            "revokedChainEntryIds": []
        });
        let legacy_path = dir.join("legacy-epoch.json");
        fs::write(&legacy_path, serde_json::to_vec(&legacy_json).unwrap()).unwrap();
        let loaded_legacy = ExternalVaultEpochLedger::load(&legacy_path).unwrap();
        assert!(loaded_legacy.revoked_workspace_team_keys.is_empty());
        assert_eq!(loaded_legacy.revocation_digest(), empty_digest);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn candidate_fingerprints_cover_active_and_previous_masters() {
        let fps = collect_candidate_fingerprints(
            "syn-personal-7793",
            "master-new-7793",
            &["master-old-7793".to_string()],
        );
        assert_eq!(fps.len(), 2);
        assert!(fps.contains(&key_fingerprint("syn-personal-7793", "master-new-7793")));
        assert!(fps.contains(&key_fingerprint("syn-personal-7793", "master-old-7793")));
    }
}
