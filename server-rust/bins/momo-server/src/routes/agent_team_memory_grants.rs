//! Per-agent team-memory read grants — HTTP surface (#6668).
//!
//! Grounded in ADR-0196 증보 2026-12-02 (Accepted 2026-12-03) 불변식 4 · R55 · R56
//! and ADR-0229 R55 · R56.
//!
//! ```text
//! PUT    /v1/workspaces/{ws}/memory/agent-default                              admin choice (R130)
//! POST   /v1/workspaces/{ws}/memory/agent-default/ask/later                    dismiss for this admin (R130)
//! GET    /v1/workspaces/{ws}/memory/agent-grants                               admin eligible list (R55)
//! GET    /v1/workspaces/{ws}/agents/{agent}/team-memory-grant                  one agent's current state (R55 admin or R56 owner)
//! PUT    /v1/workspaces/{ws}/agents/{agent}/team-memory-grant                  admin grant (R55)
//! DELETE /v1/workspaces/{ws}/agents/{agent}/team-memory-grant                  admin revoke (R55)
//! PUT    /v1/workspaces/{ws}/agents/{agent}/team-memory-grant/owner-opt-out    owner opt-out / resume (R56)
//! ```
//!
//! ## Doors and invariants
//!
//! 1. **Full human app session only.** Absent from `required_agent_scope`,
//!    `required_dev_scope`, `work_host_auth`, and narrow push-token lists; every
//!    handler additionally checks [`require_human`] and [`FullPersonSession`].
//! 2. **R55 (admin grant · revoke · eligible list).** Delegates to
//!    [`momo_agent::authorize_team_memory_admin`] with the caller's active
//!    `workspace_membership` role in the target workspace. Non-admin owners,
//!    pure installation operators, ordinary members, channel admins, guests,
//!    agents, and admins of other workspaces are all refused with 403 and zero
//!    DB or audit writes.
//! 3. **R56 (owner opt-out · resume).** Delegates to
//!    [`momo_agent::apply_owner_team_memory_opt_out_in_tx`] which locks the
//!    target agent row, enforces [`momo_agent::authorize_team_memory_owner`]
//!    (refusing non-owners including workspace admins who do not own the agent),
//!    and enforces [`momo_agent::decide_owner_opt_out_change`] (refusing resume
//!    with `409 team_memory_admin_grant_required` while an admin has turned the agent off).
//! 4. **Idempotent writes and zero memory content.** Duplicate requests leave
//!    DB and `audit_log` untouched (`changed: false`). No handler queries any
//!    `mem_*` table, and neither responses nor audit entries ever carry memory
//!    titles, bodies, or counts.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::Utc;
use momo_agent::team_memory_grant as grants;
use momo_agent::{
    apply_admin_team_memory_grant_in_tx, apply_admin_teammate_device_delivery_in_tx,
    apply_owner_team_memory_opt_out_in_tx, authorize_team_memory_admin,
    authorize_team_memory_status_read, get_agent_team_memory_grant_view_in_tx,
    list_agent_team_memory_grants_in_tx, member_qualification_in_tx,
    team_memory_admin_notification_broadcast_payload, AgentTeamMemoryGrantView,
    RegistrationCallerRole, TeamMemoryAdminCaller, TeamMemoryAdminNotice, TeamMemoryGrantAuditKind,
    TeamMemoryGrantRefusal, TeamMemoryOwnerCaller, AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT,
    CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED, CODE_TEAM_MEMORY_DEVICE_DELIVERY_NOT_LOCAL_MACHINE,
};
use momo_auth::{active_workspace_role, Principal, PrincipalKind, WorkspaceRole};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, OutboxKind};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::AgentOwnerDto;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope, DbRejectable,
};
use crate::AppState;

const HUMAN_FULL_SESSION_ONLY: &str = "team memory agent grants require a person's app session";
const SCHEMA_LIST: &str = "momo.memory.agent_grants.v1";
const SCHEMA_SINGLE: &str = "momo.memory.agent_grant.v1";

fn to_caller_role(role: WorkspaceRole) -> RegistrationCallerRole {
    match role {
        WorkspaceRole::Owner => RegistrationCallerRole::Owner,
        WorkspaceRole::Admin => RegistrationCallerRole::Admin,
        WorkspaceRole::Member => RegistrationCallerRole::Member,
        WorkspaceRole::Guest => RegistrationCallerRole::Guest,
    }
}

fn require_full_human_session(
    principal: &Principal,
    full_person_session: Option<&Extension<FullPersonSession>>,
    raw_workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, HUMAN_FULL_SESSION_ONLY)?;
    if full_person_session.is_none() {
        return Err(ApiError::forbidden(HUMAN_FULL_SESSION_ONLY));
    }
    workspace_scope(raw_workspace, principal)
}

fn map_refusal(refusal: TeamMemoryGrantRefusal) -> ApiError {
    match refusal {
        TeamMemoryGrantRefusal::DedicatedCometto => ApiError::coded(
            StatusCode::CONFLICT,
            "dedicated_cometto",
            "전용 코메토에는 팀 기억을 허용할 수 없어요.",
        ),
        TeamMemoryGrantRefusal::WorkspaceAdminRequired => {
            ApiError::forbidden("workspace admin required")
        }
        TeamMemoryGrantRefusal::AgentOwnerRequired => ApiError::forbidden("agent owner required"),
        TeamMemoryGrantRefusal::StatusReadNotAllowed => {
            ApiError::forbidden("workspace admin or agent owner required")
        }
        TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED,
            "workspace admin team memory grant is required before the owner can resume",
        ),
        TeamMemoryGrantRefusal::DeviceDeliveryRequiresLocalPersonalAgent => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_TEAM_MEMORY_DEVICE_DELIVERY_NOT_LOCAL_MACHINE,
            "separate teammate device delivery applies only to a confirmed personal local_machine agent",
        ),
        TeamMemoryGrantRefusal::AgentNotFound => ApiError::not_found("agent not found"),
    }
}

// ---------------------------------------------------------------------------
// Wire types (closed, zero memory titles/bodies/counts)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutOwnerTeamMemoryOptOutRequest {
    pub opted_out: bool,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutTeammateDeviceDeliveryRequest {
    pub allowed: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentTeamMemoryGrantDto {
    pub reason: String,
    pub default_eligible: bool,
    pub model_provider: Option<String>,
    pub agent_id: String,
    pub handle: String,
    pub display_name: String,
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub classification: Option<&'static str>,
    pub classification_status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner: Option<AgentOwnerDto>,
    pub invocation_scope: &'static str,
    pub callable_by: &'static str,
    pub execution_place: &'static str,
    pub auth_location: &'static str,
    pub model_license_owner: &'static str,
    /// Verified model name when known, or explicit `null` when unknown (#7428).
    /// Always serialized (never omitted) so clients distinguish old servers from unknown models.
    pub model_name: Option<String>,
    /// Closed unknown reason when `model_name` is `null`, or explicit `null` when `model_name` is set (#7428).
    pub model_unknown_reason: Option<&'static str>,
    pub grant_state: &'static str,
    pub admin_granted: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub granted_at_ms: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_by_member_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub revoked_at_ms: Option<i64>,
    pub owner_opted_out: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub owner_opted_out_at_ms: Option<i64>,
    pub teammate_device_delivery_allowed: bool,
    pub can_read_team_memory: bool,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTeamMemoryGrantListResponse {
    pub agent_default: grants::AgentMemoryDefault,
    pub schema: &'static str,
    pub agents: Vec<AgentTeamMemoryGrantDto>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTeamMemoryGrantResponse {
    pub schema: &'static str,
    pub grant: AgentTeamMemoryGrantDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentTeamMemoryGrantMutationResponse {
    pub schema: &'static str,
    pub grant: AgentTeamMemoryGrantDto,
    pub changed: bool,
}

fn grant_dto(view: &AgentTeamMemoryGrantView) -> AgentTeamMemoryGrantDto {
    let admin_granted = view
        .grant
        .as_ref()
        .is_some_and(momo_agent::AgentTeamMemoryGrant::is_admin_grant_live);
    let granted_by_member_id = view
        .grant
        .as_ref()
        .and_then(|g| g.granted_by_member_id)
        .map(|id| id.to_string());
    let granted_at_ms = view.grant.as_ref().and_then(|g| g.granted_at).map(epoch_ms);
    let revoked_by_member_id = view
        .grant
        .as_ref()
        .and_then(|g| g.revoked_by_member_id)
        .map(|id| id.to_string());
    let revoked_at_ms = view.grant.as_ref().and_then(|g| g.revoked_at).map(epoch_ms);
    let owner_opted_out = view.grant.as_ref().is_some_and(|g| g.owner_opted_out);
    let owner_opted_out_at_ms = view
        .grant
        .as_ref()
        .and_then(|g| g.owner_opted_out_at)
        .map(epoch_ms);
    let teammate_device_delivery_allowed = view.teammate_device_delivery_effective;

    let (model_name, model_unknown_reason) = view.model.to_wire_fields();

    AgentTeamMemoryGrantDto {
        reason: view.reason.clone(),
        default_eligible: view.default_eligible,
        model_provider: view.model_provider.clone(),
        agent_id: view.agent_member_id.to_string(),
        handle: view.handle.clone(),
        display_name: view.display_name.clone(),
        status: view.status.clone(),
        classification: view
            .classification
            .map(momo_agent::AgentClassification::as_str),
        classification_status: view.classification_status.as_str(),
        owner: view.owner.as_ref().map(|(id, name)| AgentOwnerDto {
            id: id.to_string(),
            display_name: name.clone(),
        }),
        invocation_scope: view.invocation_scope.as_str(),
        callable_by: view.callable_by.as_str(),
        execution_place: view.execution_place.as_str(),
        auth_location: view.auth_location.as_str(),
        model_license_owner: view.model_license_owner.as_str(),
        model_name,
        model_unknown_reason,
        grant_state: view.grant_state.as_str(),
        admin_granted,
        granted_by_member_id,
        granted_at_ms,
        revoked_by_member_id,
        revoked_at_ms,
        owner_opted_out,
        owner_opted_out_at_ms,
        teammate_device_delivery_allowed,
        can_read_team_memory: view.can_read_team_memory,
    }
}

fn build_grant_audit(
    workspace_id: Uuid,
    actor_member_id: Uuid,
    via_token_id: Option<Uuid>,
    kind: TeamMemoryGrantAuditKind,
    view: &AgentTeamMemoryGrantView,
) -> AuditEntry {
    let admin_granted = view
        .grant
        .as_ref()
        .is_some_and(momo_agent::AgentTeamMemoryGrant::is_admin_grant_live);
    let owner_opted_out = view.grant.as_ref().is_some_and(|g| g.owner_opted_out);
    AuditEntry::new(workspace_id, kind.audit_action())
        .by(actor_member_id)
        .about(view.agent_member_id)
        .target("agent", view.agent_member_id)
        .via_token(via_token_id)
        .with_schema(
            AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT,
            json!({
                "agent_member_id": view.agent_member_id.to_string(),
                "action": kind.detail_action(),
                "reason": "person",
                "admin_granted": admin_granted,
                "owner_opted_out": owner_opted_out,
                "can_read_team_memory": view.can_read_team_memory,
            }),
        )
}

/// Emit one thin realtime broadcast frame on the notified admin's personal
/// channel (`user:read-state#<ADMIN>`) inside the same tenant transaction
/// (#7381 AC5 · AC6). Carries IDs and kind only — zero summary text or memory content.
pub(crate) async fn emit_team_memory_admin_notification_frame_in_tx(
    conn: &mut PgConnection,
    notice: &TeamMemoryAdminNotice,
) -> Result<(), DbError> {
    let payload = team_memory_admin_notification_broadcast_payload(
        read_state_channel(notice.recipient_member_id),
        notice,
        Utc::now().timestamp_millis(),
    );
    emit_outbox(
        &mut *conn,
        notice.workspace_id,
        OutboxKind::Broadcast,
        "publish",
        &payload,
        Some(notice.recipient_member_id),
    )
    .await
    .map_err(DbError::from)?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// R130 / MG8. Only the middleware's full-session marker admits a human here.
async fn authorize_default_change(
    conn: &mut PgConnection,
    ws: Uuid,
    actor: Uuid,
) -> Result<Result<(), ApiError>, DbError> {
    let role = momo_auth::active_workspace_role_for_update(conn, ws, actor).await?;
    Ok(authorize_team_memory_admin(TeamMemoryAdminCaller {
        is_human: true,
        is_full_person_session: true,
        caller_workspace_id: ws,
        target_workspace_id: ws,
        workspace_role_in_target: role.map(to_caller_role),
    })
    .map_err(map_refusal))
}

pub async fn put_default(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Json(request): Json<grants::SetAgentDefault>,
) -> Result<(StatusCode, Json<serde_json::Value>), ApiError> {
    let ws = require_full_human_session(&principal, session.as_ref(), &workspace)?;
    let actor = principal.member_id;
    let enabled = state.memory_operator_switches.agent_default_enabled;
    let outcome = agent_tenant_tx(&state.pool, ws, move |conn| {
        Box::pin(async move {
            grants::lock_default_parent(conn, ws, true).await?;
            if let Err(e) = authorize_default_change(conn, ws, actor).await? {
                return Ok(Err(e));
            }
            Ok(Ok(grants::change_default_in_tx(
                conn, ws, actor, enabled, request,
            )
            .await?))
        })
    })
    .await;
    Ok(match settle_db("memory.put_default", outcome)? {
        Ok(value) => (StatusCode::OK, Json(json!({"agentDefault":value}))),
        Err(value) => (
            StatusCode::CONFLICT,
            Json(
                json!({"error":{"code":"agent_default_conflict","message":"다른 관리자가 먼저 정했어요."},"agentDefault":value}),
            ),
        ),
    })
}

pub async fn ask_later(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<serde_json::Value>, ApiError> {
    let ws = require_full_human_session(&principal, session.as_ref(), &workspace)?;
    let actor = principal.member_id;
    let outcome = agent_tenant_tx(&state.pool, ws, move |conn| {
        Box::pin(async move {
            if let Err(e) = authorize_default_change(conn, ws, actor).await? {
                return Ok(Err(e));
            }
            Ok(Ok(grants::ask_later_in_tx(conn, ws, actor).await?))
        })
    })
    .await;
    let changed = settle_db("memory.ask_later", outcome)?;
    Ok(Json(json!({"changed":changed})))
}

/// `GET /v1/workspaces/{ws}/memory/agent-grants` — workspace admin eligible
/// agents list (R55). Refuses all non-admin roles with 403 (zero rows).
pub async fn list(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<AgentTeamMemoryGrantListResponse>, ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &workspace)?;
    let actor_member_id = principal.member_id;
    let is_human = principal.kind == PrincipalKind::Human;
    let is_full_session = full_person_session.is_some();
    let caller_workspace_id = principal.workspace_id;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;

    let outcome: DbRejectable<(grants::AgentMemoryDefault, Vec<AgentTeamMemoryGrantView>)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_member_id).await?;
                if let Err(refusal) = authorize_team_memory_admin(TeamMemoryAdminCaller {
                    is_human,
                    is_full_person_session: is_full_session,
                    caller_workspace_id,
                    target_workspace_id: workspace_id,
                    workspace_role_in_target: role.map(to_caller_role),
                }) {
                    return Ok(Err(map_refusal(refusal)));
                }
                let default =
                    grants::read_default_in_tx(conn, workspace_id, agent_default_ok, false).await?;
                let views = list_agent_team_memory_grants_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    agent_default_ok,
                )
                .await?;
                Ok(Ok((default, views)))
            })
        })
        .await;

    let (agent_default, views) = settle_db("agent_team_memory_grants.list", outcome)?;
    Ok(Json(AgentTeamMemoryGrantListResponse {
        schema: SCHEMA_LIST,
        agent_default,
        agents: views.iter().map(grant_dto).collect(),
    }))
}

/// `GET /v1/workspaces/{ws}/agents/{agent}/team-memory-grant` — read one
/// agent's current team-memory grant state (workspace admin OR the agent's
/// active non-guest human owner).
pub async fn get(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<AgentTeamMemoryGrantResponse>, ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &workspace)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let is_human = principal.kind == PrincipalKind::Human;
    let is_full_session = full_person_session.is_some();
    let caller_workspace_id = principal.workspace_id;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;

    let outcome: DbRejectable<AgentTeamMemoryGrantView> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_member_id).await?;
                let admin_caller = TeamMemoryAdminCaller {
                    is_human,
                    is_full_person_session: is_full_session,
                    caller_workspace_id,
                    target_workspace_id: workspace_id,
                    workspace_role_in_target: role.map(to_caller_role),
                };
                let is_admin = authorize_team_memory_admin(admin_caller).is_ok();
                let view = get_agent_team_memory_grant_view_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    is_admin,
                    agent_default_ok,
                )
                .await?;

                if is_admin {
                    let Some(view) = view else {
                        return Ok(Err(map_refusal(TeamMemoryGrantRefusal::AgentNotFound)));
                    };
                    return Ok(Ok(view));
                }

                let actor_qualification =
                    member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
                let effective_agent_owner_id = view
                    .as_ref()
                    .and_then(|item| item.owner.as_ref().map(|(id, _)| *id));
                let owner_caller = TeamMemoryOwnerCaller {
                    is_human,
                    is_full_person_session: is_full_session,
                    caller_workspace_id,
                    target_workspace_id: workspace_id,
                    actor_member_id,
                    actor_qualification,
                    effective_agent_owner_id,
                };
                if let Err(refusal) = authorize_team_memory_status_read(admin_caller, owner_caller)
                {
                    return Ok(Err(map_refusal(refusal)));
                }
                let Some(view) = view else {
                    return Ok(Err(map_refusal(
                        TeamMemoryGrantRefusal::StatusReadNotAllowed,
                    )));
                };
                Ok(Ok(view))
            })
        })
        .await;

    let view = settle_db("agent_team_memory_grants.get", outcome)?;
    Ok(Json(AgentTeamMemoryGrantResponse {
        schema: SCHEMA_SINGLE,
        grant: grant_dto(&view),
    }))
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/team-memory-grant` — R55 workspace
/// admin grant.
pub async fn grant(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<AgentTeamMemoryGrantMutationResponse>, ApiError> {
    mutate_admin_grant(
        state,
        principal,
        full_person_session,
        workspace,
        agent,
        true,
    )
    .await
}

/// `DELETE /v1/workspaces/{ws}/agents/{agent}/team-memory-grant` — R55
/// workspace admin revoke.
pub async fn revoke(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<AgentTeamMemoryGrantMutationResponse>, ApiError> {
    mutate_admin_grant(
        state,
        principal,
        full_person_session,
        workspace,
        agent,
        false,
    )
    .await
}

async fn mutate_admin_grant(
    state: AppState,
    principal: Principal,
    full_person_session: Option<Extension<FullPersonSession>>,
    workspace: String,
    agent: String,
    allow: bool,
) -> Result<Json<AgentTeamMemoryGrantMutationResponse>, ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &workspace)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let is_human = principal.kind == PrincipalKind::Human;
    let is_full_session = full_person_session.is_some();
    let caller_workspace_id = principal.workspace_id;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;

    let outcome: DbRejectable<(AgentTeamMemoryGrantView, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_member_id).await?;
                if let Err(refusal) = authorize_team_memory_admin(TeamMemoryAdminCaller {
                    is_human,
                    is_full_person_session: is_full_session,
                    caller_workspace_id,
                    target_workspace_id: workspace_id,
                    workspace_role_in_target: role.map(to_caller_role),
                }) {
                    return Ok(Err(map_refusal(refusal)));
                }

                let mutation = match apply_admin_team_memory_grant_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    allow,
                    agent_default_ok,
                )
                .await?
                {
                    Ok(mutation) => mutation,
                    Err(refusal) => return Ok(Err(map_refusal(refusal))),
                };

                let changed = if let Some(audit_kind) = mutation.audit_kind {
                    let entry = build_grant_audit(
                        workspace_id,
                        actor_member_id,
                        via_token_id,
                        audit_kind,
                        &mutation.view,
                    );
                    write_audit(conn, &entry).await?;
                    true
                } else {
                    false
                };

                Ok(Ok((mutation.view, changed)))
            })
        })
        .await;

    let (view, changed) = settle_db(
        if allow {
            "agent_team_memory_grants.grant"
        } else {
            "agent_team_memory_grants.revoke"
        },
        outcome,
    )?;
    Ok(Json(AgentTeamMemoryGrantMutationResponse {
        schema: SCHEMA_SINGLE,
        grant: grant_dto(&view),
        changed,
    }))
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/team-memory-grant/owner-opt-out` —
/// R56 owner opt-out (`optedOut: true`) or resume (`optedOut: false`, refused
/// while a workspace admin has turned the agent off).
pub async fn put_owner_opt_out(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
    Json(request): Json<PutOwnerTeamMemoryOptOutRequest>,
) -> Result<Json<AgentTeamMemoryGrantMutationResponse>, ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &workspace)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let is_human = principal.kind == PrincipalKind::Human;
    let is_full_session = full_person_session.is_some();
    let caller_workspace_id = principal.workspace_id;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;
    let requested_opted_out = request.opted_out;

    let outcome: DbRejectable<(AgentTeamMemoryGrantView, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let actor_qualification =
                    member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
                let role = active_workspace_role(conn, workspace_id, actor_member_id).await?;
                // Used ONLY for the post-mutation response view (ADR-0229 D-3: admin-owner
                // sees team_default_ai model_id, non-admin owner never calls the definer
                // function). Owner-only authorization in `apply_owner_team_memory_opt_out_in_tx`
                // stays strictly unchanged (R56).
                let actor_is_workspace_admin = authorize_team_memory_admin(TeamMemoryAdminCaller {
                    is_human,
                    is_full_person_session: is_full_session,
                    caller_workspace_id,
                    target_workspace_id: workspace_id,
                    workspace_role_in_target: role.map(to_caller_role),
                })
                .is_ok();
                let mutation = match apply_owner_team_memory_opt_out_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    is_human,
                    is_full_session,
                    caller_workspace_id,
                    actor_member_id,
                    actor_qualification,
                    actor_is_workspace_admin,
                    requested_opted_out,
                    agent_default_ok,
                )
                .await?
                {
                    Ok(mutation) => mutation,
                    Err(refusal) => return Ok(Err(map_refusal(refusal))),
                };

                let changed = if let Some(audit_kind) = mutation.audit_kind {
                    let entry = build_grant_audit(
                        workspace_id,
                        actor_member_id,
                        via_token_id,
                        audit_kind,
                        &mutation.view,
                    );
                    write_audit(conn, &entry).await?;
                    true
                } else {
                    false
                };

                Ok(Ok((mutation.view, changed)))
            })
        })
        .await;

    let (view, changed) = settle_db("agent_team_memory_grants.put_owner_opt_out", outcome)?;
    Ok(Json(AgentTeamMemoryGrantMutationResponse {
        schema: SCHEMA_SINGLE,
        grant: grant_dto(&view),
        changed,
    }))
}

/// `PUT /v1/workspaces/{ws}/agents/{agent}/team-memory-grant/teammate-device-delivery` —
/// R55/R57 workspace admin toggle for separate teammate-invoked team-memory delivery to a
/// confirmed personal `local_machine` agent (#7788 · ADR-0228 로5).
pub async fn put_teammate_device_delivery(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
    Json(request): Json<PutTeammateDeviceDeliveryRequest>,
) -> Result<Json<AgentTeamMemoryGrantMutationResponse>, ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &workspace)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let is_human = principal.kind == PrincipalKind::Human;
    let is_full_session = full_person_session.is_some();
    let caller_workspace_id = principal.workspace_id;
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;
    let requested_allowed = request.allowed;

    let outcome: DbRejectable<(AgentTeamMemoryGrantView, bool)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_member_id).await?;
                if let Err(refusal) = authorize_team_memory_admin(TeamMemoryAdminCaller {
                    is_human,
                    is_full_person_session: is_full_session,
                    caller_workspace_id,
                    target_workspace_id: workspace_id,
                    workspace_role_in_target: role.map(to_caller_role),
                }) {
                    return Ok(Err(map_refusal(refusal)));
                }

                let mutation = match apply_admin_teammate_device_delivery_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    requested_allowed,
                    agent_default_ok,
                )
                .await?
                {
                    Ok(mutation) => mutation,
                    Err(refusal) => return Ok(Err(map_refusal(refusal))),
                };

                let changed = if let Some(audit_kind) = mutation.audit_kind {
                    let entry = build_grant_audit(
                        workspace_id,
                        actor_member_id,
                        via_token_id,
                        audit_kind,
                        &mutation.view,
                    );
                    write_audit(conn, &entry).await?;
                    true
                } else {
                    false
                };

                Ok(Ok((mutation.view, changed)))
            })
        })
        .await;

    let (view, changed) = settle_db(
        "agent_team_memory_grants.put_teammate_device_delivery",
        outcome,
    )?;
    Ok(Json(AgentTeamMemoryGrantMutationResponse {
        schema: SCHEMA_SINGLE,
        grant: grant_dto(&view),
        changed,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono::Utc;
    use momo_agent::{
        AgentAuthLocation, AgentClassification, AgentClassificationStatus, AgentExecutionPlace,
        AgentInvocationScope, AgentTeamMemoryGrant, ModelLicenseOwner, TeamMemoryCallableBy,
        TeamMemoryGrantModel, TeamMemoryGrantState, TeamMemoryModelUnknownReason,
    };

    #[test]
    fn put_owner_opt_out_request_is_closed_and_camel_case() {
        let parsed: PutOwnerTeamMemoryOptOutRequest =
            serde_json::from_str(r#"{"optedOut":true}"#).expect("valid body");
        assert!(parsed.opted_out);
        assert!(
            serde_json::from_str::<PutOwnerTeamMemoryOptOutRequest>(
                r#"{"optedOut":true,"extra":1}"#
            )
            .is_err(),
            "unknown fields must be rejected"
        );
        assert!(
            serde_json::from_str::<PutOwnerTeamMemoryOptOutRequest>(r#"{"opted_out":true}"#)
                .is_err(),
            "snake_case field must be rejected"
        );
    }

    #[test]
    fn grant_dto_and_audit_entry_contain_zero_memory_content_keys() {
        let ws = Uuid::from_u128(0x6668_0001);
        let agent = Uuid::from_u128(0x6668_0002);
        let admin = Uuid::from_u128(0x6668_0003);
        let owner = Uuid::from_u128(0x6668_0004);
        let view = AgentTeamMemoryGrantView {
            reason: "direct_grant".into(),
            default_eligible: false,
            model_provider: None,
            agent_member_id: agent,
            handle: "helper-personal".to_string(),
            display_name: "Personal Helper".to_string(),
            status: "active".to_string(),
            classification: Some(AgentClassification::Personal),
            classification_status: AgentClassificationStatus::Classified,
            owner: Some((owner, "Owner Name".to_string())),
            invocation_scope: AgentInvocationScope::OwnerOnly,
            callable_by: TeamMemoryCallableBy::OwnerOnly,
            execution_place: AgentExecutionPlace::LocalMachine,
            auth_location: AgentAuthLocation::LocalDevice,
            model_license_owner: ModelLicenseOwner::Owner,
            model: TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::LocalMachine),
            grant_state: TeamMemoryGrantState::Granted,
            grant: Some(AgentTeamMemoryGrant {
                workspace_id: ws,
                agent_member_id: agent,
                granted_by_member_id: Some(admin),
                granted_at: Some(Utc::now()),
                revoked_by_member_id: None,
                revoked_at: None,
                owner_opted_out: false,
                owner_opted_out_by: None,
                owner_opted_out_at: None,
                approved_execution_place: Some("local_machine".to_string()),
                approved_connection_id: None,
                approved_device_id: Some("member_host".to_string()),
                approved_model_fingerprint: Some("member-host".to_string()),
                teammate_device_delivery_allowed: false,
                teammate_device_delivery_by: None,
                teammate_device_delivery_at: None,
                teammate_device_delivery_device_id: None,
                teammate_device_delivery_model: None,
                teammate_device_delivery_connection_id: None,
            }),
            teammate_device_delivery_effective: false,
            can_read_team_memory: true,
        };

        let dto_json = serde_json::to_value(grant_dto(&view)).expect("serialize dto");
        let dto_obj = dto_json.as_object().expect("json object");
        // Required Acceptance #1/#8 fields are present.
        assert_eq!(dto_obj["agentId"], agent.to_string());
        assert_eq!(dto_obj["classification"], "personal");
        assert_eq!(dto_obj["owner"]["id"], owner.to_string());
        assert_eq!(dto_obj["invocationScope"], "owner_only");
        assert_eq!(dto_obj["callableBy"], "owner_only");
        assert_eq!(dto_obj["executionPlace"], "local_machine");
        assert_eq!(dto_obj["authLocation"], "local_device");
        assert_eq!(dto_obj["modelLicenseOwner"], "owner");
        assert!(
            dto_obj.contains_key("modelName") && dto_obj["modelName"].is_null(),
            "modelName must be present as explicit null when unknown: {dto_json}"
        );
        assert_eq!(dto_obj["modelUnknownReason"], "local_machine");
        assert_eq!(dto_obj["grantState"], "granted");
        assert_eq!(dto_obj["canReadTeamMemory"], true);

        let audit = build_grant_audit(ws, admin, None, TeamMemoryGrantAuditKind::Granted, &view);
        assert_eq!(audit.action, "memory.agent_grant.granted");
        assert_eq!(audit.actor_member_id, Some(admin));
        assert_eq!(audit.subject_member_id, Some(agent));
        assert_eq!(audit.target_type.as_deref(), Some("agent"));
        assert_eq!(audit.target_id, Some(agent));

        // Acceptance #9 & #7428 AC10: neither DTO nor audit detail contains memory titles,
        // bodies, or counts, and audit detail shape is unchanged (no model fields).
        let forbidden_keys = [
            "title",
            "body",
            "summary",
            "content",
            "count",
            "itemCount",
            "digestCount",
            "topicCount",
            "items",
            "digests",
            "topics",
            "memoryCount",
        ];
        let audit_obj = audit.detail.as_object().expect("audit detail object");
        for key in forbidden_keys {
            assert!(
                !dto_obj.contains_key(key),
                "grant DTO must not contain memory field `{key}`"
            );
            assert!(
                !audit_obj.contains_key(key),
                "grant audit detail must not contain memory field `{key}`"
            );
        }
        for model_key in ["model", "modelName", "model_name", "modelUnknownReason"] {
            assert!(
                !audit_obj.contains_key(model_key),
                "grant audit detail must not add model field `{model_key}`"
            );
        }

        // Known model emits explicit `modelUnknownReason: null`; placeholders are filtered in one place.
        let mut known_view = view.clone();
        known_view.model = TeamMemoryGrantModel::Known("claude-sonnet-4-6".to_string());
        let known_json = serde_json::to_value(grant_dto(&known_view)).expect("serialize known dto");
        let known_obj = known_json.as_object().expect("known json object");
        assert_eq!(known_obj["modelName"], "claude-sonnet-4-6");
        assert!(
            known_obj.contains_key("modelUnknownReason")
                && known_obj["modelUnknownReason"].is_null(),
            "modelUnknownReason must be present as explicit null when modelName is set: {known_json}"
        );

        let mut placeholder_view = view;
        placeholder_view.model = TeamMemoryGrantModel::Known("hermes-agent".to_string());
        let placeholder_json =
            serde_json::to_value(grant_dto(&placeholder_view)).expect("serialize placeholder dto");
        let placeholder_obj = placeholder_json
            .as_object()
            .expect("placeholder json object");
        assert!(
            placeholder_obj.contains_key("modelName") && placeholder_obj["modelName"].is_null(),
            "placeholder model must serialize as modelName: null: {placeholder_json}"
        );
        assert_eq!(placeholder_obj["modelUnknownReason"], "unknown");
    }
}
