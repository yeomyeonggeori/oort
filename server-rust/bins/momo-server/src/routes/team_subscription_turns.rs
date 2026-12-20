//! 팀 구독의 차례 관리자 설정 · 로그인 재연결 · 관리자 알림 (#7757, ADR-0228 D3 · 로9 구독 차례).
//!
//! ```text
//! GET  /v1/workspaces/{ws}/team-subscription-turns/policy
//! PUT  /v1/workspaces/{ws}/team-subscription-turns/policy
//! POST /v1/workspaces/{ws}/team-subscription-turns/logins/reconnect
//! GET  /v1/workspaces/{ws}/team-subscription-turns/notifications?limit=
//! ```
//!
//! ## Authorization & secret-hygiene invariants
//!
//! 1. **Full human app session + workspace admin (`owner` | `admin`) only.** Regular members,
//!    guests, agents, developer tokens, cross-workspace admins, and installation-operator-only
//!    callers are refused with 403 before any write.
//! 2. **Zero secrets, zero vault writes, zero amount reservations.** Every request body uses
//!    `deny_unknown_fields`; logins stay on the execution runtime and never enter oort storage.
//! 3. **Same-transaction atomicity.** Policy changes, login reconnects, and departure stops write
//!    their state, `audit_log`, and admin notifications in one tenant transaction.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::Utc;
use momo_agent::team_subscription::{
    is_valid_login_key, list_admin_notifications_in_tx,
    on_member_unavailable_for_team_subscriptions_in_tx, read_policy_in_tx,
    record_login_reconnected_in_tx, set_policy_in_tx, validate_policy_values,
    workspace_has_team_subscription_login_in_tx, TeamSubscriptionAdminNotice,
    TeamSubscriptionDepartureReason, TeamSubscriptionPolicyInvalid, TeamSubscriptionTurnCaps,
    TeamSubscriptionTurnPolicy, CANCEL_REASON_LOGIN_UNAVAILABLE,
    TEAM_SUBSCRIPTION_ADMIN_NOTIFIED_EVENT,
};
use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, Principal, WorkspaceRole,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, OutboxKind};
use momo_wire::payload::BroadcastPayload;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::AppState;

pub const POLICY_SCHEMA: &str = "momo.team_subscription_turn_policy.v0";
pub const RECONNECT_SCHEMA: &str = "momo.team_subscription_login_reconnect.v0";
pub const NOTIFICATIONS_SCHEMA: &str = "momo.team_subscription_admin_notifications.v0";
pub const POLICY_AUDIT_ACTION: &str = "team_subscription_turn_policy.updated";
pub const POLICY_AUDIT_SCHEMA: &str = "momo.team_subscription_turn_policy.audit.v1";
pub const RECONNECT_AUDIT_ACTION: &str = "team_subscription.login_reconnected";
pub const RECONNECT_AUDIT_SCHEMA: &str = "momo.team_subscription_login.audit.v1";
pub const OWNER_UNAVAILABLE_AUDIT_ACTION: &str = "team_subscription.login_owner_unavailable";

const ADMIN_SESSION_MSG: &str = "workspace admin full human app session required";

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct PutTeamSubscriptionTurnPolicyRequest {
    pub max_concurrent_per_requester: i32,
    pub max_hourly_per_requester: i32,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSubscriptionTurnPolicyDto {
    pub schema: &'static str,
    pub workspace_id: String,
    pub max_concurrent_per_requester: i32,
    pub max_hourly_per_requester: i32,
    pub ceiling_concurrent_per_requester: i32,
    pub ceiling_hourly_per_requester: i32,
    pub is_default: bool,
    pub updated_by: Option<String>,
    pub updated_at_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ReconnectTeamSubscriptionLoginRequest {
    pub login_key: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ReconnectTeamSubscriptionLoginResponse {
    pub schema: &'static str,
    pub workspace_id: String,
    pub login_key: String,
    pub status: String,
    pub owner_member_id: String,
    pub owner_source: String,
    pub generation: i64,
    pub reconnected_at_ms: Option<i64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TeamSubscriptionNotificationsQuery {
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSubscriptionAdminNotificationDto {
    pub id: String,
    pub login_key: String,
    pub departed_owner_member_id: String,
    pub reason: String,
    pub summary_line: String,
    pub created_at_ms: i64,
    pub read_at_ms: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamSubscriptionAdminNotificationListResponse {
    pub schema: &'static str,
    pub notifications: Vec<TeamSubscriptionAdminNotificationDto>,
}

fn require_admin_session(
    principal: &Principal,
    full: Option<&Extension<FullPersonSession>>,
    workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, ADMIN_SESSION_MSG)?;
    if full.is_none() {
        return Err(ApiError::forbidden(ADMIN_SESSION_MSG));
    }
    workspace_scope(workspace, principal)
}

fn require_workspace_admin_role(role: Option<WorkspaceRole>) -> Result<(), ApiError> {
    if role.is_some_and(WorkspaceRole::is_admin) {
        Ok(())
    } else {
        Err(ApiError::forbidden(ADMIN_SESSION_MSG))
    }
}

fn policy_dto(
    policy: &TeamSubscriptionTurnPolicy,
    caps: TeamSubscriptionTurnCaps,
) -> TeamSubscriptionTurnPolicyDto {
    let caps = caps.clamped();
    TeamSubscriptionTurnPolicyDto {
        schema: POLICY_SCHEMA,
        workspace_id: policy.workspace_id.to_string(),
        max_concurrent_per_requester: policy.max_concurrent_per_requester,
        max_hourly_per_requester: policy.max_hourly_per_requester,
        ceiling_concurrent_per_requester: caps.max_concurrent_ceiling,
        ceiling_hourly_per_requester: caps.max_hourly_ceiling,
        is_default: policy.is_default,
        updated_by: policy.updated_by.map(|id| id.to_string()),
        updated_at_ms: policy.updated_at.map(epoch_ms),
    }
}

fn invalid_policy_error(err: TeamSubscriptionPolicyInvalid) -> ApiError {
    match err {
        TeamSubscriptionPolicyInvalid::ConcurrentOutOfRange { ceiling } => ApiError::coded(
            StatusCode::BAD_REQUEST,
            "team_subscription_policy_out_of_range",
            format!("maxConcurrentPerRequester must be between 0 and {ceiling}"),
        ),
        TeamSubscriptionPolicyInvalid::HourlyOutOfRange { ceiling } => ApiError::coded(
            StatusCode::BAD_REQUEST,
            "team_subscription_policy_out_of_range",
            format!("maxHourlyPerRequester must be between 0 and {ceiling}"),
        ),
    }
}

/// `GET /v1/workspaces/{ws}/team-subscription-turns/policy`
pub async fn get_policy(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
) -> Result<Json<TeamSubscriptionTurnPolicyDto>, ApiError> {
    let workspace_id = require_admin_session(&principal, full.as_ref(), &workspace)?;
    let actor_id = principal.member_id;
    let caps = state.team_subscription_turn_caps;

    let outcome: DbRejectable<TeamSubscriptionTurnPolicy> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_id).await?;
                if let Err(err) = require_workspace_admin_role(role) {
                    return Ok(Err(err));
                }
                let policy = read_policy_in_tx(conn, workspace_id).await?;
                Ok(Ok(policy))
            })
        })
        .await;

    let policy = settle_db("team_subscription_turns.get_policy", outcome)?;
    Ok(Json(policy_dto(&policy, caps)))
}

/// `PUT /v1/workspaces/{ws}/team-subscription-turns/policy`
pub async fn put_policy(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Json(request): Json<PutTeamSubscriptionTurnPolicyRequest>,
) -> Result<Json<TeamSubscriptionTurnPolicyDto>, ApiError> {
    let workspace_id = require_admin_session(&principal, full.as_ref(), &workspace)?;
    let caps = state.team_subscription_turn_caps;
    let (max_concurrent, max_hourly) = validate_policy_values(
        request.max_concurrent_per_requester,
        request.max_hourly_per_requester,
        caps,
    )
    .map_err(invalid_policy_error)?;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<TeamSubscriptionTurnPolicy> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role_for_update(conn, workspace_id, actor_id).await?;
                if let Err(err) = require_workspace_admin_role(role) {
                    return Ok(Err(err));
                }
                let (before, after, changed) =
                    set_policy_in_tx(conn, workspace_id, actor_id, max_concurrent, max_hourly)
                        .await?;
                if changed {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, POLICY_AUDIT_ACTION)
                            .by(actor_id)
                            .target("workspace", workspace_id)
                            .via_token(via_token)
                            .with_schema(
                                POLICY_AUDIT_SCHEMA,
                                json!({
                                    "before_max_concurrent_per_requester": before.max_concurrent_per_requester,
                                    "before_max_hourly_per_requester": before.max_hourly_per_requester,
                                    "after_max_concurrent_per_requester": after.max_concurrent_per_requester,
                                    "after_max_hourly_per_requester": after.max_hourly_per_requester,
                                }),
                            ),
                    )
                    .await?;
                }
                Ok(Ok(after))
            })
        })
        .await;

    let policy = settle_db("team_subscription_turns.put_policy", outcome)?;
    Ok(Json(policy_dto(&policy, caps)))
}

/// `POST /v1/workspaces/{ws}/team-subscription-turns/logins/reconnect`
pub async fn reconnect_login(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Json(request): Json<ReconnectTeamSubscriptionLoginRequest>,
) -> Result<Json<ReconnectTeamSubscriptionLoginResponse>, ApiError> {
    let workspace_id = require_admin_session(&principal, full.as_ref(), &workspace)?;
    let login_key = request.login_key.trim().to_string();
    if !is_valid_login_key(&login_key) {
        return Err(ApiError::coded(
            StatusCode::BAD_REQUEST,
            "team_subscription_invalid_login_key",
            "invalid team subscription loginKey",
        ));
    }
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<ReconnectTeamSubscriptionLoginResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role_for_update(conn, workspace_id, actor_id).await?;
                if let Err(err) = require_workspace_admin_role(role) {
                    return Ok(Err(err));
                }
                if !workspace_has_team_subscription_login_in_tx(conn, workspace_id, &login_key)
                    .await?
                {
                    return Ok(Err(ApiError::coded(
                        StatusCode::NOT_FOUND,
                        "team_subscription_login_not_found",
                        "team subscription login not found in this workspace",
                    )));
                }
                let (previous_owner, state) = record_login_reconnected_in_tx(
                    conn,
                    workspace_id,
                    &login_key,
                    actor_id,
                    "admin_reconnect",
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, RECONNECT_AUDIT_ACTION)
                        .by(actor_id)
                        .target("workspace", workspace_id)
                        .via_token(via_token)
                        .with_schema(
                            RECONNECT_AUDIT_SCHEMA,
                            json!({
                                "login_key": state.login_key,
                                "previous_owner_member_id": previous_owner.map(|id| id.to_string()),
                                "new_owner_member_id": state.owner_member_id.to_string(),
                                "owner_source": state.owner_source,
                                "generation": state.generation,
                            }),
                        ),
                )
                .await?;
                Ok(Ok(ReconnectTeamSubscriptionLoginResponse {
                    schema: RECONNECT_SCHEMA,
                    workspace_id: state.workspace_id.to_string(),
                    login_key: state.login_key,
                    status: state.status,
                    owner_member_id: state.owner_member_id.to_string(),
                    owner_source: state.owner_source,
                    generation: state.generation,
                    reconnected_at_ms: state.reconnected_at.map(epoch_ms),
                }))
            })
        })
        .await;

    Ok(Json(settle_db(
        "team_subscription_turns.reconnect_login",
        outcome,
    )?))
}

/// `GET /v1/workspaces/{ws}/team-subscription-turns/notifications`
pub async fn list_notifications(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<TeamSubscriptionNotificationsQuery>,
) -> Result<Json<TeamSubscriptionAdminNotificationListResponse>, ApiError> {
    let workspace_id = require_admin_session(&principal, full.as_ref(), &workspace)?;
    let actor_id = principal.member_id;
    let limit = query.limit.unwrap_or(50);

    let outcome: DbRejectable<Vec<TeamSubscriptionAdminNotice>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let role = active_workspace_role(conn, workspace_id, actor_id).await?;
                if let Err(err) = require_workspace_admin_role(role) {
                    return Ok(Err(err));
                }
                let rows =
                    list_admin_notifications_in_tx(conn, workspace_id, actor_id, limit).await?;
                Ok(Ok(rows))
            })
        })
        .await;

    let rows = settle_db("team_subscription_turns.list_notifications", outcome)?;
    Ok(Json(TeamSubscriptionAdminNotificationListResponse {
        schema: NOTIFICATIONS_SCHEMA,
        notifications: rows
            .into_iter()
            .map(|row| TeamSubscriptionAdminNotificationDto {
                id: row.id.to_string(),
                login_key: row.login_key,
                departed_owner_member_id: row.departed_owner_member_id.to_string(),
                reason: row.reason,
                summary_line: row.summary_line,
                created_at_ms: epoch_ms(row.created_at),
                read_at_ms: row.read_at.map(epoch_ms),
            })
            .collect(),
    }))
}

/// Emit thin realtime broadcast frames on each notified admin's personal channel
/// (`user:read-state#<ADMIN>`). Carries IDs, `loginKey`, and `reason` only — zero secrets.
async fn emit_team_subscription_admin_notices_in_tx(
    conn: &mut PgConnection,
    notices: &[TeamSubscriptionAdminNotice],
) -> Result<(), DbError> {
    let now_ms = Utc::now().timestamp_millis();
    for notice in notices {
        let channel = read_state_channel(notice.recipient_member_id);
        let data: Value = json!({
            "type": TEAM_SUBSCRIPTION_ADMIN_NOTIFIED_EVENT,
            "v": 1,
            "ts": now_ms,
            "payload": {
                "workspace_id": notice.workspace_id.to_string(),
                "notification_id": notice.id.to_string(),
                "login_key": notice.login_key,
                "departed_owner_member_id": notice.departed_owner_member_id.to_string(),
                "reason": notice.reason,
            },
        });
        let envelope = BroadcastPayload {
            idempotency_key: Some(format!("{channel}:team_subscription_notice:{}", notice.id)),
            channel,
            data,
            version: None,
        };
        let payload =
            serde_json::to_value(envelope).expect("team subscription admin notice serializes");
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
    }
    Ok(())
}

/// Shared hook called inside the same transaction as member leave, remove, or suspend.
/// Stops every team subscription login owned by `departed_member_id`, retires waiting turns/jobs,
/// writes one audit entry per affected login, and notifies all active workspace admins.
pub(crate) async fn handle_member_unavailable_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    departed_member_id: Uuid,
    actor_member_id: Uuid,
    via_token: Option<Uuid>,
    reason: TeamSubscriptionDepartureReason,
) -> Result<(), DbError> {
    let outcome = on_member_unavailable_for_team_subscriptions_in_tx(
        conn,
        workspace_id,
        departed_member_id,
        reason,
    )
    .await?;
    if outcome.stopped_login_keys.is_empty() {
        return Ok(());
    }
    let cancel_err = json!({
        "code": CANCEL_REASON_LOGIN_UNAVAILABLE,
        "reason": "team subscription login owner became unavailable",
    });
    for run_id in &outcome.cancelled_run_ids {
        let _ = momo_agent::cancel_run_in_tx(conn, workspace_id, *run_id, &cancel_err).await?;
        let _ = momo_outbox::retire_pending_agent_jobs_for_run_in_tx(conn, workspace_id, *run_id)
            .await
            .map_err(DbError::from)?;
        momo_messaging::status_reaction::on_run_terminal_in_tx(conn, workspace_id, *run_id).await?;
    }
    for login_key in &outcome.stopped_login_keys {
        write_audit(
            conn,
            &AuditEntry::new(workspace_id, OWNER_UNAVAILABLE_AUDIT_ACTION)
                .by(actor_member_id)
                .about(departed_member_id)
                .target("workspace", workspace_id)
                .via_token(via_token)
                .with_schema(
                    RECONNECT_AUDIT_SCHEMA,
                    json!({
                        "login_key": login_key,
                        "departed_owner_member_id": departed_member_id.to_string(),
                        "reason": reason.as_str(),
                        "notified_admin_count": outcome
                            .notices
                            .iter()
                            .filter(|n| &n.login_key == login_key)
                            .count(),
                    }),
                ),
        )
        .await?;
    }
    emit_team_subscription_admin_notices_in_tx(conn, &outcome.notices).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn put_policy_request_rejects_unknown_fields_and_missing_fields() {
        assert!(
            serde_json::from_str::<PutTeamSubscriptionTurnPolicyRequest>(
                r#"{"maxConcurrentPerRequester":2,"maxHourlyPerRequester":30}"#
            )
            .is_ok()
        );
        assert!(
            serde_json::from_str::<PutTeamSubscriptionTurnPolicyRequest>(
                r#"{"maxConcurrentPerRequester":2}"#
            )
            .is_err()
        );
        assert!(
            serde_json::from_str::<PutTeamSubscriptionTurnPolicyRequest>(
                r#"{"maxConcurrentPerRequester":2,"maxHourlyPerRequester":30,"extra":1}"#
            )
            .is_err()
        );
    }

    #[test]
    fn reconnect_request_rejects_any_credential_or_unknown_field() {
        assert!(
            serde_json::from_str::<ReconnectTeamSubscriptionLoginRequest>(
                r#"{"loginKey":"operator_env:openai-codex"}"#
            )
            .is_ok()
        );
        assert!(
            serde_json::from_str::<ReconnectTeamSubscriptionLoginRequest>(
                r#"{"loginKey":"operator_env:openai-codex","credential":"nope"}"#
            )
            .is_err()
        );
    }

    #[test]
    fn admin_role_gate_accepts_owner_and_admin_only() {
        assert!(require_workspace_admin_role(Some(WorkspaceRole::Owner)).is_ok());
        assert!(require_workspace_admin_role(Some(WorkspaceRole::Admin)).is_ok());
        assert!(require_workspace_admin_role(Some(WorkspaceRole::Member)).is_err());
        assert!(require_workspace_admin_role(Some(WorkspaceRole::Guest)).is_err());
        assert!(require_workspace_admin_role(None).is_err());
    }
}
