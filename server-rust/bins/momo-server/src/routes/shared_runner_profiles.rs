//! Shared-runner personal profile creator designations (#7702) and profile
//! creation/read/update (#7791 · ADR-0228 D2 · 로8 · ADR-0229 R04 · R73).
//!
//! ```text
//! GET    /v1/workspaces/{ws}/shared-runner/profile-creators
//! PUT    /v1/workspaces/{ws}/shared-runner/profile-creators/{member}
//! DELETE /v1/workspaces/{ws}/shared-runner/profile-creators/{member}
//! POST   /v1/workspaces/{ws}/shared-runner/profiles
//! GET    /v1/workspaces/{ws}/shared-runner/profiles/{agent}
//! PATCH  /v1/workspaces/{ws}/shared-runner/profiles/{agent}
//! ```
//!
//! Workspace admins (`owner` / `admin`, full human app session only) designate or revoke active
//! non-guest human members who may create a personal profile on the shared runner. Pure
//! installation operators, channel admins, ordinary members, guests, and agents are refused with
//! 403 and zero writes. Listing stays readable while `MOMO_SHARED_RUNNER_PROFILES_ENABLED` is off.
//!
//! Designated active non-guest humans create at most one personal profile of their own while
//! `MOMO_SHARED_RUNNER_PROFILES_ENABLED` is on. Instructions and model settings are readable and
//! editable by the active owner alone; models outside the shared runner's provided allow-list,
//! arbitrary code/tools, and personal app volume access are all refused.

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::{
    create_agent_identity_in_tx, insert_shared_runner_profile_in_tx, load_agent_profile_in_tx,
    load_shared_runner_profile_by_agent_in_tx, load_shared_runner_profile_by_owner_in_tx,
    lock_member_qualification_for_share_in_tx, member_qualification_in_tx, normalized_model,
    shared_runner_allowed_models, upsert_agent_profile_in_tx, validate_agent_profile,
    AgentCreation, AgentRegistrationMetadata, MemberQualificationFacts, ModelSource,
    NewAgentMember, RegistrationCallerRole, SharedRunnerProfileRecord, CALLABLE_BY_EVERYONE,
    CALLABLE_BY_OWNER_ONLY, SHARED_RUNNER_EXECUTION_MODE, SHARED_RUNNER_PLACEHOLDER_BASE_URL,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_messaging::name_guard::{
    conflicts_with_roster, has_invisible_or_control_characters, RosterName,
};
use momo_messaging::{load_roster_names_in_tx, lock_display_name_namespace_in_tx};
use momo_settings::{
    is_handle_banned_in_tx, normalized_join_display_name, normalized_requested_handle,
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, path_uuid, require_human, settle_db,
    workspace_scope,
};
use crate::AppState;

const ADMIN_SESSION_ONLY: &str = "workspace admin full human app session required";
const HUMAN_SESSION_ONLY: &str = "full human app session required";
const SCHEMA_LIST: &str = "momo.shared_runner.profile_creators.v1";
const SCHEMA_MUTATION: &str = "momo.shared_runner.profile_creator.v1";
const SCHEMA_PROFILE: &str = "momo.shared_runner.profile.v1";
pub const AUDIT_ACTION_DESIGNATED: &str = "shared_runner.profile_creator.designated";
pub const AUDIT_ACTION_REVOKED: &str = "shared_runner.profile_creator.revoked";
pub const AUDIT_ACTION_PROFILE_CREATED: &str = "shared_runner.profile.created";
pub const AUDIT_ACTION_PROFILE_UPDATED: &str = "shared_runner.profile.updated";
pub const CODE_INVALID_CREATOR_TARGET: &str = "invalid_shared_runner_profile_creator";
pub const CODE_PROFILES_DISABLED: &str = "shared_runner_profiles_disabled";
pub const CODE_CREATOR_REQUIRED: &str = "shared_runner_profile_creator_required";
pub const CODE_PROFILE_EXISTS: &str = "shared_runner_profile_exists";
pub const CODE_MODEL_NOT_ALLOWED: &str = "shared_runner_model_not_allowed";
pub const CODE_TOOLS_FORBIDDEN: &str = "shared_runner_tools_forbidden";
pub const CODE_PERSONAL_APPS_FORBIDDEN: &str = "shared_runner_personal_apps_forbidden";

fn no_store_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers
}

/// Pure R73 gate: only an active, non-deleted workspace owner or admin human may manage creators.
pub fn caller_can_manage_creators(qual: Option<MemberQualificationFacts>) -> bool {
    qual.is_some_and(|q| {
        q.is_active_non_guest_human() && q.role.is_some_and(RegistrationCallerRole::is_admin)
    })
}

/// Pure R73 target gate: only an active, non-deleted, non-guest human in the same workspace.
pub fn target_eligible_for_creator(qual: Option<MemberQualificationFacts>) -> bool {
    qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human)
}

/// Pure #7791 creation gate: caller must be an active, non-deleted, non-guest human in the
/// workspace AND hold an active (non-revoked) designation row in `shared_runner_profile_creator`.
pub fn caller_can_create_profile(
    qual: Option<MemberQualificationFacts>,
    designation_active: bool,
) -> bool {
    designation_active && target_eligible_for_creator(qual)
}

/// Pure #7791 R04 owner gate: only the profile's own active, non-deleted, non-guest human owner
/// may read or edit its instructions and model settings.
pub fn caller_owns_profile(
    qual: Option<MemberQualificationFacts>,
    owner_member_id: Uuid,
    actor_member_id: Uuid,
) -> bool {
    owner_member_id == actor_member_id && target_eligible_for_creator(qual)
}

fn normalize_idempotency_key(raw: Option<&str>) -> Result<Option<String>, ApiError> {
    let Some(raw) = raw else {
        return Ok(None);
    };
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.len() > 128 || trimmed.chars().any(char::is_control) {
        return Err(ApiError::bad_request(
            "idempotencyKey must be 1..=128 non-control characters",
        ));
    }
    Ok(Some(trimmed.to_string()))
}

fn require_full_human_session_workspace(
    principal: &Principal,
    full_person_session: Option<&Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, HUMAN_SESSION_ONLY)?;
    if full_person_session.is_none() {
        return Err(ApiError::forbidden(HUMAN_SESSION_ONLY));
    }
    workspace_scope(workspace, principal)
}

fn require_full_human_workspace(
    principal: &Principal,
    full_person_session: Option<&Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, ADMIN_SESSION_ONLY)?;
    if full_person_session.is_none() {
        return Err(ApiError::forbidden(ADMIN_SESSION_ONLY));
    }
    workspace_scope(workspace, principal)
}

async fn require_workspace_admin_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<(), ApiError>, momo_db::DbError> {
    let qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
    if !caller_can_manage_creators(qual) {
        return Ok(Err(ApiError::forbidden("workspace admin required")));
    }
    Ok(Ok(()))
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileCreatorDto {
    pub member_id: String,
    pub display_name: String,
    pub handle: String,
    pub designated_by_member_id: Option<String>,
    pub designated_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileCreatorListResponse {
    pub schema: &'static str,
    pub creation_enabled: bool,
    pub items: Vec<SharedRunnerProfileCreatorDto>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileCreatorMutationResponse {
    pub schema: &'static str,
    pub member_id: String,
    pub designated: bool,
    pub changed: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub designated_at_ms: Option<i64>,
}

/// `GET /v1/workspaces/{ws}/shared-runner/profile-creators`
pub async fn list_creators(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileCreatorListResponse>), ApiError> {
    let workspace_id =
        require_full_human_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let actor_member_id = principal.member_id;
    let creation_enabled = state.shared_runner_profiles_enabled;

    let items = settle_db(
        "shared_runner_profiles.list_creators",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(err) =
                    require_workspace_admin_in_tx(conn, workspace_id, actor_member_id).await?
                {
                    return Ok(Err(err));
                }
                let rows = sqlx::query(
                    "SELECT c.member_id, c.designated_by_member_id, c.designated_at, \
                            m.display_name, m.handle \
                       FROM shared_runner_profile_creator c \
                       JOIN member m ON m.workspace_id = c.workspace_id AND m.id = c.member_id \
                       JOIN workspace_membership wm \
                         ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
                      WHERE c.workspace_id = $1 AND c.revoked_at IS NULL \
                        AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
                        AND wm.role <> 'guest' \
                      ORDER BY c.designated_at ASC, c.member_id ASC",
                )
                .bind(workspace_id)
                .fetch_all(&mut *conn)
                .await?;
                let mut out = Vec::with_capacity(rows.len());
                for row in rows {
                    let member_id: Uuid = row.try_get("member_id")?;
                    let designated_by: Option<Uuid> = row.try_get("designated_by_member_id")?;
                    let designated_at: DateTime<Utc> = row.try_get("designated_at")?;
                    out.push(SharedRunnerProfileCreatorDto {
                        member_id: member_id.to_string(),
                        display_name: row.try_get("display_name")?,
                        handle: row.try_get("handle")?,
                        designated_by_member_id: designated_by.map(|id| id.to_string()),
                        designated_at_ms: epoch_ms(designated_at),
                    });
                }
                Ok(Ok(out))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileCreatorListResponse {
            schema: SCHEMA_LIST,
            creation_enabled,
            items,
        }),
    ))
}

/// `PUT /v1/workspaces/{ws}/shared-runner/profile-creators/{member}`
pub async fn designate_creator(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileCreatorMutationResponse>), ApiError> {
    let workspace_id =
        require_full_human_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let target_member_id = path_uuid(&member, "invalid member id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let (changed, designated_at) = settle_db(
        "shared_runner_profiles.designate_creator",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(err) =
                    require_workspace_admin_in_tx(conn, workspace_id, actor_member_id).await?
                {
                    return Ok(Err(err));
                }
                let target_qual =
                    member_qualification_in_tx(conn, workspace_id, target_member_id).await?;
                if target_qual.is_none() {
                    return Ok(Err(ApiError::not_found("member not found")));
                }
                if !target_eligible_for_creator(target_qual) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::BAD_REQUEST,
                        CODE_INVALID_CREATOR_TARGET,
                        "shared runner profile creator must be an active non-guest human in this workspace",
                    )));
                }
                let inserted: Option<DateTime<Utc>> = sqlx::query_scalar(
                    "INSERT INTO shared_runner_profile_creator \
                       (workspace_id, member_id, designated_by_member_id, designated_at, \
                        revoked_at, revoked_by_member_id) \
                     VALUES ($1, $2, $3, now(), NULL, NULL) \
                     ON CONFLICT (workspace_id, member_id) DO UPDATE \
                       SET designated_by_member_id = EXCLUDED.designated_by_member_id, \
                           designated_at = now(), \
                           revoked_at = NULL, \
                           revoked_by_member_id = NULL \
                       WHERE shared_runner_profile_creator.revoked_at IS NOT NULL \
                     RETURNING designated_at",
                )
                .bind(workspace_id)
                .bind(target_member_id)
                .bind(actor_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                if let Some(ts) = inserted {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_DESIGNATED)
                            .by(actor_member_id)
                            .about(target_member_id)
                            .target("member", target_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                SCHEMA_MUTATION,
                                json!({ "member_id": target_member_id.to_string(), "designated": true }),
                            ),
                    )
                    .await?;
                    return Ok(Ok((true, Some(ts))));
                }
                let existing: Option<DateTime<Utc>> = sqlx::query_scalar(
                    "SELECT designated_at FROM shared_runner_profile_creator \
                      WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL",
                )
                .bind(workspace_id)
                .bind(target_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                Ok(Ok((false, existing)))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileCreatorMutationResponse {
            schema: SCHEMA_MUTATION,
            member_id: target_member_id.to_string(),
            designated: true,
            changed,
            designated_at_ms: designated_at.map(epoch_ms),
        }),
    ))
}

/// `DELETE /v1/workspaces/{ws}/shared-runner/profile-creators/{member}`
pub async fn revoke_creator(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileCreatorMutationResponse>), ApiError> {
    let workspace_id =
        require_full_human_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let target_member_id = path_uuid(&member, "invalid member id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let changed = settle_db(
        "shared_runner_profiles.revoke_creator",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                if let Err(err) =
                    require_workspace_admin_in_tx(conn, workspace_id, actor_member_id).await?
                {
                    return Ok(Err(err));
                }
                let revoked: Option<DateTime<Utc>> = sqlx::query_scalar(
                    "UPDATE shared_runner_profile_creator \
                        SET revoked_at = now(), revoked_by_member_id = $3 \
                      WHERE workspace_id = $1 AND member_id = $2 AND revoked_at IS NULL \
                     RETURNING revoked_at",
                )
                .bind(workspace_id)
                .bind(target_member_id)
                .bind(actor_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                if revoked.is_some() {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_REVOKED)
                            .by(actor_member_id)
                            .about(target_member_id)
                            .target("member", target_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                SCHEMA_MUTATION,
                                json!({ "member_id": target_member_id.to_string(), "designated": false }),
                            ),
                    )
                    .await?;
                    return Ok(Ok(true));
                }
                Ok(Ok(false))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileCreatorMutationResponse {
            schema: SCHEMA_MUTATION,
            member_id: target_member_id.to_string(),
            designated: false,
            changed,
            designated_at_ms: None,
        }),
    ))
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateSharedRunnerProfileRequest {
    pub display_name: String,
    pub handle: String,
    #[serde(default)]
    pub instructions: String,
    pub model: String,
    #[serde(default)]
    pub idempotency_key: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct UpdateSharedRunnerProfileRequest {
    #[serde(default)]
    pub instructions: Option<String>,
    #[serde(default)]
    pub model: Option<String>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileDto {
    pub agent_member_id: String,
    pub workspace_id: String,
    pub owner_member_id: String,
    pub display_name: String,
    pub handle: String,
    pub instructions: String,
    pub model: String,
    pub allowed_models: Vec<String>,
    pub classification: &'static str,
    pub invocation_scope: &'static str,
    pub execution_place: &'static str,
    pub enabled_tools: Vec<String>,
    pub created_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SharedRunnerProfileResponse {
    pub schema: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created: Option<bool>,
    pub profile: SharedRunnerProfileDto,
}

async fn read_workspace_settings_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
) -> Result<Value, momo_db::DbError> {
    let settings: Option<Value> =
        sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
            .bind(workspace_id)
            .fetch_optional(&mut *conn)
            .await?;
    Ok(settings.unwrap_or_else(|| json!({})))
}

async fn load_profile_dto_in_tx(
    conn: &mut momo_db::PgConnection,
    workspace_id: Uuid,
    record: &SharedRunnerProfileRecord,
    allowed_models: Vec<String>,
) -> Result<Option<SharedRunnerProfileDto>, momo_db::DbError> {
    let row = sqlx::query(
        "SELECT m.display_name, m.handle, a.model, \
                COALESCE(ap.instructions, '') AS instructions, \
                ap.model_pref, \
                EXISTS (SELECT 1 FROM agent_teammate_call atc \
                         WHERE atc.workspace_id = m.workspace_id \
                           AND atc.agent_member_id = m.id \
                           AND atc.owner_member_id = a.owner_human_id \
                           AND atc.enabled_since IS NOT NULL) AS teammate_call_enabled \
           FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = m.workspace_id AND ap.agent_member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2 \
            AND m.kind = 'agent' AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(record.agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let model_pref: Option<String> = row.try_get("model_pref")?;
    let base_model: String = row.try_get("model")?;
    let teammate_call_enabled: bool = row.try_get("teammate_call_enabled")?;
    Ok(Some(SharedRunnerProfileDto {
        agent_member_id: record.agent_member_id.to_string(),
        workspace_id: workspace_id.to_string(),
        owner_member_id: record.owner_member_id.to_string(),
        display_name: row.try_get("display_name")?,
        handle: row.try_get("handle")?,
        instructions: row.try_get("instructions")?,
        model: model_pref.unwrap_or(base_model),
        allowed_models,
        classification: "personal",
        invocation_scope: if teammate_call_enabled {
            CALLABLE_BY_EVERYONE
        } else {
            CALLABLE_BY_OWNER_ONLY
        },
        execution_place: SHARED_RUNNER_EXECUTION_MODE,
        enabled_tools: Vec::new(),
        created_at_ms: record.created_at_ms,
    }))
}

fn profile_matches_create_request(
    existing: &SharedRunnerProfileDto,
    display_name: &str,
    handle: &str,
    instructions: &str,
    model: &str,
    existing_idem: Option<&str>,
    requested_idem: Option<&str>,
) -> bool {
    let fields_match = existing.display_name == display_name
        && existing.handle == handle
        && existing.instructions == instructions
        && existing.model == model;
    if !fields_match {
        return false;
    }
    match (existing_idem, requested_idem) {
        (Some(a), Some(b)) => a == b,
        _ => true,
    }
}

/// `POST /v1/workspaces/{ws}/shared-runner/profiles`
pub async fn create_profile(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateSharedRunnerProfileRequest>,
) -> Result<(StatusCode, HeaderMap, Json<SharedRunnerProfileResponse>), ApiError> {
    let workspace_id =
        require_full_human_session_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    if !state.shared_runner_profiles_enabled {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PROFILES_DISABLED,
            "shared runner personal profile creation is disabled",
        ));
    }

    let display_name = normalized_join_display_name(&request.display_name)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    if has_invisible_or_control_characters(&display_name) {
        return Err(ApiError::bad_request(
            "displayName must not contain invisible or control characters",
        ));
    }
    let handle = normalized_requested_handle(Some(request.handle.as_str()))
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?
        .ok_or_else(|| ApiError::bad_request("handle is required"))?;
    let model = normalized_model(&request.model)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let idempotency_key = normalize_idempotency_key(request.idempotency_key.as_deref())?;
    let profile_spec = validate_agent_profile(&request.instructions, Some(&model), None, &[], None)
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;

    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let runner_models = state.shared_runner_allowed_models.clone();

    let (created, dto) = settle_db(
        "shared_runner_profiles.create_profile",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Deterministic acyclic lock order before checking eligibility or writing:
                //   1. `workspace_membership` (`FOR SHARE`) -> `member` (`FOR SHARE`) — matches
                //      `membership_lifecycle::load_target` and `terminate_workspace_membership_in_tx`,
                //      serializing concurrent guest conversion (`UPDATE workspace_membership`) and
                //      suspension (`UPDATE member SET status = 'suspended'`) with this creation tx.
                //   2. `shared_runner_profile_creator` (`FOR UPDATE`) — serializes concurrent
                //      `revoke_creator` and concurrent duplicate profile creates by the same member.
                let qual =
                    lock_member_qualification_for_share_in_tx(conn, workspace_id, actor_member_id)
                        .await?;
                if !target_eligible_for_creator(qual) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::FORBIDDEN,
                        CODE_CREATOR_REQUIRED,
                        "active designated non-guest human required to create a shared runner profile",
                    )));
                }
                let designation_row: Option<(Option<DateTime<Utc>>,)> = sqlx::query_as(
                    "SELECT revoked_at FROM shared_runner_profile_creator \
                      WHERE workspace_id = $1 AND member_id = $2 \
                        FOR UPDATE",
                )
                .bind(workspace_id)
                .bind(actor_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                let active_designation =
                    designation_row.is_some_and(|(revoked_at,)| revoked_at.is_none());
                if !caller_can_create_profile(qual, active_designation) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::FORBIDDEN,
                        CODE_CREATOR_REQUIRED,
                        "active designated non-guest human required to create a shared runner profile",
                    )));
                }

                let settings = read_workspace_settings_in_tx(conn, workspace_id).await?;
                let allowed_models = shared_runner_allowed_models(&runner_models, &settings);
                if !allowed_models.iter().any(|allowed| allowed == &model) {
                    return Ok(Err(ApiError::coded(
                        StatusCode::BAD_REQUEST,
                        CODE_MODEL_NOT_ALLOWED,
                        "model is not offered by the shared runner",
                    )));
                }

                if let Some(existing) =
                    load_shared_runner_profile_by_owner_in_tx(conn, workspace_id, actor_member_id)
                        .await?
                {
                    let Some(existing_dto) =
                        load_profile_dto_in_tx(conn, workspace_id, &existing, allowed_models)
                            .await?
                    else {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_PROFILE_EXISTS,
                            "member already has a shared runner personal profile",
                        )));
                    };
                    if profile_matches_create_request(
                        &existing_dto,
                        &display_name,
                        &handle,
                        &profile_spec.instructions,
                        &model,
                        existing.idempotency_key.as_deref(),
                        idempotency_key.as_deref(),
                    ) {
                        return Ok(Ok((false, existing_dto)));
                    }
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_PROFILE_EXISTS,
                        "member already has a shared runner personal profile",
                    )));
                }

                if is_handle_banned_in_tx(conn, &handle).await? {
                    return Ok(Err(ApiError::forbidden(
                        "member is banned from this workspace",
                    )));
                }
                lock_display_name_namespace_in_tx(conn, workspace_id).await?;
                let roster = load_roster_names_in_tx(conn, workspace_id, Uuid::nil()).await?;
                let names: Vec<RosterName<'_>> = roster
                    .iter()
                    .map(|(member_id, name, h)| RosterName {
                        member_id: *member_id,
                        display_name: name,
                        handle: h,
                    })
                    .collect();
                if conflicts_with_roster(&display_name, Uuid::nil(), &names) {
                    return Ok(Err(ApiError::new(
                        StatusCode::CONFLICT,
                        "display name is already in use",
                    )));
                }

                let input = NewAgentMember {
                    display_name: display_name.clone(),
                    handle: handle.clone(),
                    model: model.clone(),
                    model_source: ModelSource::Agent,
                    base_url: SHARED_RUNNER_PLACEHOLDER_BASE_URL.to_string(),
                    system_prompt: None,
                    config: json!({ "execution_mode": SHARED_RUNNER_EXECUTION_MODE }),
                    owner_human_id: actor_member_id,
                    registration: AgentRegistrationMetadata::personal_self(actor_member_id),
                };
                let agent = match create_agent_identity_in_tx(conn, workspace_id, &input).await? {
                    AgentCreation::Created(agent) => agent,
                    AgentCreation::DuplicateHandle => {
                        return Ok(Err(ApiError::new(
                            StatusCode::CONFLICT,
                            "agent handle already exists",
                        )));
                    }
                    AgentCreation::InvalidOwner => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::FORBIDDEN,
                            CODE_CREATOR_REQUIRED,
                            "active designated non-guest human required to create a shared runner profile",
                        )));
                    }
                };

                let Some(_stored_profile) = upsert_agent_profile_in_tx(
                    conn,
                    workspace_id,
                    agent.id,
                    actor_member_id,
                    &profile_spec,
                )
                .await?
                else {
                    return Err(momo_db::DbError::Sqlx(sqlx::Error::RowNotFound));
                };

                let record = insert_shared_runner_profile_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    agent.id,
                    idempotency_key.as_deref(),
                )
                .await?;

                let default_reading = momo_agent::team_memory_grant::memory_on_join_in_tx(
                    conn,
                    workspace_id,
                    agent.id,
                    actor_member_id,
                    state.memory_operator_switches.agent_default_enabled,
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_ACTION_PROFILE_CREATED)
                        .by(actor_member_id)
                        .about(agent.id)
                        .target("agent", agent.id)
                        .via_token(via_token_id)
                        .with_schema(
                            SCHEMA_PROFILE,
                            json!({
                                "reads_by_default": default_reading,
                                "agent_member_id": agent.id.to_string(),
                                "owner_member_id": actor_member_id.to_string(),
                                "handle": agent.handle,
                                "model": model,
                                "classification": "personal",
                                "invocation_scope": CALLABLE_BY_OWNER_ONLY,
                                "execution_place": SHARED_RUNNER_EXECUTION_MODE,
                            }),
                        ),
                )
                .await?;

                let Some(dto) =
                    load_profile_dto_in_tx(conn, workspace_id, &record, allowed_models).await?
                else {
                    return Err(momo_db::DbError::Sqlx(sqlx::Error::RowNotFound));
                };
                Ok(Ok((true, dto)))
            })
        })
        .await,
    )?;

    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        no_store_headers(),
        Json(SharedRunnerProfileResponse {
            schema: SCHEMA_PROFILE,
            created: Some(created),
            profile: dto,
        }),
    ))
}

/// `GET /v1/workspaces/{ws}/shared-runner/profiles/{agent}`
pub async fn get_profile(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileResponse>), ApiError> {
    let workspace_id =
        require_full_human_session_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let runner_models = state.shared_runner_allowed_models.clone();

    let dto = settle_db(
        "shared_runner_profiles.get_profile",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
                if !qual.is_some_and(|q| {
                    q.is_human && q.is_active && q.is_not_deleted && q.role.is_some()
                }) {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                }
                if !momo_messaging::members_visible_to_viewer_in_tx(
                    conn,
                    workspace_id,
                    actor_member_id,
                    &[agent_member_id],
                )
                .await?
                .contains(&agent_member_id)
                {
                    return Ok(Err(ApiError::not_found("shared runner profile not found")));
                }
                let Some(record) =
                    load_shared_runner_profile_by_agent_in_tx(conn, workspace_id, agent_member_id)
                        .await?
                else {
                    return Ok(Err(ApiError::not_found("shared runner profile not found")));
                };
                if !caller_owns_profile(qual, record.owner_member_id, actor_member_id) {
                    return Ok(Err(ApiError::forbidden("agent owner required")));
                }
                let settings = read_workspace_settings_in_tx(conn, workspace_id).await?;
                let allowed_models = shared_runner_allowed_models(&runner_models, &settings);
                let Some(dto) =
                    load_profile_dto_in_tx(conn, workspace_id, &record, allowed_models).await?
                else {
                    return Ok(Err(ApiError::not_found("shared runner profile not found")));
                };
                Ok(Ok(dto))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileResponse {
            schema: SCHEMA_PROFILE,
            created: None,
            profile: dto,
        }),
    ))
}

/// `PATCH /v1/workspaces/{ws}/shared-runner/profiles/{agent}`
pub async fn update_profile(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
    Json(request): Json<UpdateSharedRunnerProfileRequest>,
) -> Result<(HeaderMap, Json<SharedRunnerProfileResponse>), ApiError> {
    let workspace_id =
        require_full_human_session_workspace(&principal, full_person_session.as_ref(), &workspace)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    if request.instructions.is_none() && request.model.is_none() {
        return Err(ApiError::bad_request(
            "instructions or model must be provided",
        ));
    }
    let requested_model = request
        .model
        .as_deref()
        .map(normalized_model)
        .transpose()
        .map_err(|invalid| ApiError::bad_request(invalid.to_string()))?;
    let requested_instructions = request.instructions;
    if let Some(ref instr) = requested_instructions {
        if instr.len() > momo_agent::provisioning::INSTRUCTIONS_MAX_BYTES {
            return Err(ApiError::bad_request(
                momo_agent::AgentSpecInvalid::Instructions.to_string(),
            ));
        }
    }

    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let runner_models = state.shared_runner_allowed_models.clone();

    let dto = settle_db(
        "shared_runner_profiles.update_profile",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
                if !qual.is_some_and(|q| {
                    q.is_human && q.is_active && q.is_not_deleted && q.role.is_some()
                }) {
                    return Ok(Err(ApiError::forbidden("not an active workspace member")));
                }
                let Some(record) =
                    load_shared_runner_profile_by_agent_in_tx(conn, workspace_id, agent_member_id)
                        .await?
                else {
                    return Ok(Err(ApiError::not_found("shared runner profile not found")));
                };
                if !caller_owns_profile(qual, record.owner_member_id, actor_member_id) {
                    return Ok(Err(ApiError::forbidden("agent owner required")));
                }
                // Lock the agent row for concurrent update serialization.
                let current_model: Option<String> = sqlx::query_scalar(
                    "SELECT a.model FROM agent a \
                       JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
                      WHERE a.workspace_id = $1 AND a.member_id = $2 \
                        AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
                        FOR UPDATE OF a",
                )
                .bind(workspace_id)
                .bind(agent_member_id)
                .fetch_optional(&mut *conn)
                .await?;
                let Some(current_model) = current_model else {
                    return Ok(Err(ApiError::not_found("active agent not found")));
                };

                let settings = read_workspace_settings_in_tx(conn, workspace_id).await?;
                let allowed_models = shared_runner_allowed_models(&runner_models, &settings);
                if let Some(ref model) = requested_model {
                    if !allowed_models.iter().any(|allowed| allowed == model) {
                        return Ok(Err(ApiError::coded(
                            StatusCode::BAD_REQUEST,
                            CODE_MODEL_NOT_ALLOWED,
                            "model is not offered by the shared runner",
                        )));
                    }
                }

                let existing_profile =
                    load_agent_profile_in_tx(conn, workspace_id, agent_member_id).await?;
                let prev_instructions = existing_profile
                    .as_ref()
                    .map(|p| p.instructions.clone())
                    .unwrap_or_default();
                let prev_model = existing_profile
                    .as_ref()
                    .and_then(|p| p.model_pref.clone())
                    .unwrap_or(current_model);
                let next_instructions =
                    requested_instructions.unwrap_or_else(|| prev_instructions.clone());
                let next_model = requested_model.unwrap_or_else(|| prev_model.clone());
                let changed = next_instructions != prev_instructions || next_model != prev_model;

                if changed {
                    let spec = match validate_agent_profile(
                        &next_instructions,
                        Some(&next_model),
                        None,
                        &[],
                        None,
                    ) {
                        Ok(spec) => spec,
                        Err(invalid) => return Ok(Err(ApiError::bad_request(invalid.to_string()))),
                    };
                    if next_model != prev_model {
                        sqlx::query(
                            "UPDATE agent SET model = $3, updated_at = now() \
                              WHERE workspace_id = $1 AND member_id = $2",
                        )
                        .bind(workspace_id)
                        .bind(agent_member_id)
                        .bind(&next_model)
                        .execute(&mut *conn)
                        .await?;
                    }
                    upsert_agent_profile_in_tx(
                        conn,
                        workspace_id,
                        agent_member_id,
                        actor_member_id,
                        &spec,
                    )
                    .await?;
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_PROFILE_UPDATED)
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                SCHEMA_PROFILE,
                                json!({
                                    "agent_member_id": agent_member_id.to_string(),
                                    "model": next_model,
                                    "instructions_changed": next_instructions != prev_instructions,
                                    "model_changed": next_model != prev_model,
                                }),
                            ),
                    )
                    .await?;
                }

                let Some(dto) =
                    load_profile_dto_in_tx(conn, workspace_id, &record, allowed_models).await?
                else {
                    return Ok(Err(ApiError::not_found("shared runner profile not found")));
                };
                Ok(Ok(dto))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(SharedRunnerProfileResponse {
            schema: SCHEMA_PROFILE,
            created: None,
            profile: dto,
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::config::parse_shared_runner_profiles_enabled;

    fn facts(
        is_human: bool,
        is_active: bool,
        is_not_deleted: bool,
        role: Option<RegistrationCallerRole>,
    ) -> Option<MemberQualificationFacts> {
        Some(MemberQualificationFacts {
            is_human,
            is_active,
            is_not_deleted,
            role,
        })
    }

    #[test]
    fn r73_caller_gate_allows_only_active_workspace_owner_or_admin() {
        assert!(caller_can_manage_creators(facts(
            true,
            true,
            true,
            Some(RegistrationCallerRole::Owner)
        )));
        assert!(caller_can_manage_creators(facts(
            true,
            true,
            true,
            Some(RegistrationCallerRole::Admin)
        )));
        for denied in [
            None,
            facts(true, true, true, Some(RegistrationCallerRole::Member)),
            facts(true, true, true, Some(RegistrationCallerRole::Guest)),
            facts(false, true, true, Some(RegistrationCallerRole::Admin)),
            facts(true, false, true, Some(RegistrationCallerRole::Owner)),
            facts(true, true, false, Some(RegistrationCallerRole::Owner)),
            facts(true, true, true, None),
        ] {
            assert!(!caller_can_manage_creators(denied));
        }
    }

    #[test]
    fn r73_target_gate_allows_only_active_non_guest_humans() {
        for allowed_role in [
            RegistrationCallerRole::Owner,
            RegistrationCallerRole::Admin,
            RegistrationCallerRole::Member,
        ] {
            assert!(target_eligible_for_creator(facts(
                true,
                true,
                true,
                Some(allowed_role)
            )));
        }
        for denied in [
            None,
            facts(true, true, true, Some(RegistrationCallerRole::Guest)),
            facts(false, true, true, Some(RegistrationCallerRole::Member)),
            facts(true, false, true, Some(RegistrationCallerRole::Member)),
            facts(true, true, false, Some(RegistrationCallerRole::Member)),
            facts(true, true, true, None),
        ] {
            assert!(!target_eligible_for_creator(denied));
        }
    }

    #[test]
    fn shared_runner_profiles_switch_defaults_off_and_accepts_only_exact_true() {
        for off in [
            None,
            Some(""),
            Some("false"),
            Some("1"),
            Some("TRUE"),
            Some("yes"),
        ] {
            assert!(!parse_shared_runner_profiles_enabled(off));
        }
        assert!(parse_shared_runner_profiles_enabled(Some("true")));
        assert!(parse_shared_runner_profiles_enabled(Some(" true ")));
    }

    #[test]
    fn profile_creation_gate_requires_active_designation_and_active_non_guest_human() {
        assert!(caller_can_create_profile(
            facts(true, true, true, Some(RegistrationCallerRole::Member)),
            true
        ));
        assert!(caller_can_create_profile(
            facts(true, true, true, Some(RegistrationCallerRole::Admin)),
            true
        ));
        // Revoked / absent designation blocks even workspace owner/admin.
        assert!(!caller_can_create_profile(
            facts(true, true, true, Some(RegistrationCallerRole::Owner)),
            false
        ));
        // Guest, suspended, deleted, or agent blocked even if designation row exists.
        for bad in [
            None,
            facts(true, true, true, Some(RegistrationCallerRole::Guest)),
            facts(true, false, true, Some(RegistrationCallerRole::Member)),
            facts(true, true, false, Some(RegistrationCallerRole::Member)),
            facts(false, true, true, Some(RegistrationCallerRole::Member)),
        ] {
            assert!(!caller_can_create_profile(bad, true));
        }
    }

    #[test]
    fn profile_owner_gate_allows_only_active_non_guest_owner() {
        let owner = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);
        let active_member = facts(true, true, true, Some(RegistrationCallerRole::Member));
        let active_admin = facts(true, true, true, Some(RegistrationCallerRole::Admin));
        let guest = facts(true, true, true, Some(RegistrationCallerRole::Guest));
        let suspended = facts(true, false, true, Some(RegistrationCallerRole::Member));

        assert!(caller_owns_profile(active_member, owner, owner));
        assert!(!caller_owns_profile(active_admin, owner, other));
        assert!(!caller_owns_profile(active_member, owner, other));
        assert!(!caller_owns_profile(guest, owner, owner));
        assert!(!caller_owns_profile(suspended, owner, owner));
    }

    #[test]
    fn create_and_update_bodies_reject_proxy_owner_tools_or_endpoints() {
        for forbidden in [
            json!({
                "displayName": "My Helper",
                "handle": "my-helper",
                "instructions": "help me",
                "model": "gpt-5.6-luna",
                "ownerMemberId": Uuid::new_v4()
            }),
            json!({
                "displayName": "My Helper",
                "handle": "my-helper",
                "instructions": "help me",
                "model": "gpt-5.6-luna",
                "enabledTools": ["work.session.spawn"]
            }),
            json!({
                "displayName": "My Helper",
                "handle": "my-helper",
                "instructions": "help me",
                "model": "gpt-5.6-luna",
                "baseUrl": "https://evil.example/v1"
            }),
        ] {
            assert!(
                serde_json::from_value::<CreateSharedRunnerProfileRequest>(forbidden).is_err(),
                "deny_unknown_fields must reject proxy owner, tools, or custom endpoint"
            );
        }
        assert!(
            serde_json::from_value::<UpdateSharedRunnerProfileRequest>(json!({
                "instructions": "ok",
                "enabledTools": ["exec_code"]
            }))
            .is_err()
        );
    }
}
