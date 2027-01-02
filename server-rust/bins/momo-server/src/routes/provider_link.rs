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
//! 1. **The bearer is write-only.** It arrives in a PUT body, is forwarded to
//!    `momo-agent-worker`'s authenticated internal seal door (ADR-0228 D4 금1
//!    ②-1, #6665) without API-side sealing, and is never logged, audited, or
//!    echoed. Responses carry `bearerConfigured` plus at most a 4-character
//!    tail returned by the worker.
//! 2. **Authorization completes before the GUC.** `require_instance_operator`
//!    runs its read in the operator's own tenant transaction; only afterwards
//!    does `with_provider_link_admin_tx` unlock the `provider_link` policy.
//! 3. **Position 0 is edited here and nowhere else.** `PUT …/chain` refuses
//!    position 0 with a 400, so the singleton has exactly one writer and the two
//!    stores cannot drift into two records of the same hop.
//!
//! ## The live probe (#2960, #7436)
//!
//! `POST /v1/provider/link/test` first decides everything that needs no socket
//! — operator authorization, per-operator rate limit, and the three
//! configuration verdicts (`hop_disabled`, `not_external_provider`,
//! `provider_not_configured`) — without opening any model-key envelope. Hops
//! that need a live read are delegated in one mutually-authenticated internal
//! RPC (`POST /internal/v1/model-vault/probe`) to `momo-agent-worker`, which
//! alone opens the sealed envelopes (ADR-0228 D4), runs one read-only GET
//! through `momo_provider_probe` (ADR-0147 증보 2026-09-27 「연결 확인」), and
//! caches per-link reports for [`PROBE_CACHE_TTL`]. Every call goes through the
//! #2852 egress guard on the worker.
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
//! Two throttles bound what an operator can make the server send: a per-member
//! window on this route (429 + `Retry-After`) and a per-link cache on the
//! worker that reuses the last report for [`PROBE_CACHE_TTL`] instead of
//! dialling again.

use std::collections::HashMap;
use std::sync::Arc;
use std::time::Duration;

use axum::extract::State;
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::Principal;
use momo_db::with_provider_link_admin_tx;
use momo_provider_probe::{ModelVaultSealClient, ProviderProbe, SealClientError};
use momo_settings::key_expiry::{read_expiries, TeamKey};
use momo_settings::{
    known_envelope_format, masked_tail, read_chain_masks, read_chain_metadata, read_link_mask,
    read_link_metadata, redacted_endpoint_label, requires_strict_external_provider, resolve_link,
    validated_base_url, CascadeSource, ChainEntryInput, DecryptedProviderLink, LinkCredential,
    ModelCredentialPurpose, ModelEnvelopeColumns, ModelVaultProbeRequest, ModelVaultRevokeRequest,
    ModelVaultRevokeResponse, ModelVaultSealRequest, ModelVaultSealResponse, ProbeDoorEntry,
    ProviderConfig, ProviderFormat, ProviderMode, ProviderSource, RevokeTarget, SealAuditContext,
    SealPayload, SealPlaintext, SealedCredentialRef, SealedTeamChainEntryProjection,
    SealedTeamChainResult, SealedTeamHeadProjection, SealedTeamPrimaryResult, StoredChainEntry,
    StoredKeyMask, StoredProviderLink, TeamFallbackSealEntry, ATTRIBUTION_NOTICE_KO,
    MAX_CHAIN_ENTRIES, MODEL_ENVELOPE_FORMAT_LEGACY, MODEL_ENVELOPE_FORMAT_V2, PROVIDER_PRESETS,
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

/// Per-hop request timeout for the live probe.
pub const PROBE_TIMEOUT: Duration = Duration::from_secs(10);
/// How long a link's last report is reused instead of dialling again.
pub const PROBE_CACHE_TTL: Duration = Duration::from_secs(20);
/// `POST …/link/test` calls one operator may make per [`OPERATOR_PROBE_WINDOW`].
pub const OPERATOR_PROBES_PER_WINDOW: u32 = 6;
pub const OPERATOR_PROBE_WINDOW: Duration = Duration::from_secs(60);

/// The operator-side throttle state for connection checks. `probe` is retained so
/// conformance harnesses that wire a test probe via `AppState::with_provider_probe`
/// can hand it to the spawned worker door; `momo-server` itself never dials a
/// provider directly (#7436).
pub struct ProviderProbeState {
    probe: Arc<dyn ProviderProbe>,
    pub(super) operators: SlidingWindowRateLimiter,
}

impl ProviderProbeState {
    pub fn new(probe: Arc<dyn ProviderProbe>) -> ProviderProbeState {
        ProviderProbeState {
            probe,
            operators: SlidingWindowRateLimiter::new(),
        }
    }

    pub fn probe(&self) -> Arc<dyn ProviderProbe> {
        Arc::clone(&self.probe)
    }
}

/// Machine error code returned when a v2 / unknown-format / unknown-generation
/// model envelope cannot be opened (ADR-0228 D4 / #6456: fail closed, 0 fallback).
pub const MODEL_VAULT_CLOSED_CODE: &str = "model_vault_closed";
/// Machine error code returned when `MOMO_INSTANCE_ID` is absent for vault sealing.
pub const MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE: &str = "model_vault_installation_id_required";
/// Machine error code returned when `momo-agent-worker`'s internal model vault
/// seal door is unconfigured, unreachable, or fails mutual authentication
/// (ADR-0228 D4 금1 ②-1, #6665: fail closed, 0 API-side fallback sealing).
pub const MODEL_VAULT_SEALER_UNAVAILABLE_CODE: &str = "model_vault_sealer_unavailable";
/// Machine error code returned when new-envelope writes are disabled after v2 rows exist (#7759).
pub const MODEL_VAULT_WRITE_HELD_CODE: &str = "model_vault_write_held";
/// Diagnostic for a team key row sealed before its masked state was recorded (#7235): the read
/// surface opens nothing, so it cannot say more than "check this key" — saving it again records it.
pub const MODEL_VAULT_MASK_MISSING: &str = "model vault masked state not recorded";

pub(crate) fn require_model_vault_sealer(
    state: &AppState,
) -> Result<&Arc<dyn ModelVaultSealClient>, ApiError> {
    state.model_vault_sealer.as_ref().ok_or_else(|| {
        ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당에 연결할 수 없어 키를 저장할 수 없어요. 인스턴스 운영자에게 문의해 주세요.",
        )
    })
}

pub(crate) fn require_seal_installation_id(state: &AppState) -> Result<&str, ApiError> {
    state
        .model_vault
        .installation_id
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .ok_or_else(|| {
            ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE,
                "MOMO_INSTANCE_ID가 설정되어 있지 않아 내부 모델 금고 봉인 요청을 보낼 수 없어요.",
            )
        })
}

pub(crate) fn map_seal_client_error(context: &'static str, error: SealClientError) -> ApiError {
    match error {
        SealClientError::WorkerRefused {
            status,
            code,
            message,
            position,
            from,
            to,
        } => {
            if code == MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE {
                return ApiError::coded(
                    StatusCode::SERVICE_UNAVAILABLE,
                    MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE,
                    "새 모델 금고 봉투 쓰기가 켜져 있지만 MOMO_INSTANCE_ID가 설정되어 있지 않아 저장할 수 없어요.",
                );
            }
            if code == MODEL_VAULT_WRITE_HELD_CODE {
                return ApiError::coded(
                    StatusCode::SERVICE_UNAVAILABLE,
                    MODEL_VAULT_WRITE_HELD_CODE,
                    "새 모델 금고 봉투 쓰기가 꺼져 있어 등록과 갱신이 보류되었어요.",
                );
            }
            if code == "model_vault_fingerprint_reconcile_required" {
                return ApiError::coded(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "model_vault_fingerprint_reconcile_required",
                    "신구 마스터 지문을 함께 대조할 수 없어 개인 키 발급이 닫혀 있어요.",
                );
            }
            if code == "model_vault_restore_sync_required" {
                return ApiError::coded(
                    StatusCode::SERVICE_UNAVAILABLE,
                    "model_vault_restore_sync_required",
                    "복원 뒤 변경 번호와 회수 장부를 맞출 때까지 모델 진단과 호출이 닫혀 있어요.",
                );
            }
            if code == KEY_REQUIRED_FOR_NEW_ORIGIN {
                if let (Some(position), Some(from), Some(to)) = (position, from, to) {
                    return ChainKeyRefusal::OriginChanged { position, from, to }.into_api_error();
                }
            }
            if code == "chain_bearer_required_for_new_position" {
                if let Some(position) = position {
                    return ChainKeyRefusal::NewPosition(position).into_api_error();
                }
            }
            if code == "provider_key_format_unsupported" {
                return ApiError::coded(
                    StatusCode::CONFLICT,
                    "provider_key_format_unsupported",
                    "이 자리의 키는 Anthropic 꼴이라 여기서 바꿀 수 없어요. 키 목록에서 바꿔 주세요.",
                );
            }
            if code == "owner_not_human" {
                return ApiError::bad_request(
                    "ownerMemberId must reference an active human in this workspace",
                );
            }
            if code == "personal_key_owner_has_active_key" {
                return ApiError::coded(
                    StatusCode::CONFLICT,
                    "personal_key_owner_has_active_key",
                    "this member already has an active personal key; revoke it first",
                );
            }
            if code == "personal_key_already_attached" {
                return ApiError::coded(
                    StatusCode::CONFLICT,
                    "personal_key_already_attached",
                    "this key is already attached to a member; one key belongs to one member",
                );
            }
            if status == 400 {
                return ApiError::bad_request(message);
            }
            if status == 404 && code == "personal_key_not_found" {
                return ApiError::not_found("personal key not found");
            }
            if status == 409 {
                let static_code = match code.as_str() {
                    "credential_revoked" => Some("credential_revoked"),
                    "credential_revision_mismatch" => Some("credential_revision_mismatch"),
                    "personal_key_revoked" => Some("personal_key_revoked"),
                    _ => None,
                };
                return match static_code {
                    Some(c) => ApiError::coded(StatusCode::CONFLICT, c, message),
                    None => ApiError::new(StatusCode::CONFLICT, message),
                };
            }
            tracing::error!(
                context,
                status,
                code = %code,
                "internal model vault seal worker refused request"
            );
            ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
                "모델 금고 봉인 담당이 요청을 처리할 수 없어 키 저장을 중단했어요.",
            )
        }
        other => {
            let reason = match other {
                SealClientError::Unreachable => "unreachable",
                SealClientError::Unauthorized => "unauthorized",
                SealClientError::InstallationMismatch => "installation_mismatch",
                SealClientError::ResponseAuthFailed => "response_auth_failed",
                SealClientError::BadResponse => "bad_response",
                SealClientError::RequestPrepFailed => "request_prep_failed",
                SealClientError::WorkerRefused { .. } => unreachable!(),
            };
            tracing::error!(context, reason, "internal model vault seal call failed");
            ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
                "모델 금고 봉인 담당에 닿지 못해 키 저장을 중단했어요.",
            )
        }
    }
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
                key_expires_at_ms: None,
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
        key_expires_at_ms: None,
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

/// A row's vault reference for a masked projection (the API never reads the envelope bytes).
fn stored_ref(id: Uuid, columns: &ModelEnvelopeColumns) -> SealedCredentialRef {
    SealedCredentialRef {
        credential_row_id: id,
        envelope_format: columns.envelope_format,
        body_generation: columns.body_generation,
        wrap_generation: columns.wrap_generation,
        master_key_ref: columns.master_key_ref.clone(),
    }
}

/// #7235: the singleton answer from the stored row and the masked state recorded when it was
/// sealed — **no envelope is opened**. An unknown envelope format is reported closed; a row with
/// no recorded state (sealed before migration 238) is reported as needing a check.
fn link_response_from_stored(
    state: &AppState,
    stored: Option<&StoredProviderLink>,
    mask: Option<&StoredKeyMask>,
) -> ProviderLinkResponse {
    let Some(row) = stored else {
        return link_response(state, None, None, false);
    };
    if !known_envelope_format(row) {
        return link_response(state, Some(row), None, true);
    }
    let Some(mask) = mask else {
        let mut response = link_response(state, Some(row), None, true);
        response.diagnostics = vec![MODEL_VAULT_MASK_MISSING.to_string()];
        return response;
    };
    let provider_format = if mask.kind == "anthropic-key" {
        ProviderFormat::Anthropic
    } else {
        ProviderFormat::Openai
    };
    let mut response = link_response_from_sealed(
        state,
        &SealedTeamPrimaryResult {
            reference: stored_ref(row.credential_id, &row.envelope),
            base_url: row.base_url.clone(),
            endpoint_label: redacted_endpoint_label(&row.base_url),
            mode: row.mode.clone(),
            provider_format: provider_format.as_str().to_string(),
            credential_kind: mask.kind.clone(),
            bearer_configured: true,
            bearer_last4: mask.last4.clone(),
            bearer_unsafe: mask.unsafe_secret.unwrap_or(false),
            updated_at_ms: row.updated_at_ms,
            updated_by: row.updated_by_member_id,
        },
    );
    // #7248: a legacy OAuth grant (ADR-0147) has no wire format, as before 238.
    if mask.kind == momo_settings::OAUTH_OPENAI_KIND {
        response.format = None;
    }
    response
}

/// #7235: the chain answer from stored rows and their recorded masked state, opening nothing.
/// A head with an unknown format or no recorded state is kept as the database head but reported
/// closed (bearer unavailable, nothing attemptable); a hop without recorded state is unavailable.
fn chain_response_from_stored(
    state: &AppState,
    stored_link: Option<&StoredProviderLink>,
    link_mask: Option<&StoredKeyMask>,
    stored_chain: &[StoredChainEntry],
    chain_masks: &HashMap<Uuid, StoredKeyMask>,
) -> ProviderChainResponse {
    let head = stored_link.map(|row| {
        let mask = link_mask.filter(|_| known_envelope_format(row));
        SealedTeamHeadProjection {
            reference: stored_ref(row.credential_id, &row.envelope),
            mode: row.mode.clone(),
            base_url: row.base_url.clone(),
            endpoint_label: redacted_endpoint_label(&row.base_url),
            bearer_configured: mask.is_some_and(|mask| mask.unsafe_secret != Some(true)),
            bearer_unavailable: mask.is_none(),
            bearer_last4: mask.and_then(|mask| mask.last4.clone()),
            usable: mask.is_some() && !row.base_url.trim().is_empty(),
            vault_closed: mask.is_none(),
            updated_at_ms: row.updated_at_ms,
            updated_by: row.updated_by_member_id,
        }
    });
    let mut enabled_chain_vault_closed = false;
    let entries = stored_chain
        .iter()
        .map(|row| {
            let closed = !matches!(
                row.envelope.envelope_format,
                MODEL_ENVELOPE_FORMAT_LEGACY | MODEL_ENVELOPE_FORMAT_V2
            );
            enabled_chain_vault_closed |= closed && row.enabled;
            let mask = chain_masks.get(&row.id).filter(|_| !closed);
            SealedTeamChainEntryProjection {
                reference: stored_ref(row.id, &row.envelope),
                position: row.position,
                mode: row.mode.clone(),
                base_url: row.base_url.clone(),
                endpoint_label: redacted_endpoint_label(&row.base_url),
                enabled: row.enabled,
                bearer_configured: mask.is_some(),
                bearer_unavailable: mask.is_none(),
                bearer_last4: mask.and_then(|mask| mask.last4.clone()),
                usable: mask.is_some() && !row.base_url.trim().is_empty(),
                vault_closed: closed,
                updated_at_ms: row.updated_at_ms,
                updated_by: row.updated_by_member_id,
            }
        })
        .collect();
    chain_response_from_sealed(
        state,
        &SealedTeamChainResult {
            head,
            entries,
            enabled_chain_vault_closed,
        },
    )
}

// ---------------------------------------------------------------------------
// GET / PUT / DELETE /v1/provider/link
// ---------------------------------------------------------------------------

pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderLinkResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;

    // #7235: answer from the masked state recorded at seal time; no master, no opening.
    let (stored, mask, expiries) =
        with_provider_link_admin_tx(&state.pool, principal.workspace_id, move |conn| {
            Box::pin(async move {
                let link = read_link_metadata(conn).await?;
                let mask = read_link_mask(conn).await?;
                Ok((link, mask, read_expiries(conn, false).await?))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_link.get", error))?;

    let mut response = link_response_from_stored(&state, stored.as_ref(), mask.as_ref());
    if response.source == ProviderSource::Database.as_str() {
        response.key_expires_at_ms = stored
            .as_ref()
            .and_then(|row| expiries.get(&TeamKey::Primary(row.credential_id)).copied());
    }
    Ok(Json(response))
}

/// Build `ProviderLinkResponse` directly from the worker's masked seal response
/// without re-opening or decrypting the stored envelope (#6665).
fn link_response_from_sealed(
    state: &AppState,
    res: &SealedTeamPrimaryResult,
) -> ProviderLinkResponse {
    let mode = ProviderMode::from_label(&res.mode).unwrap_or(ProviderMode::ExternalHermes);
    let strict = requires_strict_external_provider(&state.settings.environment);
    let synthetic = ProviderConfig {
        mode,
        base_url: res.base_url.clone(),
        bearer: String::new(),
        allow_local_loopback: state.settings.env_provider.allow_local_loopback,
    };
    let diagnostics = synthetic.validation_errors_with_key_state(
        strict || mode == ProviderMode::ExternalHermes,
        None,
        res.bearer_configured,
        res.bearer_unsafe,
    );
    let availability = synthetic
        .availability_with_key_state(res.bearer_configured, res.bearer_unsafe)
        .to_string();
    ProviderLinkResponse {
        schema: LINK_SCHEMA,
        configured: true,
        source: ProviderSource::Database.as_str().to_string(),
        mode: mode.as_str().to_string(),
        base_url: res.base_url.clone(),
        endpoint_label: res.endpoint_label.clone(),
        bearer_configured: res.bearer_configured,
        bearer_last4: res.bearer_last4.clone(),
        availability,
        key_configured: res.bearer_configured,
        key_expires_at_ms: None,
        updated_at_ms: Some(res.updated_at_ms),
        updated_by: res.updated_by.map(|member| member.to_string()),
        diagnostics,
        credential_kind: Some(res.credential_kind.clone()),
        format: ProviderFormat::from_label(Some(&res.provider_format)).map(ProviderFormat::as_str),
        presets: &PROVIDER_PRESETS,
        credential_meta: None,
    }
}

/// Build `ProviderChainResponse` directly from the worker's masked chain seal
/// response without opening any envelope in `momo-server` (#6665).
fn chain_response_from_sealed(
    state: &AppState,
    res: &SealedTeamChainResult,
) -> ProviderChainResponse {
    let head_vault_closed = res.head.as_ref().is_some_and(|head| head.vault_closed);
    let head_from_database = res
        .head
        .as_ref()
        .is_some_and(|head| head.usable || head.vault_closed);

    let (head_entry, head_attemptable) = if head_from_database {
        let head = res
            .head
            .as_ref()
            .expect("head_from_database implies head is Some");
        let entry = ProviderChainEntryDto {
            position: 0,
            source: CascadeSource::ProviderLink.as_str().to_string(),
            mode: head.mode.clone(),
            base_url: head.base_url.clone(),
            endpoint_label: head.endpoint_label.clone(),
            enabled: true,
            bearer_configured: head.bearer_configured,
            bearer_unavailable: head.bearer_unavailable,
            bearer_last4: head.bearer_last4.clone(),
            key_expires_at_ms: None,
            updated_at_ms: Some(head.updated_at_ms),
            updated_by: head.updated_by.map(|id| id.to_string()),
        };
        (entry, head.usable && !head.vault_closed)
    } else {
        let env = &state.settings.env_provider;
        let entry = ProviderChainEntryDto {
            position: 0,
            source: CascadeSource::Environment.as_str().to_string(),
            mode: env.mode.as_str().to_string(),
            base_url: env.base_url.clone(),
            endpoint_label: redacted_endpoint_label(&env.base_url),
            enabled: true,
            bearer_configured: env.key_configured(),
            bearer_unavailable: false,
            bearer_last4: None,
            key_expires_at_ms: None,
            updated_at_ms: None,
            updated_by: None,
        };
        let attemptable = !env.base_url.trim().is_empty() && !env.bearer.trim().is_empty();
        (entry, attemptable)
    };

    let mut entries = Vec::with_capacity(res.entries.len() + 1);
    entries.push(head_entry);
    let mut attemptable_count = usize::from(head_attemptable);
    for row in &res.entries {
        if row.enabled && row.usable && !row.vault_closed {
            attemptable_count += 1;
        }
        entries.push(ProviderChainEntryDto {
            position: row.position,
            source: CascadeSource::Chain.as_str().to_string(),
            mode: row.mode.clone(),
            base_url: row.base_url.clone(),
            endpoint_label: row.endpoint_label.clone(),
            enabled: row.enabled,
            bearer_configured: row.bearer_configured,
            bearer_unavailable: row.bearer_unavailable,
            bearer_last4: row.bearer_last4.clone(),
            key_expires_at_ms: None,
            updated_at_ms: Some(row.updated_at_ms),
            updated_by: row.updated_by.map(|id| id.to_string()),
        });
    }
    if head_vault_closed || res.enabled_chain_vault_closed {
        attemptable_count = 0;
    }

    ProviderChainResponse {
        schema: CHAIN_SCHEMA,
        fallback_count: entries.len() - 1,
        attemptable_count,
        entries,
    }
}

pub async fn put(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<PutProviderLinkRequest>,
) -> Result<Json<ProviderLinkResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;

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
    if request.expected_updated_at_ms.is_some_and(|ms| ms <= 0) {
        return Err(ApiError::bad_request(
            "expectedUpdatedAtMs must be a positive timestamp",
        ));
    }

    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let seal_request = ModelVaultSealRequest {
        installation_id: installation_id.to_string(),
        list: None,
        purpose: ModelCredentialPurpose::InstanceTeamPrimary,
        workspace_id: None,
        owner_member_id: None,
        audit: SealAuditContext {
            audit_workspace_id: principal.workspace_id,
            actor_member_id: principal.member_id,
            via_token_id: audit_via_token_id(&principal),
        },
        payload: SealPayload::TeamPrimary {
            credential_row_id: Uuid::new_v4(),
            provider: format.as_str().to_string(),
            allowed_destination: base_url,
            mode: mode.as_str().to_string(),
            plaintext: SealPlaintext::new(credential.presentable_bearer()),
            expected_updated_at_ms: request.expected_updated_at_ms,
        },
    };
    drop(credential);

    let sealed = sealer
        .seal(&seal_request)
        .await
        .map_err(|error| map_seal_client_error("provider_link.put", error))?;
    let ModelVaultSealResponse::TeamPrimary(result) = sealed else {
        tracing::error!("internal model vault seal returned mismatched variant for team_primary");
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 저장을 확인할 수 없어요.",
        ));
    };
    Ok(Json(link_response_from_sealed(&state, &result)))
}

pub async fn delete(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderLinkResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    // Revocation delegates through the worker's internal vault door so DB
    // `model_vault_change_epoch` and the DB-external revocation ledger advance
    // atomically with the deletion (ADR-0228 D4 / #7793).
    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let revoke_request = ModelVaultRevokeRequest {
        installation_id: installation_id.to_string(),
        list: None,
        audit: SealAuditContext {
            audit_workspace_id: principal.workspace_id,
            actor_member_id: principal.member_id,
            via_token_id: audit_via_token_id(&principal),
        },
        target: RevokeTarget::TeamPrimary,
    };
    let revoked = sealer
        .revoke(&revoke_request)
        .await
        .map_err(|error| map_seal_client_error("provider_link.delete", error))?;
    let ModelVaultRevokeResponse::TeamPrimary { .. } = revoked else {
        tracing::error!("internal model vault revoke returned mismatched variant for team_primary");
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 팀 키 삭제를 확인할 수 없어요.",
        ));
    };

    // After deletion the effective config is the env fallback.
    Ok(Json(link_response(&state, None, None, false)))
}

// ---------------------------------------------------------------------------
// POST /v1/provider/link/test
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ProbePlanClosed;

struct ProbeHeadMeta {
    source: String,
    mode: String,
    endpoint_label: String,
}

enum PlannedHop {
    Decided(Box<ProviderChainProbeDto>),
    NeedsDoor(i32),
}

struct ProbePlan {
    head: ProbeHeadMeta,
    slots: Vec<PlannedHop>,
    door_positions: Vec<i32>,
}

fn decided_hop(
    position: i32,
    source: CascadeSource,
    mode: ProviderMode,
    base_url: &str,
    enabled: bool,
    reason: &'static str,
    disposition: &'static str,
) -> ProviderChainProbeDto {
    ProviderChainProbeDto {
        position,
        source: source.as_str().to_string(),
        mode: mode.as_str().to_string(),
        endpoint_label: redacted_endpoint_label(base_url),
        enabled,
        ok: false,
        reason: Some(reason.to_string()),
        disposition: disposition.to_string(),
        probe: None,
    }
}

/// Decide every configuration verdict that needs no socket (`hop_disabled`,
/// `not_external_provider`, `provider_not_configured`) without opening any model
/// envelope (#7436). Only hops that require a live provider check (or v2 vault
/// verification) are placed in `door_positions`.
fn plan_probe_hops(
    env_provider: &ProviderConfig,
    stored_link: Option<&StoredProviderLink>,
    stored_chain: &[StoredChainEntry],
) -> Result<ProbePlan, ProbePlanClosed> {
    if stored_link.is_some_and(|row| !known_envelope_format(row))
        || stored_chain.iter().any(|row| {
            row.enabled
                && !matches!(
                    row.envelope.envelope_format,
                    MODEL_ENVELOPE_FORMAT_LEGACY | MODEL_ENVELOPE_FORMAT_V2
                )
        })
    {
        return Err(ProbePlanClosed);
    }

    let mut slots = Vec::with_capacity(stored_chain.len() + 1);
    let mut door_positions = Vec::with_capacity(stored_chain.len() + 1);

    let env_head_plan = || {
        let meta = ProbeHeadMeta {
            source: ProviderSource::Environment.as_str().to_string(),
            mode: env_provider.mode.as_str().to_string(),
            endpoint_label: env_provider.endpoint_label(),
        };
        if env_provider.mode != ProviderMode::ExternalHermes {
            (
                meta,
                PlannedHop::Decided(Box::new(decided_hop(
                    0,
                    CascadeSource::Environment,
                    env_provider.mode,
                    &env_provider.base_url,
                    true,
                    "not_external_provider",
                    "propagate",
                ))),
            )
        } else if env_provider.base_url.trim().is_empty() || env_provider.bearer.trim().is_empty() {
            (
                meta,
                PlannedHop::Decided(Box::new(decided_hop(
                    0,
                    CascadeSource::Environment,
                    env_provider.mode,
                    &env_provider.base_url,
                    true,
                    "provider_not_configured",
                    "propagate",
                ))),
            )
        } else {
            (meta, PlannedHop::NeedsDoor(0))
        }
    };

    let (head, head_slot) = match stored_link {
        Some(row) => {
            let mode = ProviderMode::from_label(&row.mode).unwrap_or(ProviderMode::LocalMock);
            if !row.base_url.trim().is_empty() {
                let meta = ProbeHeadMeta {
                    source: ProviderSource::Database.as_str().to_string(),
                    mode: mode.as_str().to_string(),
                    endpoint_label: redacted_endpoint_label(&row.base_url),
                };
                // A v2 envelope is never decided here, whatever mode the row states:
                // only the worker opens it, and a broken header must still close as
                // `503 model_vault_closed` (as before #7436), not as a 200 verdict.
                if mode != ProviderMode::ExternalHermes
                    && row.envelope.envelope_format != MODEL_ENVELOPE_FORMAT_V2
                {
                    (
                        meta,
                        PlannedHop::Decided(Box::new(decided_hop(
                            0,
                            CascadeSource::ProviderLink,
                            mode,
                            &row.base_url,
                            true,
                            "not_external_provider",
                            "propagate",
                        ))),
                    )
                } else {
                    (meta, PlannedHop::NeedsDoor(0))
                }
            } else if row.envelope.envelope_format == MODEL_ENVELOPE_FORMAT_V2 {
                let meta = ProbeHeadMeta {
                    source: ProviderSource::Database.as_str().to_string(),
                    mode: mode.as_str().to_string(),
                    endpoint_label: redacted_endpoint_label(&row.base_url),
                };
                (meta, PlannedHop::NeedsDoor(0))
            } else {
                env_head_plan()
            }
        }
        None => env_head_plan(),
    };

    if let PlannedHop::NeedsDoor(pos) = head_slot {
        door_positions.push(pos);
    }
    slots.push(head_slot);

    let mut sorted_chain: Vec<&StoredChainEntry> = stored_chain.iter().collect();
    sorted_chain.sort_by_key(|row| row.position);
    for row in sorted_chain {
        let mode = ProviderMode::from_label(&row.mode).unwrap_or(ProviderMode::LocalMock);
        let slot = if !row.enabled {
            PlannedHop::Decided(Box::new(decided_hop(
                row.position,
                CascadeSource::Chain,
                mode,
                &row.base_url,
                false,
                "hop_disabled",
                "skipped",
            )))
        } else if mode != ProviderMode::ExternalHermes
            && row.envelope.envelope_format != MODEL_ENVELOPE_FORMAT_V2
        {
            // Enabled v2 hops go to the worker even when not external, so a broken
            // header closes the whole probe (503 model_vault_closed) as before.
            PlannedHop::Decided(Box::new(decided_hop(
                row.position,
                CascadeSource::Chain,
                mode,
                &row.base_url,
                true,
                "not_external_provider",
                "propagate",
            )))
        } else if row.base_url.trim().is_empty() {
            if row.envelope.envelope_format == MODEL_ENVELOPE_FORMAT_V2 {
                PlannedHop::NeedsDoor(row.position)
            } else {
                PlannedHop::Decided(Box::new(decided_hop(
                    row.position,
                    CascadeSource::Chain,
                    mode,
                    &row.base_url,
                    true,
                    "provider_not_configured",
                    "propagate",
                )))
            }
        } else {
            PlannedHop::NeedsDoor(row.position)
        };
        if let PlannedHop::NeedsDoor(pos) = slot {
            door_positions.push(pos);
        }
        slots.push(slot);
    }

    Ok(ProbePlan {
        head,
        slots,
        door_positions,
    })
}

fn vault_closed_probe_error() -> ApiError {
    ApiError::coded(
        StatusCode::SERVICE_UNAVAILABLE,
        MODEL_VAULT_CLOSED_CODE,
        "모델 금고 봉투를 열 수 없어 연결 확인을 닫았어요. 키 상태를 확인해 주세요.",
    )
}

fn probe_door_unavailable() -> ApiError {
    ApiError::coded(
        StatusCode::SERVICE_UNAVAILABLE,
        MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
        "모델 호출 담당에 연결할 수 없어 연결 확인을 진행할 수 없어요.",
    )
}

fn map_probe_client_error(error: SealClientError) -> ApiError {
    match error {
        SealClientError::WorkerRefused { code, .. } if code == MODEL_VAULT_CLOSED_CODE => {
            vault_closed_probe_error()
        }
        SealClientError::WorkerRefused { code, .. }
            if code == MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE =>
        {
            ApiError::coded(
                StatusCode::SERVICE_UNAVAILABLE,
                MODEL_VAULT_INSTALLATION_ID_REQUIRED_CODE,
                "MOMO_INSTANCE_ID가 설정되어 있지 않아 내부 모델 금고 연결 확인을 보낼 수 없어요.",
            )
        }
        SealClientError::WorkerRefused { status, code, .. } => {
            tracing::error!(
                status,
                code = %code,
                "internal model vault probe worker refused request"
            );
            probe_door_unavailable()
        }
        other => {
            let reason = match other {
                SealClientError::Unreachable => "unreachable",
                SealClientError::Unauthorized => "unauthorized",
                SealClientError::InstallationMismatch => "installation_mismatch",
                SealClientError::ResponseAuthFailed => "response_auth_failed",
                SealClientError::BadResponse => "bad_response",
                SealClientError::RequestPrepFailed => "request_prep_failed",
                SealClientError::WorkerRefused { .. } => unreachable!(),
            };
            tracing::error!(reason, "internal model vault probe call failed");
            probe_door_unavailable()
        }
    }
}

fn map_probe_door_entry(entry: ProbeDoorEntry) -> ProviderChainProbeDto {
    ProviderChainProbeDto {
        position: entry.position,
        source: entry.source,
        mode: entry.mode,
        endpoint_label: entry.endpoint_label,
        enabled: entry.enabled,
        ok: entry.ok,
        reason: entry.reason,
        disposition: entry.disposition,
        probe: entry.probe.map(|detail| ProviderProbeDetailDto {
            outcome: detail.outcome.as_str(),
            method: detail.method.as_str(),
            http_status: detail.http_status,
            latency_ms: detail.latency_ms,
            model_count: detail.model_count,
            model_ids: detail.model_ids,
            model_ids_truncated: detail.model_ids_truncated,
            rate_limit: detail.rate_limit.map(|limits| ProviderRateLimitDto {
                source: limits.source.as_str(),
                requests_limit: limits.requests_limit,
                requests_remaining: limits.requests_remaining,
                tokens_limit: limits.tokens_limit,
                tokens_remaining: limits.tokens_remaining,
            }),
            retry_after_seconds: detail.retry_after_seconds,
            credit: detail.credit.map(|credit| ProviderKeyCreditDto {
                limit: credit.limit,
                limit_remaining: credit.limit_remaining,
                usage: credit.usage,
                usage_monthly: credit.usage_monthly,
                is_free_tier: credit.is_free_tier,
                limit_reset: credit.limit_reset,
                expires_at_ms: credit.expires_at_ms,
            }),
            account_credit: detail
                .account_credit
                .map(|account| ProviderAccountCreditDto {
                    total_credits: account.total_credits,
                    total_usage: account.total_usage,
                }),
            account_credit_needs_management_key: detail.account_credit_needs_management_key,
            probed_at_ms: detail.probed_at_ms,
            cached: detail.cached,
        }),
    }
}

pub async fn test(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Response, ApiError> {
    require_instance_operator(&state, &principal).await?;

    // Per-operator window, checked after authorization so a stranger cannot
    // spend an operator's budget, and before any read or worker call.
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
                let link = read_link_metadata(conn).await?;
                let chain = read_chain_metadata(conn).await?;
                Ok((link, chain))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_link.test", error))?;

    let mut plan = plan_probe_hops(
        &state.settings.env_provider,
        stored_link.as_ref(),
        &stored_chain,
    )
    .map_err(|ProbePlanClosed| vault_closed_probe_error())?;

    let mut door_entries: HashMap<i32, ProviderChainProbeDto> = HashMap::new();
    if !plan.door_positions.is_empty() {
        let door = state
            .model_vault_sealer
            .as_ref()
            .ok_or_else(probe_door_unavailable)?;
        let installation_id = require_seal_installation_id(&state)?;
        let reply = door
            .probe(&ModelVaultProbeRequest {
                installation_id: installation_id.to_string(),
                workspace_id: None,
                positions: plan.door_positions,
                list: false,
            })
            .await
            .map_err(map_probe_client_error)?;
        if let Some(head_meta) = reply.head {
            plan.head = ProbeHeadMeta {
                source: head_meta.source,
                mode: head_meta.mode,
                endpoint_label: head_meta.endpoint_label,
            };
        }
        for entry in reply.entries {
            door_entries.insert(entry.position, map_probe_door_entry(entry));
        }
    }

    let mut entries = Vec::with_capacity(plan.slots.len());
    for slot in plan.slots {
        match slot {
            PlannedHop::Decided(decided) => entries.push(*decided),
            PlannedHop::NeedsDoor(position) => {
                if let Some(probed) = door_entries.remove(&position) {
                    entries.push(probed);
                }
            }
        }
    }
    let head = entries.first();

    Ok(Json(ProviderLinkTestResponse {
        schema: TEST_SCHEMA,
        ok: head.is_some_and(|entry| entry.ok),
        reason: head.and_then(|entry| entry.reason.clone()),
        source: plan.head.source,
        mode: plan.head.mode,
        endpoint_label: plan.head.endpoint_label,
        checked_at_ms: chrono::Utc::now().timestamp_millis(),
        cascade_ok: entries.iter().any(|entry| entry.ok),
        entries,
    })
    .into_response())
}

// ---------------------------------------------------------------------------
// GET / PUT / DELETE /v1/provider/link/chain
// ---------------------------------------------------------------------------

pub async fn get_chain(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderChainResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;

    // #7235: answer from the masked state recorded at seal time; no master, no opening.
    let (stored_link, link_mask, stored_chain, chain_masks, expiries) =
        with_provider_link_admin_tx(&state.pool, principal.workspace_id, move |conn| {
            Box::pin(async move {
                let link = read_link_metadata(conn).await?;
                let link_mask = read_link_mask(conn).await?;
                let chain = read_chain_metadata(conn).await?;
                let chain_masks = read_chain_masks(conn).await?;
                Ok((
                    link,
                    link_mask,
                    chain,
                    chain_masks,
                    read_expiries(conn, true).await?,
                ))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_chain.get", error))?;

    let mut response = chain_response_from_stored(
        &state,
        stored_link.as_ref(),
        link_mask.as_ref(),
        &stored_chain,
        &chain_masks,
    );
    let (head, backups) = response
        .entries
        .split_first_mut()
        .expect("chain includes position zero");
    if let Some(row) = stored_link.filter(|_| head.source == CascadeSource::ProviderLink.as_str()) {
        head.key_expires_at_ms = expiries.get(&TeamKey::Primary(row.credential_id)).copied();
    }
    for (entry, row) in backups.iter_mut().zip(stored_chain) {
        entry.key_expires_at_ms = expiries.get(&TeamKey::Backup(row.id)).copied();
    }
    Ok(Json(response))
}

pub async fn put_chain(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Json(request): Json<PutProviderChainRequest>,
) -> Result<Json<ProviderChainResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;
    let inputs = validated_chain_entries(
        &state.settings.environment,
        state.settings.env_provider.allow_local_loopback,
        &request,
    )?;
    if request.expected_updated_at_ms.is_some_and(|ms| ms <= 0) {
        return Err(ApiError::bad_request(
            "expectedUpdatedAtMs must be a positive timestamp",
        ));
    }

    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let entries = inputs
        .into_iter()
        .map(|input| TeamFallbackSealEntry {
            position: input.position,
            credential_row_id: Uuid::new_v4(),
            provider: ProviderFormat::Openai.as_str().to_string(),
            allowed_destination: input.base_url,
            mode: input.mode.as_str().to_string(),
            enabled: input.enabled,
            plaintext: input.bearer.map(SealPlaintext::new),
        })
        .collect();
    let seal_request = ModelVaultSealRequest {
        installation_id: installation_id.to_string(),
        list: None,
        purpose: ModelCredentialPurpose::InstanceTeamFallback,
        workspace_id: None,
        owner_member_id: None,
        audit: SealAuditContext {
            audit_workspace_id: principal.workspace_id,
            actor_member_id: principal.member_id,
            via_token_id: audit_via_token_id(&principal),
        },
        payload: SealPayload::TeamFallbackChain {
            entries,
            expected_updated_at_ms: request.expected_updated_at_ms,
        },
    };

    let sealed = sealer
        .seal(&seal_request)
        .await
        .map_err(|error| map_seal_client_error("provider_chain.put", error))?;
    let ModelVaultSealResponse::TeamFallbackChain(result) = sealed else {
        tracing::error!(
            "internal model vault seal returned mismatched variant for team_fallback_chain"
        );
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 예비 키 저장을 확인할 수 없어요.",
        ));
    };
    Ok(Json(chain_response_from_sealed(&state, &result)))
}

pub async fn delete_chain(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
) -> Result<Json<ProviderChainResponse>, ApiError> {
    require_instance_operator(&state, &principal).await?;

    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let revoke_request = ModelVaultRevokeRequest {
        installation_id: installation_id.to_string(),
        list: None,
        audit: SealAuditContext {
            audit_workspace_id: principal.workspace_id,
            actor_member_id: principal.member_id,
            via_token_id: audit_via_token_id(&principal),
        },
        target: RevokeTarget::TeamFallbackChain,
    };
    let revoked = sealer
        .revoke(&revoke_request)
        .await
        .map_err(|error| map_seal_client_error("provider_chain.delete", error))?;
    let ModelVaultRevokeResponse::TeamFallbackChain { .. } = revoked else {
        tracing::error!(
            "internal model vault revoke returned mismatched variant for team_fallback_chain"
        );
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 예비 키 삭제를 확인할 수 없어요.",
        ));
    };

    let workspace_id = principal.workspace_id;
    let (stored_link, link_mask) =
        with_provider_link_admin_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let link = read_link_metadata(conn).await?;
                let mask = read_link_mask(conn).await?;
                Ok((link, mask))
            })
        })
        .await
        .map_err(|error| ApiError::internal("provider_chain.delete", error))?;

    // After the clear the cascade is position 0 alone (#7235: from masked state, opening nothing).
    Ok(Json(chain_response_from_stored(
        &state,
        stored_link.as_ref(),
        link_mask.as_ref(),
        &[],
        &HashMap::new(),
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
            expected_updated_at_ms: None,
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
            expected_updated_at_ms: None,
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
    use momo_settings::{
        ModelEnvelopeColumns, ProbeDoorDetail, ProbeDoorEntry, ProbeDoorMethod, ProbeDoorOutcome,
        ProbeDoorRateLimit, ProbeDoorRateLimitSource,
    };

    fn validate(
        entries: Vec<PutProviderChainEntry>,
        environment: &str,
        allow_loopback: bool,
    ) -> Result<Vec<ChainEntryInput>, ApiError> {
        validated_chain_entries(
            environment,
            allow_loopback,
            &PutProviderChainRequest {
                entries,
                expected_updated_at_ms: None,
            },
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

    /// #7436 Acceptance #4: the three configuration verdicts (`hop_disabled`,
    /// `not_external_provider`, `provider_not_configured`) are decided in the API with 0 worker
    /// door requests; live hops are queued for the door; unknown formats close immediately.
    #[test]
    fn plan_probe_hops_decides_three_verdicts_without_door_and_queues_live_hops() {
        let chain_row =
            |position: i32, mode: &str, base_url: &str, enabled: bool| StoredChainEntry {
                id: Uuid::from_u128(position as u128),
                position,
                base_url: base_url.to_string(),
                bearer_ciphertext: vec![1, 2, 3],
                mode: mode.to_string(),
                enabled,
                provider_format: Some("openai".to_string()),
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
                updated_by_member_id: None,
                updated_at_ms: 1,
            };

        // 1. All three non-dialled verdicts -> door_positions is EMPTY (0 door requests).
        let unconfigured_env = ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example.com/v1".to_string(),
            bearer: "   ".to_string(),
            allow_local_loopback: false,
        };
        let plan = plan_probe_hops(
            &unconfigured_env,
            None,
            &[
                chain_row(1, "external-hermes", "https://parked.example.com/v1", false),
                chain_row(2, "local-mock", "https://mock.example.com/v1", true),
                chain_row(3, "external-hermes", "   ", true),
            ],
        )
        .expect("three configuration verdicts succeed");
        assert!(
            plan.door_positions.is_empty(),
            "zero worker requests for disabled/non-external/unconfigured hops"
        );
        let verdicts: Vec<(&str, &str)> = plan
            .slots
            .iter()
            .map(|slot| match slot {
                PlannedHop::Decided(dto) => (
                    dto.reason.as_deref().unwrap_or(""),
                    dto.disposition.as_str(),
                ),
                PlannedHop::NeedsDoor(p) => panic!("unexpected door call for position {p}"),
            })
            .collect();
        assert_eq!(
            verdicts,
            vec![
                ("provider_not_configured", "propagate"),
                ("hop_disabled", "skipped"),
                ("not_external_provider", "propagate"),
                ("provider_not_configured", "propagate"),
            ]
        );

        // 2. Non-external DB head -> decided locally (0 door calls).
        let mock_head = StoredProviderLink {
            credential_id: Uuid::from_u128(10),
            base_url: "http://127.0.0.1:8088/v1".to_string(),
            bearer_ciphertext: vec![1, 2, 3],
            mode: "local-mock".to_string(),
            provider_format: Some("openai".to_string()),
            envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let mock_plan = plan_probe_hops(&unconfigured_env, Some(&mock_head), &[])
            .expect("non-external DB head");
        assert!(mock_plan.door_positions.is_empty());

        // 3. Live head + parked hop + live backup -> door gets ONLY [0, 2].
        let live_head = StoredProviderLink {
            mode: "external-hermes".to_string(),
            ..mock_head.clone()
        };
        let live_plan = plan_probe_hops(
            &unconfigured_env,
            Some(&live_head),
            &[
                chain_row(1, "external-hermes", "https://parked.example.com/v1", false),
                chain_row(2, "external-hermes", "https://live.example.com/v1", true),
            ],
        )
        .expect("live cascade");
        assert_eq!(live_plan.door_positions, vec![0, 2]);

        // 4. Unknown envelope format -> closed immediately (503 model_vault_closed).
        let mut unknown_head = live_head;
        unknown_head.envelope.envelope_format = 99;
        assert!(plan_probe_hops(&unconfigured_env, Some(&unknown_head), &[]).is_err());
    }

    /// #7436 r1 Medium-3: a v2 envelope whose row states a non-external mode must still reach the
    /// worker door (which opens it and closes as 503 `model_vault_closed` on a broken header)
    /// instead of being decided locally as a 200 `not_external_provider`. A disabled v2 hop and a
    /// legacy non-external row stay local, exactly as before.
    #[test]
    fn a_v2_envelope_with_a_non_external_mode_is_sent_to_the_door_not_decided_locally() {
        let env = ProviderConfig {
            mode: ProviderMode::ExternalHermes,
            base_url: "https://env.example.com/v1".to_string(),
            bearer: "x".to_string(),
            allow_local_loopback: false,
        };
        let v2_columns = || {
            let mut columns = ModelEnvelopeColumns::legacy_unmigrated();
            columns.envelope_format = MODEL_ENVELOPE_FORMAT_V2;
            columns
        };
        let head = |base_url: &str, envelope: ModelEnvelopeColumns| StoredProviderLink {
            credential_id: Uuid::from_u128(20),
            base_url: base_url.to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "local-mock".to_string(),
            provider_format: Some("openai".to_string()),
            envelope,
            updated_by_member_id: None,
            updated_at_ms: 1,
        };
        let hop = |position: i32, enabled: bool, envelope: ModelEnvelopeColumns| StoredChainEntry {
            id: Uuid::from_u128(position as u128),
            position,
            base_url: "https://mock.example.com/v1".to_string(),
            bearer_ciphertext: Vec::new(),
            mode: "local-mock".to_string(),
            enabled,
            provider_format: Some("openai".to_string()),
            envelope,
            updated_by_member_id: None,
            updated_at_ms: 1,
        };

        for base_url in ["http://127.0.0.1:8088/v1", ""] {
            let plan = plan_probe_hops(&env, Some(&head(base_url, v2_columns())), &[])
                .expect("v2 head plans");
            assert_eq!(
                plan.door_positions,
                vec![0],
                "non-external v2 head (base_url {base_url:?}) must go to the door"
            );
        }

        let plan = plan_probe_hops(
            &env,
            None,
            &[
                hop(1, true, v2_columns()),
                hop(2, false, v2_columns()),
                hop(3, true, ModelEnvelopeColumns::legacy_unmigrated()),
            ],
        )
        .expect("chain plans");
        assert_eq!(
            plan.door_positions,
            vec![0, 1],
            "env head (external, usable) + the enabled non-external v2 hop are sent; disabled and legacy hops stay local"
        );

        // Legacy non-external head stays local (0 door calls), as before.
        let legacy = plan_probe_hops(
            &env,
            Some(&head(
                "http://127.0.0.1:8088/v1",
                ModelEnvelopeColumns::legacy_unmigrated(),
            )),
            &[],
        )
        .expect("legacy head plans");
        assert!(legacy.door_positions.is_empty());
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

    /// #7436 Acceptance #6: golden projection from worker door entry & closed error preserves
    /// the exact status code and JSON vocabulary of `POST /v1/provider/link/test`.
    #[test]
    fn probe_door_projection_and_closed_error_preserve_exact_vocabulary() {
        let dto = map_probe_door_entry(ProbeDoorEntry {
            position: 0,
            source: "provider_link".to_string(),
            mode: "external-hermes".to_string(),
            endpoint_label: "https://api.openai.com/v1".to_string(),
            enabled: true,
            ok: true,
            reason: None,
            disposition: "ok".to_string(),
            probe: Some(ProbeDoorDetail {
                outcome: ProbeDoorOutcome::Ok,
                method: ProbeDoorMethod::Models,
                http_status: Some(200),
                latency_ms: 42,
                model_count: Some(2),
                model_ids: Some(vec!["gpt-a".to_string(), "gpt-b".to_string()]),
                model_ids_truncated: false,
                rate_limit: Some(ProbeDoorRateLimit {
                    source: ProbeDoorRateLimitSource::XRateLimit,
                    requests_limit: Some(5000),
                    requests_remaining: Some(4999),
                    tokens_limit: None,
                    tokens_remaining: None,
                }),
                retry_after_seconds: None,
                credit: None,
                account_credit: None,
                account_credit_needs_management_key: false,
                probed_at_ms: 1_700_000_000_000,
                cached: false,
            }),
        });
        let value = serde_json::to_value(&dto).expect("serialize golden probe dto");
        assert_eq!(
            value,
            serde_json::json!({
                "position": 0,
                "source": "provider_link",
                "mode": "external-hermes",
                "endpointLabel": "https://api.openai.com/v1",
                "enabled": true,
                "ok": true,
                "disposition": "ok",
                "probe": {
                    "outcome": "ok",
                    "method": "models",
                    "httpStatus": 200,
                    "latencyMs": 42,
                    "modelCount": 2,
                    "modelIds": ["gpt-a", "gpt-b"],
                    "rateLimit": {
                        "source": "x-ratelimit",
                        "requestsLimit": 5000,
                        "requestsRemaining": 4999
                    },
                    "probedAtMs": 1_700_000_000_000i64,
                    "cached": false
                }
            })
        );

        let closed = map_probe_client_error(SealClientError::WorkerRefused {
            status: 503,
            code: MODEL_VAULT_CLOSED_CODE.to_string(),
            message: "closed".to_string(),
            position: None,
            from: None,
            to: None,
        });
        assert_eq!(closed.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(closed.code, Some(MODEL_VAULT_CLOSED_CODE));

        let down = map_probe_client_error(SealClientError::Unreachable);
        assert_eq!(down.status, StatusCode::SERVICE_UNAVAILABLE);
        assert_eq!(down.code, Some(MODEL_VAULT_SEALER_UNAVAILABLE_CODE));
    }

    #[test]
    fn probe_key_timing_keeps_its_wire_names_and_stays_absent_when_unknown() {
        for reset in [None, Some("daily"), Some("weekly"), Some("monthly")] {
            let mut credit =
                serde_json::json!({"limit": null, "limitRemaining": null, "usage": 1.0});
            if let Some(reset) = reset {
                credit["limitReset"] = reset.into();
                credit["expiresAtMs"] = 946684800123_i64.into();
            }
            let entry = serde_json::from_value(serde_json::json!({
                "position": 0, "source": "provider_link", "mode": "external-hermes",
                "endpointLabel": "openrouter.ai", "enabled": true, "ok": true, "disposition": "ok",
                "probe": {"outcome": "ok", "method": "key", "latencyMs": 1, "probedAtMs": 2,
                    "cached": false, "credit": credit}
            }))
            .unwrap();
            let value = serde_json::to_value(map_probe_door_entry(entry)).unwrap();
            assert_eq!(value["probe"]["credit"], credit);
        }
    }

    #[test]
    fn concurrency_and_replace_request_fields_are_optional_and_closed_world() {
        let link_without: PutProviderLinkRequest = serde_json::from_value(serde_json::json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "sk-live-abcdefgh"
        }))
        .expect("PutProviderLinkRequest without expectedUpdatedAtMs");
        assert_eq!(link_without.expected_updated_at_ms, None);

        let link_with: PutProviderLinkRequest = serde_json::from_value(serde_json::json!({
            "baseUrl": "https://api.openai.com/v1",
            "bearer": "sk-live-abcdefgh",
            "expectedUpdatedAtMs": 1_700_000_000_001i64
        }))
        .expect("PutProviderLinkRequest with expectedUpdatedAtMs");
        assert_eq!(link_with.expected_updated_at_ms, Some(1_700_000_000_001));

        assert!(
            serde_json::from_value::<PutProviderLinkRequest>(serde_json::json!({
                "baseUrl": "https://api.openai.com/v1",
                "bearer": "sk-live-abcdefgh",
                "unexpectedField": 1
            }))
            .is_err()
        );

        let chain_without: PutProviderChainRequest = serde_json::from_value(serde_json::json!({
            "entries": []
        }))
        .expect("PutProviderChainRequest without expectedUpdatedAtMs");
        assert_eq!(chain_without.expected_updated_at_ms, None);

        let chain_with: PutProviderChainRequest = serde_json::from_value(serde_json::json!({
            "entries": [],
            "expectedUpdatedAtMs": 1_700_000_000_002i64
        }))
        .expect("PutProviderChainRequest with expectedUpdatedAtMs");
        assert_eq!(chain_with.expected_updated_at_ms, Some(1_700_000_000_002));

        let owner = Uuid::new_v4();
        let old_id = Uuid::new_v4();
        let personal_without: crate::dto::IssuePersonalKeyRequest =
            serde_json::from_value(serde_json::json!({
                "ownerMemberId": owner,
                "apiKey": "sk-live-abcdefgh",
                "baseUrl": "https://api.openai.com/v1"
            }))
            .expect("IssuePersonalKeyRequest without replaceLinkId");
        assert_eq!(personal_without.replace_link_id, None);

        let personal_with: crate::dto::IssuePersonalKeyRequest =
            serde_json::from_value(serde_json::json!({
                "ownerMemberId": owner,
                "apiKey": "sk-live-abcdefgh",
                "baseUrl": "https://api.openai.com/v1",
                "replaceLinkId": old_id
            }))
            .expect("IssuePersonalKeyRequest with replaceLinkId");
        assert_eq!(personal_with.replace_link_id, Some(old_id));

        assert!(
            serde_json::from_value::<crate::dto::IssuePersonalKeyRequest>(serde_json::json!({
                "ownerMemberId": owner,
                "apiKey": "sk-live-abcdefgh",
                "baseUrl": "https://api.openai.com/v1",
                "unexpectedField": true
            }))
            .is_err()
        );
    }
}
