//! The connection-check probe operation of the internal model vault door — ADR-0228 D4 금1 ②-2
//! (#7436).
//!
//! The API checks operator authorization, applies the per-operator rate limit, and decides the
//! three configuration verdicts that need no socket (`hop_disabled`, `not_external_provider`,
//! `provider_not_configured`). For hops that actually need a live provider read, the API sends one
//! mutually-authenticated internal request (`POST /internal/v1/model-vault/probe`) to
//! `momo-agent-worker`, which alone opens the sealed envelopes, enforces fail-closed v2 reading,
//! runs the egress-guarded probe, and caches per-link reports. Neither side ever puts a key on
//! this wire: the answer carries only machine verdicts, sanitized model ids, and provider-stated
//! numbers.

use std::collections::HashSet;

use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::chain::MAX_CHAIN_ENTRIES;
use crate::model_vault::validate_installation_id;

/// Private path on the worker's internal door.
pub const MODEL_VAULT_PROBE_PATH: &str = "/internal/v1/model-vault/probe";
/// Request body ceiling: installation id, optional scope field, and at most 9 hop positions.
pub const MODEL_VAULT_PROBE_MAX_BODY_BYTES: usize = 16 * 1024;
/// Response body ceiling: up to 9 hop reports, each with bounded sanitized model ids and numbers.
pub const MODEL_VAULT_PROBE_MAX_RESPONSE_BYTES: usize = 512 * 1024;

/// What the API asks the worker's internal door.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelVaultProbeRequest {
    pub installation_id: String,
    /// Scope binding: team links are installation-scoped, so this MUST be `None`. Supplying any
    /// workspace scope is refused with `scope_purpose_mismatch` and 0 provider calls.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub workspace_id: Option<Uuid>,
    /// Cascade positions the API decided need a live check (`0` = primary/env, `>= 1` = chain).
    pub positions: Vec<i32>,
    /// Read each key's list of models and write down what it said of the key, in place of the connection check (#8099).
    /// The answer then holds no entry: the API reads the tables.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub list: bool,
}

/// Symbolic validation errors for [`ModelVaultProbeRequest`].
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
pub enum ProbeValidationError {
    #[error("installation identifier does not match this worker")]
    InstallationMismatch,
    #[error("purpose and credential scope do not match")]
    ScopePurposeMismatch,
    #[error("invalid internal probe request payload")]
    InvalidRequest,
}

impl ProbeValidationError {
    pub const fn code(self) -> &'static str {
        match self {
            ProbeValidationError::InstallationMismatch => "installation_id_mismatch",
            ProbeValidationError::ScopePurposeMismatch => "scope_purpose_mismatch",
            ProbeValidationError::InvalidRequest => "invalid_probe_request",
        }
    }
}

impl ModelVaultProbeRequest {
    /// Validate installation id, installation-only scope, and requested hop positions before any
    /// DB read, decryption, or outbound probe runs.
    pub fn validate(&self, expected_installation_id: &str) -> Result<(), ProbeValidationError> {
        validate_installation_id(&self.installation_id)
            .map_err(|_| ProbeValidationError::InvalidRequest)?;
        if self.installation_id != expected_installation_id {
            return Err(ProbeValidationError::InstallationMismatch);
        }
        if self.workspace_id.is_some() {
            return Err(ProbeValidationError::ScopePurposeMismatch);
        }
        if self.positions.is_empty() || self.positions.len() > MAX_CHAIN_ENTRIES + 1 {
            return Err(ProbeValidationError::InvalidRequest);
        }
        let mut seen = HashSet::with_capacity(self.positions.len());
        for &position in &self.positions {
            if position < 0 || !seen.insert(position) {
                return Err(ProbeValidationError::InvalidRequest);
            }
        }
        Ok(())
    }
}

/// Closed outcome vocabulary matching `ProviderProbeDetailDto::outcome`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeDoorOutcome {
    Ok,
    Rejected,
    Unreachable,
    RateLimited,
    NoCredit,
    Unknown,
}

impl ProbeDoorOutcome {
    pub const fn as_str(self) -> &'static str {
        match self {
            ProbeDoorOutcome::Ok => "ok",
            ProbeDoorOutcome::Rejected => "rejected",
            ProbeDoorOutcome::Unreachable => "unreachable",
            ProbeDoorOutcome::RateLimited => "rate_limited",
            ProbeDoorOutcome::NoCredit => "no_credit",
            ProbeDoorOutcome::Unknown => "unknown",
        }
    }
}

/// Closed probe method vocabulary matching `ProviderProbeDetailDto::method`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProbeDoorMethod {
    Models,
    Key,
}

impl ProbeDoorMethod {
    pub const fn as_str(self) -> &'static str {
        match self {
            ProbeDoorMethod::Models => "models",
            ProbeDoorMethod::Key => "key",
        }
    }
}

/// Closed rate-limit header family matching `ProviderRateLimitDto::source`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum ProbeDoorRateLimitSource {
    #[serde(rename = "x-ratelimit")]
    XRateLimit,
    #[serde(rename = "anthropic-ratelimit")]
    AnthropicRateLimit,
}

impl ProbeDoorRateLimitSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            ProbeDoorRateLimitSource::XRateLimit => "x-ratelimit",
            ProbeDoorRateLimitSource::AnthropicRateLimit => "anthropic-ratelimit",
        }
    }
}

/// Rate-limit numbers stated by the provider's headers.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeDoorRateLimit {
    pub source: ProbeDoorRateLimitSource,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub requests_remaining: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_limit: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tokens_remaining: Option<u64>,
}

/// Older APIs reject unknown JSON fields. Only opt in to extra response fields
/// via a header, since older workers also reject unknown request fields.
pub const KEY_TIMING_HEADER: &str = "x-momo-probe-key-timing";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum KeyLimitReset {
    Daily,
    Weekly,
    Monthly,
}

/// OpenRouter `GET /key` credit and timing.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeDoorKeyCredit {
    #[serde(default)]
    pub limit: Option<f64>,
    #[serde(default)]
    pub limit_remaining: Option<f64>,
    #[serde(default)]
    pub usage: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub usage_monthly: Option<f64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub is_free_tier: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limit_reset: Option<KeyLimitReset>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at_ms: Option<i64>,
}

/// OpenRouter `GET /credits` account credit numbers.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeDoorAccountCredit {
    pub total_credits: f64,
    pub total_usage: f64,
}

/// Per-hop live probe detail returned by the worker door (numbers and sanitized model ids only).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeDoorDetail {
    pub outcome: ProbeDoorOutcome,
    pub method: ProbeDoorMethod,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub http_status: Option<u16>,
    pub latency_ms: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_count: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model_ids: Option<Vec<String>>,
    #[serde(default)]
    pub model_ids_truncated: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rate_limit: Option<ProbeDoorRateLimit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub retry_after_seconds: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credit: Option<ProbeDoorKeyCredit>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub account_credit: Option<ProbeDoorAccountCredit>,
    #[serde(default)]
    pub account_credit_needs_management_key: bool,
    pub probed_at_ms: i64,
    pub cached: bool,
}

/// One hop's connection-check verdict returned by the worker door.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeDoorEntry {
    pub position: i32,
    pub source: String,
    pub mode: String,
    pub endpoint_label: String,
    pub enabled: bool,
    pub ok: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub disposition: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub probe: Option<ProbeDoorDetail>,
}

/// Resolved head metadata returned when position 0 was requested.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ProbeDoorHeadMeta {
    pub source: String,
    pub mode: String,
    pub endpoint_label: String,
}

/// Signed response from `POST /internal/v1/model-vault/probe`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ModelVaultProbeResponse {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub head: Option<ProbeDoorHeadMeta>,
    pub entries: Vec<ProbeDoorEntry>,
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn probe_request_validation_enforces_installation_scope_and_positions() {
        let valid = ModelVaultProbeRequest {
            installation_id: "inst-7436".to_string(),
            workspace_id: None,
            positions: vec![0, 1],
            list: false,
        };
        assert_eq!(valid.validate("inst-7436"), Ok(()));

        assert_eq!(
            valid.validate("inst-other"),
            Err(ProbeValidationError::InstallationMismatch)
        );

        let wrong_scope = ModelVaultProbeRequest {
            workspace_id: Some(Uuid::from_u128(1)),
            ..valid.clone()
        };
        assert_eq!(
            wrong_scope.validate("inst-7436"),
            Err(ProbeValidationError::ScopePurposeMismatch)
        );

        for bad_positions in [
            vec![],
            vec![-1],
            vec![0, 0],
            (0..=(MAX_CHAIN_ENTRIES as i32 + 1)).collect(),
        ] {
            let bad = ModelVaultProbeRequest {
                positions: bad_positions,
                ..valid.clone()
            };
            assert_eq!(
                bad.validate("inst-7436"),
                Err(ProbeValidationError::InvalidRequest)
            );
        }
    }
}
