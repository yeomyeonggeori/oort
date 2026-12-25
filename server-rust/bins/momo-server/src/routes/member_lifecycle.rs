//! ADR-0128 D2/D3 — workspace/channel role, suspend, remove, bans, channel leave.
//!
//! Swift `MemberLifecycleRoutes`. Authorization is judged in
//! `momo_settings::membership_lifecycle` inside the tenant transaction; this
//! file maps those outcomes onto Swift's HTTP sentences.

use crate::session_end::end_member_sessions_in_tx;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, Principal, WorkspaceRole,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_db::{DbError, PgConnection};
use momo_messaging::{post_group_dm_member_left_in_tx, RevocationCause};
use momo_settings::{
    change_channel_role_in_tx, change_workspace_role_in_tx, create_workspace_ban_in_tx,
    delete_workspace_ban_in_tx, leave_channel_in_tx, list_workspace_bans_in_tx,
    normalize_ban_identity, remove_workspace_member_in_tx, set_member_status_in_tx, BanRecord,
    ChannelLeaveApplied, MembershipLifecycleError, StatusTransition,
};
use uuid::Uuid;

use crate::dto::{
    ChangeMembershipRoleRequest, ChannelLeaveResponse, CreateWorkspaceBanRequest,
    MembershipLifecycleResponse, MembershipRoleResponse, RemoveWorkspaceMemberRequest,
    WorkspaceBanDto, WorkspaceBanListResponse, WorkspaceBanResponse,
};
use crate::error::ApiError;
use crate::routes::agent_owner_notifications::{
    record_personal_agent_owner_notification_in_tx, resolve_owner_notification_target_in_tx,
    OwnerNoticeAction,
};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::routes::work_item_handoffs::{
    ensure_no_admin_notices_after_manager_loss_in_tx, settle_work_item_db,
};
use crate::AppState;

fn lifecycle_http(error: MembershipLifecycleError) -> ApiError {
    let message = error.as_swift_message();
    match error {
        MembershipLifecycleError::MemberNotFound
        | MembershipLifecycleError::ChannelMembershipNotFound
        | MembershipLifecycleError::BanNotFound => ApiError::not_found(message),
        MembershipLifecycleError::LastOwner
        | MembershipLifecycleError::StatusMustBe(_)
        | MembershipLifecycleError::BanExists => ApiError::new(StatusCode::CONFLICT, message),
        MembershipLifecycleError::InvalidEmail
        | MembershipLifecycleError::InvalidHandle
        | MembershipLifecycleError::EmailOrHandleRequired => ApiError::bad_request(message),
        MembershipLifecycleError::InvalidStoredRole => {
            ApiError::internal("membership_lifecycle.stored_role", message)
        }
        MembershipLifecycleError::AgentRoleImmutable
        | MembershipLifecycleError::OwnerDisabledCannotAdminReinstate => {
            ApiError::forbidden(message)
        }
        _ => ApiError::forbidden(message),
    }
}

fn parse_role(raw: &str) -> Result<WorkspaceRole, ApiError> {
    WorkspaceRole::parse(raw)
        .ok_or_else(|| ApiError::bad_request("role must be owner, admin, member, or guest"))
}

fn ban_dto(ban: BanRecord) -> WorkspaceBanDto {
    WorkspaceBanDto {
        id: ban.id.to_string(),
        email: ban.email,
        handle: ban.handle,
        created_by: ban.created_by.to_string(),
        reason: ban.reason,
        created_at_ms: ban.created_at_ms,
    }
}

/// `PATCH /v1/workspaces/{ws}/members/{member}/role`
pub async fn change_workspace_role(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, member)): Path<(String, String)>,
    Json(request): Json<ChangeMembershipRoleRequest>,
) -> Result<Json<MembershipRoleResponse>, ApiError> {
    require_human(&principal, "membership management requires a human member")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let target_id = path_uuid(&member, "invalid member id")?;
    let requested = parse_role(&request.role)?;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;

    let outcome: DbRejectable<MembershipRoleResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match change_workspace_role_in_tx(
                    conn,
                    workspace_id,
                    actor_id,
                    target_id,
                    requested,
                )
                .await?
                {
                    Ok(applied) => {
                        // ADR-0236 D8 (#8191): what a new guest's tools hold is let go of.
                        if applied.old_role != WorkspaceRole::Guest
                            && applied.new_role == WorkspaceRole::Guest
                        {
                            super::work_item_take::let_go_for_member_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                            )
                            .await?;
                        }
                        let event_id = write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "role.changed")
                                .by(actor_id)
                                .about(target_id)
                                .target("workspace_membership", applied.membership_id)
                                .via_token(via_token)
                                .with_schema(
                                    "momo.membership.role_changed.v1",
                                    serde_json::json!({
                                        "scope": "workspace",
                                        "old": applied.old_role.as_db_label(),
                                        "new": applied.new_role.as_db_label(),
                                    }),
                                ),
                        )
                        .await?;
                        // #6564 Acceptance #2: if the target lost workspace admin or became a guest
                        // (which also revokes channel-admin eligibility under R62), post the
                        // single no-admin channel notice for any pending handoff channel left with
                        // 0 eligible managers.
                        // ADR-0162 증보 13 PX1 (#6760): an owner made a guest — their own external
                        // connections stop in this same transaction.
                        if applied.old_role != WorkspaceRole::Guest
                            && applied.new_role == WorkspaceRole::Guest
                        {
                            super::hosted_agent_connections::retire_departed_owner_connections_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                actor_id,
                                via_token,
                                super::hosted_agent_connections::OwnerDeparture::MadeGuest,
                            )
                            .await?;
                            super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                                conn,
                                workspace_id,
                                None,
                                target_id,
                                momo_webhook::AssigneePauseReason::ConvertedToGuest,
                                actor_id,
                                via_token,
                            )
                            .await?;
                        }
                        if applied.old_role.is_admin() && !applied.new_role.is_admin() {
                            momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                None,
                            )
                            .await?;
                            // ADR-0162 증보 18 IV4: only a workspace admin's approval stands behind
                            // an invite.
                            super::agent_invites::close_invites_of_departed_inviter_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                None,
                            )
                            .await?;
                        }
                        // ADR-0243 D3: for every change of role, not only one that takes the admin
                        // role away. An owner made an admin may still bring members in and no
                        // longer an admin, and a person who is given a role back gets no invite
                        // back with it.
                        super::invites::end_invites_beyond_standing_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            Some(applied.old_role),
                            Some(applied.new_role),
                            super::invites::StandingChange::RoleChanged,
                            actor_id,
                            via_token,
                        )
                        .await?;
                        let lost_manager_standing = (applied.old_role.is_admin()
                            && !applied.new_role.is_admin())
                            || (applied.old_role != WorkspaceRole::Guest
                                && applied.new_role == WorkspaceRole::Guest);
                        if lost_manager_standing {
                            ensure_no_admin_notices_after_manager_loss_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                event_id,
                                None,
                                handoff_notifications_enabled,
                            )
                            .await?;
                        }
                        Ok(Ok(MembershipRoleResponse {
                            member_id: target_id.to_string(),
                            scope: "workspace".to_string(),
                            role: applied.new_role.as_db_label().to_string(),
                        }))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    Ok(Json(settle_work_item_db(
        "membership.change_workspace_role",
        outcome,
    )?))
}

/// `PATCH /v1/workspaces/{ws}/channels/{ch}/members/{member}/role`
pub async fn change_channel_role(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel, member)): Path<(String, String, String)>,
    Json(request): Json<ChangeMembershipRoleRequest>,
) -> Result<Json<MembershipRoleResponse>, ApiError> {
    require_human(&principal, "membership management requires a human member")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let target_id = path_uuid(&member, "invalid member id")?;
    let requested = parse_role(&request.role)?;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;

    let outcome: DbRejectable<MembershipRoleResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match change_channel_role_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    actor_id,
                    target_id,
                    requested,
                )
                .await?
                {
                    Ok(applied) => {
                        let event_id = write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "role.changed")
                                .by(actor_id)
                                .about(target_id)
                                .target("membership", applied.membership_id)
                                .via_token(via_token)
                                .with_schema(
                                    "momo.membership.role_changed.v1",
                                    serde_json::json!({
                                        "scope": "channel",
                                        "channel_id": applied.channel_id.to_string(),
                                        "old": applied.old_role.as_db_label(),
                                        "new": applied.new_role.as_db_label(),
                                    }),
                                ),
                        )
                        .await?;
                        // #7760 (ADR-0235 D2 · D9): converting a channel assignee to guest pauses
                        // signal automation immediately and notifies channel workspace admins.
                        if applied.old_role != WorkspaceRole::Guest
                            && applied.new_role == WorkspaceRole::Guest
                        {
                            super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                                conn,
                                workspace_id,
                                Some(channel_id),
                                target_id,
                                momo_webhook::AssigneePauseReason::ConvertedToGuest,
                                actor_id,
                                via_token,
                            )
                            .await?;
                        }
                        // #6564 Acceptance #2: if a notified channel manager is demoted and leaves
                        // 0 eligible managers in `channel_id`, post the single no-admin notice.
                        if applied.old_role.is_admin() && !applied.new_role.is_admin() {
                            ensure_no_admin_notices_after_manager_loss_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                event_id,
                                Some(channel_id),
                                handoff_notifications_enabled,
                            )
                            .await?;
                        }
                        Ok(Ok(MembershipRoleResponse {
                            member_id: target_id.to_string(),
                            scope: "channel".to_string(),
                            role: applied.new_role.as_db_label().to_string(),
                        }))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    Ok(Json(settle_work_item_db(
        "membership.change_channel_role",
        outcome,
    )?))
}

/// `POST /v1/workspaces/{ws}/members/{member}/suspend`
pub async fn suspend(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<Json<MembershipLifecycleResponse>, ApiError> {
    set_status(
        state,
        principal,
        workspace,
        member,
        StatusTransition::Suspend,
    )
    .await
}

/// `POST /v1/workspaces/{ws}/members/{member}/reinstate`
pub async fn reinstate(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, member)): Path<(String, String)>,
) -> Result<Json<MembershipLifecycleResponse>, ApiError> {
    set_status(
        state,
        principal,
        workspace,
        member,
        StatusTransition::Reinstate,
    )
    .await
}

async fn set_status(
    state: AppState,
    principal: Principal,
    workspace: String,
    member: String,
    transition: StatusTransition,
) -> Result<Json<MembershipLifecycleResponse>, ApiError> {
    require_human(&principal, "membership management requires a human member")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let target_id = path_uuid(&member, "invalid member id")?;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let message_refs_enabled = state.message_refs_enabled;
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;

    let outcome: DbRejectable<MembershipLifecycleResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // #4636: a caller who may not do this is refused before the lock exists for them.
                // The change below decides again under it.
                if let Err(error) = momo_settings::precheck_member_status_change_in_tx(
                    conn,
                    workspace_id,
                    actor_id,
                )
                .await?
                {
                    return Ok(Err(lifecycle_http(error)));
                }
                // ADR-0162 증보 18 IV4: when the target is an invited agent, its connection and
                // invite are locked before its `member` row. The membership lock comes first, as
                // the change itself takes it (the same lock again is a no-op).
                momo_settings::lock_membership_mutation(conn, workspace_id).await?;
                let agent_invites = super::agent_invites::lock_invites_of_party_in_tx(
                    conn,
                    workspace_id,
                    momo_auth::AgentInviteParty::Agent(target_id),
                )
                .await?;
                match set_member_status_in_tx(conn, workspace_id, actor_id, target_id, transition)
                    .await?
                {
                    Ok(applied) => {
                        // ADR-0243 D3: a suspended member has no standing, so on one side of either
                        // transition there is no invite they could make. Both end them all.
                        super::invites::end_invites_beyond_standing_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            None,
                            None,
                            match transition {
                                StatusTransition::Suspend => {
                                    super::invites::StandingChange::Suspended
                                }
                                StatusTransition::Reinstate => {
                                    super::invites::StandingChange::Reinstated
                                }
                            },
                            actor_id,
                            via_token,
                        )
                        .await?;
                        // Suspension revokes every token of the member; the
                        // phones registered under those sessions must not come
                        // back to life on reinstatement (#2677).
                        if transition == StatusTransition::Suspend {
                            super::agent_invites::close_locked_invites_in_tx(
                                conn,
                                &agent_invites,
                                momo_auth::AgentInviteClosedReason::AgentNotEligible,
                            )
                            .await?;
                            super::agent_invites::close_invites_of_departed_inviter_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                None,
                            )
                            .await?;
                            // ADR-0236 D8 (#8191): what their tools hold is let go of, and stays so when
                            // they are reinstated.
                            super::work_item_take::let_go_for_member_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                            )
                            .await?;
                            super::agent_runs::cancel_agent_runs_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                None,
                                actor_id,
                                message_refs_enabled,
                            )
                            .await?;
                            end_member_sessions_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                RevocationCause::Suspended,
                            )
                            .await?;
                            // ADR-0162 증보 13 PX1 (#6760): a suspended owner's own external
                            // connections stop in this same transaction; reinstating does not
                            // bring them back.
                            super::hosted_agent_connections::retire_departed_owner_connections_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                actor_id,
                                via_token,
                                super::hosted_agent_connections::OwnerDeparture::Suspended,
                            )
                            .await?;
                            // ADR-0228 D3 (#7757): suspending a team subscription login steward
                            // stops waiting & new runs and notifies workspace admins in this tx.
                            super::team_subscription_turns::handle_member_unavailable_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                actor_id,
                                via_token,
                                momo_agent::team_subscription::TeamSubscriptionDepartureReason::OwnerSuspended,
                            )
                            .await?;
                            super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                                conn,
                                workspace_id,
                                None,
                                target_id,
                                momo_webhook::AssigneePauseReason::Suspended,
                                actor_id,
                                via_token,
                            )
                            .await?;
                        }
                        let notice_target = if transition == StatusTransition::Suspend {
                            Some(
                                resolve_owner_notification_target_in_tx(
                                    conn,
                                    workspace_id,
                                    target_id,
                                    actor_id,
                                )
                                .await?,
                            )
                        } else {
                            None
                        };
                        let mut detail = serde_json::json!({
                            "old": applied.old_status,
                            "new": applied.new_status,
                            "tokens_revoked": applied.revoked.total.to_string(),
                            "agent_credentials_revoked":
                                applied.revoked.agent_bearers.to_string(),
                            "credentials_restored": "false",
                        });
                        if let Some(extra) = notice_target
                            .as_ref()
                            .and_then(|target| target.audit_fields())
                        {
                            if let (Some(dst), Some(src)) =
                                (detail.as_object_mut(), extra.as_object())
                            {
                                for (key, value) in src {
                                    dst.insert(key.clone(), value.clone());
                                }
                            }
                        }
                        let audit_log_id = write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, transition.action())
                                .by(actor_id)
                                .about(target_id)
                                .target("member", target_id)
                                .via_token(via_token)
                                .with_schema("momo.membership.status.v1", detail),
                        )
                        .await?;
                        if let Some(target) = &notice_target {
                            record_personal_agent_owner_notification_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                actor_id,
                                OwnerNoticeAction::Suspended,
                                audit_log_id,
                                target,
                            )
                            .await?;
                        }
                        if transition == StatusTransition::Suspend {
                            momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                None,
                            )
                            .await?;
                            ensure_no_admin_notices_after_manager_loss_in_tx(
                                conn,
                                workspace_id,
                                target_id,
                                audit_log_id,
                                None,
                                handoff_notifications_enabled,
                            )
                            .await?;
                        }
                        Ok(Ok(MembershipLifecycleResponse {
                            member_id: target_id.to_string(),
                            status: applied.new_status,
                        }))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    Ok(Json(settle_work_item_db("membership.set_status", outcome)?))
}

/// `DELETE /v1/workspaces/{ws}/members/{member}`
pub async fn remove(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, member)): Path<(String, String)>,
    request: Option<Json<RemoveWorkspaceMemberRequest>>,
) -> Result<Json<MembershipLifecycleResponse>, ApiError> {
    require_human(&principal, "membership management requires a human member")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let target_id = path_uuid(&member, "invalid member id")?;
    let body = request.map(|Json(body)| body).unwrap_or_default();
    let ban = body.ban;
    let reason = body.reason;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let message_refs_enabled = state.message_refs_enabled;
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;

    let outcome: DbRejectable<MembershipLifecycleResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // #4636, then ADR-0162 증보 18 IV4: as in `set_status`. An owner removing their own
                // personal agent passes here (#6651 R05).
                if let Err(error) = momo_settings::precheck_member_removal_in_tx(
                    conn,
                    workspace_id,
                    actor_id,
                    target_id,
                    ban,
                )
                .await?
                {
                    return Ok(Err(lifecycle_http(error)));
                }
                momo_settings::lock_membership_mutation(conn, workspace_id).await?;
                let agent_invites = super::agent_invites::lock_invites_of_party_in_tx(
                    conn,
                    workspace_id,
                    momo_auth::AgentInviteParty::Agent(target_id),
                )
                .await?;
                match remove_workspace_member_in_tx(
                    conn,
                    workspace_id,
                    actor_id,
                    target_id,
                    ban,
                    reason.as_deref(),
                )
                .await?
                {
                    Ok(applied) => {
                        super::agent_invites::close_locked_invites_in_tx(
                            conn,
                            &agent_invites,
                            momo_auth::AgentInviteClosedReason::AgentNotEligible,
                        )
                        .await?;
                        super::agent_invites::close_invites_of_departed_inviter_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            None,
                        )
                        .await?;
                        // ADR-0243 D3: and the invites they made for people.
                        super::invites::end_invites_beyond_standing_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            None,
                            None,
                            super::invites::StandingChange::Removed,
                            actor_id,
                            via_token,
                        )
                        .await?;
                        // ADR-0236 D8 (#8191): what their tools hold is let go of.
                        super::work_item_take::let_go_for_member_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                        )
                        .await?;
                        super::agent_runs::cancel_agent_runs_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            None,
                            actor_id,
                            message_refs_enabled,
                        )
                        .await?;
                        // Removal revokes every token of the member, and with
                        // them every push registration (#2677) and device key (#3022).
                        end_member_sessions_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            RevocationCause::Removed,
                        )
                        .await?;
                        // ADR-0162 증보 13 PX1 (#6760): a removed owner's own external
                        // connections stop in this same transaction.
                        super::hosted_agent_connections::retire_departed_owner_connections_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            actor_id,
                            via_token,
                            super::hosted_agent_connections::OwnerDeparture::Removed,
                        )
                        .await?;
                        // ADR-0228 D3 (#7757): removing a team subscription login steward stops
                        // waiting & new runs and notifies workspace admins in this transaction.
                        super::team_subscription_turns::handle_member_unavailable_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            actor_id,
                            via_token,
                            momo_agent::team_subscription::TeamSubscriptionDepartureReason::OwnerRemoved,
                        )
                        .await?;
                        super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                            conn,
                            workspace_id,
                            None,
                            target_id,
                            momo_webhook::AssigneePauseReason::WorkspaceLeft,
                            actor_id,
                            via_token,
                        )
                        .await?;
                        // ADR-0208 D14 point 3: someone who is no longer here has nobody to
                        // re-read a held schedule, so what they armed is cancelled (the body
                        // erased), not held. `momo-settings` cannot depend on `momo-messaging`,
                        // so this sits in the route layer beside the session end.
                        momo_messaging::cancel_member_schedules_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            RevocationCause::Removed,
                        )
                        .await?;
                        let notice_target = resolve_owner_notification_target_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            actor_id,
                        )
                        .await?;
                        let mut detail = serde_json::json!({
                            "old": applied.old_status,
                            "new": "deleted",
                            "ban": if applied.banned { "true" } else { "false" },
                            "tokens_revoked": applied.revoked.total.to_string(),
                            "agent_credentials_revoked":
                                applied.revoked.agent_bearers.to_string(),
                        });
                        if let Some(extra) = notice_target.audit_fields() {
                            if let (Some(dst), Some(src)) =
                                (detail.as_object_mut(), extra.as_object())
                            {
                                for (key, value) in src {
                                    dst.insert(key.clone(), value.clone());
                                }
                            }
                        }
                        let departure_id = write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "member.removed")
                                .by(actor_id)
                                .about(target_id)
                                .target("member", target_id)
                                .via_token(via_token)
                                .with_schema("momo.membership.removed.v1", detail),
                        )
                        .await?;
                        record_personal_agent_owner_notification_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            actor_id,
                            OwnerNoticeAction::Removed,
                            departure_id,
                            &notice_target,
                        )
                        .await?;
                        momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            None,
                        )
                        .await?;
                        // ADR-0222 증보 F1 · ADR-0229 R62 (#6499): record one pending handoff per
                        // open work item still assigned to the removed member and notify each home
                        // channel's eligible managers (or post one title-free line if none).
                        // Ships off by default. Channel leave, suspend, and guest demotion do not
                        // call this.
                        super::work_item_handoffs::record_departure_handoffs_in_tx(
                            conn,
                            workspace_id,
                            target_id,
                            departure_id,
                            super::work_item_handoffs::DepartureKind::WorkspaceRemoved,
                            handoff_notifications_enabled,
                        )
                        .await?;
                        Ok(Ok(MembershipLifecycleResponse {
                            member_id: target_id.to_string(),
                            status: "deleted".to_string(),
                        }))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    Ok(Json(settle_work_item_db("membership.remove", outcome)?))
}

/// `POST /v1/workspaces/{ws}/bans`
pub async fn create_ban(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
    Json(request): Json<CreateWorkspaceBanRequest>,
) -> Result<Response, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let (email, handle) =
        normalize_ban_identity(request.email.as_deref(), request.handle.as_deref())
            .map_err(lifecycle_http)?;
    let reason = request.reason;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<BanRecord> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match create_workspace_ban_in_tx(
                    conn,
                    workspace_id,
                    actor_id,
                    email.as_deref(),
                    handle.as_deref(),
                    reason.as_deref(),
                )
                .await?
                {
                    Ok(ban) => {
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "ban.created")
                                .by(actor_id)
                                .about_optional(None)
                                .target("workspace_ban", ban.id)
                                .via_token(via_token)
                                .with_schema(
                                    "momo.membership.ban.v1",
                                    serde_json::json!({
                                        "email": ban.email.clone().unwrap_or_default(),
                                        "handle": ban.handle.clone().unwrap_or_default(),
                                        "reason": ban.reason.clone().unwrap_or_default(),
                                    }),
                                ),
                        )
                        .await?;
                        Ok(Ok(ban))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    let ban = settle_db("membership.create_ban", outcome)?;
    Ok((
        StatusCode::CREATED,
        Json(WorkspaceBanResponse { ban: ban_dto(ban) }),
    )
        .into_response())
}

/// `GET /v1/workspaces/{ws}/bans`
pub async fn list_bans(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path(workspace): Path<String>,
) -> Result<Json<WorkspaceBanListResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor_id = principal.member_id;

    let outcome: DbRejectable<Vec<BanRecord>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match list_workspace_bans_in_tx(conn, workspace_id, actor_id).await? {
                    Ok(bans) => Ok(Ok(bans)),
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    let bans = settle_db("membership.list_bans", outcome)?;
    Ok(Json(WorkspaceBanListResponse {
        bans: bans.into_iter().map(ban_dto).collect(),
    }))
}

/// `DELETE /v1/workspaces/{ws}/bans/{ban}`
pub async fn delete_ban(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, ban)): Path<(String, String)>,
) -> Result<Json<WorkspaceBanResponse>, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let ban_id = path_uuid(&ban, "invalid ban id")?;
    let actor_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);

    let outcome: DbRejectable<BanRecord> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                match delete_workspace_ban_in_tx(conn, workspace_id, actor_id, ban_id).await? {
                    Ok(ban) => {
                        write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "ban.deleted")
                                .by(actor_id)
                                .about_optional(None)
                                .target("workspace_ban", ban_id)
                                .via_token(via_token)
                                .with_schema(
                                    "momo.membership.ban.v1",
                                    serde_json::json!({
                                        "email": ban.email.clone().unwrap_or_default(),
                                        "handle": ban.handle.clone().unwrap_or_default(),
                                    }),
                                ),
                        )
                        .await?;
                        Ok(Ok(ban))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    let ban = settle_db("membership.delete_ban", outcome)?;
    Ok(Json(WorkspaceBanResponse { ban: ban_dto(ban) }))
}

/// Unlocked preflight before taking any row or advisory lock on `DELETE …/channels/{ch}/members/me`.
///
/// Returns `Ok(true)` for a group DM (`kind = 'dm' AND dm_is_group(c)`), `Ok(false)` for a
/// public/private channel (handled by [`leave_channel_in_tx`]), and `Err(...)` for inactive
/// workspace members, missing/departed/archived memberships, or 1:1 DMs.
async fn preflight_group_dm_leave_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
) -> Result<Result<bool, MembershipLifecycleError>, DbError> {
    if active_workspace_role(conn, workspace_id, member_id)
        .await?
        .is_none()
    {
        return Ok(Err(MembershipLifecycleError::NotActiveMember));
    }
    let preflight: Option<(String, bool)> = sqlx::query_as(
        "SELECT c.kind::text, \
                (c.kind = 'dm' AND public.dm_is_group(c)) AS is_group_dm \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
            AND c.archived_at IS NULL",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((kind, is_group_dm)) = preflight else {
        return Ok(Err(MembershipLifecycleError::ChannelMembershipNotFound));
    };
    if kind == "dm" {
        if !is_group_dm {
            return Ok(Err(MembershipLifecycleError::DirectMessageLeaveForbidden));
        }
        return Ok(Ok(true));
    }
    Ok(Ok(false))
}

/// Pure archive decision for a group DM leave (ADR-0221 D8 · D9 ⑤): archive when
/// no active human participant remains, OR when the creator leaves an empty room
/// (`channel_seq.last_readable_seq == 0`) that no other participant has ever seen.
fn group_dm_leave_should_archive(
    has_remaining_active_human: bool,
    last_readable_seq: i64,
    created_by: Option<Uuid>,
    leaving_member_id: Uuid,
) -> bool {
    !has_remaining_active_human || (last_readable_seq == 0 && created_by == Some(leaving_member_id))
}

/// Group DM leave inside one tenant transaction (ADR-0221 D9 · D10 · D12, ADR-0128 D4).
///
/// Lock order is load-bearing and must never be reversed:
/// 1. Pending `dm_agent_admission` `approval` cards (`ORDER BY a.id FOR UPDATE OF a`) — matches
///    `routes/approvals.rs` → `dm_agents::vote_in_tx`, preventing leave-vs-vote deadlocks.
/// 2. `channel_seq` (`FOR UPDATE OF cs`) — matches send, agent admission, rename, and the D4
///    member-cap trigger, preventing leave-vs-send (including hosted agents) deadlocks and
///    serializing concurrent last-two-human departures so archival runs once.
/// 3. Caller's `membership` (`FOR UPDATE OF ms`) and `channel` (`FOR NO KEY UPDATE OF c`),
///    then active workspace role (`FOR UPDATE OF wm FOR NO KEY UPDATE OF m`).
///
/// Within the same transaction:
/// ① mark `membership.left_at = now()` and queue the release of the caller's open subscriptions;
/// ② cancel every pending agent admission request in the room (cards `cancelled`, admission
///    `revoked_at`, held run cancelled);
/// ③ write the `member_left` system line (`DM_SYSTEM_KIND_MEMBER_LEFT`, 0 DM push rows);
/// ④ delete the caller's own `dm_closure` row;
/// ⑤ if no active human remains (or the creator is leaving an empty `last_readable_seq = 0`
///    room), end every seated agent's seat via the ADR-0217 removal helper and archive the
///    channel. `channel.dm_key` (`group:` / `admitted:`) is never modified.
async fn leave_group_dm_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    member_id: Uuid,
    message_refs_enabled: bool,
) -> Result<Result<ChannelLeaveApplied, MembershipLifecycleError>, DbError> {
    // 1. Lock pending admission cards before `channel_seq` (vote lock order).
    super::dm_agents::lock_pending_admission_cards_in_tx(conn, workspace_id, channel_id).await?;

    // 2. Lock `channel_seq` BEFORE `membership` and `channel` (send/admission lock order).
    let last_readable_seq: Option<i64> = sqlx::query_scalar(
        "SELECT cs.last_readable_seq \
           FROM channel_seq cs \
           JOIN channel c \
             ON c.id = cs.channel_id \
            AND c.workspace_id = cs.workspace_id \
          WHERE c.workspace_id = $1 \
            AND c.id = $2 \
            AND c.kind = 'dm' \
            AND c.archived_at IS NULL \
          FOR UPDATE OF cs",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(last_readable_seq) = last_readable_seq else {
        return Ok(Err(MembershipLifecycleError::ChannelMembershipNotFound));
    };

    // 3. Lock membership + channel and re-verify under the room lock.
    let row = sqlx::query(
        "SELECT ms.id, c.kind::text AS kind, c.created_by, public.dm_is_group(c) AS is_group \
           FROM membership ms \
           JOIN channel c \
             ON c.id = ms.channel_id \
            AND c.workspace_id = ms.workspace_id \
          WHERE ms.workspace_id = $1 \
            AND ms.channel_id = $2 \
            AND ms.member_id = $3 \
            AND ms.left_at IS NULL \
            AND c.archived_at IS NULL \
          FOR UPDATE OF ms \
          FOR NO KEY UPDATE OF c",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if active_workspace_role_for_update(conn, workspace_id, member_id)
        .await?
        .is_none()
    {
        return Ok(Err(MembershipLifecycleError::NotActiveMember));
    }
    let Some(row) = row else {
        return Ok(Err(MembershipLifecycleError::ChannelMembershipNotFound));
    };
    let membership_id: Uuid = row.try_get("id")?;
    let kind: String = row.try_get("kind")?;
    let created_by: Option<Uuid> = row.try_get("created_by")?;
    let is_group: bool = row.try_get("is_group")?;
    if kind != "dm" || !is_group {
        return Ok(Err(MembershipLifecycleError::DirectMessageLeaveForbidden));
    }

    // ① Mark caller departed.
    sqlx::query("UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(workspace_id)
        .bind(membership_id)
        .execute(&mut *conn)
        .await?;
    // Under the `channel_seq` lock, so every message already sent is on the release's `before` list
    // and every later one waits for it (#5393).
    momo_outbox::emit_room_release_in_tx(conn, workspace_id, channel_id, member_id).await?;

    // ② Cancel pending agent admission requests whose human audience just changed.
    super::dm_agents::cancel_pending_admissions_in_tx(
        conn,
        workspace_id,
        channel_id,
        message_refs_enabled,
    )
    .await?;

    // ③ Write server-authored `member_left` system line (DM_SYSTEM_KIND_MEMBER_LEFT).
    let actor_name: String =
        sqlx::query_scalar("SELECT display_name FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(workspace_id)
            .bind(member_id)
            .fetch_one(&mut *conn)
            .await?;
    post_group_dm_member_left_in_tx(conn, workspace_id, channel_id, member_id, &actor_name).await?;

    // ④ Remove caller's own `dm_closure` row (never touches other participants' rows).
    sqlx::query(
        "DELETE FROM dm_closure \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND member_id = $3",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(member_id)
    .execute(&mut *conn)
    .await?;

    // ⑤ Under the `channel_seq` lock, check whether any active human remains.
    let has_remaining_active_human: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM membership ms \
             JOIN member m \
               ON m.workspace_id = ms.workspace_id \
              AND m.id = ms.member_id \
            WHERE ms.workspace_id = $1 \
              AND ms.channel_id = $2 \
              AND ms.left_at IS NULL \
              AND m.kind = 'human' \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL)",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;

    let mut archived = false;
    if group_dm_leave_should_archive(
        has_remaining_active_human,
        last_readable_seq,
        created_by,
        member_id,
    ) {
        super::dm_agents::remove_all_seated_agents_in_tx(
            conn,
            workspace_id,
            channel_id,
            member_id,
            message_refs_enabled,
        )
        .await?;
        sqlx::query(
            "UPDATE channel \
                SET archived_at = COALESCE(archived_at, now()), updated_at = now() \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(channel_id)
        .execute(&mut *conn)
        .await?;
        archived = true;
    }

    Ok(Ok(ChannelLeaveApplied {
        membership_id,
        channel_id,
        kind,
        archived,
    }))
}

/// `DELETE /v1/workspaces/{ws}/channels/{ch}/members/me`
pub async fn leave_channel(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    Path((workspace, channel)): Path<(String, String)>,
) -> Result<Json<ChannelLeaveResponse>, ApiError> {
    require_human(&principal, "membership management requires a human member")?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let member_id = principal.member_id;
    let via_token = audit_via_token_id(&principal);
    let handoff_notifications_enabled = state.work_item_handoff_notifications_enabled;
    let message_refs_enabled = state.message_refs_enabled;

    let outcome: DbRejectable<ChannelLeaveResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let leave_result =
                    match preflight_group_dm_leave_in_tx(conn, workspace_id, channel_id, member_id)
                        .await?
                    {
                        Ok(true) => {
                            leave_group_dm_in_tx(
                                conn,
                                workspace_id,
                                channel_id,
                                member_id,
                                message_refs_enabled,
                            )
                            .await?
                        }
                        Ok(false) => {
                            leave_channel_in_tx(conn, workspace_id, channel_id, member_id).await?
                        }
                        Err(error) => Err(error),
                    };
                match leave_result {
                    Ok(applied) => {
                        // ADR-0204 증보 8 R3 (#7520): close active Live Activities on channel leave/archive.
                        if applied.archived {
                            momo_push::end_channel_live_activities_in_tx(
                                conn,
                                workspace_id,
                                channel_id,
                            )
                            .await?;
                        } else {
                            momo_push::end_channel_member_live_activities_in_tx(
                                conn,
                                workspace_id,
                                channel_id,
                                member_id,
                            )
                            .await?;
                        }
                        let event_id = write_audit(
                            conn,
                            &AuditEntry::new(workspace_id, "channel.left")
                                .by(member_id)
                                .target("channel", channel_id)
                                .via_token(via_token)
                                .with_schema(
                                    "momo.membership.channel_left.v1",
                                    serde_json::json!({
                                        "kind": applied.kind,
                                        "membership_id": applied.membership_id.to_string(),
                                        "archived": applied.archived.to_string(),
                                    }),
                                ),
                        )
                        .await?;
                        // ADR-0162 증보 18 IV4: the leaver's unentered invites to this channel end.
                        super::agent_invites::close_invites_of_departed_inviter_in_tx(
                            conn,
                            workspace_id,
                            member_id,
                            Some(channel_id),
                        )
                        .await?;
                        if applied.kind == "private" {
                            momo_webhook::reconcile_subscriptions_after_admin_loss_in_tx(
                                conn,
                                workspace_id,
                                member_id,
                                Some(channel_id),
                            )
                            .await?;
                        }
                        // #6564 Acceptance #2: if the leaving member was notified on a pending
                        // handoff in `channel_id` and no eligible manager remains (and the channel
                        // was not auto-archived), post the single title-free no-admin notice.
                        // Group DMs cannot hold work-item home channels.
                        if !applied.archived && applied.kind != "dm" {
                            super::webhooks::pause_webhooks_and_notify_admins_in_tx(
                                conn,
                                workspace_id,
                                Some(channel_id),
                                member_id,
                                momo_webhook::AssigneePauseReason::ChannelLeft,
                                member_id,
                                via_token,
                            )
                            .await?;
                            ensure_no_admin_notices_after_manager_loss_in_tx(
                                conn,
                                workspace_id,
                                member_id,
                                event_id,
                                Some(channel_id),
                                handoff_notifications_enabled,
                            )
                            .await?;
                        }
                        Ok(Ok(ChannelLeaveResponse {
                            channel_id: channel_id.to_string(),
                            member_id: member_id.to_string(),
                            archived: applied.archived,
                        }))
                    }
                    Err(error) => Ok(Err(lifecycle_http(error))),
                }
            })
        })
        .await;

    Ok(Json(settle_work_item_db(
        "membership.leave_channel",
        outcome,
    )?))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swift_error_sentences_are_closed() {
        assert_eq!(
            lifecycle_http(MembershipLifecycleError::CannotManageSelf).message,
            "members cannot manage themselves"
        );
        assert_eq!(
            lifecycle_http(MembershipLifecycleError::LastOwner).status,
            StatusCode::CONFLICT
        );
        assert_eq!(
            lifecycle_http(MembershipLifecycleError::DirectMessageLeaveForbidden).message,
            "direct message channels cannot be left"
        );
        let agent_role = lifecycle_http(MembershipLifecycleError::AgentRoleImmutable);
        assert_eq!(agent_role.message, "agent roles are fixed to member");
        assert_eq!(agent_role.status, StatusCode::FORBIDDEN);
    }

    #[test]
    fn group_dm_leave_archive_rule_covers_last_human_and_empty_creator_leave() {
        let creator = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);

        // Last active human leaving always archives (readable or empty).
        assert!(group_dm_leave_should_archive(
            false,
            5,
            Some(creator),
            other
        ));
        assert!(group_dm_leave_should_archive(
            false,
            0,
            Some(creator),
            other
        ));
        assert!(group_dm_leave_should_archive(false, 3, None, other));

        // Active human remains in a room with readable messages -> stay open.
        assert!(!group_dm_leave_should_archive(
            true,
            1,
            Some(creator),
            creator
        ));
        assert!(!group_dm_leave_should_archive(
            true,
            1,
            Some(creator),
            other
        ));

        // Empty room (last_readable_seq == 0): creator leaving archives (ADR-0221 D8 · D9 ⑤),
        // while a non-creator leaving keeps it open for the creator.
        assert!(group_dm_leave_should_archive(
            true,
            0,
            Some(creator),
            creator
        ));
        assert!(!group_dm_leave_should_archive(
            true,
            0,
            Some(creator),
            other
        ));
    }
}
