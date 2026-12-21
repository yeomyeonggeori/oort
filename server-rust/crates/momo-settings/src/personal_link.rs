//! Personal API keys — an owner-scoped BYOK (migration 117, ADR-0147 증보
//! 2026-10-03, owner 결재 2026-10-03).
//!
//! The organisation (a workspace admin) issues one provider API key to one
//! person. Only that person's own `owner_only` agent (`agent.uses_owner_key`)
//! ever resolves it. The team link (`provider_link`, 039) and the chain (042)
//! are a different store with a different reader; nothing in this module is
//! reachable from the team resolver, and nothing in the team resolver reads
//! this table (`personal_credential_isolation.rs` pins both halves).
//!
//! What this module owns
//!
//! * the **fingerprint** that makes "one key, one member" a database fact:
//!   sealed boxes carry a fresh nonce, so two ciphertexts of the same key never
//!   compare equal. The fingerprint is an HMAC-SHA256 under the master key; it
//!   is unique among *active* rows and, without the master key, cannot be used
//!   to test guesses of the key;
//! * issue / revoke / list statements. Every read that serves an API response
//!   selects columns **by name** and never the sealed box; the one statement
//!   that does select it ([`read_owner_key_for_agent`]) is the worker's;
//! * [`decrypt_personal_link`], which refuses any envelope that is not a plain
//!   API key of the stored `format` (no subscription OAuth grant can ride in).
//!
//! Authorization (who may issue, revoke, list) is the route's decision. The
//! statements here only enforce the structural rules.

use std::fmt;

use momo_auth::WorkspaceRole;
use momo_db::DbError;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::crypto::{open_bearer, CryptoError};
use crate::model_vault::{
    open_stored_model_secret, ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns,
    ModelOpenError, ModelVaultReader, SealedModelEnvelope, StoredRowBindingInput, VaultError,
    MODEL_ENVELOPE_FORMAT_LEGACY,
};
use crate::oauth::LinkCredential;
use crate::presets::ProviderFormat;
use crate::workspace_team_key::WORKSPACE_TEAM_OFFICIAL_CATALOG;

pub const PERSONAL_LINK_ISSUED_ACTION: &str = "provider.personal_link.issued";
pub const PERSONAL_LINK_REVOKED_ACTION: &str = "provider.personal_link.revoked";
pub const PERSONAL_LINK_AUDIT_SCHEMA: &str = "momo.provider_personal_link.audit.v1";

/// `hex(HMAC-SHA256(masterKey, "momo.personal_link.fp.v1\n" || key))`.
///
/// The key is trimmed first (the same normalisation `seal_bearer` applies), so
/// a key pasted with a trailing newline fingerprints like the key that was
/// meant. A keyed MAC, not a bare hash: without the master key a leaked
/// fingerprint cannot be used to test guesses of the key offline. Rotating the
/// master key changes every fingerprint, so a rotation re-fingerprints the
/// active rows (they are re-sealed then anyway).
pub fn key_fingerprint(secret: &str, master_key: &str) -> String {
    let mut message = Vec::with_capacity(32 + secret.len());
    message.extend_from_slice(b"momo.personal_link.fp.v1\n");
    message.extend_from_slice(secret.trim().as_bytes());
    let mac = hmac_sha256(master_key.as_bytes(), &message);
    let mut out = String::with_capacity(64);
    for byte in mac {
        out.push_str(&format!("{byte:02x}"));
    }
    out
}

/// RFC 2104 HMAC over SHA-256 (block size 64). Written out because `sha2` is
/// already a dependency of this crate and a MAC crate would be a new one.
fn hmac_sha256(key: &[u8], message: &[u8]) -> [u8; 32] {
    const BLOCK: usize = 64;
    let mut block = [0u8; BLOCK];
    if key.len() > BLOCK {
        block[..32].copy_from_slice(&Sha256::digest(key));
    } else {
        block[..key.len()].copy_from_slice(key);
    }
    let mut inner = Sha256::new();
    inner.update(block.map(|b| b ^ 0x36));
    inner.update(message);
    let inner = inner.finalize();
    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner);
    outer.finalize().into()
}

/// One issued key as every response and audit row may describe it: no sealed
/// box, no fingerprint, no key material of any kind.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalLinkInfo {
    pub id: Uuid,
    pub owner_member_id: Uuid,
    pub format: String,
    pub base_url: String,
    pub label: Option<String>,
    pub issued_by: Option<Uuid>,
    pub issued_at_ms: i64,
    pub revoked_at_ms: Option<i64>,
}

type InfoRow = (
    Uuid,
    Uuid,
    String,
    String,
    Option<String>,
    Option<Uuid>,
    i64,
    Option<i64>,
);

const INFO_COLUMNS: &str = "id, owner_member_id, format, base_url, label, issued_by, \
     floor(extract(epoch from issued_at) * 1000)::bigint, \
     floor(extract(epoch from revoked_at) * 1000)::bigint";

fn info(row: InfoRow) -> PersonalLinkInfo {
    PersonalLinkInfo {
        id: row.0,
        owner_member_id: row.1,
        format: row.2,
        base_url: row.3,
        label: row.4,
        issued_by: row.5,
        issued_at_ms: row.6,
        revoked_at_ms: row.7,
    }
}

/// Everything an issue writes in legacy v1 format. `bearer_ciphertext` is already sealed.
pub struct NewPersonalLink<'a> {
    pub owner_member_id: Uuid,
    pub format: ProviderFormat,
    pub base_url: &'a str,
    pub bearer_ciphertext: &'a [u8],
    pub key_fingerprint: &'a str,
    pub label: Option<&'a str>,
    pub issued_by: Uuid,
}

/// Everything an issue writes in row-bound v2 envelope format (when the new-envelope
/// write switch is ON). `link_id` is generated before sealing so AAD binds the exact
/// inserted row id.
pub struct NewPersonalLinkEnvelope<'a> {
    pub link_id: Uuid,
    pub owner_member_id: Uuid,
    pub format: ProviderFormat,
    pub base_url: &'a str,
    pub envelope: &'a SealedModelEnvelope,
    pub key_fingerprint: &'a str,
    pub label: Option<&'a str>,
    pub issued_by: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum IssueOutcome {
    Issued(PersonalLinkInfo),
    /// The owner is not an active human of this workspace.
    OwnerNotHuman,
    /// The owner already has an active key; revoke it first.
    OwnerHasActiveKey,
    /// This exact key is already attached to a member (any workspace).
    KeyAlreadyAttached,
}

/// Issue a key. The structural rules are enforced by the table; the savepoint
/// turns their violations into a result instead of an aborted transaction.
pub async fn issue_personal_link_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    new: &NewPersonalLink<'_>,
) -> Result<IssueOutcome, DbError> {
    issue_personal_link_with_id_in_tx(conn, workspace_id, None, new).await
}

/// Issue a legacy v1 personal key with an optional caller-supplied `link_id`
/// (used by the worker's internal seal door so both v1 and v2 honor the
/// authenticated `credential_row_id`, #6665).
pub async fn issue_personal_link_with_id_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    link_id: Option<Uuid>,
    new: &NewPersonalLink<'_>,
) -> Result<IssueOutcome, DbError> {
    let owner: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM member \
          WHERE id = $1 AND workspace_id = $2 AND kind = 'human' \
            AND status = 'active' AND deleted_at IS NULL",
    )
    .bind(new.owner_member_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    if owner.is_none() {
        return Ok(IssueOutcome::OwnerNotHuman);
    }

    sqlx::query("SAVEPOINT personal_link_issue")
        .execute(&mut *conn)
        .await?;
    let inserted: Result<InfoRow, sqlx::Error> = match link_id {
        Some(id) => {
            sqlx::query_as(&format!(
                "INSERT INTO personal_provider_link \
                   (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, \
                    key_fingerprint, label, issued_by, envelope_format) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, {MODEL_ENVELOPE_FORMAT_LEGACY}) \
                 RETURNING {INFO_COLUMNS}"
            ))
            .bind(id)
            .bind(workspace_id)
            .bind(new.owner_member_id)
            .bind(new.format.as_str())
            .bind(new.base_url)
            .bind(new.bearer_ciphertext)
            .bind(new.key_fingerprint)
            .bind(new.label)
            .bind(new.issued_by)
            .fetch_one(&mut *conn)
            .await
        }
        None => {
            sqlx::query_as(&format!(
                "INSERT INTO personal_provider_link \
                   (workspace_id, owner_member_id, format, base_url, bearer_ciphertext, \
                    key_fingerprint, label, issued_by, envelope_format) \
                 VALUES ($1, $2, $3, $4, $5, $6, $7, $8, {MODEL_ENVELOPE_FORMAT_LEGACY}) \
                 RETURNING {INFO_COLUMNS}"
            ))
            .bind(workspace_id)
            .bind(new.owner_member_id)
            .bind(new.format.as_str())
            .bind(new.base_url)
            .bind(new.bearer_ciphertext)
            .bind(new.key_fingerprint)
            .bind(new.label)
            .bind(new.issued_by)
            .fetch_one(&mut *conn)
            .await
        }
    };
    match inserted {
        Ok(row) => {
            sqlx::query("RELEASE SAVEPOINT personal_link_issue")
                .execute(&mut *conn)
                .await?;
            Ok(IssueOutcome::Issued(info(row)))
        }
        Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
            sqlx::query("ROLLBACK TO SAVEPOINT personal_link_issue")
                .execute(&mut *conn)
                .await?;
            sqlx::query("RELEASE SAVEPOINT personal_link_issue")
                .execute(&mut *conn)
                .await?;
            match db.constraint() {
                Some("personal_provider_link_fp_active_uk") => Ok(IssueOutcome::KeyAlreadyAttached),
                _ => Ok(IssueOutcome::OwnerHasActiveKey),
            }
        }
        Err(error) => Err(error.into()),
    }
}

/// Issue a personal key sealed in row-bound v2 envelope format (when the
/// new-envelope write switch is ON). Leaves legacy `bearer_ciphertext` NULL.
pub async fn issue_personal_link_envelope_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    new: &NewPersonalLinkEnvelope<'_>,
) -> Result<IssueOutcome, DbError> {
    let owner: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM member \
          WHERE id = $1 AND workspace_id = $2 AND kind = 'human' \
            AND status = 'active' AND deleted_at IS NULL",
    )
    .bind(new.owner_member_id)
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    if owner.is_none() {
        return Ok(IssueOutcome::OwnerNotHuman);
    }

    sqlx::query("SAVEPOINT personal_link_issue_v2")
        .execute(&mut *conn)
        .await?;
    let inserted: Result<InfoRow, sqlx::Error> = sqlx::query_as(&format!(
        "INSERT INTO personal_provider_link \
           (id, workspace_id, owner_member_id, format, base_url, bearer_ciphertext, \
            key_fingerprint, label, issued_by, envelope_format, envelope_body_generation, \
            envelope_wrap_generation, envelope_master_key_ref, sealed_envelope) \
         VALUES ($1, $2, $3, $4, $5, NULL, $6, $7, $8, $9, $10, $11, $12, $13) \
         RETURNING {INFO_COLUMNS}"
    ))
    .bind(new.link_id)
    .bind(workspace_id)
    .bind(new.owner_member_id)
    .bind(new.format.as_str())
    .bind(new.base_url)
    .bind(new.key_fingerprint)
    .bind(new.label)
    .bind(new.issued_by)
    .bind(new.envelope.format)
    .bind(new.envelope.body_generation)
    .bind(new.envelope.wrap_generation)
    .bind(&new.envelope.master_key_ref)
    .bind(&new.envelope.bytes)
    .fetch_one(&mut *conn)
    .await;
    match inserted {
        Ok(row) => {
            sqlx::query("RELEASE SAVEPOINT personal_link_issue_v2")
                .execute(&mut *conn)
                .await?;
            Ok(IssueOutcome::Issued(info(row)))
        }
        Err(sqlx::Error::Database(db)) if db.is_unique_violation() => {
            sqlx::query("ROLLBACK TO SAVEPOINT personal_link_issue_v2")
                .execute(&mut *conn)
                .await?;
            sqlx::query("RELEASE SAVEPOINT personal_link_issue_v2")
                .execute(&mut *conn)
                .await?;
            match db.constraint() {
                Some("personal_provider_link_fp_active_uk") => Ok(IssueOutcome::KeyAlreadyAttached),
                _ => Ok(IssueOutcome::OwnerHasActiveKey),
            }
        }
        Err(error) => Err(error.into()),
    }
}

/// Keys of one workspace, optionally only one person's. Columns by name: the
/// sealed box and the fingerprint are never selected here.
pub async fn list_personal_links_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Option<Uuid>,
) -> Result<Vec<PersonalLinkInfo>, DbError> {
    let rows: Vec<InfoRow> = sqlx::query_as(&format!(
        "SELECT {INFO_COLUMNS} FROM personal_provider_link \
          WHERE workspace_id = $1 AND ($2::uuid IS NULL OR owner_member_id = $2) \
          ORDER BY issued_at DESC, id DESC"
    ))
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().map(info).collect())
}

pub async fn find_personal_link_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    link_id: Uuid,
) -> Result<Option<PersonalLinkInfo>, DbError> {
    let row: Option<InfoRow> = sqlx::query_as(&format!(
        "SELECT {INFO_COLUMNS} FROM personal_provider_link \
          WHERE workspace_id = $1 AND id = $2"
    ))
    .bind(workspace_id)
    .bind(link_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(row.map(info))
}

/// The endpoint of the holder's most recently revoked key, if any. An issue
/// compares it with the new one so a changed origin shows in the audit row:
/// the holder's agent carries over to the new key (one personal agent per
/// holder), and whoever reads the trail should see where it now points.
pub async fn last_revoked_base_url_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
) -> Result<Option<String>, DbError> {
    let url: Option<String> = sqlx::query_scalar(
        "SELECT base_url FROM personal_provider_link \
          WHERE workspace_id = $1 AND owner_member_id = $2 AND revoked_at IS NOT NULL \
          ORDER BY revoked_at DESC, id DESC LIMIT 1",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(url)
}

/// Lock the key row, then say whether the holder already has a personal agent.
/// The lock serialises two creates (and a create against a revoke) on the same
/// key; `agent_owner_key_holder_uk` is the backstop.
pub async fn holder_has_personal_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    link_id: Uuid,
    owner_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query(
        "SELECT 1 FROM personal_provider_link WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(link_id)
    .fetch_optional(&mut *conn)
    .await?;
    let exists: Option<i32> = sqlx::query_scalar(
        "SELECT 1 FROM agent WHERE workspace_id = $1 AND owner_human_id = $2 AND uses_owner_key",
    )
    .bind(workspace_id)
    .bind(owner_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(exists.is_some())
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RevokeOutcome {
    Revoked(PersonalLinkInfo),
    AlreadyRevoked(PersonalLinkInfo),
    NotFound,
}

/// Revoke (one way). The row is locked first so two concurrent revokes agree on
/// who revoked it.
pub async fn revoke_personal_link_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    link_id: Uuid,
    revoked_by: Uuid,
) -> Result<RevokeOutcome, DbError> {
    let locked: Option<(Option<i64>,)> = sqlx::query_as(
        "SELECT floor(extract(epoch from revoked_at) * 1000)::bigint \
           FROM personal_provider_link \
          WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(link_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((revoked_at,)) = locked else {
        return Ok(RevokeOutcome::NotFound);
    };
    if revoked_at.is_none() {
        sqlx::query(
            "UPDATE personal_provider_link SET revoked_at = now(), revoked_by = $3 \
              WHERE workspace_id = $1 AND id = $2 AND revoked_at IS NULL",
        )
        .bind(workspace_id)
        .bind(link_id)
        .bind(revoked_by)
        .execute(&mut *conn)
        .await?;
    }
    let row = find_personal_link_in_tx(conn, workspace_id, link_id).await?;
    Ok(match (row, revoked_at.is_some()) {
        (Some(row), false) => RevokeOutcome::Revoked(row),
        (Some(row), true) => RevokeOutcome::AlreadyRevoked(row),
        (None, _) => RevokeOutcome::NotFound,
    })
}

/// The worker's row: the sealed key of **the agent's own owner**, and only when
/// every link in the chain holds — the agent is `owner_only`, its brain is the
/// owner's key, the key is that owner's, issued in this workspace, not revoked,
/// and the owner is still an active human member. Anything else is `None`, and
/// `None` means the turn is refused — never that some other credential answers.
#[derive(Clone, PartialEq, Eq)]
pub struct StoredOwnerKey {
    pub link_id: Uuid,
    pub workspace_id: Uuid,
    pub owner_member_id: Uuid,
    pub format: String,
    pub base_url: String,
    pub bearer_ciphertext: Vec<u8>,
    pub envelope: ModelEnvelopeColumns,
}

impl fmt::Debug for StoredOwnerKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredOwnerKey")
            .field("link_id", &self.link_id)
            .field("workspace_id", &self.workspace_id)
            .field("owner_member_id", &self.owner_member_id)
            .field("format", &self.format)
            .field("base_url", &self.base_url)
            .field("bearer_ciphertext", &"<redacted>")
            .field("bearer_ciphertext_bytes", &self.bearer_ciphertext.len())
            .field("envelope", &self.envelope)
            .finish()
    }
}

impl StoredOwnerKey {
    /// True only when the row is confirmed as an unmigrated legacy v1 row.
    pub fn is_confirmed_unmigrated(&self) -> bool {
        self.envelope.is_confirmed_unmigrated()
    }
}

type StoredOwnerKeyRow = (
    Uuid,
    Uuid,
    Uuid,
    String,
    String,
    Vec<u8>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
);

pub async fn read_owner_key_for_agent(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<StoredOwnerKey>, DbError> {
    read_owner_key_for_agent_impl(conn, workspace_id, agent_member_id, false).await
}

/// [`read_owner_key_for_agent`] taking `FOR SHARE OF l` on `personal_provider_link` so a
/// concurrent `UPDATE personal_provider_link SET revoked_at = now()` commits before this
/// pre-send verification reads `revoked_at` (#7790).
pub async fn read_owner_key_for_agent_for_share(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<StoredOwnerKey>, DbError> {
    read_owner_key_for_agent_impl(conn, workspace_id, agent_member_id, true).await
}

/// Whether this `uses_owner_key` agent's owner has a revoked `personal_provider_link` row
/// (distinguishing an explicitly revoked key from a key that was never issued; #7790).
pub async fn has_revoked_owner_key_for_agent(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM agent a \
             JOIN personal_provider_link l \
               ON l.workspace_id = a.workspace_id \
              AND l.owner_member_id = a.owner_human_id \
              AND l.revoked_at IS NOT NULL \
            WHERE a.workspace_id = $1 AND a.member_id = $2 \
              AND a.invocation_scope = 'owner_only' AND a.uses_owner_key \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

async fn read_owner_key_for_agent_impl(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    lock_for_share: bool,
) -> Result<Option<StoredOwnerKey>, DbError> {
    let lock_clause = if lock_for_share {
        " FOR SHARE OF l"
    } else {
        ""
    };
    let sql = format!(
        "SELECT l.id, l.workspace_id, l.owner_member_id, l.format, l.base_url, \
                COALESCE(l.bearer_ciphertext, ''::bytea), \
                l.envelope_format, l.envelope_body_generation, l.envelope_wrap_generation, \
                l.envelope_master_key_ref, l.sealed_envelope \
           FROM agent a \
           JOIN personal_provider_link l \
             ON l.workspace_id = a.workspace_id \
            AND l.owner_member_id = a.owner_human_id \
            AND l.revoked_at IS NULL \
           JOIN member o \
             ON o.id = l.owner_member_id AND o.workspace_id = l.workspace_id \
            AND o.kind = 'human' AND o.status = 'active' AND o.deleted_at IS NULL \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND a.invocation_scope = 'owner_only' AND a.uses_owner_key \
            AND a.classification_status = 'classified' \
            AND ( \
              a.classification = 'personal' \
              OR ( \
                a.classification = 'team' \
                AND EXISTS ( \
                  SELECT 1 \
                    FROM ( \
                      SELECT id, personal_key_state, owner_pays_confirmed, retained_personal_link_id \
                        FROM agent_promotion_proposal \
                       WHERE workspace_id = a.workspace_id \
                         AND agent_member_id = a.member_id \
                         AND status = 'promoted' \
                       ORDER BY settled_at DESC, id DESC \
                       LIMIT 1 \
                    ) prop \
                    LEFT JOIN LATERAL ( \
                      SELECT t.personal_key_state, t.owner_pays_confirmed, t.retained_personal_link_id \
                        FROM agent_ownership_transition t \
                       WHERE t.workspace_id = a.workspace_id \
                         AND t.agent_member_id = a.member_id \
                         AND t.source_promotion_proposal_id = prop.id \
                       ORDER BY t.transition_seq DESC \
                       LIMIT 1 \
                    ) tr ON true \
                   WHERE CASE \
                           WHEN tr.personal_key_state IS NOT NULL THEN \
                             tr.personal_key_state = 'retained' \
                             AND tr.owner_pays_confirmed = true \
                             AND tr.retained_personal_link_id = l.id \
                           ELSE \
                             prop.personal_key_state = 'retained' \
                             AND prop.owner_pays_confirmed = true \
                             AND prop.retained_personal_link_id = l.id \
                         END \
                ) \
              ) \
            ){lock_clause}"
    );
    let row: Option<StoredOwnerKeyRow> = sqlx::query_as(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.map(
        |(
            link_id,
            workspace_id,
            owner_member_id,
            format,
            base_url,
            bearer_ciphertext,
            envelope_format,
            body_generation,
            wrap_generation,
            master_key_ref,
            sealed_envelope,
        )| StoredOwnerKey {
            link_id,
            workspace_id,
            owner_member_id,
            format,
            base_url,
            bearer_ciphertext,
            envelope: ModelEnvelopeColumns {
                envelope_format,
                body_generation,
                wrap_generation,
                master_key_ref,
                sealed_envelope,
            },
        },
    ))
}

/// A stored key with its envelope opened. Never serialize this.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecryptedOwnerKey {
    pub base_url: String,
    pub credential: LinkCredential,
}

#[derive(Debug, thiserror::Error)]
pub enum PersonalKeyUnusable {
    #[error("personal key could not be opened: {0}")]
    Crypto(#[from] CryptoError),
    #[error("personal key envelope does not match its format")]
    EnvelopeMismatch,
}

#[derive(Debug, thiserror::Error)]
pub enum PersonalKeyVaultUnusable {
    #[error("personal key could not be opened: {0}")]
    Vault(#[from] ModelOpenError),
    #[error("personal key envelope does not match its format")]
    EnvelopeMismatch,
}

/// Open a confirmed unmigrated legacy v1 personal key and check it is a plain
/// API key of the stored format. Refuses any non-unmigrated row without touching
/// `bearer_ciphertext`.
pub fn decrypt_personal_link(
    stored: &StoredOwnerKey,
    master_key: &str,
) -> Result<DecryptedOwnerKey, PersonalKeyUnusable> {
    if !stored.is_confirmed_unmigrated() {
        return Err(PersonalKeyUnusable::Crypto(CryptoError::BadVersion));
    }
    let plaintext = open_bearer(&stored.bearer_ciphertext, master_key)?;
    parse_personal_key_plaintext(&plaintext, stored).ok_or(PersonalKeyUnusable::EnvelopeMismatch)
}

/// Dual-format reader for `personal_provider_link` (ADR-0228 D4 / #6456).
///
/// Authenticates installation, purpose, `link_id`, provider `format`, `base_url`,
/// `workspace_id`, and `owner_member_id` on v2 rows; confirms workspace matches
/// `expected_workspace_id`; never falls back to legacy `bearer_ciphertext`.
pub fn decrypt_personal_link_for_vault(
    stored: &StoredOwnerKey,
    expected_workspace_id: Uuid,
    reader: &ModelVaultReader,
) -> Result<DecryptedOwnerKey, PersonalKeyVaultUnusable> {
    if stored.workspace_id != expected_workspace_id {
        return Err(PersonalKeyVaultUnusable::Vault(
            ModelOpenError::VaultClosed(VaultError::InvalidBinding("workspace_id")),
        ));
    }
    let binding = StoredRowBindingInput {
        purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
        credential_row_id: stored.link_id,
        provider: Some(&stored.format),
        allowed_destination: &stored.base_url,
        scope: ModelCredentialScope::Personal {
            workspace_id: stored.workspace_id,
            owner_member_id: stored.owner_member_id,
        },
    };
    let opened = open_stored_model_secret(
        &stored.envelope,
        &stored.bearer_ciphertext,
        &binding,
        reader,
    )?;
    let plaintext = opened
        .into_plaintext()
        .map_err(|e| PersonalKeyVaultUnusable::Vault(ModelOpenError::VaultClosed(e)))?;
    parse_personal_key_plaintext(&plaintext, stored)
        .ok_or(PersonalKeyVaultUnusable::EnvelopeMismatch)
}

fn parse_personal_key_plaintext(
    plaintext: &str,
    stored: &StoredOwnerKey,
) -> Option<DecryptedOwnerKey> {
    let credential = LinkCredential::parse(plaintext);
    let matches = match (&credential, stored.format.as_str()) {
        (LinkCredential::Bearer(key), "openai") => !key.trim().is_empty(),
        (LinkCredential::AnthropicKey(key), "anthropic") => !key.trim().is_empty(),
        _ => false,
    };
    matches.then(|| DecryptedOwnerKey {
        base_url: stored.base_url.clone(),
        credential,
    })
}

/// Closed official catalog for member-direct personal keys (ADR-0228 D4 / 로6-1).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum DirectPersonalKeyProvider {
    Openai,
    Anthropic,
    Xai,
    Google,
    Openrouter,
}

impl DirectPersonalKeyProvider {
    pub fn catalog_entry(self) -> (&'static str, &'static str, ProviderFormat) {
        WORKSPACE_TEAM_OFFICIAL_CATALOG[self as usize]
    }
    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "openai" => Some(Self::Openai),
            "anthropic" => Some(Self::Anthropic),
            "xai" => Some(Self::Xai),
            "google" => Some(Self::Google),
            "openrouter" => Some(Self::Openrouter),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectPersonalKeyMemberStatus {
    Active,
    Suspended,
    Removed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirectPersonalKeyActor {
    pub workspace_id: Uuid,
    pub member_id: Uuid,
    pub is_human: bool,
    pub status: DirectPersonalKeyMemberStatus,
    pub workspace_role: Option<WorkspaceRole>,
}

#[derive(Clone, Copy)]
pub struct DirectPersonalKeyInput<'a> {
    pub workspace_id: Uuid,
    pub owner_member_id: Uuid,
    pub provider: &'a str,
    pub direct_base_url: Option<&'a str>,
}

impl fmt::Debug for DirectPersonalKeyInput<'_> {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("DirectPersonalKeyInput(<redacted>)")
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DirectPersonalKeyCandidate {
    pub workspace_id: Uuid,
    pub owner_member_id: Uuid,
    pub provider: DirectPersonalKeyProvider,
    pub official_base_url: &'static str,
    pub format: ProviderFormat,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum DirectPersonalKeyRefusal {
    #[error("direct personal key registration is not allowed for this caller or scope")]
    CallerOrScopeDenied,
    #[error("direct personal key registration requires an official catalog provider")]
    ProviderNotInCatalog,
    #[error("direct URL is not allowed for personal keys")]
    DirectUrlNotAllowed,
}

/// Pure, side-effect-free input gate for member-direct personal keys (ADR-0228 로6-1).
/// Separated from admin `issue`/`revoke`; never inherits legacy URL allowance, never stores/seals.
pub fn evaluate_direct_personal_key_input(
    actor: &DirectPersonalKeyActor,
    input: &DirectPersonalKeyInput<'_>,
) -> Result<DirectPersonalKeyCandidate, DirectPersonalKeyRefusal> {
    let role_ok = matches!(
        actor.workspace_role,
        Some(WorkspaceRole::Owner | WorkspaceRole::Admin | WorkspaceRole::Member)
    );
    if !actor.is_human
        || actor.status != DirectPersonalKeyMemberStatus::Active
        || !role_ok
        || actor.workspace_id.is_nil()
        || actor.workspace_id != input.workspace_id
        || actor.member_id.is_nil()
        || actor.member_id != input.owner_member_id
    {
        return Err(DirectPersonalKeyRefusal::CallerOrScopeDenied);
    }
    if input.direct_base_url.is_some() {
        return Err(DirectPersonalKeyRefusal::DirectUrlNotAllowed);
    }
    let provider = DirectPersonalKeyProvider::parse(input.provider)
        .ok_or(DirectPersonalKeyRefusal::ProviderNotInCatalog)?;
    let (_, official_base_url, format) = provider.catalog_entry();
    Ok(DirectPersonalKeyCandidate {
        workspace_id: input.workspace_id,
        owner_member_id: input.owner_member_id,
        provider,
        official_base_url,
        format,
    })
}

/// Read-only snapshot of live member status and workspace role in a tenant transaction.
pub async fn read_direct_personal_key_actor_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<DirectPersonalKeyActor>, DbError> {
    let q = "SELECT m.kind::text, m.status::text, (m.deleted_at IS NOT NULL), wm.role::text \
             FROM member m LEFT JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
             WHERE m.workspace_id = $1 AND m.id = $2";
    let row: Option<(String, String, bool, Option<String>)> = sqlx::query_as(q)
        .bind(workspace_id)
        .bind(member_id)
        .fetch_optional(&mut *conn)
        .await?;
    Ok(row.map(|(kind, st, del, role)| DirectPersonalKeyActor {
        workspace_id,
        member_id,
        is_human: kind == "human",
        status: match (del, st.as_str()) {
            (false, "active") => DirectPersonalKeyMemberStatus::Active,
            (false, "suspended") => DirectPersonalKeyMemberStatus::Suspended,
            _ => DirectPersonalKeyMemberStatus::Removed,
        },
        workspace_role: role.as_deref().and_then(WorkspaceRole::from_db_label),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::crypto::seal_bearer;

    #[test]
    fn the_fingerprint_is_stable_trimmed_and_keyed() {
        let a = key_fingerprint("sk-live-abc", "master-one");
        assert_eq!(a, key_fingerprint("  sk-live-abc\n", "master-one"));
        assert_ne!(a, key_fingerprint("sk-live-abd", "master-one"));
        assert_ne!(a, key_fingerprint("sk-live-abc", "master-two"));
        assert_eq!(a.len(), 64);
        assert!(!a.contains("sk-live"));
    }

    #[test]
    fn hmac_sha256_matches_the_rfc_4231_vectors() {
        let hex = |bytes: [u8; 32]| bytes.iter().map(|b| format!("{b:02x}")).collect::<String>();
        // RFC 4231 test case 1 and test case 6 (a key longer than the block).
        assert_eq!(
            hex(hmac_sha256(&[0x0b; 20], b"Hi There")),
            "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"
        );
        assert_eq!(
            hex(hmac_sha256(
                &[0xaa; 131],
                b"Test Using Larger Than Block-Size Key - Hash Key First"
            )),
            "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"
        );
    }

    fn stored(format: &str, plaintext: &str) -> StoredOwnerKey {
        StoredOwnerKey {
            link_id: Uuid::nil(),
            workspace_id: Uuid::nil(),
            owner_member_id: Uuid::nil(),
            format: format.into(),
            base_url: "https://api.example.com/v1".into(),
            bearer_ciphertext: seal_bearer(plaintext, "master").unwrap(),
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
        }
    }

    #[test]
    fn only_a_plain_api_key_of_the_stored_format_opens() {
        let ok = decrypt_personal_link(&stored("openai", "sk-test-1"), "master").unwrap();
        assert!(matches!(ok.credential, LinkCredential::Bearer(ref key) if key == "sk-test-1"));

        let anthropic = LinkCredential::AnthropicKey("sk-ant-1".into()).to_sealed_plaintext();
        assert!(decrypt_personal_link(&stored("anthropic", &anthropic), "master").is_ok());
        // wrong format for the envelope, in both directions
        assert!(decrypt_personal_link(&stored("openai", &anthropic), "master").is_err());
        assert!(decrypt_personal_link(&stored("anthropic", "sk-test-1"), "master").is_err());
        // a subscription grant can never be a personal key
        let grant = r#"{"kind":"oauth-openai","refresh_token":"r","access_token":"a"}"#;
        assert!(decrypt_personal_link(&stored("openai", grant), "master").is_err());
        // wrong master key
        assert!(decrypt_personal_link(&stored("openai", "sk-test-1"), "other").is_err());
    }

    #[test]
    fn direct_personal_key_input_enforces_catalog_self_owner_and_leak_free_refusal() {
        use evaluate_direct_personal_key_input as eval;
        use DirectPersonalKeyMemberStatus as S;
        use DirectPersonalKeyProvider as P;
        use DirectPersonalKeyRefusal as R;
        use WorkspaceRole as WR;
        let (w1, w2) = (Uuid::from_u128(11), Uuid::from_u128(12));
        let (me, other, nil) = (Uuid::from_u128(21), Uuid::from_u128(22), Uuid::nil());
        let ok = DirectPersonalKeyActor {
            workspace_id: w1,
            member_id: me,
            is_human: true,
            status: S::Active,
            workspace_role: Some(WR::Member),
        };
        let mk_i = |ws, o, p, u| DirectPersonalKeyInput {
            workspace_id: ws,
            owner_member_id: o,
            provider: p,
            direct_base_url: u,
        };
        let opens = crate::crypto::thread_open_bearer_call_count();
        assert_eq!(P::parse(" OpenAI "), Some(P::Openai));
        for (cid, curl, cfmt) in WORKSPACE_TEAM_OFFICIAL_CATALOG {
            let p = P::parse(cid).unwrap();
            assert_eq!(p.catalog_entry(), (cid, curl, cfmt));
            for role in [WR::Member, WR::Admin, WR::Owner] {
                let mut a = ok;
                a.workspace_role = Some(role);
                let i = mk_i(w1, me, cid, None);
                let c = eval(&a, &i).unwrap();
                assert_eq!(eval(&a, &i), Ok(c));
                assert_eq!((c.workspace_id, c.owner_member_id, c.provider), (w1, me, p));
                assert_eq!((c.official_base_url, c.format), (curl, cfmt));
            }
        }
        let urls = [
            "https://api.provider-one.example/v1",
            "https://api.openai.com/v1",
            "http://127.0.0.1:9000/v1",
            "https://169.254.169.254/v1",
            "",
        ];
        for (p, u, exp, raw) in urls
            .into_iter()
            .map(|u| ("openai", Some(u), R::DirectUrlNotAllowed, "provider-one"))
            .chain(
                ["custom", "raw-probe", "", " ", "https://api.openai.com/v1"]
                    .into_iter()
                    .map(|p| (p, None, R::ProviderNotInCatalog, "raw-probe")),
            )
        {
            let i = mk_i(w1, me, p, u);
            let e = eval(&ok, &i).unwrap_err();
            assert_eq!(e, exp);
            assert!(!format!("{i:?}|{e}|{e:?}").contains(raw));
        }
        let (w2s, os) = (w2.to_string(), other.to_string());
        let leaks = [w2s.as_str(), os.as_str(), "exists", "duplicate", "attached"];
        for (aws, aid, h, st, role, tws, owner) in [
            (w1, me, true, S::Active, Some(WR::Owner), w1, other),
            (w1, me, true, S::Active, Some(WR::Admin), w1, other),
            (w1, me, true, S::Active, Some(WR::Member), w1, other),
            (w1, me, true, S::Active, Some(WR::Owner), w2, me),
            (w1, me, true, S::Active, Some(WR::Guest), w1, me),
            (w1, me, true, S::Suspended, Some(WR::Owner), w1, me),
            (w1, me, true, S::Removed, Some(WR::Member), w1, me),
            (w1, me, true, S::Active, None, w1, me),
            (w1, me, false, S::Active, Some(WR::Member), w1, me),
            (nil, me, true, S::Active, Some(WR::Member), nil, me),
            (w1, nil, true, S::Active, Some(WR::Member), w1, nil),
        ] {
            let mut a = ok;
            (a.workspace_id, a.member_id, a.is_human) = (aws, aid, h);
            (a.status, a.workspace_role) = (st, role);
            let i = mk_i(tws, owner, "openai", None);
            let e = eval(&a, &i).unwrap_err();
            assert_eq!((e, eval(&a, &i)), (R::CallerOrScopeDenied, Err(e)));
            let txt = format!("{e}|{e:?}");
            assert!(leaks.iter().all(|s| !txt.contains(s)), "leaked in `{txt}`");
        }
        assert_eq!(crate::crypto::thread_open_bearer_call_count(), opens);
    }
}
