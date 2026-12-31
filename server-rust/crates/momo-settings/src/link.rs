//! The `provider_link` singleton (migration 039) and the DB-over-env resolution.
//!
//! Port of Swift `Provider/ProviderLinkStore.swift` + `ProviderLinkResolver.swift`.
//!
//! Two properties from the migration header are load-bearing here:
//!
//! * **The table is instance-global** — no `workspace_id`, a `boolean` primary
//!   key pinned to `true`. So every statement is a plain singleton read/write and
//!   none of them takes a workspace argument.
//! * **Its RLS policy is GUC-gated, not tenant-scoped**: a session sees the row
//!   only when `app.provider_link_admin = 'on'`. That GUC is set exclusively by
//!   [`momo_db::with_provider_link_admin_tx`], and only after the route has
//!   already decided the caller is an instance operator — the GUC is the last
//!   gate, never the first (ADR-0004 증보 1 D3).

use std::fmt;

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::crypto::{open_bearer, CryptoError};
use crate::model_vault::{
    open_stored_model_secret, ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns,
    ModelOpenError, ModelVaultReader, SealedModelEnvelope, StoredRowBindingInput,
    MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2,
};
use crate::oauth::LinkCredential;
use crate::provider::{ProviderConfig, ProviderMode};

/// The stored singleton, bearer still sealed.
#[derive(Clone, PartialEq, Eq)]
pub struct StoredProviderLink {
    pub credential_id: Uuid,
    pub base_url: String,
    pub bearer_ciphertext: Vec<u8>,
    pub mode: String,
    pub provider_format: Option<String>,
    pub envelope: ModelEnvelopeColumns,
    pub updated_by_member_id: Option<Uuid>,
    pub updated_at_ms: i64,
}

impl fmt::Debug for StoredProviderLink {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredProviderLink")
            .field("credential_id", &self.credential_id)
            .field("base_url", &self.base_url)
            .field("bearer_ciphertext", &"<redacted>")
            .field("bearer_ciphertext_bytes", &self.bearer_ciphertext.len())
            .field("mode", &self.mode)
            .field("provider_format", &self.provider_format)
            .field("envelope", &self.envelope)
            .field("updated_by_member_id", &self.updated_by_member_id)
            .field("updated_at_ms", &self.updated_at_ms)
            .finish()
    }
}

impl StoredProviderLink {
    /// True only when the row is confirmed as an unmigrated legacy v1 row.
    pub fn is_confirmed_unmigrated(&self) -> bool {
        self.envelope.is_confirmed_unmigrated()
    }
}

/// Inputs for writing a row-bound v2 envelope into the `provider_link` singleton.
pub struct NewProviderLinkEnvelope<'a> {
    pub credential_id: Uuid,
    pub base_url: &'a str,
    pub mode: &'a str,
    pub provider_format: &'a str,
    pub envelope: &'a SealedModelEnvelope,
    pub updated_by: Uuid,
}

/// Inputs for re-sealing an existing v2 `provider_link` envelope.
///
/// The SQL `WHERE` clause requires `envelope_format = 2` and exact equality on
/// every row-bound column (`credential_id`, `provider_format`, `base_url`) plus
/// `expected_updated_at_ms`; matching 0 rows fails so a re-seal can neither
/// promote a legacy row nor store an envelope whose bound columns disagree.
pub struct ResealProviderLinkEnvelope<'a> {
    pub envelope: &'a SealedModelEnvelope,
    pub expected_credential_id: Uuid,
    pub expected_provider_format: &'a str,
    pub expected_base_url: &'a str,
    pub expected_updated_at_ms: i64,
}

/// A stored row with its bearer opened. Never serialize this — the REST
/// projection carries a masked tail instead (ADR-0004).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecryptedProviderLink {
    pub base_url: String,
    /// The `Authorization: Bearer` value to present **right now**. For a legacy
    /// link that is the stored secret itself; for an ADR-0147 OAuth link it is
    /// the current access token, and it is empty until the worker mints one.
    /// Read [`DecryptedProviderLink::credential`] to know which.
    pub bearer: String,
    /// What the vault actually holds (ADR-0147 결정 1). A legacy row parses as
    /// [`LinkCredential::Bearer`], so this field is additive for every existing
    /// deployment.
    pub credential: LinkCredential,
    pub mode: ProviderMode,
    pub updated_by_member_id: Option<Uuid>,
    pub updated_at_ms: i64,
}

impl DecryptedProviderLink {
    /// Swift `isUsable` (`ProviderLinkResolver.swift:12-16`): a half-written row
    /// falls back to env rather than losing the provider entirely — fail safe,
    /// not fail blank.
    ///
    /// ADR-0147 widens "has a secret" to "has a secret **or** a grant it can
    /// exchange for one". A freshly registered OAuth link has no access token
    /// until its first turn; calling that half-written would silently send the
    /// instance back to the env bearer the operator had just replaced.
    pub fn is_usable(&self) -> bool {
        !self.base_url.trim().is_empty() && self.credential.is_present()
    }
}

/// Which tier won the DB-over-env precedence (Swift `ResolvedProviderConfig.Source`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProviderSource {
    Database,
    Environment,
}

impl ProviderSource {
    pub fn as_str(self) -> &'static str {
        match self {
            ProviderSource::Database => "database",
            ProviderSource::Environment => "environment",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedProvider {
    pub config: ProviderConfig,
    pub source: ProviderSource,
}

/// ADR-0004 증보 1: **a present and usable DB link beats env**, and nothing else
/// does (Swift `ProviderLinkResolver.resolve` :44-54).
///
/// The env config supplies the fields the operator link does not carry; the link
/// overrides mode, base URL, and bearer. Pure, so the precedence is testable
/// without a database.
pub fn resolve_link(
    env: &ProviderConfig,
    link: Option<&DecryptedProviderLink>,
) -> ResolvedProvider {
    match link.filter(|link| link.is_usable()) {
        None => ResolvedProvider {
            config: env.clone(),
            source: ProviderSource::Environment,
        },
        Some(link) => ResolvedProvider {
            config: ProviderConfig {
                mode: link.mode,
                base_url: link.base_url.clone(),
                bearer: link.bearer.clone(),
                allow_local_loopback: env.allow_local_loopback,
            },
            source: ProviderSource::Database,
        },
    }
}

/// Open a stored row (Swift `ProviderLinkStore.decrypt` :116-134).
///
/// A row whose ciphertext will not open — the usual cause is a rotated
/// `PROVIDER_LINK_MASTER_KEY` — is reported as `Err` and the caller treats it as
/// *absent for resolution* while keeping it *visible for editing*. Silently
/// erasing it would let the next replace-all delete a hop the operator can still
/// see.
pub fn decrypt_link(
    stored: &StoredProviderLink,
    master_key: &str,
) -> Result<DecryptedProviderLink, CryptoError> {
    if !stored.is_confirmed_unmigrated() {
        return Err(CryptoError::BadVersion);
    }
    let credential = LinkCredential::parse(&open_bearer(&stored.bearer_ciphertext, master_key)?);
    Ok(DecryptedProviderLink {
        base_url: stored.base_url.clone(),
        bearer: credential.presentable_bearer().to_string(),
        credential,
        mode: ProviderMode::from_label(&stored.mode).unwrap_or(ProviderMode::LocalMock),
        updated_by_member_id: stored.updated_by_member_id,
        updated_at_ms: stored.updated_at_ms,
    })
}

/// Dual-format reader for `provider_link` (ADR-0228 D4 / #6456).
///
/// Confirmed unmigrated legacy v1 rows open through the legacy v1 path; v2 rows
/// authenticate against installation scope, immutable `credential_id`, provider
/// format, destination, format, and generation. Any non-unmigrated failure
/// returns [`ModelOpenError::VaultClosed`] and never reads `bearer_ciphertext`.
pub fn decrypt_link_for_vault(
    stored: &StoredProviderLink,
    reader: &ModelVaultReader,
) -> Result<DecryptedProviderLink, ModelOpenError> {
    let binding = StoredRowBindingInput {
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        credential_row_id: stored.credential_id,
        provider: stored.provider_format.as_deref(),
        allowed_destination: &stored.base_url,
        scope: ModelCredentialScope::Installation,
    };
    let opened = open_stored_model_secret(
        &stored.envelope,
        &stored.bearer_ciphertext,
        &binding,
        reader,
    )?;
    let plaintext = opened
        .into_plaintext()
        .map_err(ModelOpenError::VaultClosed)?;
    let credential = LinkCredential::parse(&plaintext);
    Ok(DecryptedProviderLink {
        base_url: stored.base_url.clone(),
        bearer: credential.presentable_bearer().to_string(),
        credential,
        mode: ProviderMode::from_label(&stored.mode).unwrap_or(ProviderMode::LocalMock),
        updated_by_member_id: stored.updated_by_member_id,
        updated_at_ms: stored.updated_at_ms,
    })
}

/// The `provider_link` projection as it comes off the wire.
type ProviderLinkRow = (
    Uuid,
    String,
    Vec<u8>,
    String,
    Option<String>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    Option<Uuid>,
    i64,
);

const LINK_COLUMNS: &str = "credential_id, \
    base_url, \
    COALESCE(bearer_ciphertext, ''::bytea), \
    mode, \
    provider_format, \
    envelope_format, \
    envelope_body_generation, \
    envelope_wrap_generation, \
    envelope_master_key_ref, \
    sealed_envelope, \
    updated_by, \
    floor(extract(epoch from updated_at) * 1000)::bigint";

fn from_row(row: ProviderLinkRow) -> StoredProviderLink {
    StoredProviderLink {
        credential_id: row.0,
        base_url: row.1,
        bearer_ciphertext: row.2,
        mode: row.3,
        provider_format: row.4,
        envelope: ModelEnvelopeColumns {
            envelope_format: row.5,
            body_generation: row.6,
            wrap_generation: row.7,
            master_key_ref: row.8,
            sealed_envelope: row.9,
        },
        updated_by_member_id: row.10,
        updated_at_ms: row.11,
    }
}

/// API projection. Keep the row layout, but neither secret column appears in SQL.
pub async fn read_link_metadata(
    conn: &mut PgConnection,
) -> Result<Option<StoredProviderLink>, DbError> {
    let row: Option<ProviderLinkRow> = sqlx::query_as(
        "SELECT credential_id, base_url, ''::bytea, mode, provider_format, \
                envelope_format, envelope_body_generation, envelope_wrap_generation, \
                envelope_master_key_ref, NULL::bytea, updated_by, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link WHERE id = true LIMIT 1",
    )
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(from_row))
}

/// Read the singleton, or `None` when the operator has configured no link.
pub async fn read_link(conn: &mut PgConnection) -> Result<Option<StoredProviderLink>, DbError> {
    let row: Option<ProviderLinkRow> = sqlx::query_as(&format!(
        "SELECT {LINK_COLUMNS} \
           FROM provider_link \
          WHERE id = true \
          LIMIT 1"
    ))
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(from_row))
}

/// Upsert the singleton in legacy v1 format (when the new-envelope write switch is OFF).
///
/// `updated_at` advances **monotonically** (`greatest(clock_timestamp(), prev +
/// 1ms)`), the same trick the Swift store uses, so a same-millisecond re-save
/// still moves the timestamp the GUI polls on.
pub async fn upsert_link(
    conn: &mut PgConnection,
    base_url: &str,
    bearer_ciphertext: &[u8],
    mode: &str,
    updated_by: Uuid,
) -> Result<StoredProviderLink, DbError> {
    upsert_link_with_id(
        conn,
        Uuid::new_v4(),
        base_url,
        bearer_ciphertext,
        mode,
        updated_by,
    )
    .await
}

/// Upsert the singleton in legacy v1 format with an explicit `credential_id`
/// supplied by the authenticated internal seal request (#6665).
pub async fn upsert_link_with_id(
    conn: &mut PgConnection,
    credential_id: Uuid,
    base_url: &str,
    bearer_ciphertext: &[u8],
    mode: &str,
    updated_by: Uuid,
) -> Result<StoredProviderLink, DbError> {
    let row: ProviderLinkRow = sqlx::query_as(&format!(
        "INSERT INTO provider_link \
           (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, updated_by, updated_at) \
         VALUES (true, $1, $2, $3, $4, NULL, {MODEL_ENVELOPE_FORMAT_LEGACY}, NULL, NULL, NULL, NULL, $5, now()) \
         ON CONFLICT (id) DO UPDATE \
           SET credential_id = EXCLUDED.credential_id, \
               base_url = EXCLUDED.base_url, \
               bearer_ciphertext = EXCLUDED.bearer_ciphertext, \
               mode = EXCLUDED.mode, \
               provider_format = NULL, \
               envelope_format = {MODEL_ENVELOPE_FORMAT_LEGACY}, \
               envelope_body_generation = NULL, \
               envelope_wrap_generation = NULL, \
               envelope_master_key_ref = NULL, \
               sealed_envelope = NULL, \
               key_expires_at = NULL, key_expiry_checked_at = NULL, \
               bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL, \
               updated_by = EXCLUDED.updated_by, \
               updated_at = greatest( \
                 clock_timestamp(), \
                 provider_link.updated_at + interval '1 millisecond' \
               ) \
         RETURNING {LINK_COLUMNS}"
    ))
    .bind(credential_id)
    .bind(base_url)
    .bind(bearer_ciphertext)
    .bind(mode)
    .bind(updated_by)
    .fetch_one(&mut *conn)
    .await?;
    Ok(from_row(row))
}

/// Upsert the singleton with a row-bound v2 envelope (when the new-envelope write
/// switch is ON). Leaves legacy `bearer_ciphertext` NULL so no unauthenticated v1
/// bytes exist beside the v2 row.
pub async fn upsert_link_envelope(
    conn: &mut PgConnection,
    new: &NewProviderLinkEnvelope<'_>,
) -> Result<StoredProviderLink, DbError> {
    let row: ProviderLinkRow = sqlx::query_as(&format!(
        "INSERT INTO provider_link \
           (id, credential_id, base_url, bearer_ciphertext, mode, provider_format, \
            envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, updated_by, updated_at) \
         VALUES (true, $1, $2, NULL, $3, $4, $5, $6, $7, $8, $9, $10, now()) \
         ON CONFLICT (id) DO UPDATE \
           SET credential_id = EXCLUDED.credential_id, \
               base_url = EXCLUDED.base_url, \
               bearer_ciphertext = NULL, \
               mode = EXCLUDED.mode, \
               provider_format = EXCLUDED.provider_format, \
               envelope_format = EXCLUDED.envelope_format, \
               envelope_body_generation = EXCLUDED.envelope_body_generation, \
               envelope_wrap_generation = EXCLUDED.envelope_wrap_generation, \
               envelope_master_key_ref = EXCLUDED.envelope_master_key_ref, \
               sealed_envelope = EXCLUDED.sealed_envelope, \
               key_expires_at = NULL, key_expiry_checked_at = NULL, \
               bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL, \
               updated_by = EXCLUDED.updated_by, \
               updated_at = greatest( \
                 clock_timestamp(), \
                 provider_link.updated_at + interval '1 millisecond' \
               ) \
         RETURNING {LINK_COLUMNS}"
    ))
    .bind(new.credential_id)
    .bind(new.base_url)
    .bind(new.mode)
    .bind(new.provider_format)
    .bind(new.envelope.format)
    .bind(new.envelope.body_generation)
    .bind(new.envelope.wrap_generation)
    .bind(&new.envelope.master_key_ref)
    .bind(&new.envelope.bytes)
    .bind(new.updated_by)
    .fetch_one(&mut *conn)
    .await?;
    Ok(from_row(row))
}

/// Replace **only** the legacy sealed credential of an unmigrated singleton —
/// the worker's refresh write-back for any unmigrated format-1 row regardless
/// of the new-envelope write switch.
///
/// Guarded on `envelope_format = 1` so a legacy refresh write-back can never
/// downgrade a row that has moved to envelope v2.
pub async fn reseal_link_credential(
    conn: &mut PgConnection,
    bearer_ciphertext: &[u8],
    expected_updated_at_ms: i64,
) -> Result<Option<StoredProviderLink>, DbError> {
    let row: Option<ProviderLinkRow> = sqlx::query_as(&format!(
        "UPDATE provider_link \
            SET bearer_ciphertext = $1, \
                key_expires_at = NULL, key_expiry_checked_at = NULL, \
                bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL, \
                updated_at = greatest( \
                  clock_timestamp(), \
                  provider_link.updated_at + interval '1 millisecond' \
                ) \
          WHERE id = true \
            AND envelope_format = {MODEL_ENVELOPE_FORMAT_LEGACY} \
            AND sealed_envelope IS NULL \
            AND floor(extract(epoch from updated_at) * 1000)::bigint = $2 \
      RETURNING {LINK_COLUMNS}"
    ))
    .bind(bearer_ciphertext)
    .bind(expected_updated_at_ms)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(from_row))
}

/// Replace **only** the v2 sealed envelope of an already-v2 singleton (refresh
/// write-back), guarding `envelope_format = 2` and exact equality on every
/// row-bound column (`credential_id`, `provider_format`, `base_url`) plus
/// `expected_updated_at_ms`. Matching 0 rows returns an error.
pub async fn reseal_link_envelope(
    conn: &mut PgConnection,
    input: &ResealProviderLinkEnvelope<'_>,
) -> Result<StoredProviderLink, DbError> {
    if input.envelope.format != MODEL_ENVELOPE_FORMAT_V2
        || input.expected_provider_format.trim().is_empty()
        || input.expected_base_url.trim().is_empty()
    {
        return Err(DbError::Sqlx(sqlx::Error::RowNotFound));
    }
    let row: ProviderLinkRow = sqlx::query_as(&format!(
        "UPDATE provider_link \
            SET bearer_ciphertext = NULL, \
                envelope_format = $1, \
                envelope_body_generation = $2, \
                envelope_wrap_generation = $3, \
                envelope_master_key_ref = $4, \
                sealed_envelope = $5, \
                key_expires_at = NULL, key_expiry_checked_at = NULL, \
                bearer_kind = NULL, bearer_last4 = NULL, bearer_unsafe = NULL, \
                updated_at = greatest( \
                  clock_timestamp(), \
                  provider_link.updated_at + interval '1 millisecond' \
                ) \
          WHERE id = true \
            AND envelope_format = {MODEL_ENVELOPE_FORMAT_V2} \
            AND credential_id = $6 \
            AND provider_format = $7 \
            AND base_url = $8 \
            AND floor(extract(epoch from updated_at) * 1000)::bigint = $9 \
      RETURNING {LINK_COLUMNS}"
    ))
    .bind(input.envelope.format)
    .bind(input.envelope.body_generation)
    .bind(input.envelope.wrap_generation)
    .bind(&input.envelope.master_key_ref)
    .bind(&input.envelope.bytes)
    .bind(input.expected_credential_id)
    .bind(input.expected_provider_format)
    .bind(input.expected_base_url)
    .bind(input.expected_updated_at_ms)
    .fetch_one(&mut *conn)
    .await?;
    Ok(from_row(row))
}

/// Delete the singleton (revert to the env fallback). `true` when a row existed,
/// which is what decides whether an audit row is written — a DELETE that removed
/// nothing changed nothing.
pub async fn delete_link(conn: &mut PgConnection) -> Result<bool, DbError> {
    let removed = delete_link_returning_id(conn).await?;
    Ok(removed.is_some())
}

/// Delete the singleton team primary link and return its `credential_id` when a row existed.
pub async fn delete_link_returning_id(conn: &mut PgConnection) -> Result<Option<Uuid>, DbError> {
    let removed: Option<Uuid> =
        sqlx::query_scalar("DELETE FROM provider_link WHERE id = true RETURNING credential_id")
            .fetch_optional(&mut *conn)
            .await?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn env_config() -> ProviderConfig {
        ProviderConfig {
            mode: ProviderMode::LocalMock,
            base_url: "http://localhost:8088/v1".into(),
            bearer: "dev-insecure-hermes-bearer".into(),
            allow_local_loopback: true,
        }
    }

    fn link(base_url: &str, bearer: &str) -> DecryptedProviderLink {
        let credential = LinkCredential::Bearer(bearer.into());
        DecryptedProviderLink {
            base_url: base_url.into(),
            bearer: credential.presentable_bearer().to_string(),
            credential,
            mode: ProviderMode::ExternalHermes,
            updated_by_member_id: Some(Uuid::from_u128(7)),
            updated_at_ms: 1_700_000_000_000,
        }
    }

    #[test]
    fn a_usable_db_link_wins_over_env() {
        let resolved = resolve_link(
            &env_config(),
            Some(&link("https://api.example.com/v1", "sk-live-9f2c4a")),
        );
        assert_eq!(resolved.source, ProviderSource::Database);
        assert_eq!(resolved.config.mode, ProviderMode::ExternalHermes);
        assert_eq!(resolved.config.base_url, "https://api.example.com/v1");
        assert!(
            resolved.config.allow_local_loopback,
            "the loopback flag is an env/process fact the link does not carry"
        );
    }

    /// Fail **safe**, not blank: a half-written row must not take the provider
    /// away from a process that still has a working env trio.
    #[test]
    fn a_half_written_link_falls_back_to_env() {
        for broken in [
            link("", "sk-live-9f2c4a"),
            link("https://a.example/v1", "  "),
        ] {
            let resolved = resolve_link(&env_config(), Some(&broken));
            assert_eq!(resolved.source, ProviderSource::Environment);
            assert_eq!(resolved.config, env_config());
        }
        assert_eq!(
            resolve_link(&env_config(), None).source,
            ProviderSource::Environment
        );
    }

    /// ADR-0147 결정 1 end to end at the storage layer: an OAuth grant seals into
    /// the *existing* box, opens as an OAuth credential, and — crucially — is
    /// usable before it has ever produced an access token.
    #[test]
    fn an_oauth_grant_seals_into_the_existing_vault_and_resolves_as_a_db_link() {
        let credential = LinkCredential::OpenAiOAuth(Box::new(
            crate::oauth::OpenAiOAuthCredential::from_refresh_token("rt-operator"),
        ));
        let sealed =
            crate::crypto::seal_bearer(&credential.to_sealed_plaintext(), "master").expect("seal");
        let stored = StoredProviderLink {
            credential_id: Uuid::from_u128(42),
            base_url: "https://chatgpt.com/backend-api/codex".into(),
            bearer_ciphertext: sealed,
            // The row stays on one of migration 039's three CHECK labels: the
            // kind lives in the payload precisely so no DDL has to change.
            mode: "external-hermes".into(),
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 42,
        };

        let decrypted = decrypt_link(&stored, "master").expect("open");
        assert_eq!(decrypted.credential, credential);
        assert_eq!(decrypted.bearer, "", "no access token has been minted yet");
        assert!(
            decrypted.is_usable(),
            "a grant-only link must not fall back to env — the worker mints the token"
        );
        assert_eq!(
            resolve_link(&env_config(), Some(&decrypted)).source,
            ProviderSource::Database
        );
    }

    #[test]
    fn an_unknown_stored_mode_reads_as_the_mock_not_as_external() {
        let sealed = crate::crypto::seal_bearer("sk-live-9f2c4a", "master").expect("seal");
        let stored = StoredProviderLink {
            credential_id: Uuid::from_u128(1),
            base_url: "https://api.example.com/v1".into(),
            bearer_ciphertext: sealed,
            mode: "quantum-hermes".into(),
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let decrypted = decrypt_link(&stored, "master").expect("open");
        assert_eq!(
            decrypted.mode,
            ProviderMode::LocalMock,
            "an unreadable mode must not promote the row to the external boundary"
        );
        assert_eq!(
            decrypt_link(&stored, "rotated-away"),
            Err(CryptoError::MalformedCiphertext)
        );
    }
}
