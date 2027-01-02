//! The provider cascade: `provider_link_chain` (migration 042) plus the pure
//! fall-over rule.
//!
//! Port of Swift `Provider/ProviderLinkChainStore.swift` + `ProviderCascade.swift`
//! (ADR-0135 D1).
//!
//! **Position 0 is not in this table.** It is the legacy `provider_link`
//! singleton — or, when no row is configured, the boot-time `HERMES_*` env trio.
//! Migration 042's `position >= 1` CHECK is what keeps the two stores from
//! drifting into two records of the same hop, so nothing here ever writes a 0.
//!
//! **The fall-over rule is the ADR.** Only a provider-side *availability*
//! failure — no response, any 5xx, or 429 — advances to the next hop. Every other
//! 4xx is a caller/config error and propagates, because retrying it on a second
//! provider spends a second budget on the same guaranteed failure and hides the
//! real cause.

use std::fmt;

use momo_db::DbError;
use sqlx::PgConnection;
use uuid::Uuid;

use crate::crypto::open_bearer;
use crate::link::{ProviderSource, ResolvedProvider};
use crate::model_vault::{
    open_stored_model_secret, ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns,
    ModelOpenError, ModelVaultReader, StoredRowBindingInput, MODEL_ENVELOPE_FORMAT_LEGACY,
};
use crate::oauth::LinkCredential;
use crate::presets::ProviderFormat;
use crate::provider::{redacted_endpoint_label, ProviderMode};

/// Upper bound on configured fallback hops (Swift :34). A cascade is an
/// availability net, not a load balancer: each extra hop multiplies both the
/// worst-case latency of a failing turn and the number of budgets one prompt can
/// spend.
pub const MAX_CHAIN_ENTRIES: usize = 8;

/// Reason label for "the provider never answered" (Swift
/// `ProviderCascadeClassifier.unreachableReason`).
pub const UNREACHABLE_REASON: &str = "provider_unreachable";
/// Reason label for 429 (Swift `rateLimitedReason`).
pub const RATE_LIMITED_REASON: &str = "provider_rate_limited";

/// One stored fallback hop, bearer still sealed.
#[derive(Clone, PartialEq, Eq)]
pub struct StoredChainEntry {
    pub id: Uuid,
    pub position: i32,
    pub base_url: String,
    pub bearer_ciphertext: Vec<u8>,
    pub mode: String,
    pub enabled: bool,
    pub provider_format: Option<String>,
    pub envelope: ModelEnvelopeColumns,
    pub updated_by_member_id: Option<Uuid>,
    pub updated_at_ms: i64,
}

impl fmt::Debug for StoredChainEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredChainEntry")
            .field("id", &self.id)
            .field("position", &self.position)
            .field("base_url", &self.base_url)
            .field("bearer_ciphertext", &"<redacted>")
            .field("bearer_ciphertext_bytes", &self.bearer_ciphertext.len())
            .field("mode", &self.mode)
            .field("enabled", &self.enabled)
            .field("provider_format", &self.provider_format)
            .field("envelope", &self.envelope)
            .field("updated_by_member_id", &self.updated_by_member_id)
            .field("updated_at_ms", &self.updated_at_ms)
            .finish()
    }
}

impl StoredChainEntry {
    /// True only when the row is confirmed as an unmigrated legacy v1 row.
    pub fn is_confirmed_unmigrated(&self) -> bool {
        self.envelope.is_confirmed_unmigrated()
    }
}

/// One hop written by [`replace_chain_entries`], preserving `id` so cascade
/// order changes do not break row-bound v2 envelopes.
#[derive(Clone, PartialEq, Eq)]
pub struct ChainWriteEntry {
    pub id: Uuid,
    pub position: i32,
    pub base_url: String,
    pub bearer_ciphertext: Option<Vec<u8>>,
    pub mode: String,
    pub enabled: bool,
    pub provider_format: Option<String>,
    pub envelope: ModelEnvelopeColumns,
}

impl fmt::Debug for ChainWriteEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ChainWriteEntry")
            .field("id", &self.id)
            .field("position", &self.position)
            .field("base_url", &self.base_url)
            .field(
                "bearer_ciphertext",
                &self.bearer_ciphertext.as_ref().map(|_| "<redacted>"),
            )
            .field(
                "bearer_ciphertext_bytes",
                &self.bearer_ciphertext.as_ref().map(Vec::len),
            )
            .field("mode", &self.mode)
            .field("enabled", &self.enabled)
            .field("provider_format", &self.provider_format)
            .field("envelope", &self.envelope)
            .finish()
    }
}

/// A stored hop with its bearer opened. Never serialized (ADR-0004).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DecryptedChainEntry {
    pub id: Uuid,
    pub position: i32,
    pub base_url: String,
    /// What is presented: the key itself, whatever it is sealed in.
    pub bearer: String,
    /// What the key is, and with it the wire it speaks (#8099): an Anthropic key never rides as a Bearer.
    pub credential: LinkCredential,
    pub mode: ProviderMode,
    pub enabled: bool,
}

/// What a hop's sealed plaintext is. Only an Anthropic key is told apart from the opaque bearer a hop has always been; a
/// row that says so in its format and holds a bare key is one too.
fn hop_credential(plaintext: String, format: Option<&str>) -> LinkCredential {
    match LinkCredential::parse(&plaintext) {
        LinkCredential::AnthropicKey(key) => LinkCredential::AnthropicKey(key),
        _ if format == Some(ProviderFormat::Anthropic.as_str()) => {
            LinkCredential::AnthropicKey(plaintext)
        }
        _ => LinkCredential::Bearer(plaintext),
    }
}

/// The desired state of one hop as the operator supplied it.
///
/// `bearer: None` means "keep the secret already stored **at this position**",
/// and only while the hop stays on the stored hop's origin (#3040,
/// [`crate::same_origin`]; the route answers 409 `key_required_for_new_origin`
/// otherwise). That is why a position is an identity and never silently
/// rewritten: moving a base URL to another position without re-typing its key
/// would pair it with a different provider's credential.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChainEntryInput {
    pub position: i32,
    pub base_url: String,
    pub bearer: Option<String>,
    pub mode: ProviderMode,
    pub enabled: bool,
}

/// Where a cascade hop's configuration came from (Swift `ProviderCascadeHop.Source`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CascadeSource {
    /// Position 0, from the `provider_link` singleton (migration 039).
    ProviderLink,
    /// Position 0 with no DB row — the boot-time `HERMES_*` env trio.
    Environment,
    /// Position >= 1, from `provider_link_chain` (migration 042).
    Chain,
}

impl CascadeSource {
    pub fn as_str(self) -> &'static str {
        match self {
            CascadeSource::ProviderLink => "provider_link",
            CascadeSource::Environment => "environment",
            CascadeSource::Chain => "chain",
        }
    }
}

/// One resolved hop, bearer included. **Never serialize this type** — the REST
/// projection carries a masked tail instead.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CascadeHop {
    pub position: i32,
    pub source: CascadeSource,
    pub base_url: String,
    pub bearer: String,
    /// A hop from position 1 on whose key is Anthropic's. What the head holds is the caller's to know.
    pub anthropic: bool,
    pub mode: ProviderMode,
    pub enabled: bool,
}

impl CascadeHop {
    pub fn endpoint_label(&self) -> String {
        redacted_endpoint_label(&self.base_url)
    }

    /// Swift `isUsable`: URL and bearer both carry real content. A half-written
    /// hop is skipped rather than failing the turn blank.
    pub fn is_usable(&self) -> bool {
        !self.base_url.trim().is_empty() && !self.bearer.trim().is_empty()
    }
}

/// What a real turn would do with a failed hop (Swift `ProviderCascadeDecision`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum CascadeDecision {
    /// Provider-side availability failure — try the next hop, record the switch.
    FallOver(String),
    /// Caller/config error — surface it, never silently re-spend.
    Propagate(String),
}

impl CascadeDecision {
    pub fn is_fall_over(&self) -> bool {
        matches!(self, CascadeDecision::FallOver(_))
    }

    pub fn reason(&self) -> &str {
        match self {
            CascadeDecision::FallOver(reason) | CascadeDecision::Propagate(reason) => reason,
        }
    }
}

/// Classify a coarse **diagnostic probe** reason (Swift `ProviderCascadeClassifier.decide(probeReason:)`).
///
/// Scope boundary (ADR-0135 증보 2026-12-02, #6469): this classifier belongs strictly to
/// diagnostic connection probes (`POST /v1/provider/link/test`). Live model call candidate
/// selection and failover reasons live in [`crate::model_key_policy`], and a diagnostic probe
/// failure must never be treated as live key exhaustion.
///
/// Unknown labels propagate. That default is deliberate: an unrecognised reason
/// is not evidence that the next provider would do better, and treating it as
/// one would turn every future reason string into a silent extra spend.
pub fn classify_probe_reason(reason: Option<&str>) -> CascadeDecision {
    let Some(reason) = reason else {
        return CascadeDecision::Propagate("unknown".to_string());
    };
    if reason == UNREACHABLE_REASON || reason == RATE_LIMITED_REASON {
        return CascadeDecision::FallOver(reason.to_string());
    }
    if let Some(code) = reason
        .strip_prefix("provider_status_")
        .and_then(|code| code.parse::<u16>().ok())
    {
        return classify_status(Some(code));
    }
    CascadeDecision::Propagate(reason.to_string())
}

/// Swift `decide(status:)`. `None` means no response at all.
pub fn classify_status(status: Option<u16>) -> CascadeDecision {
    let Some(status) = status else {
        return CascadeDecision::FallOver(UNREACHABLE_REASON.to_string());
    };
    if status == 429 {
        return CascadeDecision::FallOver(RATE_LIMITED_REASON.to_string());
    }
    let reason = format!("provider_status_{status}");
    if (500..=599).contains(&status) {
        CascadeDecision::FallOver(reason)
    } else {
        CascadeDecision::Propagate(reason)
    }
}

/// Build the whole cascade: the already-resolved position 0, then the chain in
/// ascending position order (Swift `ProviderCascade.plan`).
///
/// `head` arrives resolved, so this never re-implements the DB-over-env
/// precedence that [`crate::link::resolve_link`] owns.
pub fn cascade_plan(head: &ResolvedProvider, chain: &[DecryptedChainEntry]) -> Vec<CascadeHop> {
    let mut hops = vec![CascadeHop {
        position: 0,
        source: match head.source {
            ProviderSource::Database => CascadeSource::ProviderLink,
            ProviderSource::Environment => CascadeSource::Environment,
        },
        base_url: head.config.base_url.clone(),
        bearer: head.config.bearer.clone(),
        anthropic: false,
        mode: head.config.mode,
        enabled: true,
    }];
    let mut sorted: Vec<&DecryptedChainEntry> = chain.iter().collect();
    sorted.sort_by_key(|entry| entry.position);
    hops.extend(sorted.into_iter().map(|entry| CascadeHop {
        position: entry.position,
        source: CascadeSource::Chain,
        base_url: entry.base_url.clone(),
        bearer: entry.bearer.clone(),
        anthropic: matches!(entry.credential, LinkCredential::AnthropicKey(_)),
        mode: entry.mode,
        enabled: entry.enabled,
    }));
    hops
}

/// The hops a real turn would actually attempt, in order (Swift `attemptable`).
pub fn attemptable_hops(hops: &[CascadeHop]) -> Vec<&CascadeHop> {
    hops.iter()
        .filter(|hop| hop.enabled && hop.is_usable())
        .collect()
}

/// Open one stored hop in legacy v1 format. Refuses any non-unmigrated row
/// without touching `bearer_ciphertext`.
pub fn decrypt_chain_entry(
    stored: &StoredChainEntry,
    master_key: &str,
) -> Option<DecryptedChainEntry> {
    if !stored.is_confirmed_unmigrated() {
        return None;
    }
    let bearer = open_bearer(&stored.bearer_ciphertext, master_key).ok()?;
    let credential = hop_credential(bearer, stored.provider_format.as_deref());
    Some(DecryptedChainEntry {
        id: stored.id,
        position: stored.position,
        base_url: stored.base_url.clone(),
        bearer: credential.presentable_bearer().to_string(),
        credential,
        mode: ProviderMode::from_label(&stored.mode).unwrap_or(ProviderMode::LocalMock),
        enabled: stored.enabled,
    })
}

/// Dual-format reader for `provider_link_chain` (ADR-0228 D4 / #6456).
///
/// Binds `stored.id` (never `stored.position`), installation scope, provider,
/// destination, format, and generation. Any non-unmigrated failure returns
/// [`ModelOpenError::VaultClosed`] and never reads `bearer_ciphertext`.
pub fn decrypt_chain_entry_for_vault(
    stored: &StoredChainEntry,
    reader: &ModelVaultReader,
) -> Result<DecryptedChainEntry, ModelOpenError> {
    let binding = StoredRowBindingInput {
        purpose: ModelCredentialPurpose::InstanceTeamFallback,
        credential_row_id: stored.id,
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
    let bearer = opened
        .into_plaintext()
        .map_err(ModelOpenError::VaultClosed)?;
    let credential = hop_credential(bearer, stored.provider_format.as_deref());
    Ok(DecryptedChainEntry {
        id: stored.id,
        position: stored.position,
        base_url: stored.base_url.clone(),
        bearer: credential.presentable_bearer().to_string(),
        credential,
        mode: ProviderMode::from_label(&stored.mode).unwrap_or(ProviderMode::LocalMock),
        enabled: stored.enabled,
    })
}

/// One `provider_link_chain` row as it comes off the wire.
type ChainRow = (
    Uuid,
    i32,
    String,
    Vec<u8>,
    String,
    bool,
    Option<String>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    Option<Uuid>,
    i64,
);

/// Read the chain in cascade order.
pub async fn read_chain(conn: &mut PgConnection) -> Result<Vec<StoredChainEntry>, DbError> {
    let rows: Vec<ChainRow> = sqlx::query_as(
        "SELECT id, \
                position, \
                base_url, \
                COALESCE(bearer_ciphertext, ''::bytea), \
                mode, \
                enabled, \
                provider_format, \
                envelope_format, \
                envelope_body_generation, \
                envelope_wrap_generation, \
                envelope_master_key_ref, \
                sealed_envelope, \
                updated_by, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link_chain \
          ORDER BY position ASC",
    )
    .fetch_all(&mut *conn)
    .await?;
    Ok(chain_from_rows(rows))
}

/// API projection. Keep the row layout without selecting either sealed column.
pub async fn read_chain_metadata(
    conn: &mut PgConnection,
) -> Result<Vec<StoredChainEntry>, DbError> {
    let rows: Vec<ChainRow> = sqlx::query_as(
        "SELECT id, position, base_url, ''::bytea, mode, enabled, provider_format, \
                envelope_format, envelope_body_generation, envelope_wrap_generation, \
                envelope_master_key_ref, NULL::bytea, updated_by, \
                floor(extract(epoch from updated_at) * 1000)::bigint \
           FROM provider_link_chain ORDER BY position ASC",
    )
    .fetch_all(&mut *conn)
    .await?;
    Ok(chain_from_rows(rows))
}

fn chain_from_rows(rows: Vec<ChainRow>) -> Vec<StoredChainEntry> {
    rows.into_iter()
        .map(
            |(
                id,
                position,
                base_url,
                bearer_ciphertext,
                mode,
                enabled,
                provider_format,
                envelope_format,
                body_generation,
                wrap_generation,
                master_key_ref,
                sealed_envelope,
                updated_by,
                updated_at_ms,
            )| {
                StoredChainEntry {
                    id,
                    position,
                    base_url,
                    bearer_ciphertext,
                    mode,
                    enabled,
                    provider_format,
                    envelope: ModelEnvelopeColumns {
                        envelope_format,
                        body_generation,
                        wrap_generation,
                        master_key_ref,
                        sealed_envelope,
                    },
                    updated_by_member_id: updated_by,
                    updated_at_ms,
                }
            },
        )
        .collect()
}

/// Replace the entire chain with explicit row ids and envelope columns, so
/// preserved hops keep their immutable `id` across order/enable edits.
pub async fn replace_chain_entries(
    conn: &mut PgConnection,
    entries: &[ChainWriteEntry],
    updated_by: Uuid,
) -> Result<Vec<StoredChainEntry>, DbError> {
    let next_updated_at_ms: i64 = sqlx::query_scalar(
        "SELECT greatest( \
             floor(extract(epoch from clock_timestamp()) * 1000)::bigint, \
             coalesce(max(floor(extract(epoch from updated_at) * 1000)::bigint) + 1, 1) \
           ) \
           FROM provider_link_chain",
    )
    .fetch_one(&mut *conn)
    .await?;
    // Take both timestamps from the rows we actually replaced, including
    // any concurrent probe that committed before we acquired the row lock.
    type Expiry = Option<chrono::DateTime<chrono::Utc>>;
    let previous: Vec<(Uuid, Expiry, Expiry)> = sqlx::query_as(
        "DELETE FROM provider_link_chain RETURNING id, key_expires_at, key_expiry_checked_at",
    )
    .fetch_all(&mut *conn)
    .await?;
    for entry in entries {
        let (_, expires, checked) = previous
            .iter()
            .copied()
            .find(|(id, _, _)| *id == entry.id)
            .unwrap_or((entry.id, None, None));
        sqlx::query(
            "INSERT INTO provider_link_chain \
               (id, position, base_url, bearer_ciphertext, mode, enabled, provider_format, \
                envelope_format, envelope_body_generation, envelope_wrap_generation, \
                envelope_master_key_ref, sealed_envelope, updated_by, updated_at, key_expires_at, key_expiry_checked_at) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, \
                     timestamptz 'epoch' + ($14::bigint * interval '1 millisecond'), $15, $16)",
        )
        .bind(entry.id)
        .bind(entry.position)
        .bind(&entry.base_url)
        .bind(entry.bearer_ciphertext.as_deref())
        .bind(&entry.mode)
        .bind(entry.enabled)
        .bind(entry.provider_format.as_deref())
        .bind(entry.envelope.envelope_format)
        .bind(entry.envelope.body_generation)
        .bind(entry.envelope.wrap_generation)
        .bind(entry.envelope.master_key_ref.as_deref())
        .bind(entry.envelope.sealed_envelope.as_deref())
        .bind(updated_by)
        .bind(next_updated_at_ms)
        .bind(expires)
        .bind(checked)
        .execute(&mut *conn)
        .await?;
    }
    read_chain(&mut *conn).await
}

/// Replace the entire chain in legacy v1 format (compatibility wrapper for existing callers).
pub async fn replace_chain(
    conn: &mut PgConnection,
    entries: &[(i32, String, Vec<u8>, String, bool)],
    updated_by: Uuid,
) -> Result<Vec<StoredChainEntry>, DbError> {
    let write_entries: Vec<ChainWriteEntry> = entries
        .iter()
        .map(
            |(position, base_url, bearer_ciphertext, mode, enabled)| ChainWriteEntry {
                id: Uuid::new_v4(),
                position: *position,
                base_url: base_url.clone(),
                bearer_ciphertext: Some(bearer_ciphertext.clone()),
                mode: mode.clone(),
                enabled: *enabled,
                provider_format: None,
                envelope: ModelEnvelopeColumns {
                    envelope_format: MODEL_ENVELOPE_FORMAT_LEGACY,
                    body_generation: None,
                    wrap_generation: None,
                    master_key_ref: None,
                    sealed_envelope: None,
                },
            },
        )
        .collect();
    replace_chain_entries(conn, &write_entries, updated_by).await
}

/// Drop every fallback hop; returns how many were removed.
pub async fn delete_all_chain_entries(conn: &mut PgConnection) -> Result<u64, DbError> {
    let removed = delete_all_chain_entries_returning_ids(conn).await?;
    Ok(removed.len() as u64)
}

/// Drop every fallback hop and return the removed row IDs.
pub async fn delete_all_chain_entries_returning_ids(
    conn: &mut PgConnection,
) -> Result<Vec<Uuid>, DbError> {
    let removed: Vec<Uuid> = sqlx::query_scalar("DELETE FROM provider_link_chain RETURNING id")
        .fetch_all(&mut *conn)
        .await?;
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::provider::ProviderConfig;

    fn head(source: ProviderSource) -> ResolvedProvider {
        ResolvedProvider {
            config: ProviderConfig {
                mode: ProviderMode::ExternalHermes,
                base_url: "https://head.example.com/v1".into(),
                bearer: "sk-head-000".into(),
                allow_local_loopback: false,
            },
            source,
        }
    }

    fn hop(position: i32, bearer: &str, enabled: bool) -> DecryptedChainEntry {
        DecryptedChainEntry {
            id: Uuid::from_u128(position as u128),
            position,
            base_url: format!("https://hop{position}.example.com/v1"),
            bearer: bearer.into(),
            credential: LinkCredential::Bearer(bearer.into()),
            mode: ProviderMode::ExternalHermes,
            enabled,
        }
    }

    /// The rule the ADR exists for. Only an availability failure advances.
    #[test]
    fn only_no_response_5xx_and_429_fall_over() {
        assert!(classify_status(None).is_fall_over());
        assert!(classify_status(Some(429)).is_fall_over());
        assert!(classify_status(Some(503)).is_fall_over());
        assert!(classify_status(Some(500)).is_fall_over());
        for caller_error in [400, 401, 403, 404, 422] {
            assert!(
                !classify_status(Some(caller_error)).is_fall_over(),
                "{caller_error}: retrying a caller error spends a second budget on the same failure"
            );
        }
    }

    #[test]
    fn probe_reasons_reclassify_through_the_same_table() {
        assert!(classify_probe_reason(Some(UNREACHABLE_REASON)).is_fall_over());
        assert!(classify_probe_reason(Some(RATE_LIMITED_REASON)).is_fall_over());
        assert!(classify_probe_reason(Some("provider_status_502")).is_fall_over());
        assert!(!classify_probe_reason(Some("provider_status_401")).is_fall_over());
        assert!(!classify_probe_reason(Some("provider_auth_failed")).is_fall_over());
        // #3886: an account with no credit is not evidence the next provider is
        // the one to spend on — it is shown to the operator, not routed around.
        assert!(!classify_probe_reason(Some("provider_no_credit")).is_fall_over());
        assert!(
            !classify_probe_reason(Some("something_new")).is_fall_over(),
            "an unknown reason is not evidence the next provider would do better"
        );
        assert_eq!(
            classify_probe_reason(None),
            CascadeDecision::Propagate("unknown".into())
        );
    }

    /// Position 0 comes from the resolver, not from this table — and its
    /// `source` says which of the two tiers won.
    #[test]
    fn the_plan_starts_at_the_head_and_names_its_tier() {
        let plan = cascade_plan(&head(ProviderSource::Database), &[]);
        assert_eq!(plan.len(), 1);
        assert_eq!(plan[0].position, 0);
        assert_eq!(plan[0].source, CascadeSource::ProviderLink);

        let plan = cascade_plan(&head(ProviderSource::Environment), &[]);
        assert_eq!(plan[0].source, CascadeSource::Environment);
    }

    #[test]
    fn hops_are_planned_in_ascending_position_order() {
        let plan = cascade_plan(
            &head(ProviderSource::Database),
            &[hop(3, "sk-3", true), hop(1, "sk-1", true)],
        );
        assert_eq!(
            plan.iter().map(|hop| hop.position).collect::<Vec<_>>(),
            vec![0, 1, 3]
        );
    }

    /// `attemptableCount` includes position 0 — the panel's copy depends on it,
    /// and the plan a real turn walks starts at the head.
    #[test]
    fn attemptable_counts_the_head_and_drops_parked_or_half_written_hops() {
        let plan = cascade_plan(
            &head(ProviderSource::Database),
            &[
                hop(1, "sk-1", true),
                hop(2, "sk-2", false),
                hop(3, "   ", true),
            ],
        );
        let attemptable = attemptable_hops(&plan);
        assert_eq!(
            attemptable
                .iter()
                .map(|hop| hop.position)
                .collect::<Vec<_>>(),
            vec![0, 1],
            "two live fallbacks behind a live head answer 3, not 2 — and a parked \
             or bearer-less hop is neither"
        );
    }

    #[test]
    fn an_unopenable_hop_is_absent_from_resolution_but_its_row_is_not_lost() {
        let sealed = crate::crypto::seal_bearer("sk-hop", "master").expect("seal");
        let stored = StoredChainEntry {
            id: Uuid::from_u128(1),
            position: 1,
            base_url: "https://hop.example.com/v1".into(),
            bearer_ciphertext: sealed,
            mode: "external-hermes".into(),
            enabled: true,
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        assert!(decrypt_chain_entry(&stored, "master").is_some());
        assert!(
            decrypt_chain_entry(&stored, "rotated").is_none(),
            "the caller keeps the row visible; only resolution skips it"
        );
    }

    /// ADR-0228 D4 (#6456): team chain `position` is NOT credential identity.
    /// Moving a hop from position 1 to position 4 while preserving its `id` must
    /// still open its v2 envelope, whereas swapping its `id` must fail.
    #[test]
    fn v2_chain_hop_opens_across_position_reorders_but_rejects_id_swap() {
        let cfg = crate::model_vault::ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-chain-6456".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let master = "chain-master-secret-6456";
        let mk = cfg.active_master_key(master).unwrap();
        let reader = cfg.reader(master).unwrap();
        let row_id = Uuid::from_u128(0x4444_5555_6666_7777_8888_9999_aaaa_bbbb);
        let binding = crate::model_vault::ModelVaultBinding {
            installation_id: "inst-chain-6456".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamFallback,
            credential_row_id: row_id,
            provider: "openai".to_string(),
            allowed_destination: "https://hop.example.com/v1".to_string(),
            envelope_format: crate::model_vault::MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let sealed = crate::model_vault::seal_v2("sk-hop-v2", &binding, &mk).unwrap();
        let mut stored = StoredChainEntry {
            id: row_id,
            position: 1,
            base_url: "https://hop.example.com/v1".into(),
            bearer_ciphertext: Vec::new(),
            mode: "external-hermes".into(),
            enabled: true,
            provider_format: Some("openai".into()),
            envelope: sealed.into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        let opened_p1 = decrypt_chain_entry_for_vault(&stored, &reader).expect("opens at pos 1");
        assert_eq!(opened_p1.bearer, "sk-hop-v2");

        // Changing cascade position does NOT break v2 authentication.
        stored.position = 4;
        let opened_p4 = decrypt_chain_entry_for_vault(&stored, &reader).expect("opens at pos 4");
        assert_eq!(opened_p4.bearer, "sk-hop-v2");
        assert_eq!(opened_p4.position, 4);

        // Changing immutable row id MUST fail closed.
        stored.id = Uuid::from_u128(0x9999);
        assert!(decrypt_chain_entry_for_vault(&stored, &reader)
            .unwrap_err()
            .is_vault_closed());
    }

    #[test]
    fn the_chain_cap_is_the_swift_cap() {
        assert_eq!(MAX_CHAIN_ENTRIES, 8);
    }
}
