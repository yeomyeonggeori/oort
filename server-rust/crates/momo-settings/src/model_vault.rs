//! Model key vault envelope v2, dual-format reader, and legacy row inventory
//! (ADR-0228 D4 금1, #6456).
//!
//! ## Wire format v2 (`sealed_envelope` `bytea`)
//!
//! ```text
//! byte  0        format_version   = 0x02 (distinct from legacy 0x01)
//! bytes 1..5     body_generation  (u32 big-endian, >= 1)
//! bytes 5..9     wrap_generation  (u32 big-endian, >= 1)
//! bytes 9..11    key_ref_len      (u16 big-endian, 1..=128)
//! bytes 11..11+L master_key_ref   (UTF-8, trimmed, no control chars)
//! next  12B      wrap_nonce       (96-bit independent CSPRNG nonce)
//! next  48B      wrapped_dek      (AES-256-GCM(KEK, wrap_nonce, DEK, wrap_aad))
//! next  12B      body_nonce       (96-bit independent CSPRNG nonce)
//! rest  >= 17B   body_ciphertext  (AES-256-GCM(DEK, body_nonce, plaintext, body_aad))
//! ```
//!
//! ## Row-bound authentication (AAD)
//!
//! Both body and wrap authenticate ledger-derived metadata read after the server
//! has checked authorisation:
//!
//! * **Body AAD**: installation id, purpose, immutable credential row id (never
//!   chain `position`), provider, allowed destination, format version, body
//!   generation, and scope (installation-wide for server-config team keys;
//!   workspace + owner member for legacy personal assigned keys).
//! * **Wrap AAD**: the full body AAD plus wrap generation and master key ref.
//!
//! Wrapping-only rotation re-wraps the same DEK under a fresh wrap nonce and
//! new `(wrap_generation, master_key_ref)`; body or binding changes re-seal the
//! body with a fresh DEK and body nonce.
//!
//! ## Fail-closed dual-format reader
//!
//! Only a row explicitly confirmed as unmigrated (`envelope_format == 1`,
//! `sealed_envelope IS NULL`, v2 generation/ref columns `NULL`, and legacy box
//! version byte `0x01`) is opened through the legacy v1 path. Any new-format
//! authentication failure, unknown format, unknown generation, or inconsistent
//! metadata returns [`ModelOpenError::VaultClosed`] and NEVER reads the legacy
//! `bearer_ciphertext` column, NEVER falls back to env keys, and NEVER falls
//! back to backup chain hops.
//!
//! ## Secret discipline
//!
//! Plaintext, DEK bytes, KEK bytes, master key material, and raw ciphertexts
//! are never carried in errors, logs, debug representations, responses, or
//! inventory output.

use std::ffi::OsString;
use std::fmt;

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Key, Nonce};
use momo_db::DbError;
use serde::Serialize;
use sha2::{Digest, Sha256};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::crypto::{open_bearer, CryptoError, SEALED_BOX_VERSION};
use crate::egress::EgressPolicy;
use crate::provider::{
    redacted_endpoint_label, url_host, validated_existing_base_url, ProviderMode,
};

/// Legacy unmigrated envelope format recorded in the DB `envelope_format` column.
pub const MODEL_ENVELOPE_FORMAT_LEGACY: i16 = 1;
/// Row-bound envelope v2 format recorded in the DB `envelope_format` column.
pub const MODEL_ENVELOPE_FORMAT_V2: i16 = 2;
/// Byte 0 of a v2 `sealed_envelope` payload.
pub const MODEL_ENVELOPE_VERSION_V2: u8 = 0x02;

/// Default master key reference label while #6456 still reads `PROVIDER_LINK_MASTER_KEY`
/// (dedicated master loading is the second slice of 금1).
pub const DEFAULT_MODEL_VAULT_MASTER_KEY_REF: &str = "provider-link-master-v1";
/// Default wrap generation for the initial master key.
pub const DEFAULT_MODEL_VAULT_WRAP_GENERATION: u32 = 1;
/// Designated PostgreSQL operational role permitted to run
/// [`collect_model_vault_legacy_inventory`] across all tenants without silent
/// RLS undercounting (ADR-0228 D4 / #6476).
pub const MODEL_VAULT_INVENTORY_ROLE: &str = "momo_worker";

/// Feature switch controlling new-envelope writes (ADR-0228 「상한과 끄는 값」).
/// Default OFF (`false`); opens only on exact `"true"`.
pub const MODEL_VAULT_NEW_ENVELOPE_WRITE_ENV: &str = "MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED";
/// Optional override for the active master key reference label.
pub const MODEL_VAULT_MASTER_KEY_REF_ENV: &str = "MODEL_VAULT_MASTER_KEY_REF";
/// Optional override for the active wrap generation (`>= 1`).
pub const MODEL_VAULT_WRAP_GENERATION_ENV: &str = "MODEL_VAULT_WRAP_GENERATION";
/// Instance identifier already shared across the server (`MOMO_INSTANCE_ID`).
pub const MOMO_INSTANCE_ID_ENV: &str = "MOMO_INSTANCE_ID";
/// Switch closing legacy format-1 envelope reads on workers after reseal cutoff (ADR-0228 D4 금2).
/// Default ON (`true`); only exact `"false"` closes legacy format-1 reads.
pub const MODEL_VAULT_LEGACY_READ_ENV: &str = "MODEL_VAULT_LEGACY_READ_ENABLED";
/// Optional path to the DB-external monotonic change epoch & revocation ledger (ADR-0228 D4 금2).
pub const MODEL_VAULT_EPOCH_LEDGER_PATH_ENV: &str = "MODEL_VAULT_EPOCH_LEDGER_PATH";

const DEK_LEN: usize = 32;
const NONCE_LEN: usize = 12;
const TAG_LEN: usize = 16;
const WRAPPED_DEK_LEN: usize = DEK_LEN + TAG_LEN;
const MIN_BODY_CT_LEN: usize = 1 + TAG_LEN;
const V2_FIXED_PREFIX_LEN: usize = 1 + 4 + 4 + 2;

const MAX_INSTALLATION_ID_BYTES: usize = 256;
const MAX_MASTER_KEY_REF_BYTES: usize = 128;
const MAX_PROVIDER_BYTES: usize = 64;
const MAX_DESTINATION_BYTES: usize = 2048;

const KEK_HKDF_SALT_V2: &[u8] = b"momo.model_vault.kek.salt.v2";
const KEK_HKDF_INFO_V2: &[u8] = b"momo.model_vault.kek.v2";
const BODY_AAD_DOMAIN_V2: &[u8] = b"oort.model_vault.body_aad.v2\0";
const WRAP_AAD_DOMAIN_V2: &[u8] = b"oort.model_vault.wrap_aad.v2\0";

/// Best-effort safe byte scrubbing under workspace `unsafe_code = "forbid"`.
fn scrub_bytes(bytes: &mut [u8]) {
    for slot in bytes.iter_mut() {
        *slot = 0;
    }
    std::hint::black_box(&*bytes);
}

/// Cryptographic randomness source. Injecting a failing source in tests proves
/// RNG failures block sealing instead of panicking or reusing predictable bytes.
pub trait EntropySource {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), VaultError>;
}

/// Production CSPRNG backed directly by OS entropy (`getrandom`).
#[derive(Debug, Default, Clone, Copy)]
pub struct OsEntropy;

impl EntropySource for OsEntropy {
    fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), VaultError> {
        getrandom::getrandom(dest).map_err(|_| VaultError::RngFailed)
    }
}

/// Symbolic vault errors — never carry plaintext, DEK, master key, or ciphertext bytes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum VaultError {
    #[error("model credential plaintext must not be empty")]
    EmptyPlaintext,
    #[error("model vault master key is not configured")]
    MissingMasterKey,
    #[error("cryptographic random source failed")]
    RngFailed,
    #[error("unknown model envelope format version ({0})")]
    UnknownFormat(i16),
    #[error("unknown or unsupported model envelope generation")]
    UnknownGeneration,
    #[error("model envelope metadata does not match ledger row")]
    MetadataMismatch,
    #[error("model envelope authentication failed")]
    AuthenticationFailed,
    #[error("model envelope is malformed")]
    MalformedEnvelope,
    #[error("invalid model vault binding field: {0}")]
    InvalidBinding(&'static str),
    #[error("model envelope did not open to valid UTF-8")]
    InvalidUtf8,
    #[error("model vault legacy inventory requires the designated operational role")]
    UnauthorizedInventoryRole,
    #[error("legacy model envelope reads are closed on this worker")]
    LegacyReadClosed,
    #[error("model vault requires restore epoch reconciliation before external use")]
    RestoreSyncRequired,
}

/// Symbolic configuration errors returned when model vault environment
/// variables are malformed. Messages name environment **keys** only — never values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ModelVaultConfigError {
    #[error(
        "MOMO_INSTANCE_ID must be valid UTF-8, 1..=256 bytes, and contain no control characters"
    )]
    InvalidInstallationId,
    #[error(
        "MODEL_VAULT_MASTER_KEY_REF must be valid UTF-8, 1..=128 bytes, and contain no control characters"
    )]
    InvalidMasterKeyRef,
    #[error("MODEL_VAULT_WRAP_GENERATION must be a whole number between 1 and 2147483647")]
    InvalidWrapGeneration,
}

impl ModelVaultConfigError {
    /// Static operator-facing message naming only the invalid environment key.
    pub const fn static_message(self) -> &'static str {
        match self {
            ModelVaultConfigError::InvalidInstallationId => {
                "MOMO_INSTANCE_ID must be valid UTF-8, 1..=256 bytes, and contain no control characters"
            }
            ModelVaultConfigError::InvalidMasterKeyRef => {
                "MODEL_VAULT_MASTER_KEY_REF must be valid UTF-8, 1..=128 bytes, and contain no control characters"
            }
            ModelVaultConfigError::InvalidWrapGeneration => {
                "MODEL_VAULT_WRAP_GENERATION must be a whole number between 1 and 2147483647"
            }
        }
    }
}

/// Result of attempting to open a stored model credential row.
///
/// Callers MUST treat [`ModelOpenError::VaultClosed`] as hard fail-closed:
/// close the call immediately with 0 fallback to legacy column, env key, or
/// backup chain hops.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ModelOpenError {
    /// Confirmed unmigrated legacy v1 box failed to open (e.g. rotated legacy master key).
    #[error("legacy sealed box could not be opened: {0}")]
    LegacyUnreadable(CryptoError),
    /// Non-unmigrated row, v2 auth failure, unknown format, or unknown generation.
    #[error("model vault closed: {0}")]
    VaultClosed(VaultError),
}

impl ModelOpenError {
    pub fn is_vault_closed(&self) -> bool {
        matches!(self, ModelOpenError::VaultClosed(_))
    }
}

/// Which ledger surface owns the sealed credential row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelCredentialPurpose {
    /// Instance-global `provider_link` singleton (server-config team primary key).
    InstanceTeamPrimary,
    /// Instance-global `provider_link_chain` fallback hop (server-config team backup key).
    InstanceTeamFallback,
    /// Workspace/member-scoped `personal_provider_link` (legacy admin-assigned personal key).
    LegacyPersonalAssigned,
    /// Workspace-scoped `workspace_provider_link` primary key (slot 0, ADR-0228 발1 #7794).
    WorkspaceTeamPrimary,
    /// Workspace-scoped `workspace_provider_link` fallback key (slot 1..=8, ADR-0228 발1 #7794).
    WorkspaceTeamFallback,
}

impl ModelCredentialPurpose {
    pub fn as_str(self) -> &'static str {
        match self {
            ModelCredentialPurpose::InstanceTeamPrimary => "instance_team_primary",
            ModelCredentialPurpose::InstanceTeamFallback => "instance_team_fallback",
            ModelCredentialPurpose::LegacyPersonalAssigned => "legacy_personal_assigned",
            ModelCredentialPurpose::WorkspaceTeamPrimary => "workspace_team_primary",
            ModelCredentialPurpose::WorkspaceTeamFallback => "workspace_team_fallback",
        }
    }
}

/// Scope bound into both body AAD and wrap AAD.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum ModelCredentialScope {
    /// Server-config team key: installation scope only (not owned by any workspace).
    Installation,
    /// Legacy personal assigned key: binds workspace and human owner.
    Personal {
        workspace_id: Uuid,
        owner_member_id: Uuid,
    },
    /// Workspace-scoped team key: binds workspace only (slot kind is in `purpose`;
    /// fallback `position` is excluded so reordering preserves credential identity).
    Workspace { workspace_id: Uuid },
}

/// Authoritative ledger binding authenticated by a v2 envelope.
///
/// Notably omits `provider_link_chain.position`: team cascade order is NOT
/// credential identity (ADR-0228 D4).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelVaultBinding {
    pub installation_id: String,
    pub purpose: ModelCredentialPurpose,
    pub credential_row_id: Uuid,
    pub provider: String,
    pub allowed_destination: String,
    pub envelope_format: u8,
    pub body_generation: u32,
    pub scope: ModelCredentialScope,
}

impl ModelVaultBinding {
    pub fn validate(&self) -> Result<(), VaultError> {
        validate_installation_id(&self.installation_id)?;
        if self.credential_row_id.is_nil() {
            return Err(VaultError::InvalidBinding("credential_row_id"));
        }
        validate_provider_label(&self.provider)?;
        validate_destination(&self.allowed_destination)?;
        if self.envelope_format != MODEL_ENVELOPE_VERSION_V2 {
            return Err(VaultError::UnknownFormat(i16::from(self.envelope_format)));
        }
        if self.body_generation == 0 {
            return Err(VaultError::UnknownGeneration);
        }
        match (self.purpose, self.scope) {
            (
                ModelCredentialPurpose::InstanceTeamPrimary
                | ModelCredentialPurpose::InstanceTeamFallback,
                ModelCredentialScope::Installation,
            ) => Ok(()),
            (
                ModelCredentialPurpose::LegacyPersonalAssigned,
                ModelCredentialScope::Personal {
                    workspace_id,
                    owner_member_id,
                },
            ) => {
                if workspace_id.is_nil() {
                    return Err(VaultError::InvalidBinding("workspace_id"));
                }
                if owner_member_id.is_nil() {
                    return Err(VaultError::InvalidBinding("owner_member_id"));
                }
                Ok(())
            }
            (
                ModelCredentialPurpose::WorkspaceTeamPrimary
                | ModelCredentialPurpose::WorkspaceTeamFallback,
                ModelCredentialScope::Workspace { workspace_id },
            ) => {
                if workspace_id.is_nil() {
                    return Err(VaultError::InvalidBinding("workspace_id"));
                }
                Ok(())
            }
            _ => Err(VaultError::InvalidBinding("scope_purpose_mismatch")),
        }
    }
}

/// Additive envelope metadata columns stored alongside legacy `bearer_ciphertext`.
#[derive(Clone, PartialEq, Eq)]
pub struct ModelEnvelopeColumns {
    pub envelope_format: i16,
    pub body_generation: Option<i32>,
    pub wrap_generation: Option<i32>,
    pub master_key_ref: Option<String>,
    pub sealed_envelope: Option<Vec<u8>>,
}

impl fmt::Debug for ModelEnvelopeColumns {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelEnvelopeColumns")
            .field("envelope_format", &self.envelope_format)
            .field("body_generation", &self.body_generation)
            .field("wrap_generation", &self.wrap_generation)
            .field("master_key_ref", &self.master_key_ref)
            .field(
                "sealed_envelope_bytes",
                &self.sealed_envelope.as_ref().map(Vec::len),
            )
            .finish()
    }
}

impl Default for ModelEnvelopeColumns {
    fn default() -> Self {
        Self::legacy_unmigrated()
    }
}

impl ModelEnvelopeColumns {
    /// Metadata for a confirmed unmigrated legacy v1 row.
    pub fn legacy_unmigrated() -> Self {
        ModelEnvelopeColumns {
            envelope_format: MODEL_ENVELOPE_FORMAT_LEGACY,
            body_generation: None,
            wrap_generation: None,
            master_key_ref: None,
            sealed_envelope: None,
        }
    }

    /// True ONLY when every ledger column agrees that the row is still an
    /// unmigrated legacy v1 row (no v2 envelope, no v2 generation/ref metadata).
    pub fn is_confirmed_unmigrated(&self) -> bool {
        self.envelope_format == MODEL_ENVELOPE_FORMAT_LEGACY
            && self.sealed_envelope.is_none()
            && self.body_generation.is_none()
            && self.wrap_generation.is_none()
            && self.master_key_ref.is_none()
    }
}

/// Process-level model vault configuration shared by `momo-server` and `momo-agent-worker`.
///
/// `new_envelope_write_enabled` ships **OFF** (`false`) by default (ADR-0228).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelVaultConfig {
    /// `MODEL_VAULT_NEW_ENVELOPE_WRITE_ENABLED`: on only when `trim() == "true"`
    /// (same opt-in rule as the repo's other boolean switches).
    pub new_envelope_write_enabled: bool,
    /// `MOMO_INSTANCE_ID`: required to seal or open v2 envelopes.
    pub installation_id: Option<String>,
    /// `MODEL_VAULT_MASTER_KEY_REF`: active master key reference label.
    pub master_key_ref: String,
    /// `MODEL_VAULT_WRAP_GENERATION`: active wrap generation (`>= 1`).
    pub wrap_generation: u32,
}

impl Default for ModelVaultConfig {
    fn default() -> Self {
        ModelVaultConfig {
            new_envelope_write_enabled: false,
            installation_id: None,
            master_key_ref: DEFAULT_MODEL_VAULT_MASTER_KEY_REF.to_string(),
            wrap_generation: DEFAULT_MODEL_VAULT_WRAP_GENERATION,
        }
    }
}

/// Parse `MOMO_INSTANCE_ID` with the single rule shared by `momo-server` and
/// `momo-agent-worker` (#6476).
///
/// Unset (`None`) or empty (`""`, e.g. compose `${MOMO_INSTANCE_ID:-}`) means
/// `Ok(None)`. Any non-empty invalid value (whitespace-only, control characters,
/// or > 256 bytes) returns [`ModelVaultConfigError::InvalidInstallationId`]
/// rather than silently dropping to `None`.
pub fn parse_installation_id(raw: Option<&str>) -> Result<Option<String>, ModelVaultConfigError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.chars().any(char::is_control) {
        return Err(ModelVaultConfigError::InvalidInstallationId);
    }
    let trimmed = raw.trim();
    validate_installation_id(trimmed).map_err(|_| ModelVaultConfigError::InvalidInstallationId)?;
    Ok(Some(trimmed.to_string()))
}

fn parse_master_key_ref_env(raw: Option<&str>) -> Result<String, ModelVaultConfigError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_MODEL_VAULT_MASTER_KEY_REF.to_string());
    };
    if raw.is_empty() {
        return Ok(DEFAULT_MODEL_VAULT_MASTER_KEY_REF.to_string());
    }
    if raw.chars().any(char::is_control) {
        return Err(ModelVaultConfigError::InvalidMasterKeyRef);
    }
    let trimmed = raw.trim();
    validate_master_key_ref(trimmed).map_err(|_| ModelVaultConfigError::InvalidMasterKeyRef)?;
    Ok(trimmed.to_string())
}

fn parse_wrap_generation_env(raw: Option<&str>) -> Result<u32, ModelVaultConfigError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_MODEL_VAULT_WRAP_GENERATION);
    };
    if raw.is_empty() {
        return Ok(DEFAULT_MODEL_VAULT_WRAP_GENERATION);
    }
    if raw.chars().any(char::is_control) {
        return Err(ModelVaultConfigError::InvalidWrapGeneration);
    }
    let trimmed = raw.trim();
    if trimmed.is_empty() || !trimmed.bytes().all(|b| b.is_ascii_digit()) {
        return Err(ModelVaultConfigError::InvalidWrapGeneration);
    }
    let parsed = trimmed
        .parse::<i32>()
        .ok()
        .filter(|&gen| gen >= 1)
        .ok_or(ModelVaultConfigError::InvalidWrapGeneration)?;
    Ok(parsed as u32)
}

fn decode_os_env(
    raw: Option<OsString>,
    err: ModelVaultConfigError,
) -> Result<Option<String>, ModelVaultConfigError> {
    match raw {
        None => Ok(None),
        Some(os) => os.into_string().map(Some).map_err(|_| err),
    }
}

impl ModelVaultConfig {
    /// Parse model vault settings from the process environment (shared single
    /// source of truth for both `momo-server` and `momo-agent-worker`, #6476).
    ///
    /// Invalid or non-UTF-8 `MOMO_INSTANCE_ID`, `MODEL_VAULT_MASTER_KEY_REF`, or
    /// `MODEL_VAULT_WRAP_GENERATION` values return an explicit error instead of
    /// silently falling back to defaults.
    pub fn from_env() -> Result<Self, ModelVaultConfigError> {
        Self::from_lookup_os(|name| std::env::var_os(name))
    }

    pub fn from_lookup_os(
        lookup: impl Fn(&str) -> Option<OsString>,
    ) -> Result<Self, ModelVaultConfigError> {
        let new_envelope_write_enabled = lookup(MODEL_VAULT_NEW_ENVELOPE_WRITE_ENV)
            .and_then(|raw| raw.into_string().ok())
            .is_some_and(|raw| raw.trim() == "true");
        let installation_raw = decode_os_env(
            lookup(MOMO_INSTANCE_ID_ENV),
            ModelVaultConfigError::InvalidInstallationId,
        )?;
        let master_key_ref_raw = decode_os_env(
            lookup(MODEL_VAULT_MASTER_KEY_REF_ENV),
            ModelVaultConfigError::InvalidMasterKeyRef,
        )?;
        let wrap_gen_raw = decode_os_env(
            lookup(MODEL_VAULT_WRAP_GENERATION_ENV),
            ModelVaultConfigError::InvalidWrapGeneration,
        )?;
        let installation_id = parse_installation_id(installation_raw.as_deref())?;
        let master_key_ref = parse_master_key_ref_env(master_key_ref_raw.as_deref())?;
        let wrap_generation = parse_wrap_generation_env(wrap_gen_raw.as_deref())?;
        Ok(ModelVaultConfig {
            new_envelope_write_enabled,
            installation_id,
            master_key_ref,
            wrap_generation,
        })
    }

    pub fn from_lookup(
        lookup: impl Fn(&str) -> Option<String>,
    ) -> Result<Self, ModelVaultConfigError> {
        Self::from_lookup_os(|name| lookup(name).map(OsString::from))
    }

    /// Validate an already-constructed [`ModelVaultConfig`].
    pub fn validate(&self) -> Result<(), ModelVaultConfigError> {
        if let Some(id) = self.installation_id.as_deref() {
            validate_installation_id(id)
                .map_err(|_| ModelVaultConfigError::InvalidInstallationId)?;
        }
        validate_master_key_ref(&self.master_key_ref)
            .map_err(|_| ModelVaultConfigError::InvalidMasterKeyRef)?;
        if self.wrap_generation == 0 || i32::try_from(self.wrap_generation).is_err() {
            return Err(ModelVaultConfigError::InvalidWrapGeneration);
        }
        Ok(())
    }

    /// Build an active [`ModelVaultMasterKey`] from the process master key string.
    pub fn active_master_key(&self, secret: &str) -> Result<ModelVaultMasterKey, VaultError> {
        ModelVaultMasterKey::new(self.master_key_ref.clone(), self.wrap_generation, secret)
    }

    /// Build a [`ModelVaultReader`] from this config and the current master key string.
    pub fn reader(&self, master_key: &str) -> Result<ModelVaultReader, VaultError> {
        let active = self.active_master_key(master_key)?;
        Ok(ModelVaultReader {
            installation_id: self.installation_id.clone(),
            key_ring: ModelVaultKeyRing::with_single(active),
            legacy_master_key: SecretBytes::from_str(master_key),
            max_body_generation: None,
            legacy_read_enabled: true,
        })
    }
}

/// Parse `MODEL_VAULT_LEGACY_READ_ENABLED` (default `true`; `"false"` closes legacy v1 reads).
pub fn parse_legacy_read_enabled(raw: Option<&str>) -> bool {
    raw.is_none_or(|v| v.trim() != "false")
}

/// Parse `MODEL_VAULT_EPOCH_LEDGER_PATH` (unset or empty -> `None`).
pub fn parse_epoch_ledger_path(raw: Option<&str>) -> Option<std::path::PathBuf> {
    raw.map(str::trim)
        .filter(|v| !v.is_empty())
        .map(std::path::PathBuf::from)
}

/// Sensitive byte buffer scrubbed on drop and always `<redacted>` in `Debug`.
#[derive(Clone, PartialEq, Eq)]
struct SecretBytes(Vec<u8>);

impl SecretBytes {
    fn from_str(raw: &str) -> Self {
        SecretBytes(raw.as_bytes().to_vec())
    }

    fn as_bytes(&self) -> &[u8] {
        &self.0
    }

    fn as_str(&self) -> Result<&str, VaultError> {
        std::str::from_utf8(&self.0).map_err(|_| VaultError::InvalidUtf8)
    }
}

impl fmt::Debug for SecretBytes {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl Drop for SecretBytes {
    fn drop(&mut self) {
        scrub_bytes(&mut self.0);
    }
}

/// Ephemeral 32-byte Data Encryption Key scrubbed on drop and never printed.
struct DataEncryptionKey([u8; DEK_LEN]);

impl fmt::Debug for DataEncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl Drop for DataEncryptionKey {
    fn drop(&mut self) {
        scrub_bytes(&mut self.0);
    }
}

/// Ephemeral 32-byte Key Encryption Key scrubbed on drop and never printed.
struct KeyEncryptionKey([u8; 32]);

impl fmt::Debug for KeyEncryptionKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("<redacted>")
    }
}

impl Drop for KeyEncryptionKey {
    fn drop(&mut self) {
        scrub_bytes(&mut self.0);
    }
}

/// One configured model vault master key entry (identified by `master_key_ref` + `wrap_generation`).
#[derive(Clone)]
pub struct ModelVaultMasterKey {
    master_key_ref: String,
    wrap_generation: u32,
    secret: SecretBytes,
}

impl fmt::Debug for ModelVaultMasterKey {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelVaultMasterKey")
            .field("master_key_ref", &self.master_key_ref)
            .field("wrap_generation", &self.wrap_generation)
            .field("secret", &"<redacted>")
            .finish()
    }
}

impl ModelVaultMasterKey {
    pub fn new(
        master_key_ref: impl Into<String>,
        wrap_generation: u32,
        secret: &str,
    ) -> Result<Self, VaultError> {
        let master_key_ref = master_key_ref.into();
        validate_master_key_ref(&master_key_ref)?;
        if wrap_generation == 0 {
            return Err(VaultError::UnknownGeneration);
        }
        if secret.trim().is_empty() {
            return Err(VaultError::MissingMasterKey);
        }
        Ok(ModelVaultMasterKey {
            master_key_ref,
            wrap_generation,
            secret: SecretBytes::from_str(secret),
        })
    }

    pub fn master_key_ref(&self) -> &str {
        &self.master_key_ref
    }

    pub fn wrap_generation(&self) -> u32 {
        self.wrap_generation
    }

    pub(crate) fn secret_str(&self) -> Result<&str, VaultError> {
        self.secret.as_str()
    }

    fn derive_kek(&self) -> KeyEncryptionKey {
        derive_kek_v2(self.secret.as_bytes())
    }
}

/// Set of accepted model master keys for opening v2 envelopes.
///
/// Lookup requires exact match on BOTH `master_key_ref` AND `wrap_generation`;
/// an unknown key ref or unknown generation fails closed without probing other keys.
#[derive(Clone, Debug)]
pub struct ModelVaultKeyRing {
    keys: Vec<ModelVaultMasterKey>,
}

impl ModelVaultKeyRing {
    pub fn with_single(key: ModelVaultMasterKey) -> Self {
        ModelVaultKeyRing { keys: vec![key] }
    }

    pub fn with_keys(keys: Vec<ModelVaultMasterKey>) -> Self {
        ModelVaultKeyRing { keys }
    }

    pub fn find(&self, master_key_ref: &str, wrap_generation: u32) -> Option<&ModelVaultMasterKey> {
        self.keys.iter().find(|entry| {
            entry.master_key_ref == master_key_ref && entry.wrap_generation == wrap_generation
        })
    }
}

/// Reader context passed when opening stored model credential rows.
#[derive(Clone)]
pub struct ModelVaultReader {
    pub installation_id: Option<String>,
    pub key_ring: ModelVaultKeyRing,
    legacy_master_key: SecretBytes,
    /// Optional upper bound on accepted `body_generation` (for generation policy tests).
    pub max_body_generation: Option<u32>,
    /// Whether confirmed-unmigrated legacy v1 envelopes may still be opened (ADR-0228 D4 금2).
    /// Setting this to `false` after reseal closes format-1 downgrade bypasses (0 successes).
    pub legacy_read_enabled: bool,
}

impl fmt::Debug for ModelVaultReader {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelVaultReader")
            .field("installation_id_set", &self.installation_id.is_some())
            .field("key_ring", &self.key_ring)
            .field("legacy_master_key", &"<redacted>")
            .field("max_body_generation", &self.max_body_generation)
            .field("legacy_read_enabled", &self.legacy_read_enabled)
            .finish()
    }
}

impl ModelVaultReader {
    pub fn new(
        installation_id: Option<String>,
        key_ring: ModelVaultKeyRing,
        legacy_master_key: &str,
    ) -> Result<Self, VaultError> {
        if legacy_master_key.trim().is_empty() {
            return Err(VaultError::MissingMasterKey);
        }
        Ok(ModelVaultReader {
            installation_id,
            key_ring,
            legacy_master_key: SecretBytes::from_str(legacy_master_key),
            max_body_generation: None,
            legacy_read_enabled: true,
        })
    }

    pub fn with_legacy_read_enabled(mut self, enabled: bool) -> Self {
        self.legacy_read_enabled = enabled;
        self
    }

    pub fn legacy_master_key_str(&self) -> Result<&str, VaultError> {
        self.legacy_master_key.as_str()
    }
}

/// Unencrypted, authenticated header fields of a v2 envelope.
///
/// Safe to parse without decrypting or holding a master key (used for metadata
/// checks and inventory).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ModelEnvelopeV2Header {
    pub format_version: u8,
    pub body_generation: u32,
    pub wrap_generation: u32,
    pub master_key_ref: String,
}

/// Output of sealing a credential into v2 format.
#[derive(Clone, PartialEq, Eq)]
pub struct SealedModelEnvelope {
    pub bytes: Vec<u8>,
    pub format: i16,
    pub body_generation: i32,
    pub wrap_generation: i32,
    pub master_key_ref: String,
}

impl fmt::Debug for SealedModelEnvelope {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("SealedModelEnvelope")
            .field("format", &self.format)
            .field("body_generation", &self.body_generation)
            .field("wrap_generation", &self.wrap_generation)
            .field("master_key_ref", &self.master_key_ref)
            .field("byte_len", &self.bytes.len())
            .finish()
    }
}

impl SealedModelEnvelope {
    pub fn into_columns(self) -> ModelEnvelopeColumns {
        ModelEnvelopeColumns {
            envelope_format: self.format,
            body_generation: Some(self.body_generation),
            wrap_generation: Some(self.wrap_generation),
            master_key_ref: Some(self.master_key_ref),
            sealed_envelope: Some(self.bytes),
        }
    }
}

/// Result of opening either a confirmed legacy v1 row or a v2 row.
pub struct OpenedModelSecret {
    plaintext: SecretBytes,
    pub format: i16,
    pub body_generation: Option<u32>,
    pub wrap_generation: Option<u32>,
    pub master_key_ref: Option<String>,
}

impl fmt::Debug for OpenedModelSecret {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("OpenedModelSecret")
            .field("plaintext", &"<redacted>")
            .field("format", &self.format)
            .field("body_generation", &self.body_generation)
            .field("wrap_generation", &self.wrap_generation)
            .field("master_key_ref", &self.master_key_ref)
            .finish()
    }
}

impl OpenedModelSecret {
    pub fn into_plaintext(self) -> Result<String, VaultError> {
        let text = self.plaintext.as_str()?.to_string();
        Ok(text)
    }

    pub fn plaintext_str(&self) -> Result<&str, VaultError> {
        self.plaintext.as_str()
    }
}

// ---------------------------------------------------------------------------
// Validation helpers
// ---------------------------------------------------------------------------

pub fn validate_installation_id(raw: &str) -> Result<(), VaultError> {
    if raw.is_empty()
        || raw.len() > MAX_INSTALLATION_ID_BYTES
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
    {
        return Err(VaultError::InvalidBinding("installation_id"));
    }
    Ok(())
}

pub fn validate_master_key_ref(raw: &str) -> Result<(), VaultError> {
    if raw.is_empty()
        || raw.len() > MAX_MASTER_KEY_REF_BYTES
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
    {
        return Err(VaultError::InvalidBinding("master_key_ref"));
    }
    Ok(())
}

pub fn validate_provider_label(raw: &str) -> Result<(), VaultError> {
    if raw.is_empty()
        || raw.len() > MAX_PROVIDER_BYTES
        || !raw
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
    {
        return Err(VaultError::InvalidBinding("provider"));
    }
    Ok(())
}

pub fn validate_destination(raw: &str) -> Result<(), VaultError> {
    if raw.is_empty()
        || raw.len() > MAX_DESTINATION_BYTES
        || raw.trim() != raw
        || raw.chars().any(char::is_control)
    {
        return Err(VaultError::InvalidBinding("allowed_destination"));
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// RFC 2104 HMAC-SHA256 & RFC 5869 HKDF-SHA256 (using existing `sha2` crate)
// ---------------------------------------------------------------------------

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
    let inner_digest = inner.finalize();

    let mut outer = Sha256::new();
    outer.update(block.map(|b| b ^ 0x5c));
    outer.update(inner_digest);
    let out: [u8; 32] = outer.finalize().into();
    scrub_bytes(&mut block);
    out
}

/// Single-block RFC 5869 HKDF-SHA256 producing 32 bytes (L = 32 <= HashLen).
fn hkdf_sha256_32(salt: &[u8], ikm: &[u8], info: &[u8]) -> [u8; 32] {
    let mut prk = hmac_sha256(salt, ikm);
    let mut expand_input = Vec::with_capacity(info.len() + 1);
    expand_input.extend_from_slice(info);
    expand_input.push(0x01);
    let okm = hmac_sha256(&prk, &expand_input);
    scrub_bytes(&mut prk);
    scrub_bytes(&mut expand_input);
    okm
}

fn derive_kek_v2(master_secret: &[u8]) -> KeyEncryptionKey {
    KeyEncryptionKey(hkdf_sha256_32(
        KEK_HKDF_SALT_V2,
        master_secret,
        KEK_HKDF_INFO_V2,
    ))
}

// ---------------------------------------------------------------------------
// Canonical unambiguous AAD encoding
// ---------------------------------------------------------------------------

fn push_lp(out: &mut Vec<u8>, tag: u8, bytes: &[u8]) {
    out.push(tag);
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

fn push_u8(out: &mut Vec<u8>, tag: u8, value: u8) {
    out.push(tag);
    out.push(value);
}

fn push_u32(out: &mut Vec<u8>, tag: u8, value: u32) {
    out.push(tag);
    out.extend_from_slice(&value.to_be_bytes());
}

/// Build the canonical associated data authenticated on the body ciphertext.
pub fn build_body_aad(binding: &ModelVaultBinding) -> Result<Vec<u8>, VaultError> {
    binding.validate()?;
    let mut out = Vec::with_capacity(256);
    out.extend_from_slice(BODY_AAD_DOMAIN_V2);
    push_lp(&mut out, 0x01, binding.installation_id.as_bytes());
    push_lp(&mut out, 0x02, binding.purpose.as_str().as_bytes());
    push_lp(&mut out, 0x03, binding.credential_row_id.as_bytes());
    push_lp(&mut out, 0x04, binding.provider.as_bytes());
    push_lp(&mut out, 0x05, binding.allowed_destination.as_bytes());
    push_u8(&mut out, 0x06, binding.envelope_format);
    push_u32(&mut out, 0x07, binding.body_generation);
    match binding.scope {
        ModelCredentialScope::Installation => {
            push_u8(&mut out, 0x08, 0x01);
        }
        ModelCredentialScope::Personal {
            workspace_id,
            owner_member_id,
        } => {
            push_u8(&mut out, 0x08, 0x02);
            push_lp(&mut out, 0x09, workspace_id.as_bytes());
            push_lp(&mut out, 0x0a, owner_member_id.as_bytes());
        }
        ModelCredentialScope::Workspace { workspace_id } => {
            push_u8(&mut out, 0x08, 0x03);
            push_lp(&mut out, 0x09, workspace_id.as_bytes());
        }
    }
    Ok(out)
}

/// Build the canonical associated data authenticated on the wrapped DEK.
///
/// Includes the complete body AAD plus `wrap_generation` and `master_key_ref`.
pub fn build_wrap_aad(
    binding: &ModelVaultBinding,
    wrap_generation: u32,
    master_key_ref: &str,
) -> Result<Vec<u8>, VaultError> {
    if wrap_generation == 0 {
        return Err(VaultError::UnknownGeneration);
    }
    validate_master_key_ref(master_key_ref)?;
    let body_aad = build_body_aad(binding)?;
    let mut out = Vec::with_capacity(WRAP_AAD_DOMAIN_V2.len() + body_aad.len() + 64);
    out.extend_from_slice(WRAP_AAD_DOMAIN_V2);
    push_lp(&mut out, 0x10, &body_aad);
    push_u32(&mut out, 0x11, wrap_generation);
    push_lp(&mut out, 0x12, master_key_ref.as_bytes());
    Ok(out)
}

// ---------------------------------------------------------------------------
// Wire framing helpers
// ---------------------------------------------------------------------------

struct ParsedV2Envelope<'a> {
    header: ModelEnvelopeV2Header,
    wrap_nonce: &'a [u8; NONCE_LEN],
    wrapped_dek: &'a [u8],
    body_nonce: &'a [u8; NONCE_LEN],
    body_ciphertext: &'a [u8],
}

fn parse_v2_envelope(bytes: &[u8]) -> Result<ParsedV2Envelope<'_>, VaultError> {
    let Some(&version) = bytes.first() else {
        return Err(VaultError::MalformedEnvelope);
    };
    if version != MODEL_ENVELOPE_VERSION_V2 {
        return Err(VaultError::UnknownFormat(i16::from(version)));
    }
    if bytes.len() < V2_FIXED_PREFIX_LEN {
        return Err(VaultError::MalformedEnvelope);
    }
    let body_generation = u32::from_be_bytes(
        bytes[1..5]
            .try_into()
            .map_err(|_| VaultError::MalformedEnvelope)?,
    );
    let wrap_generation = u32::from_be_bytes(
        bytes[5..9]
            .try_into()
            .map_err(|_| VaultError::MalformedEnvelope)?,
    );
    let key_ref_len = u16::from_be_bytes(
        bytes[9..11]
            .try_into()
            .map_err(|_| VaultError::MalformedEnvelope)?,
    ) as usize;
    if body_generation == 0 || wrap_generation == 0 {
        return Err(VaultError::UnknownGeneration);
    }
    if key_ref_len == 0 || key_ref_len > MAX_MASTER_KEY_REF_BYTES {
        return Err(VaultError::MalformedEnvelope);
    }
    let min_total = V2_FIXED_PREFIX_LEN
        + key_ref_len
        + NONCE_LEN
        + WRAPPED_DEK_LEN
        + NONCE_LEN
        + MIN_BODY_CT_LEN;
    if bytes.len() < min_total {
        return Err(VaultError::MalformedEnvelope);
    }
    let key_ref_end = V2_FIXED_PREFIX_LEN + key_ref_len;
    let master_key_ref = std::str::from_utf8(&bytes[V2_FIXED_PREFIX_LEN..key_ref_end])
        .map_err(|_| VaultError::MalformedEnvelope)?;
    validate_master_key_ref(master_key_ref).map_err(|_| VaultError::MalformedEnvelope)?;

    let wrap_nonce_end = key_ref_end + NONCE_LEN;
    let wrapped_dek_end = wrap_nonce_end + WRAPPED_DEK_LEN;
    let body_nonce_end = wrapped_dek_end + NONCE_LEN;

    let wrap_nonce: &[u8; NONCE_LEN] = bytes[key_ref_end..wrap_nonce_end]
        .try_into()
        .map_err(|_| VaultError::MalformedEnvelope)?;
    let wrapped_dek = &bytes[wrap_nonce_end..wrapped_dek_end];
    let body_nonce: &[u8; NONCE_LEN] = bytes[wrapped_dek_end..body_nonce_end]
        .try_into()
        .map_err(|_| VaultError::MalformedEnvelope)?;
    let body_ciphertext = &bytes[body_nonce_end..];

    if wrap_nonce == body_nonce {
        return Err(VaultError::MalformedEnvelope);
    }

    Ok(ParsedV2Envelope {
        header: ModelEnvelopeV2Header {
            format_version: version,
            body_generation,
            wrap_generation,
            master_key_ref: master_key_ref.to_string(),
        },
        wrap_nonce,
        wrapped_dek,
        body_nonce,
        body_ciphertext,
    })
}

/// Inspect the unencrypted header of a v2 envelope without decrypting.
pub fn parse_v2_header(bytes: &[u8]) -> Result<ModelEnvelopeV2Header, VaultError> {
    parse_v2_envelope(bytes).map(|parsed| parsed.header)
}

fn encode_v2_envelope(
    body_generation: u32,
    wrap_generation: u32,
    master_key_ref: &str,
    wrap_nonce: &[u8; NONCE_LEN],
    wrapped_dek: &[u8],
    body_nonce: &[u8; NONCE_LEN],
    body_ciphertext: &[u8],
) -> Result<Vec<u8>, VaultError> {
    let key_ref_bytes = master_key_ref.as_bytes();
    let key_ref_len =
        u16::try_from(key_ref_bytes.len()).map_err(|_| VaultError::MalformedEnvelope)?;
    let mut out = Vec::with_capacity(
        V2_FIXED_PREFIX_LEN
            + key_ref_bytes.len()
            + NONCE_LEN
            + wrapped_dek.len()
            + NONCE_LEN
            + body_ciphertext.len(),
    );
    out.push(MODEL_ENVELOPE_VERSION_V2);
    out.extend_from_slice(&body_generation.to_be_bytes());
    out.extend_from_slice(&wrap_generation.to_be_bytes());
    out.extend_from_slice(&key_ref_len.to_be_bytes());
    out.extend_from_slice(key_ref_bytes);
    out.extend_from_slice(wrap_nonce);
    out.extend_from_slice(wrapped_dek);
    out.extend_from_slice(body_nonce);
    out.extend_from_slice(body_ciphertext);
    Ok(out)
}

// ---------------------------------------------------------------------------
// Seal, Open, and Wrap-only Rewrap (v2)
// ---------------------------------------------------------------------------

/// Seal a model credential plaintext into a row-bound v2 envelope using OS entropy.
pub fn seal_v2(
    plaintext: &str,
    binding: &ModelVaultBinding,
    master_key: &ModelVaultMasterKey,
) -> Result<SealedModelEnvelope, VaultError> {
    seal_v2_with_rng(plaintext, binding, master_key, &mut OsEntropy)
}

/// Seal a model credential plaintext into a row-bound v2 envelope using an
/// explicit [`EntropySource`].
pub fn seal_v2_with_rng(
    plaintext: &str,
    binding: &ModelVaultBinding,
    master_key: &ModelVaultMasterKey,
    rng: &mut impl EntropySource,
) -> Result<SealedModelEnvelope, VaultError> {
    let trimmed = plaintext.trim();
    if trimmed.is_empty() {
        return Err(VaultError::EmptyPlaintext);
    }
    let body_aad = build_body_aad(binding)?;
    let wrap_aad = build_wrap_aad(
        binding,
        master_key.wrap_generation(),
        master_key.master_key_ref(),
    )?;

    let mut dek = DataEncryptionKey([0u8; DEK_LEN]);
    rng.fill_bytes(&mut dek.0)?;
    if dek.0.iter().all(|&b| b == 0) {
        return Err(VaultError::RngFailed);
    }

    let mut body_nonce = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut body_nonce)?;
    if body_nonce.iter().all(|&b| b == 0) {
        return Err(VaultError::RngFailed);
    }

    let mut wrap_nonce = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut wrap_nonce)?;
    if wrap_nonce.iter().all(|&b| b == 0) || wrap_nonce == body_nonce {
        return Err(VaultError::RngFailed);
    }

    let body_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&dek.0));
    let body_ciphertext = body_cipher
        .encrypt(
            Nonce::from_slice(&body_nonce),
            Payload {
                msg: trimmed.as_bytes(),
                aad: &body_aad,
            },
        )
        .map_err(|_| VaultError::MalformedEnvelope)?;

    let kek = master_key.derive_kek();
    let wrap_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&kek.0));
    let wrapped_dek = wrap_cipher
        .encrypt(
            Nonce::from_slice(&wrap_nonce),
            Payload {
                msg: &dek.0,
                aad: &wrap_aad,
            },
        )
        .map_err(|_| VaultError::MalformedEnvelope)?;
    if wrapped_dek.len() != WRAPPED_DEK_LEN {
        return Err(VaultError::MalformedEnvelope);
    }

    let body_gen_i32 =
        i32::try_from(binding.body_generation).map_err(|_| VaultError::UnknownGeneration)?;
    let wrap_gen_i32 =
        i32::try_from(master_key.wrap_generation()).map_err(|_| VaultError::UnknownGeneration)?;

    let bytes = encode_v2_envelope(
        binding.body_generation,
        master_key.wrap_generation(),
        master_key.master_key_ref(),
        &wrap_nonce,
        &wrapped_dek,
        &body_nonce,
        &body_ciphertext,
    )?;

    Ok(SealedModelEnvelope {
        bytes,
        format: MODEL_ENVELOPE_FORMAT_V2,
        body_generation: body_gen_i32,
        wrap_generation: wrap_gen_i32,
        master_key_ref: master_key.master_key_ref().to_string(),
    })
}

/// Open a v2 envelope against an authoritative ledger binding and key ring.
pub fn open_v2(
    sealed: &[u8],
    expected_binding: &ModelVaultBinding,
    key_ring: &ModelVaultKeyRing,
    max_body_generation: Option<u32>,
) -> Result<OpenedModelSecret, VaultError> {
    expected_binding.validate()?;
    let parsed = parse_v2_envelope(sealed)?;
    if parsed.header.body_generation != expected_binding.body_generation {
        return Err(VaultError::UnknownGeneration);
    }
    if max_body_generation.is_some_and(|max| parsed.header.body_generation > max) {
        return Err(VaultError::UnknownGeneration);
    }
    let Some(master_key) =
        key_ring.find(&parsed.header.master_key_ref, parsed.header.wrap_generation)
    else {
        return Err(VaultError::UnknownGeneration);
    };

    let body_aad = build_body_aad(expected_binding)?;
    let wrap_aad = build_wrap_aad(
        expected_binding,
        parsed.header.wrap_generation,
        &parsed.header.master_key_ref,
    )?;

    let kek = master_key.derive_kek();
    let wrap_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&kek.0));
    let mut unwrapped = wrap_cipher
        .decrypt(
            Nonce::from_slice(parsed.wrap_nonce),
            Payload {
                msg: parsed.wrapped_dek,
                aad: &wrap_aad,
            },
        )
        .map_err(|_| VaultError::AuthenticationFailed)?;
    if unwrapped.len() != DEK_LEN {
        scrub_bytes(&mut unwrapped);
        return Err(VaultError::MalformedEnvelope);
    }
    let mut dek = DataEncryptionKey([0u8; DEK_LEN]);
    dek.0.copy_from_slice(&unwrapped);
    scrub_bytes(&mut unwrapped);

    let body_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&dek.0));
    let mut plaintext_bytes = body_cipher
        .decrypt(
            Nonce::from_slice(parsed.body_nonce),
            Payload {
                msg: parsed.body_ciphertext,
                aad: &body_aad,
            },
        )
        .map_err(|_| VaultError::AuthenticationFailed)?;
    if std::str::from_utf8(&plaintext_bytes).is_err() {
        scrub_bytes(&mut plaintext_bytes);
        return Err(VaultError::InvalidUtf8);
    }

    Ok(OpenedModelSecret {
        plaintext: SecretBytes(plaintext_bytes),
        format: MODEL_ENVELOPE_FORMAT_V2,
        body_generation: Some(parsed.header.body_generation),
        wrap_generation: Some(parsed.header.wrap_generation),
        master_key_ref: Some(parsed.header.master_key_ref),
    })
}

/// Re-wrap only the DEK under a new master key / wrap generation while keeping
/// the existing body ciphertext and body nonce untouched (ADR-0228 D4).
pub fn rewrap_v2_with_rng(
    sealed: &[u8],
    binding: &ModelVaultBinding,
    old_key_ring: &ModelVaultKeyRing,
    new_master_key: &ModelVaultMasterKey,
    rng: &mut impl EntropySource,
) -> Result<SealedModelEnvelope, VaultError> {
    binding.validate()?;
    let parsed = parse_v2_envelope(sealed)?;
    if parsed.header.body_generation != binding.body_generation {
        return Err(VaultError::UnknownGeneration);
    }
    let Some(old_master_key) =
        old_key_ring.find(&parsed.header.master_key_ref, parsed.header.wrap_generation)
    else {
        return Err(VaultError::UnknownGeneration);
    };

    let old_wrap_aad = build_wrap_aad(
        binding,
        parsed.header.wrap_generation,
        &parsed.header.master_key_ref,
    )?;
    let old_kek = old_master_key.derive_kek();
    let old_wrap_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&old_kek.0));
    let mut unwrapped = old_wrap_cipher
        .decrypt(
            Nonce::from_slice(parsed.wrap_nonce),
            Payload {
                msg: parsed.wrapped_dek,
                aad: &old_wrap_aad,
            },
        )
        .map_err(|_| VaultError::AuthenticationFailed)?;
    if unwrapped.len() != DEK_LEN {
        scrub_bytes(&mut unwrapped);
        return Err(VaultError::MalformedEnvelope);
    }
    let mut dek = DataEncryptionKey([0u8; DEK_LEN]);
    dek.0.copy_from_slice(&unwrapped);
    scrub_bytes(&mut unwrapped);

    let mut new_wrap_nonce = [0u8; NONCE_LEN];
    rng.fill_bytes(&mut new_wrap_nonce)?;
    if new_wrap_nonce.iter().all(|&b| b == 0)
        || &new_wrap_nonce == parsed.body_nonce
        || &new_wrap_nonce == parsed.wrap_nonce
    {
        return Err(VaultError::RngFailed);
    }

    let new_wrap_aad = build_wrap_aad(
        binding,
        new_master_key.wrap_generation(),
        new_master_key.master_key_ref(),
    )?;
    let new_kek = new_master_key.derive_kek();
    let new_wrap_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&new_kek.0));
    let new_wrapped_dek = new_wrap_cipher
        .encrypt(
            Nonce::from_slice(&new_wrap_nonce),
            Payload {
                msg: &dek.0,
                aad: &new_wrap_aad,
            },
        )
        .map_err(|_| VaultError::MalformedEnvelope)?;

    let body_gen_i32 =
        i32::try_from(parsed.header.body_generation).map_err(|_| VaultError::UnknownGeneration)?;
    let wrap_gen_i32 = i32::try_from(new_master_key.wrap_generation())
        .map_err(|_| VaultError::UnknownGeneration)?;

    let bytes = encode_v2_envelope(
        parsed.header.body_generation,
        new_master_key.wrap_generation(),
        new_master_key.master_key_ref(),
        &new_wrap_nonce,
        &new_wrapped_dek,
        parsed.body_nonce,
        parsed.body_ciphertext,
    )?;

    Ok(SealedModelEnvelope {
        bytes,
        format: MODEL_ENVELOPE_FORMAT_V2,
        body_generation: body_gen_i32,
        wrap_generation: wrap_gen_i32,
        master_key_ref: new_master_key.master_key_ref().to_string(),
    })
}

// ---------------------------------------------------------------------------
// Dual-format reader (legacy v1 ONLY for confirmed unmigrated rows; fail-closed otherwise)
// ---------------------------------------------------------------------------

/// Ledger-side binding inputs supplied by the caller when opening a stored row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct StoredRowBindingInput<'a> {
    pub purpose: ModelCredentialPurpose,
    pub credential_row_id: Uuid,
    pub provider: Option<&'a str>,
    pub allowed_destination: &'a str,
    pub scope: ModelCredentialScope,
}

/// Shared fail-closed rule when `PROVIDER_LINK_MASTER_KEY` is absent on a
/// reader path that otherwise allows legacy env fallback (`expression_photo`
/// and `momo-agent-worker::resolve_transport`, ADR-0228 D4 / #6476).
///
/// * Confirmed unmigrated legacy v1 row (`envelope_format == 1`, v2 columns
///   `NULL`, and legacy ciphertext version byte `0x01`) -> `Ok(())` (env fallback
///   stays backward-compatible).
/// * Any non-unmigrated row (v2, unknown format, partial v2 metadata) or a
///   format-1 row whose leading ciphertext byte is not `0x01` ->
///   `Err(VaultError::MissingMasterKey)` / `Err(VaultError::UnknownFormat(_))`
///   so the caller MUST close instead of falling back to the environment key.
pub fn check_absent_master_key(
    columns: &ModelEnvelopeColumns,
    legacy_ciphertext: &[u8],
) -> Result<(), VaultError> {
    check_absent_master_key_with_policy(columns, legacy_ciphertext, true)
}

/// Absent-master check respecting `legacy_read_enabled` (ADR-0228 D4 금2):
/// once legacy reads are closed, even confirmed-unmigrated format-1 rows close
/// with [`VaultError::LegacyReadClosed`] instead of falling back to env keys.
pub fn check_absent_master_key_with_policy(
    columns: &ModelEnvelopeColumns,
    legacy_ciphertext: &[u8],
    legacy_read_enabled: bool,
) -> Result<(), VaultError> {
    if !legacy_read_enabled {
        return Err(VaultError::LegacyReadClosed);
    }
    if !columns.is_confirmed_unmigrated() {
        return Err(VaultError::MissingMasterKey);
    }
    if let Some(&version_byte) = legacy_ciphertext.first() {
        if version_byte != SEALED_BOX_VERSION {
            return Err(VaultError::UnknownFormat(i16::from(version_byte)));
        }
    }
    Ok(())
}

/// Open a stored model credential row supporting both confirmed-unmigrated
/// legacy v1 rows and row-bound v2 envelopes.
///
/// Security invariant (ADR-0228 D4 / #6456 Acceptance #3):
/// * ONLY rows where [`ModelEnvelopeColumns::is_confirmed_unmigrated`] holds
///   and `legacy_ciphertext[0] == 0x01` are opened as legacy v1.
/// * Any non-unmigrated row (format != 1, or `sealed_envelope` / v2 metadata
///   present) NEVER touches `legacy_ciphertext` ("옛 열"), even if the v2
///   envelope fails authentication, carries an unknown format, or carries an
///   unknown generation.
pub fn open_stored_model_secret(
    columns: &ModelEnvelopeColumns,
    legacy_ciphertext: &[u8],
    binding_input: &StoredRowBindingInput<'_>,
    reader: &ModelVaultReader,
) -> Result<OpenedModelSecret, ModelOpenError> {
    if columns.is_confirmed_unmigrated() {
        if !reader.legacy_read_enabled {
            return Err(ModelOpenError::VaultClosed(VaultError::LegacyReadClosed));
        }
        let Some(&version_byte) = legacy_ciphertext.first() else {
            return Err(ModelOpenError::LegacyUnreadable(
                CryptoError::MalformedCiphertext,
            ));
        };
        if version_byte != SEALED_BOX_VERSION {
            return Err(ModelOpenError::VaultClosed(VaultError::UnknownFormat(
                i16::from(version_byte),
            )));
        }
        let master = reader
            .legacy_master_key_str()
            .map_err(ModelOpenError::VaultClosed)?;
        let plaintext =
            open_bearer(legacy_ciphertext, master).map_err(ModelOpenError::LegacyUnreadable)?;
        return Ok(OpenedModelSecret {
            plaintext: SecretBytes::from_str(&plaintext),
            format: MODEL_ENVELOPE_FORMAT_LEGACY,
            body_generation: None,
            wrap_generation: None,
            master_key_ref: None,
        });
    }

    // From this line onward `legacy_ciphertext` is never inspected or decrypted.
    if columns.envelope_format == MODEL_ENVELOPE_FORMAT_LEGACY {
        return Err(ModelOpenError::VaultClosed(VaultError::MalformedEnvelope));
    }
    if columns.envelope_format != MODEL_ENVELOPE_FORMAT_V2 {
        return Err(ModelOpenError::VaultClosed(VaultError::UnknownFormat(
            columns.envelope_format,
        )));
    }
    let Some(sealed_bytes) = columns.sealed_envelope.as_deref() else {
        return Err(ModelOpenError::VaultClosed(VaultError::MalformedEnvelope));
    };
    let header = parse_v2_header(sealed_bytes).map_err(ModelOpenError::VaultClosed)?;

    let expected_body_gen = columns
        .body_generation
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .ok_or(ModelOpenError::VaultClosed(VaultError::UnknownGeneration))?;
    let expected_wrap_gen = columns
        .wrap_generation
        .and_then(|v| u32::try_from(v).ok())
        .filter(|&v| v >= 1)
        .ok_or(ModelOpenError::VaultClosed(VaultError::UnknownGeneration))?;
    let expected_key_ref = columns
        .master_key_ref
        .as_deref()
        .ok_or(ModelOpenError::VaultClosed(VaultError::MetadataMismatch))?;

    if header.body_generation != expected_body_gen || header.wrap_generation != expected_wrap_gen {
        return Err(ModelOpenError::VaultClosed(VaultError::UnknownGeneration));
    }
    if header.master_key_ref != expected_key_ref {
        return Err(ModelOpenError::VaultClosed(VaultError::MetadataMismatch));
    }

    let installation_id = reader
        .installation_id
        .as_deref()
        .ok_or(ModelOpenError::VaultClosed(VaultError::InvalidBinding(
            "installation_id",
        )))?;
    let provider =
        binding_input
            .provider
            .ok_or(ModelOpenError::VaultClosed(VaultError::InvalidBinding(
                "provider",
            )))?;

    let binding = ModelVaultBinding {
        installation_id: installation_id.to_string(),
        purpose: binding_input.purpose,
        credential_row_id: binding_input.credential_row_id,
        provider: provider.to_string(),
        allowed_destination: binding_input.allowed_destination.to_string(),
        envelope_format: MODEL_ENVELOPE_VERSION_V2,
        body_generation: expected_body_gen,
        scope: binding_input.scope,
    };

    open_v2(
        sealed_bytes,
        &binding,
        &reader.key_ring,
        reader.max_body_generation,
    )
    .map_err(ModelOpenError::VaultClosed)
}

// ---------------------------------------------------------------------------
// Legacy row inventory & quarantine (ADR-0228 D4 「옛 봉투」 1, Acceptance #6 & #7)
// ---------------------------------------------------------------------------

/// Which table holds a row examined by the legacy inventory.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyRowTable {
    ProviderLink,
    ProviderLinkChain,
    PersonalProviderLink,
}

/// Classification bucket for one model credential row.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum LegacyRowCategory {
    Primary,
    EnabledFallback,
    DisabledFallback,
    ActivePersonal,
    RevokedPersonal,
    UnknownFormat,
    MigratedV2,
}

/// Ownership scope recorded for a row in inventory output.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(tag = "scope", rename_all = "snake_case")]
pub enum LegacyOwnerScope {
    Installation,
    Personal {
        workspace_id: Uuid,
        owner_member_id: Uuid,
    },
}

/// Why a row could not be verified against the ledger and must be quarantined for re-issue.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum QuarantineReason {
    UnknownEnvelopeFormat,
    OwnerLedgerMismatch,
    DestinationLedgerMismatch,
}

/// Non-secret record of a row placed in the quarantine (re-issue) list.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct QuarantinedLegacyRow {
    pub source_table: LegacyRowTable,
    pub row_id: Uuid,
    pub category: LegacyRowCategory,
    pub owner_scope: LegacyOwnerScope,
    pub endpoint_label: String,
    pub reasons: Vec<QuarantineReason>,
    pub reissue_required: bool,
}

/// Per-category row counts returned by the legacy inventory (0 decryptions).
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyInventoryCounts {
    pub primary: usize,
    pub enabled_fallback: usize,
    pub disabled_fallback: usize,
    pub active_personal: usize,
    pub revoked: usize,
    pub unknown_format: usize,
    pub migrated_v2: usize,
}

/// Complete non-secret result of legacy row inventory and ledger reconciliation.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelVaultLegacyInventory {
    pub counts: LegacyInventoryCounts,
    pub quarantine: Vec<QuarantinedLegacyRow>,
    /// Legacy primary + fallback rows that stay installation-owned.
    pub installation_owned_team_rows: usize,
    /// Number of legacy primary/fallback rows auto-registered as workspace team keys (always 0).
    pub auto_registered_workspace_team_keys: usize,
}

/// Why legacy format-1 reads cannot yet be retired (ADR-0228 D4 금2).
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LegacyCutoffBlocked {
    /// Active legacy rows remain that are not in the approved quarantine list.
    UnapprovedLegacyRemaining { remaining: usize },
    /// Quarantined rows do not exactly match the approved quarantine list.
    QuarantineListMismatch {
        unapproved: Vec<(LegacyRowTable, Uuid)>,
        missing_from_inventory: Vec<(LegacyRowTable, Uuid)>,
    },
}

impl ModelVaultLegacyInventory {
    /// Active (non-revoked) legacy format-1 rows still awaiting reseal or quarantine approval.
    pub fn remaining_active_legacy_count(&self) -> usize {
        self.counts.primary
            + self.counts.enabled_fallback
            + self.counts.disabled_fallback
            + self.counts.active_personal
    }

    /// Installation-level team legacy format-1 rows (primary + enabled/disabled backups),
    /// matching `installation.envelope_formats.legacyV1` in `routes/vault_status.rs`.
    pub fn remaining_team_legacy_count(&self) -> usize {
        self.counts.primary + self.counts.enabled_fallback + self.counts.disabled_fallback
    }

    /// Verify that legacy format-1 reads may be closed: active legacy remaining is 0
    /// OR strictly equals the approved quarantine list, and every quarantined row
    /// (including unknown format) is explicitly approved (ADR-0228 D4 금2).
    pub fn check_legacy_cutoff_ready(
        &self,
        approved_quarantine: &[(LegacyRowTable, Uuid)],
    ) -> Result<(), LegacyCutoffBlocked> {
        use std::collections::BTreeSet;
        let actual_q: BTreeSet<(LegacyRowTable, Uuid)> = self
            .quarantine
            .iter()
            .map(|q| (q.source_table, q.row_id))
            .collect();
        let approved_q: BTreeSet<(LegacyRowTable, Uuid)> =
            approved_quarantine.iter().copied().collect();
        if actual_q != approved_q {
            return Err(LegacyCutoffBlocked::QuarantineListMismatch {
                unapproved: actual_q.difference(&approved_q).copied().collect(),
                missing_from_inventory: approved_q.difference(&actual_q).copied().collect(),
            });
        }
        let quarantined_active_legacy = self
            .quarantine
            .iter()
            .filter(|q| {
                matches!(
                    q.category,
                    LegacyRowCategory::Primary
                        | LegacyRowCategory::EnabledFallback
                        | LegacyRowCategory::DisabledFallback
                        | LegacyRowCategory::ActivePersonal
                )
            })
            .count();
        let unapproved_remaining = self
            .remaining_active_legacy_count()
            .saturating_sub(quarantined_active_legacy);
        if unapproved_remaining > 0 {
            return Err(LegacyCutoffBlocked::UnapprovedLegacyRemaining {
                remaining: unapproved_remaining,
            });
        }
        Ok(())
    }
}

/// Input projection of one ledger row for [`inventory_model_vault_rows`].
///
/// Carries ONLY non-secret metadata and the leading version byte / v2 header
/// bytes — never plaintext secrets.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyInventoryRow {
    pub source_table: LegacyRowTable,
    pub row_id: Uuid,
    pub owner_scope: LegacyOwnerScope,
    /// Authoritative ledger check: for `Personal`, the member exists in the same
    /// workspace as `kind = 'human'` (and for active keys, `status = 'active'`,
    /// `deleted_at IS NULL`, non-guest active membership). For `Installation`,
    /// always true unless corrupted into a non-installation scope.
    pub owner_ledger_valid: bool,
    pub base_url: String,
    /// Optional ledger destination reference (e.g. `provider_default_ai` or
    /// `agent_provider_pin` redacted endpoint label) to cross-check against `base_url`.
    pub expected_ledger_endpoint_label: Option<String>,
    /// For `ProviderLink` / `ProviderLinkChain`: stored `mode` column.
    pub mode: Option<String>,
    /// For `ProviderLinkChain`: stored `enabled` column.
    pub enabled: Option<bool>,
    /// For `PersonalProviderLink`: stored `format` column (`"openai"` / `"anthropic"`).
    pub personal_format: Option<String>,
    /// For `PersonalProviderLink`: whether `revoked_at IS NOT NULL`.
    pub revoked: bool,
    /// Leading byte of legacy `bearer_ciphertext` when non-empty.
    pub legacy_version_byte: Option<u8>,
    pub envelope: ModelEnvelopeColumns,
}

/// Classify legacy/migrated model key rows and reconcile owner & destination
/// against the ledger with **zero** decryption and **zero** DB writes.
pub fn inventory_model_vault_rows(
    rows: &[LegacyInventoryRow],
    environment: &str,
    allow_local_loopback: bool,
    egress: &EgressPolicy,
) -> ModelVaultLegacyInventory {
    let mut report = ModelVaultLegacyInventory::default();

    for row in rows {
        let mut reasons = Vec::new();

        // 1. Classify envelope format without decrypting.
        let is_legacy_v1 = row.envelope.is_confirmed_unmigrated()
            && row.legacy_version_byte == Some(SEALED_BOX_VERSION);
        let is_valid_v2 = is_consistent_v2_metadata(&row.envelope);

        let category = if is_legacy_v1 {
            match row.source_table {
                LegacyRowTable::ProviderLink => {
                    report.counts.primary += 1;
                    report.installation_owned_team_rows += 1;
                    LegacyRowCategory::Primary
                }
                LegacyRowTable::ProviderLinkChain => {
                    report.installation_owned_team_rows += 1;
                    if row.enabled.unwrap_or(false) {
                        report.counts.enabled_fallback += 1;
                        LegacyRowCategory::EnabledFallback
                    } else {
                        report.counts.disabled_fallback += 1;
                        LegacyRowCategory::DisabledFallback
                    }
                }
                LegacyRowTable::PersonalProviderLink => {
                    if row.revoked {
                        report.counts.revoked += 1;
                        LegacyRowCategory::RevokedPersonal
                    } else {
                        report.counts.active_personal += 1;
                        LegacyRowCategory::ActivePersonal
                    }
                }
            }
        } else if is_valid_v2 {
            report.counts.migrated_v2 += 1;
            if matches!(
                row.source_table,
                LegacyRowTable::ProviderLink | LegacyRowTable::ProviderLinkChain
            ) {
                report.installation_owned_team_rows += 1;
            }
            LegacyRowCategory::MigratedV2
        } else {
            report.counts.unknown_format += 1;
            reasons.push(QuarantineReason::UnknownEnvelopeFormat);
            LegacyRowCategory::UnknownFormat
        };

        // 2. Owner reconciliation against ledger.
        let owner_scope_valid = match (row.source_table, row.owner_scope) {
            (
                LegacyRowTable::ProviderLink | LegacyRowTable::ProviderLinkChain,
                LegacyOwnerScope::Installation,
            ) => row.owner_ledger_valid,
            (
                LegacyRowTable::PersonalProviderLink,
                LegacyOwnerScope::Personal {
                    workspace_id,
                    owner_member_id,
                },
            ) => !workspace_id.is_nil() && !owner_member_id.is_nil() && row.owner_ledger_valid,
            _ => false,
        };
        if !owner_scope_valid {
            reasons.push(QuarantineReason::OwnerLedgerMismatch);
        }

        // 3. Destination reconciliation against allowed destination rules & ledger refs.
        let dest_valid = destination_reconciles(row, environment, allow_local_loopback, egress);
        if !dest_valid {
            reasons.push(QuarantineReason::DestinationLedgerMismatch);
        }

        if !reasons.is_empty() {
            report.quarantine.push(QuarantinedLegacyRow {
                source_table: row.source_table,
                row_id: row.row_id,
                category,
                owner_scope: row.owner_scope,
                endpoint_label: redacted_endpoint_label(&row.base_url),
                reasons,
                reissue_required: true,
            });
        }
    }

    report
}

fn is_consistent_v2_metadata(columns: &ModelEnvelopeColumns) -> bool {
    if columns.envelope_format != MODEL_ENVELOPE_FORMAT_V2 {
        return false;
    }
    let Some(sealed) = columns.sealed_envelope.as_deref() else {
        return false;
    };
    let Ok(header) = parse_v2_header(sealed) else {
        return false;
    };
    let body_ok = columns
        .body_generation
        .and_then(|v| u32::try_from(v).ok())
        .is_some_and(|v| v >= 1 && v == header.body_generation);
    let wrap_ok = columns
        .wrap_generation
        .and_then(|v| u32::try_from(v).ok())
        .is_some_and(|v| v >= 1 && v == header.wrap_generation);
    let ref_ok = columns
        .master_key_ref
        .as_deref()
        .is_some_and(|r| r == header.master_key_ref);
    body_ok && wrap_ok && ref_ok
}

fn destination_reconciles(
    row: &LegacyInventoryRow,
    environment: &str,
    allow_local_loopback: bool,
    egress: &EgressPolicy,
) -> bool {
    let Ok(normalized) =
        validated_existing_base_url(&row.base_url, environment, allow_local_loopback)
    else {
        return false;
    };
    if normalized != row.base_url {
        return false;
    }
    if let Some(expected_label) = row.expected_ledger_endpoint_label.as_deref() {
        if redacted_endpoint_label(&row.base_url) != expected_label {
            return false;
        }
    }
    match row.source_table {
        LegacyRowTable::ProviderLink | LegacyRowTable::ProviderLinkChain => {
            let Some(mode) = row.mode.as_deref() else {
                return false;
            };
            ProviderMode::from_label(mode).is_some()
        }
        LegacyRowTable::PersonalProviderLink => {
            let format_ok = matches!(
                row.personal_format.as_deref(),
                Some("openai") | Some("anthropic")
            );
            let host_ok = url_host(&row.base_url).is_some_and(|host| !egress.host_exempt(&host));
            format_ok && host_ok
        }
    }
}

type LinkInventorySqlRow = (
    Uuid,
    String,
    String,
    Option<i16>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    Option<String>,
);

type ChainInventorySqlRow = (
    Uuid,
    String,
    String,
    bool,
    Option<i16>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
    Option<String>,
);

type PersonalInventorySqlRow = (
    Uuid,
    Uuid,
    Uuid,
    String,
    String,
    bool,
    bool,
    Option<i16>,
    i16,
    Option<i32>,
    Option<i32>,
    Option<String>,
    Option<Vec<u8>>,
);

/// Verify that the database connection running legacy inventory is the
/// designated non-superuser `BYPASSRLS` operational role ([`MODEL_VAULT_INVENTORY_ROLE`]).
///
/// Ordinary `NOBYPASSRLS` roles (such as `momo_app`) would silently see 0 rows
/// across `provider_link`, `provider_link_chain`, and `personal_provider_link`
/// under `FORCE ROW LEVEL SECURITY` and undercount; unrelated runtime roles and
/// superusers are also rejected so inventory always runs under the designated
/// operational role (#6476).
pub fn validate_inventory_role(
    role_name: &str,
    rolsuper: bool,
    rolbypassrls: bool,
) -> Result<(), VaultError> {
    if role_name == MODEL_VAULT_INVENTORY_ROLE && !rolsuper && rolbypassrls {
        Ok(())
    } else {
        Err(VaultError::UnauthorizedInventoryRole)
    }
}

/// Read and reconcile every model credential row across `provider_link`,
/// `provider_link_chain`, and `personal_provider_link` from PostgreSQL without
/// decrypting any secret or modifying any row.
///
/// Enforces at entry that `current_user` is [`MODEL_VAULT_INVENTORY_ROLE`]
/// (`momo_worker`, `NOSUPERUSER BYPASSRLS`), refusing ordinary roles such as
/// `momo_app` so RLS never causes a silent undercount (#6476).
pub async fn collect_model_vault_legacy_inventory(
    conn: &mut PgConnection,
    environment: &str,
    allow_local_loopback: bool,
    egress: &EgressPolicy,
) -> Result<ModelVaultLegacyInventory, DbError> {
    let (role_name, rolsuper, rolbypassrls): (String, bool, bool) = sqlx::query_as(
        "SELECT current_user::text, rolsuper, rolbypassrls \
           FROM pg_roles \
          WHERE rolname = current_user",
    )
    .fetch_one(&mut *conn)
    .await?;
    if let Err(err) = validate_inventory_role(&role_name, rolsuper, rolbypassrls) {
        return Err(DbError::from(sqlx::Error::Protocol(format!(
            "{err} (expected {MODEL_VAULT_INVENTORY_ROLE} with BYPASSRLS and NOSUPERUSER)"
        ))));
    }

    let mut rows = Vec::new();

    // 1. Primary (`provider_link`, installation-owned) + cross-check `provider_default_ai` pos 0.
    let primary_rows: Vec<LinkInventorySqlRow> = sqlx::query_as(
        "SELECT l.credential_id, \
                l.base_url, \
                l.mode, \
                CASE WHEN l.bearer_ciphertext IS NOT NULL AND octet_length(l.bearer_ciphertext) > 0 \
                     THEN get_byte(l.bearer_ciphertext, 0)::smallint \
                     ELSE NULL END, \
                l.envelope_format, \
                l.envelope_body_generation, \
                l.envelope_wrap_generation, \
                l.envelope_master_key_ref, \
                l.sealed_envelope, \
                (SELECT d.link_endpoint_label \
                   FROM provider_default_ai d \
                  WHERE d.link_position = 0 \
                  ORDER BY d.role ASC \
                  LIMIT 1) \
           FROM provider_link l \
          WHERE l.id = true",
    )
    .fetch_all(&mut *conn)
    .await?;

    for (
        row_id,
        base_url,
        mode,
        legacy_byte,
        envelope_format,
        body_generation,
        wrap_generation,
        master_key_ref,
        sealed_envelope,
        expected_label,
    ) in primary_rows
    {
        rows.push(LegacyInventoryRow {
            source_table: LegacyRowTable::ProviderLink,
            row_id,
            owner_scope: LegacyOwnerScope::Installation,
            owner_ledger_valid: true,
            base_url,
            expected_ledger_endpoint_label: expected_label,
            mode: Some(mode),
            enabled: Some(true),
            personal_format: None,
            revoked: false,
            legacy_version_byte: legacy_byte.and_then(|v| u8::try_from(v).ok()),
            envelope: ModelEnvelopeColumns {
                envelope_format,
                body_generation,
                wrap_generation,
                master_key_ref,
                sealed_envelope,
            },
        });
    }

    // 2. Fallback hops (`provider_link_chain`, installation-owned) + cross-check `provider_default_ai`.
    let chain_rows: Vec<ChainInventorySqlRow> = sqlx::query_as(
        "SELECT c.id, \
                c.base_url, \
                c.mode, \
                c.enabled, \
                CASE WHEN c.bearer_ciphertext IS NOT NULL AND octet_length(c.bearer_ciphertext) > 0 \
                     THEN get_byte(c.bearer_ciphertext, 0)::smallint \
                     ELSE NULL END, \
                c.envelope_format, \
                c.envelope_body_generation, \
                c.envelope_wrap_generation, \
                c.envelope_master_key_ref, \
                c.sealed_envelope, \
                (SELECT d.link_endpoint_label \
                   FROM provider_default_ai d \
                  WHERE d.link_position = c.position \
                  ORDER BY d.role ASC \
                  LIMIT 1) \
           FROM provider_link_chain c \
          ORDER BY c.position ASC",
    )
    .fetch_all(&mut *conn)
    .await?;

    for (
        row_id,
        base_url,
        mode,
        enabled,
        legacy_byte,
        envelope_format,
        body_generation,
        wrap_generation,
        master_key_ref,
        sealed_envelope,
        expected_label,
    ) in chain_rows
    {
        rows.push(LegacyInventoryRow {
            source_table: LegacyRowTable::ProviderLinkChain,
            row_id,
            owner_scope: LegacyOwnerScope::Installation,
            owner_ledger_valid: true,
            base_url,
            expected_ledger_endpoint_label: expected_label,
            mode: Some(mode),
            enabled: Some(enabled),
            personal_format: None,
            revoked: false,
            legacy_version_byte: legacy_byte.and_then(|v| u8::try_from(v).ok()),
            envelope: ModelEnvelopeColumns {
                envelope_format,
                body_generation,
                wrap_generation,
                master_key_ref,
                sealed_envelope,
            },
        });
    }

    // 3. Legacy personal assigned keys (`personal_provider_link`, workspace + human owner).
    let personal_rows: Vec<PersonalInventorySqlRow> = sqlx::query_as(
        "SELECT p.id, \
                p.workspace_id, \
                p.owner_member_id, \
                p.format, \
                p.base_url, \
                (p.revoked_at IS NOT NULL) AS revoked, \
                CASE \
                  WHEN p.revoked_at IS NULL THEN EXISTS ( \
                    SELECT 1 \
                      FROM member m \
                      JOIN workspace_membership wm \
                        ON wm.workspace_id = m.workspace_id \
                       AND wm.member_id = m.id \
                     WHERE m.id = p.owner_member_id \
                       AND m.workspace_id = p.workspace_id \
                       AND m.kind = 'human' \
                       AND m.status = 'active' \
                       AND m.deleted_at IS NULL \
                       AND wm.role <> 'guest' \
                  ) \
                  ELSE EXISTS ( \
                    SELECT 1 \
                      FROM member m \
                     WHERE m.id = p.owner_member_id \
                       AND m.workspace_id = p.workspace_id \
                       AND m.kind = 'human' \
                  ) \
                END AS owner_ledger_valid, \
                CASE WHEN p.bearer_ciphertext IS NOT NULL AND octet_length(p.bearer_ciphertext) > 0 \
                     THEN get_byte(p.bearer_ciphertext, 0)::smallint \
                     ELSE NULL END, \
                p.envelope_format, \
                p.envelope_body_generation, \
                p.envelope_wrap_generation, \
                p.envelope_master_key_ref, \
                p.sealed_envelope \
           FROM personal_provider_link p \
          ORDER BY p.issued_at ASC, p.id ASC",
    )
    .fetch_all(&mut *conn)
    .await?;

    for (
        row_id,
        workspace_id,
        owner_member_id,
        personal_format,
        base_url,
        revoked,
        owner_ledger_valid,
        legacy_byte,
        envelope_format,
        body_generation,
        wrap_generation,
        master_key_ref,
        sealed_envelope,
    ) in personal_rows
    {
        rows.push(LegacyInventoryRow {
            source_table: LegacyRowTable::PersonalProviderLink,
            row_id,
            owner_scope: LegacyOwnerScope::Personal {
                workspace_id,
                owner_member_id,
            },
            owner_ledger_valid,
            base_url,
            expected_ledger_endpoint_label: None,
            mode: None,
            enabled: None,
            personal_format: Some(personal_format),
            revoked,
            legacy_version_byte: legacy_byte.and_then(|v| u8::try_from(v).ok()),
            envelope: ModelEnvelopeColumns {
                envelope_format,
                body_generation,
                wrap_generation,
                master_key_ref,
                sealed_envelope,
            },
        });
    }

    Ok(inventory_model_vault_rows(
        &rows,
        environment,
        allow_local_loopback,
        egress,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    use base64::Engine as _;

    use crate::crypto::seal_bearer;

    fn hex(bytes: &[u8]) -> String {
        bytes.iter().map(|b| format!("{b:02x}")).collect()
    }

    fn sample_personal_binding() -> ModelVaultBinding {
        ModelVaultBinding {
            installation_id: "inst-alpha-6456".to_string(),
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            credential_row_id: Uuid::from_u128(0x1111_2222_3333_4444_5555_6666_7777_8888),
            provider: "openai".to_string(),
            allowed_destination: "https://api.openai.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Personal {
                workspace_id: Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_0001),
                owner_member_id: Uuid::from_u128(0xbbbb_cccc_dddd_eeee_ffff_0000_0000_0002),
            },
        }
    }

    fn sample_team_binding(purpose: ModelCredentialPurpose) -> ModelVaultBinding {
        ModelVaultBinding {
            installation_id: "inst-alpha-6456".to_string(),
            purpose,
            credential_row_id: Uuid::from_u128(0x2222_3333_4444_5555_6666_7777_8888_9999),
            provider: "anthropic".to_string(),
            allowed_destination: "https://api.anthropic.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        }
    }

    fn master_key(key_ref: &str, wrap_gen: u32, secret: &str) -> ModelVaultMasterKey {
        ModelVaultMasterKey::new(key_ref, wrap_gen, secret).expect("valid master key")
    }

    /// Rewrite ONLY the unencrypted header fields of a sealed v2 envelope so that
    /// header-vs-ledger checks pass and ONLY AES-GCM AAD verification can reject
    /// the tampered value. If any field is removed from `build_body_aad` or
    /// `build_wrap_aad`, the corresponding mutation test immediately turns RED.
    fn rewrite_v2_header(
        sealed: &[u8],
        new_format: u8,
        new_body_gen: u32,
        new_wrap_gen: u32,
        new_key_ref: &str,
    ) -> Vec<u8> {
        let parsed = parse_v2_envelope(sealed).expect("valid v2 envelope");
        let mut out = Vec::new();
        out.push(new_format);
        out.extend_from_slice(&new_body_gen.to_be_bytes());
        out.extend_from_slice(&new_wrap_gen.to_be_bytes());
        out.extend_from_slice(&(new_key_ref.len() as u16).to_be_bytes());
        out.extend_from_slice(new_key_ref.as_bytes());
        out.extend_from_slice(parsed.wrap_nonce);
        out.extend_from_slice(parsed.wrapped_dek);
        out.extend_from_slice(parsed.body_nonce);
        out.extend_from_slice(parsed.body_ciphertext);
        out
    }

    #[test]
    fn hkdf_sha256_matches_rfc_5869_test_case_1_first_32_bytes() {
        let ikm = [0x0bu8; 22];
        let salt = [
            0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c,
        ];
        let info = [0xf0, 0xf1, 0xf2, 0xf3, 0xf4, 0xf5, 0xf6, 0xf7, 0xf8, 0xf9];
        let okm = hkdf_sha256_32(&salt, &ikm, &info);
        assert_eq!(
            hex(&okm),
            "3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf"
        );
    }

    #[test]
    fn config_switch_is_off_by_default_and_only_trimmed_true_enables_it() {
        let default_cfg = ModelVaultConfig::default();
        assert!(!default_cfg.new_envelope_write_enabled);
        assert_eq!(
            default_cfg.master_key_ref,
            DEFAULT_MODEL_VAULT_MASTER_KEY_REF
        );
        assert_eq!(
            default_cfg.wrap_generation,
            DEFAULT_MODEL_VAULT_WRAP_GENERATION
        );

        for raw in ["", "   ", "false", "1", "TRUE", "True", "yes", "on"] {
            let cfg = ModelVaultConfig::from_lookup(|k| {
                (k == MODEL_VAULT_NEW_ENVELOPE_WRITE_ENV).then(|| raw.to_string())
            })
            .expect("switch values never break vault config parsing");
            assert!(
                !cfg.new_envelope_write_enabled,
                "`{raw}` must not turn on new envelope writes"
            );
        }

        for raw in ["true", " true ", "\ttrue\n"] {
            let cfg = ModelVaultConfig::from_lookup(|k| {
                (k == MODEL_VAULT_NEW_ENVELOPE_WRITE_ENV).then(|| raw.to_string())
            })
            .expect("trimmed true parses cleanly");
            assert!(
                cfg.new_envelope_write_enabled,
                "`{raw}` must enable new envelope writes after trim"
            );
        }

        let enabled = ModelVaultConfig::from_lookup(|k| match k {
            MODEL_VAULT_NEW_ENVELOPE_WRITE_ENV => Some("true".to_string()),
            MOMO_INSTANCE_ID_ENV => Some("inst-6456".to_string()),
            MODEL_VAULT_MASTER_KEY_REF_ENV => Some("model-master-k2".to_string()),
            MODEL_VAULT_WRAP_GENERATION_ENV => Some("2".to_string()),
            _ => None,
        })
        .expect("valid explicit config");
        assert!(enabled.new_envelope_write_enabled);
        assert_eq!(enabled.installation_id.as_deref(), Some("inst-6456"));
        assert_eq!(enabled.master_key_ref, "model-master-k2");
        assert_eq!(enabled.wrap_generation, 2);
    }

    /// #6476 Acceptance #3: invalid `MODEL_VAULT_MASTER_KEY_REF`,
    /// `MODEL_VAULT_WRAP_GENERATION`, or `MOMO_INSTANCE_ID` MUST return an
    /// explicit error naming only the key (never silently falling back to defaults
    /// and never leaking the bad value).
    #[test]
    fn invalid_key_ref_wrap_generation_and_installation_id_fail_loudly_without_default_fallback() {
        // Positive controls: unset or empty string (e.g. compose `${VAR:-}`) keeps defaults.
        for empty in [None, Some("")] {
            let cfg = ModelVaultConfig::from_lookup(|_| empty.map(str::to_string))
                .expect("unset or empty string keeps defaults");
            assert_eq!(cfg, ModelVaultConfig::default());
        }

        // Positive controls: trimmed valid values and i32::MAX upper bound.
        let max_cfg = ModelVaultConfig::from_lookup(|k| match k {
            MOMO_INSTANCE_ID_ENV => Some("  inst-6476  ".to_string()),
            MODEL_VAULT_MASTER_KEY_REF_ENV => Some("  master-k3  ".to_string()),
            MODEL_VAULT_WRAP_GENERATION_ENV => Some(" 2147483647 ".to_string()),
            _ => None,
        })
        .expect("valid trimmed config");
        assert_eq!(max_cfg.installation_id.as_deref(), Some("inst-6476"));
        assert_eq!(max_cfg.master_key_ref, "master-k3");
        assert_eq!(max_cfg.wrap_generation, i32::MAX as u32);
        assert_eq!(max_cfg.validate(), Ok(()));

        // Negative controls: bad MODEL_VAULT_MASTER_KEY_REF never falls back to default.
        let oversized_ref = "r".repeat(MAX_MASTER_KEY_REF_BYTES + 1);
        let canary_ref = "CANARY_BAD_REF\n6476";
        for bad in [
            "   ",
            "\n",
            "\x00",
            "bad\nref",
            "bad\tref",
            "bad\rref",
            "bad\x00ref",
            canary_ref,
            oversized_ref.as_str(),
        ] {
            let err = ModelVaultConfig::from_lookup(|k| {
                (k == MODEL_VAULT_MASTER_KEY_REF_ENV).then(|| bad.to_string())
            })
            .expect_err("invalid MODEL_VAULT_MASTER_KEY_REF must fail");
            assert_eq!(
                err,
                ModelVaultConfigError::InvalidMasterKeyRef,
                "input={bad:?}"
            );
            let msg = err.to_string();
            assert!(msg.contains(MODEL_VAULT_MASTER_KEY_REF_ENV));
            assert!(!msg.contains("CANARY_BAD_REF"));
        }

        // Negative controls: bad MODEL_VAULT_WRAP_GENERATION never falls back to 1.
        for bad in [
            "   ",
            "0",
            "-1",
            "+1",
            "abc",
            "1.5",
            "2147483648",
            "999999999999999999999",
            "1\n",
            "CANARY_BAD_GEN",
        ] {
            let err = ModelVaultConfig::from_lookup(|k| {
                (k == MODEL_VAULT_WRAP_GENERATION_ENV).then(|| bad.to_string())
            })
            .expect_err("invalid MODEL_VAULT_WRAP_GENERATION must fail");
            assert_eq!(
                err,
                ModelVaultConfigError::InvalidWrapGeneration,
                "input={bad:?}"
            );
            let msg = err.to_string();
            assert!(msg.contains(MODEL_VAULT_WRAP_GENERATION_ENV));
            assert!(!msg.contains("CANARY_BAD_GEN"));
        }

        // Negative controls: bad MOMO_INSTANCE_ID never silently drops to None.
        let oversized_inst = "i".repeat(MAX_INSTALLATION_ID_BYTES + 1);
        for bad in [
            "   ",
            "\n",
            "\x00",
            "inst\nb",
            "inst\tb",
            "CANARY_BAD_INST\n6476",
            oversized_inst.as_str(),
        ] {
            let err = ModelVaultConfig::from_lookup(|k| {
                (k == MOMO_INSTANCE_ID_ENV).then(|| bad.to_string())
            })
            .expect_err("invalid MOMO_INSTANCE_ID must fail");
            assert_eq!(
                err,
                ModelVaultConfigError::InvalidInstallationId,
                "input={bad:?}"
            );
            let msg = err.to_string();
            assert!(msg.contains(MOMO_INSTANCE_ID_ENV));
            assert!(!msg.contains("CANARY_BAD_INST"));
        }

        // Non-UTF-8 raw env values are rejected explicitly on unix.
        #[cfg(unix)]
        {
            use std::os::unix::ffi::OsStringExt as _;
            let non_utf8 = OsString::from_vec(vec![0xff, 0xfe]);
            assert_eq!(
                ModelVaultConfig::from_lookup_os(|k| {
                    (k == MOMO_INSTANCE_ID_ENV).then(|| non_utf8.clone())
                }),
                Err(ModelVaultConfigError::InvalidInstallationId)
            );
            assert_eq!(
                ModelVaultConfig::from_lookup_os(|k| {
                    (k == MODEL_VAULT_MASTER_KEY_REF_ENV).then(|| non_utf8.clone())
                }),
                Err(ModelVaultConfigError::InvalidMasterKeyRef)
            );
            assert_eq!(
                ModelVaultConfig::from_lookup_os(|k| {
                    (k == MODEL_VAULT_WRAP_GENERATION_ENV).then(|| non_utf8.clone())
                }),
                Err(ModelVaultConfigError::InvalidWrapGeneration)
            );
        }

        // Direct struct validation catches programmatic misconfiguration.
        assert_eq!(
            ModelVaultConfig {
                wrap_generation: 0,
                ..ModelVaultConfig::default()
            }
            .validate(),
            Err(ModelVaultConfigError::InvalidWrapGeneration)
        );
        assert_eq!(
            ModelVaultConfig {
                wrap_generation: (i32::MAX as u32) + 1,
                ..ModelVaultConfig::default()
            }
            .validate(),
            Err(ModelVaultConfigError::InvalidWrapGeneration)
        );
        assert_eq!(
            ModelVaultConfig {
                master_key_ref: "bad\nref".to_string(),
                ..ModelVaultConfig::default()
            }
            .validate(),
            Err(ModelVaultConfigError::InvalidMasterKeyRef)
        );
        assert_eq!(
            ModelVaultConfig {
                installation_id: Some("bad\nid".to_string()),
                ..ModelVaultConfig::default()
            }
            .validate(),
            Err(ModelVaultConfigError::InvalidInstallationId)
        );
    }

    /// #6476 Acceptance #1: shared absent-master rule used by both photo route
    /// and worker transport resolution.
    #[test]
    fn absent_master_rule_allows_confirmed_legacy_v1_and_closes_non_legacy_or_corrupt() {
        let valid_v1_ct = seal_bearer("sk-legacy-ok", "master").unwrap();

        // Positive control: confirmed unmigrated legacy v1 box.
        assert_eq!(
            check_absent_master_key(&ModelEnvelopeColumns::legacy_unmigrated(), &valid_v1_ct),
            Ok(())
        );

        // Negative controls: v2, unknown format 99, partial v2 metadata, corrupt leading byte.
        let v2_cols = ModelEnvelopeColumns {
            envelope_format: MODEL_ENVELOPE_FORMAT_V2,
            body_generation: Some(1),
            wrap_generation: Some(1),
            master_key_ref: Some("master-v1".to_string()),
            sealed_envelope: Some(vec![0x02; 80]),
        };
        assert_eq!(
            check_absent_master_key(&v2_cols, &[]),
            Err(VaultError::MissingMasterKey)
        );
        assert_eq!(
            check_absent_master_key(&v2_cols, &valid_v1_ct),
            Err(VaultError::MissingMasterKey)
        );

        let unknown_fmt = ModelEnvelopeColumns {
            envelope_format: 99,
            body_generation: None,
            wrap_generation: None,
            master_key_ref: None,
            sealed_envelope: Some(vec![99u8; 64]),
        };
        assert_eq!(
            check_absent_master_key(&unknown_fmt, &[]),
            Err(VaultError::MissingMasterKey)
        );

        let partial_v2 = ModelEnvelopeColumns {
            envelope_format: MODEL_ENVELOPE_FORMAT_LEGACY,
            body_generation: Some(1),
            wrap_generation: None,
            master_key_ref: None,
            sealed_envelope: None,
        };
        assert_eq!(
            check_absent_master_key(&partial_v2, &valid_v1_ct),
            Err(VaultError::MissingMasterKey)
        );

        assert_eq!(
            check_absent_master_key(&ModelEnvelopeColumns::legacy_unmigrated(), &[0x99, 0x00]),
            Err(VaultError::UnknownFormat(0x99))
        );
    }

    /// #6476 Acceptance #2: legacy inventory only runs under the designated
    /// non-superuser BYPASSRLS operational role (`momo_worker`).
    #[test]
    fn legacy_inventory_role_gate_accepts_only_designated_operational_role() {
        // Positive control: momo_worker (NOSUPERUSER BYPASSRLS).
        assert_eq!(
            validate_inventory_role(MODEL_VAULT_INVENTORY_ROLE, false, true),
            Ok(())
        );

        // Negative controls: ordinary app role, missing BYPASSRLS, superuser, unrelated roles.
        for (role, superuser, bypass) in [
            ("momo_app", false, false),
            ("momo_worker", false, false),
            ("momo_worker", true, true),
            ("postgres", true, true),
            ("momo_relay", false, true),
            ("momo_notifier", false, true),
            ("", false, true),
        ] {
            assert_eq!(
                validate_inventory_role(role, superuser, bypass),
                Err(VaultError::UnauthorizedInventoryRole),
                "role={role} superuser={superuser} bypass={bypass} must be refused"
            );
        }
    }

    #[test]
    fn v2_round_trips_for_primary_fallback_and_personal_and_supports_wrap_only_rotation() {
        let mk1 = master_key("model-master-v1", 1, "test-master-secret-32bytes-aaaaaa");
        let mk2 = master_key("model-master-v2", 2, "test-master-secret-32bytes-bbbbbb");

        for binding in [
            sample_team_binding(ModelCredentialPurpose::InstanceTeamPrimary),
            sample_team_binding(ModelCredentialPurpose::InstanceTeamFallback),
            sample_personal_binding(),
        ] {
            let sealed = seal_v2("  sk-roundtrip-6456  ", &binding, &mk1).expect("seal v2");
            assert_eq!(sealed.format, MODEL_ENVELOPE_FORMAT_V2);
            assert_eq!(sealed.body_generation, 1);
            assert_eq!(sealed.wrap_generation, 1);
            assert_eq!(sealed.master_key_ref, "model-master-v1");

            let opened = open_v2(
                &sealed.bytes,
                &binding,
                &ModelVaultKeyRing::with_single(mk1.clone()),
                None,
            )
            .expect("open v2");
            assert_eq!(opened.plaintext_str().unwrap(), "sk-roundtrip-6456");

            // Wrap-only rotation re-wraps DEK without re-sealing body nonce/ciphertext.
            let before = parse_v2_envelope(&sealed.bytes).unwrap();
            let rewrapped = rewrap_v2_with_rng(
                &sealed.bytes,
                &binding,
                &ModelVaultKeyRing::with_single(mk1.clone()),
                &mk2,
                &mut OsEntropy,
            )
            .expect("rewrap v2");
            let after = parse_v2_envelope(&rewrapped.bytes).unwrap();
            assert_eq!(before.body_nonce, after.body_nonce);
            assert_eq!(before.body_ciphertext, after.body_ciphertext);
            assert_ne!(before.wrap_nonce, after.wrap_nonce);
            assert_eq!(rewrapped.wrap_generation, 2);
            assert_eq!(rewrapped.master_key_ref, "model-master-v2");

            let opened_after = open_v2(
                &rewrapped.bytes,
                &binding,
                &ModelVaultKeyRing::with_single(mk2.clone()),
                None,
            )
            .expect("open rewrapped v2");
            assert_eq!(opened_after.plaintext_str().unwrap(), "sk-roundtrip-6456");
        }
    }

    /// Acceptance #2: mutating each of the 11 bound fields individually yields 0
    /// successes — including cryptographic AAD verification where unencrypted header
    /// bytes are rewritten to match, AND directly verifying `body_aad` vs `wrap_aad`
    /// so omitting ANY single field from either AAD makes that field's case RED.
    #[test]
    fn mutating_each_of_the_eleven_bound_fields_yields_zero_open_successes() {
        let mk_secret = "master-secret-6456-binding-matrix-01";
        let mk1 = master_key("master-ref-1", 1, mk_secret);
        let ring_same_secret_multi = ModelVaultKeyRing::with_keys(vec![
            mk1.clone(),
            // Same secret material with mutated wrap_generation and mutated key_ref,
            // so ONLY wrap_aad authentication can reject wrap_gen/key_ref tampering!
            master_key("master-ref-1", 2, mk_secret),
            master_key("master-ref-2", 1, mk_secret),
        ]);

        // --- A. Personal binding covers 9 body fields + 2 wrap fields = all 11 ---
        let base = sample_personal_binding();
        let sealed = seal_v2("sk-secret-bound-11-fields", &base, &mk1).expect("seal");
        assert!(open_v2(&sealed.bytes, &base, &ring_same_secret_multi, None).is_ok());

        let mut successes = 0usize;

        // 1. installation_id
        let mut m1 = base.clone();
        m1.installation_id = "inst-beta-6456".to_string();
        if open_v2(&sealed.bytes, &m1, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m1).unwrap());

        // 2. purpose (verified via Installation primary vs fallback so scope stays valid)
        let team_primary = sample_team_binding(ModelCredentialPurpose::InstanceTeamPrimary);
        let team_fallback = sample_team_binding(ModelCredentialPurpose::InstanceTeamFallback);
        let team_sealed = seal_v2("sk-team-purpose-bound", &team_primary, &mk1).expect("seal");
        assert!(open_v2(
            &team_sealed.bytes,
            &team_primary,
            &ring_same_secret_multi,
            None
        )
        .is_ok());
        if open_v2(
            &team_sealed.bytes,
            &team_fallback,
            &ring_same_secret_multi,
            None,
        )
        .is_ok()
        {
            successes += 1;
        }
        assert_ne!(
            build_body_aad(&team_primary).unwrap(),
            build_body_aad(&team_fallback).unwrap()
        );

        // 3. credential_row_id
        let mut m3 = base.clone();
        m3.credential_row_id = Uuid::from_u128(0x9999_8888_7777_6666_5555_4444_3333_2222);
        if open_v2(&sealed.bytes, &m3, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m3).unwrap());

        // 4. provider
        let mut m4 = base.clone();
        m4.provider = "anthropic".to_string();
        if open_v2(&sealed.bytes, &m4, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m4).unwrap());

        // 5. allowed_destination
        let mut m5 = base.clone();
        m5.allowed_destination = "https://evil.example.com/v1".to_string();
        if open_v2(&sealed.bytes, &m5, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m5).unwrap());

        // 6. envelope_format (both envelope header & binding mutated to format=3, plus direct body AAD decrypt check)
        let tampered_format_bytes = rewrite_v2_header(&sealed.bytes, 3, 1, 1, "master-ref-1");
        if open_v2(&tampered_format_bytes, &base, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        // Directly verify that `envelope_format` participates in body_aad bytes (tag 0x06)
        // by unwrapping the DEK and trying to decrypt body with a body_aad whose format byte was flipped.
        {
            let parsed = parse_v2_envelope(&sealed.bytes).unwrap();
            let wrap_aad = build_wrap_aad(&base, 1, "master-ref-1").unwrap();
            let kek = mk1.derive_kek();
            let dek = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&kek.0))
                .decrypt(
                    Nonce::from_slice(parsed.wrap_nonce),
                    Payload {
                        msg: parsed.wrapped_dek,
                        aad: &wrap_aad,
                    },
                )
                .unwrap();
            let mut body_aad_with_format_flipped = build_body_aad(&base).unwrap();
            // Verify tag 0x06 + format byte 0x02 is present right before tag 0x07 + body_gen(1).
            let needle = [0x06u8, MODEL_ENVELOPE_VERSION_V2, 0x07, 0, 0, 0, 1];
            let pos = body_aad_with_format_flipped
                .windows(needle.len())
                .position(|w| w == needle)
                .expect(
                    "envelope_format (0x06) and body_generation (0x07) must be encoded in body_aad",
                );
            body_aad_with_format_flipped[pos + 1] = 0x03;
            let body_decrypt = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&dek)).decrypt(
                Nonce::from_slice(parsed.body_nonce),
                Payload {
                    msg: parsed.body_ciphertext,
                    aad: &body_aad_with_format_flipped,
                },
            );
            if body_decrypt.is_ok() {
                successes += 1;
            }
        }

        // 7. body_generation (rewrite header body_gen=2 AND binding body_gen=2 so ONLY AAD catches it!)
        let mut m7 = base.clone();
        m7.body_generation = 2;
        let rewritten_body_gen = rewrite_v2_header(&sealed.bytes, 2, 2, 1, "master-ref-1");
        let r7 = open_v2(&rewritten_body_gen, &m7, &ring_same_secret_multi, None);
        assert_eq!(r7.unwrap_err(), VaultError::AuthenticationFailed);
        if open_v2(&rewritten_body_gen, &m7, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m7).unwrap());

        // 8. workspace_id (공간)
        let mut m8 = base.clone();
        m8.scope = ModelCredentialScope::Personal {
            workspace_id: Uuid::from_u128(0xdead_beef_0000_0000_0000_0000_0000_0001),
            owner_member_id: Uuid::from_u128(0xbbbb_cccc_dddd_eeee_ffff_0000_0000_0002),
        };
        if open_v2(&sealed.bytes, &m8, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m8).unwrap());

        // 9. owner_member_id (사람)
        let mut m9 = base.clone();
        m9.scope = ModelCredentialScope::Personal {
            workspace_id: Uuid::from_u128(0xaaaa_bbbb_cccc_dddd_eeee_ffff_0000_0001),
            owner_member_id: Uuid::from_u128(0xdead_beef_0000_0000_0000_0000_0000_0002),
        };
        if open_v2(&sealed.bytes, &m9, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(build_body_aad(&base).unwrap(), build_body_aad(&m9).unwrap());

        // 10. wrap_generation (rewrite header wrap_gen=2 with SAME secret in ring so ONLY wrap_aad catches it!)
        let rewritten_wrap_gen = rewrite_v2_header(&sealed.bytes, 2, 1, 2, "master-ref-1");
        let r10 = open_v2(&rewritten_wrap_gen, &base, &ring_same_secret_multi, None);
        assert_eq!(r10.unwrap_err(), VaultError::AuthenticationFailed);
        if open_v2(&rewritten_wrap_gen, &base, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(
            build_wrap_aad(&base, 1, "master-ref-1").unwrap(),
            build_wrap_aad(&base, 2, "master-ref-1").unwrap()
        );

        // 11. master_key_ref (rewrite header key_ref="master-ref-2" with SAME secret in ring so ONLY wrap_aad catches it!)
        let rewritten_key_ref = rewrite_v2_header(&sealed.bytes, 2, 1, 1, "master-ref-2");
        let r11 = open_v2(&rewritten_key_ref, &base, &ring_same_secret_multi, None);
        assert_eq!(r11.unwrap_err(), VaultError::AuthenticationFailed);
        if open_v2(&rewritten_key_ref, &base, &ring_same_secret_multi, None).is_ok() {
            successes += 1;
        }
        assert_ne!(
            build_wrap_aad(&base, 1, "master-ref-1").unwrap(),
            build_wrap_aad(&base, 1, "master-ref-2").unwrap()
        );

        // Also check body-layer AAD directly: even with the real DEK in hand,
        // mutating any body-bound field fails body AES-GCM decryption.
        let parsed = parse_v2_envelope(&sealed.bytes).unwrap();
        let wrap_aad = build_wrap_aad(&base, 1, "master-ref-1").unwrap();
        let kek = mk1.derive_kek();
        let dek = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&kek.0))
            .decrypt(
                Nonce::from_slice(parsed.wrap_nonce),
                Payload {
                    msg: parsed.wrapped_dek,
                    aad: &wrap_aad,
                },
            )
            .unwrap();
        for mutated_body in [&m1, &m3, &m4, &m5, &m7, &m8, &m9] {
            let bad_body_aad = build_body_aad(mutated_body).unwrap();
            let res = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&dek)).decrypt(
                Nonce::from_slice(parsed.body_nonce),
                Payload {
                    msg: parsed.body_ciphertext,
                    aad: &bad_body_aad,
                },
            );
            assert!(
                res.is_err(),
                "body AES-GCM must independently authenticate every body binding field"
            );
        }

        assert_eq!(
            successes, 0,
            "mutated bindings must produce 0 open successes"
        );
    }

    /// Acceptance #3 (legacy column no-fallback guard): even when the legacy
    /// `bearer_ciphertext` column holds a VALID v1 ciphertext, any v2 auth
    /// failure, unknown format, unknown generation, or half-migrated row MUST
    /// return `ModelOpenError::VaultClosed` and NEVER open `bearer_ciphertext`.
    #[test]
    fn v2_auth_failure_unknown_format_and_unknown_generation_never_fall_back_to_legacy_column() {
        let master = "shared-master-secret-6456-no-fallback";
        let valid_legacy_v1 = seal_bearer("sk-legacy-bait-must-never-open", master).unwrap();

        let cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-6456".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let reader = cfg.reader(master).unwrap();
        let mk = cfg.active_master_key(master).unwrap();
        let row_id = Uuid::from_u128(0x1234_5678_9abc_def0_1234_5678_9abc_def0);
        let binding = ModelVaultBinding {
            installation_id: "inst-6456".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: row_id,
            provider: "openai".to_string(),
            allowed_destination: "https://api.openai.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let binding_input = StoredRowBindingInput {
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: row_id,
            provider: Some("openai"),
            allowed_destination: "https://api.openai.com/v1",
            scope: ModelCredentialScope::Installation,
        };

        // Positive control: confirmed unmigrated legacy row DOES open.
        let legacy_opened = open_stored_model_secret(
            &ModelEnvelopeColumns::legacy_unmigrated(),
            &valid_legacy_v1,
            &binding_input,
            &reader,
        )
        .expect("confirmed unmigrated row opens legacy");
        assert_eq!(
            legacy_opened.plaintext_str().unwrap(),
            "sk-legacy-bait-must-never-open"
        );

        // Positive control: valid v2 row opens v2 (ignoring legacy column).
        let valid_v2 = seal_v2("sk-new-v2-secret", &binding, &mk).unwrap();
        let v2_opened = open_stored_model_secret(
            &valid_v2.clone().into_columns(),
            &valid_legacy_v1,
            &binding_input,
            &reader,
        )
        .expect("valid v2 row opens");
        assert_eq!(v2_opened.plaintext_str().unwrap(), "sk-new-v2-secret");

        // Negative 1: tampered v2 tag alongside VALID legacy v1 bytes -> VaultClosed, 0 legacy reads.
        let mut tampered_v2_bytes = valid_v2.bytes.clone();
        let last = tampered_v2_bytes.len() - 1;
        tampered_v2_bytes[last] ^= 0x01;
        let tampered_cols = ModelEnvelopeColumns {
            envelope_format: MODEL_ENVELOPE_FORMAT_V2,
            body_generation: Some(1),
            wrap_generation: Some(1),
            master_key_ref: Some("master-v1".to_string()),
            sealed_envelope: Some(tampered_v2_bytes),
        };
        let err =
            open_stored_model_secret(&tampered_cols, &valid_legacy_v1, &binding_input, &reader)
                .unwrap_err();
        assert_eq!(
            err,
            ModelOpenError::VaultClosed(VaultError::AuthenticationFailed)
        );

        // Negative 2: unknown format (99) alongside VALID legacy v1 bytes -> VaultClosed.
        let unknown_fmt_cols = ModelEnvelopeColumns {
            envelope_format: 99,
            body_generation: Some(1),
            wrap_generation: Some(1),
            master_key_ref: Some("master-v1".to_string()),
            sealed_envelope: Some(vec![99u8; 120]),
        };
        let err =
            open_stored_model_secret(&unknown_fmt_cols, &valid_legacy_v1, &binding_input, &reader)
                .unwrap_err();
        assert_eq!(
            err,
            ModelOpenError::VaultClosed(VaultError::UnknownFormat(99))
        );

        // Negative 3: unknown version byte (0x03) inside legacy column -> VaultClosed.
        let mut unknown_legacy_bytes = valid_legacy_v1.clone();
        unknown_legacy_bytes[0] = 0x03;
        let err = open_stored_model_secret(
            &ModelEnvelopeColumns::legacy_unmigrated(),
            &unknown_legacy_bytes,
            &binding_input,
            &reader,
        )
        .unwrap_err();
        assert_eq!(
            err,
            ModelOpenError::VaultClosed(VaultError::UnknownFormat(3))
        );

        // Negative 4: unknown wrap generation (99) alongside VALID legacy v1 bytes -> VaultClosed.
        let unknown_gen_mk = master_key("master-v1", 99, master);
        let future_gen_v2 = seal_v2("sk-future-gen", &binding, &unknown_gen_mk).unwrap();
        let err = open_stored_model_secret(
            &future_gen_v2.into_columns(),
            &valid_legacy_v1,
            &binding_input,
            &reader,
        )
        .unwrap_err();
        assert_eq!(
            err,
            ModelOpenError::VaultClosed(VaultError::UnknownGeneration)
        );

        // Negative 5: inconsistent format=1 row that ALSO carries sealed_envelope -> VaultClosed.
        let half_migrated_cols = ModelEnvelopeColumns {
            envelope_format: MODEL_ENVELOPE_FORMAT_LEGACY,
            body_generation: None,
            wrap_generation: None,
            master_key_ref: None,
            sealed_envelope: Some(valid_v2.bytes.clone()),
        };
        let err = open_stored_model_secret(
            &half_migrated_cols,
            &valid_legacy_v1,
            &binding_input,
            &reader,
        )
        .unwrap_err();
        assert_eq!(
            err,
            ModelOpenError::VaultClosed(VaultError::MalformedEnvelope)
        );
    }

    /// Acceptance #4: 1,000 seals have 0 duplicate body nonces, 0 duplicate wrap
    /// nonces, 0 duplicate DEKs; RNG failure blocks sealing.
    #[test]
    fn thousand_seals_have_zero_nonce_or_dek_duplicates_and_rng_failure_blocks() {
        let binding = sample_personal_binding();
        let mk = master_key("model-master-v1", 1, "master-secret-for-1000-seals-test");
        let kek = mk.derive_kek();
        let wrap_aad = build_wrap_aad(&binding, 1, "model-master-v1").unwrap();
        let wrap_cipher = Aes256Gcm::new(Key::<Aes256Gcm>::from_slice(&kek.0));

        let mut body_nonces: HashSet<[u8; NONCE_LEN]> = HashSet::with_capacity(1000);
        let mut wrap_nonces: HashSet<[u8; NONCE_LEN]> = HashSet::with_capacity(1000);
        let mut deks: HashSet<[u8; DEK_LEN]> = HashSet::with_capacity(1000);

        for _ in 0..1000 {
            let sealed = seal_v2("sk-same-plaintext-1000-times", &binding, &mk).expect("seal");
            let parsed = parse_v2_envelope(&sealed.bytes).unwrap();
            assert_ne!(parsed.body_nonce, parsed.wrap_nonce);
            assert!(
                body_nonces.insert(*parsed.body_nonce),
                "duplicate body nonce"
            );
            assert!(
                wrap_nonces.insert(*parsed.wrap_nonce),
                "duplicate wrap nonce"
            );
            let dek_vec = wrap_cipher
                .decrypt(
                    Nonce::from_slice(parsed.wrap_nonce),
                    Payload {
                        msg: parsed.wrapped_dek,
                        aad: &wrap_aad,
                    },
                )
                .expect("unwrap DEK");
            let dek: [u8; DEK_LEN] = dek_vec.try_into().expect("32-byte DEK");
            assert!(deks.insert(dek), "duplicate DEK");
        }
        assert_eq!(body_nonces.len(), 1000);
        assert_eq!(wrap_nonces.len(), 1000);
        assert_eq!(deks.len(), 1000);

        // RNG failure at every draw position (1=DEK, 2=body_nonce, 3=wrap_nonce) blocks sealing.
        struct FailOnCall {
            fail_at: usize,
            calls: usize,
        }
        impl EntropySource for FailOnCall {
            fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), VaultError> {
                self.calls += 1;
                if self.calls == self.fail_at {
                    return Err(VaultError::RngFailed);
                }
                for (i, b) in dest.iter_mut().enumerate() {
                    *b = ((self.calls * 37 + i + 1) & 0xff) as u8;
                }
                Ok(())
            }
        }

        for fail_at in [1usize, 2, 3] {
            let mut rng = FailOnCall { fail_at, calls: 0 };
            assert_eq!(
                seal_v2_with_rng("sk-rng-blocked", &binding, &mk, &mut rng),
                Err(VaultError::RngFailed),
                "RNG failure at draw {fail_at} must block sealing"
            );
        }

        // Degenerate all-zero RNG and repeated-nonce RNG are also rejected.
        struct ZeroRng;
        impl EntropySource for ZeroRng {
            fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), VaultError> {
                dest.fill(0);
                Ok(())
            }
        }
        assert_eq!(
            seal_v2_with_rng("sk-zero-rng", &binding, &mk, &mut ZeroRng),
            Err(VaultError::RngFailed)
        );

        struct StuckNonceRng(usize);
        impl EntropySource for StuckNonceRng {
            fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), VaultError> {
                self.0 += 1;
                if self.0 == 1 {
                    dest.fill(0x5a);
                } else {
                    dest.fill(0x77);
                }
                Ok(())
            }
        }
        assert_eq!(
            seal_v2_with_rng("sk-stuck-nonce", &binding, &mk, &mut StuckNonceRng(0)),
            Err(VaultError::RngFailed)
        );
    }

    /// Acceptance #5: canary markers planted in plaintext, DEK, and master key
    /// appear 0 times across Debug, Display, errors, and inventory JSON (raw, hex, base64).
    #[test]
    fn plaintext_dek_and_master_canaries_appear_zero_times_in_errors_debug_and_inventory() {
        const PT_CANARY: &str = "CANARY_PT_6456_NEVER_LEAK";
        const MK_CANARY: &str = "CANARY_MK_6456_NEVER_LEAK_SECRET";
        const DEK_CANARY: [u8; 32] = *b"CANARY_DEK_6456_NEVER_LEAK_32BYT";

        struct CanaryRng(usize);
        impl EntropySource for CanaryRng {
            fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), VaultError> {
                self.0 += 1;
                match self.0 {
                    1 => dest.copy_from_slice(&DEK_CANARY),
                    2 => dest.fill(0x21),
                    _ => dest.fill(0x42),
                }
                Ok(())
            }
        }

        let binding = sample_personal_binding();
        let mk = master_key("ref-public-only", 1, MK_CANARY);
        let sealed =
            seal_v2_with_rng(PT_CANARY, &binding, &mk, &mut CanaryRng(0)).expect("seal canary");
        let reader = ModelVaultReader::new(
            Some(binding.installation_id.clone()),
            ModelVaultKeyRing::with_single(mk.clone()),
            MK_CANARY,
        )
        .unwrap();
        let opened = open_v2(&sealed.bytes, &binding, &reader.key_ring, None).unwrap();

        let wrong_mk = master_key("ref-public-only", 1, "different-master-key");
        let auth_err = open_v2(
            &sealed.bytes,
            &binding,
            &ModelVaultKeyRing::with_single(wrong_mk),
            None,
        )
        .unwrap_err();
        let gen_err = open_v2(
            &sealed.bytes,
            &binding,
            &ModelVaultKeyRing::with_keys(vec![]),
            None,
        )
        .unwrap_err();
        let fmt_err = parse_v2_header(&[0x7f, 0x00]).unwrap_err();
        let rng_err = VaultError::RngFailed;

        let columns = sealed.clone().into_columns();
        let inventory = inventory_model_vault_rows(
            &[LegacyInventoryRow {
                source_table: LegacyRowTable::PersonalProviderLink,
                row_id: binding.credential_row_id,
                owner_scope: LegacyOwnerScope::Personal {
                    workspace_id: Uuid::from_u128(1),
                    owner_member_id: Uuid::from_u128(2),
                },
                owner_ledger_valid: false,
                base_url: "https://api.openai.com/v1".to_string(),
                expected_ledger_endpoint_label: None,
                mode: None,
                enabled: None,
                personal_format: Some("openai".to_string()),
                revoked: false,
                legacy_version_byte: None,
                envelope: columns.clone(),
            }],
            "production",
            false,
            &EgressPolicy::default(),
        );

        let corpus = format!(
            "mk={mk:?}\nreader={reader:?}\nsealed={sealed:?}\nopened={opened:?}\n\
             cols={columns:?}\nauth_err={auth_err} {auth_err:?}\ngen_err={gen_err} {gen_err:?}\n\
             fmt_err={fmt_err} {fmt_err:?}\nrng_err={rng_err} {rng_err:?}\n\
             inv={inventory:?}\ninv_json={}",
            serde_json::to_string(&inventory).unwrap()
        );

        let dek_utf8 = std::str::from_utf8(&DEK_CANARY).unwrap();
        let needles = [
            PT_CANARY.to_string(),
            hex(PT_CANARY.as_bytes()),
            base64::engine::general_purpose::STANDARD.encode(PT_CANARY.as_bytes()),
            MK_CANARY.to_string(),
            hex(MK_CANARY.as_bytes()),
            base64::engine::general_purpose::STANDARD.encode(MK_CANARY.as_bytes()),
            dek_utf8.to_string(),
            hex(&DEK_CANARY),
            base64::engine::general_purpose::STANDARD.encode(DEK_CANARY),
        ];
        for needle in &needles {
            assert!(
                !corpus.contains(needle.as_str()),
                "canary `{needle}` leaked into output corpus"
            );
        }
    }

    /// L3 invariant: `StoredProviderLink`, `StoredChainEntry`, `ChainWriteEntry`,
    /// and `StoredOwnerKey` redact raw ciphertext and envelope bytes in `Debug`.
    #[test]
    fn stored_row_types_redact_ciphertext_and_envelope_bytes_in_debug() {
        let marker_ct: Vec<u8> = vec![241, 242, 243, 244, 245, 246, 247, 248];
        let marker_env = ModelEnvelopeColumns {
            envelope_format: MODEL_ENVELOPE_FORMAT_V2,
            body_generation: Some(1),
            wrap_generation: Some(1),
            master_key_ref: Some("ref-public-only".to_string()),
            sealed_envelope: Some(vec![231, 232, 233, 234, 235, 236]),
        };
        let stored_link = crate::link::StoredProviderLink {
            credential_id: Uuid::from_u128(1),
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: marker_ct.clone(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: marker_env.clone(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let stored_chain = crate::chain::StoredChainEntry {
            id: Uuid::from_u128(2),
            position: 1,
            base_url: "https://api.x.ai/v1".to_string(),
            bearer_ciphertext: marker_ct.clone(),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: Some("openai".to_string()),
            envelope: marker_env.clone(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let chain_write = crate::chain::ChainWriteEntry {
            id: Uuid::from_u128(2),
            position: 1,
            base_url: "https://api.x.ai/v1".to_string(),
            bearer_ciphertext: Some(marker_ct.clone()),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: Some("openai".to_string()),
            envelope: marker_env.clone(),
        };
        let stored_owner = crate::personal_link::StoredOwnerKey {
            link_id: Uuid::from_u128(3),
            workspace_id: Uuid::from_u128(4),
            owner_member_id: Uuid::from_u128(5),
            format: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: marker_ct,
            envelope: marker_env,
        };

        for rendered in [
            format!("{stored_link:?}"),
            format!("{stored_chain:?}"),
            format!("{chain_write:?}"),
            format!("{stored_owner:?}"),
        ] {
            assert!(
                rendered.contains("<redacted>"),
                "expected <redacted> marker in {rendered}"
            );
            assert!(
                !rendered.contains("241, 242") && !rendered.contains("231, 232"),
                "raw ciphertext or envelope bytes leaked into Debug: {rendered}"
            );
        }
    }

    /// Acceptance #6 & #7: exact synthetic dataset (기본 1 · 꺼진 예비 2 · 활성 개인 2 ·
    /// 회수 1 · 모르는 형식 1) + owner mismatch + destination mismatch -> exact counts,
    /// 1 quarantine row per invalid row, and 0 auto-registered workspace team keys.
    #[test]
    fn legacy_inventory_counts_synthetic_categories_and_quarantines_mismatches() {
        let ws = Uuid::from_u128(0x1001);
        let ok_primary_id = Uuid::from_u128(0x2001);
        let disabled_hop_1 = Uuid::from_u128(0x2002);
        let disabled_hop_2_bad_dest = Uuid::from_u128(0x2003);
        let active_personal_1_ok = Uuid::from_u128(0x2004);
        let active_personal_2_bad_owner = Uuid::from_u128(0x2005);
        let revoked_personal_1 = Uuid::from_u128(0x2006);
        let unknown_format_row = Uuid::from_u128(0x2007);

        let rows = vec![
            // 기본 1 (valid, installation-owned)
            LegacyInventoryRow {
                source_table: LegacyRowTable::ProviderLink,
                row_id: ok_primary_id,
                owner_scope: LegacyOwnerScope::Installation,
                owner_ledger_valid: true,
                base_url: "https://api.openai.com/v1".to_string(),
                expected_ledger_endpoint_label: Some("https://api.openai.com/v1".to_string()),
                mode: Some("external-hermes".to_string()),
                enabled: Some(true),
                personal_format: None,
                revoked: false,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            // 꺼진 예비 #1 (valid, installation-owned)
            LegacyInventoryRow {
                source_table: LegacyRowTable::ProviderLinkChain,
                row_id: disabled_hop_1,
                owner_scope: LegacyOwnerScope::Installation,
                owner_ledger_valid: true,
                base_url: "https://api.x.ai/v1".to_string(),
                expected_ledger_endpoint_label: None,
                mode: Some("external-hermes".to_string()),
                enabled: Some(false),
                personal_format: None,
                revoked: false,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            // 꺼진 예비 #2 (destination mismatch against ledger!)
            LegacyInventoryRow {
                source_table: LegacyRowTable::ProviderLinkChain,
                row_id: disabled_hop_2_bad_dest,
                owner_scope: LegacyOwnerScope::Installation,
                owner_ledger_valid: true,
                base_url: "https://openrouter.ai/api/v1".to_string(),
                expected_ledger_endpoint_label: Some("https://api.openai.com".to_string()),
                mode: Some("external-hermes".to_string()),
                enabled: Some(false),
                personal_format: None,
                revoked: false,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            // 활성 개인 #1 (valid)
            LegacyInventoryRow {
                source_table: LegacyRowTable::PersonalProviderLink,
                row_id: active_personal_1_ok,
                owner_scope: LegacyOwnerScope::Personal {
                    workspace_id: ws,
                    owner_member_id: Uuid::from_u128(0x3001),
                },
                owner_ledger_valid: true,
                base_url: "https://api.anthropic.com/v1".to_string(),
                expected_ledger_endpoint_label: None,
                mode: None,
                enabled: None,
                personal_format: Some("anthropic".to_string()),
                revoked: false,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            // 활성 개인 #2 (owner mismatch against ledger!)
            LegacyInventoryRow {
                source_table: LegacyRowTable::PersonalProviderLink,
                row_id: active_personal_2_bad_owner,
                owner_scope: LegacyOwnerScope::Personal {
                    workspace_id: ws,
                    owner_member_id: Uuid::from_u128(0x3002),
                },
                owner_ledger_valid: false,
                base_url: "https://api.openai.com/v1".to_string(),
                expected_ledger_endpoint_label: None,
                mode: None,
                enabled: None,
                personal_format: Some("openai".to_string()),
                revoked: false,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            // 회수 1 (valid)
            LegacyInventoryRow {
                source_table: LegacyRowTable::PersonalProviderLink,
                row_id: revoked_personal_1,
                owner_scope: LegacyOwnerScope::Personal {
                    workspace_id: ws,
                    owner_member_id: Uuid::from_u128(0x3003),
                },
                owner_ledger_valid: true,
                base_url: "https://api.openai.com/v1".to_string(),
                expected_ledger_endpoint_label: None,
                mode: None,
                enabled: None,
                personal_format: Some("openai".to_string()),
                revoked: true,
                legacy_version_byte: Some(SEALED_BOX_VERSION),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
            // 모르는 형식 1 (version byte 0x7f -> unknown_format + quarantined)
            LegacyInventoryRow {
                source_table: LegacyRowTable::ProviderLinkChain,
                row_id: unknown_format_row,
                owner_scope: LegacyOwnerScope::Installation,
                owner_ledger_valid: true,
                base_url: "https://api.openai.com/v1".to_string(),
                expected_ledger_endpoint_label: None,
                mode: Some("external-hermes".to_string()),
                enabled: Some(true),
                personal_format: None,
                revoked: false,
                legacy_version_byte: Some(0x7f),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            },
        ];

        let report =
            inventory_model_vault_rows(&rows, "production", false, &EgressPolicy::default());

        assert_eq!(report.counts.primary, 1);
        assert_eq!(report.counts.disabled_fallback, 2);
        assert_eq!(report.counts.active_personal, 2);
        assert_eq!(report.counts.revoked, 1);
        assert_eq!(report.counts.unknown_format, 1);
        assert_eq!(report.counts.enabled_fallback, 0);
        assert_eq!(report.counts.migrated_v2, 0);

        // Acceptance #7: legacy primary & fallback stay installation-owned, 0 auto-registered workspace keys.
        assert_eq!(report.installation_owned_team_rows, 3);
        assert_eq!(report.auto_registered_workspace_team_keys, 0);

        // Quarantine contains exactly 3 entries: 1 destination mismatch, 1 owner mismatch, 1 unknown format.
        assert_eq!(report.quarantine.len(), 3);
        let dest_q = report
            .quarantine
            .iter()
            .find(|q| q.row_id == disabled_hop_2_bad_dest)
            .expect("destination mismatch quarantined");
        assert_eq!(
            dest_q.reasons,
            vec![QuarantineReason::DestinationLedgerMismatch]
        );
        assert!(dest_q.reissue_required);
        assert_eq!(dest_q.owner_scope, LegacyOwnerScope::Installation);

        let owner_q = report
            .quarantine
            .iter()
            .find(|q| q.row_id == active_personal_2_bad_owner)
            .expect("owner mismatch quarantined");
        assert_eq!(owner_q.reasons, vec![QuarantineReason::OwnerLedgerMismatch]);
        assert!(owner_q.reissue_required);

        let fmt_q = report
            .quarantine
            .iter()
            .find(|q| q.row_id == unknown_format_row)
            .expect("unknown format quarantined");
        assert_eq!(fmt_q.reasons, vec![QuarantineReason::UnknownEnvelopeFormat]);
        assert!(fmt_q.reissue_required);
    }

    /// Acceptance #1 & #8: switch OFF (default) preserves legacy v1 bytes across
    /// two simulated restarts for all 3 legacy kinds (primary, fallback, personal),
    /// and rolling back to the legacy-only opener opens all 3 kinds unchanged.
    #[test]
    fn switch_off_preserves_legacy_bytes_across_restarts_and_rollback_opens_all_three() {
        let master = "legacy-restart-rollback-master-6456";
        let cfg = ModelVaultConfig::default();
        assert!(!cfg.new_envelope_write_enabled);

        let primary_ct = seal_bearer("sk-legacy-primary-1", master).unwrap();
        let fallback_ct = seal_bearer("sk-legacy-fallback-1", master).unwrap();
        let personal_ct = seal_bearer("sk-legacy-personal-1", master).unwrap();

        let primary_before = primary_ct.clone();
        let fallback_before = fallback_ct.clone();
        let personal_before = personal_ct.clone();

        let ws = Uuid::from_u128(0x5001);
        let owner = Uuid::from_u128(0x5002);
        let stored_primary = crate::link::StoredProviderLink {
            credential_id: Uuid::from_u128(0x5101),
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: primary_ct,
            mode: "external-hermes".to_string(),
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let stored_fallback = crate::chain::StoredChainEntry {
            id: Uuid::from_u128(0x5102),
            position: 1,
            base_url: "https://api.x.ai/v1".to_string(),
            bearer_ciphertext: fallback_ct,
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: None,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let stored_personal = crate::personal_link::StoredOwnerKey {
            link_id: Uuid::from_u128(0x5103),
            workspace_id: ws,
            owner_member_id: owner,
            format: "openai".to_string(),
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: personal_ct,
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
        };

        // Two simulated restarts: fresh ModelVaultReader rebuilt from config + same master each time.
        for _restart in 0..2 {
            let reader = cfg.reader(master).expect("reader");
            assert_eq!(
                crate::link::decrypt_link_for_vault(&stored_primary, &reader)
                    .unwrap()
                    .bearer,
                "sk-legacy-primary-1"
            );
            assert_eq!(
                crate::chain::decrypt_chain_entry_for_vault(&stored_fallback, &reader)
                    .unwrap()
                    .bearer,
                "sk-legacy-fallback-1"
            );
            let p = crate::personal_link::decrypt_personal_link_for_vault(
                &stored_personal,
                ws,
                &reader,
            )
            .unwrap();
            assert_eq!(p.credential.presentable_bearer(), "sk-legacy-personal-1");
        }

        // Byte change is 0.
        assert_eq!(stored_primary.bearer_ciphertext, primary_before);
        assert_eq!(stored_fallback.bearer_ciphertext, fallback_before);
        assert_eq!(stored_personal.bearer_ciphertext, personal_before);

        // Rollback before first new write: legacy-only openers still open all 3 kinds.
        assert_eq!(
            open_bearer(&stored_primary.bearer_ciphertext, master).unwrap(),
            "sk-legacy-primary-1"
        );
        assert_eq!(
            open_bearer(&stored_fallback.bearer_ciphertext, master).unwrap(),
            "sk-legacy-fallback-1"
        );
        assert_eq!(
            open_bearer(&stored_personal.bearer_ciphertext, master).unwrap(),
            "sk-legacy-personal-1"
        );
        assert_eq!(
            crate::link::decrypt_link(&stored_primary, master)
                .unwrap()
                .bearer,
            "sk-legacy-primary-1"
        );
        assert_eq!(
            crate::chain::decrypt_chain_entry(&stored_fallback, master)
                .unwrap()
                .bearer,
            "sk-legacy-fallback-1"
        );
        assert_eq!(
            crate::personal_link::decrypt_personal_link(&stored_personal, master)
                .unwrap()
                .credential
                .presentable_bearer(),
            "sk-legacy-personal-1"
        );
    }
}
