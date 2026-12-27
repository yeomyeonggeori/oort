//! Workspace-scoped team provider keys (ADR-0228 D3/D4 발1 · #7794).
//!
//! Completely separate from installation-global `provider_link` / `provider_link_chain`:
//! * Every row lives in `public.workspace_provider_link` with `workspace_id`, `ENABLE + FORCE RLS`,
//!   and `ws_isolation`.
//! * Every secret is sealed exclusively by `momo-agent-worker` using row-bound AES-256-GCM
//!   envelope v2 (`ModelCredentialPurpose::WorkspaceTeamPrimary | WorkspaceTeamFallback`,
//!   `ModelCredentialScope::Workspace { workspace_id }`). Reordering fallback `position` preserves
//!   credential identity and AAD.
//! * Destinations are strictly public HTTPS (`^https://`), with **zero** exemptions for
//!   `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK`, `AGENT_PROVIDER_LOCAL_HOSTS`, or operator hosts.
//!   Once registered, a destination is immutable (rotate by revoking and registering a new key).
//! * Three per-key usage flags (`use_team_agent_reply`, `use_automated_work`,
//!   `use_voice_transcription`) default to `true` and can be toggled independently by an active
//!   workspace `Owner` or `Admin` (never installation operator alone).

use std::collections::HashSet;
use std::fmt;

use chrono::{DateTime, Utc};
use momo_auth::{active_workspace_role_for_update, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::DbError;
use serde::{Deserialize, Serialize};
use serde_json::json;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::egress::EgressPolicy;
use crate::model_key_policy::{
    BillingOrg, KeyCandidate, KeyCandidateSource, KeyUsageFlags, KeyUsagePurpose, ModelAllowance,
    MAX_TEAM_FALLBACK_KEYS,
};
use crate::model_vault::{
    open_stored_model_secret, ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns,
    ModelOpenError, ModelVaultReader, StoredRowBindingInput, MODEL_ENVELOPE_FORMAT_V2,
};
use crate::oauth::LinkCredential;
use crate::presets::ProviderFormat;
use crate::provider::{
    is_unsafe_secret, redacted_endpoint_label, url_host, validated_base_url, BaseUrlInvalid,
};

/// `ProviderEndpoint.source` marker for workspace-scoped team keys so `WireRoutedProvider`
/// always enforces strict public-only HTTPS egress with zero local/operator exemptions.
pub const WORKSPACE_TEAM_KEY_SOURCE: &str = "workspace_team_key";
/// Fixed `key_source` ledger value distinguishing workspace team keys from `server_config`.
pub const WORKSPACE_TEAM_KEY_ORIGIN: &str = "workspace_team";

/// Audit schema and action constants (zero plaintext, zero fingerprint).
pub const WORKSPACE_TEAM_KEY_AUDIT_SCHEMA: &str = "momo.workspace_team_key.audit.v1";
pub const WORKSPACE_TEAM_KEY_CREATED_ACTION: &str = "workspace_team_key.created";
pub const WORKSPACE_TEAM_KEY_UPDATED_ACTION: &str = "workspace_team_key.updated";
pub const WORKSPACE_TEAM_KEY_REVOKED_ACTION: &str = "workspace_team_key.revoked";

pub const MAX_BILLING_ORG_CHARS: usize = 120;
pub const MAX_ALLOWED_MODELS: usize = 128;
pub const MAX_MODEL_ID_CHARS: usize = 128;
pub const MAX_PRICING_VERSION_CHARS: usize = 64;
pub const MAX_IDEMPOTENCY_KEY_CHARS: usize = 128;
pub const MIN_WORKSPACE_TEAM_KEY_CHARS: usize = 8;
pub const MAX_WORKSPACE_TEAM_KEY_CHARS: usize = 512;

/// Official public HTTPS catalog for workspace team keys (ADR-0228 D4: four providers + OpenRouter).
pub const WORKSPACE_TEAM_OFFICIAL_CATALOG: [(&str, &str, ProviderFormat); 5] = [
    (
        "openai",
        "https://api.openai.com/v1",
        ProviderFormat::Openai,
    ),
    (
        "anthropic",
        "https://api.anthropic.com/v1",
        ProviderFormat::Anthropic,
    ),
    ("xai", "https://api.x.ai/v1", ProviderFormat::Openai),
    (
        "google",
        "https://generativelanguage.googleapis.com/v1beta/openai",
        ProviderFormat::Openai,
    ),
    (
        "openrouter",
        "https://openrouter.ai/api/v1",
        ProviderFormat::Openai,
    ),
];

/// Closed provider identifier set accepted for workspace team keys.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceTeamProviderId {
    Openai,
    Anthropic,
    Xai,
    Google,
    Openrouter,
    Custom,
}

impl WorkspaceTeamProviderId {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Openai => "openai",
            Self::Anthropic => "anthropic",
            Self::Xai => "xai",
            Self::Google => "google",
            Self::Openrouter => "openrouter",
            Self::Custom => "custom",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "openai" => Some(Self::Openai),
            "anthropic" => Some(Self::Anthropic),
            "xai" => Some(Self::Xai),
            "google" => Some(Self::Google),
            "openrouter" => Some(Self::Openrouter),
            "custom" => Some(Self::Custom),
            _ => None,
        }
    }

    pub fn official_base_url(self) -> Option<&'static str> {
        WORKSPACE_TEAM_OFFICIAL_CATALOG
            .iter()
            .find(|(id, _, _)| *id == self.as_str())
            .map(|(_, url, _)| *url)
    }

    pub fn default_format(self) -> ProviderFormat {
        WORKSPACE_TEAM_OFFICIAL_CATALOG
            .iter()
            .find(|(id, _, _)| *id == self.as_str())
            .map(|(_, _, fmt)| *fmt)
            .unwrap_or(ProviderFormat::Openai)
    }
}

/// Primary (position 0) vs fallback (position 1..=8) slot role.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum WorkspaceTeamSlotKind {
    Primary,
    Fallback,
}

impl WorkspaceTeamSlotKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Primary => "primary",
            Self::Fallback => "fallback",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw.trim().to_ascii_lowercase().as_str() {
            "primary" => Some(Self::Primary),
            "fallback" => Some(Self::Fallback),
            _ => None,
        }
    }

    pub fn vault_purpose(self) -> ModelCredentialPurpose {
        match self {
            Self::Primary => ModelCredentialPurpose::WorkspaceTeamPrimary,
            Self::Fallback => ModelCredentialPurpose::WorkspaceTeamFallback,
        }
    }
}

/// Validated, normalized workspace team key destination.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ValidatedWorkspaceDestination {
    pub base_url: String,
    pub host: String,
    pub is_direct_url: bool,
}

/// Validation errors for workspace team key input fields.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WorkspaceTeamKeyInvalid {
    #[error("provider must be one of openai, anthropic, xai, google, openrouter, custom")]
    InvalidProvider,
    #[error("providerFormat must be one of openai, anthropic")]
    InvalidProviderFormat,
    #[error("slotKind must be primary (position 0) or fallback (position 1..=8)")]
    InvalidSlotOrPosition,
    #[error("baseUrl must be a public HTTPS destination with no private, loopback, or operator-reserved host")]
    InvalidDestination,
    #[error("billingOrg is required (1..=120 characters, no control characters)")]
    InvalidBillingOrg,
    #[error("allowedModels must contain at most 128 valid non-empty model ids")]
    InvalidAllowedModels,
    #[error("pricingVersion must be 1..=64 characters without control characters")]
    InvalidPricingVersion,
    #[error("idempotencyKey must be 1..=128 printable characters without control characters")]
    InvalidIdempotencyKey,
    #[error("apiKey must be 8..=512 printable ASCII characters and not a placeholder or envelope")]
    InvalidApiKey,
    #[error("expectedRevision must be >= 1")]
    InvalidRevision,
}

/// Strict write-time destination validator for workspace team keys (ADR-0228 D4 · #7794 AC2).
///
/// * Requires `https://` ONLY (no `http://`, no userinfo/query/fragment, no mock host).
/// * Zero exemptions for `AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK`, `AGENT_PROVIDER_LOCAL_HOSTS`,
///   or the operator's `HERMES_BASE_URL` host (`reserved_operator_policy`).
/// * Refuses non-public IP literals (IPv4/IPv6 private, loopback, link-local, metadata,
///   CGNAT, multicast, `*.localhost`).
pub fn validate_workspace_team_destination(
    raw_url: &str,
    provider: WorkspaceTeamProviderId,
    reserved_operator_policy: &EgressPolicy,
) -> Result<ValidatedWorkspaceDestination, WorkspaceTeamKeyInvalid> {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() || trimmed.len() > 2048 || trimmed.chars().any(char::is_control) {
        return Err(WorkspaceTeamKeyInvalid::InvalidDestination);
    }
    // Always validate with allow_local_loopback = false and zero local_hosts.
    let normalized = validated_base_url(trimmed, "production", false)
        .map_err(|_: BaseUrlInvalid| WorkspaceTeamKeyInvalid::InvalidDestination)?;
    if !normalized.starts_with("https://") {
        return Err(WorkspaceTeamKeyInvalid::InvalidDestination);
    }
    let host = url_host(&normalized).ok_or(WorkspaceTeamKeyInvalid::InvalidDestination)?;
    // Strict public-only check (zero exemptions) AND explicit refusal of operator/local hosts.
    if EgressPolicy::default().check_host(&host).is_err() {
        return Err(WorkspaceTeamKeyInvalid::InvalidDestination);
    }
    if reserved_operator_policy.host_exempt(&host) {
        return Err(WorkspaceTeamKeyInvalid::InvalidDestination);
    }
    let is_direct_url = match provider.official_base_url() {
        Some(official) => normalized != official,
        None => true,
    };
    Ok(ValidatedWorkspaceDestination {
        base_url: normalized,
        host,
        is_direct_url,
    })
}

pub fn normalize_billing_org(raw: &str) -> Result<String, WorkspaceTeamKeyInvalid> {
    let trimmed = raw.trim();
    if trimmed.is_empty()
        || trimmed.chars().count() > MAX_BILLING_ORG_CHARS
        || trimmed.chars().any(char::is_control)
    {
        return Err(WorkspaceTeamKeyInvalid::InvalidBillingOrg);
    }
    Ok(trimmed.to_ascii_lowercase())
}

pub fn normalize_allowed_models(raw: &[String]) -> Result<Vec<String>, WorkspaceTeamKeyInvalid> {
    if raw.len() > MAX_ALLOWED_MODELS {
        return Err(WorkspaceTeamKeyInvalid::InvalidAllowedModels);
    }
    let mut seen = HashSet::with_capacity(raw.len());
    let mut out = Vec::with_capacity(raw.len());
    for entry in raw {
        let trimmed = entry.trim();
        if trimmed.is_empty()
            || trimmed.chars().count() > MAX_MODEL_ID_CHARS
            || trimmed.chars().any(char::is_control)
        {
            return Err(WorkspaceTeamKeyInvalid::InvalidAllowedModels);
        }
        if seen.insert(trimmed.to_ascii_lowercase()) {
            out.push(trimmed.to_string());
        }
    }
    Ok(out)
}

pub fn normalize_pricing_version(
    raw: Option<&str>,
) -> Result<Option<String>, WorkspaceTeamKeyInvalid> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_PRICING_VERSION_CHARS || trimmed.chars().any(char::is_control)
    {
        return Err(WorkspaceTeamKeyInvalid::InvalidPricingVersion);
    }
    Ok(Some(trimmed.to_string()))
}

pub fn normalize_idempotency_key(
    raw: Option<&str>,
) -> Result<Option<String>, WorkspaceTeamKeyInvalid> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Ok(None);
    }
    if trimmed.chars().count() > MAX_IDEMPOTENCY_KEY_CHARS
        || trimmed.chars().any(|c| c.is_control() || c.is_whitespace())
    {
        return Err(WorkspaceTeamKeyInvalid::InvalidIdempotencyKey);
    }
    Ok(Some(trimmed.to_string()))
}

pub fn validate_workspace_team_slot(
    slot_kind: WorkspaceTeamSlotKind,
    position: Option<i32>,
) -> Result<i32, WorkspaceTeamKeyInvalid> {
    match (slot_kind, position) {
        (WorkspaceTeamSlotKind::Primary, None | Some(0)) => Ok(0),
        (WorkspaceTeamSlotKind::Fallback, Some(pos))
            if (1..=MAX_TEAM_FALLBACK_KEYS as i32).contains(&pos) =>
        {
            Ok(pos)
        }
        _ => Err(WorkspaceTeamKeyInvalid::InvalidSlotOrPosition),
    }
}

pub fn validate_workspace_team_api_key(
    raw: &str,
    format: ProviderFormat,
) -> Result<LinkCredential, WorkspaceTeamKeyInvalid> {
    let trimmed = raw.trim();
    let len = trimmed.chars().count();
    if !(MIN_WORKSPACE_TEAM_KEY_CHARS..=MAX_WORKSPACE_TEAM_KEY_CHARS).contains(&len)
        || !trimmed.chars().all(|c| c.is_ascii_graphic())
        || is_unsafe_secret(trimmed)
    {
        return Err(WorkspaceTeamKeyInvalid::InvalidApiKey);
    }
    if LinkCredential::parse(trimmed).kind_label() != "bearer" {
        return Err(WorkspaceTeamKeyInvalid::InvalidApiKey);
    }
    Ok(match format {
        ProviderFormat::Openai => LinkCredential::Bearer(trimmed.to_string()),
        ProviderFormat::Anthropic => LinkCredential::AnthropicKey(trimmed.to_string()),
    })
}

/// Pure R36 authorization predicate: strictly active human `Owner` or `Admin` of THIS workspace.
/// Installation operators (`platform:read` / operator email) without workspace admin role are
/// explicitly refused (`false`).
pub fn authorize_workspace_team_key_admin(
    role: Option<WorkspaceRole>,
    actor_workspace_id: Uuid,
    target_workspace_id: Uuid,
    is_human: bool,
) -> bool {
    is_human
        && actor_workspace_id == target_workspace_id
        && role.is_some_and(WorkspaceRole::is_admin)
}

/// Non-secret metadata for a workspace team provider key (safe for `momo_app` / API responses).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WorkspaceTeamKeyMeta {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub slot_kind: WorkspaceTeamSlotKind,
    pub position: i32,
    pub provider: String,
    pub provider_format: String,
    pub base_url: String,
    pub is_direct_url: bool,
    pub billing_org: String,
    pub allowed_models: Vec<String>,
    pub pricing_version: Option<String>,
    pub key_source: String,
    pub usage_flags: KeyUsageFlags,
    pub enabled: bool,
    pub envelope_format: i16,
    pub body_generation: i32,
    pub wrap_generation: i32,
    pub master_key_ref: String,
    pub bearer_kind: String,
    pub bearer_last4: Option<String>,
    pub bearer_unsafe: bool,
    pub revision: i32,
    pub created_by: Option<Uuid>,
    pub updated_by: Option<Uuid>,
    pub revoked_by: Option<Uuid>,
    pub created_at: DateTime<Utc>,
    pub updated_at: DateTime<Utc>,
    pub revoked_at: Option<DateTime<Utc>>,
}

impl WorkspaceTeamKeyMeta {
    pub fn endpoint_label(&self) -> String {
        redacted_endpoint_label(&self.base_url)
    }

    pub fn host(&self) -> String {
        url_host(&self.base_url).unwrap_or_default()
    }

    pub fn is_revoked(&self) -> bool {
        self.revoked_at.is_some()
    }

    /// Build a non-secret `KeyCandidate` for `model_key_policy` evaluation.
    pub fn to_key_candidate(&self) -> KeyCandidate {
        let source = match self.slot_kind {
            WorkspaceTeamSlotKind::Primary => KeyCandidateSource::WorkspaceTeamPrimary,
            WorkspaceTeamSlotKind::Fallback => KeyCandidateSource::WorkspaceTeamFallback {
                position: u8::try_from(self.position).unwrap_or(u8::MAX),
            },
        };
        let allowed_models = if self.allowed_models.is_empty() {
            ModelAllowance::AnyModel
        } else {
            ModelAllowance::AllowList(self.allowed_models.clone())
        };
        KeyCandidate {
            key_id: self.id,
            workspace_id: Some(self.workspace_id),
            source,
            provider: self.provider.clone(),
            allowed_models,
            enabled: self.enabled && self.revoked_at.is_none(),
            revoked: self.revoked_at.is_some(),
            workspace_suspended: false,
            usage_flags: self.usage_flags,
            billing_org: BillingOrg::parse(Some(&self.billing_org)),
            confirmed_spent_micro_usd: 0,
            optional_limit_micro_usd: None,
            active_reserved_micro_usd: 0,
            unknown_reserved_micro_usd: 0,
            unknown_count: 0,
            confirmation_hold: false,
            last_unknown_at_ms: None,
        }
    }
}

/// Worker-only row including the v2 `sealed_envelope` bytes.
#[derive(Clone, PartialEq, Eq)]
pub struct StoredWorkspaceTeamKey {
    pub meta: WorkspaceTeamKeyMeta,
    pub sealed_envelope: Vec<u8>,
}

impl fmt::Debug for StoredWorkspaceTeamKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("StoredWorkspaceTeamKey")
            .field("meta", &self.meta)
            .field("sealed_envelope_bytes", &self.sealed_envelope.len())
            .finish()
    }
}

/// Worker-only decrypted workspace team key. Never prints or logs the bearer.
#[derive(Clone)]
pub struct DecryptedWorkspaceTeamKey {
    pub meta: WorkspaceTeamKeyMeta,
    pub credential: LinkCredential,
    pub bearer: String,
}

impl fmt::Debug for DecryptedWorkspaceTeamKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("DecryptedWorkspaceTeamKey")
            .field("id", &self.meta.id)
            .field("workspace_id", &self.meta.workspace_id)
            .field("provider", &self.meta.provider)
            .field("bearer", &"<redacted>")
            .finish()
    }
}

/// Open a stored workspace team key strictly as row-bound v2 (ADR-0228 D4).
/// Fails closed on any non-v2 format, tampered workspace/purpose/id/provider/destination, or bad key.
pub fn open_workspace_team_key_for_vault(
    stored: &StoredWorkspaceTeamKey,
    reader: &ModelVaultReader,
) -> Result<DecryptedWorkspaceTeamKey, ModelOpenError> {
    if stored.meta.envelope_format != MODEL_ENVELOPE_FORMAT_V2 {
        return Err(ModelOpenError::VaultClosed(
            crate::model_vault::VaultError::UnknownFormat(stored.meta.envelope_format),
        ));
    }
    let columns = ModelEnvelopeColumns {
        envelope_format: stored.meta.envelope_format,
        body_generation: Some(stored.meta.body_generation),
        wrap_generation: Some(stored.meta.wrap_generation),
        master_key_ref: Some(stored.meta.master_key_ref.clone()),
        sealed_envelope: Some(stored.sealed_envelope.clone()),
    };
    let binding = StoredRowBindingInput {
        purpose: stored.meta.slot_kind.vault_purpose(),
        credential_row_id: stored.meta.id,
        provider: Some(stored.meta.provider_format.as_str()),
        allowed_destination: &stored.meta.base_url,
        scope: ModelCredentialScope::Workspace {
            workspace_id: stored.meta.workspace_id,
        },
    };
    let opened = open_stored_model_secret(&columns, &[], &binding, reader)?;
    let plaintext = opened
        .plaintext_str()
        .map_err(ModelOpenError::VaultClosed)?;
    let credential = LinkCredential::parse(plaintext);
    let bearer = credential.presentable_bearer().trim().to_string();
    if bearer.is_empty() || is_unsafe_secret(&bearer) {
        return Err(ModelOpenError::VaultClosed(
            crate::model_vault::VaultError::EmptyPlaintext,
        ));
    }
    Ok(DecryptedWorkspaceTeamKey {
        meta: stored.meta.clone(),
        credential,
        bearer,
    })
}

/// Worker insert input for a freshly sealed v2 workspace team key.
pub struct NewWorkspaceTeamKeyRow {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub slot_kind: WorkspaceTeamSlotKind,
    pub position: i32,
    pub provider: String,
    pub provider_format: String,
    pub base_url: String,
    pub is_direct_url: bool,
    pub billing_org: String,
    pub allowed_models: Vec<String>,
    pub pricing_version: Option<String>,
    pub usage_flags: KeyUsageFlags,
    pub envelope_format: i16,
    pub body_generation: i32,
    pub wrap_generation: i32,
    pub master_key_ref: String,
    pub sealed_envelope: Vec<u8>,
    pub bearer_kind: String,
    pub bearer_last4: Option<String>,
    pub bearer_unsafe: bool,
    pub idempotency_key: Option<String>,
    pub actor_member_id: Uuid,
    pub via_token_id: Option<Uuid>,
}

/// Result of inserting a workspace team key inside the worker seal transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceTeamKeyCreateOutcome {
    Created(WorkspaceTeamKeyMeta),
    IdempotentReplay(WorkspaceTeamKeyMeta),
    ForbiddenNotWorkspaceAdmin,
    SlotConflict,
}

/// Mutable non-secret patch fields (destination / provider / slotKind / secret are immutable).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct UpdateWorkspaceTeamKeyInput {
    pub position: Option<i32>,
    pub billing_org: Option<String>,
    pub allowed_models: Option<Vec<String>>,
    /// `None` = unchanged, `Some(None)` = clear, `Some(Some(v))` = set.
    pub pricing_version: Option<Option<String>>,
    pub use_team_agent_reply: Option<bool>,
    pub use_automated_work: Option<bool>,
    pub use_voice_transcription: Option<bool>,
    pub enabled: Option<bool>,
    pub expected_revision: Option<i32>,
}

/// Failure modes for update/revoke mutations.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceTeamKeyMutationDenied {
    Forbidden,
    NotFound,
    Revoked,
    RevisionMismatch,
    SlotConflict,
    Invalid(WorkspaceTeamKeyInvalid),
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum WorkspaceTeamKeyRevokeOutcome {
    Revoked(WorkspaceTeamKeyMeta),
    AlreadyRevoked(WorkspaceTeamKeyMeta),
}

const META_SELECT_COLUMNS: &str = "\
    id, workspace_id, slot_kind, position, provider, provider_format, \
    base_url, is_direct_url, billing_org, allowed_models, pricing_version, \
    key_source, use_team_agent_reply, use_automated_work, use_voice_transcription, \
    enabled, envelope_format, envelope_body_generation, envelope_wrap_generation, \
    envelope_master_key_ref, bearer_kind, bearer_last4, bearer_unsafe, \
    revision, created_by, updated_by, revoked_by, created_at, updated_at, revoked_at";

fn decode_meta_row(row: &sqlx::postgres::PgRow) -> Result<WorkspaceTeamKeyMeta, DbError> {
    let slot_raw: String = row.try_get("slot_kind")?;
    let slot_kind = WorkspaceTeamSlotKind::parse(&slot_raw).ok_or_else(|| {
        DbError::Sqlx(sqlx::Error::Decode(
            format!("unexpected workspace_provider_link.slot_kind `{slot_raw}`").into(),
        ))
    })?;
    Ok(WorkspaceTeamKeyMeta {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        slot_kind,
        position: row.try_get("position")?,
        provider: row.try_get("provider")?,
        provider_format: row.try_get("provider_format")?,
        base_url: row.try_get("base_url")?,
        is_direct_url: row.try_get("is_direct_url")?,
        billing_org: row.try_get("billing_org")?,
        allowed_models: row.try_get("allowed_models")?,
        pricing_version: row.try_get("pricing_version")?,
        key_source: row.try_get("key_source")?,
        usage_flags: KeyUsageFlags {
            team_agent_reply: row.try_get("use_team_agent_reply")?,
            automated_work: row.try_get("use_automated_work")?,
            voice_transcription: row.try_get("use_voice_transcription")?,
        },
        enabled: row.try_get("enabled")?,
        envelope_format: row.try_get("envelope_format")?,
        body_generation: row.try_get("envelope_body_generation")?,
        wrap_generation: row.try_get("envelope_wrap_generation")?,
        master_key_ref: row.try_get("envelope_master_key_ref")?,
        bearer_kind: row.try_get("bearer_kind")?,
        bearer_last4: row.try_get("bearer_last4")?,
        bearer_unsafe: row.try_get("bearer_unsafe")?,
        revision: row.try_get("revision")?,
        created_by: row.try_get("created_by")?,
        updated_by: row.try_get("updated_by")?,
        revoked_by: row.try_get("revoked_by")?,
        created_at: row.try_get("created_at")?,
        updated_at: row.try_get("updated_at")?,
        revoked_at: row.try_get("revoked_at")?,
    })
}

/// Non-secret audit detail projection (zero key plaintext, zero ciphertext, zero fingerprint).
pub fn workspace_team_key_audit_detail(meta: &WorkspaceTeamKeyMeta) -> serde_json::Value {
    json!({
        "key_id": meta.id.to_string(),
        "slot_kind": meta.slot_kind.as_str(),
        "position": meta.position,
        "provider": meta.provider,
        "provider_format": meta.provider_format,
        "endpoint_label": meta.endpoint_label(),
        "is_direct_url": meta.is_direct_url,
        "billing_org": meta.billing_org,
        "allowed_models": meta.allowed_models,
        "pricing_version": meta.pricing_version,
        "key_source": meta.key_source,
        "use_team_agent_reply": meta.usage_flags.team_agent_reply,
        "use_automated_work": meta.usage_flags.automated_work,
        "use_voice_transcription": meta.usage_flags.voice_transcription,
        "enabled": meta.enabled,
        "envelope_format": meta.envelope_format,
        "revision": meta.revision,
        "revoked": meta.is_revoked(),
    })
}

/// List non-secret metadata for all workspace team keys in `workspace_id` (safe for `momo_app`).
pub async fn list_workspace_team_keys_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<WorkspaceTeamKeyMeta>, DbError> {
    let sql = format!(
        "SELECT {META_SELECT_COLUMNS} \
           FROM workspace_provider_link \
          WHERE workspace_id = $1 \
          ORDER BY (revoked_at IS NOT NULL) ASC, provider ASC, position ASC, created_at ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
        .await?;
    rows.iter().map(decode_meta_row).collect()
}

/// Which key the automated work (summaries, the first greeting) of a workspace that brought its own
/// goes out on, as far as its rows can tell: the first live one that allows it, in the order the
/// worker tries them. Whether that key also allows the worker's model is the worker's to know.
pub fn automated_work_key(keys: &[WorkspaceTeamKeyMeta]) -> Option<&WorkspaceTeamKeyMeta> {
    keys.iter()
        .filter(|key| {
            key.enabled
                && !key.is_revoked()
                && key.usage_flags.allows(KeyUsagePurpose::AutomatedWork)
        })
        .min_by_key(|key| {
            (
                key.slot_kind != WorkspaceTeamSlotKind::Primary,
                key.position,
            )
        })
}

/// Worker-only: check whether `workspace_id` has registered any workspace team key row.
pub async fn workspace_has_team_keys_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<bool, DbError> {
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM workspace_provider_link WHERE workspace_id = $1)",
    )
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(exists)
}

/// Worker-only: read all workspace team key rows (including `sealed_envelope`) for `workspace_id`.
///
/// Must run inside [`momo_db::with_worker_workspace_key_tx`] (`SET LOCAL ROLE
/// momo_workspace_key_worker` + `SET LOCAL app.workspace_id`) under FORCE RLS.
pub async fn read_workspace_team_keys_for_worker_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<StoredWorkspaceTeamKey>, DbError> {
    let sql = format!(
        "SELECT {META_SELECT_COLUMNS}, sealed_envelope \
           FROM workspace_provider_link \
          WHERE workspace_id = $1 \
          ORDER BY provider ASC, position ASC, created_at ASC"
    );
    let rows = sqlx::query(&sql)
        .bind(workspace_id)
        .fetch_all(&mut *conn)
        .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in &rows {
        let meta = decode_meta_row(row)?;
        let sealed_envelope: Vec<u8> = row.try_get("sealed_envelope")?;
        out.push(StoredWorkspaceTeamKey {
            meta,
            sealed_envelope,
        });
    }
    Ok(out)
}

async fn verify_active_human_workspace_admin_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    // Take L0 shared membership lock before reading `workspace_membership` / `member`.
    // Every membership lifecycle mutation (demotion, suspension, removal, self-leave) takes
    // `lock_membership_mutation` exclusively as its first statement. PostgreSQL `FOR SHARE`
    // requires `UPDATE` privilege, which `momo_workspace_key_worker` deliberately does not hold.
    crate::workspace::lock_membership_state_shared(conn, workspace_id).await?;
    let role_and_human: Option<(String, bool)> = sqlx::query_as(
        "SELECT wm.role::text, (m.kind = 'human') AS is_human \
           FROM workspace_membership wm \
           JOIN member m \
             ON m.workspace_id = wm.workspace_id \
            AND m.id = wm.member_id \
          WHERE wm.workspace_id = $1 \
            AND wm.member_id = $2 \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let (role, is_human) = match role_and_human {
        Some((role_raw, is_human)) => (WorkspaceRole::from_db_label(&role_raw), is_human),
        None => (None, false),
    };
    Ok(authorize_workspace_team_key_admin(
        role,
        workspace_id,
        workspace_id,
        is_human,
    ))
}

/// Worker-only: atomically re-verify actor's active human workspace `Owner`/`Admin` role under
/// the shared membership advisory lock (`lock_membership_state_shared`, which serializes against
/// concurrent demotion/suspension taking `lock_membership_mutation` while requiring only narrow
/// column-level `SELECT` and zero `UPDATE` privilege), check idempotency key under an advisory
/// lock, insert the v2-sealed row, and write `audit_log` in the same RLS-bound transaction
/// (#7794 AC1/AC4).
///
/// Must run inside [`momo_db::with_worker_workspace_key_tx`] or
/// [`momo_db::run_as_worker_workspace_key_in_tx`].
pub async fn insert_workspace_team_key_in_worker_tx(
    conn: &mut PgConnection,
    input: &NewWorkspaceTeamKeyRow,
) -> Result<WorkspaceTeamKeyCreateOutcome, DbError> {
    // 1. Verify active human workspace Owner/Admin under L0 shared membership lock.
    if !verify_active_human_workspace_admin_in_worker_tx(
        conn,
        input.workspace_id,
        input.actor_member_id,
    )
    .await?
    {
        return Ok(WorkspaceTeamKeyCreateOutcome::ForbiddenNotWorkspaceAdmin);
    }

    // 2. Serialize concurrent identical registrations per (workspace, idempotency_key) or slot.
    let lock_key = match input.idempotency_key.as_deref() {
        Some(idem) => format!("ws-team-key-idem:{}:{idem}", input.workspace_id),
        None => format!(
            "ws-team-key-slot:{}:{}:{}",
            input.workspace_id, input.provider, input.position
        ),
    };
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(&lock_key)
        .execute(&mut *conn)
        .await?;

    if let Some(idem) = input.idempotency_key.as_deref() {
        let sql = format!(
            "SELECT {META_SELECT_COLUMNS} \
               FROM workspace_provider_link \
              WHERE workspace_id = $1 AND idempotency_key = $2 \
              LIMIT 1"
        );
        if let Some(existing_row) = sqlx::query(&sql)
            .bind(input.workspace_id)
            .bind(idem)
            .fetch_optional(&mut *conn)
            .await?
        {
            let meta = decode_meta_row(&existing_row)?;
            return Ok(WorkspaceTeamKeyCreateOutcome::IdempotentReplay(meta));
        }
    }

    // Check active slot occupancy inside the lock to return a uniform conflict error without
    // leaking details across workspaces.
    let slot_taken: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM workspace_provider_link \
             WHERE workspace_id = $1 AND provider = $2 AND position = $3 AND revoked_at IS NULL \
         )",
    )
    .bind(input.workspace_id)
    .bind(&input.provider)
    .bind(input.position)
    .fetch_one(&mut *conn)
    .await?;
    if slot_taken {
        return Ok(WorkspaceTeamKeyCreateOutcome::SlotConflict);
    }

    let insert_sql = format!(
        "INSERT INTO workspace_provider_link ( \
            id, workspace_id, slot_kind, position, provider, provider_format, \
            base_url, is_direct_url, billing_org, allowed_models, pricing_version, \
            key_source, use_team_agent_reply, use_automated_work, use_voice_transcription, \
            enabled, envelope_format, envelope_body_generation, envelope_wrap_generation, \
            envelope_master_key_ref, sealed_envelope, bearer_kind, bearer_last4, bearer_unsafe, \
            revision, idempotency_key, created_by, updated_by \
         ) VALUES ( \
            $1, $2, $3, $4, $5, $6, \
            $7, $8, $9, $10, $11, \
            $12, $13, $14, $15, \
            true, $16, $17, $18, \
            $19, $20, $21, $22, $23, \
            1, $24, $25, $25 \
         ) RETURNING {META_SELECT_COLUMNS}"
    );
    let inserted = sqlx::query(&insert_sql)
        .bind(input.id)
        .bind(input.workspace_id)
        .bind(input.slot_kind.as_str())
        .bind(input.position)
        .bind(&input.provider)
        .bind(&input.provider_format)
        .bind(&input.base_url)
        .bind(input.is_direct_url)
        .bind(&input.billing_org)
        .bind(&input.allowed_models)
        .bind(&input.pricing_version)
        .bind(WORKSPACE_TEAM_KEY_ORIGIN)
        .bind(input.usage_flags.team_agent_reply)
        .bind(input.usage_flags.automated_work)
        .bind(input.usage_flags.voice_transcription)
        .bind(input.envelope_format)
        .bind(input.body_generation)
        .bind(input.wrap_generation)
        .bind(&input.master_key_ref)
        .bind(&input.sealed_envelope)
        .bind(&input.bearer_kind)
        .bind(&input.bearer_last4)
        .bind(input.bearer_unsafe)
        .bind(&input.idempotency_key)
        .bind(input.actor_member_id)
        .fetch_one(&mut *conn)
        .await;

    let row = match inserted {
        Ok(row) => row,
        Err(sqlx::Error::Database(ref db_err)) if db_err.code().as_deref() == Some("23505") => {
            return Ok(WorkspaceTeamKeyCreateOutcome::SlotConflict);
        }
        Err(other) => return Err(DbError::Sqlx(other)),
    };
    let meta = decode_meta_row(&row)?;

    write_audit(
        conn,
        &AuditEntry::new(input.workspace_id, WORKSPACE_TEAM_KEY_CREATED_ACTION)
            .by(input.actor_member_id)
            .via_token(input.via_token_id)
            .target("workspace_provider_link", meta.id)
            .with_schema(
                WORKSPACE_TEAM_KEY_AUDIT_SCHEMA,
                workspace_team_key_audit_detail(&meta),
            ),
    )
    .await?;

    Ok(WorkspaceTeamKeyCreateOutcome::Created(meta))
}

/// Atomically lock the actor's workspace admin role (`FOR UPDATE`), lock the target key row,
/// update mutable non-secret columns, increment `revision`, and record `audit_log` in one tx.
pub async fn update_workspace_team_key_with_audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    patch: &UpdateWorkspaceTeamKeyInput,
) -> Result<Result<WorkspaceTeamKeyMeta, WorkspaceTeamKeyMutationDenied>, DbError> {
    let role = active_workspace_role_for_update(conn, workspace_id, actor_member_id).await?;
    if !authorize_workspace_team_key_admin(role, workspace_id, workspace_id, true) {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::Forbidden));
    }

    let select_sql = format!(
        "SELECT {META_SELECT_COLUMNS} \
           FROM workspace_provider_link \
          WHERE workspace_id = $1 AND id = $2 \
          FOR UPDATE"
    );
    let Some(existing_row) = sqlx::query(&select_sql)
        .bind(workspace_id)
        .bind(key_id)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::NotFound));
    };
    let before = decode_meta_row(&existing_row)?;
    if before.is_revoked() {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::Revoked));
    }
    if let Some(expected_rev) = patch.expected_revision {
        if expected_rev < 1 {
            return Ok(Err(WorkspaceTeamKeyMutationDenied::Invalid(
                WorkspaceTeamKeyInvalid::InvalidRevision,
            )));
        }
        if before.revision != expected_rev {
            return Ok(Err(WorkspaceTeamKeyMutationDenied::RevisionMismatch));
        }
    }

    let next_position = match patch.position {
        Some(pos) => match validate_workspace_team_slot(before.slot_kind, Some(pos)) {
            Ok(valid) => valid,
            Err(invalid) => return Ok(Err(WorkspaceTeamKeyMutationDenied::Invalid(invalid))),
        },
        None => before.position,
    };
    let next_billing_org = match patch.billing_org.as_deref() {
        Some(raw) => match normalize_billing_org(raw) {
            Ok(valid) => valid,
            Err(invalid) => return Ok(Err(WorkspaceTeamKeyMutationDenied::Invalid(invalid))),
        },
        None => before.billing_org.clone(),
    };
    let next_allowed_models = match patch.allowed_models.as_deref() {
        Some(raw) => match normalize_allowed_models(raw) {
            Ok(valid) => valid,
            Err(invalid) => return Ok(Err(WorkspaceTeamKeyMutationDenied::Invalid(invalid))),
        },
        None => before.allowed_models.clone(),
    };
    let next_pricing_version = match &patch.pricing_version {
        Some(opt) => match normalize_pricing_version(opt.as_deref()) {
            Ok(valid) => valid,
            Err(invalid) => return Ok(Err(WorkspaceTeamKeyMutationDenied::Invalid(invalid))),
        },
        None => before.pricing_version.clone(),
    };
    let next_reply = patch
        .use_team_agent_reply
        .unwrap_or(before.usage_flags.team_agent_reply);
    let next_auto = patch
        .use_automated_work
        .unwrap_or(before.usage_flags.automated_work);
    let next_voice = patch
        .use_voice_transcription
        .unwrap_or(before.usage_flags.voice_transcription);
    let next_enabled = patch.enabled.unwrap_or(before.enabled);

    let update_sql = format!(
        "UPDATE workspace_provider_link \
            SET position = $3, \
                billing_org = $4, \
                allowed_models = $5, \
                pricing_version = $6, \
                use_team_agent_reply = $7, \
                use_automated_work = $8, \
                use_voice_transcription = $9, \
                enabled = $10, \
                revision = revision + 1, \
                updated_by = $11, \
                updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND revoked_at IS NULL \
      RETURNING {META_SELECT_COLUMNS}"
    );
    let updated_res = sqlx::query(&update_sql)
        .bind(workspace_id)
        .bind(key_id)
        .bind(next_position)
        .bind(&next_billing_org)
        .bind(&next_allowed_models)
        .bind(&next_pricing_version)
        .bind(next_reply)
        .bind(next_auto)
        .bind(next_voice)
        .bind(next_enabled)
        .bind(actor_member_id)
        .fetch_one(&mut *conn)
        .await;

    let updated_row = match updated_res {
        Ok(row) => row,
        Err(sqlx::Error::Database(ref db_err)) if db_err.code().as_deref() == Some("23505") => {
            return Ok(Err(WorkspaceTeamKeyMutationDenied::SlotConflict));
        }
        Err(other) => return Err(DbError::Sqlx(other)),
    };
    let after = decode_meta_row(&updated_row)?;

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, WORKSPACE_TEAM_KEY_UPDATED_ACTION)
            .by(actor_member_id)
            .via_token(via_token_id)
            .target("workspace_provider_link", after.id)
            .with_schema(
                WORKSPACE_TEAM_KEY_AUDIT_SCHEMA,
                json!({
                    "before": workspace_team_key_audit_detail(&before),
                    "after": workspace_team_key_audit_detail(&after),
                }),
            ),
    )
    .await?;

    Ok(Ok(after))
}

/// Atomically lock the actor's workspace admin role (`FOR UPDATE`), lock the target key row,
/// and monotonically revoke it (idempotent: already revoked writes 0 extra audit rows).
pub async fn revoke_workspace_team_key_with_audit_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<Result<WorkspaceTeamKeyRevokeOutcome, WorkspaceTeamKeyMutationDenied>, DbError> {
    let role = active_workspace_role_for_update(conn, workspace_id, actor_member_id).await?;
    if !authorize_workspace_team_key_admin(role, workspace_id, workspace_id, true) {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::Forbidden));
    }

    let select_sql = format!(
        "SELECT {META_SELECT_COLUMNS} \
           FROM workspace_provider_link \
          WHERE workspace_id = $1 AND id = $2 \
          FOR UPDATE"
    );
    let Some(existing_row) = sqlx::query(&select_sql)
        .bind(workspace_id)
        .bind(key_id)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::NotFound));
    };
    let before = decode_meta_row(&existing_row)?;
    if before.is_revoked() {
        return Ok(Ok(WorkspaceTeamKeyRevokeOutcome::AlreadyRevoked(before)));
    }

    let update_sql = format!(
        "UPDATE workspace_provider_link \
            SET revoked_at = now(), \
                revoked_by = $3, \
                enabled = false, \
                revision = revision + 1, \
                updated_by = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND revoked_at IS NULL \
      RETURNING {META_SELECT_COLUMNS}"
    );
    let updated_row = sqlx::query(&update_sql)
        .bind(workspace_id)
        .bind(key_id)
        .bind(actor_member_id)
        .fetch_one(&mut *conn)
        .await?;
    let after = decode_meta_row(&updated_row)?;

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, WORKSPACE_TEAM_KEY_REVOKED_ACTION)
            .by(actor_member_id)
            .via_token(via_token_id)
            .target("workspace_provider_link", after.id)
            .with_schema(
                WORKSPACE_TEAM_KEY_AUDIT_SCHEMA,
                workspace_team_key_audit_detail(&after),
            ),
    )
    .await?;

    Ok(Ok(WorkspaceTeamKeyRevokeOutcome::Revoked(after)))
}

/// Worker-only: atomically re-verify actor's active human workspace `Owner`/`Admin` role under
/// the shared membership advisory lock (`lock_membership_state_shared`), lock the target key row
/// (`FOR UPDATE`), monotonically revoke it (idempotent: already revoked writes 0 extra audit rows),
/// and record `audit_log` in the same RLS-bound transaction (#7852).
///
/// Must run inside [`momo_db::with_worker_workspace_key_tx`] or
/// [`momo_db::run_as_worker_workspace_key_in_tx`].
pub async fn revoke_workspace_team_key_in_worker_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    key_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
) -> Result<Result<WorkspaceTeamKeyRevokeOutcome, WorkspaceTeamKeyMutationDenied>, DbError> {
    if !verify_active_human_workspace_admin_in_worker_tx(conn, workspace_id, actor_member_id)
        .await?
    {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::Forbidden));
    }

    let select_sql = format!(
        "SELECT {META_SELECT_COLUMNS} \
           FROM workspace_provider_link \
          WHERE workspace_id = $1 AND id = $2 \
          FOR UPDATE"
    );
    let Some(existing_row) = sqlx::query(&select_sql)
        .bind(workspace_id)
        .bind(key_id)
        .fetch_optional(&mut *conn)
        .await?
    else {
        return Ok(Err(WorkspaceTeamKeyMutationDenied::NotFound));
    };
    let before = decode_meta_row(&existing_row)?;
    if before.is_revoked() {
        return Ok(Ok(WorkspaceTeamKeyRevokeOutcome::AlreadyRevoked(before)));
    }

    let update_sql = format!(
        "UPDATE workspace_provider_link \
            SET revoked_at = now(), \
                revoked_by = $3, \
                enabled = false, \
                revision = revision + 1, \
                updated_by = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 AND id = $2 AND revoked_at IS NULL \
      RETURNING {META_SELECT_COLUMNS}"
    );
    let updated_row = sqlx::query(&update_sql)
        .bind(workspace_id)
        .bind(key_id)
        .bind(actor_member_id)
        .fetch_one(&mut *conn)
        .await?;
    let after = decode_meta_row(&updated_row)?;

    write_audit(
        conn,
        &AuditEntry::new(workspace_id, WORKSPACE_TEAM_KEY_REVOKED_ACTION)
            .by(actor_member_id)
            .via_token(via_token_id)
            .target("workspace_provider_link", after.id)
            .with_schema(
                WORKSPACE_TEAM_KEY_AUDIT_SCHEMA,
                workspace_team_key_audit_detail(&after),
            ),
    )
    .await?;

    Ok(Ok(WorkspaceTeamKeyRevokeOutcome::Revoked(after)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model_key_policy::{
        evaluate_candidates_with_issuance, CandidateEvaluationInput, KeyUsagePurpose,
        ModelCallKind, ModelKeyStopReason, SelectedEntitlement, TeamCostAttribution, TeamLimitMode,
    };
    use crate::model_vault::{seal_v2, ModelVaultBinding, ModelVaultConfig};

    /// #8097: the key the notice names is the one the worker tries first.
    #[test]
    fn automated_work_goes_out_on_the_first_live_key_that_allows_it() {
        let now = Utc::now();
        let key = |slot_kind, position| WorkspaceTeamKeyMeta {
            id: Uuid::new_v4(),
            workspace_id: Uuid::nil(),
            slot_kind,
            position,
            provider: "openai".to_string(),
            provider_format: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            is_direct_url: false,
            billing_org: "org-alpha".to_string(),
            allowed_models: vec![],
            pricing_version: None,
            key_source: WORKSPACE_TEAM_KEY_ORIGIN.to_string(),
            usage_flags: KeyUsageFlags::default(),
            enabled: true,
            envelope_format: 2,
            body_generation: 1,
            wrap_generation: 1,
            master_key_ref: "test".to_string(),
            bearer_kind: "bearer".to_string(),
            bearer_last4: None,
            bearer_unsafe: false,
            revision: 1,
            created_by: None,
            updated_by: None,
            revoked_by: None,
            created_at: now,
            updated_at: now,
            revoked_at: None,
        };
        let mut keys = [
            key(WorkspaceTeamSlotKind::Fallback, 2),
            key(WorkspaceTeamSlotKind::Fallback, 1),
            key(WorkspaceTeamSlotKind::Primary, 0),
        ];
        let position = |keys: &[WorkspaceTeamKeyMeta]| automated_work_key(keys).map(|k| k.position);
        assert_eq!(position(&keys), Some(0));
        keys[2].usage_flags.automated_work = false;
        assert_eq!(position(&keys), Some(1));
        keys[1].revoked_at = Some(now);
        assert_eq!(position(&keys), Some(2));
        keys[0].enabled = false;
        assert_eq!(position(&keys), None);
    }

    #[test]
    fn destination_validator_accepts_official_and_public_https_direct_and_rejects_internal_or_exempt_hosts(
    ) {
        let reserved = EgressPolicy {
            allow_local: true,
            local_hosts: vec![
                "host.docker.internal".to_string(),
                "internal-gateway.corp".to_string(),
            ],
            operator_hosts: vec!["operator-llm.example".to_string()],
        };

        let official = validate_workspace_team_destination(
            "https://api.openai.com/v1",
            WorkspaceTeamProviderId::Openai,
            &reserved,
        )
        .expect("official openai");
        assert!(!official.is_direct_url);
        assert_eq!(official.host, "api.openai.com");

        let direct = validate_workspace_team_destination(
            "HTTPS://Gateway.Public-Example.com/v1",
            WorkspaceTeamProviderId::Custom,
            &reserved,
        )
        .expect("public https direct");
        assert!(direct.is_direct_url);
        assert_eq!(direct.base_url, "https://gateway.public-example.com/v1");
        assert_eq!(direct.host, "gateway.public-example.com");

        for bad in [
            "http://gateway.public-example.com/v1",
            "https://127.0.0.1:8443/v1",
            "https://10.0.0.5/v1",
            "https://169.254.169.254/latest/meta-data",
            "https://[::1]/v1",
            "https://[fd00:ec2::254]/v1",
            "https://api.localhost/v1",
            "https://host.docker.internal/v1",
            "https://internal-gateway.corp/v1",
            "https://operator-llm.example/v1",
            "https://user:pass@gateway.public-example.com/v1",
            "https://gateway.public-example.com/v1?x=1",
        ] {
            assert_eq!(
                validate_workspace_team_destination(
                    bad,
                    WorkspaceTeamProviderId::Custom,
                    &reserved,
                ),
                Err(WorkspaceTeamKeyInvalid::InvalidDestination),
                "must reject {bad}"
            );
        }
    }

    #[test]
    fn r36_auth_allows_only_same_workspace_human_admin_and_refuses_member_guest_agent_and_operator()
    {
        let ws_a = Uuid::from_u128(1);
        let ws_b = Uuid::from_u128(2);
        assert!(authorize_workspace_team_key_admin(
            Some(WorkspaceRole::Owner),
            ws_a,
            ws_a,
            true
        ));
        assert!(authorize_workspace_team_key_admin(
            Some(WorkspaceRole::Admin),
            ws_a,
            ws_a,
            true
        ));
        // Member / Guest / None (e.g. installation operator without workspace admin) / Agent / Cross-ws
        assert!(!authorize_workspace_team_key_admin(
            Some(WorkspaceRole::Member),
            ws_a,
            ws_a,
            true
        ));
        assert!(!authorize_workspace_team_key_admin(
            Some(WorkspaceRole::Guest),
            ws_a,
            ws_a,
            true
        ));
        assert!(!authorize_workspace_team_key_admin(None, ws_a, ws_a, true));
        assert!(!authorize_workspace_team_key_admin(
            Some(WorkspaceRole::Admin),
            ws_a,
            ws_a,
            false
        ));
        assert!(!authorize_workspace_team_key_admin(
            Some(WorkspaceRole::Owner),
            ws_a,
            ws_b,
            true
        ));
    }

    #[test]
    fn v2_envelope_binds_workspace_and_slot_kind_and_survives_fallback_position_reorder() {
        let ws_a = Uuid::from_u128(10);
        let ws_b = Uuid::from_u128(20);
        let row_id = Uuid::from_u128(30);
        let master_seed = "unit-workspace-vault-seed-7794";
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-7794".to_string()),
            ..ModelVaultConfig::default()
        };
        let active_key = vault_cfg.active_master_key(master_seed).expect("key");
        let reader = vault_cfg.reader(master_seed).expect("reader");
        let binding = ModelVaultBinding {
            installation_id: "inst-7794".to_string(),
            purpose: ModelCredentialPurpose::WorkspaceTeamFallback,
            credential_row_id: row_id,
            provider: "openai".to_string(),
            allowed_destination: "https://api.openai.com/v1".to_string(),
            envelope_format: 2,
            body_generation: 1,
            scope: ModelCredentialScope::Workspace { workspace_id: ws_a },
        };
        let sample_payload = "oort-test-val-7794";
        let sealed = seal_v2(sample_payload, &binding, &active_key).expect("seal");
        let now = Utc::now();
        let mut stored = StoredWorkspaceTeamKey {
            meta: WorkspaceTeamKeyMeta {
                id: row_id,
                workspace_id: ws_a,
                slot_kind: WorkspaceTeamSlotKind::Fallback,
                position: 1,
                provider: "openai".to_string(),
                provider_format: "openai".to_string(),
                base_url: "https://api.openai.com/v1".to_string(),
                is_direct_url: false,
                billing_org: "org-alpha".to_string(),
                allowed_models: vec!["gpt-4o-mini".to_string()],
                pricing_version: Some("v2026-12".to_string()),
                key_source: WORKSPACE_TEAM_KEY_ORIGIN.to_string(),
                usage_flags: KeyUsageFlags::default(),
                enabled: true,
                envelope_format: 2,
                body_generation: 1,
                wrap_generation: 1,
                master_key_ref: vault_cfg.master_key_ref.clone(),
                bearer_kind: "bearer".to_string(),
                bearer_last4: Some("7794".to_string()),
                bearer_unsafe: false,
                revision: 1,
                created_by: None,
                updated_by: None,
                revoked_by: None,
                created_at: now,
                updated_at: now,
                revoked_at: None,
            },
            sealed_envelope: sealed.bytes,
        };

        // Reordering position 1 -> 4 preserves AAD and opens cleanly.
        stored.meta.position = 4;
        let opened = open_workspace_team_key_for_vault(&stored, &reader).expect("opens");
        assert_eq!(opened.bearer, sample_payload);
        assert!(!format!("{opened:?}").contains(sample_payload));

        // Cross-workspace tamper fails closed.
        let mut wrong_ws = stored.clone();
        wrong_ws.meta.workspace_id = ws_b;
        assert!(open_workspace_team_key_for_vault(&wrong_ws, &reader).is_err());

        // Slot kind tamper (fallback -> primary) fails closed.
        let mut wrong_slot = stored.clone();
        wrong_slot.meta.slot_kind = WorkspaceTeamSlotKind::Primary;
        assert!(open_workspace_team_key_for_vault(&wrong_slot, &reader).is_err());

        // Destination tamper fails closed.
        let mut wrong_dest = stored;
        wrong_dest.meta.base_url = "https://other.example/v1".to_string();
        assert!(open_workspace_team_key_for_vault(&wrong_dest, &reader).is_err());
    }

    #[test]
    fn issuance_switch_blocks_workspace_keys_without_install_fallback_and_preserves_install_only_workspaces(
    ) {
        let ws = Uuid::from_u128(100);
        let member = Uuid::from_u128(101);
        let ws_key = Uuid::from_u128(201);
        let install_key = Uuid::from_u128(202);

        let make_cand =
            |key_id: Uuid, ws_id: Option<Uuid>, source: KeyCandidateSource| KeyCandidate {
                key_id,
                workspace_id: ws_id,
                source,
                provider: "openai".to_string(),
                allowed_models: ModelAllowance::AnyModel,
                enabled: true,
                revoked: false,
                workspace_suspended: false,
                usage_flags: KeyUsageFlags::default(),
                billing_org: BillingOrg::Known("org-a".to_string()),
                confirmed_spent_micro_usd: 0,
                optional_limit_micro_usd: None,
                active_reserved_micro_usd: 0,
                unknown_reserved_micro_usd: 0,
                unknown_count: 0,
                confirmation_hold: false,
                last_unknown_at_ms: None,
            };

        let input_with_ws = CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: ws,
            caller_member_id: Some(member),
            entitlement: SelectedEntitlement::TeamCredit {
                limit_mode: TeamLimitMode::Free,
                attribution: TeamCostAttribution::HumanMember { member_id: member },
            },
            provider: "openai".to_string(),
            model: "gpt-4o-mini".to_string(),
            purpose: KeyUsagePurpose::TeamAgentReply,
            estimated_max_cost_micro_usd: Some(1_000),
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: None,
            now_ms: 1_000,
            live_key_failover_enabled: true,
            candidates: vec![
                make_cand(ws_key, Some(ws), KeyCandidateSource::WorkspaceTeamPrimary),
                make_cand(install_key, None, KeyCandidateSource::InstallTeamPrimary),
            ],
        };

        // Issuance OFF: workspace key blocked (0 sends) AND no fallback to install_key!
        let off = evaluate_candidates_with_issuance(&input_with_ws, false);
        assert_eq!(off.selected_key_id, None);
        assert_eq!(off.stop_reason, Some(ModelKeyStopReason::PermissionDenied));

        // Issuance ON: workspace key selected.
        let on = evaluate_candidates_with_issuance(&input_with_ws, true);
        assert_eq!(on.selected_key_id, Some(ws_key));

        // Workspace WITHOUT workspace keys: installation key continues even when issuance is OFF.
        let mut install_only = input_with_ws;
        install_only.candidates = vec![make_cand(
            install_key,
            None,
            KeyCandidateSource::InstallTeamPrimary,
        )];
        let install_off = evaluate_candidates_with_issuance(&install_only, false);
        assert_eq!(install_off.selected_key_id, Some(install_key));

        // Per-member limit mode: missing monthly limit OR missing unit price -> 0 sends.
        let mut per_member_missing_limit = on_input_per_member(ws, member, ws_key);
        per_member_missing_limit.member_quota = None;
        let r1 = evaluate_candidates_with_issuance(&per_member_missing_limit, true);
        assert_eq!(r1.selected_key_id, None);
        assert_eq!(r1.stop_reason, Some(ModelKeyStopReason::MemberLimitReached));

        let mut per_member_missing_price = on_input_per_member(ws, member, ws_key);
        per_member_missing_price.estimated_max_cost_micro_usd = None;
        let r2 = evaluate_candidates_with_issuance(&per_member_missing_price, true);
        assert_eq!(r2.selected_key_id, None);
        assert_eq!(r2.stop_reason, Some(ModelKeyStopReason::BudgetExceeded));
    }

    fn on_input_per_member(ws: Uuid, member: Uuid, ws_key: Uuid) -> CandidateEvaluationInput {
        use crate::model_key_policy::{BudgetWindowState, MemberQuotaState};
        CandidateEvaluationInput {
            call_kind: ModelCallKind::LiveCall,
            workspace_id: ws,
            caller_member_id: Some(member),
            entitlement: SelectedEntitlement::TeamCredit {
                limit_mode: TeamLimitMode::PerMember,
                attribution: TeamCostAttribution::HumanMember { member_id: member },
            },
            provider: "openai".to_string(),
            model: "gpt-4o-mini".to_string(),
            purpose: KeyUsagePurpose::TeamAgentReply,
            estimated_max_cost_micro_usd: Some(1_000),
            workspace_monthly_cap: None,
            task_budget: None,
            member_quota: Some(MemberQuotaState {
                member_id: member,
                issued_key_active: true,
                budget: BudgetWindowState {
                    limit_micro_usd: 100_000,
                    confirmed_spent_micro_usd: 0,
                    active_reserved_micro_usd: 0,
                    unknown_reserved_micro_usd: 0,
                },
            }),
            now_ms: 1_000,
            live_key_failover_enabled: true,
            candidates: vec![KeyCandidate {
                key_id: ws_key,
                workspace_id: Some(ws),
                source: KeyCandidateSource::WorkspaceTeamPrimary,
                provider: "openai".to_string(),
                allowed_models: ModelAllowance::AnyModel,
                enabled: true,
                revoked: false,
                workspace_suspended: false,
                usage_flags: KeyUsageFlags::default(),
                billing_org: BillingOrg::Known("org-a".to_string()),
                confirmed_spent_micro_usd: 0,
                optional_limit_micro_usd: None,
                active_reserved_micro_usd: 0,
                unknown_reserved_micro_usd: 0,
                unknown_count: 0,
                confirmation_hold: false,
                last_unknown_at_ms: None,
            }],
        }
    }
}
