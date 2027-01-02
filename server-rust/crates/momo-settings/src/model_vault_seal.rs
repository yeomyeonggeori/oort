//! Authenticated internal seal protocol between `momo-server` (API) and
//! `momo-agent-worker` (model vault sealer) — ADR-0228 D4 금1 ②-1 (#6665).
//!
//! ## Boundary
//!
//! * The API checks authorization and validates operator/admin input, then sends
//!   one mutually-authenticated internal request (`POST /internal/v1/model-vault/seal`)
//!   carrying the plaintext secret and authoritative ledger metadata.
//! * The model caller (`momo-agent-worker`) authenticates the request using a
//!   dedicated shared internal credential (`MODEL_VAULT_INTERNAL_AUTH_KEY`,
//!   distinct from `PROVIDER_LINK_MASTER_KEY`), verifies freshness and
//!   `installation_id`, checks purpose ↔ scope agreement, seals and persists the
//!   credential row atomically with its audit row, and returns a signed response
//!   containing **only the reference and masked state** (never plaintext, never
//!   ciphertext/envelope bytes, never key fingerprints, never master key bytes).
//! * The API verifies the worker's response MAC, echoed request nonce,
//!   `installation_id`, and timestamp before trusting the reply.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fmt;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

use crate::chain::MAX_CHAIN_ENTRIES;
use crate::egress::EgressPolicy;
use crate::key_relay::KeyListChange;
use crate::model_vault::{validate_destination, validate_installation_id, ModelCredentialPurpose};
use crate::oauth::LinkCredential;
use crate::presets::ProviderFormat;
use crate::provider::ProviderMode;
use crate::workspace_team_key::{
    normalize_allowed_models, normalize_billing_org, normalize_idempotency_key,
    normalize_pricing_version, validate_workspace_team_destination, validate_workspace_team_slot,
    WorkspaceTeamProviderId, WorkspaceTeamSlotKind,
};

/// Fixed internal HTTP route mounted on `momo-agent-worker` only.
pub const MODEL_VAULT_SEAL_PATH: &str = "/internal/v1/model-vault/seal";
/// Fixed internal HTTP route mounted on `momo-agent-worker` for revoking/deleting
/// stored model keys while advancing the DB-external change epoch & revocation ledger
/// (ADR-0228 D4 / #7793).
pub const MODEL_VAULT_REVOKE_PATH: &str = "/internal/v1/model-vault/revoke";

/// Private origin `momo-server` dials to reach `momo-agent-worker`'s internal seal door.
pub const MODEL_VAULT_SEAL_ORIGIN_ENV: &str = "MODEL_VAULT_SEAL_ORIGIN";
/// Bind host for `momo-agent-worker`'s internal seal listener.
pub const MODEL_VAULT_SEAL_HOST_ENV: &str = "MODEL_VAULT_SEAL_HOST";
/// Bind port for `momo-agent-worker`'s internal seal listener.
pub const MODEL_VAULT_SEAL_PORT_ENV: &str = "MODEL_VAULT_SEAL_PORT";
/// Dedicated mutual-authentication secret shared ONLY between `api` and `agent-worker`
/// (must be distinct from `PROVIDER_LINK_MASTER_KEY` and every other secret).
pub const MODEL_VAULT_INTERNAL_AUTH_KEY_ENV: &str = "MODEL_VAULT_INTERNAL_AUTH_KEY";

/// Default loopback bind host for non-containerized local runs.
pub const DEFAULT_MODEL_VAULT_SEAL_HOST: &str = "127.0.0.1";
/// Default internal-only seal listener port (never published on host/public edge).
pub const DEFAULT_MODEL_VAULT_SEAL_PORT: u16 = 8091;

/// Minimum and maximum character lengths for `MODEL_VAULT_INTERNAL_AUTH_KEY`.
pub const MODEL_VAULT_INTERNAL_AUTH_KEY_MIN_LEN: usize = 32;
pub const MODEL_VAULT_INTERNAL_AUTH_KEY_MAX_LEN: usize = 256;

/// Maximum request validity lifetime (seconds).
pub const MODEL_VAULT_SEAL_MAX_REQUEST_TTL_SECS: i64 = 60;
/// Default request validity lifetime when `momo-server` signs a request (seconds).
pub const MODEL_VAULT_SEAL_DEFAULT_REQUEST_TTL_SECS: i64 = 30;
/// Maximum allowed forward clock skew on `timestamp` (seconds).
pub const MODEL_VAULT_SEAL_MAX_CLOCK_SKEW_SECS: i64 = 30;
/// Hard ceiling on internal seal HTTP request body size (bytes).
pub const MODEL_VAULT_SEAL_MAX_BODY_BYTES: usize = 64 * 1024;
/// Hard ceiling on internal seal HTTP response body size (bytes).
pub const MODEL_VAULT_SEAL_MAX_RESPONSE_BYTES: usize = 256 * 1024;
/// Hard ceiling on internal revoke HTTP request body size (bytes).
pub const MODEL_VAULT_REVOKE_MAX_BODY_BYTES: usize = 16 * 1024;
/// Hard ceiling on internal revoke HTTP response body size (bytes).
pub const MODEL_VAULT_REVOKE_MAX_RESPONSE_BYTES: usize = 64 * 1024;

/// Request authentication headers (API → worker).
pub const VAULT_SEAL_TS_HEADER: &str = "x-oort-vault-timestamp";
pub const VAULT_SEAL_EXP_HEADER: &str = "x-oort-vault-expires-at";
pub const VAULT_SEAL_NONCE_HEADER: &str = "x-oort-vault-nonce";
pub const VAULT_SEAL_INSTANCE_HEADER: &str = "x-oort-vault-instance-id";
pub const VAULT_SEAL_SIG_HEADER: &str = "x-oort-vault-signature";

/// Response authentication headers (worker → API, mutual authentication).
pub const VAULT_SEAL_RES_TS_HEADER: &str = "x-oort-vault-response-timestamp";
pub const VAULT_SEAL_RES_NONCE_HEADER: &str = "x-oort-vault-response-nonce";
pub const VAULT_SEAL_RES_INSTANCE_HEADER: &str = "x-oort-vault-response-instance-id";
pub const VAULT_SEAL_RES_SIG_HEADER: &str = "x-oort-vault-response-signature";

const REQ_SUBKEY_DOMAIN: &[u8] = b"oort.model_vault.seal.req.key.v1";
const RES_SUBKEY_DOMAIN: &[u8] = b"oort.model_vault.seal.res.key.v1";
const REQ_SIGN_DOMAIN: &[u8] = b"oort.model_vault.seal.req.v1\0";
const RES_SIGN_DOMAIN: &[u8] = b"oort.model_vault.seal.res.v1\0";

const MIN_PERSONAL_KEY_CHARS: usize = 8;
const MAX_PERSONAL_KEY_CHARS: usize = 512;
const MAX_PERSONAL_LABEL_CHARS: usize = 80;

fn scrub_bytes(bytes: &mut [u8]) {
    for slot in bytes.iter_mut() {
        *slot = 0;
    }
    std::hint::black_box(&*bytes);
}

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

fn ct_eq_32(a: &[u8; 32], b: &[u8; 32]) -> bool {
    let mut diff: u8 = 0;
    for i in 0..32 {
        diff |= a[i] ^ b[i];
    }
    std::hint::black_box(diff) == 0
}

fn encode_hex_32(bytes: &[u8; 32]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(64);
    for &b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    out
}

fn decode_hex_32(raw: &str) -> Option<[u8; 32]> {
    let bytes = raw.as_bytes();
    if bytes.len() != 64 {
        return None;
    }
    let nibble = |c: u8| -> Option<u8> {
        match c {
            b'0'..=b'9' => Some(c - b'0'),
            b'a'..=b'f' => Some(c - b'a' + 10),
            b'A'..=b'F' => Some(c - b'A' + 10),
            _ => None,
        }
    };
    let mut out = [0u8; 32];
    for i in 0..32 {
        let hi = nibble(bytes[i * 2])?;
        let lo = nibble(bytes[i * 2 + 1])?;
        out[i] = (hi << 4) | lo;
    }
    Some(out)
}

fn push_lp(out: &mut Vec<u8>, tag: u8, bytes: &[u8]) {
    out.push(tag);
    out.extend_from_slice(&(bytes.len() as u32).to_be_bytes());
    out.extend_from_slice(bytes);
}

fn push_i64(out: &mut Vec<u8>, tag: u8, value: i64) {
    out.push(tag);
    out.extend_from_slice(&value.to_be_bytes());
}

fn push_u16(out: &mut Vec<u8>, tag: u8, value: u16) {
    out.push(tag);
    out.extend_from_slice(&value.to_be_bytes());
}

// ---------------------------------------------------------------------------
// Configuration parsing & boot validation
// ---------------------------------------------------------------------------

/// Symbolic configuration errors for internal model-vault sealing variables.
/// Messages name environment **keys** only — never values.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SealAuthConfigError {
    #[error(
        "MODEL_VAULT_INTERNAL_AUTH_KEY must be 32..=256 characters of [A-Za-z0-9._~+/=-] without whitespace or control characters"
    )]
    InvalidInternalAuthKey,
    #[error(
        "MODEL_VAULT_SEAL_ORIGIN must be a bare http(s)://<lowercase-host>[:port] origin without path, query, or userinfo"
    )]
    InvalidSealOrigin,
    #[error("MODEL_VAULT_SEAL_HOST must be a non-empty host or IP literal without whitespace or control characters")]
    InvalidSealHost,
    #[error("MODEL_VAULT_SEAL_PORT must be a whole number between 1 and 65535")]
    InvalidSealPort,
}

impl SealAuthConfigError {
    pub const fn static_message(self) -> &'static str {
        match self {
            SealAuthConfigError::InvalidInternalAuthKey => {
                "MODEL_VAULT_INTERNAL_AUTH_KEY must be 32..=256 characters of [A-Za-z0-9._~+/=-] without whitespace or control characters"
            }
            SealAuthConfigError::InvalidSealOrigin => {
                "MODEL_VAULT_SEAL_ORIGIN must be a bare http(s)://<lowercase-host>[:port] origin without path, query, or userinfo"
            }
            SealAuthConfigError::InvalidSealHost => {
                "MODEL_VAULT_SEAL_HOST must be a non-empty host or IP literal without whitespace or control characters"
            }
            SealAuthConfigError::InvalidSealPort => {
                "MODEL_VAULT_SEAL_PORT must be a whole number between 1 and 65535"
            }
        }
    }
}

/// Validate `MODEL_VAULT_INTERNAL_AUTH_KEY`. Unset or empty returns `Ok(None)`;
/// any non-empty malformed value (including unresolved `${{shared.X}}`, short
/// keys, whitespace, or control chars) returns an explicit error.
pub fn parse_internal_auth_key(raw: Option<&str>) -> Result<Option<String>, SealAuthConfigError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(SealAuthConfigError::InvalidInternalAuthKey);
    }
    let valid_len = (MODEL_VAULT_INTERNAL_AUTH_KEY_MIN_LEN..=MODEL_VAULT_INTERNAL_AUTH_KEY_MAX_LEN)
        .contains(&raw.len());
    let valid_charset = raw.bytes().all(|b| {
        b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'~' | b'+' | b'/' | b'=' | b'-')
    });
    if !valid_len || !valid_charset {
        return Err(SealAuthConfigError::InvalidInternalAuthKey);
    }
    Ok(Some(raw.to_string()))
}

pub fn parse_internal_auth_key_os(
    raw: Option<OsString>,
) -> Result<Option<String>, SealAuthConfigError> {
    match raw {
        None => Ok(None),
        Some(os) => {
            let text = os
                .into_string()
                .map_err(|_| SealAuthConfigError::InvalidInternalAuthKey)?;
            parse_internal_auth_key(Some(&text))
        }
    }
}

/// Parse `MODEL_VAULT_SEAL_ORIGIN`: bare `http(s)://<lowercase-host>[:port]`,
/// no trailing slash, no path, no query, no fragment, no userinfo.
pub fn parse_seal_origin(raw: Option<&str>) -> Result<Option<String>, SealAuthConfigError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    if raw.is_empty() {
        return Ok(None);
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return Err(SealAuthConfigError::InvalidSealOrigin);
    }
    let (scheme, rest) = raw
        .split_once("://")
        .ok_or(SealAuthConfigError::InvalidSealOrigin)?;
    if scheme != "http" && scheme != "https" {
        return Err(SealAuthConfigError::InvalidSealOrigin);
    }
    if rest.is_empty()
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.contains('@')
    {
        return Err(SealAuthConfigError::InvalidSealOrigin);
    }
    let (host, port_opt) = if let Some(after_bracket) = rest.strip_prefix('[') {
        let (ipv6, tail) = after_bracket
            .split_once(']')
            .ok_or(SealAuthConfigError::InvalidSealOrigin)?;
        if ipv6.is_empty()
            || !ipv6
                .bytes()
                .all(|b| b.is_ascii_hexdigit() || b == b':' || b == b'.')
            || ipv6 != ipv6.to_ascii_lowercase()
        {
            return Err(SealAuthConfigError::InvalidSealOrigin);
        }
        let port = match tail {
            "" => None,
            t => Some(
                t.strip_prefix(':')
                    .ok_or(SealAuthConfigError::InvalidSealOrigin)?,
            ),
        };
        (format!("[{ipv6}]"), port)
    } else if let Some((h, p)) = rest.split_once(':') {
        (h.to_string(), Some(p))
    } else {
        (rest.to_string(), None)
    };

    if !host.starts_with('[')
        && (host.is_empty()
            || host.len() > 253
            || host != host.to_ascii_lowercase()
            || host.starts_with('.')
            || host.ends_with('.')
            || host.contains("..")
            || !host
                .bytes()
                .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-' || b == b'.'))
    {
        return Err(SealAuthConfigError::InvalidSealOrigin);
    }

    if let Some(port_str) = port_opt {
        if port_str.is_empty() || !port_str.bytes().all(|b| b.is_ascii_digit()) {
            return Err(SealAuthConfigError::InvalidSealOrigin);
        }
        let port = port_str
            .parse::<u16>()
            .map_err(|_| SealAuthConfigError::InvalidSealOrigin)?;
        if port == 0 {
            return Err(SealAuthConfigError::InvalidSealOrigin);
        }
    }
    Ok(Some(raw.to_string()))
}

pub fn parse_seal_origin_os(raw: Option<OsString>) -> Result<Option<String>, SealAuthConfigError> {
    match raw {
        None => Ok(None),
        Some(os) => {
            let text = os
                .into_string()
                .map_err(|_| SealAuthConfigError::InvalidSealOrigin)?;
            parse_seal_origin(Some(&text))
        }
    }
}

/// Parse `MODEL_VAULT_SEAL_HOST` (defaults to `127.0.0.1`).
pub fn parse_seal_host(raw: Option<&str>) -> Result<String, SealAuthConfigError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_MODEL_VAULT_SEAL_HOST.to_string());
    };
    if raw.is_empty() {
        return Ok(DEFAULT_MODEL_VAULT_SEAL_HOST.to_string());
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace()) || raw.len() > 253 {
        return Err(SealAuthConfigError::InvalidSealHost);
    }
    Ok(raw.to_string())
}

pub fn parse_seal_host_os(raw: Option<OsString>) -> Result<String, SealAuthConfigError> {
    match raw {
        None => Ok(DEFAULT_MODEL_VAULT_SEAL_HOST.to_string()),
        Some(os) => {
            let text = os
                .into_string()
                .map_err(|_| SealAuthConfigError::InvalidSealHost)?;
            parse_seal_host(Some(&text))
        }
    }
}

/// Parse `MODEL_VAULT_SEAL_PORT` (defaults to `8091`, valid range `1..=65535`).
pub fn parse_seal_port(raw: Option<&str>) -> Result<u16, SealAuthConfigError> {
    let Some(raw) = raw else {
        return Ok(DEFAULT_MODEL_VAULT_SEAL_PORT);
    };
    if raw.is_empty() {
        return Ok(DEFAULT_MODEL_VAULT_SEAL_PORT);
    }
    if raw.chars().any(|c| c.is_control() || c.is_whitespace())
        || !raw.bytes().all(|b| b.is_ascii_digit())
    {
        return Err(SealAuthConfigError::InvalidSealPort);
    }
    let port = raw
        .parse::<u16>()
        .map_err(|_| SealAuthConfigError::InvalidSealPort)?;
    if port == 0 {
        return Err(SealAuthConfigError::InvalidSealPort);
    }
    Ok(port)
}

pub fn parse_seal_port_os(raw: Option<OsString>) -> Result<u16, SealAuthConfigError> {
    match raw {
        None => Ok(DEFAULT_MODEL_VAULT_SEAL_PORT),
        Some(os) => {
            let text = os
                .into_string()
                .map_err(|_| SealAuthConfigError::InvalidSealPort)?;
            parse_seal_port(Some(&text))
        }
    }
}

/// Enforce key separation: `MODEL_VAULT_INTERNAL_AUTH_KEY` MUST NEVER equal
/// `PROVIDER_LINK_MASTER_KEY` or any other named process secret.
pub fn check_internal_auth_key_separation(
    auth_key: &str,
    provider_link_master_key: Option<&str>,
    other_secrets: &[(&'static str, Option<&str>)],
) -> Result<(), &'static str> {
    if provider_link_master_key == Some(auth_key) {
        return Err("MODEL_VAULT_INTERNAL_AUTH_KEY must not reuse PROVIDER_LINK_MASTER_KEY");
    }
    for &(name, secret) in other_secrets {
        if secret == Some(auth_key) {
            return Err(name);
        }
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Plaintext masking wrapper
// ---------------------------------------------------------------------------

/// Plaintext model credential carried ONLY across the authenticated internal
/// seal request boundary. Scrubbed on drop, always `<redacted>` under `Debug`,
/// and deliberately has no `Display`.
#[derive(Clone, PartialEq, Eq)]
pub struct SealPlaintext(Vec<u8>);

impl SealPlaintext {
    pub fn new(value: impl Into<String>) -> Self {
        SealPlaintext(value.into().into_bytes())
    }

    pub fn expose(&self) -> Result<&str, SealValidationError> {
        std::str::from_utf8(&self.0).map_err(|_| SealValidationError::InvalidPlaintext)
    }
}

impl fmt::Debug for SealPlaintext {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SealPlaintext(<redacted>)")
    }
}

impl Drop for SealPlaintext {
    fn drop(&mut self) {
        scrub_bytes(&mut self.0);
    }
}

impl Serialize for SealPlaintext {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let text = std::str::from_utf8(&self.0)
            .map_err(|_| serde::ser::Error::custom("plaintext must be valid UTF-8"))?;
        serializer.serialize_str(text)
    }
}

impl<'de> Deserialize<'de> for SealPlaintext {
    fn deserialize<D: serde::Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        let text = String::deserialize(deserializer)?;
        Ok(SealPlaintext(text.into_bytes()))
    }
}

// ---------------------------------------------------------------------------
// Wire request & response types (closed world)
// ---------------------------------------------------------------------------

/// Audit & editor attribution metadata verified by the API before requesting
/// sealing. Separated from credential binding scope (`workspace_id` /
/// `owner_member_id`) so installation-scoped team keys bind no tenant or owner.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealAuditContext {
    pub audit_workspace_id: Uuid,
    pub actor_member_id: Uuid,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub via_token_id: Option<Uuid>,
}

/// One fallback hop inside `SealPayload::TeamFallbackChain`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TeamFallbackSealEntry {
    pub credential_row_id: Uuid,
    pub position: i32,
    pub provider: String,
    pub allowed_destination: String,
    pub mode: String,
    pub enabled: bool,
    /// `Some` seals a new bearer at this position; `None` retains the stored
    /// credential already at this position (after origin/destination check).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub plaintext: Option<SealPlaintext>,
}

impl fmt::Debug for TeamFallbackSealEntry {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("TeamFallbackSealEntry")
            .field("credential_row_id", &self.credential_row_id)
            .field("position", &self.position)
            .field("provider", &self.provider)
            .field("allowed_destination", &"<redacted_url>")
            .field("mode", &self.mode)
            .field("enabled", &self.enabled)
            .field("has_plaintext", &self.plaintext.is_some())
            .finish()
    }
}

/// Purpose-specific payload for `POST /internal/v1/model-vault/seal`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SealPayload {
    TeamPrimary {
        #[serde(rename = "credentialRowId")]
        credential_row_id: Uuid,
        provider: String,
        #[serde(rename = "allowedDestination")]
        allowed_destination: String,
        mode: String,
        plaintext: SealPlaintext,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "expectedUpdatedAtMs"
        )]
        expected_updated_at_ms: Option<i64>,
    },
    TeamFallbackChain {
        entries: Vec<TeamFallbackSealEntry>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "expectedUpdatedAtMs"
        )]
        expected_updated_at_ms: Option<i64>,
    },
    PersonalAssigned {
        #[serde(rename = "credentialRowId")]
        credential_row_id: Uuid,
        provider: String,
        #[serde(rename = "allowedDestination")]
        allowed_destination: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        label: Option<String>,
        plaintext: SealPlaintext,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "replaceLinkId"
        )]
        replace_link_id: Option<Uuid>,
    },
    WorkspaceTeam {
        #[serde(rename = "credentialRowId")]
        credential_row_id: Uuid,
        #[serde(rename = "slotKind")]
        slot_kind: WorkspaceTeamSlotKind,
        position: i32,
        provider: String,
        #[serde(rename = "providerFormat")]
        provider_format: String,
        #[serde(rename = "allowedDestination")]
        allowed_destination: String,
        #[serde(rename = "isDirectUrl")]
        is_direct_url: bool,
        #[serde(rename = "billingOrg")]
        billing_org: String,
        #[serde(default, rename = "allowedModels")]
        allowed_models: Vec<String>,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "pricingVersion"
        )]
        pricing_version: Option<String>,
        #[serde(rename = "useTeamAgentReply")]
        use_team_agent_reply: bool,
        #[serde(rename = "useAutomatedWork")]
        use_automated_work: bool,
        #[serde(rename = "useVoiceTranscription")]
        use_voice_transcription: bool,
        #[serde(
            default,
            skip_serializing_if = "Option::is_none",
            rename = "idempotencyKey"
        )]
        idempotency_key: Option<String>,
        plaintext: SealPlaintext,
    },
}

impl fmt::Debug for SealPayload {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            SealPayload::TeamPrimary {
                credential_row_id,
                provider,
                mode,
                ..
            } => f
                .debug_struct("TeamPrimary")
                .field("credential_row_id", credential_row_id)
                .field("provider", provider)
                .field("mode", mode)
                .field("plaintext", &"<redacted>")
                .finish(),
            SealPayload::TeamFallbackChain { entries, .. } => f
                .debug_struct("TeamFallbackChain")
                .field("entries", entries)
                .finish(),
            SealPayload::PersonalAssigned {
                credential_row_id,
                provider,
                label,
                ..
            } => f
                .debug_struct("PersonalAssigned")
                .field("credential_row_id", credential_row_id)
                .field("provider", provider)
                .field("has_label", &label.is_some())
                .field("plaintext", &"<redacted>")
                .finish(),
            SealPayload::WorkspaceTeam {
                credential_row_id,
                slot_kind,
                position,
                provider,
                is_direct_url,
                ..
            } => f
                .debug_struct("WorkspaceTeam")
                .field("credential_row_id", credential_row_id)
                .field("slot_kind", slot_kind)
                .field("position", position)
                .field("provider", provider)
                .field("is_direct_url", is_direct_url)
                .field("plaintext", &"<redacted>")
                .finish(),
        }
    }
}

/// Authenticated internal seal request sent by `momo-server` to `momo-agent-worker`.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelVaultSealRequest {
    pub installation_id: String,
    pub purpose: ModelCredentialPurpose,
    /// Credential binding scope: MUST be `None` for installation-scoped team keys
    /// (`instance_team_primary`, `instance_team_fallback`), and `Some(non-nil)`
    /// for `legacy_personal_assigned`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<Uuid>,
    /// Credential binding scope: MUST be `None` for installation-scoped team keys,
    /// and `Some(non-nil)` for `legacy_personal_assigned`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_member_id: Option<Uuid>,
    pub audit: SealAuditContext,
    pub payload: SealPayload,
    /// The team's keys as one list (#8099): what the writer saw and the order it wants. An older route says neither.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list: Option<KeyListChange>,
}

impl fmt::Debug for ModelVaultSealRequest {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.debug_struct("ModelVaultSealRequest")
            .field("installation_id", &self.installation_id)
            .field("purpose", &self.purpose)
            .field("workspace_id", &self.workspace_id)
            .field("owner_member_id", &self.owner_member_id)
            .field("audit", &self.audit)
            .field("payload", &self.payload)
            .finish()
    }
}

/// Symbolic validation failures for `ModelVaultSealRequest`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SealValidationError {
    #[error("installation identifier does not match this worker")]
    InstallationMismatch,
    #[error("purpose and credential scope do not match")]
    ScopePurposeMismatch,
    #[error("invalid credential row binding field: {0}")]
    InvalidBinding(&'static str),
    #[error("invalid credential plaintext")]
    InvalidPlaintext,
    #[error("invalid fallback chain specification")]
    InvalidChain,
}

impl SealValidationError {
    pub const fn code(self) -> &'static str {
        match self {
            SealValidationError::InstallationMismatch => "installation_id_mismatch",
            SealValidationError::ScopePurposeMismatch => "scope_purpose_mismatch",
            SealValidationError::InvalidBinding(_) => "invalid_seal_binding",
            SealValidationError::InvalidPlaintext => "invalid_seal_plaintext",
            SealValidationError::InvalidChain => "invalid_seal_chain",
        }
    }
}

impl ModelVaultSealRequest {
    /// Validate authoritative ledger binding fields, installation match, and
    /// purpose ↔ scope agreement before any sealing or DB access runs.
    pub fn validate(&self, expected_installation_id: &str) -> Result<(), SealValidationError> {
        validate_installation_id(&self.installation_id)
            .map_err(|_| SealValidationError::InvalidBinding("installation_id"))?;
        if self.installation_id != expected_installation_id {
            return Err(SealValidationError::InstallationMismatch);
        }
        if self.audit.audit_workspace_id.is_nil() {
            return Err(SealValidationError::InvalidBinding("audit_workspace_id"));
        }
        if self.audit.actor_member_id.is_nil() {
            return Err(SealValidationError::InvalidBinding("actor_member_id"));
        }

        match (self.purpose, &self.payload) {
            (
                ModelCredentialPurpose::InstanceTeamPrimary,
                SealPayload::TeamPrimary {
                    credential_row_id,
                    provider,
                    allowed_destination,
                    mode,
                    plaintext,
                    expected_updated_at_ms,
                },
            ) => {
                if self.workspace_id.is_some() || self.owner_member_id.is_some() {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if expected_updated_at_ms.is_some_and(|ms| ms <= 0) {
                    return Err(SealValidationError::InvalidBinding(
                        "expected_updated_at_ms",
                    ));
                }
                if credential_row_id.is_nil() {
                    return Err(SealValidationError::InvalidBinding("credential_row_id"));
                }
                if ProviderFormat::from_label(Some(provider)).is_none() {
                    return Err(SealValidationError::InvalidBinding("provider"));
                }
                if ProviderMode::from_label(mode).is_none() {
                    return Err(SealValidationError::InvalidBinding("mode"));
                }
                validate_destination(allowed_destination)
                    .map_err(|_| SealValidationError::InvalidBinding("allowed_destination"))?;
                validate_raw_api_key(plaintext.expose()?, false)?;
                Ok(())
            }
            (
                ModelCredentialPurpose::InstanceTeamFallback,
                SealPayload::TeamFallbackChain {
                    entries,
                    expected_updated_at_ms,
                },
            ) => {
                if self.workspace_id.is_some() || self.owner_member_id.is_some() {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if expected_updated_at_ms.is_some_and(|ms| ms <= 0) {
                    return Err(SealValidationError::InvalidBinding(
                        "expected_updated_at_ms",
                    ));
                }
                if entries.len() > MAX_CHAIN_ENTRIES {
                    return Err(SealValidationError::InvalidChain);
                }
                let mut seen = HashSet::with_capacity(entries.len());
                for entry in entries {
                    if entry.position < 1 || !seen.insert(entry.position) {
                        return Err(SealValidationError::InvalidChain);
                    }
                    if ProviderFormat::from_label(Some(&entry.provider)).is_none() {
                        return Err(SealValidationError::InvalidBinding("provider"));
                    }
                    if ProviderMode::from_label(&entry.mode).is_none() {
                        return Err(SealValidationError::InvalidBinding("mode"));
                    }
                    validate_destination(&entry.allowed_destination)
                        .map_err(|_| SealValidationError::InvalidBinding("allowed_destination"))?;
                    if let Some(plaintext) = entry.plaintext.as_ref() {
                        if entry.credential_row_id.is_nil() {
                            return Err(SealValidationError::InvalidBinding("credential_row_id"));
                        }
                        validate_raw_api_key(plaintext.expose()?, false)?;
                    }
                }
                Ok(())
            }
            (
                ModelCredentialPurpose::LegacyPersonalAssigned,
                SealPayload::PersonalAssigned {
                    credential_row_id,
                    provider,
                    allowed_destination,
                    label,
                    plaintext,
                    replace_link_id,
                },
            ) => {
                let Some(workspace_id) = self.workspace_id.filter(|id| !id.is_nil()) else {
                    return Err(SealValidationError::ScopePurposeMismatch);
                };
                if replace_link_id.is_some_and(|id| id.is_nil()) {
                    return Err(SealValidationError::InvalidBinding("replace_link_id"));
                }
                if self.owner_member_id.filter(|id| !id.is_nil()).is_none() {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if self.audit.audit_workspace_id != workspace_id {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if credential_row_id.is_nil() {
                    return Err(SealValidationError::InvalidBinding("credential_row_id"));
                }
                if ProviderFormat::from_label(Some(provider)).is_none() {
                    return Err(SealValidationError::InvalidBinding("provider"));
                }
                validate_destination(allowed_destination)
                    .map_err(|_| SealValidationError::InvalidBinding("allowed_destination"))?;
                if let Some(label) = label.as_deref() {
                    let trimmed = label.trim();
                    if trimmed.is_empty()
                        || trimmed.chars().count() > MAX_PERSONAL_LABEL_CHARS
                        || trimmed.chars().any(char::is_control)
                    {
                        return Err(SealValidationError::InvalidBinding("label"));
                    }
                }
                validate_raw_api_key(plaintext.expose()?, true)?;
                Ok(())
            }
            (
                ModelCredentialPurpose::WorkspaceTeamPrimary
                | ModelCredentialPurpose::WorkspaceTeamFallback,
                SealPayload::WorkspaceTeam {
                    credential_row_id,
                    slot_kind,
                    position,
                    provider,
                    provider_format,
                    allowed_destination,
                    billing_org,
                    allowed_models,
                    pricing_version,
                    idempotency_key,
                    plaintext,
                    ..
                },
            ) => {
                let Some(workspace_id) = self.workspace_id.filter(|id| !id.is_nil()) else {
                    return Err(SealValidationError::ScopePurposeMismatch);
                };
                if self.owner_member_id.is_some() {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if self.audit.audit_workspace_id != workspace_id {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if slot_kind.vault_purpose() != self.purpose {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                if credential_row_id.is_nil() {
                    return Err(SealValidationError::InvalidBinding("credential_row_id"));
                }
                validate_workspace_team_slot(*slot_kind, Some(*position))
                    .map_err(|_| SealValidationError::InvalidBinding("position"))?;
                let provider_id = WorkspaceTeamProviderId::parse(provider)
                    .ok_or(SealValidationError::InvalidBinding("provider"))?;
                if ProviderFormat::from_label(Some(provider_format)).is_none() {
                    return Err(SealValidationError::InvalidBinding("provider_format"));
                }
                validate_workspace_team_destination(
                    allowed_destination,
                    provider_id,
                    &EgressPolicy::default(),
                )
                .map_err(|_| SealValidationError::InvalidBinding("allowed_destination"))?;
                normalize_billing_org(billing_org)
                    .map_err(|_| SealValidationError::InvalidBinding("billing_org"))?;
                normalize_allowed_models(allowed_models)
                    .map_err(|_| SealValidationError::InvalidBinding("allowed_models"))?;
                normalize_pricing_version(pricing_version.as_deref())
                    .map_err(|_| SealValidationError::InvalidBinding("pricing_version"))?;
                normalize_idempotency_key(idempotency_key.as_deref())
                    .map_err(|_| SealValidationError::InvalidBinding("idempotency_key"))?;
                validate_raw_api_key(plaintext.expose()?, true)?;
                Ok(())
            }
            _ => Err(SealValidationError::ScopePurposeMismatch),
        }
    }
}

fn validate_raw_api_key(raw: &str, strict_personal: bool) -> Result<(), SealValidationError> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(SealValidationError::InvalidPlaintext);
    }
    if strict_personal {
        let len = trimmed.chars().count();
        if !(MIN_PERSONAL_KEY_CHARS..=MAX_PERSONAL_KEY_CHARS).contains(&len)
            || !trimmed.chars().all(|c| c.is_ascii_graphic())
        {
            return Err(SealValidationError::InvalidPlaintext);
        }
    }
    if LinkCredential::parse(trimmed).kind_label() != "bearer" {
        return Err(SealValidationError::InvalidPlaintext);
    }
    Ok(())
}

/// Non-secret vault reference returned by the worker after sealing and persisting.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedCredentialRef {
    pub credential_row_id: Uuid,
    pub envelope_format: i16,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_generation: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub wrap_generation: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub master_key_ref: Option<String>,
}

/// Masked result of sealing and persisting the instance team primary key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedTeamPrimaryResult {
    pub reference: SealedCredentialRef,
    pub base_url: String,
    pub endpoint_label: String,
    pub mode: String,
    pub provider_format: String,
    pub credential_kind: String,
    pub bearer_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    pub bearer_unsafe: bool,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<Uuid>,
}

/// Masked projection of position 0 (`provider_link`) computed by the worker so
/// the API does not re-open the head envelope when building `PUT …/chain` response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedTeamHeadProjection {
    pub reference: SealedCredentialRef,
    pub mode: String,
    pub base_url: String,
    pub endpoint_label: String,
    pub bearer_configured: bool,
    pub bearer_unavailable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    pub usable: bool,
    pub vault_closed: bool,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<Uuid>,
}

/// Masked projection of one fallback hop (`provider_link_chain`) returned by the worker.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedTeamChainEntryProjection {
    pub reference: SealedCredentialRef,
    pub position: i32,
    pub mode: String,
    pub base_url: String,
    pub endpoint_label: String,
    pub enabled: bool,
    pub bearer_configured: bool,
    pub bearer_unavailable: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    pub usable: bool,
    pub vault_closed: bool,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub updated_by: Option<Uuid>,
}

/// Masked result of replacing `provider_link_chain`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedTeamChainResult {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<SealedTeamHeadProjection>,
    pub entries: Vec<SealedTeamChainEntryProjection>,
    pub enabled_chain_vault_closed: bool,
}

/// Masked result of sealing and issuing one legacy personal assigned key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedPersonalAssignedResult {
    pub reference: SealedCredentialRef,
    pub owner_member_id: Uuid,
    pub format: String,
    pub base_url: String,
    pub endpoint_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    pub status: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issued_by: Option<Uuid>,
    pub issued_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    pub bearer_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
}

/// Masked result of sealing and persisting one workspace team key (#7794 발1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealedWorkspaceTeamResult {
    pub reference: SealedCredentialRef,
    pub workspace_id: Uuid,
    pub slot_kind: WorkspaceTeamSlotKind,
    pub position: i32,
    pub provider: String,
    pub provider_format: String,
    pub endpoint_label: String,
    pub host: String,
    pub is_direct_url: bool,
    pub billing_org: String,
    pub allowed_models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pricing_version: Option<String>,
    pub key_source: String,
    pub use_team_agent_reply: bool,
    pub use_automated_work: bool,
    pub use_voice_transcription: bool,
    pub enabled: bool,
    pub bearer_configured: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    pub revision: i32,
    pub status: String,
    pub created: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

/// Closed response body from `POST /internal/v1/model-vault/seal`.
/// Carries ONLY references and masked state — never plaintext, ciphertext,
/// sealed envelope bytes, fingerprints, or master key material.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModelVaultSealResponse {
    TeamPrimary(SealedTeamPrimaryResult),
    TeamFallbackChain(SealedTeamChainResult),
    PersonalAssigned(SealedPersonalAssignedResult),
    WorkspaceTeam(SealedWorkspaceTeamResult),
}

/// Target credential scope for `POST /internal/v1/model-vault/revoke`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum RevokeTarget {
    TeamPrimary,
    TeamFallbackChain,
    PersonalAssigned {
        #[serde(rename = "workspaceId")]
        workspace_id: Uuid,
        #[serde(rename = "linkId")]
        link_id: Uuid,
    },
    WorkspaceTeam {
        #[serde(rename = "workspaceId")]
        workspace_id: Uuid,
        #[serde(rename = "keyId")]
        key_id: Uuid,
    },
}

/// Closed request body for `POST /internal/v1/model-vault/revoke` (API → worker).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelVaultRevokeRequest {
    pub installation_id: String,
    pub audit: SealAuditContext,
    pub target: RevokeTarget,
    /// As in [`ModelVaultSealRequest::list`].
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub list: Option<KeyListChange>,
}

impl ModelVaultRevokeRequest {
    pub fn validate(&self, expected_installation_id: &str) -> Result<(), SealValidationError> {
        validate_installation_id(&self.installation_id)
            .map_err(|_| SealValidationError::InvalidBinding("installation_id"))?;
        if self.installation_id != expected_installation_id {
            return Err(SealValidationError::InstallationMismatch);
        }
        if self.audit.audit_workspace_id.is_nil() {
            return Err(SealValidationError::InvalidBinding("audit_workspace_id"));
        }
        if self.audit.actor_member_id.is_nil() {
            return Err(SealValidationError::InvalidBinding("actor_member_id"));
        }
        match &self.target {
            RevokeTarget::TeamPrimary | RevokeTarget::TeamFallbackChain => Ok(()),
            RevokeTarget::PersonalAssigned {
                workspace_id,
                link_id,
            } => {
                if workspace_id.is_nil() || link_id.is_nil() {
                    return Err(SealValidationError::InvalidBinding(
                        "personal_revoke_target",
                    ));
                }
                if self.audit.audit_workspace_id != *workspace_id {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                Ok(())
            }
            RevokeTarget::WorkspaceTeam {
                workspace_id,
                key_id,
            } => {
                if workspace_id.is_nil() || key_id.is_nil() {
                    return Err(SealValidationError::InvalidBinding(
                        "workspace_team_revoke_target",
                    ));
                }
                if self.audit.audit_workspace_id != *workspace_id {
                    return Err(SealValidationError::ScopePurposeMismatch);
                }
                Ok(())
            }
        }
    }
}

/// Non-secret metadata returned by the worker after revoking a personal assigned key.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevokedPersonalAssignedResult {
    pub link_id: Uuid,
    pub owner_member_id: Uuid,
    pub format: String,
    pub base_url: String,
    pub endpoint_label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub issued_by: Option<Uuid>,
    pub issued_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

/// Closed response body from `POST /internal/v1/model-vault/revoke`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum ModelVaultRevokeResponse {
    TeamPrimary {
        deleted: bool,
    },
    TeamFallbackChain {
        #[serde(rename = "deletedCount")]
        deleted_count: u64,
    },
    PersonalAssigned(RevokedPersonalAssignedResult),
    WorkspaceTeam(Box<SealedWorkspaceTeamResult>),
}

/// Symbolic error payload returned by the worker seal door on 4xx/5xx.
/// Never carries secrets, plaintexts, or raw error strings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SealErrorBody {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub position: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub from: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
}

// ---------------------------------------------------------------------------
// Mutual HMAC-SHA256 request & response authentication
// ---------------------------------------------------------------------------

/// Authentication headers attached to every internal seal request.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealRequestAuthHeaders {
    pub timestamp_secs: i64,
    pub expires_at_secs: i64,
    pub nonce: String,
    pub installation_id: String,
    pub signature_hex: String,
}

/// Authentication headers attached to every internal seal response.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SealResponseAuthHeaders {
    pub timestamp_secs: i64,
    pub nonce: String,
    pub installation_id: String,
    pub signature_hex: String,
}

/// Symbolic mutual-authentication errors.
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum SealAuthError {
    #[error("missing internal seal authentication headers")]
    MissingCredentials,
    #[error("malformed internal seal authentication header")]
    MalformedHeader,
    #[error("internal seal request or response has expired")]
    Expired,
    #[error("internal seal installation identifier mismatch")]
    InstallationMismatch,
    #[error("internal seal nonce mismatch")]
    NonceMismatch,
    #[error("internal seal authentication signature rejected")]
    InvalidSignature,
    #[error("internal seal nonce was already used")]
    ReplayedNonce,
}

impl SealAuthError {
    pub const fn code(self) -> &'static str {
        match self {
            SealAuthError::MissingCredentials => "missing_internal_auth",
            SealAuthError::MalformedHeader => "malformed_internal_auth",
            SealAuthError::Expired => "expired_internal_auth",
            SealAuthError::InstallationMismatch => "installation_id_mismatch",
            SealAuthError::NonceMismatch => "nonce_mismatch",
            SealAuthError::InvalidSignature => "invalid_internal_auth",
            SealAuthError::ReplayedNonce => "replayed_internal_auth",
        }
    }
}

/// Generate a fresh 128-bit CSPRNG hex nonce for one internal seal request.
pub fn generate_seal_nonce() -> Result<String, &'static str> {
    let mut bytes = [0u8; 16];
    getrandom::getrandom(&mut bytes).map_err(|_| "os entropy unavailable")?;
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut out = String::with_capacity(32);
    for b in bytes {
        out.push(HEX[(b >> 4) as usize] as char);
        out.push(HEX[(b & 0x0f) as usize] as char);
    }
    Ok(out)
}

fn validate_nonce(nonce: &str) -> Result<(), SealAuthError> {
    if !(16..=64).contains(&nonce.len())
        || !nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err(SealAuthError::MalformedHeader);
    }
    Ok(())
}

fn request_signing_bytes(
    method: &str,
    path: &str,
    timestamp_secs: i64,
    expires_at_secs: i64,
    nonce: &str,
    installation_id: &str,
    body_bytes: &[u8],
) -> Vec<u8> {
    let body_hash: [u8; 32] = Sha256::digest(body_bytes).into();
    let mut msg = Vec::with_capacity(192 + installation_id.len());
    msg.extend_from_slice(REQ_SIGN_DOMAIN);
    push_lp(&mut msg, 0x01, method.as_bytes());
    push_lp(&mut msg, 0x02, path.as_bytes());
    push_i64(&mut msg, 0x03, timestamp_secs);
    push_i64(&mut msg, 0x04, expires_at_secs);
    push_lp(&mut msg, 0x05, nonce.as_bytes());
    push_lp(&mut msg, 0x06, installation_id.as_bytes());
    push_lp(&mut msg, 0x07, &body_hash);
    msg
}

fn response_signing_bytes(
    status_code: u16,
    timestamp_secs: i64,
    nonce: &str,
    installation_id: &str,
    body_bytes: &[u8],
) -> Vec<u8> {
    let body_hash: [u8; 32] = Sha256::digest(body_bytes).into();
    let mut msg = Vec::with_capacity(160 + installation_id.len());
    msg.extend_from_slice(RES_SIGN_DOMAIN);
    push_u16(&mut msg, 0x01, status_code);
    push_i64(&mut msg, 0x02, timestamp_secs);
    push_lp(&mut msg, 0x03, nonce.as_bytes());
    push_lp(&mut msg, 0x04, installation_id.as_bytes());
    push_lp(&mut msg, 0x05, &body_hash);
    msg
}

/// Sign an outbound internal seal request (API → worker).
#[allow(clippy::too_many_arguments)]
pub fn sign_seal_request(
    auth_key: &str,
    method: &str,
    path: &str,
    timestamp_secs: i64,
    expires_at_secs: i64,
    nonce: &str,
    installation_id: &str,
    body_bytes: &[u8],
) -> SealRequestAuthHeaders {
    let mut req_key = hmac_sha256(auth_key.as_bytes(), REQ_SUBKEY_DOMAIN);
    let msg = request_signing_bytes(
        method,
        path,
        timestamp_secs,
        expires_at_secs,
        nonce,
        installation_id,
        body_bytes,
    );
    let mac = hmac_sha256(&req_key, &msg);
    scrub_bytes(&mut req_key);
    SealRequestAuthHeaders {
        timestamp_secs,
        expires_at_secs,
        nonce: nonce.to_string(),
        installation_id: installation_id.to_string(),
        signature_hex: encode_hex_32(&mac),
    }
}

/// Verify an inbound internal seal request on `momo-agent-worker`.
pub fn verify_seal_request(
    auth_key: &str,
    expected_installation_id: &str,
    method: &str,
    path: &str,
    headers: &SealRequestAuthHeaders,
    body_bytes: &[u8],
    now_secs: i64,
) -> Result<(), SealAuthError> {
    validate_nonce(&headers.nonce)?;
    validate_installation_id(&headers.installation_id)
        .map_err(|_| SealAuthError::MalformedHeader)?;
    if headers.expires_at_secs < headers.timestamp_secs
        || headers
            .expires_at_secs
            .saturating_sub(headers.timestamp_secs)
            > MODEL_VAULT_SEAL_MAX_REQUEST_TTL_SECS
        || now_secs > headers.expires_at_secs
        || headers.timestamp_secs > now_secs.saturating_add(MODEL_VAULT_SEAL_MAX_CLOCK_SKEW_SECS)
    {
        return Err(SealAuthError::Expired);
    }
    // #7235 (security review of #6665): compare the signature before the installation id, so an
    // unauthenticated caller cannot learn which installation id this door expects.
    let provided = decode_hex_32(&headers.signature_hex).ok_or(SealAuthError::MalformedHeader)?;
    let mut req_key = hmac_sha256(auth_key.as_bytes(), REQ_SUBKEY_DOMAIN);
    let msg = request_signing_bytes(
        method,
        path,
        headers.timestamp_secs,
        headers.expires_at_secs,
        &headers.nonce,
        &headers.installation_id,
        body_bytes,
    );
    let expected = hmac_sha256(&req_key, &msg);
    scrub_bytes(&mut req_key);
    if !ct_eq_32(&expected, &provided) {
        return Err(SealAuthError::InvalidSignature);
    }
    if headers.installation_id != expected_installation_id {
        return Err(SealAuthError::InstallationMismatch);
    }
    Ok(())
}

/// Sign an internal seal response (worker → API, mutual authentication).
pub fn sign_seal_response(
    auth_key: &str,
    status_code: u16,
    timestamp_secs: i64,
    request_nonce: &str,
    installation_id: &str,
    body_bytes: &[u8],
) -> SealResponseAuthHeaders {
    let mut res_key = hmac_sha256(auth_key.as_bytes(), RES_SUBKEY_DOMAIN);
    let msg = response_signing_bytes(
        status_code,
        timestamp_secs,
        request_nonce,
        installation_id,
        body_bytes,
    );
    let mac = hmac_sha256(&res_key, &msg);
    scrub_bytes(&mut res_key);
    SealResponseAuthHeaders {
        timestamp_secs,
        nonce: request_nonce.to_string(),
        installation_id: installation_id.to_string(),
        signature_hex: encode_hex_32(&mac),
    }
}

/// Verify an internal seal response on `momo-server` (mutual authentication).
pub fn verify_seal_response(
    auth_key: &str,
    expected_installation_id: &str,
    expected_request_nonce: &str,
    status_code: u16,
    headers: &SealResponseAuthHeaders,
    body_bytes: &[u8],
    now_secs: i64,
) -> Result<(), SealAuthError> {
    validate_nonce(&headers.nonce)?;
    validate_installation_id(&headers.installation_id)
        .map_err(|_| SealAuthError::MalformedHeader)?;
    if headers.nonce != expected_request_nonce {
        return Err(SealAuthError::NonceMismatch);
    }
    if headers.installation_id != expected_installation_id {
        return Err(SealAuthError::InstallationMismatch);
    }
    if now_secs.saturating_sub(headers.timestamp_secs).abs() > MODEL_VAULT_SEAL_MAX_REQUEST_TTL_SECS
    {
        return Err(SealAuthError::Expired);
    }
    let provided = decode_hex_32(&headers.signature_hex).ok_or(SealAuthError::MalformedHeader)?;
    let mut res_key = hmac_sha256(auth_key.as_bytes(), RES_SUBKEY_DOMAIN);
    let msg = response_signing_bytes(
        status_code,
        headers.timestamp_secs,
        &headers.nonce,
        &headers.installation_id,
        body_bytes,
    );
    let expected = hmac_sha256(&res_key, &msg);
    scrub_bytes(&mut res_key);
    if !ct_eq_32(&expected, &provided) {
        return Err(SealAuthError::InvalidSignature);
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const AUTH_KEY: &str = "a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6";
    const OTHER_KEY: &str = "9999888877776666555544443333222211110000abcdef01";
    const INST_A: &str = "inst-seal-test-alpha";
    const INST_B: &str = "inst-seal-test-beta";

    fn sample_primary_request() -> ModelVaultSealRequest {
        ModelVaultSealRequest {
            installation_id: INST_A.to_string(),
            list: None,
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            workspace_id: None,
            owner_member_id: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::from_u128(0x10),
                actor_member_id: Uuid::from_u128(0x20),
                via_token_id: None,
            },
            payload: SealPayload::TeamPrimary {
                credential_row_id: Uuid::from_u128(0x30),
                provider: "openai".to_string(),
                allowed_destination: "https://api.openai.com/v1".to_string(),
                mode: "external-hermes".to_string(),
                plaintext: SealPlaintext::new("sk-CANARY_SEAL_PLAINTEXT_6665"),
                expected_updated_at_ms: None,
            },
        }
    }

    #[test]
    fn mutual_hmac_accepts_valid_and_rejects_wrong_key_expired_other_inst_and_tamper() {
        let now = 1_765_000_000;
        let body = b"{\"ok\":true}";
        let nonce = generate_seal_nonce().unwrap();
        let headers = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            now,
            now + 30,
            &nonce,
            INST_A,
            body,
        );

        // Positive control.
        verify_seal_request(
            AUTH_KEY,
            INST_A,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            &headers,
            body,
            now + 5,
        )
        .expect("valid request must pass");

        // Wrong key.
        assert_eq!(
            verify_seal_request(
                OTHER_KEY,
                INST_A,
                "POST",
                MODEL_VAULT_SEAL_PATH,
                &headers,
                body,
                now + 5,
            ),
            Err(SealAuthError::InvalidSignature)
        );

        // Expired.
        assert_eq!(
            verify_seal_request(
                AUTH_KEY,
                INST_A,
                "POST",
                MODEL_VAULT_SEAL_PATH,
                &headers,
                body,
                now + 31,
            ),
            Err(SealAuthError::Expired)
        );

        // Another installation_id (even signed with the right key for INST_B).
        let other_inst_headers = sign_seal_request(
            AUTH_KEY,
            "POST",
            MODEL_VAULT_SEAL_PATH,
            now,
            now + 30,
            &nonce,
            INST_B,
            body,
        );
        assert_eq!(
            verify_seal_request(
                AUTH_KEY,
                INST_A,
                "POST",
                MODEL_VAULT_SEAL_PATH,
                &other_inst_headers,
                body,
                now + 5,
            ),
            Err(SealAuthError::InstallationMismatch)
        );
        // #7235: a wrong key naming another installation is refused on its signature first, so
        // the reply never tells an unauthenticated caller which installation id is expected.
        let wrong_key_other_inst = sign_seal_request(
            "a-different-internal-auth-key-of-32+chars",
            "POST",
            MODEL_VAULT_SEAL_PATH,
            now,
            now + 30,
            &nonce,
            INST_B,
            body,
        );
        assert_eq!(
            verify_seal_request(
                AUTH_KEY,
                INST_A,
                "POST",
                MODEL_VAULT_SEAL_PATH,
                &wrong_key_other_inst,
                body,
                now + 5,
            ),
            Err(SealAuthError::InvalidSignature)
        );

        // Tampered body.
        assert_eq!(
            verify_seal_request(
                AUTH_KEY,
                INST_A,
                "POST",
                MODEL_VAULT_SEAL_PATH,
                &headers,
                b"{\"ok\":false}",
                now + 5,
            ),
            Err(SealAuthError::InvalidSignature)
        );

        // Response mutual auth: positive + wrong key + wrong nonce + wrong installation + expired.
        let res_body = b"{\"kind\":\"team_primary\"}";
        let res_headers = sign_seal_response(AUTH_KEY, 200, now + 1, &nonce, INST_A, res_body);
        verify_seal_response(
            AUTH_KEY,
            INST_A,
            &nonce,
            200,
            &res_headers,
            res_body,
            now + 2,
        )
        .expect("valid response must pass");
        assert_eq!(
            verify_seal_response(
                OTHER_KEY,
                INST_A,
                &nonce,
                200,
                &res_headers,
                res_body,
                now + 2
            ),
            Err(SealAuthError::InvalidSignature)
        );
        assert_eq!(
            verify_seal_response(
                AUTH_KEY,
                INST_A,
                "00000000000000000000000000000000",
                200,
                &res_headers,
                res_body,
                now + 2,
            ),
            Err(SealAuthError::NonceMismatch)
        );
        assert_eq!(
            verify_seal_response(
                AUTH_KEY,
                INST_B,
                &nonce,
                200,
                &res_headers,
                res_body,
                now + 2
            ),
            Err(SealAuthError::InstallationMismatch)
        );
        assert_eq!(
            verify_seal_response(
                AUTH_KEY,
                INST_A,
                &nonce,
                200,
                &res_headers,
                res_body,
                now + 120,
            ),
            Err(SealAuthError::Expired)
        );
    }

    #[test]
    fn purpose_and_scope_mismatch_is_rejected_and_debug_never_leaks_plaintext() {
        let valid = sample_primary_request();
        valid.validate(INST_A).expect("valid team primary");

        // Debug redaction check.
        let dbg = format!("{valid:?}");
        assert!(
            !dbg.contains("CANARY_SEAL_PLAINTEXT_6665"),
            "plaintext leaked in Debug: {dbg}"
        );

        // Installation purpose with workspace_id -> rejected.
        let mut with_ws = sample_primary_request();
        with_ws.workspace_id = Some(Uuid::from_u128(1));
        assert_eq!(
            with_ws.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        // Installation purpose with owner_member_id -> rejected.
        let mut with_owner = sample_primary_request();
        with_owner.owner_member_id = Some(Uuid::from_u128(2));
        assert_eq!(
            with_owner.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        // Fallback purpose with workspace/owner -> rejected.
        let bad_fallback = ModelVaultSealRequest {
            installation_id: INST_A.to_string(),
            list: None,
            purpose: ModelCredentialPurpose::InstanceTeamFallback,
            workspace_id: Some(Uuid::from_u128(1)),
            owner_member_id: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::from_u128(1),
                actor_member_id: Uuid::from_u128(2),
                via_token_id: None,
            },
            payload: SealPayload::TeamFallbackChain {
                entries: vec![],
                expected_updated_at_ms: None,
            },
        };
        assert_eq!(
            bad_fallback.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        // Personal assigned missing owner_member_id -> rejected.
        let ws = Uuid::from_u128(0x100);
        let missing_owner = ModelVaultSealRequest {
            installation_id: INST_A.to_string(),
            list: None,
            purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
            workspace_id: Some(ws),
            owner_member_id: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: Uuid::from_u128(0x200),
                via_token_id: None,
            },
            payload: SealPayload::PersonalAssigned {
                credential_row_id: Uuid::from_u128(0x300),
                provider: "openai".to_string(),
                allowed_destination: "https://api.openai.com/v1".to_string(),
                label: None,
                plaintext: SealPlaintext::new("sk-personal-valid-key-1234"),
                replace_link_id: None,
            },
        };
        assert_eq!(
            missing_owner.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        // Personal assigned missing workspace_id -> rejected.
        let mut missing_ws = missing_owner.clone();
        missing_ws.workspace_id = None;
        missing_ws.owner_member_id = Some(Uuid::from_u128(0x201));
        assert_eq!(
            missing_ws.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        // Personal assigned with both ws and owner -> accepted.
        let mut good_personal = missing_owner;
        good_personal.owner_member_id = Some(Uuid::from_u128(0x201));
        good_personal.validate(INST_A).expect("valid personal");

        // Wrong installation_id in body -> rejected.
        assert_eq!(
            good_personal.validate(INST_B),
            Err(SealValidationError::InstallationMismatch)
        );
    }

    #[test]
    fn config_parsers_enforce_origin_key_format_and_master_separation() {
        assert_eq!(parse_internal_auth_key(None).unwrap(), None);
        assert_eq!(parse_internal_auth_key(Some("")).unwrap(), None);
        assert_eq!(
            parse_internal_auth_key(Some(AUTH_KEY)).unwrap().as_deref(),
            Some(AUTH_KEY)
        );
        assert_eq!(
            parse_internal_auth_key(Some("too-short")),
            Err(SealAuthConfigError::InvalidInternalAuthKey)
        );
        assert_eq!(
            parse_internal_auth_key(Some("${{shared.MODEL_VAULT_INTERNAL_AUTH_KEY}}")),
            Err(SealAuthConfigError::InvalidInternalAuthKey)
        );
        assert_eq!(
            parse_internal_auth_key(Some(&format!("{AUTH_KEY}\n"))),
            Err(SealAuthConfigError::InvalidInternalAuthKey)
        );

        assert_eq!(
            parse_seal_origin(Some("http://agent-worker:8091"))
                .unwrap()
                .as_deref(),
            Some("http://agent-worker:8091")
        );
        assert_eq!(
            parse_seal_origin(Some("http://agent-worker.railway.internal:8091"))
                .unwrap()
                .as_deref(),
            Some("http://agent-worker.railway.internal:8091")
        );
        assert_eq!(
            parse_seal_origin(Some("http://127.0.0.1:8091"))
                .unwrap()
                .as_deref(),
            Some("http://127.0.0.1:8091")
        );
        for bad in [
            "http://agent-worker:8091/",
            "http://agent-worker:8091/path",
            "http://user:pass@agent-worker:8091",
            "ftp://agent-worker:8091",
            "http://AGENT-WORKER:8091",
            "http://agent-worker:0",
        ] {
            assert_eq!(
                parse_seal_origin(Some(bad)),
                Err(SealAuthConfigError::InvalidSealOrigin),
                "{bad}"
            );
        }

        assert!(check_internal_auth_key_separation(AUTH_KEY, Some(AUTH_KEY), &[]).is_err());
        assert!(check_internal_auth_key_separation(AUTH_KEY, Some(OTHER_KEY), &[]).is_ok());
    }

    #[test]
    fn revoke_request_validates_installation_scope_and_roundtrips_json() {
        let ws = Uuid::new_v4();
        let actor = Uuid::new_v4();
        let link = Uuid::new_v4();
        let valid_team = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::TeamPrimary,
        };
        assert_eq!(valid_team.validate(INST_A), Ok(()));
        assert_eq!(
            valid_team.validate(INST_B),
            Err(SealValidationError::InstallationMismatch)
        );

        let valid_personal = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::PersonalAssigned {
                workspace_id: ws,
                link_id: link,
            },
        };
        assert_eq!(valid_personal.validate(INST_A), Ok(()));
        let bytes = serde_json::to_vec(&valid_personal).expect("serialize");
        let parsed: ModelVaultRevokeRequest = serde_json::from_slice(&bytes).expect("deserialize");
        assert_eq!(parsed, valid_personal);

        let cross_ws = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::new_v4(),
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::PersonalAssigned {
                workspace_id: ws,
                link_id: link,
            },
        };
        assert_eq!(
            cross_ws.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        let nil_link = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::PersonalAssigned {
                workspace_id: ws,
                link_id: Uuid::nil(),
            },
        };
        assert_eq!(
            nil_link.validate(INST_A),
            Err(SealValidationError::InvalidBinding(
                "personal_revoke_target"
            ))
        );

        let key_id = Uuid::new_v4();
        let valid_ws_team = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::WorkspaceTeam {
                workspace_id: ws,
                key_id,
            },
        };
        assert_eq!(valid_ws_team.validate(INST_A), Ok(()));
        let ws_bytes = serde_json::to_vec(&valid_ws_team).expect("serialize ws team revoke");
        let parsed_ws: ModelVaultRevokeRequest =
            serde_json::from_slice(&ws_bytes).expect("deserialize ws team revoke");
        assert_eq!(parsed_ws, valid_ws_team);

        let cross_ws_team = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: Uuid::new_v4(),
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::WorkspaceTeam {
                workspace_id: ws,
                key_id,
            },
        };
        assert_eq!(
            cross_ws_team.validate(INST_A),
            Err(SealValidationError::ScopePurposeMismatch)
        );

        let nil_ws_key = ModelVaultRevokeRequest {
            installation_id: INST_A.to_string(),
            list: None,
            audit: SealAuditContext {
                audit_workspace_id: ws,
                actor_member_id: actor,
                via_token_id: None,
            },
            target: RevokeTarget::WorkspaceTeam {
                workspace_id: ws,
                key_id: Uuid::nil(),
            },
        };
        assert_eq!(
            nil_ws_key.validate(INST_A),
            Err(SealValidationError::InvalidBinding(
                "workspace_team_revoke_target"
            ))
        );
    }
}
