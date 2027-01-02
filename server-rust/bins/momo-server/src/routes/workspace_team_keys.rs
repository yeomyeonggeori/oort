//! Workspace-scoped team provider keys (ADR-0228 D3/D4 발1 · ADR-0229 R36 · #7794).
//!
//! ```text
//! GET   /v1/workspaces/{ws}/team-keys                  list this workspace's team keys
//! POST  /v1/workspaces/{ws}/team-keys                  register a workspace team key (sealed via worker)
//! PATCH /v1/workspaces/{ws}/team-keys/{key_id}         update usage flags / position / models / pricing
//! POST  /v1/workspaces/{ws}/team-keys/{key_id}/revoke  monotonically revoke a workspace team key
//! ```
//!
//! ## Contract invariants
//!
//! 1. **Strictly workspace-scoped human `Owner` / `Admin` (R36).** Regular members, guests,
//!    channel admins, agents, narrow tokens, and installation operators without workspace admin
//!    membership are all refused (`403`) with 0 writes and 0 seals.
//! 2. **Completely separated from installation keys (`routes/provider_link.rs`).** Every query
//!    runs in a plain tenant transaction (`with_tenant_tx` / `with_tenant_tx_prelude` + FORCE RLS
//!    `ws_isolation`), NEVER sets `app.provider_link_admin`, and returns only this workspace's
//!    `workspace_provider_link` rows (`keySource: "workspace_team"`).
//! 3. **Zero API-side sealing or plaintext exposure.** `create` forwards the write-only `apiKey`
//!    to `momo-agent-worker`'s authenticated internal seal door (`POST /internal/v1/model-vault/seal`).
//!    `momo_app` has zero `SELECT`/`INSERT`/`UPDATE` privilege on `sealed_envelope`. Responses and
//!    audit entries carry zero key plaintext, ciphertext, or fingerprints.
//! 4. **Public HTTPS destinations only.** Direct custom URLs require public `https://` with zero
//!    exemptions for local loopback, local host lists, or operator hosts, and are immutable after
//!    registration. Duplicate/slot refusals return a uniform `409` without revealing other spaces.

use axum::extract::{Path, State};
use axum::http::{HeaderMap, StatusCode};
use axum::{Extension, Json};
use momo_auth::{active_workspace_role, Principal};
use momo_db::{with_tenant_tx, DbError};
use momo_provider_probe::SealClientError;
use momo_settings::{
    authorize_workspace_team_key_admin, list_workspace_team_keys_in_tx, normalize_allowed_models,
    normalize_billing_org, normalize_idempotency_key, normalize_pricing_version,
    update_workspace_team_key_with_audit_in_tx, validate_workspace_team_api_key,
    validate_workspace_team_destination, validate_workspace_team_slot, EgressPolicy,
    ModelVaultRevokeRequest, ModelVaultRevokeResponse, ModelVaultSealRequest,
    ModelVaultSealResponse, ProviderFormat, RevokeTarget, SealAuditContext, SealPayload,
    SealPlaintext, SealedWorkspaceTeamResult, UpdateWorkspaceTeamKeyInput, WorkspaceTeamKeyInvalid,
    WorkspaceTeamKeyMeta, WorkspaceTeamKeyMutationDenied, WorkspaceTeamProviderId,
    WorkspaceTeamSlotKind,
};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::provider_link::{
    map_seal_client_error, require_model_vault_sealer, require_seal_installation_id,
    MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
};
use crate::routes::shared::{
    audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope, DbRejectable,
};
use crate::AppState;

pub const WORKSPACE_TEAM_KEY_SCHEMA: &str = "momo.workspace_team_key.v0";
pub const WORKSPACE_TEAM_KEYS_SCHEMA: &str = "momo.workspace_team_keys.v0";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WorkspaceTeamKeyUsageFlagsDto {
    pub team_agent_reply: bool,
    pub automated_work: bool,
    pub voice_transcription: bool,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchWorkspaceTeamKeyUsageFlagsRequest {
    #[serde(default)]
    pub team_agent_reply: Option<bool>,
    #[serde(default)]
    pub automated_work: Option<bool>,
    #[serde(default)]
    pub voice_transcription: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateWorkspaceTeamKeyRequest {
    pub slot_kind: String,
    #[serde(default)]
    pub position: Option<i32>,
    pub provider: String,
    #[serde(default)]
    pub provider_format: Option<String>,
    pub base_url: String,
    pub billing_org: String,
    pub api_key: String,
    #[serde(default)]
    pub allowed_models: Vec<String>,
    #[serde(default)]
    pub pricing_version: Option<String>,
    #[serde(default)]
    pub usage_flags: Option<PatchWorkspaceTeamKeyUsageFlagsRequest>,
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PatchWorkspaceTeamKeyRequest {
    #[serde(default)]
    pub position: Option<i32>,
    #[serde(default)]
    pub billing_org: Option<String>,
    #[serde(default)]
    pub allowed_models: Option<Vec<String>>,
    /// Present with `null` clears `pricingVersion`; omitted leaves it unchanged.
    #[serde(default, deserialize_with = "deserialize_double_option")]
    pub pricing_version: Option<Option<String>>,
    #[serde(default)]
    pub usage_flags: Option<PatchWorkspaceTeamKeyUsageFlagsRequest>,
    #[serde(default)]
    pub enabled: Option<bool>,
    #[serde(default)]
    pub expected_revision: Option<i32>,
}

fn deserialize_double_option<'de, T, D>(deserializer: D) -> Result<Option<Option<T>>, D::Error>
where
    T: Deserialize<'de>,
    D: serde::Deserializer<'de>,
{
    Deserialize::deserialize(deserializer).map(Some)
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTeamKeyVaultRefDto {
    pub credential_row_id: String,
    pub envelope_format: i16,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub body_generation: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub wrap_generation: Option<i32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub key_ref_label: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTeamKeyDto {
    pub schema: &'static str,
    pub id: String,
    pub workspace_id: String,
    pub slot_kind: &'static str,
    pub position: i32,
    pub provider: String,
    pub provider_format: String,
    pub endpoint_label: String,
    pub host: String,
    pub is_direct_url: bool,
    pub billing_org: String,
    pub allowed_models: Vec<String>,
    pub pricing_version: Option<String>,
    pub key_source: String,
    pub usage_flags: WorkspaceTeamKeyUsageFlagsDto,
    pub enabled: bool,
    pub bearer_configured: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bearer_last4: Option<String>,
    pub vault_ref: WorkspaceTeamKeyVaultRefDto,
    pub revision: i32,
    pub status: &'static str,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceTeamKeyListResponse {
    pub schema: &'static str,
    pub workspace_id: String,
    pub keys: Vec<WorkspaceTeamKeyDto>,
}

pub fn dto_from_meta(meta: &WorkspaceTeamKeyMeta) -> WorkspaceTeamKeyDto {
    WorkspaceTeamKeyDto {
        schema: WORKSPACE_TEAM_KEY_SCHEMA,
        id: meta.id.to_string(),
        workspace_id: meta.workspace_id.to_string(),
        slot_kind: meta.slot_kind.as_str(),
        position: meta.position,
        provider: meta.provider.clone(),
        provider_format: meta.provider_format.clone(),
        endpoint_label: meta.endpoint_label(),
        host: meta.host(),
        is_direct_url: meta.is_direct_url,
        billing_org: meta.billing_org.clone(),
        allowed_models: meta.allowed_models.clone(),
        pricing_version: meta.pricing_version.clone(),
        key_source: meta.key_source.clone(),
        usage_flags: WorkspaceTeamKeyUsageFlagsDto {
            team_agent_reply: meta.usage_flags.team_agent_reply,
            automated_work: meta.usage_flags.automated_work,
            voice_transcription: meta.usage_flags.voice_transcription,
        },
        enabled: meta.enabled,
        bearer_configured: true,
        bearer_last4: meta.bearer_last4.clone(),
        vault_ref: WorkspaceTeamKeyVaultRefDto {
            credential_row_id: meta.id.to_string(),
            envelope_format: meta.envelope_format,
            body_generation: Some(meta.body_generation),
            wrap_generation: Some(meta.wrap_generation),
            key_ref_label: Some(meta.master_key_ref.clone()),
        },
        revision: meta.revision,
        status: if meta.is_revoked() {
            "revoked"
        } else {
            "active"
        },
        created_at_ms: meta.created_at.timestamp_millis(),
        updated_at_ms: meta.updated_at.timestamp_millis(),
        revoked_at_ms: meta.revoked_at.map(|ts| ts.timestamp_millis()),
    }
}

pub fn dto_from_sealed(res: &SealedWorkspaceTeamResult) -> WorkspaceTeamKeyDto {
    WorkspaceTeamKeyDto {
        schema: WORKSPACE_TEAM_KEY_SCHEMA,
        id: res.reference.credential_row_id.to_string(),
        workspace_id: res.workspace_id.to_string(),
        slot_kind: res.slot_kind.as_str(),
        position: res.position,
        provider: res.provider.clone(),
        provider_format: res.provider_format.clone(),
        endpoint_label: res.endpoint_label.clone(),
        host: res.host.clone(),
        is_direct_url: res.is_direct_url,
        billing_org: res.billing_org.clone(),
        allowed_models: res.allowed_models.clone(),
        pricing_version: res.pricing_version.clone(),
        key_source: res.key_source.clone(),
        usage_flags: WorkspaceTeamKeyUsageFlagsDto {
            team_agent_reply: res.use_team_agent_reply,
            automated_work: res.use_automated_work,
            voice_transcription: res.use_voice_transcription,
        },
        enabled: res.enabled,
        bearer_configured: res.bearer_configured,
        bearer_last4: res.bearer_last4.clone(),
        vault_ref: WorkspaceTeamKeyVaultRefDto {
            credential_row_id: res.reference.credential_row_id.to_string(),
            envelope_format: res.reference.envelope_format,
            body_generation: res.reference.body_generation,
            wrap_generation: res.reference.wrap_generation,
            key_ref_label: res.reference.master_key_ref.clone(),
        },
        revision: res.revision,
        status: if res.revoked_at_ms.is_some() {
            "revoked"
        } else {
            "active"
        },
        created_at_ms: res.created_at_ms,
        updated_at_ms: res.updated_at_ms,
        revoked_at_ms: res.revoked_at_ms,
    }
}

fn map_invalid(err: WorkspaceTeamKeyInvalid) -> ApiError {
    let code = match err {
        WorkspaceTeamKeyInvalid::InvalidProvider => "workspace_team_key_invalid_provider",
        WorkspaceTeamKeyInvalid::InvalidProviderFormat => "workspace_team_key_invalid_format",
        WorkspaceTeamKeyInvalid::InvalidSlotOrPosition => "workspace_team_key_invalid_slot",
        WorkspaceTeamKeyInvalid::InvalidDestination => "workspace_team_key_invalid_destination",
        WorkspaceTeamKeyInvalid::InvalidBillingOrg => "workspace_team_key_billing_org_required",
        WorkspaceTeamKeyInvalid::InvalidAllowedModels => "workspace_team_key_invalid_models",
        WorkspaceTeamKeyInvalid::InvalidPricingVersion => "workspace_team_key_invalid_pricing",
        WorkspaceTeamKeyInvalid::InvalidIdempotencyKey => {
            "workspace_team_key_invalid_idempotency_key"
        }
        WorkspaceTeamKeyInvalid::InvalidApiKey => "workspace_team_key_invalid_api_key",
        WorkspaceTeamKeyInvalid::InvalidRevision => "workspace_team_key_invalid_revision",
    };
    ApiError::coded(StatusCode::BAD_REQUEST, code, err.to_string())
}

fn map_mutation_denied(err: WorkspaceTeamKeyMutationDenied) -> ApiError {
    match err {
        WorkspaceTeamKeyMutationDenied::Forbidden => ApiError::coded(
            StatusCode::FORBIDDEN,
            "workspace_admin_required",
            "active human workspace owner or admin required",
        ),
        WorkspaceTeamKeyMutationDenied::NotFound => ApiError::coded(
            StatusCode::NOT_FOUND,
            "workspace_team_key_not_found",
            "workspace team key not found",
        ),
        WorkspaceTeamKeyMutationDenied::Revoked => ApiError::coded(
            StatusCode::CONFLICT,
            "workspace_team_key_revoked",
            "revoked workspace team key cannot be modified",
        ),
        WorkspaceTeamKeyMutationDenied::RevisionMismatch => ApiError::coded(
            StatusCode::CONFLICT,
            "workspace_team_key_revision_mismatch",
            "workspace team key revision changed concurrently",
        ),
        WorkspaceTeamKeyMutationDenied::SlotConflict => ApiError::coded(
            StatusCode::CONFLICT,
            "workspace_team_key_registration_rejected",
            "registration rejected",
        ),
        WorkspaceTeamKeyMutationDenied::Invalid(invalid) => map_invalid(invalid),
    }
}

fn map_workspace_seal_error(error: SealClientError) -> ApiError {
    if let SealClientError::WorkerRefused {
        status,
        ref code,
        ref message,
        ..
    } = error
    {
        if status == 403 && code == "workspace_admin_required" {
            return ApiError::coded(
                StatusCode::FORBIDDEN,
                "workspace_admin_required",
                "active human workspace owner or admin required",
            );
        }
        if status == 409 && code == "workspace_team_key_registration_rejected" {
            return ApiError::coded(
                StatusCode::CONFLICT,
                "workspace_team_key_registration_rejected",
                "registration rejected",
            );
        }
        if status == 400 && code == "workspace_team_key_invalid_destination" {
            return ApiError::coded(
                StatusCode::BAD_REQUEST,
                "workspace_team_key_invalid_destination",
                message.clone(),
            );
        }
    }
    map_seal_client_error("workspace_team_keys.create", error)
}

fn map_workspace_revoke_error(error: SealClientError) -> ApiError {
    if let SealClientError::WorkerRefused {
        status, ref code, ..
    } = error
    {
        if status == 403 && code == "workspace_admin_required" {
            return ApiError::coded(
                StatusCode::FORBIDDEN,
                "workspace_admin_required",
                "active human workspace owner or admin required",
            );
        }
        if status == 404 && code == "workspace_team_key_not_found" {
            return ApiError::coded(
                StatusCode::NOT_FOUND,
                "workspace_team_key_not_found",
                "workspace team key not found",
            );
        }
    }
    map_seal_client_error("workspace_team_keys.revoke", error)
}

fn require_full_human_session(
    principal: &Principal,
    full_person_session: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, "human workspace admin required")?;
    if full_person_session.is_none() {
        return Err(ApiError::coded(
            StatusCode::FORBIDDEN,
            "workspace_admin_required",
            "human full app session required",
        ));
    }
    Ok(())
}

/// `GET /v1/workspaces/{ws}/team-keys`
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<WorkspaceTeamKeyListResponse>, ApiError> {
    require_full_human_session(&principal, full_person_session)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;

    let outcome: DbRejectable<Vec<WorkspaceTeamKeyMeta>> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor)
                    .await
                    .map_err(DbError::from)?;
                if !authorize_workspace_team_key_admin(role, workspace_id, workspace_id, true) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::FORBIDDEN,
                        "workspace_admin_required",
                        "active human workspace owner or admin required",
                    )));
                }
                let rows = list_workspace_team_keys_in_tx(conn, workspace_id).await?;
                Ok(Ok(rows))
            })
        })
        .await;

    let rows = settle_db("workspace_team_keys.list", outcome)?;
    Ok(Json(WorkspaceTeamKeyListResponse {
        schema: WORKSPACE_TEAM_KEYS_SCHEMA,
        workspace_id: workspace_id.to_string(),
        keys: rows.iter().map(dto_from_meta).collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/team-keys`
pub async fn create(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    headers: HeaderMap,
    Json(request): Json<CreateWorkspaceTeamKeyRequest>,
) -> Result<(StatusCode, Json<WorkspaceTeamKeyDto>), ApiError> {
    require_full_human_session(&principal, full_person_session)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;

    // Authorize workspace owner/admin BEFORE validating inputs or contacting the worker sealer
    // so non-admins and installation-only operators always receive 403 with 0 seals.
    let auth_outcome: DbRejectable<()> = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let role = active_workspace_role(conn, workspace_id, actor)
                .await
                .map_err(DbError::from)?;
            if !authorize_workspace_team_key_admin(role, workspace_id, workspace_id, true) {
                return Ok(Err(ApiError::coded(
                    StatusCode::FORBIDDEN,
                    "workspace_admin_required",
                    "active human workspace owner or admin required",
                )));
            }
            Ok(Ok(()))
        })
    })
    .await;
    settle_db("workspace_team_keys.create.auth", auth_outcome)?;

    let slot_kind = WorkspaceTeamSlotKind::parse(&request.slot_kind)
        .ok_or_else(|| map_invalid(WorkspaceTeamKeyInvalid::InvalidSlotOrPosition))?;
    let position =
        validate_workspace_team_slot(slot_kind, request.position).map_err(map_invalid)?;
    let provider_id = WorkspaceTeamProviderId::parse(&request.provider)
        .ok_or_else(|| map_invalid(WorkspaceTeamKeyInvalid::InvalidProvider))?;
    let format = match request.provider_format.as_deref() {
        Some(raw) => ProviderFormat::from_label(Some(raw))
            .ok_or_else(|| map_invalid(WorkspaceTeamKeyInvalid::InvalidProviderFormat))?,
        None => provider_id.default_format(),
    };
    let reserved_operator_policy =
        EgressPolicy::from_env(state.settings.env_provider.allow_local_loopback)
            .with_operator_base_url(&state.settings.env_provider.base_url);
    let destination = validate_workspace_team_destination(
        &request.base_url,
        provider_id,
        &reserved_operator_policy,
    )
    .map_err(map_invalid)?;
    let billing_org = normalize_billing_org(&request.billing_org).map_err(map_invalid)?;
    let allowed_models = normalize_allowed_models(&request.allowed_models).map_err(map_invalid)?;
    let pricing_version =
        normalize_pricing_version(request.pricing_version.as_deref()).map_err(map_invalid)?;
    let header_idem = headers
        .get("idempotency-key")
        .and_then(|value| value.to_str().ok());
    let idempotency_key =
        normalize_idempotency_key(header_idem.or(request.idempotency_key.as_deref()))
            .map_err(map_invalid)?;
    let credential =
        validate_workspace_team_api_key(&request.api_key, format).map_err(map_invalid)?;

    let usage_patch = request.usage_flags.unwrap_or_default();
    let use_team_agent_reply = usage_patch.team_agent_reply.unwrap_or(true);
    let use_automated_work = usage_patch.automated_work.unwrap_or(true);
    let use_voice_transcription = usage_patch.voice_transcription.unwrap_or(true);

    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let seal_request = ModelVaultSealRequest {
        installation_id: installation_id.to_string(),
        list: None,
        purpose: slot_kind.vault_purpose(),
        workspace_id: Some(workspace_id),
        owner_member_id: None,
        audit: SealAuditContext {
            audit_workspace_id: workspace_id,
            actor_member_id: actor,
            via_token_id: audit_via_token_id(&principal),
        },
        payload: SealPayload::WorkspaceTeam {
            credential_row_id: Uuid::new_v4(),
            slot_kind,
            position,
            provider: provider_id.as_str().to_string(),
            provider_format: format.as_str().to_string(),
            allowed_destination: destination.base_url,
            is_direct_url: destination.is_direct_url,
            billing_org,
            allowed_models,
            pricing_version,
            use_team_agent_reply,
            use_automated_work,
            use_voice_transcription,
            idempotency_key,
            plaintext: SealPlaintext::new(credential.presentable_bearer()),
        },
    };
    drop(credential);

    let sealed = sealer
        .seal(&seal_request)
        .await
        .map_err(map_workspace_seal_error)?;
    let ModelVaultSealResponse::WorkspaceTeam(result) = sealed else {
        tracing::error!("internal model vault seal returned mismatched variant for workspace_team");
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 공간 팀 키 저장을 확인할 수 없어요.",
        ));
    };
    let status = if result.created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((status, Json(dto_from_sealed(&result))))
}

/// `PATCH /v1/workspaces/{ws}/team-keys/{key_id}`
pub async fn update(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, key_id)): Path<(String, String)>,
    Json(request): Json<PatchWorkspaceTeamKeyRequest>,
) -> Result<Json<WorkspaceTeamKeyDto>, ApiError> {
    require_full_human_session(&principal, full_person_session)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let key_uuid = path_uuid(&key_id, "invalid workspace team key id")?;
    let actor = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let patch = UpdateWorkspaceTeamKeyInput {
        position: request.position,
        billing_org: request.billing_org,
        allowed_models: request.allowed_models,
        pricing_version: request.pricing_version,
        use_team_agent_reply: request
            .usage_flags
            .as_ref()
            .and_then(|f| f.team_agent_reply),
        use_automated_work: request.usage_flags.as_ref().and_then(|f| f.automated_work),
        use_voice_transcription: request
            .usage_flags
            .as_ref()
            .and_then(|f| f.voice_transcription),
        enabled: request.enabled,
        expected_revision: request.expected_revision,
    };

    let outcome: DbRejectable<WorkspaceTeamKeyMeta> =
        with_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                update_workspace_team_key_with_audit_in_tx(
                    conn,
                    workspace_id,
                    key_uuid,
                    actor,
                    via_token,
                    &patch,
                )
                .await
                .map(|res| res.map_err(map_mutation_denied))
            })
        })
        .await;

    let updated = settle_db("workspace_team_keys.update", outcome)?;
    Ok(Json(dto_from_meta(&updated)))
}

/// `POST /v1/workspaces/{ws}/team-keys/{key_id}/revoke`
pub async fn revoke(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, key_id)): Path<(String, String)>,
) -> Result<Json<WorkspaceTeamKeyDto>, ApiError> {
    require_full_human_session(&principal, full_person_session)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let key_uuid = path_uuid(&key_id, "invalid workspace team key id")?;
    let actor = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    // Pre-check active human workspace Owner/Admin BEFORE contacting the worker revoke door
    // so non-admins, guests, and installation-only operators get 403 with 0 worker calls.
    // The worker transaction re-verifies the role under `lock_membership_state_shared` so
    // concurrent demotion/revocation races remain serialized (#7852).
    let auth_outcome: DbRejectable<()> = with_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let role = active_workspace_role(conn, workspace_id, actor)
                .await
                .map_err(DbError::from)?;
            if !authorize_workspace_team_key_admin(role, workspace_id, workspace_id, true) {
                return Ok(Err(ApiError::coded(
                    StatusCode::FORBIDDEN,
                    "workspace_admin_required",
                    "active human workspace owner or admin required",
                )));
            }
            Ok(Ok(()))
        })
    })
    .await;
    settle_db("workspace_team_keys.revoke.auth", auth_outcome)?;

    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let revoke_request = ModelVaultRevokeRequest {
        installation_id: installation_id.to_string(),
        list: None,
        audit: SealAuditContext {
            audit_workspace_id: workspace_id,
            actor_member_id: actor,
            via_token_id: via_token,
        },
        target: RevokeTarget::WorkspaceTeam {
            workspace_id,
            key_id: key_uuid,
        },
    };
    let revoked = sealer
        .revoke(&revoke_request)
        .await
        .map_err(map_workspace_revoke_error)?;
    let ModelVaultRevokeResponse::WorkspaceTeam(result) = revoked else {
        tracing::error!(
            "internal model vault revoke returned mismatched variant for workspace_team"
        );
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 공간 팀 키 회수를 확인할 수 없어요.",
        ));
    };
    Ok(Json(dto_from_sealed(&result)))
}
