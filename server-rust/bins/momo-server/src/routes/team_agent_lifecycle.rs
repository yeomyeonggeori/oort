//! Team agent lifecycle routes — rest, wake, archive, and restore (#7658 · 보1).
//!
//! ```text
//! POST /v1/workspaces/{ws}/agents/{agent}/rest      (R17 · 쉬게 하기)
//! POST /v1/workspaces/{ws}/agents/{agent}/wake      (R17 · 깨우기)
//! POST /v1/workspaces/{ws}/agents/{agent}/archive   (R18 · 보관, behind MOMO_TEAM_AGENT_ARCHIVE_ENABLED)
//! POST /v1/workspaces/{ws}/agents/{agent}/restore   (R18 · 되살리기, behind MOMO_TEAM_AGENT_ARCHIVE_ENABLED)
//! ```
//!
//! Grounded in ADR-0229 D1-8 · R17 · R18 · D3 (「처음 값은 꺼짐」) and ADR-0228 D1.
//!
//! ## Security & concurrency invariants
//!
//! * **Full human app session only.** Agent bearers, developer tokens, push tokens,
//!   and work hosts are refused before any database access.
//! * **Archive switch defaults to off.** When `state.team_agent_archive_enabled` is
//!   `false`, `/archive` and `/restore` answer 404 before opening a transaction while
//!   already-archived team agents stay archived and closed everywhere.
//! * **Single tenant transaction.** Locking, authorization, state change, audit log,
//!   and co-managing owner notification (1 line when a workspace admin acts on an agent
//!   with another active co-managing owner; 0 when self-action or idempotent repeat)
//!   commit together or roll back together.

use axum::extract::{Path, State};
use axum::http::StatusCode;
use axum::{Extension, Json};
use chrono::{DateTime, Utc};
use momo_agent::{
    apply_team_agent_archive_in_tx, apply_team_agent_restore_in_tx, cancel_run_in_tx,
    decide_team_agent_lifecycle, lock_team_agent_lifecycle_in_tx, member_qualification_in_tx,
    set_agent_paused_with_admin_flag_in_tx, sync_team_agent_rest_lifecycle_in_tx,
    TeamAgentLifecycleAction, TeamAgentLifecycleDecision, TeamAgentLifecycleStatus,
    CODE_CLASSIFICATION_PENDING, CODE_TEAM_AGENT_ARCHIVED, CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE,
    CODE_TEAM_AGENT_REQUIRED, TEAM_AGENT_ARCHIVED_RUN_CODE,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use serde::Serialize;
use serde_json::json;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::agent_owner_notifications::{
    record_team_agent_owner_notification_in_tx, resolve_team_agent_owner_notification_target_in_tx,
    OwnerNoticeAction,
};
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, epoch_ms, once_more_if_deadlocked, path_uuid,
    require_human, settle_db, workspace_scope,
};
use crate::AppState;

const LIFECYCLE_HUMAN_ONLY: &str = "team agent lifecycle requires a full human app session";
const LIFECYCLE_AUDIT_SCHEMA: &str = "momo.team_agent.lifecycle.v1";

struct AppliedLifecycle {
    status: TeamAgentLifecycleStatus,
    paused: bool,
    paused_by_admin: bool,
    archived_at: Option<DateTime<Utc>>,
    restored_at: Option<DateTime<Utc>>,
    changed: bool,
    notify_co_owner: bool,
    notice_action: OwnerNoticeAction,
    retired_runs: i64,
}

/// Wire response returned by all four team-agent lifecycle routes.
#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct TeamAgentLifecycleResponse {
    pub agent_member_id: String,
    pub lifecycle_status: String,
    pub paused: bool,
    pub paused_by_admin: bool,
    pub archived_at_ms: Option<i64>,
    pub restored_at_ms: Option<i64>,
    pub changed: bool,
}

fn require_lifecycle_session(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, LIFECYCLE_HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(LIFECYCLE_HUMAN_ONLY));
    }
    Ok(())
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/rest` — put a team agent to rest (R17).
pub async fn rest(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<TeamAgentLifecycleResponse>, ApiError> {
    handle_lifecycle(
        state,
        principal,
        full,
        workspace,
        agent,
        TeamAgentLifecycleAction::Rest,
    )
    .await
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/wake` — wake a resting team agent (R17).
pub async fn wake(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<TeamAgentLifecycleResponse>, ApiError> {
    handle_lifecycle(
        state,
        principal,
        full,
        workspace,
        agent,
        TeamAgentLifecycleAction::Wake,
    )
    .await
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/archive` — archive a team agent (R18).
/// Default-off behind `state.team_agent_archive_enabled` (`MOMO_TEAM_AGENT_ARCHIVE_ENABLED`).
pub async fn archive(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<TeamAgentLifecycleResponse>, ApiError> {
    if !state.team_agent_archive_enabled {
        return Err(ApiError::not_found("not found"));
    }
    handle_lifecycle(
        state,
        principal,
        full,
        workspace,
        agent,
        TeamAgentLifecycleAction::Archive,
    )
    .await
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/restore` — restore an archived team agent (R18).
/// Default-off behind `state.team_agent_archive_enabled` (`MOMO_TEAM_AGENT_ARCHIVE_ENABLED`).
pub async fn restore(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, agent)): Path<(String, String)>,
) -> Result<Json<TeamAgentLifecycleResponse>, ApiError> {
    if !state.team_agent_archive_enabled {
        return Err(ApiError::not_found("not found"));
    }
    handle_lifecycle(
        state,
        principal,
        full,
        workspace,
        agent,
        TeamAgentLifecycleAction::Restore,
    )
    .await
}

async fn handle_lifecycle(
    state: AppState,
    principal: Principal,
    full: Option<Extension<FullPersonSession>>,
    workspace: String,
    agent: String,
    action: TeamAgentLifecycleAction,
) -> Result<Json<TeamAgentLifecycleResponse>, ApiError> {
    require_lifecycle_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let agent_member_id = path_uuid(&agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let message_refs_enabled = state.message_refs_enabled;
    let op_name = match action {
        TeamAgentLifecycleAction::Rest => "team_agent_lifecycle.rest",
        TeamAgentLifecycleAction::Wake => "team_agent_lifecycle.wake",
        TeamAgentLifecycleAction::Archive => "team_agent_lifecycle.archive",
        TeamAgentLifecycleAction::Restore => "team_agent_lifecycle.restore",
    };

    let change = || {
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let actor_qual =
                    member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
                // Roles that can never administer any team agent (guests, inactive/deleted
                // humans, agents, non-members) are refused BEFORE reading the target row so
                // they cannot distinguish unknown IDs (404) from hidden agents (403).
                if !actor_qual.is_some_and(|q| q.is_active_non_guest_human()) {
                    return Ok(Err(ApiError::forbidden(
                        "workspace admin or active co-managing owner required",
                    )));
                }

                // ADR-0162 증보 18 IV4: archiving an invited agent ends its invite. The connection
                // and the invite are locked before the agent's `member` row, the order a disconnect
                // and a first connection take. Only for a caller who may archive by a read that takes
                // no lock (#4636): anyone else goes on to the refusal below without holding the
                // invite's rows.
                let may_archive = action == TeamAgentLifecycleAction::Archive
                    && (actor_qual
                        .and_then(|q| q.role)
                        .is_some_and(|role| role.is_admin())
                        || momo_agent::active_co_managing_owner_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                        )
                        .await?
                            == Some(actor_member_id));
                let agent_invites = if may_archive {
                    super::agent_invites::lock_invites_of_party_in_tx(
                        conn,
                        workspace_id,
                        momo_auth::AgentInviteParty::Agent(agent_member_id),
                    )
                    .await?
                } else {
                    Vec::new()
                };
                let Some(locked) =
                    lock_team_agent_lifecycle_in_tx(conn, workspace_id, agent_member_id).await?
                else {
                    return Ok(Err(ApiError::not_found("agent not found")));
                };

                let decision = decide_team_agent_lifecycle(
                    &locked.snapshot,
                    actor_member_id,
                    actor_qual,
                    action,
                );

                let applied = match decision {
                    TeamAgentLifecycleDecision::RefusedForbidden => {
                        return Ok(Err(ApiError::forbidden(
                            "workspace admin or active co-managing owner required",
                        )));
                    }
                    TeamAgentLifecycleDecision::RefusedNotTeam => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_TEAM_AGENT_REQUIRED,
                            "this action applies to classified team agents only",
                        )));
                    }
                    TeamAgentLifecycleDecision::RefusedClassificationPending => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_CLASSIFICATION_PENDING,
                            "agent classification is pending; resolve classification first",
                        )));
                    }
                    TeamAgentLifecycleDecision::RefusedHigherStopActive => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_TEAM_AGENT_HIGHER_STOP_ACTIVE,
                            "a higher-level stop is active on this team agent",
                        )));
                    }
                    TeamAgentLifecycleDecision::RefusedArchived => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_TEAM_AGENT_ARCHIVED,
                            "team agent is archived; restore it first",
                        )));
                    }
                    TeamAgentLifecycleDecision::NoOp => {
                        return Ok(Ok(TeamAgentLifecycleResponse {
                            agent_member_id: agent_member_id.to_string(),
                            lifecycle_status: locked.snapshot.status().as_str().to_string(),
                            paused: locked.snapshot.paused,
                            paused_by_admin: locked.snapshot.paused_by_admin,
                            archived_at_ms: locked.archived_at.map(epoch_ms),
                            restored_at_ms: locked.restored_at.map(epoch_ms),
                            changed: false,
                        }));
                    }
                    TeamAgentLifecycleDecision::ApplyRest {
                        set_admin_stop,
                        notify_co_owner,
                    } => {
                        let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            true,
                            set_admin_stop,
                        )
                        .await?
                        else {
                            return Ok(Err(ApiError::not_found("agent not found")));
                        };
                        let row = sync_team_agent_rest_lifecycle_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            true,
                        )
                        .await?;
                        AppliedLifecycle {
                            status: row.state,
                            paused: mutation.profile.paused,
                            paused_by_admin: mutation.profile.paused_by_admin,
                            archived_at: row.archived_at,
                            restored_at: row.restored_at,
                            changed: true,
                            notify_co_owner,
                            notice_action: OwnerNoticeAction::Paused,
                            retired_runs: 0,
                        }
                    }
                    TeamAgentLifecycleDecision::ApplyWake { notify_co_owner } => {
                        let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            false,
                            false,
                        )
                        .await?
                        else {
                            return Ok(Err(ApiError::not_found("agent not found")));
                        };
                        let row = sync_team_agent_rest_lifecycle_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            false,
                        )
                        .await?;
                        AppliedLifecycle {
                            status: row.state,
                            paused: mutation.profile.paused,
                            paused_by_admin: mutation.profile.paused_by_admin,
                            archived_at: row.archived_at,
                            restored_at: row.restored_at,
                            changed: true,
                            notify_co_owner,
                            notice_action: OwnerNoticeAction::Resumed,
                            retired_runs: 0,
                        }
                    }
                    // Became entitled between the two reads: its invites are not locked, so nothing
                    // is archived. The same request again goes through.
                    TeamAgentLifecycleDecision::ApplyArchive { .. } if !may_archive => {
                        return Ok(Err(ApiError::forbidden(
                            "workspace admin or active co-managing owner required",
                        )));
                    }
                    TeamAgentLifecycleDecision::ApplyArchive { notify_co_owner } => {
                        let (row, run_ids) = apply_team_agent_archive_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                        )
                        .await?;
                        super::agent_invites::close_locked_invites_in_tx(
                            conn,
                            &agent_invites,
                            momo_auth::AgentInviteClosedReason::AgentNotEligible,
                        )
                        .await?;
                        let archived = json!({
                            "code": TEAM_AGENT_ARCHIVED_RUN_CODE,
                            "reason": "the team agent was archived",
                        });
                        // ADR-0217 증보 2 (#8126): a run that only asks to let the agent into a DM ends
                        // with its request and the cards of it. The others end below.
                        let asked = super::dm_agents::cancel_pending_admissions_of_agent_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            &archived,
                            message_refs_enabled,
                        )
                        .await?;
                        let mut retired = asked as i64;
                        for run_id in run_ids {
                            if cancel_run_in_tx(conn, workspace_id, run_id, &archived).await? {
                                retired += 1;
                            }
                            momo_messaging::status_reaction::on_run_terminal_in_tx(
                                conn,
                                workspace_id,
                                run_id,
                            )
                            .await?;
                        }
                        momo_messaging::status_reaction::on_agent_jobs_released_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                        )
                        .await?;
                        AppliedLifecycle {
                            status: row.state,
                            paused: locked.snapshot.paused,
                            paused_by_admin: locked.snapshot.paused_by_admin,
                            archived_at: row.archived_at,
                            restored_at: row.restored_at,
                            changed: true,
                            notify_co_owner,
                            notice_action: OwnerNoticeAction::Archived,
                            retired_runs: retired,
                        }
                    }
                    TeamAgentLifecycleDecision::ApplyRestore {
                        clear_pause,
                        notify_co_owner,
                    } => {
                        let (paused_after, paused_by_admin_after) = if clear_pause {
                            let Some(mutation) = set_agent_paused_with_admin_flag_in_tx(
                                conn,
                                workspace_id,
                                agent_member_id,
                                actor_member_id,
                                false,
                                false,
                            )
                            .await?
                            else {
                                return Ok(Err(ApiError::not_found("agent not found")));
                            };
                            (mutation.profile.paused, mutation.profile.paused_by_admin)
                        } else {
                            (locked.snapshot.paused, locked.snapshot.paused_by_admin)
                        };
                        let row = apply_team_agent_restore_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            paused_after,
                        )
                        .await?;
                        AppliedLifecycle {
                            status: row.state,
                            paused: paused_after,
                            paused_by_admin: paused_by_admin_after,
                            archived_at: row.archived_at,
                            restored_at: row.restored_at,
                            changed: true,
                            notify_co_owner,
                            notice_action: OwnerNoticeAction::Restored,
                            retired_runs: 0,
                        }
                    }
                };

                if applied.changed {
                    let notice_target = if applied.notify_co_owner {
                        Some(
                            resolve_team_agent_owner_notification_target_in_tx(
                                conn,
                                workspace_id,
                                agent_member_id,
                                actor_member_id,
                            )
                            .await?,
                        )
                    } else {
                        None
                    };
                    let mut detail = json!({
                        "action": action.as_str(),
                        "lifecycle_status": applied.status.as_str(),
                        "paused": applied.paused,
                        "paused_by_admin": applied.paused_by_admin,
                        "retired_runs": applied.retired_runs,
                    });
                    if let Some(extra) = notice_target
                        .as_ref()
                        .and_then(|target| target.audit_fields())
                    {
                        if let (Some(dst), Some(src)) = (detail.as_object_mut(), extra.as_object())
                        {
                            for (key, value) in src {
                                dst.insert(key.clone(), value.clone());
                            }
                        }
                    }
                    let audit_log_id = write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, action.audit_action())
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema(LIFECYCLE_AUDIT_SCHEMA, detail),
                    )
                    .await?;
                    if let Some(target) = &notice_target {
                        record_team_agent_owner_notification_in_tx(
                            conn,
                            workspace_id,
                            agent_member_id,
                            actor_member_id,
                            applied.notice_action,
                            audit_log_id,
                            target,
                        )
                        .await?;
                    }
                }

                Ok(Ok(TeamAgentLifecycleResponse {
                    agent_member_id: agent_member_id.to_string(),
                    lifecycle_status: applied.status.as_str().to_string(),
                    paused: applied.paused,
                    paused_by_admin: applied.paused_by_admin,
                    archived_at_ms: applied.archived_at.map(epoch_ms),
                    restored_at_ms: applied.restored_at.map(epoch_ms),
                    changed: applied.changed,
                }))
            })
        })
    };
    // Archiving closes cards that somebody may be answering at this moment (#8126). An answer is run once more, too.
    let response = settle_db(op_name, once_more_if_deadlocked(change).await)?;

    Ok(Json(response))
}
