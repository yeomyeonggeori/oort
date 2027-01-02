//! Team provider cascade decryption and live connection probing behind the worker's internal model
//! vault door — ADR-0228 D4 금1 ②-2 (#7436).
//!
//! Moved out of `momo-server/src/routes/provider_link.rs` so the API process never opens a model
//! key envelope. The API checks operator authority, rate limits, and configuration verdicts
//! (`hop_disabled`, `not_external_provider`, `provider_not_configured`); the worker opens the
//! sealed envelopes (fail-closed on any v2 auth failure, unknown format, or unknown generation
//! with zero fallback to legacy, env, or backup hops), runs the egress-guarded read-only probe,
//! and caches per-link reports inside [`DEFAULT_PROBE_CACHE_TTL`].

use std::collections::HashSet;
use std::sync::Arc;
use std::time::Duration;

use momo_provider_probe::{
    GuardedProviderProbe, ProbeCache, ProbeCredential, ProbeMethod, ProbeOutcome, ProbeReport,
    ProbeTarget, ProviderProbe,
};
use momo_settings::{
    cascade_plan, check_absent_master_key_with_policy, classify_probe_reason,
    decrypt_chain_entry_for_vault, decrypt_link_for_vault, redacted_endpoint_label, resolve_link,
    CascadeHop, DecryptedProviderLink, EgressPolicy, LinkCredential, ModelOpenError,
    ModelVaultConfig, ModelVaultProbeResponse, ProbeDoorAccountCredit, ProbeDoorDetail,
    ProbeDoorEntry, ProbeDoorHeadMeta, ProbeDoorKeyCredit, ProbeDoorMethod, ProbeDoorOutcome,
    ProbeDoorRateLimit, ProbeDoorRateLimitSource, ProviderConfig, ProviderMode, ProviderSource,
    ResolvedProvider, StoredChainEntry, StoredProviderLink,
};

/// Per-hop request timeout for live connection checks (matches `provider_link::PROBE_TIMEOUT`).
pub const DEFAULT_PROBE_HOP_TIMEOUT: Duration = Duration::from_secs(10);
/// Per-link report reuse window (matches `provider_link::PROBE_CACHE_TTL`).
pub const DEFAULT_PROBE_CACHE_TTL: Duration = Duration::from_secs(20);

const PROBE_NOT_RUN: &str = "probe_not_run";

/// What the connection-check probe operation needs besides the vault (#7436): the egress-guarded
/// probe client, the per-link reuse cache, and the environment trio the head falls back to when
/// no DB link is stored.
#[derive(Clone)]
pub struct ProbeDoorDeps {
    pub probe: Arc<dyn ProviderProbe>,
    pub cache: Arc<ProbeCache>,
    pub env_provider: ProviderConfig,
}

impl ProbeDoorDeps {
    pub fn new(probe: Arc<dyn ProviderProbe>, env_provider: ProviderConfig) -> Self {
        Self::with_cache_ttl(probe, env_provider, DEFAULT_PROBE_CACHE_TTL)
    }

    pub fn with_cache_ttl(
        probe: Arc<dyn ProviderProbe>,
        env_provider: ProviderConfig,
        cache_ttl: Duration,
    ) -> Self {
        ProbeDoorDeps {
            probe,
            cache: Arc::new(ProbeCache::new(cache_ttl)),
            env_provider,
        }
    }
}

impl Default for ProbeDoorDeps {
    /// Strict egress policy: a door nobody configured still never reaches an internal address.
    fn default() -> Self {
        ProbeDoorDeps::new(
            Arc::new(GuardedProviderProbe::new(
                EgressPolicy::default(),
                DEFAULT_PROBE_HOP_TIMEOUT,
            )),
            ProviderConfig::default(),
        )
    }
}

/// Why a connection check could not open the cascade.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum ProbeCascadeError {
    /// A v2 auth failure, unknown format, unknown generation, or corrupt legacy header closed the
    /// vault (`503 model_vault_closed`). Never falls back to legacy, env, or backup hops.
    VaultClosed,
    /// Stored team rows exist, but the worker has no `PROVIDER_LINK_MASTER_KEY` configured.
    MasterKeyMissing,
}

pub(crate) struct ResolvedCascade {
    pub head: ResolvedProvider,
    pub head_decrypted: Option<DecryptedProviderLink>,
    pub head_vault_closed: bool,
    pub enabled_chain_vault_closed: bool,
    pub hops: Vec<CascadeHop>,
}

/// Open the stored primary link and chain entries under dual-format fail-closed rules
/// (ADR-0228 D4 / #6456 / #7436).
#[cfg(test)]
pub(crate) fn resolve_cascade_with_vault(
    env_provider: &ProviderConfig,
    vault_cfg: &ModelVaultConfig,
    master_key: Option<&str>,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
) -> Result<ResolvedCascade, ProbeCascadeError> {
    resolve_cascade_with_vault_policy(
        env_provider,
        vault_cfg,
        master_key,
        stored_link,
        stored_chain,
        true,
    )
}

pub(crate) fn resolve_cascade_with_vault_policy(
    env_provider: &ProviderConfig,
    vault_cfg: &ModelVaultConfig,
    master_key: Option<&str>,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
    legacy_read_enabled: bool,
) -> Result<ResolvedCascade, ProbeCascadeError> {
    let Some(master_key) = master_key else {
        if stored_link.is_some_and(|row| {
            check_absent_master_key_with_policy(
                &row.envelope,
                &row.bearer_ciphertext,
                legacy_read_enabled,
            )
            .is_err()
        }) || stored_chain.iter().any(|row| {
            row.enabled
                && check_absent_master_key_with_policy(
                    &row.envelope,
                    &row.bearer_ciphertext,
                    legacy_read_enabled,
                )
                .is_err()
        }) {
            return Err(ProbeCascadeError::VaultClosed);
        }
        if stored_link.is_some() || stored_chain.iter().any(|row| row.enabled) {
            return Err(ProbeCascadeError::MasterKeyMissing);
        }
        let head = resolve_link(env_provider, None);
        let hops = cascade_plan(&head, &[]);
        return Ok(ResolvedCascade {
            head,
            head_decrypted: None,
            head_vault_closed: false,
            enabled_chain_vault_closed: false,
            hops,
        });
    };

    let reader = vault_cfg
        .reader(master_key)
        .map(|r| r.with_legacy_read_enabled(legacy_read_enabled));
    let mut head_vault_closed = false;
    let head_decrypted = stored_link.and_then(|row| match &reader {
        Ok(reader) => match decrypt_link_for_vault(row, reader) {
            Ok(link) => Some(link),
            Err(ModelOpenError::LegacyUnreadable(error)) => {
                // Never silently erase a configured legacy row from the operator's view.
                tracing::error!(%error, "provider_link cannot be decrypted");
                None
            }
            Err(ModelOpenError::VaultClosed(error)) => {
                tracing::error!(%error, "provider_link model vault envelope closed");
                head_vault_closed = true;
                None
            }
        },
        Err(error) => {
            tracing::error!(%error, "model vault reader unavailable for provider_link");
            if !row.is_confirmed_unmigrated() {
                head_vault_closed = true;
            }
            None
        }
    });

    // ADR-0228 D4 / #6456 Acceptance #3: when the stored primary row fails with
    // `VaultClosed`, NEVER fall back to `env_provider`.
    let head = if head_vault_closed {
        let row = stored_link.expect("head_vault_closed implies stored_link is Some");
        ResolvedProvider {
            config: ProviderConfig {
                mode: ProviderMode::from_label(&row.mode).unwrap_or(ProviderMode::LocalMock),
                base_url: row.base_url.clone(),
                bearer: String::new(),
                allow_local_loopback: env_provider.allow_local_loopback,
            },
            source: ProviderSource::Database,
        }
    } else {
        resolve_link(env_provider, head_decrypted.as_ref())
    };

    let mut enabled_chain_vault_closed = false;
    let mut decrypted_chain = Vec::with_capacity(stored_chain.len());
    for row in stored_chain {
        match &reader {
            Ok(reader) => match decrypt_chain_entry_for_vault(row, reader) {
                Ok(entry) => decrypted_chain.push(entry),
                Err(ModelOpenError::LegacyUnreadable(_)) => {
                    tracing::error!(
                        position = row.position,
                        "provider_link_chain hop cannot be decrypted"
                    );
                }
                Err(ModelOpenError::VaultClosed(error)) => {
                    tracing::error!(
                        position = row.position,
                        %error,
                        "provider_link_chain hop model vault envelope closed"
                    );
                    if row.enabled {
                        enabled_chain_vault_closed = true;
                    }
                }
            },
            Err(error) => {
                tracing::error!(
                    position = row.position,
                    %error,
                    "model vault reader unavailable for provider_link_chain hop"
                );
                if row.enabled && !row.is_confirmed_unmigrated() {
                    enabled_chain_vault_closed = true;
                }
            }
        }
    }

    let hops = if head_vault_closed || enabled_chain_vault_closed {
        Vec::new()
    } else {
        cascade_plan(&head, &decrypted_chain)
    };
    Ok(ResolvedCascade {
        head,
        head_decrypted,
        head_vault_closed,
        enabled_chain_vault_closed,
        hops,
    })
}

fn hop_credential(hop: &CascadeHop, head: Option<&LinkCredential>) -> Option<ProbeCredential> {
    match head {
        Some(LinkCredential::AnthropicKey(key)) => Some(ProbeCredential::AnthropicKey(key.clone())),
        Some(LinkCredential::OpenAiOAuth(_)) => None,
        Some(LinkCredential::Bearer(_)) | None => Some(ProbeCredential::Bearer(hop.bearer.clone())),
    }
}

fn disposition_for(reason: Option<&str>) -> &'static str {
    match reason {
        None => "ok",
        Some(reason) => {
            if classify_probe_reason(Some(reason)).is_fall_over() {
                "fall_over"
            } else {
                "propagate"
            }
        }
    }
}

fn configuration_verdict(
    hop: &CascadeHop,
    credential: Option<&ProbeCredential>,
) -> Option<ProbeDoorEntry> {
    let (reason, disposition) = if !hop.enabled {
        ("hop_disabled", "skipped")
    } else if hop.mode != ProviderMode::ExternalHermes {
        ("not_external_provider", "propagate")
    } else if !hop.is_usable() {
        ("provider_not_configured", "propagate")
    } else if credential.is_none() {
        (PROBE_NOT_RUN, disposition_for(Some(PROBE_NOT_RUN)))
    } else {
        return None;
    };
    Some(ProbeDoorEntry {
        position: hop.position,
        source: hop.source.as_str().to_string(),
        mode: hop.mode.as_str().to_string(),
        endpoint_label: hop.endpoint_label(),
        enabled: hop.enabled,
        ok: false,
        reason: Some(reason.to_string()),
        disposition: disposition.to_string(),
        probe: None,
    })
}

fn map_outcome(outcome: ProbeOutcome) -> ProbeDoorOutcome {
    match outcome {
        ProbeOutcome::Ok => ProbeDoorOutcome::Ok,
        ProbeOutcome::Rejected => ProbeDoorOutcome::Rejected,
        ProbeOutcome::Unreachable => ProbeDoorOutcome::Unreachable,
        ProbeOutcome::RateLimited => ProbeDoorOutcome::RateLimited,
        ProbeOutcome::NoCredit => ProbeDoorOutcome::NoCredit,
        ProbeOutcome::Unknown => ProbeDoorOutcome::Unknown,
    }
}

fn map_method(method: ProbeMethod) -> ProbeDoorMethod {
    match method {
        ProbeMethod::Models => ProbeDoorMethod::Models,
        ProbeMethod::Key => ProbeDoorMethod::Key,
    }
}

fn probed_entry(
    hop: &CascadeHop,
    report: &ProbeReport,
    probed_at_ms: i64,
    cached: bool,
) -> ProbeDoorEntry {
    ProbeDoorEntry {
        position: hop.position,
        source: hop.source.as_str().to_string(),
        mode: hop.mode.as_str().to_string(),
        endpoint_label: hop.endpoint_label(),
        enabled: hop.enabled,
        ok: report.reason.is_none(),
        reason: report.reason.clone(),
        disposition: disposition_for(report.reason.as_deref()).to_string(),
        probe: Some(ProbeDoorDetail {
            outcome: map_outcome(report.outcome),
            method: map_method(report.method),
            http_status: report.http_status,
            latency_ms: report.latency_ms,
            model_count: report.model_count,
            model_ids: report.model_ids.clone(),
            model_ids_truncated: report.model_ids_truncated,
            rate_limit: report.rate_limit.as_ref().map(|limits| ProbeDoorRateLimit {
                source: if limits.source == "anthropic-ratelimit" {
                    ProbeDoorRateLimitSource::AnthropicRateLimit
                } else {
                    ProbeDoorRateLimitSource::XRateLimit
                },
                requests_limit: limits.requests_limit,
                requests_remaining: limits.requests_remaining,
                tokens_limit: limits.tokens_limit,
                tokens_remaining: limits.tokens_remaining,
            }),
            retry_after_seconds: report.retry_after_seconds,
            credit: report.credit.as_ref().map(|credit| ProbeDoorKeyCredit {
                limit: credit.limit,
                limit_remaining: credit.limit_remaining,
                usage: credit.usage,
                usage_monthly: credit.usage_monthly,
                is_free_tier: credit.is_free_tier,
                limit_reset: credit.limit_reset,
                expires_at_ms: credit.expires_at_ms,
            }),
            account_credit: report
                .account_credit
                .as_ref()
                .map(|account| ProbeDoorAccountCredit {
                    total_credits: account.total_credits,
                    total_usage: account.total_usage,
                }),
            account_credit_needs_management_key: report.account_credit_needs_management_key,
            probed_at_ms,
            cached,
        }),
    }
}

async fn probe_through_cache(
    deps: &ProbeDoorDeps,
    target: &ProbeTarget,
    position: i32,
) -> (i64, ProbeReport, bool) {
    let cache_key = target.cache_key(position);
    if let Some((probed_at_ms, report)) = deps.cache.get(&cache_key) {
        return (probed_at_ms, report, true);
    }
    let report = deps.probe.probe(target).await;
    let probed_at_ms = chrono::Utc::now().timestamp_millis();
    tracing::info!(
        position,
        endpoint = %redacted_endpoint_label(&target.base_url),
        outcome = report.outcome.as_str(),
        status = report.http_status,
        "provider link probe"
    );
    deps.cache.put(cache_key, probed_at_ms, report.clone());
    (probed_at_ms, report, false)
}

/// Open the stored cascade, fail closed on any vault error, and dial only the requested live
/// positions concurrently through `deps.probe` + `deps.cache`.
#[cfg(test)]
pub(crate) async fn execute_probe_cascade(
    deps: &ProbeDoorDeps,
    vault_cfg: &ModelVaultConfig,
    master_key: Option<&str>,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
    requested_positions: &[i32],
) -> Result<ModelVaultProbeResponse, ProbeCascadeError> {
    execute_probe_cascade_with_policy(
        deps,
        vault_cfg,
        master_key,
        stored_link,
        stored_chain,
        requested_positions,
        true,
    )
    .await
}

pub(crate) async fn execute_probe_cascade_with_policy(
    deps: &ProbeDoorDeps,
    vault_cfg: &ModelVaultConfig,
    master_key: Option<&str>,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
    requested_positions: &[i32],
    legacy_read_enabled: bool,
) -> Result<ModelVaultProbeResponse, ProbeCascadeError> {
    let resolved = resolve_cascade_with_vault_policy(
        &deps.env_provider,
        vault_cfg,
        master_key,
        stored_link,
        stored_chain,
        legacy_read_enabled,
    )?;
    if resolved.head_vault_closed || resolved.enabled_chain_vault_closed {
        return Err(ProbeCascadeError::VaultClosed);
    }

    let wanted: HashSet<i32> = requested_positions.iter().copied().collect();
    let head_credential = (resolved.head.source == ProviderSource::Database)
        .then(|| {
            resolved
                .head_decrypted
                .as_ref()
                .map(|link| &link.credential)
        })
        .flatten();

    let mut selected_hops: Vec<&CascadeHop> = Vec::with_capacity(wanted.len());
    let mut entries: Vec<Option<ProbeDoorEntry>> = Vec::with_capacity(wanted.len());
    let mut dials = tokio::task::JoinSet::new();

    for hop in &resolved.hops {
        if !wanted.contains(&hop.position) {
            continue;
        }
        let slot = selected_hops.len();
        selected_hops.push(hop);
        let credential = if hop.position == 0 {
            hop_credential(hop, head_credential)
        } else if hop.anthropic {
            Some(ProbeCredential::AnthropicKey(hop.bearer.clone()))
        } else {
            hop_credential(hop, None)
        };
        match configuration_verdict(hop, credential.as_ref()) {
            Some(decided) => entries.push(Some(decided)),
            None => {
                entries.push(None);
                let target = ProbeTarget {
                    base_url: hop.base_url.clone(),
                    credential: credential.expect("a dialled hop has a credential"),
                };
                let probe_deps = deps.clone();
                let position = hop.position;
                dials.spawn(async move {
                    let (probed_at_ms, report, cached) =
                        probe_through_cache(&probe_deps, &target, position).await;
                    (slot, probed_at_ms, report, cached)
                });
            }
        }
    }

    while let Some(joined) = dials.join_next().await {
        if let Ok((slot, probed_at_ms, report, cached)) = joined {
            entries[slot] = Some(probed_entry(
                selected_hops[slot],
                &report,
                probed_at_ms,
                cached,
            ));
        }
    }

    let head = wanted.contains(&0).then(|| ProbeDoorHeadMeta {
        source: resolved.head.source.as_str().to_string(),
        mode: resolved.head.config.mode.as_str().to_string(),
        endpoint_label: resolved.head.config.endpoint_label(),
    });

    Ok(ModelVaultProbeResponse {
        head,
        entries: entries.into_iter().flatten().collect(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::{IpAddr, Ipv4Addr};
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    use momo_provider_probe::{HostLookup, EGRESS_DENIED_REASON};
    use momo_settings::{
        seal_bearer, seal_v2, ModelCredentialPurpose, ModelCredentialScope, ModelEnvelopeColumns,
        ModelVaultBinding, ModelVaultMasterKey, MODEL_ENVELOPE_FORMAT_LEGACY,
        MODEL_ENVELOPE_FORMAT_V2, MODEL_ENVELOPE_VERSION_V2,
    };
    use uuid::Uuid;

    /// ADR-0228 D4 / #6456 / #7436 Acceptance #7: a v2 auth failure, unknown format, unknown
    /// generation, or corrupt legacy header on the primary link or an enabled backup hop MUST
    /// close cascade resolution with 0 fallback to legacy column, env key, or backup hops.
    #[test]
    fn vault_closed_head_or_enabled_hop_never_falls_back_to_legacy_env_or_backup() {
        let master = "provider-link-cascade-7436-master";
        let env_provider = ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example.com/v1".to_string(),
            bearer: "sk-env-bait-must-never-be-used".to_string(),
            allow_local_loopback: false,
        };
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-7436".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let mk = vault_cfg.active_master_key(master).unwrap();
        let valid_legacy_bait = seal_bearer("sk-legacy-bait", master).unwrap();

        let backup_id = Uuid::from_u128(0x7436_0001);
        let backup_binding = ModelVaultBinding {
            installation_id: "inst-7436".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamFallback,
            credential_row_id: backup_id,
            provider: "openai".to_string(),
            allowed_destination: "https://backup.example.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let valid_backup_env = seal_v2("sk-backup-bait", &backup_binding, &mk).unwrap();
        let valid_backup = StoredChainEntry {
            id: backup_id,
            position: 1,
            base_url: "https://backup.example.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: Some("openai".to_string()),
            envelope: valid_backup_env.clone().into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        let head_id = Uuid::from_u128(0x7436_0000);
        let head_binding = ModelVaultBinding {
            installation_id: "inst-7436".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: head_id,
            provider: "openai".to_string(),
            allowed_destination: "https://primary.example.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let valid_head_env = seal_v2("sk-primary-real", &head_binding, &mk).unwrap();

        let good_head = StoredProviderLink {
            credential_id: head_id,
            base_url: "https://primary.example.com/v1".to_string(),
            bearer_ciphertext: valid_legacy_bait.clone(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: valid_head_env.clone().into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        // Positive control: valid v2 head + valid v2 backup opens cleanly.
        let ok = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            Some(master),
            Some(&good_head),
            std::slice::from_ref(&valid_backup),
        )
        .expect("valid v2 cascade");
        assert!(!ok.head_vault_closed);
        assert!(!ok.enabled_chain_vault_closed);
        assert_eq!(ok.head.config.bearer, "sk-primary-real");
        assert_eq!(ok.hops.len(), 2);

        // Tampered v2 auth, unknown format (99), unknown generation (99), corrupt legacy header.
        let mut tampered_bytes = valid_head_env.bytes.clone();
        let last = tampered_bytes.len() - 1;
        tampered_bytes[last] ^= 0x01;
        let bad_cases = [
            (
                ModelEnvelopeColumns {
                    envelope_format: MODEL_ENVELOPE_FORMAT_V2,
                    body_generation: Some(1),
                    wrap_generation: Some(1),
                    master_key_ref: Some("master-v1".to_string()),
                    sealed_envelope: Some(tampered_bytes),
                },
                valid_legacy_bait.clone(),
            ),
            (
                ModelEnvelopeColumns {
                    envelope_format: 99,
                    body_generation: Some(1),
                    wrap_generation: Some(1),
                    master_key_ref: Some("master-v1".to_string()),
                    sealed_envelope: Some(vec![99u8; 120]),
                },
                valid_legacy_bait.clone(),
            ),
            (
                ModelEnvelopeColumns {
                    envelope_format: MODEL_ENVELOPE_FORMAT_V2,
                    body_generation: Some(1),
                    wrap_generation: Some(99),
                    master_key_ref: Some("master-v1".to_string()),
                    sealed_envelope: Some(
                        seal_v2(
                            "sk-future",
                            &head_binding,
                            &ModelVaultMasterKey::new("master-v1", 99, master).unwrap(),
                        )
                        .unwrap()
                        .bytes,
                    ),
                },
                valid_legacy_bait.clone(),
            ),
            (
                ModelEnvelopeColumns {
                    envelope_format: MODEL_ENVELOPE_FORMAT_LEGACY,
                    body_generation: None,
                    wrap_generation: None,
                    master_key_ref: None,
                    sealed_envelope: None,
                },
                vec![0x99u8; 48],
            ),
        ];

        for (bad_envelope, legacy_bytes) in bad_cases {
            let bad_head = StoredProviderLink {
                envelope: bad_envelope,
                bearer_ciphertext: legacy_bytes,
                ..good_head.clone()
            };
            let res = resolve_cascade_with_vault(
                &env_provider,
                &vault_cfg,
                Some(master),
                Some(&bad_head),
                std::slice::from_ref(&valid_backup),
            )
            .expect("returns closed cascade");
            assert!(res.head_vault_closed, "head must close on vault error");
            assert_eq!(res.head.source, ProviderSource::Database);
            assert!(
                res.head.config.bearer.is_empty(),
                "must not leak env or legacy bearer"
            );
            assert!(res.head_decrypted.is_none());
            assert!(
                res.hops.is_empty(),
                "must not cascade to env or backup hops"
            );
        }

        // Enabled backup hop with tampered v2 also closes the whole cascade.
        let mut tampered_backup = valid_backup_env.bytes.clone();
        let last = tampered_backup.len() - 1;
        tampered_backup[last] ^= 0x01;
        let bad_backup = StoredChainEntry {
            envelope: ModelEnvelopeColumns {
                sealed_envelope: Some(tampered_backup),
                ..valid_backup.envelope.clone()
            },
            ..valid_backup.clone()
        };
        let res = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            Some(master),
            Some(&good_head),
            &[bad_backup],
        )
        .expect("returns closed cascade");
        assert!(res.enabled_chain_vault_closed);
        assert!(res.hops.is_empty());
    }

    /// #7436 r1 Medium-3: the vault closes on a broken v2 header whatever mode the row states —
    /// a `local-mock` head or enabled hop with a tampered v2 envelope is closed (503
    /// `model_vault_closed` at the API), never a `not_external_provider` verdict.
    #[test]
    fn broken_v2_header_closes_even_when_the_row_states_a_non_external_mode() {
        let master = "provider-link-cascade-7436-mode-master";
        let env_provider = ProviderConfig::default();
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-7436".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let mk = vault_cfg.active_master_key(master).unwrap();
        let binding = |id: Uuid, purpose| ModelVaultBinding {
            installation_id: "inst-7436".to_string(),
            purpose,
            credential_row_id: id,
            provider: "openai".to_string(),
            allowed_destination: "https://mock.example.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let head_id = Uuid::from_u128(0x7436_1000);
        let hop_id = Uuid::from_u128(0x7436_1001);
        let sealed = |id, purpose, broken: bool| {
            let mut sealed = seal_v2("sk-mode-test", &binding(id, purpose), &mk).unwrap();
            if broken {
                let last = sealed.bytes.len() - 1;
                sealed.bytes[last] ^= 0x01;
            }
            sealed.into_columns()
        };
        let head = |broken| StoredProviderLink {
            credential_id: head_id,
            base_url: "https://mock.example.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "local-mock".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: sealed(head_id, ModelCredentialPurpose::InstanceTeamPrimary, broken),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let hop = |broken, enabled| StoredChainEntry {
            id: hop_id,
            position: 1,
            base_url: "https://mock.example.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "local-mock".to_string(),
            enabled,
            provider_format: Some("openai".to_string()),
            envelope: sealed(hop_id, ModelCredentialPurpose::InstanceTeamFallback, broken),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        // Positive control: intact non-external v2 rows open cleanly.
        let ok = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            Some(master),
            Some(&head(false)),
            &[hop(false, true)],
        )
        .expect("intact cascade");
        assert!(!ok.head_vault_closed && !ok.enabled_chain_vault_closed);

        let broken_head = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            Some(master),
            Some(&head(true)),
            &[],
        )
        .expect("closed cascade");
        assert!(broken_head.head_vault_closed);
        assert!(broken_head.hops.is_empty());

        let broken_hop = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            Some(master),
            Some(&head(false)),
            &[hop(true, true)],
        )
        .expect("closed cascade");
        assert!(broken_hop.enabled_chain_vault_closed);

        // A disabled broken hop does not close (unchanged behaviour).
        let parked = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            Some(master),
            Some(&head(false)),
            &[hop(true, false)],
        )
        .expect("parked hop");
        assert!(!parked.enabled_chain_vault_closed);
    }

    /// Acceptance #10: canary markers in plaintext, DEK, and master key appear 0 times in
    /// `tracing` log output emitted during cascade decryption & failure.
    #[test]
    fn tracing_logs_emit_zero_plaintext_dek_or_master_canaries_on_vault_failure() {
        use tracing::field::{Field, Visit};
        use tracing::Subscriber;

        const PT_CANARY: &str = "CANARY_LOG_PT_7436";
        const MK_CANARY: &str = "CANARY_LOG_MK_7436_MASTER";
        const DEK_CANARY: [u8; 32] = *b"CANARY_LOG_DEK_7436_NEVER_LEAK32";

        struct CanaryRng(usize);
        impl momo_settings::EntropySource for CanaryRng {
            fn fill_bytes(&mut self, dest: &mut [u8]) -> Result<(), momo_settings::VaultError> {
                self.0 += 1;
                match self.0 {
                    1 => dest.copy_from_slice(&DEK_CANARY),
                    2 => dest.fill(0x31),
                    _ => dest.fill(0x62),
                }
                Ok(())
            }
        }

        #[derive(Default)]
        struct Capture(Arc<Mutex<String>>);
        struct FieldBuf<'a>(&'a mut String);
        impl Visit for FieldBuf<'_> {
            fn record_debug(&mut self, field: &Field, value: &dyn std::fmt::Debug) {
                use std::fmt::Write as _;
                let _ = write!(self.0, "{}={:?} ", field.name(), value);
            }
        }
        impl Subscriber for Capture {
            fn enabled(&self, _: &tracing::Metadata<'_>) -> bool {
                true
            }
            fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
                tracing::span::Id::from_u64(1)
            }
            fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}
            fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}
            fn event(&self, event: &tracing::Event<'_>) {
                let mut guard = self.0.lock().unwrap();
                event.record(&mut FieldBuf(&mut guard));
                guard.push('\n');
            }
            fn enter(&self, _: &tracing::span::Id) {}
            fn exit(&self, _: &tracing::span::Id) {}
        }

        let captured = Arc::new(Mutex::new(String::new()));
        let subscriber = Capture(Arc::clone(&captured));
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-log-7436".to_string()),
            master_key_ref: "ref-public-log".to_string(),
            wrap_generation: 1,
        };
        let mk = vault_cfg.active_master_key(MK_CANARY).unwrap();
        let row_id = Uuid::from_u128(0x9100);
        let binding = ModelVaultBinding {
            installation_id: "inst-log-7436".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: row_id,
            provider: "openai".to_string(),
            allowed_destination: "https://api.openai.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let mut sealed =
            momo_settings::seal_v2_with_rng(PT_CANARY, &binding, &mk, &mut CanaryRng(0)).unwrap();
        let last = sealed.bytes.len() - 1;
        sealed.bytes[last] ^= 0x01;

        let bad_head = StoredProviderLink {
            credential_id: row_id,
            base_url: "https://api.openai.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: sealed.into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let env_provider = ProviderConfig::default();
        tracing::subscriber::with_default(subscriber, || {
            let res = resolve_cascade_with_vault(
                &env_provider,
                &vault_cfg,
                Some(MK_CANARY),
                Some(&bad_head),
                &[],
            )
            .unwrap();
            assert!(res.head_vault_closed);
        });

        let logs = captured.lock().unwrap().clone();
        assert!(!logs.is_empty(), "failure path must emit a diagnostic log");
        let dek_utf8 = std::str::from_utf8(&DEK_CANARY).unwrap();
        assert!(!logs.contains(PT_CANARY), "plaintext canary leaked: {logs}");
        assert!(!logs.contains(MK_CANARY), "master canary leaked: {logs}");
        assert!(!logs.contains(dek_utf8), "DEK canary leaked: {logs}");
    }

    /// Acceptance #9: connect-time destination inspection runs in the worker; a destination that
    /// resolves to an internal/loopback address is refused with `provider_egress_denied` and 0
    /// bytes sent to the listener.
    #[tokio::test]
    async fn worker_egress_guard_refuses_internal_address_with_zero_transmissions() {
        struct LoopbackLookup;
        impl HostLookup for LoopbackLookup {
            fn lookup(
                &self,
                _host: String,
            ) -> std::pin::Pin<
                Box<dyn std::future::Future<Output = std::io::Result<Vec<IpAddr>>> + Send>,
            > {
                Box::pin(async { Ok(vec![IpAddr::V4(Ipv4Addr::LOCALHOST)]) })
            }
        }

        let hits = Arc::new(AtomicUsize::new(0));
        let h = Arc::clone(&hits);
        let app = axum::Router::new().fallback(move || {
            let h = Arc::clone(&h);
            async move {
                h.fetch_add(1, Ordering::SeqCst);
                axum::Json(serde_json::json!({"data": [{"id": "should-never-run"}]}))
            }
        });
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let port = listener.local_addr().unwrap().port();
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });

        let master = "worker-egress-7436-master";
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: false,
            installation_id: Some("inst-egress-7436".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let stored_link = StoredProviderLink {
            credential_id: Uuid::from_u128(0x7436_1000),
            base_url: format!("http://internal-target.example.com:{port}/v1"),
            bearer_ciphertext: seal_bearer("sk-egress-7436-never-send", master).unwrap(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let deps = ProbeDoorDeps::new(
            Arc::new(GuardedProviderProbe::with_lookup(
                EgressPolicy::default(),
                Arc::new(LoopbackLookup),
                Duration::from_secs(5),
            )),
            ProviderConfig::default(),
        );

        let reply = execute_probe_cascade(
            &deps,
            &vault_cfg,
            Some(master),
            Some(&stored_link),
            &[],
            &[0],
        )
        .await
        .expect("egress refusal is a closed hop verdict");
        assert_eq!(reply.entries.len(), 1);
        assert!(!reply.entries[0].ok);
        assert_eq!(
            reply.entries[0].reason.as_deref(),
            Some(EGRESS_DENIED_REASON)
        );
        assert_eq!(reply.entries[0].disposition, "propagate");
        assert_eq!(
            reply.entries[0].probe.as_ref().map(|p| p.outcome),
            Some(ProbeDoorOutcome::Unreachable)
        );
        assert_eq!(
            hits.load(Ordering::SeqCst),
            0,
            "internal address must receive 0 transmissions"
        );
    }

    /// Acceptance #4 & #5: each live hop sends exactly 1 provider read, and a second request
    /// inside the reuse window sends 0 provider reads (`cached: true`); rotating the key probes
    /// immediately (new cache key).
    #[tokio::test]
    async fn live_hops_dial_once_and_reuse_cache_inside_ttl() {
        struct CountingProbe(Arc<AtomicUsize>);
        #[async_trait::async_trait]
        impl ProviderProbe for CountingProbe {
            async fn probe(&self, _target: &ProbeTarget) -> ProbeReport {
                self.0.fetch_add(1, Ordering::SeqCst);
                ProbeReport {
                    outcome: ProbeOutcome::Ok,
                    reason: None,
                    method: ProbeMethod::Models,
                    http_status: Some(200),
                    latency_ms: 1,
                    model_count: Some(1),
                    model_ids: Some(vec!["gpt-live".to_string()]),
                    model_ids_truncated: false,
                    rate_limit: None,
                    retry_after_seconds: None,
                    credit: None,
                    account_credit: None,
                    account_credit_needs_management_key: false,
                }
            }
        }

        let hits = Arc::new(AtomicUsize::new(0));
        let master = "worker-cache-7436-master";
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: false,
            installation_id: Some("inst-cache-7436".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let url = "https://provider.example.com/v1".to_string();
        let head = StoredProviderLink {
            credential_id: Uuid::from_u128(0x7436_2000),
            base_url: url.clone(),
            bearer_ciphertext: seal_bearer("sk-live-head-7436", master).unwrap(),
            mode: "external-hermes".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let backup = StoredChainEntry {
            id: Uuid::from_u128(0x7436_2001),
            position: 1,
            base_url: url,
            bearer_ciphertext: seal_bearer("sk-live-backup-7436", master).unwrap(),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: Some("openai".to_string()),
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let deps = ProbeDoorDeps::new(
            Arc::new(CountingProbe(Arc::clone(&hits))),
            ProviderConfig::default(),
        );

        let first = execute_probe_cascade(
            &deps,
            &vault_cfg,
            Some(master),
            Some(&head),
            std::slice::from_ref(&backup),
            &[0, 1],
        )
        .await
        .expect("first probe");
        assert_eq!(first.entries.len(), 2);
        assert!(first.entries.iter().all(|e| e.ok));
        assert!(first
            .entries
            .iter()
            .all(|e| !e.probe.as_ref().unwrap().cached));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "exactly 1 read per live hop"
        );

        let second = execute_probe_cascade(
            &deps,
            &vault_cfg,
            Some(master),
            Some(&head),
            std::slice::from_ref(&backup),
            &[0, 1],
        )
        .await
        .expect("second probe inside TTL");
        assert_eq!(second.entries.len(), 2);
        assert!(second
            .entries
            .iter()
            .all(|e| e.probe.as_ref().unwrap().cached));
        assert_eq!(
            hits.load(Ordering::SeqCst),
            2,
            "second check inside reuse TTL sends 0 provider reads"
        );

        // Rotating the head key misses the cache for position 0 only (position 1 stays cached).
        let rotated_head = StoredProviderLink {
            bearer_ciphertext: seal_bearer("sk-live-head-rotated-7436", master).unwrap(),
            ..head
        };
        let third = execute_probe_cascade(
            &deps,
            &vault_cfg,
            Some(master),
            Some(&rotated_head),
            &[backup],
            &[0, 1],
        )
        .await
        .expect("third probe after head rotation");
        assert!(!third.entries[0].probe.as_ref().unwrap().cached);
        assert!(third.entries[1].probe.as_ref().unwrap().cached);
        assert_eq!(hits.load(Ordering::SeqCst), 3);
    }
}
