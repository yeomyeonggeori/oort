//! Personal API keys — the organisation's BYOK issued to one person
//! (#3396, ADR-0147 증보 2026-10-03, owner 결재 2026-10-03).
//!
//! ```text
//! POST /v1/workspaces/{ws}/personal-keys                 issue (workspace admin)
//! GET  /v1/workspaces/{ws}/personal-keys                 list all (workspace admin)
//! GET  /v1/workspaces/{ws}/personal-keys/mine            list own (any active member)
//! POST /v1/workspaces/{ws}/personal-keys/{key}/revoke    revoke (admin or the key's owner)
//! POST /v1/workspaces/{ws}/personal-keys/{key}/agent     create the owner's personal agent
//! ```
//!
//! ## Rules this module is the door for
//!
//! 1. **Operator-issued only.** v1 has no path by which a member adds their own
//!    key; the issuer is a workspace admin and the holder a human member of the
//!    same workspace. (A "members may add their own" policy is a later,
//!    separately-decided switch; it is deliberately not implied by the
//!    endpoint shape.)
//! 2. **The key is write-only.** It arrives once in `apiKey`, is forwarded to
//!    `momo-agent-worker`'s authenticated internal seal door (ADR-0228 D4 금1
//!    ②-1, #6665) without API-side sealing, and is never read back by any
//!    route: responses carry the endpoint label, format, label, owner and
//!    timestamps. Audit rows carry the same and never the key.
//! 3. **One key, one member.** A keyed fingerprint (unique among active rows)
//!    makes issuing the same key twice a 409 — to the same member, to another
//!    member, or in another workspace — and the table allows one active key per
//!    member. Replacing a key is revoke, then issue.
//! 4. **The endpoint is checked like the team link's** (`validated_base_url`:
//!    scheme, no userinfo/query, loopback only when the operator allowed it; the
//!    connect-time SSRF guard in `momo-egress` applies to every call). There is
//!    no update route, so a stored key never follows an edited URL to a new
//!    origin.
//! 5. **Revoke stops use on the next turn.** The worker reads the key per turn;
//!    nothing is cached.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use momo_agent::{
    create_agent_identity_in_tx, mark_agent_owner_key_in_tx, normalized_model,
    normalized_system_prompt, AgentCreation, ModelSource, NewAgentMember,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_messaging::{active_workspace_role, WorkspaceRole};
use momo_settings::{
    find_personal_link_in_tx, holder_has_personal_agent_in_tx, is_handle_banned_in_tx,
    list_personal_links_in_tx, normalized_join_display_name, normalized_requested_handle,
    redacted_endpoint_label, url_host, validated_base_url, EgressPolicy, LinkCredential,
    ModelCredentialPurpose, ModelVaultRevokeRequest, ModelVaultRevokeResponse,
    ModelVaultSealRequest, ModelVaultSealResponse, PersonalLinkInfo, ProviderFormat, RevokeTarget,
    SealAuditContext, SealPayload, SealPlaintext,
};
use serde_json::json;
use uuid::Uuid;

use crate::dto::{
    AgentMemberDto, CreateAgentResponse, CreatePersonalKeyAgentRequest, IssuePersonalKeyRequest,
    PersonalKeyDto, PersonalKeyListResponse,
};
use crate::error::ApiError;
use crate::routes::provider_link::{
    map_seal_client_error, require_model_vault_sealer, require_seal_installation_id,
    MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
};
use crate::AppState;

const MAX_API_KEY_CHARS: usize = 512;
const MIN_API_KEY_CHARS: usize = 8;

fn dto(info: &PersonalLinkInfo) -> PersonalKeyDto {
    PersonalKeyDto {
        id: info.id.to_string(),
        owner_member_id: info.owner_member_id.to_string(),
        format: info.format.clone(),
        endpoint_label: redacted_endpoint_label(&info.base_url),
        label: info.label.clone(),
        status: if info.revoked_at_ms.is_some() {
            "revoked"
        } else {
            "active"
        },
        issued_by: info.issued_by.map(|id| id.to_string()),
        issued_at_ms: info.issued_at_ms,
        revoked_at_ms: info.revoked_at_ms,
    }
}

/// The key as the body carries it: one plain API key, nothing else.
fn requested_key(raw: &str, format: ProviderFormat) -> Result<LinkCredential, ApiError> {
    let key = raw.trim();
    if key.chars().count() < MIN_API_KEY_CHARS || key.chars().count() > MAX_API_KEY_CHARS {
        return Err(ApiError::bad_request("apiKey must be 8...512 characters"));
    }
    // Printable ASCII only: a zero-width or look-alike character would make
    // two spellings of one key fingerprint differently (one key, one member).
    if !key.chars().all(|c| c.is_ascii_graphic()) {
        return Err(ApiError::bad_request(
            "apiKey must be printable ASCII without whitespace",
        ));
    }
    // A key that is itself a sealed-envelope document would be re-read as
    // another credential kind on decrypt (the team link's review N4).
    if LinkCredential::parse(key).kind_label() != "bearer" {
        return Err(ApiError::bad_request(
            "apiKey must be an API key, not a credential envelope",
        ));
    }
    Ok(match format {
        ProviderFormat::Openai => LinkCredential::Bearer(key.to_string()),
        ProviderFormat::Anthropic => LinkCredential::AnthropicKey(key.to_string()),
    })
}

fn requested_label(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(raw) = raw.map(str::trim).filter(|value| !value.is_empty()) else {
        return Ok(None);
    };
    if raw.chars().count() > 80 || raw.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "label must be at most 80 characters without control characters",
        ));
    }
    Ok(Some(raw.to_string()))
}

/// `POST /v1/workspaces/{ws}/personal-keys`.
pub async fn issue(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<IssuePersonalKeyRequest>,
) -> Result<(StatusCode, Json<PersonalKeyDto>), ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;

    // Authorize workspace admin before validating or calling the worker seal door
    // so non-admins always receive 403 and never probe sealer health.
    settle_db(
        "personal_link.issue.auth",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor).await?;
                if !role.is_some_and(|role| role.is_admin()) {
                    return Ok(Err(ApiError::forbidden("workspace admin required")));
                }
                Ok(Ok(()))
            })
        })
        .await,
    )?;

    let format = ProviderFormat::from_label(request.format.as_deref())
        .ok_or_else(|| ApiError::bad_request("format must be one of openai, anthropic"))?;
    let credential = requested_key(&request.api_key, format)?;
    let base_url = validated_base_url(
        &request.base_url,
        &state.settings.environment,
        state.settings.env_provider.allow_local_loopback,
    )
    .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    // The operator's own provider host and the local-host opt-ins are exempt from
    // the connect-time address check (the operator wrote them). A workspace
    // admin must not be able to aim a person's key at them (SSRF into the
    // operator's network): those hosts are not available to personal keys.
    let reserved = EgressPolicy::from_env(state.settings.env_provider.allow_local_loopback)
        .with_operator_base_url(&state.settings.env_provider.base_url);
    if url_host(&base_url).is_none_or(|host| reserved.host_exempt(&host)) {
        return Err(ApiError::bad_request(
            "baseUrl points at a host reserved for the server operator; a personal key needs a public provider host",
        ));
    }
    let label = requested_label(request.label.as_deref())?;
    if request.replace_link_id.is_some_and(|id| id.is_nil()) {
        return Err(ApiError::bad_request(
            "replaceLinkId must be a non-nil UUID",
        ));
    }

    let sealer = require_model_vault_sealer(&state)?;
    let installation_id = require_seal_installation_id(&state)?;
    let seal_request = ModelVaultSealRequest {
        installation_id: installation_id.to_string(),
        list: None,
        purpose: ModelCredentialPurpose::LegacyPersonalAssigned,
        workspace_id: Some(workspace_id),
        owner_member_id: Some(request.owner_member_id),
        audit: SealAuditContext {
            audit_workspace_id: workspace_id,
            actor_member_id: actor,
            via_token_id: audit_via_token_id(&principal),
        },
        payload: SealPayload::PersonalAssigned {
            credential_row_id: Uuid::new_v4(),
            provider: format.as_str().to_string(),
            allowed_destination: base_url,
            label,
            plaintext: SealPlaintext::new(credential.presentable_bearer()),
            replace_link_id: request.replace_link_id,
        },
    };
    drop(credential);

    let sealed = sealer
        .seal(&seal_request)
        .await
        .map_err(|error| map_seal_client_error("personal_link.issue", error))?;
    let ModelVaultSealResponse::PersonalAssigned(result) = sealed else {
        tracing::error!(
            "internal model vault seal returned mismatched variant for personal_assigned"
        );
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 개인 키 발급을 확인할 수 없어요.",
        ));
    };
    Ok((
        StatusCode::CREATED,
        Json(PersonalKeyDto {
            id: result.reference.credential_row_id.to_string(),
            owner_member_id: result.owner_member_id.to_string(),
            format: result.format,
            endpoint_label: result.endpoint_label,
            label: result.label,
            status: if result.revoked_at_ms.is_some() {
                "revoked"
            } else {
                "active"
            },
            issued_by: result.issued_by.map(|id| id.to_string()),
            issued_at_ms: result.issued_at_ms,
            revoked_at_ms: result.revoked_at_ms,
        }),
    ))
}

/// `GET /v1/workspaces/{ws}/personal-keys` — every key of the workspace.
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<PersonalKeyListResponse>, ApiError> {
    require_human(&principal, "human workspace admin required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;
    let keys = settle_db(
        "personal_link.list",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor).await?;
                if !role.is_some_and(|role| role.is_admin()) {
                    return Ok(Err(ApiError::forbidden("workspace admin required")));
                }
                Ok(Ok(
                    list_personal_links_in_tx(conn, workspace_id, None).await?
                ))
            })
        })
        .await,
    )?;
    Ok(Json(PersonalKeyListResponse {
        keys: keys.iter().map(dto).collect(),
    }))
}

/// `GET /v1/workspaces/{ws}/personal-keys/mine` — the caller's own keys, and
/// only those: the owner filter is the caller's own member id, not a parameter.
pub async fn list_mine(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<PersonalKeyListResponse>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;
    let keys = settle_db(
        "personal_link.list_mine",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if active_workspace_role(conn, workspace_id, actor)
                    .await?
                    .is_none()
                {
                    return Ok(Err(ApiError::forbidden("active workspace member required")));
                }
                Ok(Ok(list_personal_links_in_tx(
                    conn,
                    workspace_id,
                    Some(actor),
                )
                .await?))
            })
        })
        .await,
    )?;
    Ok(Json(PersonalKeyListResponse {
        keys: keys.iter().map(dto).collect(),
    }))
}

/// `POST /v1/workspaces/{ws}/personal-keys/{key}/revoke`. Idempotent: a key
/// that is already revoked answers 200 with its revoked state and writes no
/// second audit row.
pub async fn revoke(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, key)): Path<(String, String)>,
) -> Result<Json<PersonalKeyDto>, ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let link_id = path_uuid(&key, "invalid personal key id")?;
    let actor = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    settle_db(
        "personal_link.revoke.auth",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(existing) = find_personal_link_in_tx(conn, workspace_id, link_id).await?
                else {
                    return Ok(Err(ApiError::not_found("personal key not found")));
                };
                // Admin, or the holder revoking their own key. A member who is
                // neither learns nothing about whether the key exists.
                let role = active_workspace_role(conn, workspace_id, actor).await?;
                let is_admin = role.is_some_and(|role| role.is_admin());
                if !(is_admin || (role.is_some() && existing.owner_member_id == actor)) {
                    return Ok(Err(ApiError::not_found("personal key not found")));
                }
                Ok(Ok(()))
            })
        })
        .await,
    )?;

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
        target: RevokeTarget::PersonalAssigned {
            workspace_id,
            link_id,
        },
    };
    let revoked = sealer
        .revoke(&revoke_request)
        .await
        .map_err(|error| map_seal_client_error("personal_link.revoke", error))?;
    let ModelVaultRevokeResponse::PersonalAssigned(result) = revoked else {
        tracing::error!(
            "internal model vault revoke returned mismatched variant for personal_assigned"
        );
        return Err(ApiError::coded(
            StatusCode::SERVICE_UNAVAILABLE,
            MODEL_VAULT_SEALER_UNAVAILABLE_CODE,
            "모델 금고 봉인 담당 응답 형식이 맞지 않아 개인 키 회수를 확인할 수 없어요.",
        ));
    };
    Ok(Json(PersonalKeyDto {
        id: result.link_id.to_string(),
        owner_member_id: result.owner_member_id.to_string(),
        format: result.format,
        endpoint_label: result.endpoint_label,
        label: result.label,
        status: if result.revoked_at_ms.is_some() {
            "revoked"
        } else {
            "active"
        },
        issued_by: result.issued_by.map(|id| id.to_string()),
        issued_at_ms: result.issued_at_ms,
        revoked_at_ms: result.revoked_at_ms,
    }))
}

/// `POST /v1/workspaces/{ws}/personal-keys/{key}/agent` — create the agent that
/// speaks on this key. It is the key holder's alone (`owner_only`), its brain is
/// their key (`uses_owner_key`), and it follows its own model, never the team's
/// 「기본 AI」. Callable by the key's holder or a workspace admin; the agent's
/// owner is always the key's holder.
pub async fn create_agent(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, key)): Path<(String, String)>,
    Json(request): Json<CreatePersonalKeyAgentRequest>,
) -> Result<(StatusCode, Json<CreateAgentResponse>), ApiError> {
    require_human(&principal, "human member required")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let link_id = path_uuid(&key, "invalid personal key id")?;

    let display_name = normalized_join_display_name(&request.display_name)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let handle = normalized_requested_handle(Some(request.handle.as_str()))
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?
        .ok_or_else(|| ApiError::bad_request("handle is required"))?;
    let model = normalized_model(&request.model)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let system_prompt = normalized_system_prompt(request.system_prompt.as_deref())
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;

    let actor = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let agent = settle_db(
        "personal_link.create_agent",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(link) = find_personal_link_in_tx(conn, workspace_id, link_id).await?
                else {
                    return Ok(Err(ApiError::not_found("personal key not found")));
                };
                let role = active_workspace_role(conn, workspace_id, actor).await?;
                let is_admin = role.is_some_and(|role| role.is_admin());
                if !(is_admin || (role.is_some() && link.owner_member_id == actor)) {
                    return Ok(Err(ApiError::not_found("personal key not found")));
                }
                if link.revoked_at_ms.is_some() {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "personal_key_revoked",
                        "this personal key is revoked",
                    )));
                }
                // A guest cannot mint a workspace member, with or without a key.
                let holder_role = active_workspace_role(conn, workspace_id, link.owner_member_id).await?;
                if holder_role.is_none_or(|role| role == WorkspaceRole::Guest) {
                    return Ok(Err(ApiError::forbidden(
                        "the key's holder must be a non-guest member of this workspace",
                    )));
                }
                if holder_has_personal_agent_in_tx(conn, workspace_id, link.id, link.owner_member_id)
                    .await?
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        "personal_agent_exists",
                        "this member already has a personal agent; it keeps working across key re-issues",
                    )));
                }
                if is_handle_banned_in_tx(conn, &handle).await? {
                    return Ok(Err(ApiError::forbidden(
                        "member is banned from this workspace",
                    )));
                }
                let input = NewAgentMember {
                    display_name,
                    handle,
                    model,
                    // The agent's own model: the team's 「기본 AI」 row must never
                    // reroute a personal agent (and the worker skips it anyway).
                    model_source: ModelSource::Agent,
                    base_url: link.base_url.clone(),
                    system_prompt,
                    config: json!({}),
                    owner_human_id: link.owner_member_id,
                    registration: momo_agent::AgentRegistrationMetadata::personal_assigned_key(
                        actor,
                        link.owner_member_id,
                    ),
                };
                let created = create_agent_identity_in_tx(conn, workspace_id, &input).await?;
                let agent = match created {
                    AgentCreation::InvalidOwner => {
                        return Ok(Err(ApiError::bad_request(
                            "the key's holder is no longer an active human in this workspace",
                        )))
                    }
                    AgentCreation::DuplicateHandle => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "agent handle already exists",
                        )))
                    }
                    AgentCreation::Created(agent) => agent,
                };
                if !mark_agent_owner_key_in_tx(conn, workspace_id, agent.id, link.owner_member_id)
                    .await?
                {
                    // Just created in this transaction: not matching is a bug,
                    // and an error rolls the half-made agent back.
                    return Err(momo_db::DbError::Sqlx(momo_db::sqlx::Error::RowNotFound));
                }
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, "agent.created")
                        .by(actor)
                        .about(agent.id)
                        .target("agent", agent.id)
                        .via_token(via_token)
                        .with_schema(
                            "momo.agent.created.v1",
                            json!({
                                "handle": agent.handle,
                                "model": input.model,
                                "model_source": input.model_source.as_str(),
                                "owner_human_id": input.owner_human_id.to_string(),
                                "brain": "owner_key",
                                "personal_link_id": link.id.to_string(),
                            }),
                        ),
                )
                .await?;
                Ok(Ok(agent))
            })
        })
        .await,
    )?;
    Ok((
        StatusCode::CREATED,
        Json(CreateAgentResponse {
            agent: AgentMemberDto {
                id: agent.id.to_string(),
                handle: agent.handle,
                display_name: agent.display_name,
            },
        }),
    ))
}
