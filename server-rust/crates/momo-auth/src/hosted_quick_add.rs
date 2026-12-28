//! ADR-0162 증보 17 (#7504 / #7505, AI-E1): server-computed preview token,
//! scope/read-tier eligibility judgment, channel eligibility judgment, and
//! one-time `jti` consumption ledger for admin channel quick-add of an already
//! connected team hosted agent.
//!
//! ## Security invariants
//! * `previewToken` uses domain-separated `HMAC-SHA256` (`qapv1.<payload>.<mac>`)
//!   over canonical length-prefixed payload bytes (version, purpose, `jti`,
//!   `issued_at_ms`, `expires_at_ms`, 5-tuple binding, and `snapshot_sha256`).
//! * Keys are never shared with App JWTs, push tokens, OAuth, or webhooks. When
//!   no dedicated secret is configured, the 32-byte key is derived from
//!   `JWT_HMAC` via RFC 5869 `HKDF-SHA256` with info
//!   `"oort.hosted_quick_add.preview_token.v1"`.
//! * Valid for 5 minutes (`300_000` ms) with zero renewal; single-use enforced
//!   inside the approval tenant transaction via the RLS-FORCEd Postgres table
//!   `hosted_quick_add_preview_consumption` (`INSERT ... ON CONFLICT DO NOTHING
//!   RETURNING jti`).
//! * Channel eligibility is judged by a single closed predicate covering guests,
//!   confidential channels (ADR-0231 fail-closed hook), archived channels, DMs,
//!   and ADR-0224 D13 (`OD-Q1` narrowest default).

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine as _;
use chrono::{DateTime, TimeZone, Utc};
use hmac::{Hmac, Mac};
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::hosted_connection::HOSTED_AGENT_SCOPES;

type HmacSha256 = Hmac<Sha256>;

/// Wire prefix for hosted team quick-add preview tokens (QA2 §4).
pub const HOSTED_QUICK_ADD_PREVIEW_PREFIX: &str = "qapv1";
/// Signed payload version byte.
pub const HOSTED_QUICK_ADD_PREVIEW_VERSION: u8 = 1;
/// Signed purpose domain string (distinct from JWT / push / OAuth / webhook).
pub const HOSTED_QUICK_ADD_PREVIEW_PURPOSE: &str = "hosted_quick_add_preview";
/// HKDF-SHA256 `info` label for deriving the preview signing key.
pub const HOSTED_QUICK_ADD_PREVIEW_HKDF_INFO: &[u8] = b"oort.hosted_quick_add.preview_token.v1";
/// Minimum raw byte length for `MOMO_HOSTED_QUICK_ADD_PREVIEW_SECRET`.
pub const HOSTED_QUICK_ADD_PREVIEW_SECRET_MIN_BYTES: usize = 32;
/// Fixed preview token lifetime: 5 minutes (300,000 ms), no extension.
pub const HOSTED_QUICK_ADD_PREVIEW_TTL_MS: i64 = 300_000;
/// Maximum allowed clock skew for future `issued_at_ms` (5 seconds).
pub const HOSTED_QUICK_ADD_PREVIEW_FUTURE_SKEW_MS: i64 = 5_000;
/// Maximum accepted raw `previewToken` string byte length before 400 rejection.
pub const HOSTED_QUICK_ADD_PREVIEW_MAX_BYTES: usize = 4096;
/// Audit `detail.via` marker for admin channel quick-add (QA-P2).
pub const HOSTED_QUICK_ADD_AUDIT_VIA: &str = "admin_channel_quick_add";

/// Fixed canonical payload byte length:
/// `1 (v) + 2 (purpose len) + 24 (purpose) + 16 (jti) + 8 (issued) + 8 (expires)`
/// `+ 5 * 16 (5-tuple binding) + 32 (snapshot_sha256) = 171`.
const CANONICAL_PAYLOAD_LEN: usize = 1 + 2 + 24 + 16 + 8 + 8 + (5 * 16) + 32;

/// RFC 5869 `HKDF-SHA256(salt = "", ikm, info)` producing a 32-byte key.
pub fn derive_preview_key_hkdf_sha256(ikm: &[u8]) -> [u8; 32] {
    hkdf_sha256_32(&[], ikm, HOSTED_QUICK_ADD_PREVIEW_HKDF_INFO)
}

/// General RFC 5869 HKDF-SHA256 (32-byte output) so RFC test vectors can be
/// verified directly in unit tests.
pub(crate) fn hkdf_sha256_32(salt: &[u8], ikm: &[u8], info: &[u8]) -> [u8; 32] {
    // Extract: PRK = HMAC-Hash(salt, IKM); empty salt => HashLen zero bytes.
    let zero_salt = [0u8; 32];
    let effective_salt = if salt.is_empty() {
        &zero_salt[..]
    } else {
        salt
    };
    let mut extract =
        <HmacSha256 as Mac>::new_from_slice(effective_salt).expect("HMAC accepts any key length");
    extract.update(ikm);
    let prk = extract.finalize().into_bytes();

    // Expand (L = 32 = HashLen => N = 1): T(1) = HMAC-Hash(PRK, info || 0x01).
    let mut expand =
        <HmacSha256 as Mac>::new_from_slice(&prk).expect("HMAC accepts any key length");
    expand.update(info);
    expand.update(&[0x01u8]);
    let okm = expand.finalize().into_bytes();
    let mut out = [0u8; 32];
    out.copy_from_slice(&okm);
    out
}

/// Constant-time 32-byte equality (no early exit).
pub fn constant_time_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff = 0u8;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    diff == 0
}

// ---------------------------------------------------------------------------
// Scope combination & effective read-tier judgment (QA2 §1 · §3)
// ---------------------------------------------------------------------------

/// Stored `agent_channel_read_grant` tier values known to this build.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuickAddStoredReadTier {
    MentionThread,
    SinceApproved,
    History,
}

impl QuickAddStoredReadTier {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MentionThread => "mention_thread",
            Self::SinceApproved => "since_approved",
            Self::History => "history",
        }
    }
}

/// Raw read-grant state for `(channel, agent)` fed into quick-add evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuickAddRawReadGrantState {
    /// Zero rows in `agent_channel_read_grant` for this `(channel, agent)`.
    NeverTiered,
    /// No live row, at least one revoked row (`revoked_at IS NOT NULL`).
    RevokedOnly,
    /// Exactly one valid live row (`revoked_at IS NULL`) with known tier and valid `approved_at`.
    Live {
        id: Uuid,
        tier: QuickAddStoredReadTier,
        approved_at_ms: i64,
    },
    /// Stored live row has an unknown tier or missing `approved_at` (fail-closed -> `read_tier_unresolvable`).
    Unresolvable,
}

/// Server-computed actual read tier shown on preview and bound into `snapshot_sha256`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuickAddEffectiveReadTier {
    /// `messages:read` is not in `effective_scopes` (prompt only).
    None,
    /// ① Mentioned message and its thread only.
    MentionThread,
    /// ② Channel messages at or after `approved_at` (already-stored live row).
    SinceApproved,
    /// ③ Full channel history (already-stored live row).
    History,
}

impl QuickAddEffectiveReadTier {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::None => "none",
            Self::MentionThread => "mention_thread",
            Self::SinceApproved => "since_approved",
            Self::History => "history",
        }
    }
}

/// Refusal reasons from QA2 §3 scope/read-tier evaluation.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuickAddScopeError {
    /// Excluded scope combination (제외 1~5, including `OD-Q2` and `OD-Q3` narrow defaults).
    ScopeCombinationNotEligible,
    /// Stored `agent_channel_read_grant` row cannot be resolved to a closed tier (제외 6).
    ReadTierUnresolvable,
}

/// Evaluated scope and effective read-tier facts for one eligible candidate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickAddScopeVerdict {
    /// Sorted, deduplicated `approved_scopes ∩ token_scopes`.
    pub effective_scopes: Vec<String>,
    pub effective_read_tier: QuickAddEffectiveReadTier,
    pub effective_read_grant_id: Option<Uuid>,
    pub effective_read_approved_at_ms: Option<i64>,
    pub can_write_messages: bool,
    pub can_report_runs: bool,
    pub can_receive_inbox: bool,
    pub can_claim_jobs: bool,
    pub can_propose_workspace_actions: bool,
}

/// Evaluate QA2 §3 allowed scope combinations and actual read tier (aligned with
/// `momo_agent::agent_port_read_floor`).
///
/// Enforces:
/// * 제외 5 (integrity): all `approved_scopes` and `token_scopes` are in
///   `HOSTED_AGENT_SCOPES`, `token_scopes ⊆ approved_scopes`, and
///   `agent:port:connect` is present in `effective_scopes`.
/// * 제외 4 (`OD-Q3` narrow default): `workspace:initiate` is excluded.
/// * 제외 2 · 제외 3: must match 허용 A (`(inbox || jobs) && messages:write`) or
///   허용 B (`jobs && agent:runs:callback`).
/// * 제외 6: if `messages:read` is held and the stored read-grant state is
///   `Unresolvable`, fails closed with `ReadTierUnresolvable`.
/// * 제외 1 (`OD-Q2` narrow default): if `messages:read` is held and
///   `NeverTiered` while `channel_access_layer_enabled == false`, excluded with
///   `ScopeCombinationNotEligible`.
/// * Live ②/③ rows are reported truthfully regardless of
///   `channel_access_layer_enabled`, matching `agent_port_read_floor`.
pub fn evaluate_quick_add_scopes_and_read_tier(
    approved_scopes: &[String],
    token_scopes: &[String],
    read_grant_state: QuickAddRawReadGrantState,
    channel_access_layer_enabled: bool,
) -> Result<QuickAddScopeVerdict, QuickAddScopeError> {
    if approved_scopes.is_empty() || token_scopes.is_empty() {
        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
    }

    let mut approved_set: Vec<&str> = Vec::with_capacity(approved_scopes.len());
    for raw in approved_scopes {
        let s = raw.trim();
        if !HOSTED_AGENT_SCOPES.contains(&s) {
            return Err(QuickAddScopeError::ScopeCombinationNotEligible);
        }
        if !approved_set.contains(&s) {
            approved_set.push(s);
        }
    }

    let mut effective: Vec<String> = Vec::with_capacity(token_scopes.len());
    for raw in token_scopes {
        let s = raw.trim();
        // D3 invariant (제외 5): token scopes must be known AND subset of approved_scopes.
        if !HOSTED_AGENT_SCOPES.contains(&s) || !approved_set.contains(&s) {
            return Err(QuickAddScopeError::ScopeCombinationNotEligible);
        }
        if !effective.iter().any(|existing| existing == s) {
            effective.push(s.to_string());
        }
    }
    effective.sort();

    let has = |scope: &str| effective.iter().any(|s| s == scope);

    if !has("agent:port:connect") {
        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
    }
    // 제외 4 (OD-Q3 narrowest default): workspace:initiate excluded from quick-add.
    if has("workspace:initiate") {
        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
    }

    let can_receive_inbox = has("agent:inbox:read");
    let can_claim_jobs = has("agent:jobs:read");
    let can_write_messages = has("messages:write");
    let can_report_runs = has("agent:runs:callback");
    let can_propose_workspace_actions = has("workspace:propose");
    let has_messages_read = has("messages:read");

    let allowed_a = (can_receive_inbox || can_claim_jobs) && can_write_messages;
    let allowed_b = can_claim_jobs && can_report_runs;
    if !allowed_a && !allowed_b {
        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
    }

    let (effective_read_tier, effective_read_grant_id, effective_read_approved_at_ms) =
        if !has_messages_read {
            (QuickAddEffectiveReadTier::None, None, None)
        } else {
            match read_grant_state {
                QuickAddRawReadGrantState::Unresolvable => {
                    return Err(QuickAddScopeError::ReadTierUnresolvable);
                }
                QuickAddRawReadGrantState::Live {
                    id,
                    tier,
                    approved_at_ms,
                } => {
                    let mapped = match tier {
                        QuickAddStoredReadTier::MentionThread => {
                            QuickAddEffectiveReadTier::MentionThread
                        }
                        QuickAddStoredReadTier::SinceApproved => {
                            QuickAddEffectiveReadTier::SinceApproved
                        }
                        QuickAddStoredReadTier::History => QuickAddEffectiveReadTier::History,
                    };
                    (mapped, Some(id), Some(approved_at_ms))
                }
                QuickAddRawReadGrantState::RevokedOnly => {
                    (QuickAddEffectiveReadTier::MentionThread, None, None)
                }
                QuickAddRawReadGrantState::NeverTiered => {
                    if !channel_access_layer_enabled {
                        // 제외 1 (OD-Q2 narrowest default): access layer off + never tiered
                        // would allow full history read under agent_port_read_floor.
                        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
                    }
                    (QuickAddEffectiveReadTier::MentionThread, None, None)
                }
            }
        };

    Ok(QuickAddScopeVerdict {
        effective_scopes: effective,
        effective_read_tier,
        effective_read_grant_id,
        effective_read_approved_at_ms,
        can_write_messages,
        can_report_runs,
        can_receive_inbox,
        can_claim_jobs,
        can_propose_workspace_actions,
    })
}

/// Evaluate effective scopes and actual conversation read tier for a pending
/// **personal** external connection seat request (#7526 AI-E2, ADR-0162 증보 13
/// PX2, aligned with #7505 product/permission representation and
/// `momo_agent::agent_port_read_floor`).
///
/// Enforces fail-closed permission verification (AC 2: "실제 권한을 확인할 수
/// 없으면 승인을 열지 않아요"):
/// * `approved_scopes` and `token_scopes` must both be non-empty, contain only
///   closed `HOSTED_AGENT_SCOPES`, satisfy `token_scopes ⊆ approved_scopes`
///   (D3 invariant), and include `agent:port:connect`.
/// * If `messages:read` is held and the channel's stored read-grant state is
///   `Unresolvable` (unknown tier, duplicate live rows, or missing
///   `approved_at`), fails closed with `ReadTierUnresolvable`.
/// * ADR-0162 N2 · 증보 13 PX2: a personal external connection seated into a
///   channel starts at tier ① (`mention_thread`) and never inherits the team
///   migration full-history exception. When `messages:read` is held and the
///   seat is `NeverTiered` while `channel_access_layer_enabled == false`,
///   `agent_port_read_floor` would leave the seat unrestricted (`History`), so
///   this evaluator fails closed with `ScopeCombinationNotEligible` (excluded
///   from inbox list/count and refused before write on decision).
pub fn evaluate_personal_seat_scopes_and_read_tier(
    approved_scopes: &[String],
    token_scopes: &[String],
    read_grant_state: QuickAddRawReadGrantState,
    channel_access_layer_enabled: bool,
) -> Result<QuickAddScopeVerdict, QuickAddScopeError> {
    if approved_scopes.is_empty() || token_scopes.is_empty() {
        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
    }

    let mut approved_set: Vec<&str> = Vec::with_capacity(approved_scopes.len());
    for raw in approved_scopes {
        let s = raw.trim();
        if !HOSTED_AGENT_SCOPES.contains(&s) {
            return Err(QuickAddScopeError::ScopeCombinationNotEligible);
        }
        if !approved_set.contains(&s) {
            approved_set.push(s);
        }
    }

    let mut effective: Vec<String> = Vec::with_capacity(token_scopes.len());
    for raw in token_scopes {
        let s = raw.trim();
        if !HOSTED_AGENT_SCOPES.contains(&s) || !approved_set.contains(&s) {
            return Err(QuickAddScopeError::ScopeCombinationNotEligible);
        }
        if !effective.iter().any(|existing| existing == s) {
            effective.push(s.to_string());
        }
    }
    effective.sort();

    let has = |scope: &str| effective.iter().any(|s| s == scope);
    if !has("agent:port:connect") {
        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
    }

    let can_receive_inbox = has("agent:inbox:read");
    let can_claim_jobs = has("agent:jobs:read");
    let can_write_messages = has("messages:write");
    let can_report_runs = has("agent:runs:callback");
    let can_propose_workspace_actions = has("workspace:propose");
    let has_messages_read = has("messages:read");

    let (effective_read_tier, effective_read_grant_id, effective_read_approved_at_ms) =
        if !has_messages_read {
            (QuickAddEffectiveReadTier::None, None, None)
        } else {
            match read_grant_state {
                QuickAddRawReadGrantState::Unresolvable => {
                    return Err(QuickAddScopeError::ReadTierUnresolvable);
                }
                QuickAddRawReadGrantState::Live {
                    id,
                    tier,
                    approved_at_ms,
                } => {
                    let mapped = match tier {
                        QuickAddStoredReadTier::MentionThread => {
                            QuickAddEffectiveReadTier::MentionThread
                        }
                        QuickAddStoredReadTier::SinceApproved => {
                            QuickAddEffectiveReadTier::SinceApproved
                        }
                        QuickAddStoredReadTier::History => QuickAddEffectiveReadTier::History,
                    };
                    (mapped, Some(id), Some(approved_at_ms))
                }
                QuickAddRawReadGrantState::RevokedOnly => {
                    (QuickAddEffectiveReadTier::MentionThread, None, None)
                }
                QuickAddRawReadGrantState::NeverTiered => {
                    if !channel_access_layer_enabled {
                        // ADR-0162 N2 · 증보 13 PX2: personal seats start at tier ①
                        // (`mention_thread`) and never inherit the team migration
                        // History exception. Fail closed while the access layer is off.
                        return Err(QuickAddScopeError::ScopeCombinationNotEligible);
                    }
                    (QuickAddEffectiveReadTier::MentionThread, None, None)
                }
            }
        };

    Ok(QuickAddScopeVerdict {
        effective_scopes: effective,
        effective_read_tier,
        effective_read_grant_id,
        effective_read_approved_at_ms,
        can_write_messages,
        can_report_runs,
        can_receive_inbox,
        can_claim_jobs,
        can_propose_workspace_actions,
    })
}

// ---------------------------------------------------------------------------
// Single channel eligibility predicate (QA1 exclusions #1-#4 + ADR-0231 + D13)
// ---------------------------------------------------------------------------

/// Closed reason why a channel is excluded from quick-add.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChannelQuickAddIneligibleReason {
    Dm,
    Archived,
    IsConfidential,
    HasGuests,
    NotOpenToAgentD13,
}

impl ChannelQuickAddIneligibleReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Dm => "dm",
            Self::Archived => "archived",
            Self::IsConfidential => "is_confidential",
            Self::HasGuests => "has_guests",
            Self::NotOpenToAgentD13 => "not_open_to_agent_d13",
        }
    }
}

/// Channel-level facts evaluated by the single channel eligibility predicate.
///
/// NOTE (ADR-0231 D5 / C5): the `channel` table does not yet have a physical
/// confidential column (`installations.rs:248-249`). Callers pass
/// `is_confidential` into this single predicate so the schema-landing PR wires
/// the real column here without adding a second check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ChannelQuickAddFacts<'a> {
    pub kind: &'a str,
    pub browse_listed: bool,
    pub archived: bool,
    pub has_guests: bool,
    pub is_confidential: bool,
}

/// Evaluate channel-wide exclusions (#1 guests, #2 confidential, #3 archived,
/// #4 DM/group DM). Any unknown `kind` fails closed as `Dm`.
pub fn evaluate_channel_quick_add_eligibility(
    facts: &ChannelQuickAddFacts<'_>,
) -> Result<(), ChannelQuickAddIneligibleReason> {
    match facts.kind {
        "public" | "private" => {}
        _ => return Err(ChannelQuickAddIneligibleReason::Dm),
    }
    if facts.archived {
        return Err(ChannelQuickAddIneligibleReason::Archived);
    }
    if facts.is_confidential {
        return Err(ChannelQuickAddIneligibleReason::IsConfidential);
    }
    if facts.has_guests {
        return Err(ChannelQuickAddIneligibleReason::HasGuests);
    }
    Ok(())
}

/// ADR-0224 D13 (`OD-Q1` narrowest default): a channel is open to an agent when
/// it is an unarchived, `browse_listed` public channel OR the agent is already
/// an active member of that channel (`left_at IS NULL`).
pub fn channel_is_open_to_agent_d13(
    facts: &ChannelQuickAddFacts<'_>,
    agent_is_active_member: bool,
) -> bool {
    if facts.archived {
        return false;
    }
    (facts.kind == "public" && facts.browse_listed) || agent_is_active_member
}

// ---------------------------------------------------------------------------
// Canonical snapshot SHA-256 & signed previewToken (QA2 §4)
// ---------------------------------------------------------------------------

/// All state bound into `snapshot_sha256` (ADR-0162 증보 17 QA2 §4 item 5).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QuickAddSnapshotInput<'a> {
    pub active_token_id: Uuid,
    /// Must be sorted & deduplicated (normalized inside [`compute_snapshot_sha256`] too).
    pub effective_scopes: &'a [String],
    pub channel_access_layer_enabled: bool,
    pub hosted_delivery_enabled: bool,
    pub effective_read_tier: QuickAddEffectiveReadTier,
    pub effective_read_grant_id: Option<Uuid>,
    pub effective_read_approved_at_ms: Option<i64>,
    pub existing_team_memory_grant: bool,
    pub channel_kind: &'a str,
    pub browse_listed: bool,
    pub archived: bool,
    pub has_guests: bool,
    pub is_confidential: bool,
    pub approved_channel_count_before: u32,
    pub connection_status: &'a str,
    pub auth_mode: &'a str,
    pub agent_classification: &'a str,
    pub agent_paused: bool,
}

fn hash_len_prefixed_str(hasher: &mut Sha256, value: &str) {
    let bytes = value.as_bytes();
    hasher.update((bytes.len() as u32).to_be_bytes());
    hasher.update(bytes);
}

fn hash_bool(hasher: &mut Sha256, value: bool) {
    hasher.update([u8::from(value)]);
}

fn hash_opt_uuid(hasher: &mut Sha256, value: Option<Uuid>) {
    match value {
        Some(id) => {
            hasher.update([1u8]);
            hasher.update(id.as_bytes());
        }
        None => hasher.update([0u8]),
    }
}

fn hash_opt_i64(hasher: &mut Sha256, value: Option<i64>) {
    match value {
        Some(ts) => {
            hasher.update([1u8]);
            hasher.update(ts.to_be_bytes());
        }
        None => hasher.update([0u8]),
    }
}

/// Compute the deterministic, length-prefixed canonical SHA-256 over every
/// preview snapshot attribute (QA2 §4 item 5).
pub fn compute_snapshot_sha256(input: &QuickAddSnapshotInput<'_>) -> [u8; 32] {
    let mut scopes: Vec<&str> = input.effective_scopes.iter().map(|s| s.as_str()).collect();
    scopes.sort_unstable();
    scopes.dedup();

    let mut hasher = Sha256::new();
    hash_len_prefixed_str(&mut hasher, "oort.hosted_quick_add.snapshot.v1");
    hasher.update(input.active_token_id.as_bytes());
    hasher.update((scopes.len() as u32).to_be_bytes());
    for scope in scopes {
        hash_len_prefixed_str(&mut hasher, scope);
    }
    hash_bool(&mut hasher, input.channel_access_layer_enabled);
    hash_bool(&mut hasher, input.hosted_delivery_enabled);
    hash_len_prefixed_str(&mut hasher, input.effective_read_tier.as_str());
    hash_opt_uuid(&mut hasher, input.effective_read_grant_id);
    hash_opt_i64(&mut hasher, input.effective_read_approved_at_ms);
    hash_bool(&mut hasher, input.existing_team_memory_grant);
    hash_len_prefixed_str(&mut hasher, input.channel_kind);
    hash_bool(&mut hasher, input.browse_listed);
    hash_bool(&mut hasher, input.archived);
    hash_bool(&mut hasher, input.has_guests);
    hash_bool(&mut hasher, input.is_confidential);
    hasher.update(input.approved_channel_count_before.to_be_bytes());
    hash_len_prefixed_str(&mut hasher, input.connection_status);
    hash_len_prefixed_str(&mut hasher, input.auth_mode);
    hash_len_prefixed_str(&mut hasher, input.agent_classification);
    hash_bool(&mut hasher, input.agent_paused);

    let digest = hasher.finalize();
    let mut out = [0u8; 32];
    out.copy_from_slice(&digest);
    out
}

/// Five-tuple binding enforced on every preview token verification.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuickAddPreviewBinding {
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub connection_id: Uuid,
    pub agent_member_id: Uuid,
    pub approver_member_id: Uuid,
}

/// Decoded, MAC-verified preview token claims.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct QuickAddPreviewClaims {
    pub jti: Uuid,
    pub issued_at_ms: i64,
    pub expires_at_ms: i64,
    pub binding: QuickAddPreviewBinding,
    pub snapshot_sha256: [u8; 32],
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum QuickAddPreviewVerifyError {
    /// Unknown format/prefix/version/purpose, bad base64, invalid MAC, or key rotated.
    InvalidOrTampered,
    /// `now_ms > expires_at_ms` or `issued_at_ms > now_ms + 5_000` or malformed TTL.
    Expired,
    /// Valid MAC & live TTL, but 5-tuple binding does not match this request.
    BindingMismatch,
}

fn encode_canonical_payload(claims: &QuickAddPreviewClaims) -> [u8; CANONICAL_PAYLOAD_LEN] {
    let mut buf = [0u8; CANONICAL_PAYLOAD_LEN];
    let purpose = HOSTED_QUICK_ADD_PREVIEW_PURPOSE.as_bytes();
    debug_assert_eq!(purpose.len(), 24);

    let mut pos = 0;
    buf[pos] = HOSTED_QUICK_ADD_PREVIEW_VERSION;
    pos += 1;

    buf[pos..pos + 2].copy_from_slice(&(purpose.len() as u16).to_be_bytes());
    pos += 2;
    buf[pos..pos + purpose.len()].copy_from_slice(purpose);
    pos += purpose.len();

    buf[pos..pos + 16].copy_from_slice(claims.jti.as_bytes());
    pos += 16;
    buf[pos..pos + 8].copy_from_slice(&claims.issued_at_ms.to_be_bytes());
    pos += 8;
    buf[pos..pos + 8].copy_from_slice(&claims.expires_at_ms.to_be_bytes());
    pos += 8;

    buf[pos..pos + 16].copy_from_slice(claims.binding.workspace_id.as_bytes());
    pos += 16;
    buf[pos..pos + 16].copy_from_slice(claims.binding.channel_id.as_bytes());
    pos += 16;
    buf[pos..pos + 16].copy_from_slice(claims.binding.connection_id.as_bytes());
    pos += 16;
    buf[pos..pos + 16].copy_from_slice(claims.binding.agent_member_id.as_bytes());
    pos += 16;
    buf[pos..pos + 16].copy_from_slice(claims.binding.approver_member_id.as_bytes());
    pos += 16;

    buf[pos..pos + 32].copy_from_slice(&claims.snapshot_sha256);
    pos += 32;
    debug_assert_eq!(pos, CANONICAL_PAYLOAD_LEN);
    buf
}

fn decode_canonical_payload(bytes: &[u8]) -> Option<QuickAddPreviewClaims> {
    if bytes.len() != CANONICAL_PAYLOAD_LEN {
        return None;
    }
    let mut pos = 0;
    let version = bytes[pos];
    pos += 1;
    if version != HOSTED_QUICK_ADD_PREVIEW_VERSION {
        return None;
    }
    let purpose_len = u16::from_be_bytes([bytes[pos], bytes[pos + 1]]) as usize;
    pos += 2;
    if purpose_len != HOSTED_QUICK_ADD_PREVIEW_PURPOSE.len() {
        return None;
    }
    if &bytes[pos..pos + purpose_len] != HOSTED_QUICK_ADD_PREVIEW_PURPOSE.as_bytes() {
        return None;
    }
    pos += purpose_len;

    let read_uuid = |p: &mut usize| -> Uuid {
        let mut raw = [0u8; 16];
        raw.copy_from_slice(&bytes[*p..*p + 16]);
        *p += 16;
        Uuid::from_bytes(raw)
    };
    let read_i64 = |p: &mut usize| -> i64 {
        let mut raw = [0u8; 8];
        raw.copy_from_slice(&bytes[*p..*p + 8]);
        *p += 8;
        i64::from_be_bytes(raw)
    };

    let jti = read_uuid(&mut pos);
    let issued_at_ms = read_i64(&mut pos);
    let expires_at_ms = read_i64(&mut pos);
    let binding = QuickAddPreviewBinding {
        workspace_id: read_uuid(&mut pos),
        channel_id: read_uuid(&mut pos),
        connection_id: read_uuid(&mut pos),
        agent_member_id: read_uuid(&mut pos),
        approver_member_id: read_uuid(&mut pos),
    };
    let mut snapshot_sha256 = [0u8; 32];
    snapshot_sha256.copy_from_slice(&bytes[pos..pos + 32]);
    pos += 32;
    debug_assert_eq!(pos, CANONICAL_PAYLOAD_LEN);

    Some(QuickAddPreviewClaims {
        jti,
        issued_at_ms,
        expires_at_ms,
        binding,
        snapshot_sha256,
    })
}

/// Mint a signed `qapv1.<payload_b64url>.<mac_b64url>` preview token valid for
/// exactly 5 minutes (`HOSTED_QUICK_ADD_PREVIEW_TTL_MS`).
pub fn mint_preview_token(
    key: &[u8; 32],
    binding: QuickAddPreviewBinding,
    snapshot_sha256: [u8; 32],
    now_ms: i64,
) -> (String, QuickAddPreviewClaims) {
    let claims = QuickAddPreviewClaims {
        jti: Uuid::new_v4(),
        issued_at_ms: now_ms,
        expires_at_ms: now_ms.saturating_add(HOSTED_QUICK_ADD_PREVIEW_TTL_MS),
        binding,
        snapshot_sha256,
    };
    let payload = encode_canonical_payload(&claims);
    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts 32-byte key");
    mac.update(&payload);
    let tag = mac.finalize().into_bytes();
    let token = format!(
        "{}.{}.{}",
        HOSTED_QUICK_ADD_PREVIEW_PREFIX,
        URL_SAFE_NO_PAD.encode(payload),
        URL_SAFE_NO_PAD.encode(tag),
    );
    (token, claims)
}

/// Verify MAC (constant-time), structure, purpose/version, 5-tuple binding, and
/// 5-minute TTL of a submitted `previewToken`.
pub fn verify_preview_token(
    key: &[u8; 32],
    raw: &str,
    expected_binding: &QuickAddPreviewBinding,
    now_ms: i64,
) -> Result<QuickAddPreviewClaims, QuickAddPreviewVerifyError> {
    let mut parts = raw.split('.');
    let prefix = parts
        .next()
        .ok_or(QuickAddPreviewVerifyError::InvalidOrTampered)?;
    let payload_b64 = parts
        .next()
        .ok_or(QuickAddPreviewVerifyError::InvalidOrTampered)?;
    let mac_b64 = parts
        .next()
        .ok_or(QuickAddPreviewVerifyError::InvalidOrTampered)?;
    if parts.next().is_some() || prefix != HOSTED_QUICK_ADD_PREVIEW_PREFIX {
        return Err(QuickAddPreviewVerifyError::InvalidOrTampered);
    }

    let payload_bytes = URL_SAFE_NO_PAD
        .decode(payload_b64)
        .map_err(|_| QuickAddPreviewVerifyError::InvalidOrTampered)?;
    let mac_bytes = URL_SAFE_NO_PAD
        .decode(mac_b64)
        .map_err(|_| QuickAddPreviewVerifyError::InvalidOrTampered)?;
    if mac_bytes.len() != 32 {
        return Err(QuickAddPreviewVerifyError::InvalidOrTampered);
    }

    let mut mac = <HmacSha256 as Mac>::new_from_slice(key).expect("HMAC accepts 32-byte key");
    mac.update(&payload_bytes);
    mac.verify_slice(&mac_bytes)
        .map_err(|_| QuickAddPreviewVerifyError::InvalidOrTampered)?;

    let claims = decode_canonical_payload(&payload_bytes)
        .ok_or(QuickAddPreviewVerifyError::InvalidOrTampered)?;

    if &claims.binding != expected_binding {
        return Err(QuickAddPreviewVerifyError::BindingMismatch);
    }

    let expected_expires = claims
        .issued_at_ms
        .checked_add(HOSTED_QUICK_ADD_PREVIEW_TTL_MS)
        .ok_or(QuickAddPreviewVerifyError::Expired)?;
    if claims.expires_at_ms != expected_expires
        || claims.issued_at_ms > now_ms.saturating_add(HOSTED_QUICK_ADD_PREVIEW_FUTURE_SKEW_MS)
        || now_ms > claims.expires_at_ms
    {
        return Err(QuickAddPreviewVerifyError::Expired);
    }

    Ok(claims)
}

// ---------------------------------------------------------------------------
// Postgres 1-time `jti` consumption ledger (RLS FORCE + SET LOCAL app.workspace_id)
// ---------------------------------------------------------------------------

/// Check whether `jti` was already consumed by a prior successful quick-add in
/// `workspace_id`. Called inside the tenant transaction before `snapshot_sha256`
/// comparison so replaying a consumed token after channel removal answers
/// `approval_preview_reused` rather than `approval_preview_stale` (QA-T10(b)).
pub async fn is_preview_jti_consumed_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    jti: Uuid,
) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM hosted_quick_add_preview_consumption \
             WHERE workspace_id = $1 AND jti = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(jti)
    .fetch_one(&mut *conn)
    .await
}

/// Atomically consume `jti` inside the approval tenant transaction.
///
/// Returns `Ok(true)` iff this call was the sole consumer (`INSERT ... ON
/// CONFLICT DO NOTHING RETURNING jti`), or `Ok(false)` if `jti` was already
/// consumed (replay). Also opportunistically prunes up to 64 long-expired rows
/// (`expires_at < now() - interval '10 minutes'`) in this workspace.
pub async fn consume_preview_jti_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    jti: Uuid,
    expires_at_ms: i64,
) -> Result<bool, sqlx::Error> {
    let expires_at: DateTime<Utc> = Utc
        .timestamp_millis_opt(expires_at_ms)
        .single()
        .unwrap_or_else(Utc::now);
    let inserted: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO hosted_quick_add_preview_consumption (workspace_id, jti, expires_at) \
         VALUES ($1, $2, $3) \
         ON CONFLICT (workspace_id, jti) DO NOTHING \
         RETURNING jti",
    )
    .bind(workspace_id)
    .bind(jti)
    .bind(expires_at)
    .fetch_optional(&mut *conn)
    .await?;
    if inserted.is_none() {
        return Ok(false);
    }
    // Bounded opportunistic cleanup of long-expired ledger rows (never touches
    // unexpired rows; the table trigger also enforces expires_at < now()).
    let _ = sqlx::query(
        "DELETE FROM hosted_quick_add_preview_consumption \
          WHERE (workspace_id, jti) IN ( \
            SELECT workspace_id, jti \
              FROM hosted_quick_add_preview_consumption \
             WHERE workspace_id = $1 \
               AND expires_at < now() - interval '10 minutes' \
             ORDER BY expires_at ASC \
             LIMIT 64 \
          )",
    )
    .bind(workspace_id)
    .execute(&mut *conn)
    .await?;
    Ok(true)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(list: &[&str]) -> Vec<String> {
        list.iter().map(|v| (*v).to_string()).collect()
    }

    fn base_binding() -> QuickAddPreviewBinding {
        QuickAddPreviewBinding {
            workspace_id: Uuid::from_u128(1),
            channel_id: Uuid::from_u128(2),
            connection_id: Uuid::from_u128(3),
            agent_member_id: Uuid::from_u128(4),
            approver_member_id: Uuid::from_u128(5),
        }
    }

    fn base_snapshot<'a>(scopes: &'a [String]) -> QuickAddSnapshotInput<'a> {
        QuickAddSnapshotInput {
            active_token_id: Uuid::from_u128(10),
            effective_scopes: scopes,
            channel_access_layer_enabled: true,
            hosted_delivery_enabled: true,
            effective_read_tier: QuickAddEffectiveReadTier::None,
            effective_read_grant_id: None,
            effective_read_approved_at_ms: None,
            existing_team_memory_grant: false,
            channel_kind: "public",
            browse_listed: true,
            archived: false,
            has_guests: false,
            is_confidential: false,
            approved_channel_count_before: 1,
            connection_status: "active",
            auth_mode: "static_bearer",
            agent_classification: "team",
            agent_paused: false,
        }
    }

    #[test]
    fn hkdf_sha256_matches_rfc5869_appendix_a3_empty_salt_test_vector() {
        // RFC 5869 Appendix A.3 (SHA-256, zero-length salt & info, L = 42; first 32 bytes):
        // IKM = 0x0b * 22, salt = "", info = ""
        // Expected OKM[0..32] = 8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d
        let ikm = [0x0bu8; 22];
        let okm = hkdf_sha256_32(&[], &ikm, &[]);
        let expected: [u8; 32] = [
            0x8d, 0xa4, 0xe7, 0x75, 0xa5, 0x63, 0xc1, 0x8f, 0x71, 0x5f, 0x80, 0x2a, 0x06, 0x3c,
            0x5a, 0x31, 0xb8, 0xa1, 0x1f, 0x5c, 0x5e, 0xe1, 0x87, 0x9e, 0xc3, 0x45, 0x4e, 0x5f,
            0x3c, 0x73, 0x8d, 0x2d,
        ];
        assert_eq!(okm, expected);
    }

    #[test]
    fn derived_key_is_domain_separated_from_raw_secret() {
        let secret = b"0123456789abcdef0123456789abcdef";
        let derived = derive_preview_key_hkdf_sha256(secret);
        assert_ne!(&derived[..], secret);
        assert_ne!(derived, hkdf_sha256_32(&[], secret, b"other.domain.v1"));
    }

    #[test]
    fn scope_matrix_allows_a_and_b_and_refuses_all_exclusions() {
        // 허용 A: default hosted scopes (connect + inbox + messages:write)
        let ok_a = evaluate_quick_add_scopes_and_read_tier(
            &s(&["agent:port:connect", "agent:inbox:read", "messages:write"]),
            &s(&["agent:port:connect", "agent:inbox:read", "messages:write"]),
            QuickAddRawReadGrantState::NeverTiered,
            false,
        )
        .expect("default hosted scopes allowed");
        assert_eq!(ok_a.effective_read_tier, QuickAddEffectiveReadTier::None);
        assert!(ok_a.can_receive_inbox && ok_a.can_write_messages);
        assert!(!ok_a.can_claim_jobs && !ok_a.can_report_runs);

        // 허용 B: connect + jobs:read + runs:callback (even without messages:write)
        let ok_b = evaluate_quick_add_scopes_and_read_tier(
            &s(&[
                "agent:port:connect",
                "agent:jobs:read",
                "agent:runs:callback",
                "workspace:propose",
            ]),
            &s(&[
                "agent:port:connect",
                "agent:jobs:read",
                "agent:runs:callback",
                "workspace:propose",
            ]),
            QuickAddRawReadGrantState::NeverTiered,
            false,
        )
        .expect("job-worker combo allowed");
        assert_eq!(ok_b.effective_read_tier, QuickAddEffectiveReadTier::None);
        assert!(ok_b.can_claim_jobs && ok_b.can_report_runs && ok_b.can_propose_workspace_actions);

        // 제외 1 (OD-Q2): messages:read + NeverTiered + access layer OFF -> excluded
        assert_eq!(
            evaluate_quick_add_scopes_and_read_tier(
                &s(&[
                    "agent:port:connect",
                    "agent:inbox:read",
                    "messages:write",
                    "messages:read"
                ]),
                &s(&[
                    "agent:port:connect",
                    "agent:inbox:read",
                    "messages:write",
                    "messages:read"
                ]),
                QuickAddRawReadGrantState::NeverTiered,
                false,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );

        // 허용 A + messages:read + NeverTiered + access layer ON -> mention_thread
        let ok_read_on = evaluate_quick_add_scopes_and_read_tier(
            &s(&[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "messages:read",
            ]),
            &s(&[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "messages:read",
            ]),
            QuickAddRawReadGrantState::NeverTiered,
            true,
        )
        .expect("messages:read allowed when access layer is on");
        assert_eq!(
            ok_read_on.effective_read_tier,
            QuickAddEffectiveReadTier::MentionThread
        );
        assert_eq!(ok_read_on.effective_read_grant_id, None);

        // Live ②/③ row reported truthfully even when access layer is OFF
        let grant_id = Uuid::from_u128(99);
        let ok_live_history = evaluate_quick_add_scopes_and_read_tier(
            &s(&[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "messages:read",
            ]),
            &s(&[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "messages:read",
            ]),
            QuickAddRawReadGrantState::Live {
                id: grant_id,
                tier: QuickAddStoredReadTier::History,
                approved_at_ms: 1_700_000_000_000,
            },
            false,
        )
        .expect("live history grant reported truthfully even with access layer off");
        assert_eq!(
            ok_live_history.effective_read_tier,
            QuickAddEffectiveReadTier::History
        );
        assert_eq!(ok_live_history.effective_read_grant_id, Some(grant_id));
        assert_eq!(
            ok_live_history.effective_read_approved_at_ms,
            Some(1_700_000_000_000)
        );

        // RevokedOnly -> mention_thread even when access layer is OFF
        let ok_revoked = evaluate_quick_add_scopes_and_read_tier(
            &s(&[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "messages:read",
            ]),
            &s(&[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "messages:read",
            ]),
            QuickAddRawReadGrantState::RevokedOnly,
            false,
        )
        .expect("revoked-only narrows to mention_thread");
        assert_eq!(
            ok_revoked.effective_read_tier,
            QuickAddEffectiveReadTier::MentionThread
        );

        // 제외 6: Unresolvable read tier -> ReadTierUnresolvable (fail-closed)
        assert_eq!(
            evaluate_quick_add_scopes_and_read_tier(
                &s(&[
                    "agent:port:connect",
                    "agent:inbox:read",
                    "messages:write",
                    "messages:read"
                ]),
                &s(&[
                    "agent:port:connect",
                    "agent:inbox:read",
                    "messages:write",
                    "messages:read"
                ]),
                QuickAddRawReadGrantState::Unresolvable,
                true,
            ),
            Err(QuickAddScopeError::ReadTierUnresolvable)
        );

        // 제외 2: connect alone, or no inbox/jobs
        for bad in [
            &["agent:port:connect"][..],
            &["agent:port:connect", "messages:write"],
            // 제외 3: read-only / no write or callback
            &["agent:port:connect", "agent:inbox:read"],
            &["agent:port:connect", "agent:inbox:read", "messages:read"],
            &["agent:port:connect", "agent:jobs:read", "messages:read"],
            // inbox + runs:callback without jobs or write
            &[
                "agent:port:connect",
                "agent:inbox:read",
                "agent:runs:callback",
            ],
            // 제외 4 (OD-Q3): workspace:initiate
            &[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "workspace:initiate",
            ],
            // 제외 5: missing connect / unknown scope
            &["agent:inbox:read", "messages:write"],
            &[
                "agent:port:connect",
                "agent:inbox:read",
                "messages:write",
                "unknown:scope",
            ],
        ] {
            assert_eq!(
                evaluate_quick_add_scopes_and_read_tier(
                    &s(bad),
                    &s(bad),
                    QuickAddRawReadGrantState::NeverTiered,
                    true,
                ),
                Err(QuickAddScopeError::ScopeCombinationNotEligible),
                "must exclude {bad:?}"
            );
        }

        // 제외 5: token scope outside approved_scopes -> rejected
        assert_eq!(
            evaluate_quick_add_scopes_and_read_tier(
                &s(&["agent:port:connect", "agent:inbox:read", "messages:write"]),
                &s(&[
                    "agent:port:connect",
                    "agent:inbox:read",
                    "messages:write",
                    "messages:read"
                ]),
                QuickAddRawReadGrantState::NeverTiered,
                true,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );
    }

    #[test]
    fn channel_eligibility_blocks_all_four_channel_exclusions_and_d13() {
        let clean_public = ChannelQuickAddFacts {
            kind: "public",
            browse_listed: true,
            archived: false,
            has_guests: false,
            is_confidential: false,
        };
        assert_eq!(
            evaluate_channel_quick_add_eligibility(&clean_public),
            Ok(())
        );
        assert!(channel_is_open_to_agent_d13(&clean_public, false));

        assert_eq!(
            evaluate_channel_quick_add_eligibility(&ChannelQuickAddFacts {
                kind: "dm",
                ..clean_public
            }),
            Err(ChannelQuickAddIneligibleReason::Dm)
        );
        assert_eq!(
            evaluate_channel_quick_add_eligibility(&ChannelQuickAddFacts {
                archived: true,
                ..clean_public
            }),
            Err(ChannelQuickAddIneligibleReason::Archived)
        );
        assert_eq!(
            evaluate_channel_quick_add_eligibility(&ChannelQuickAddFacts {
                is_confidential: true,
                ..clean_public
            }),
            Err(ChannelQuickAddIneligibleReason::IsConfidential)
        );
        assert_eq!(
            evaluate_channel_quick_add_eligibility(&ChannelQuickAddFacts {
                has_guests: true,
                ..clean_public
            }),
            Err(ChannelQuickAddIneligibleReason::HasGuests)
        );

        // OD-Q1 default (D13): unlisted public & private channels open only when agent is already a member.
        let unlisted = ChannelQuickAddFacts {
            browse_listed: false,
            ..clean_public
        };
        assert!(!channel_is_open_to_agent_d13(&unlisted, false));
        assert!(channel_is_open_to_agent_d13(&unlisted, true));

        let private = ChannelQuickAddFacts {
            kind: "private",
            browse_listed: false,
            ..clean_public
        };
        assert!(!channel_is_open_to_agent_d13(&private, false));
        assert!(channel_is_open_to_agent_d13(&private, true));
    }

    #[test]
    fn preview_token_round_trip_and_tamper_expiry_binding_key_rotation_checks() {
        let key = derive_preview_key_hkdf_sha256(b"test-secret-0123456789abcdef01234567");
        let rotated_key = derive_preview_key_hkdf_sha256(b"rotated-secret-0123456789abcdef0123");
        let scopes = s(&["agent:inbox:read", "agent:port:connect", "messages:write"]);
        let snap = compute_snapshot_sha256(&base_snapshot(&scopes));
        let binding = base_binding();
        let now_ms = 1_797_345_000_000i64;

        let (token, minted) = mint_preview_token(&key, binding, snap, now_ms);
        assert!(token.starts_with("qapv1."));
        assert_eq!(
            minted.expires_at_ms,
            now_ms + HOSTED_QUICK_ADD_PREVIEW_TTL_MS
        );

        // Valid within 5 min window
        let verified = verify_preview_token(&key, &token, &binding, now_ms + 299_999)
            .expect("valid within TTL");
        assert_eq!(verified, minted);

        // Expired at TTL + 1ms
        assert_eq!(
            verify_preview_token(&key, &token, &binding, now_ms + 300_001),
            Err(QuickAddPreviewVerifyError::Expired)
        );

        // Future issued_at beyond 5s skew
        assert_eq!(
            verify_preview_token(&key, &token, &binding, now_ms - 5_001),
            Err(QuickAddPreviewVerifyError::Expired)
        );

        // Key rotation immediately refuses old token
        assert_eq!(
            verify_preview_token(&rotated_key, &token, &binding, now_ms + 1_000),
            Err(QuickAddPreviewVerifyError::InvalidOrTampered)
        );

        // App JWT / foreign token shape refused as InvalidOrTampered
        assert_eq!(
            verify_preview_token(
                &key,
                "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig",
                &binding,
                now_ms
            ),
            Err(QuickAddPreviewVerifyError::InvalidOrTampered)
        );

        // Tampering 1 byte in MAC or payload fails
        let mut tampered = token.clone().into_bytes();
        let last = tampered.len() - 1;
        tampered[last] = if tampered[last] == b'A' { b'B' } else { b'A' };
        let tampered_str = String::from_utf8(tampered).unwrap();
        assert_eq!(
            verify_preview_token(&key, &tampered_str, &binding, now_ms + 1_000),
            Err(QuickAddPreviewVerifyError::InvalidOrTampered)
        );

        // Any of the 5 binding fields mismatched fails with BindingMismatch
        for wrong in [
            QuickAddPreviewBinding {
                workspace_id: Uuid::from_u128(999),
                ..binding
            },
            QuickAddPreviewBinding {
                channel_id: Uuid::from_u128(999),
                ..binding
            },
            QuickAddPreviewBinding {
                connection_id: Uuid::from_u128(999),
                ..binding
            },
            QuickAddPreviewBinding {
                agent_member_id: Uuid::from_u128(999),
                ..binding
            },
            QuickAddPreviewBinding {
                approver_member_id: Uuid::from_u128(999),
                ..binding
            },
        ] {
            assert_eq!(
                verify_preview_token(&key, &token, &wrong, now_ms + 1_000),
                Err(QuickAddPreviewVerifyError::BindingMismatch)
            );
        }
    }

    #[test]
    fn snapshot_sha256_changes_on_every_s1_to_s9_mutation() {
        let scopes = s(&["agent:inbox:read", "agent:port:connect", "messages:write"]);
        let base = base_snapshot(&scopes);
        let base_hash = compute_snapshot_sha256(&base);

        // Scope order does not change digest (canonical sort)
        let reordered = s(&["messages:write", "agent:port:connect", "agent:inbox:read"]);
        assert_eq!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                effective_scopes: &reordered,
                ..base.clone()
            }),
            base_hash
        );

        // S1: active_token_id or scopes
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                active_token_id: Uuid::from_u128(11),
                ..base.clone()
            }),
            base_hash
        );
        let wider = s(&[
            "agent:inbox:read",
            "agent:port:connect",
            "messages:read",
            "messages:write",
        ]);
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                effective_scopes: &wider,
                ..base.clone()
            }),
            base_hash
        );
        // S2: switches
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                channel_access_layer_enabled: false,
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                hosted_delivery_enabled: false,
                ..base.clone()
            }),
            base_hash
        );
        // S3: team memory grant
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                existing_team_memory_grant: true,
                ..base.clone()
            }),
            base_hash
        );
        // S5: channel state
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                has_guests: true,
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                is_confidential: true,
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                archived: true,
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                browse_listed: false,
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                channel_kind: "private",
                ..base.clone()
            }),
            base_hash
        );
        // S6: approved_channel_count_before
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                approved_channel_count_before: 2,
                ..base.clone()
            }),
            base_hash
        );
        // S9: effective read tier 3-tuple
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                effective_read_tier: QuickAddEffectiveReadTier::SinceApproved,
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                effective_read_grant_id: Some(Uuid::from_u128(77)),
                ..base.clone()
            }),
            base_hash
        );
        assert_ne!(
            compute_snapshot_sha256(&QuickAddSnapshotInput {
                effective_read_approved_at_ms: Some(12345),
                ..base.clone()
            }),
            base_hash
        );
    }

    #[test]
    fn personal_seat_scope_and_read_tier_evaluation_fails_closed_when_unconfirmable() {
        let s = |list: &[&str]| list.iter().map(|v| (*v).to_string()).collect::<Vec<_>>();
        let basic = s(&["agent:port:connect", "agent:inbox:read", "messages:write"]);
        let with_read = s(&[
            "agent:port:connect",
            "agent:inbox:read",
            "messages:read",
            "messages:write",
        ]);

        // No messages:read -> None regardless of access layer switch.
        let v = evaluate_personal_seat_scopes_and_read_tier(
            &basic,
            &basic,
            QuickAddRawReadGrantState::NeverTiered,
            false,
        )
        .unwrap();
        assert_eq!(v.effective_read_tier, QuickAddEffectiveReadTier::None);
        assert!(v.can_write_messages && v.can_receive_inbox);

        // messages:read + NeverTiered: tier ① is guaranteed only when the channel access layer is on;
        // when it is off, fail closed so a new personal seat can never open past channel history (PX2).
        let on = evaluate_personal_seat_scopes_and_read_tier(
            &with_read,
            &with_read,
            QuickAddRawReadGrantState::NeverTiered,
            true,
        )
        .unwrap();
        assert_eq!(
            on.effective_read_tier,
            QuickAddEffectiveReadTier::MentionThread
        );
        assert_eq!(
            evaluate_personal_seat_scopes_and_read_tier(
                &with_read,
                &with_read,
                QuickAddRawReadGrantState::NeverTiered,
                false,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );

        // RevokedOnly falls back to MentionThread even when access layer is off.
        let revoked = evaluate_personal_seat_scopes_and_read_tier(
            &with_read,
            &with_read,
            QuickAddRawReadGrantState::RevokedOnly,
            false,
        )
        .unwrap();
        assert_eq!(
            revoked.effective_read_tier,
            QuickAddEffectiveReadTier::MentionThread
        );

        // Live grant reports exact tier, id, and approved_at_ms.
        let grant_id = Uuid::from_u128(55);
        let live = evaluate_personal_seat_scopes_and_read_tier(
            &with_read,
            &with_read,
            QuickAddRawReadGrantState::Live {
                id: grant_id,
                tier: QuickAddStoredReadTier::SinceApproved,
                approved_at_ms: 1_760_000_000_000,
            },
            false,
        )
        .unwrap();
        assert_eq!(
            live.effective_read_tier,
            QuickAddEffectiveReadTier::SinceApproved
        );
        assert_eq!(live.effective_read_grant_id, Some(grant_id));
        assert_eq!(live.effective_read_approved_at_ms, Some(1_760_000_000_000));

        // Fail-closed: unresolvable read tier -> ReadTierUnresolvable.
        assert_eq!(
            evaluate_personal_seat_scopes_and_read_tier(
                &with_read,
                &with_read,
                QuickAddRawReadGrantState::Unresolvable,
                true,
            ),
            Err(QuickAddScopeError::ReadTierUnresolvable)
        );

        // Fail-closed: empty scopes, unknown scope, token_scopes not subset of approved_scopes,
        // or missing agent:port:connect -> ScopeCombinationNotEligible.
        assert_eq!(
            evaluate_personal_seat_scopes_and_read_tier(
                &[],
                &basic,
                QuickAddRawReadGrantState::NeverTiered,
                true,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );
        assert_eq!(
            evaluate_personal_seat_scopes_and_read_tier(
                &basic,
                &s(&["agent:port:connect", "messages:read"]),
                QuickAddRawReadGrantState::NeverTiered,
                true,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );
        assert_eq!(
            evaluate_personal_seat_scopes_and_read_tier(
                &s(&["agent:port:connect", "unknown:scope"]),
                &s(&["agent:port:connect"]),
                QuickAddRawReadGrantState::NeverTiered,
                true,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );
        assert_eq!(
            evaluate_personal_seat_scopes_and_read_tier(
                &s(&["messages:write"]),
                &s(&["messages:write"]),
                QuickAddRawReadGrantState::NeverTiered,
                true,
            ),
            Err(QuickAddScopeError::ScopeCombinationNotEligible)
        );
    }
}
