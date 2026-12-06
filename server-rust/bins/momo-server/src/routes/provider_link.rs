//! The AI 연결 surface — the instance-global provider link and its cascade
//! chain (B4.2, diff-matrix D-3).
//!
//! ```text
//! GET    /v1/provider/link          PUT /v1/provider/link      DELETE /v1/provider/link
//! POST   /v1/provider/link/test
//! GET    /v1/provider/link/chain    PUT …/chain                DELETE …/chain
//! ```
//!
//! Ports Swift `Routes/ProviderLinkRoutes.swift` + `ProviderLinkChainRoutes.swift`
//! (MOMO-572/583/622 · ADR-0004 증보 1 · ADR-0135 D1). Client:
//! `clients/web/src/features/settings/api.ts:132-255`.
//!
//! ## Three things this module holds on to
//!
//! 1. **The bearer is write-only.** It arrives in a PUT body, is sealed by
//!    `momo_settings::seal_bearer` before any statement runs, and is never
//!    logged, audited, or echoed. Responses carry `bearerConfigured` plus at most
//!    a 4-character tail.
//! 2. **Authorization completes before the GUC.** `require_instance_operator`
//!    runs its read in the operator's own tenant transaction; only afterwards
//!    does `with_provider_link_admin_tx` unlock the `provider_link` policy.
//! 3. **Position 0 is edited here and nowhere else.** `PUT …/chain` refuses
//!    position 0 with a 400, so the singleton has exactly one writer and the two
//!    stores cannot drift into two records of the same hop.
//!
//! ## The live probe (#2960)
//!
//! `POST /v1/provider/link/test` first decides everything that needs no socket
//! — operator authorization, cascade resolution, and the three configuration
//! verdicts Swift's `probeHop` reaches without calling anything (`hop_disabled`,
//! `not_external_provider`, `provider_not_configured`). A hop that is enabled,
//! external and usable is then **dialled**: one read-only GET through
//! `momo_provider_probe` (ADR-0147 증보 2026-09-27 「연결 확인」) — `{base}/models`
//! with the credential the sealed envelope's kind selects, or OpenRouter's
//! `{base}/key`. The crate owns the HTTP client, so this binary still links no
//! `reqwest` (invariant #2 as ADR-0149 narrowed it), and every call goes through
//! the #2852 egress guard.
//!
//! What comes back per hop is a machine reason from the panel's existing
//! vocabulary (`provider_auth_failed`, `provider_unreachable`,
//! `provider_rate_limited`, `provider_status_NNN`, plus `provider_egress_denied`
//! and `provider_invalid_response`) and a `probe` object holding only numbers
//! the provider itself stated — plus, since #3009, the sanitized model ids its
//! `/models` list named (`modelIds`, `momo_provider_probe::model_ids`). The one
//! hop still reported as `probe_not_run` is a legacy `oauth-openai` link: its
//! access token is refreshed by the worker, and no new such link can be made
//! (ADR-0147 증보 2026-09-26).
//!
//! Two throttles bound what an operator can make this server send: a per-member
//! window on the route (429 + `Retry-After`) and a per-link cache that reuses the
//! last report for [`PROBE_CACHE_TTL`] instead of dialling again.

use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::with_provider_link_admin_tx;
use momo_provider_probe::{ProbeCache, ProbeCredential, ProbeReport, ProbeTarget, ProviderProbe};
use momo_settings::{
    attemptable_hops, cascade_plan, classify_probe_reason, decrypt_chain_entry_for_vault,
    decrypt_link_for_vault, delete_all_chain_entries, delete_link, masked_tail, read_chain,
    read_link, redacted_endpoint_label, replace_chain_entries, requires_strict_external_provider,
    resolve_link, same_origin, seal_bearer, seal_v2, upsert_link, upsert_link_envelope,
    validated_base_url, CascadeHop, CascadeSource, ChainEntryInput, ChainWriteEntry,
    DecryptedChainEntry, DecryptedProviderLink, LinkCredential, ModelCredentialPurpose,
    ModelCredentialScope, ModelEnvelopeColumns, ModelOpenError, ModelVaultBinding,
    ModelVaultConfig, NewProviderLinkEnvelope, ProviderConfig, ProviderFormat, ProviderMode,
    ProviderSource, ResolvedProvider, SealedModelEnvelope, StoredChainEntry, StoredProviderLink,
    ATTRIBUTION_NOTICE_KO, MAX_CHAIN_ENTRIES, MODEL_ENVELOPE_VERSION_V2, PROVIDER_PRESETS,
};
use uuid::Uuid;

use crate::dto::{
    ProviderAccountCreditDto, ProviderChainEntryDto, ProviderChainProbeDto, ProviderChainResponse,
    ProviderKeyCreditDto, ProviderLinkCredentialMeta, ProviderLinkResponse,
    ProviderLinkTestResponse, ProviderProbeDetailDto, ProviderRateLimitDto,
    PutProviderChainRequest, PutProviderLinkRequest,
};
use crate::error::ApiError;
use crate::rate_limit::{too_many_requests, SlidingWindowRateLimiter};
use crate::routes::shared::{audit_via_token_id, require_instance_operator};
use crate::AppState;

const LINK_SCHEMA: &str = "momo.provider_link.v0";
const CHAIN_SCHEMA: &str = "momo.provider_link.chain.v0";
const TEST_SCHEMA: &str = "momo.provider_link.test.v0";

/// The reason label for a hop this server does not dial (a legacy
/// `oauth-openai` link — see the module docs). The client renders it as
/// "확인이 끝나지 않았습니다", which is not a verdict about the provider.
const PROBE_NOT_RUN: &str = "probe_not_run";

/// Per-hop request timeout for the live probe.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a link's last report is reused instead of dialling again.
pub const PROBE_CACHE_TTL: Duration = Duration::from_secs(20);
/// `POST …/link/test` calls one operator may make per [`OPERATOR_PROBE_WINDOW`].
pub const OPERATOR_PROBES_PER_WINDOW: u32 = 6;
pub const OPERATOR_PROBE_WINDOW: Duration = Duration::from_secs(60);

/// The probe and its two throttles (see the module docs).
pub struct ProviderProbeState {
    probe: Arc<dyn ProviderProbe>,
    cache: ProbeCache,
    operators: SlidingWindowRateLimiter,
}

impl ProviderProbeState {
    pub fn new(probe: Arc<dyn ProviderProbe>) -> ProviderProbeState {
        ProviderProbeState {
            probe,
            cache: ProbeCache::new(PROBE_CACHE_TTL),
            operators: SlidingWindowRateLimiter::new(),
        }
    }
}

/// Machine error code returned when a v2 / unknown-format / unknown-generation
/// model envelope cannot be opened (ADR-0228 D4 / #6456: fail closed, 0 fallback).
pub const MODEL_VAULT_CLOSED_CODE: &str = "model_vault_closed";
/// Machine error code returned when new-envelope write is ON without `MOMO_INSTANCE_ID`.
pub const MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE: &str = "model_vault_installation_id_required";

/// Resolve the effective model vault config for this server state, inheriting
/// `device_keys.instance_id` when `model_vault.installation_id` was not set separately.
pub(crate) fn effective_model_vault(state: &AppState) -> ModelVaultConfig {
    let mut cfg = (*state.model_vault).clone();
    if cfg.installation_id.is_none() {
        cfg.installation_id = state.device_keys.instance_id.clone();
    }
    cfg
}

/// Every route in this module needs the AES-GCM master key: without it the
/// stored ciphertext cannot be opened and a new one cannot be sealed. Answering
/// 503 is the only honest option — a 200 would have to invent a bearer state.
fn master_key(state: &AppState) -> Result<&str, ApiError> {
    state
        .settings
        .provider_link_master_key
        .as_deref()
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::SERVICE_UNAVAILABLE,
                "이 서버에는 PROVIDER_LINK_MASTER_KEY가 설정되어 있지 않아 AI 계정 연결을 \
                 저장하거나 읽을 수 없어요. 인스턴스 운영자에게 문의해 주세요.",
            )
        })
}

/// Swift `resolvedMode` (:379-392): absent means `external-hermes`, because
/// configuring a link *is* choosing the external boundary; an unknown value is a
/// 400 rather than a silent downgrade to a mock.
fn resolved_mode(raw: Option<&str>) -> Result<ProviderMode, ApiError> {
    match raw.map(str::trim).filter(|value| !value.is_empty()) {
        None => Ok(ProviderMode::ExternalHermes),
        Some(raw) => ProviderMode::from_label(raw).ok_or_else(|| {
            ApiError::bad_request(
                "mode must be one of local-mock, internal-host-mock, external-hermes",
            )
        }),
    }
}

// ---------------------------------------------------------------------------
// projection
// ---------------------------------------------------------------------------

/// The singleton response (Swift `makeResponse` :241-268).
fn link_response(
    state: &AppState,
    stored: Option<&StoredProviderLink>,
    decrypted: Option<&DecryptedProviderLink>,
    vault_closed: bool,
) -> ProviderLinkResponse {
    if vault_closed {
        if let Some(row) = stored {
            let mode = ProviderMode::from_label(&row.mode).unwrap_or(ProviderMode::LocalMock);
            return ProviderLinkResponse {
                schema: LINK_SCHEMA,
                configured: true,
                source: ProviderSource::Database.as_str().to_string(),
                mode: mode.as_str().to_string(),
                base_url: row.base_url.clone(),
                endpoint_label: redacted_endpoint_label(&row.base_url),
                bearer_configured: false,
                bearer_last4: None,
                availability: "unavailable".to_string(),
                key_configured: false,
                updated_at_ms: Some(row.updated_at_ms),
                updated_by: row.updated_by_member_id.map(|member| member.to_string()),
                diagnostics: vec!["model vault envelope unreadable".to_string()],
                credential_kind: None,
                format: row.provider_format.as_deref().and_then(|label| {
                    ProviderFormat::from_label(Some(label)).map(ProviderFormat::as_str)
                }),
                presets: &PROVIDER_PRESETS,
                credential_meta: None,
            };
        }
    }
    let resolved = resolve_link(&state.settings.env_provider, decrypted);
    let config = &resolved.config;
    let strict = requires_strict_external_provider(&state.settings.environment);
    let from_database = resolved.source == ProviderSource::Database;
    let credential = from_database
        .then(|| decrypted.map(|link| &link.credential))
        .flatten();
    let oauth = credential.and_then(LinkCredential::as_openai_oauth);

    // An OAuth link's *credential* is what makes it configured, not the access
    // token it happens to be holding: a freshly registered grant has no token
    // until the worker's next turn, and reporting that as "no bearer" would tell
    // the operator their save had not worked.
    let credential_configured = match credential {
        Some(credential) => credential.is_present(),
        None => config.key_configured(),
    };
    // Same reasoning for the diagnostics: `HERMES_API_KEY is missing` is a true
    // statement about an env trio and a false one about a grant.
    let mut diagnostics =
        config.validation_errors(strict || config.mode == ProviderMode::ExternalHermes, None);
    if oauth.is_some() {
        diagnostics.retain(|message| !message.starts_with("HERMES_API_KEY"));
    }

    ProviderLinkResponse {
        schema: LINK_SCHEMA,
        configured: from_database,
        source: resolved.source.as_str().to_string(),
        mode: config.mode.as_str().to_string(),
        base_url: config.base_url.clone(),
        endpoint_label: config.endpoint_label(),
        bearer_configured: credential_configured,
        bearer_last4: if from_database {
            decrypted.and_then(|link| masked_tail(&link.bearer))
        } else {
            None
        },
        availability: if oauth.is_some() && diagnostics.is_empty() {
            "available".to_string()
        } else {
            config.availability().to_string()
        },
        key_configured: credential_configured,
        updated_at_ms: from_database
            .then(|| stored.map(|row| row.updated_at_ms))
            .flatten(),
        updated_by: from_database
            .then(|| {
                stored.and_then(|row| row.updated_by_member_id.map(|member| member.to_string()))
            })
            .flatten(),
        diagnostics,
        credential_kind: credential.map(|credential| credential.kind_label().to_string()),
        format: credential.and_then(|credential| match credential {
            LinkCredential::Bearer(_) => Some(ProviderFormat::Openai.as_str()),
            LinkCredential::AnthropicKey(_) => Some(ProviderFormat::Anthropic.as_str()),
            LinkCredential::OpenAiOAuth(_) => None,
        }),
        presets: &PROVIDER_PRESETS,
        credential_meta: oauth.map(|oauth| ProviderLinkCredentialMeta {
            attribution: oauth.attribution.clone(),
            usage_scope: oauth.usage_scope.clone(),
            account_label: oauth.account_label.clone(),
            notice: ATTRIBUTION_NOTICE_KO,
            access_token_present: oauth.presentable_access_token().is_some(),
            access_token_expires_at_ms: oauth.expires_at_ms,
        }),
    }
}

/// The credential a `PUT` body describes: exactly one of a bearer or a grant —
/// and a grant is always refused now (#2911), so in practice a bearer.
///
/// Requiring exactly one is not pedantry — a body carrying both leaves the
/// operator's intent genuinely ambiguous, and picking a winner silently would
/// store the credential they did not mean to store.
fn requested_credential(request: &PutProviderLinkRequest) -> Result<LinkCredential, ApiError> {
    let bearer = request
        .bearer
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty());
    let format = ProviderFormat::from_label(request.format.as_deref())
        .ok_or_else(|| ApiError::bad_request("format must be one of openai, anthropic"))?;
    match (bearer, request.oauth.as_ref()) {
        (Some(_), Some(_)) => Err(ApiError::bad_request(
            "send either bearer or oauth, not both — a link carries one credential",
        )),
        (None, None) => Err(ApiError::bad_request("bearer must not be empty")),
        // Review N4: a "bearer" that is itself a sealed-envelope document
        // would be re-read as another credential kind on decrypt.
        (Some(bearer), None) if LinkCredential::parse(bearer).kind_label() != "bearer" => Err(
            ApiError::bad_request("bearer must be an API key, not a credential envelope"),
        ),
        (Some(bearer), None) => Ok(match format {
            ProviderFormat::Openai => LinkCredential::Bearer(bearer.to_string()),
            ProviderFormat::Anthropic => LinkCredential::AnthropicKey(bearer.to_string()),
        }),
        (None, Some(_)) if format == ProviderFormat::Anthropic => Err(ApiError::bad_request(
            "format anthropic takes an API key in bearer, not an oauth grant",
        )),
        // #2911, ADR-0147 증보 2026-09-27: an `auth.json` (oauth-openai) grant
        // can no longer start a link, from any surface. A link that already
        // holds one stays readable and deletable (GET / DELETE), and the
        // worker keeps refreshing and re-sealing it; only creation is closed.
        (None, Some(_)) => Err(ApiError::bad_request(
            "new auth.json (oauth-openai) links are no longer accepted — connect with an API key \
             (ADR-0147, 2026-09-27)",
        )),
    }
}

/// Everything the chain surfaces need, resolved once so a projection is
/// internally consistent (Swift `resolvedCascade` :157-183).
struct ResolvedCascade {
    head: ResolvedProvider,
    head_decrypted: Option<DecryptedProviderLink>,
    head_vault_closed: bool,
    enabled_chain_vault_closed: bool,
    hops: Vec<CascadeHop>,
    decrypted_chain: Vec<DecryptedChainEntry>,
}

fn resolve_cascade(
    state: &AppState,
    master_key: &str,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
) -> ResolvedCascade {
    let vault_cfg = effective_model_vault(state);
    resolve_cascade_with_vault(
        &state.settings.env_provider,
        &vault_cfg,
        master_key,
        stored_link,
        stored_chain,
    )
}

fn resolve_cascade_with_vault(
    env_provider: &ProviderConfig,
    vault_cfg: &ModelVaultConfig,
    master_key: &str,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
) -> ResolvedCascade {
    let reader = vault_cfg.reader(master_key);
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
    ResolvedCascade {
        head,
        head_decrypted,
        head_vault_closed,
        enabled_chain_vault_closed,
        hops,
        decrypted_chain,
    }
}

/// The chain response (Swift `chainResponse` :185-236).
fn chain_response(
    state: &AppState,
    master_key: &str,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
) -> ProviderChainResponse {
    let resolved = resolve_cascade(state, master_key, stored_link, stored_chain);
    let head_from_database = resolved.head.source == ProviderSource::Database;
    let head_entry = ProviderChainEntryDto {
        position: 0,
        source: match resolved.head.source {
            ProviderSource::Database => CascadeSource::ProviderLink,
            ProviderSource::Environment => CascadeSource::Environment,
        }
        .as_str()
        .to_string(),
        mode: resolved.head.config.mode.as_str().to_string(),
        base_url: resolved.head.config.base_url.clone(),
        endpoint_label: redacted_endpoint_label(&resolved.head.config.base_url),
        enabled: true,
        bearer_configured: resolved.head.config.key_configured(),
        bearer_unavailable: head_from_database && resolved.head_decrypted.is_none(),
        bearer_last4: if head_from_database {
            resolved
                .head_decrypted
                .as_ref()
                .and_then(|link| masked_tail(&link.bearer))
        } else {
            None
        },
        updated_at_ms: head_from_database
            .then(|| stored_link.map(|row| row.updated_at_ms))
            .flatten(),
        updated_by: head_from_database
            .then(|| stored_link.and_then(|row| row.updated_by_member_id.map(|id| id.to_string())))
            .flatten(),
    };

    let mut entries = vec![head_entry];
    for row in stored_chain {
        let decrypted = resolved
            .decrypted_chain
            .iter()
            .find(|entry| entry.position == row.position);
        entries.push(ProviderChainEntryDto {
            position: row.position,
            source: CascadeSource::Chain.as_str().to_string(),
            mode: row.mode.clone(),
            base_url: row.base_url.clone(),
            endpoint_label: redacted_endpoint_label(&row.base_url),
            enabled: row.enabled,
            bearer_configured: decrypted.is_some(),
            bearer_unavailable: decrypted.is_none(),
            bearer_last4: decrypted.and_then(|entry| masked_tail(&entry.bearer)),
            updated_at_ms: Some(row.updated_at_ms),
            updated_by: row.updated_by_member_id.map(|id| id.to_string()),
        });
    }

    ProviderChainResponse {
        schema: CHAIN_SCHEMA,
        fallback_count: entries.len() - 1,
        attemptable_count: attemptable_hops(&resolved.hops).len(),
        entries,
    }
}

// ---------------------------------------------------------------------------
// GET / PUT / DELETE /v1/provider/link
// ---------------------------------------------------------------------------

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderLinkResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = master_key(&state)?.to_string();

    let stored = with_provider_link_admin_tx(&state.pool, principal.workspace_id, move |conn| {
        Box::pin(async move { read_link(conn).await })
    })
    .await
    .map_err(|error| ApiError::internal("provider_link.get", error))?;

    let vault_cfg = effective_model_vault(&state);
    let reader = vault_cfg
        .reader(&key)
        .map_err(|error| ApiError::internal("provider_link.vault_reader", error))?;
    let mut vault_closed = false;
    let decrypted = stored
        .as_ref()
        .and_then(|row| match decrypt_link_for_vault(row, &reader) {
            Ok(link) => Some(link),
            Err(ModelOpenError::LegacyUnreadable(_)) => None,
            Err(ModelOpenError::VaultClosed(error)) => {
                tracing::error!(%error, "provider_link.get model vault envelope closed");
                vault_closed = true;
                None
            }
        });
    Ok(Json(link_response(
        &state,
        stored.as_ref(),
        decrypted.as_ref(),
        vault_closed,
    )))
}

pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<PutProviderLinkRequest>,
) -> Result<Json<ProviderLinkResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = master_key(&state)?.to_string();

    let base_url = validated_base_url(
        &request.base_url,
        &state.settings.environment,
        state.settings.env_provider.allow_local_loopback,
    )
    .map_err(|error| ApiError::bad_request(error.to_string()))?;
    let format = ProviderFormat::from_label(request.format.as_deref())
        .ok_or_else(|| ApiError::bad_request("format must be one of openai, anthropic"))?;
    let credential = requested_credential(&request)?;
    let mode = resolved_mode(request.mode.as_deref())?;
    let credential_kind = credential.kind_label();

    let vault_cfg = effective_model_vault(&state);
    let sealed_write = if vault_cfg.new_envelope_write_enabled {
        let Some(installation_id) = vault_cfg.installation_id.clone() else {
            return Err(ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE,
                "새 모델 금고 봉투 쓰기가 켜져 있지만 MOMO_INSTANCE_ID가 설정되어 있지 않아 저장할 수 없어요.",
            ));
        };
        let credential_id = Uuid::new_v4();
        let active_key = vault_cfg
            .active_master_key(&key)
            .map_err(|error| ApiError::internal("provider_link.vault_key", error))?;
        let binding = ModelVaultBinding {
            installation_id,
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: credential_id,
            provider: format.as_str().to_string(),
            allowed_destination: base_url.clone(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let envelope = seal_v2(&credential.to_sealed_plaintext(), &binding, &active_key)
            .map_err(|error| ApiError::internal("provider_link.seal_v2", error))?;
        SealedPrimaryWrite::EnvelopeV2 {
            credential_id,
            provider_format: format.as_str().to_string(),
            envelope,
        }
    } else {
        let ciphertext = seal_bearer(&credential.to_sealed_plaintext(), &key)
            .map_err(|error| ApiError::internal("provider_link.seal", error))?;
        SealedPrimaryWrite::Legacy(ciphertext)
    };

    // provider_link is instance-global (no `:ws` segment); the audit row is
    // attributed to the acting operator's home workspace, which is also the GUC
    // this transaction binds.
    let workspace_id = principal.workspace_id;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let endpoint_label = redacted_endpoint_label(&base_url);

    let stored = with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let saved = match sealed_write {
                SealedPrimaryWrite::Legacy(ciphertext) => {
                    upsert_link(conn, &base_url, &ciphertext, mode.as_str(), member_id).await?
                }
                SealedPrimaryWrite::EnvelopeV2 {
                    credential_id,
                    provider_format,
                    envelope,
                } => {
                    upsert_link_envelope(
                        conn,
                        &NewProviderLinkEnvelope {
                            credential_id,
                            base_url: &base_url,
                            mode: mode.as_str(),
                            provider_format: &provider_format,
                            envelope: &envelope,
                            updated_by: member_id,
                        },
                    )
                    .await?
                }
            };
            write_audit(
                conn,
                &AuditEntry::new(workspace_id, "provider_link.updated")
                    .by(member_id)
                    .via_token(via_token)
                    .with_schema(
                        "momo.provider_link.audit.v1",
                        serde_json::json!({
                            "mode": mode.as_str(),
                            // Endpoint LABEL only — never the base_url's query or
                            // userinfo, and never the bearer (ADR-0004 evidence rule).
                            "endpoint_label": endpoint_label,
                            "bearer_configured": true,
                            // Which KIND of credential was stored. Non-secret, and
                            // the fact an auditor needs to see that an instance
                            // moved onto the ADR-0147 subscription path.
                            "credential_kind": credential_kind,
                        }),
                    ),
            )
            .await?;
            Ok(saved)
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_link.put", error))?;

    let reader = vault_cfg
        .reader(&key)
        .map_err(|error| ApiError::internal("provider_link.vault_reader", error))?;
    let mut vault_closed = false;
    let decrypted = match decrypt_link_for_vault(&stored, &reader) {
        Ok(link) => Some(link),
        Err(ModelOpenError::LegacyUnreadable(_)) => None,
        Err(ModelOpenError::VaultClosed(error)) => {
            tracing::error!(%error, "provider_link.put readback model vault envelope closed");
            vault_closed = true;
            None
        }
    };
    Ok(Json(link_response(
        &state,
        Some(&stored),
        decrypted.as_ref(),
        vault_closed,
    )))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderLinkResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    // The key is still required: a DELETE on an instance that cannot open the
    // row is an operator acting blind, and the surface reports 503 uniformly
    // rather than letting one verb through.
    master_key(&state)?;

    let workspace_id = principal.workspace_id;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let existed = delete_link(conn).await?;
            if existed {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "provider_link.deleted")
                        .by(member_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.provider_link.audit.v1",
                            serde_json::json!({"bearer_configured": false}),
                        ),
                )
                .await?;
            }
            Ok(())
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_link.delete", error))?;

    // After deletion the effective config is the env fallback.
    Ok(Json(link_response(&state, None, None, false)))
}

// ---------------------------------------------------------------------------
// POST /v1/provider/link/test
// ---------------------------------------------------------------------------

pub async fn test(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Response, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = master_key(&state)?.to_string();

    // Per-operator window, checked after authorization so a stranger cannot
    // spend an operator's budget, and before any read or dial.
    let verdict = state.provider_probe.operators.check(
        &format!("provider_probe:operator:{}", principal.member_id),
        OPERATOR_PROBES_PER_WINDOW,
        OPERATOR_PROBE_WINDOW,
    );
    if !verdict.allowed {
        return Ok(too_many_requests(verdict.retry_after_seconds));
    }

    let (stored_link, stored_chain) =
        with_provider_link_admin_tx(&state.pool, principal.workspace_id, move |conn| {
            Box::pin(async move {
                let link = read_link(conn).await?;
                let chain = read_chain(conn).await?;
                Ok((link, chain))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_link.test", error))?;

    let resolved = resolve_cascade(&state, &key, stored_link.as_ref(), &stored_chain);
    if resolved.head_vault_closed || resolved.enabled_chain_vault_closed {
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_CLOSED_CODE,
            "모델 금고 봉투를 열 수 없어 연결 확인을 닫았어요. 키 상태를 확인해 주세요.",
        ));
    }
    let head_credential = (resolved.head.source == ProviderSource::Database)
        .then(|| {
            resolved
                .head_decrypted
                .as_ref()
                .map(|link| &link.credential)
        })
        .flatten();

    // Decide what needs no socket; dial the rest concurrently so one dead hop
    // does not serialise the route.
    let mut entries: Vec<Option<ProviderChainProbeDto>> = Vec::with_capacity(resolved.hops.len());
    let mut dials = tokio::task::JoinSet::new();
    for (index, hop) in resolved.hops.iter().enumerate() {
        let credential = if index == 0 {
            hop_credential(hop, head_credential)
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
                let probe_state = state.provider_probe.clone();
                let position = hop.position;
                dials.spawn(async move {
                    let (probed_at_ms, report, cached) =
                        probe_through_cache(&probe_state, &target, position).await;
                    (index, probed_at_ms, report, cached)
                });
            }
        }
    }
    while let Some(joined) = dials.join_next().await {
        let (index, probed_at_ms, report, cached) =
            joined.map_err(|error| ApiError::internal("provider_link.test.probe", error))?;
        entries[index] = Some(probed_entry(
            &resolved.hops[index],
            &report,
            probed_at_ms,
            cached,
        ));
    }
    let entries: Vec<ProviderChainProbeDto> = entries.into_iter().flatten().collect();
    let head = entries.first();

    Ok(Json(ProviderLinkTestResponse {
        schema: TEST_SCHEMA,
        ok: head.is_some_and(|entry| entry.ok),
        reason: head.and_then(|entry| entry.reason.clone()),
        source: resolved.head.source.as_str().to_string(),
        mode: resolved.head.config.mode.as_str().to_string(),
        endpoint_label: resolved.head.config.endpoint_label(),
        checked_at_ms: chrono::Utc::now().timestamp_millis(),
        cascade_ok: entries.iter().any(|entry| entry.ok),
        entries,
    })
    .into_response())
}

/// The credential a hop would present. Chain hops and the env tier carry a
/// plain bearer; the stored head carries whatever its sealed envelope is, and
/// that kind — never the URL — picks the header. `None` for a legacy
/// `oauth-openai` head, which this route does not dial.
fn hop_credential(hop: &CascadeHop, head: Option<&LinkCredential>) -> Option<ProbeCredential> {
    match head {
        Some(LinkCredential::AnthropicKey(key)) => Some(ProbeCredential::AnthropicKey(key.clone())),
        Some(LinkCredential::OpenAiOAuth(_)) => None,
        Some(LinkCredential::Bearer(_)) | None => Some(ProbeCredential::Bearer(hop.bearer.clone())),
    }
}

/// Reuse the link's last report inside [`PROBE_CACHE_TTL`], else dial once.
async fn probe_through_cache(
    state: &ProviderProbeState,
    target: &ProbeTarget,
    position: i32,
) -> (i64, ProbeReport, bool) {
    let cache_key = target.cache_key(position);
    if let Some((probed_at_ms, report)) = state.cache.get(&cache_key) {
        return (probed_at_ms, report, true);
    }
    let report = state.probe.probe(target).await;
    let probed_at_ms = chrono::Utc::now().timestamp_millis();
    tracing::info!(
        position,
        endpoint = %redacted_endpoint_label(&target.base_url),
        outcome = report.outcome.as_str(),
        status = report.http_status,
        "provider link probe"
    );
    state.cache.put(cache_key, probed_at_ms, report.clone());
    (probed_at_ms, report, false)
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

/// The hops this server does not dial, decided as Swift's `probeHop` did
/// without a socket. `None` means "dial it".
fn configuration_verdict(
    hop: &CascadeHop,
    credential: Option<&ProbeCredential>,
) -> Option<ProviderChainProbeDto> {
    let (reason, disposition) = if !hop.enabled {
        // A parked hop is never attempted, so it can neither serve nor fall
        // over — it is simply skipped.
        ("hop_disabled", "skipped")
    } else if hop.mode != ProviderMode::ExternalHermes {
        // Mock modes have no real provider to reach.
        ("not_external_provider", "propagate")
    } else if !hop.is_usable() {
        ("provider_not_configured", "propagate")
    } else if credential.is_none() {
        // Legacy oauth-openai head: see the module docs.
        (PROBE_NOT_RUN, disposition_for(Some(PROBE_NOT_RUN)))
    } else {
        return None;
    };
    Some(ProviderChainProbeDto {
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

/// A dialled hop's row: the verdict plus the provider-stated numbers.
fn probed_entry(
    hop: &CascadeHop,
    report: &ProbeReport,
    probed_at_ms: i64,
    cached: bool,
) -> ProviderChainProbeDto {
    ProviderChainProbeDto {
        position: hop.position,
        source: hop.source.as_str().to_string(),
        mode: hop.mode.as_str().to_string(),
        endpoint_label: hop.endpoint_label(),
        enabled: hop.enabled,
        ok: report.reason.is_none(),
        reason: report.reason.clone(),
        disposition: disposition_for(report.reason.as_deref()).to_string(),
        probe: Some(ProviderProbeDetailDto {
            outcome: report.outcome.as_str(),
            method: report.method.as_str(),
            http_status: report.http_status,
            latency_ms: report.latency_ms,
            model_count: report.model_count,
            model_ids: report.model_ids.clone(),
            model_ids_truncated: report.model_ids_truncated,
            rate_limit: report
                .rate_limit
                .as_ref()
                .map(|limits| ProviderRateLimitDto {
                    source: limits.source,
                    requests_limit: limits.requests_limit,
                    requests_remaining: limits.requests_remaining,
                    tokens_limit: limits.tokens_limit,
                    tokens_remaining: limits.tokens_remaining,
                }),
            retry_after_seconds: report.retry_after_seconds,
            credit: report.credit.as_ref().map(|credit| ProviderKeyCreditDto {
                limit: credit.limit,
                limit_remaining: credit.limit_remaining,
                usage: credit.usage,
                usage_monthly: credit.usage_monthly,
                is_free_tier: credit.is_free_tier,
            }),
            account_credit: report.account_credit.as_ref().map(|account| {
                ProviderAccountCreditDto {
                    total_credits: account.total_credits,
                    total_usage: account.total_usage,
                }
            }),
            account_credit_needs_management_key: report.account_credit_needs_management_key,
            probed_at_ms,
            cached,
        }),
    }
}

// ---------------------------------------------------------------------------
// GET / PUT / DELETE /v1/provider/link/chain
// ---------------------------------------------------------------------------

pub async fn get_chain(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderChainResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = master_key(&state)?.to_string();

    let (stored_link, stored_chain) =
        with_provider_link_admin_tx(&state.pool, principal.workspace_id, move |conn| {
            Box::pin(async move {
                let link = read_link(conn).await?;
                let chain = read_chain(conn).await?;
                Ok((link, chain))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_chain.get", error))?;

    Ok(Json(chain_response(
        &state,
        &key,
        stored_link.as_ref(),
        &stored_chain,
    )))
}

pub async fn put_chain(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<PutProviderChainRequest>,
) -> Result<Json<ProviderChainResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = master_key(&state)?.to_string();
    let inputs = validated_chain_entries(
        &state.settings.environment,
        state.settings.env_provider.allow_local_loopback,
        &request,
    )?;

    // Seal every supplied bearer BEFORE the transaction opens. Two reasons: the
    // plaintext's lifetime stays as short as possible, and a crypto failure can
    // then be an ordinary 500 instead of something the transaction closure has to
    // smuggle out through its own error type.
    let vault_cfg = effective_model_vault(&state);
    let active_v2 = if vault_cfg.new_envelope_write_enabled {
        let Some(installation_id) = vault_cfg.installation_id.clone() else {
            return Err(ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE,
                "새 모델 금고 봉투 쓰기가 켜져 있지만 MOMO_INSTANCE_ID가 설정되어 있지 않아 저장할 수 없어요.",
            ));
        };
        let active_key = vault_cfg
            .active_master_key(&key)
            .map_err(|error| ApiError::internal("provider_chain.vault_key", error))?;
        Some((installation_id, active_key))
    } else {
        None
    };

    let mut sealed: Vec<PreparedChainHop> = Vec::with_capacity(inputs.len());
    for input in &inputs {
        let secret = match (input.bearer.as_deref(), &active_v2) {
            (None, _) => PreparedChainSecret::KeepExisting,
            (Some(bearer), None) => PreparedChainSecret::Legacy(
                seal_bearer(bearer, &key)
                    .map_err(|error| ApiError::internal("provider_chain.seal", error))?,
            ),
            (Some(bearer), Some((installation_id, active_key))) => {
                let row_id = Uuid::new_v4();
                let binding = ModelVaultBinding {
                    installation_id: installation_id.clone(),
                    purpose: ModelCredentialPurpose::InstanceTeamFallback,
                    credential_row_id: row_id,
                    provider: ProviderFormat::Openai.as_str().to_string(),
                    allowed_destination: input.base_url.clone(),
                    envelope_format: MODEL_ENVELOPE_VERSION_V2,
                    body_generation: 1,
                    scope: ModelCredentialScope::Installation,
                };
                let envelope = seal_v2(bearer, &binding, active_key)
                    .map_err(|error| ApiError::internal("provider_chain.seal_v2", error))?;
                PreparedChainSecret::EnvelopeV2 {
                    row_id,
                    provider_format: ProviderFormat::Openai.as_str().to_string(),
                    envelope,
                }
            }
        };
        sealed.push(PreparedChainHop {
            position: input.position,
            base_url: input.base_url.clone(),
            secret,
            mode: input.mode.as_str().to_string(),
            enabled: input.enabled,
        });
    }

    let workspace_id = principal.workspace_id;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let (stored_link, stored_chain) =
        with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Existing ciphertexts keyed by POSITION, so an operator can
                // park a hop or edit its path without re-typing its write-only
                // bearer — but only while the hop stays on the ORIGIN the key
                // was typed for (#3040), and for v2 rows while the exact bound
                // destination stays unchanged. Preserved hops retain their
                // immutable `id` so v2 row bindings stay valid across edits.
                let existing = read_chain(conn).await?;
                let mut rows: Vec<ChainWriteEntry> = Vec::with_capacity(sealed.len());
                let mut origin_changes: Vec<serde_json::Value> = Vec::new();
                for hop in sealed {
                    let stored = existing.iter().find(|row| row.position == hop.position);
                    let write_entry = match (hop.secret, stored) {
                        (PreparedChainSecret::Legacy(fresh), stored) => {
                            if let Some(stored) =
                                stored.filter(|row| !same_origin(&row.base_url, &hop.base_url))
                            {
                                origin_changes.push(serde_json::json!({
                                    "position": hop.position,
                                    "from": redacted_endpoint_label(&stored.base_url),
                                    "to": redacted_endpoint_label(&hop.base_url),
                                }));
                            }
                            ChainWriteEntry {
                                id: Uuid::new_v4(),
                                position: hop.position,
                                base_url: hop.base_url,
                                bearer_ciphertext: Some(fresh),
                                mode: hop.mode,
                                enabled: hop.enabled,
                                provider_format: None,
                                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
                            }
                        }
                        (
                            PreparedChainSecret::EnvelopeV2 {
                                row_id,
                                provider_format,
                                envelope,
                            },
                            stored,
                        ) => {
                            if let Some(stored) =
                                stored.filter(|row| !same_origin(&row.base_url, &hop.base_url))
                            {
                                origin_changes.push(serde_json::json!({
                                    "position": hop.position,
                                    "from": redacted_endpoint_label(&stored.base_url),
                                    "to": redacted_endpoint_label(&hop.base_url),
                                }));
                            }
                            ChainWriteEntry {
                                id: row_id,
                                position: hop.position,
                                base_url: hop.base_url,
                                bearer_ciphertext: None,
                                mode: hop.mode,
                                enabled: hop.enabled,
                                provider_format: Some(provider_format),
                                envelope: envelope.into_columns(),
                            }
                        }
                        (PreparedChainSecret::KeepExisting, Some(stored)) => {
                            let destination_compatible = if stored.is_confirmed_unmigrated() {
                                same_origin(&stored.base_url, &hop.base_url)
                            } else {
                                stored.base_url == hop.base_url
                            };
                            if !destination_compatible {
                                return Ok(Err(ChainKeyRefusal::OriginChanged {
                                    position: hop.position,
                                    from: redacted_endpoint_label(&stored.base_url),
                                    to: redacted_endpoint_label(&hop.base_url),
                                }));
                            }
                            ChainWriteEntry {
                                id: stored.id,
                                position: hop.position,
                                base_url: hop.base_url,
                                bearer_ciphertext: (!stored.bearer_ciphertext.is_empty())
                                    .then(|| stored.bearer_ciphertext.clone()),
                                mode: hop.mode,
                                enabled: hop.enabled,
                                provider_format: stored.provider_format.clone(),
                                envelope: stored.envelope.clone(),
                            }
                        }
                        (PreparedChainSecret::KeepExisting, None) => {
                            return Ok(Err(ChainKeyRefusal::NewPosition(hop.position)))
                        }
                    };
                    rows.push(write_entry);
                }

                let saved = replace_chain_entries(conn, &rows, member_id).await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "provider_link_chain.updated")
                        .by(member_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.provider_link_chain.audit.v1",
                            serde_json::json!({
                                "positions": saved.iter().map(|row| row.position).collect::<Vec<_>>(),
                                // Endpoint labels only — never a base_url query or
                                // userinfo, never a bearer.
                                "endpoint_labels": saved
                                    .iter()
                                    .map(|row| redacted_endpoint_label(&row.base_url))
                                    .collect::<Vec<_>>(),
                                // #3040: hops whose origin moved, which is only
                                // possible with a freshly typed key. Labels only.
                                "origin_changed": origin_changes,
                            }),
                        ),
                )
                .await?;
                let link = read_link(conn).await?;
                Ok(Ok((link, saved)))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_chain.put", error))?
        .map_err(ChainKeyRefusal::into_api_error)?;

    Ok(Json(chain_response(
        &state,
        &key,
        stored_link.as_ref(),
        &stored_chain,
    )))
}

pub async fn delete_chain(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderChainResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let key = master_key(&state)?.to_string();

    let workspace_id = principal.workspace_id;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let stored_link = with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let removed = delete_all_chain_entries(conn).await?;
            if removed > 0 {
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "provider_link_chain.cleared")
                        .by(member_id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.provider_link_chain.audit.v1",
                            serde_json::json!({"positions": [], "endpoint_labels": []}),
                        ),
                )
                .await?;
            }
            read_link(conn).await
        })
    })
    .await
    .map_err(|error| ApiError::internal("provider_chain.delete", error))?;

    // After the clear the cascade is position 0 alone.
    Ok(Json(chain_response(
        &state,
        &key,
        stored_link.as_ref(),
        &[],
    )))
}

/// The machine code of the #3040 refusal (ADR-0188 R0 `error.code`).
pub const KEY_REQUIRED_FOR_NEW_ORIGIN: &str = "key_required_for_new_origin";

/// Why a hop submitted without a bearer cannot keep one.
#[derive(Debug, Clone, PartialEq, Eq)]
enum ChainKeyRefusal {
    /// Nothing is stored at this position (400, the pre-#3040 sentence the web
    /// draft model already knows).
    NewPosition(i32),
    /// A key is stored here, but for another origin (409, #3040). The labels
    /// are the redacted endpoint projections — never a key, query or userinfo.
    OriginChanged {
        position: i32,
        from: String,
        to: String,
    },
}

impl ChainKeyRefusal {
    fn into_api_error(self) -> ApiError {
        match self {
            ChainKeyRefusal::NewPosition(position) => ApiError::bad_request(format!(
                "bearer is required for new chain position {position}"
            )),
            ChainKeyRefusal::OriginChanged { position, from, to } => ApiError::coded(
                StatusCode::CONFLICT,
                KEY_REQUIRED_FOR_NEW_ORIGIN,
                format!(
                    "chain position {position} moved from {from} to {to}; the stored key is \
                     not sent to a new origin — enter the key for the new provider"
                ),
            ),
        }
    }
}

enum SealedPrimaryWrite {
    Legacy(Vec<u8>),
    EnvelopeV2 {
        credential_id: Uuid,
        provider_format: String,
        envelope: SealedModelEnvelope,
    },
}

enum PreparedChainSecret {
    KeepExisting,
    Legacy(Vec<u8>),
    EnvelopeV2 {
        row_id: Uuid,
        provider_format: String,
        envelope: SealedModelEnvelope,
    },
}

struct PreparedChainHop {
    position: i32,
    base_url: String,
    secret: PreparedChainSecret,
    mode: String,
    enabled: bool,
}

/// Pure validation of the replace-all body (Swift `validatedChainEntries`
/// :241-293).
///
/// It takes the two environment facts rather than the whole state so the rule is
/// unit-testable without booting an app or a pool.
fn validated_chain_entries(
    environment: &str,
    allow_local_loopback: bool,
    request: &PutProviderChainRequest,
) -> Result<Vec<ChainEntryInput>, ApiError> {
    if request.entries.len() > MAX_CHAIN_ENTRIES {
        return Err(ApiError::bad_request(format!(
            "chain may hold at most {MAX_CHAIN_ENTRIES} fallback entries"
        )));
    }
    let mut seen: Vec<i32> = Vec::with_capacity(request.entries.len());
    let mut result = Vec::with_capacity(request.entries.len());
    for entry in &request.entries {
        // Position 0 is the legacy singleton, edited through PUT /v1/provider/link
        // and nowhere else. Accepting it here would create two stores for one hop
        // and let this endpoint overwrite the 583-gated singleton.
        if entry.position < 1 {
            return Err(ApiError::bad_request(
                "position must be >= 1 (position 0 is the provider link singleton)",
            ));
        }
        if seen.contains(&entry.position) {
            return Err(ApiError::bad_request(format!(
                "duplicate chain position {}",
                entry.position
            )));
        }
        seen.push(entry.position);

        let base_url = validated_base_url(&entry.base_url, environment, allow_local_loopback)
            .map_err(|error| ApiError::bad_request(error.to_string()))?;

        let bearer = match entry.bearer.as_deref().map(str::trim) {
            None => None,
            Some("") => {
                return Err(ApiError::bad_request(format!(
                    "bearer must not be empty at position {}",
                    entry.position
                )))
            }
            Some(bearer) => Some(bearer.to_string()),
        };

        result.push(ChainEntryInput {
            position: entry.position,
            base_url,
            bearer,
            mode: resolved_mode(entry.mode.as_deref())?,
            enabled: entry.enabled.unwrap_or(true),
        });
    }
    result.sort_by_key(|entry| entry.position);
    Ok(result)
}

#[cfg(test)]
mod tests {

    /// #2911 (ADR-0147 증보 2026-09-27): no new `auth.json` (oauth-openai)
    /// link can be created — not from onboarding, not from settings, not by a
    /// hand-written PUT. The refusal names the reason and echoes no token.
    #[test]
    fn a_new_oauth_link_is_refused() {
        let request = |format: Option<&str>| crate::dto::PutProviderLinkRequest {
            base_url: "https://chatgpt.com/backend-api/codex".into(),
            bearer: None,
            mode: None,
            oauth: Some(crate::dto::PutProviderOAuthRequest {
                refresh_token: "rt-secret-2911".into(),
                access_token: Some("at-secret-2911".into()),
                expires_at_ms: Some(1),
                account_id: Some("acct".into()),
                account_label: Some("me@example.com".into()),
                client_id: None,
                token_endpoint: None,
            }),
            format: format.map(str::to_string),
        };
        for format in [None, Some("openai")] {
            let error = requested_credential(&request(format))
                .expect_err("a new oauth-openai link must be refused");
            assert_eq!(error.status, StatusCode::BAD_REQUEST);
            let text = format!("{error:?}");
            assert!(text.contains("auth.json"), "{text}");
            assert!(!text.contains("secret-2911"), "token echoed: {text}");
        }
        // The anthropic refusal keeps its own, more specific sentence.
        let error =
            requested_credential(&request(Some("anthropic"))).expect_err("anthropic + oauth");
        assert!(format!("{error:?}").contains("format anthropic takes an API key"));
    }

    /// Review N4: an envelope-shaped bearer is refused instead of being
    /// re-read as another credential kind on decrypt.
    #[test]
    fn an_envelope_shaped_bearer_is_refused() {
        let request = |bearer: &str, format: Option<&str>| crate::dto::PutProviderLinkRequest {
            base_url: "https://api.example.com/v1".into(),
            bearer: Some(bearer.into()),
            mode: None,
            oauth: None,
            format: format.map(str::to_string),
        };
        for format in [None, Some("anthropic")] {
            for bearer in [
                r#"{"kind":"anthropic-key","api_key":"sk-ant-x"}"#,
                r#"{"kind":"oauth-openai","refresh_token":"rt"}"#,
            ] {
                let error = requested_credential(&request(bearer, format)).expect_err(bearer);
                assert_eq!(error.status, StatusCode::BAD_REQUEST);
            }
        }
        // An ordinary key (even `{`-leading garbage that is no envelope) is fine.
        assert_eq!(
            requested_credential(&request("sk-live-abc", None))
                .unwrap()
                .kind_label(),
            "bearer"
        );
    }

    use super::*;
    use crate::dto::PutProviderChainEntry;

    fn validate(
        entries: Vec<PutProviderChainEntry>,
        environment: &str,
        allow_loopback: bool,
    ) -> Result<Vec<ChainEntryInput>, ApiError> {
        validated_chain_entries(
            environment,
            allow_loopback,
            &PutProviderChainRequest { entries },
        )
    }

    #[test]
    fn position_zero_is_refused_because_the_singleton_has_one_writer() {
        let error = validate(
            vec![PutProviderChainEntry {
                position: 0,
                base_url: "https://api.example.com/v1".into(),
                bearer: Some("sk-live-abcdefgh".into()),
                mode: None,
                enabled: None,
            }],
            "local",
            false,
        )
        .expect_err("position 0");
        assert_eq!(error.status, StatusCode::BAD_REQUEST);
        assert!(error
            .message
            .contains("position 0 is the provider link singleton"));
    }

    #[test]
    fn duplicate_positions_and_an_oversized_chain_are_refused() {
        let entry = |position: i32| PutProviderChainEntry {
            position,
            base_url: "https://api.example.com/v1".into(),
            bearer: Some("sk-live-abcdefgh".into()),
            mode: None,
            enabled: None,
        };
        assert!(validate(vec![entry(1), entry(1)], "local", false)
            .expect_err("duplicate")
            .message
            .contains("duplicate chain position 1"));
        let too_many: Vec<_> = (1..=(MAX_CHAIN_ENTRIES as i32 + 1)).map(entry).collect();
        assert!(validate(too_many, "local", false)
            .expect_err("too many")
            .message
            .contains("at most 8"));
    }

    /// Absent bearer is legal (keep the stored one); an *empty* one is not —
    /// the operator cleared the field and meant something by it.
    #[test]
    fn an_absent_bearer_is_legal_and_an_empty_one_is_not() {
        let kept = validate(
            vec![PutProviderChainEntry {
                position: 1,
                base_url: "https://api.example.com/v1".into(),
                bearer: None,
                mode: None,
                enabled: None,
            }],
            "local",
            false,
        )
        .expect("absent bearer keeps the stored ciphertext");
        assert_eq!(kept[0].bearer, None);
        assert!(kept[0].enabled, "enabled defaults to true");
        assert_eq!(
            kept[0].mode,
            ProviderMode::ExternalHermes,
            "configuring a hop is choosing the external boundary"
        );

        assert!(validate(
            vec![PutProviderChainEntry {
                position: 1,
                base_url: "https://api.example.com/v1".into(),
                bearer: Some("   ".into()),
                mode: None,
                enabled: None,
            }],
            "local",
            false,
        )
        .expect_err("empty bearer")
        .message
        .contains("bearer must not be empty at position 1"));
    }

    #[test]
    fn entries_are_stored_in_ascending_position_order() {
        let entry = |position: i32| PutProviderChainEntry {
            position,
            base_url: format!("https://hop{position}.example.com/v1"),
            bearer: Some("sk-live-abcdefgh".into()),
            mode: None,
            enabled: None,
        };
        let sorted = validate(vec![entry(3), entry(1), entry(2)], "local", false).expect("valid");
        assert_eq!(
            sorted
                .iter()
                .map(|entry| entry.position)
                .collect::<Vec<_>>(),
            vec![1, 2, 3]
        );
    }

    /// Everything that needs no socket is decided here; a usable external hop
    /// is handed to the dialler (`None`), and only a legacy OAuth head is still
    /// reported as not run.
    #[test]
    fn configuration_verdicts_decide_what_is_not_dialled() {
        let hop = |mode: ProviderMode, bearer: &str, enabled: bool| CascadeHop {
            position: 1,
            source: CascadeSource::Chain,
            base_url: "https://api.example.com/v1".into(),
            bearer: bearer.into(),
            mode,
            enabled,
        };
        let bearer = |value: &str| Some(ProbeCredential::Bearer(value.into()));

        let parked_hop = hop(ProviderMode::ExternalHermes, "sk-live-abcdefgh", false);
        let parked = configuration_verdict(&parked_hop, bearer("sk-live-abcdefgh").as_ref())
            .expect("parked hops are decided");
        assert_eq!(parked.disposition, "skipped");
        assert_eq!(parked.reason.as_deref(), Some("hop_disabled"));

        let mock_hop = hop(ProviderMode::LocalMock, "sk-live-abcdefgh", true);
        let mock = configuration_verdict(&mock_hop, bearer("x").as_ref()).expect("decided");
        assert_eq!(mock.reason.as_deref(), Some("not_external_provider"));
        assert_eq!(mock.disposition, "propagate");

        let blank_hop = hop(ProviderMode::ExternalHermes, "  ", true);
        let blank = configuration_verdict(&blank_hop, bearer("  ").as_ref()).expect("decided");
        assert_eq!(blank.reason.as_deref(), Some("provider_not_configured"));

        let live = hop(ProviderMode::ExternalHermes, "sk-live-abcdefgh", true);
        assert!(
            configuration_verdict(&live, bearer("sk-live-abcdefgh").as_ref()).is_none(),
            "a usable external hop must be dialled, not labelled probe_not_run"
        );

        let oauth = configuration_verdict(&live, None).expect("legacy OAuth head is not dialled");
        assert_eq!(oauth.reason.as_deref(), Some("probe_not_run"));
        assert_eq!(
            oauth.disposition, "propagate",
            "an unknown reason must not claim the next provider would do better"
        );
    }

    /// #3040: the two refusals of a bearer-less hop keep their own status and
    /// sentence; only the origin move carries the machine code.
    #[test]
    fn a_bearerless_hop_refusal_names_its_reason() {
        let new = ChainKeyRefusal::NewPosition(3).into_api_error();
        assert_eq!(new.status, StatusCode::BAD_REQUEST);
        assert_eq!(new.code, None);
        assert_eq!(new.message, "bearer is required for new chain position 3");

        let moved = ChainKeyRefusal::OriginChanged {
            position: 1,
            from: "https://api.example.com/v1".into(),
            to: "https://evil.example.com/v1".into(),
        }
        .into_api_error();
        assert_eq!(moved.status, StatusCode::CONFLICT);
        assert_eq!(moved.code, Some(KEY_REQUIRED_FOR_NEW_ORIGIN));
        assert!(
            moved.message.contains("chain position 1"),
            "{}",
            moved.message
        );
    }

    #[test]
    fn dispositions_follow_the_cascade_table() {
        assert_eq!(disposition_for(None), "ok");
        assert_eq!(disposition_for(Some("provider_unreachable")), "fall_over");
        assert_eq!(disposition_for(Some("provider_rate_limited")), "fall_over");
        assert_eq!(disposition_for(Some("provider_status_503")), "fall_over");
        assert_eq!(disposition_for(Some("provider_auth_failed")), "propagate");
        assert_eq!(disposition_for(Some("provider_egress_denied")), "propagate");
        assert_eq!(
            disposition_for(Some("provider_invalid_response")),
            "propagate"
        );
    }

    /// ADR-0228 D4 / #6456 Acceptance #3: a v2 auth failure, unknown format, or
    /// unknown generation on the primary link or an enabled backup hop MUST close
    /// cascade resolution with 0 fallback to legacy column, env key, or backup hops.
    #[test]
    fn vault_closed_head_or_enabled_hop_never_falls_back_to_legacy_env_or_backup() {
        let master = "provider-link-cascade-6456-master";
        let env_provider = ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example.com/v1".to_string(),
            bearer: "sk-env-bait-must-never-be-used".to_string(),
            allow_local_loopback: false,
        };
        let vault_cfg = ModelVaultConfig {
            new_envelope_write_enabled: true,
            installation_id: Some("inst-6456".to_string()),
            master_key_ref: "master-v1".to_string(),
            wrap_generation: 1,
        };
        let mk = vault_cfg.active_master_key(master).unwrap();
        let valid_legacy_bait = seal_bearer("sk-legacy-bait", master).unwrap();

        let backup_id = Uuid::from_u128(0x7001);
        let backup_binding = ModelVaultBinding {
            installation_id: "inst-6456".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamFallback,
            credential_row_id: backup_id,
            provider: "openai".to_string(),
            allowed_destination: "https://backup.example.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let valid_backup = StoredChainEntry {
            id: backup_id,
            position: 1,
            base_url: "https://backup.example.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "external-hermes".to_string(),
            enabled: true,
            provider_format: Some("openai".to_string()),
            envelope: seal_v2("sk-backup-bait", &backup_binding, &mk)
                .unwrap()
                .into_columns(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        let head_id = Uuid::from_u128(0x7000);
        let head_binding = ModelVaultBinding {
            installation_id: "inst-6456".to_string(),
            purpose: ModelCredentialPurpose::InstanceTeamPrimary,
            credential_row_id: head_id,
            provider: "openai".to_string(),
            allowed_destination: "https://primary.example.com/v1".to_string(),
            envelope_format: MODEL_ENVELOPE_VERSION_V2,
            body_generation: 1,
            scope: ModelCredentialScope::Installation,
        };
        let valid_head_env = seal_v2("sk-primary-real", &head_binding, &mk).unwrap();

        // Positive control: valid v2 head + valid v2 backup opens cleanly.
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
        let ok = resolve_cascade_with_vault(
            &env_provider,
            &vault_cfg,
            master,
            Some(&good_head),
            std::slice::from_ref(&valid_backup),
        );
        assert!(!ok.head_vault_closed);
        assert!(!ok.enabled_chain_vault_closed);
        assert_eq!(ok.head.config.bearer, "sk-primary-real");
        assert_eq!(ok.hops.len(), 2);

        // Tampered v2 auth, unknown format (99), unknown generation (99) — all beside VALID legacy + env + backup!
        let mut tampered_bytes = valid_head_env.bytes.clone();
        let last = tampered_bytes.len() - 1;
        tampered_bytes[last] ^= 0x01;
        let bad_cases = [
            ModelEnvelopeColumns {
                envelope_format: momo_settings::MODEL_ENVELOPE_FORMAT_V2,
                body_generation: Some(1),
                wrap_generation: Some(1),
                master_key_ref: Some("master-v1".to_string()),
                sealed_envelope: Some(tampered_bytes),
            },
            ModelEnvelopeColumns {
                envelope_format: 99,
                body_generation: Some(1),
                wrap_generation: Some(1),
                master_key_ref: Some("master-v1".to_string()),
                sealed_envelope: Some(vec![99u8; 120]),
            },
            ModelEnvelopeColumns {
                envelope_format: momo_settings::MODEL_ENVELOPE_FORMAT_V2,
                body_generation: Some(1),
                wrap_generation: Some(99),
                master_key_ref: Some("master-v1".to_string()),
                sealed_envelope: Some(
                    seal_v2(
                        "sk-future",
                        &head_binding,
                        &momo_settings::ModelVaultMasterKey::new("master-v1", 99, master).unwrap(),
                    )
                    .unwrap()
                    .bytes,
                ),
            },
        ];

        for bad_envelope in bad_cases {
            let bad_head = StoredProviderLink {
                envelope: bad_envelope,
                ..good_head.clone()
            };
            let res = resolve_cascade_with_vault(
                &env_provider,
                &vault_cfg,
                master,
                Some(&bad_head),
                std::slice::from_ref(&valid_backup),
            );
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
    }

    /// Acceptance #5: canary markers in plaintext, DEK, and master key appear 0
    /// times in `tracing` log output emitted during cascade decryption & failure.
    #[test]
    fn tracing_logs_emit_zero_plaintext_dek_or_master_canaries_on_vault_failure() {
        use std::sync::Mutex;
        use tracing::field::{Field, Visit};
        use tracing::Subscriber;

        const PT_CANARY: &str = "CANARY_LOG_PT_6456";
        const MK_CANARY: &str = "CANARY_LOG_MK_6456_MASTER";
        const DEK_CANARY: [u8; 32] = *b"CANARY_LOG_DEK_6456_NEVER_LEAK32";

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
            installation_id: Some("inst-log-6456".to_string()),
            master_key_ref: "ref-public-log".to_string(),
            wrap_generation: 1,
        };
        let mk = vault_cfg.active_master_key(MK_CANARY).unwrap();
        let row_id = Uuid::from_u128(0x9100);
        let binding = ModelVaultBinding {
            installation_id: "inst-log-6456".to_string(),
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
        // Flip the final byte so `resolve_cascade_with_vault` logs an error event.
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
                MK_CANARY,
                Some(&bad_head),
                &[],
            );
            assert!(res.head_vault_closed);
        });

        let logs = captured.lock().unwrap().clone();
        assert!(!logs.is_empty(), "failure path must emit a diagnostic log");
        let dek_utf8 = std::str::from_utf8(&DEK_CANARY).unwrap();
        assert!(!logs.contains(PT_CANARY), "plaintext canary leaked: {logs}");
        assert!(!logs.contains(MK_CANARY), "master canary leaked: {logs}");
        assert!(!logs.contains(dek_utf8), "DEK canary leaked: {logs}");
    }
}
