//! In-channel agent access request cards, approval/decline decisions, and
//! fallback/execution-place admin notifications (#7663 · 접2).
//!
//! ```text
//! POST /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/access-requests  → 201 | 200
//! GET  /v1/workspaces/{ws}/channel-access-requests/{request}             → 200
//! POST /v1/workspaces/{ws}/channel-access-requests/{request}/decision    → 200
//! GET  /v1/workspaces/{ws}/channel-access-notifications                  → 200
//! ```
//!
//! Grounded in `docs/adr/0229-who-can-do-what.md` (Accepted 2026-12-03):
//! * R23 · R24 · D3 「읽는 단계」 · 「처음 값은 꺼짐」 · 위협 표 「팀 기록에서 개인
//!   자료나 채널 내용이 드러남」.
//! * A pending card NEVER widens `agent_channel_read_grant`.
//! * Out-of-channel fallback notifications, realtime frames, GET views, and
//!   decision responses carry ZERO channel name and ZERO message body.
//! * Refused requests and decisions produce ZERO DB writes, ZERO audits, and
//!   ZERO notifications.

use axum::extract::{Path, Query, State};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::{Extension, Json};
use chrono::Utc;
use momo_agent::{
    attach_access_request_card_message_in_tx, channel_access_notification_realtime_payload,
    channel_access_request_card_props, find_latest_access_request_in_tx,
    insert_access_request_channel_read_grant_in_tx, insert_access_request_in_tx,
    is_active_human_member_in_tx, is_blocked_by_decline_cooldown,
    is_human_callable_agent_in_channel, judge_access_request_decider,
    list_channel_access_notification_agent_ids_in_tx, list_channel_access_notifications_in_tx,
    load_access_request_in_tx, load_channel_access_card_facts_in_tx,
    load_channel_read_grant_state_in_tx, load_mention_candidates_in_tx,
    lock_access_request_for_update_in_tx, lock_access_request_slot_in_tx,
    lock_live_channel_read_grant_in_tx, notify_fallback_workspace_admins_in_tx,
    parse_requestable_read_tier, revoke_channel_read_grant_in_tx, settle_access_request_in_tx,
    AccessRequestDecisionAuthority, AccessRequestRequesterKind, AccessRequestStatus,
    AgentChannelAccessRequest, AgentChannelReadGrant, AgentClassificationStatus,
    ChannelAccessCardFacts, ChannelAccessNotification, ChannelReadGrantChannelKind,
    RegistrationCallerRole, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED,
    AUDIT_CHANNEL_ACCESS_REQUEST_CREATED, AUDIT_CHANNEL_ACCESS_REQUEST_CREATED_SCHEMA,
    AUDIT_CHANNEL_ACCESS_REQUEST_DECISION_SCHEMA, AUDIT_CHANNEL_ACCESS_REQUEST_DECLINED,
    CODE_ACCESS_REQUEST_ALREADY_DECIDED, CODE_ACCESS_REQUEST_DECLINED_REQUIRES_HUMAN,
    CODE_AGENT_NOT_CALLABLE_IN_CHANNEL, CODE_AGENT_NOT_IN_CHANNEL, CODE_AGENT_RUN_REQUIRED,
    CODE_CHANNEL_ACCESS_LAYER_DISABLED, CODE_CHANNEL_ARCHIVED, CODE_CLASSIFICATION_PENDING,
    CODE_READ_TIER_ALREADY_SATISFIED,
};
use momo_auth::{
    active_workspace_role, active_workspace_role_for_update, Principal, PrincipalKind,
};
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::sqlx::{self, Row};
use momo_messaging::{read_state_channel, send_thread_notice_in_tx, MessageType, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
    DbRejectable,
};
use crate::AppState;

const ACCESS_REQUEST_HUMAN_ONLY: &str = "a person's full app session is required";
const ACCESS_REQUEST_NOT_FOUND: &str = "channel access request not found";
const ACCESS_REQUEST_FORBIDDEN: &str = "channel approval authority required";

/// Default and ceiling page size for `GET .../channel-access-notifications`.
pub const DEFAULT_ACCESS_NOTIFICATION_LIMIT: i64 = 50;
pub const MAX_ACCESS_NOTIFICATION_LIMIT: i64 = 200;

/// Request body for `POST /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/access-requests`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateChannelAccessRequestBody {
    pub requested_tier: String,
    #[serde(default)]
    pub run_id: Option<Uuid>,
}

/// Request body for `POST /v1/workspaces/{ws}/channel-access-requests/{request}/decision`.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideChannelAccessRequestBody {
    pub approve: bool,
}

/// Query params for `GET /v1/workspaces/{ws}/channel-access-notifications`.
#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAccessNotificationQuery {
    #[serde(default)]
    pub limit: Option<i64>,
}

/// Wire view of one channel access request card.
///
/// For in-channel viewers (`decisionMode == "in_channel"`), all six card values
/// are populated (`agentMemberId` + name/handle, `ownerMemberId` + name,
/// `executionPlace`, `channelId` + `channelName`, `requestedTier`,
/// `ownerIsChannelMember`).
///
/// For out-of-channel fallback deciders (`decisionMode == "out_of_channel_fallback"`),
/// `channelId`, `channelName`, and `cardMessageId` are omitted (`None`) so zero
/// channel name or message context ever leaves the channel boundary (ADR-0229 R24).
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAccessRequestDto {
    pub id: String,
    pub workspace_id: String,
    pub agent_member_id: String,
    pub agent_display_name: String,
    pub agent_handle: String,
    pub owner_member_id: Option<String>,
    pub owner_display_name: Option<String>,
    pub execution_place: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_name: Option<String>,
    pub requested_tier: String,
    pub owner_is_channel_member: bool,
    pub requester_kind: String,
    pub requested_by_member_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub card_message_id: Option<String>,
    pub status: String,
    pub decided_by_member_id: Option<String>,
    pub decided_at_ms: Option<i64>,
    pub approved_grant_id: Option<String>,
    pub decided_as_fallback: bool,
    pub decision_mode: String,
    pub created_at_ms: i64,
}

/// Grant summary returned with an approved access request decision.
/// Omits `channelId` for out-of-channel fallback deciders; never contains
/// channel name or message body.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAccessGrantSummaryDto {
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub channel_id: Option<String>,
    pub agent_member_id: String,
    pub tier: String,
    pub grant_source: String,
    pub approved_by_member_id: Option<String>,
    pub approved_at_ms: i64,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CreateChannelAccessRequestResponse {
    pub created: bool,
    pub request: ChannelAccessRequestDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAccessRequestResponse {
    pub request: ChannelAccessRequestDto,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DecideChannelAccessRequestResponse {
    pub changed: bool,
    pub request: ChannelAccessRequestDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant: Option<ChannelAccessGrantSummaryDto>,
}

/// Wire view of one `agent_channel_access_notification` row.
/// Structurally carries ZERO channel name, ZERO channel id, and ZERO message body.
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAccessNotificationDto {
    pub id: String,
    pub kind: String,
    pub agent_member_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub request_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub grant_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub requested_tier: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub execution_place: Option<String>,
    pub summary_line: String,
    pub created_at_ms: i64,
    pub read_at_ms: Option<i64>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelAccessNotificationListResponse {
    pub notifications: Vec<ChannelAccessNotificationDto>,
}

fn require_full_human_session(
    principal: &Principal,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(), ApiError> {
    require_human(principal, ACCESS_REQUEST_HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(ACCESS_REQUEST_HUMAN_ONLY));
    }
    Ok(())
}

fn to_registration_caller_role(role: momo_auth::WorkspaceRole) -> RegistrationCallerRole {
    match role {
        momo_auth::WorkspaceRole::Owner => RegistrationCallerRole::Owner,
        momo_auth::WorkspaceRole::Admin => RegistrationCallerRole::Admin,
        momo_auth::WorkspaceRole::Member => RegistrationCallerRole::Member,
        momo_auth::WorkspaceRole::Guest => RegistrationCallerRole::Guest,
    }
}

fn request_dto(
    req: &AgentChannelAccessRequest,
    facts: &ChannelAccessCardFacts,
    redact_channel: bool,
) -> ChannelAccessRequestDto {
    ChannelAccessRequestDto {
        id: req.id.to_string(),
        workspace_id: req.workspace_id.to_string(),
        agent_member_id: facts.agent_member_id.to_string(),
        agent_display_name: facts.agent_display_name.clone(),
        agent_handle: facts.agent_handle.clone(),
        owner_member_id: facts.owner_member_id.map(|id| id.to_string()),
        owner_display_name: facts.owner_display_name.clone(),
        execution_place: facts.execution_place.as_str().to_string(),
        channel_id: if redact_channel {
            None
        } else {
            Some(facts.channel_id.to_string())
        },
        channel_name: if redact_channel {
            None
        } else {
            Some(facts.channel_name.clone())
        },
        requested_tier: req.requested_tier.as_str().to_string(),
        owner_is_channel_member: facts.owner_is_channel_member,
        requester_kind: req.requester_kind.as_str().to_string(),
        requested_by_member_id: req.requested_by_member_id.to_string(),
        card_message_id: if redact_channel {
            None
        } else {
            req.card_message_id.map(|id| id.to_string())
        },
        status: req.status.as_str().to_string(),
        decided_by_member_id: req.decided_by_member_id.map(|id| id.to_string()),
        decided_at_ms: req.decided_at_ms,
        approved_grant_id: req.approved_grant_id.map(|id| id.to_string()),
        decided_as_fallback: req.decided_as_fallback,
        decision_mode: if redact_channel {
            "out_of_channel_fallback".to_string()
        } else {
            "in_channel".to_string()
        },
        created_at_ms: req.created_at_ms,
    }
}

fn grant_summary_dto(
    grant: &AgentChannelReadGrant,
    redact_channel: bool,
) -> ChannelAccessGrantSummaryDto {
    ChannelAccessGrantSummaryDto {
        id: grant.id.to_string(),
        channel_id: if redact_channel {
            None
        } else {
            Some(grant.channel_id.to_string())
        },
        agent_member_id: grant.agent_member_id.to_string(),
        tier: grant.tier.as_str().to_string(),
        grant_source: grant.grant_source.as_str().to_string(),
        approved_by_member_id: grant.approved_by_member_id.map(|id| id.to_string()),
        approved_at_ms: grant.approved_at_ms,
    }
}

fn notification_dto(notice: &ChannelAccessNotification) -> ChannelAccessNotificationDto {
    ChannelAccessNotificationDto {
        id: notice.id.to_string(),
        kind: notice.kind.clone(),
        agent_member_id: notice.agent_member_id.to_string(),
        request_id: notice.request_id.map(|id| id.to_string()),
        grant_id: notice.grant_id.map(|id| id.to_string()),
        requested_tier: notice.requested_tier.map(|t| t.as_str().to_string()),
        execution_place: notice.execution_place.map(|p| p.as_str().to_string()),
        summary_line: notice.summary_line.clone(),
        created_at_ms: notice.created_at_ms,
        read_at_ms: notice.read_at_ms,
    }
}

/// `POST /v1/workspaces/{ws}/channels/{ch}/agents/{agent}/access-requests`
/// (#7663, ADR-0229 R23 · R24 · D3).
///
/// Raises one open access request card for `(agent, channel, requested_tier)`.
/// Never widens `agent_channel_read_grant` on its own.
pub async fn create_access_request(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, channel, agent)): Path<(String, String, String)>,
    Json(body): Json<CreateChannelAccessRequestBody>,
) -> Result<Response, ApiError> {
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let channel_id = path_uuid(&channel, "invalid channel id")?;
    let agent_id = path_uuid(&agent, "invalid agent id")?;

    let requester_kind = match principal.kind {
        PrincipalKind::Human => {
            if full.is_none() {
                return Err(ApiError::forbidden(ACCESS_REQUEST_HUMAN_ONLY));
            }
            if body.run_id.is_some() {
                return Err(ApiError::bad_request(
                    "runId is only allowed when an assigned agent proposes an access request",
                ));
            }
            AccessRequestRequesterKind::Human
        }
        PrincipalKind::Agent => {
            if principal.member_id != agent_id {
                return Err(ApiError::forbidden(
                    "an agent may only propose channel access for itself",
                ));
            }
            if body.run_id.is_none() {
                return Err(ApiError::coded(
                    StatusCode::BAD_REQUEST,
                    CODE_AGENT_RUN_REQUIRED,
                    "runId of an active assigned run is required for an agent proposal",
                ));
            }
            AccessRequestRequesterKind::Agent
        }
        PrincipalKind::WorkHost => {
            return Err(ApiError::forbidden(
                "work host credentials cannot create channel access requests",
            ));
        }
    };

    let requested_tier = parse_requestable_read_tier(&body.requested_tier).ok_or_else(|| {
        ApiError::bad_request("invalid requestedTier; expected since_approved or history")
    })?;

    if !state.channel_access_layer_enabled {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CHANNEL_ACCESS_LAYER_DISABLED,
            "channel access layer is currently disabled",
        ));
    }

    let actor = principal.member_id;
    let run_id = body.run_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<(bool, AgentChannelAccessRequest, ChannelAccessCardFacts)> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Verify active non-guest human workspace role BEFORE touching
                // `channel` so guests and non-members cannot distinguish
                // existing private channels from nonexistent IDs.
                if requester_kind == AccessRequestRequesterKind::Human {
                    let Some(ws_role_raw) =
                        active_workspace_role(conn, workspace_id, actor).await?
                    else {
                        return Ok(Err(ApiError::forbidden("not a workspace member")));
                    };
                    let ws_role = to_registration_caller_role(ws_role_raw);
                    if ws_role == RegistrationCallerRole::Guest {
                        return Ok(Err(ApiError::forbidden(
                            "guests cannot request channel access for agents",
                        )));
                    }
                }

                // Verify channel exists (public/private), archival state, actor membership,
                // and whether any active in-channel approver currently sits in this room.
                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            (c.archived_at IS NOT NULL) AS archived, \
                            (actor_ms.id IS NOT NULL) AS actor_in_channel, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2 \
                        AND c.kind IN ('public', 'private') \
                      FOR SHARE OF c",
                )
                .bind(workspace_id)
                .bind(channel_id)
                .bind(actor)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found("channel or agent not found")));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found("channel or agent not found")));
                };
                let archived: bool = ch_row.try_get("archived")?;
                let actor_in_channel: bool = ch_row.try_get("actor_in_channel")?;
                let has_in_channel_approver: bool =
                    ch_row.try_get("channel_has_in_channel_approver")?;

                match requester_kind {
                    AccessRequestRequesterKind::Human => {
                        if !actor_in_channel {
                            return Ok(Err(match kind {
                                ChannelReadGrantChannelKind::Private => {
                                    ApiError::not_found("channel or agent not found")
                                }
                                ChannelReadGrantChannelKind::Public
                                | ChannelReadGrantChannelKind::Dm => {
                                    ApiError::forbidden("channel membership required")
                                }
                            }));
                        }
                        if archived {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_CHANNEL_ARCHIVED,
                                "cannot create a channel access request on an archived channel",
                            )));
                        }

                        // Prove the agent is active, seated in this channel, and callable
                        // by this non-guest member right now (ADR-0229 R23).
                        let candidates =
                            load_mention_candidates_in_tx(conn, workspace_id, channel_id).await?;
                        let Some(candidate) = candidates.iter().find(|c| c.member_id == agent_id)
                        else {
                            return Ok(Err(ApiError::not_found("channel or agent not found")));
                        };
                        if !candidate.is_channel_member {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_AGENT_NOT_IN_CHANNEL,
                                "agent is not a member of this channel",
                            )));
                        }
                        let teammate_route = if let Some(personal) =
                            candidate.personal_external.as_ref()
                        {
                            let registration_enabled =
                                momo_settings::member_personal_hosted_connections_enabled(Some(
                                    &candidate.workspace_settings,
                                ));
                            let (person, guest) = if registration_enabled
                                && personal.owner_standing
                                && actor != personal.owner_member_id
                            {
                                momo_agent::teammate_call::author_standing_in_tx(
                                    conn,
                                    workspace_id,
                                    channel_id,
                                    actor,
                                )
                                .await?
                            } else {
                                (true, false)
                            };
                            Some(momo_agent::teammate_call::teammate_route(
                                personal,
                                registration_enabled,
                                actor,
                                person,
                                guest,
                            ))
                        } else {
                            None
                        };
                        if !is_human_callable_agent_in_channel(candidate, actor, teammate_route) {
                            return Ok(Err(ApiError::coded(
                                StatusCode::FORBIDDEN,
                                CODE_AGENT_NOT_CALLABLE_IN_CHANNEL,
                                "you cannot call this agent in this channel",
                            )));
                        }
                    }
                    AccessRequestRequesterKind::Agent => {
                        // Hide both existence and archival state of private channels
                        // the agent does not belong to before checking `archived`.
                        if !actor_in_channel {
                            return Ok(Err(match kind {
                                ChannelReadGrantChannelKind::Private
                                | ChannelReadGrantChannelKind::Dm => {
                                    ApiError::not_found("channel or agent not found")
                                }
                                ChannelReadGrantChannelKind::Public => ApiError::coded(
                                    StatusCode::CONFLICT,
                                    CODE_AGENT_NOT_IN_CHANNEL,
                                    "agent is not an active member of this channel",
                                ),
                            }));
                        }
                        let agent_active_in_channel: bool = sqlx::query_scalar(
                            "SELECT EXISTS ( \
                               SELECT 1 \
                                 FROM member m \
                                 JOIN agent a \
                                   ON a.workspace_id = m.workspace_id \
                                  AND a.member_id = m.id \
                                 JOIN membership ms \
                                   ON ms.workspace_id = m.workspace_id \
                                  AND ms.channel_id = $3 \
                                  AND ms.member_id = m.id \
                                  AND ms.left_at IS NULL \
                                WHERE m.workspace_id = $1 \
                                  AND m.id = $2 \
                                  AND m.kind = 'agent' \
                                  AND m.status = 'active' \
                                  AND m.deleted_at IS NULL \
                             )",
                        )
                        .bind(workspace_id)
                        .bind(agent_id)
                        .bind(channel_id)
                        .fetch_one(&mut *conn)
                        .await?;
                        if !agent_active_in_channel {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_AGENT_NOT_IN_CHANNEL,
                                "agent is not an active member of this channel",
                            )));
                        }
                        if archived {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_CHANNEL_ARCHIVED,
                                "cannot create a channel access request on an archived channel",
                            )));
                        }
                        let Some(assigned_run_id) = run_id else {
                            return Ok(Err(ApiError::coded(
                                StatusCode::BAD_REQUEST,
                                CODE_AGENT_RUN_REQUIRED,
                                "runId is required for an agent proposal",
                            )));
                        };
                        let run_assigned: bool = sqlx::query_scalar(
                            "SELECT EXISTS ( \
                               SELECT 1 \
                                 FROM agent_run r \
                                WHERE r.workspace_id = $1 \
                                  AND r.id = $2 \
                                  AND r.channel_id = $3 \
                                  AND r.agent_member_id = $4 \
                                  AND r.status IN ('queued', 'running') \
                             )",
                        )
                        .bind(workspace_id)
                        .bind(assigned_run_id)
                        .bind(channel_id)
                        .bind(agent_id)
                        .fetch_one(&mut *conn)
                        .await?;
                        if !run_assigned {
                            return Ok(Err(ApiError::forbidden(
                                "agent proposal requires an active run assigned in this channel",
                            )));
                        }
                    }
                }

                // Serialize concurrent requests for the same (workspace, channel, agent, tier).
                lock_access_request_slot_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_id,
                    requested_tier,
                )
                .await?;

                // Refuse if the agent already holds a live grant at or above requested_tier.
                let grant_snapshot = load_channel_read_grant_state_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_id,
                )
                .await?;
                if grant_snapshot.effective_tier >= requested_tier {
                    return Ok(Err(ApiError::coded(
                        StatusCode::CONFLICT,
                        CODE_READ_TIER_ALREADY_SATISFIED,
                        "agent already holds this channel read tier or wider",
                    )));
                }

                let Some(facts) = load_channel_access_card_facts_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found("channel or agent not found")));
                };

                // Dedup open card (AC7) and enforce post-decline agent cooldown (AC8).
                if let Some(latest) = find_latest_access_request_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_id,
                    requested_tier,
                )
                .await?
                {
                    if latest.status == AccessRequestStatus::Pending {
                        return Ok(Ok((false, latest, facts)));
                    }
                    if is_blocked_by_decline_cooldown(requester_kind, Some(latest.status)) {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_ACCESS_REQUEST_DECLINED_REQUIRES_HUMAN,
                            "a previous request for this tier was declined; a human must request it again",
                        )));
                    }
                }

                let created = insert_access_request_in_tx(
                    conn,
                    workspace_id,
                    channel_id,
                    agent_id,
                    requested_tier,
                    requester_kind,
                    actor,
                    run_id,
                )
                .await?;

                let card_props = channel_access_request_card_props(&created, &facts);
                let card = send_thread_notice_in_tx(
                    conn,
                    workspace_id,
                    NewMessage {
                        channel_id,
                        author_member_id: actor,
                        message_type: MessageType::System,
                        body: Some(
                            "에이전트의 채널 읽기 단계 요청 카드예요. 권한 있는 관리자가 결정해요."
                                .to_string(),
                        ),
                        props: card_props,
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: Some(created.id),
                        run_id,
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;

                let updated = attach_access_request_card_message_in_tx(
                    conn,
                    workspace_id,
                    created.id,
                    card.message.id,
                )
                .await?;

                // When ZERO in-channel approvers exist, notify workspace admins
                // without leaking channel name, channel id, or message body (AC5).
                let mut fallback_notified_count = 0usize;
                if !has_in_channel_approver {
                    let notices = notify_fallback_workspace_admins_in_tx(
                        conn,
                        workspace_id,
                        channel_id,
                        agent_id,
                        &facts.agent_display_name,
                        updated.id,
                        requested_tier,
                    )
                    .await?;
                    fallback_notified_count = notices.len();
                    for notice in &notices {
                        let recipient_channel = read_state_channel(notice.recipient_member_id);
                        let payload = channel_access_notification_realtime_payload(
                            recipient_channel.clone(),
                            notice,
                        );
                        emit_outbox(
                            &mut *conn,
                            workspace_id,
                            OutboxKind::Broadcast,
                            "publish",
                            &payload,
                            Some(notice.recipient_member_id),
                        )
                        .await?;
                    }
                }

                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_CHANNEL_ACCESS_REQUEST_CREATED)
                        .by(actor)
                        .about(agent_id)
                        .target("channel", channel_id)
                        .via_token(via_token_id)
                        .with_schema(
                            AUDIT_CHANNEL_ACCESS_REQUEST_CREATED_SCHEMA,
                            json!({
                                "accessRequestId": updated.id,
                                "channelId": channel_id,
                                "agentMemberId": agent_id,
                                "requestedTier": requested_tier.as_str(),
                                "requesterKind": requester_kind.as_str(),
                                "cardMessageId": card.message.id,
                                "hasInChannelApprover": has_in_channel_approver,
                                "fallbackAdminNotifiedCount": fallback_notified_count,
                            }),
                        ),
                )
                .await?;

                Ok(Ok((true, updated, facts)))
            })
        })
        .await;

    let (created, req, facts) = settle_db("channel_access_requests.create", outcome)?;
    let status = if created {
        StatusCode::CREATED
    } else {
        StatusCode::OK
    };
    Ok((
        status,
        Json(CreateChannelAccessRequestResponse {
            created,
            request: request_dto(&req, &facts, false),
        }),
    )
        .into_response())
}

/// `GET /v1/workspaces/{ws}/channel-access-requests/{request}` (#7663, ADR-0229 R24).
///
/// Full human app session only. Returns the full six-value card for an in-channel
/// approver and a redacted card (zero channel name, zero channel id, zero message
/// body) for an out-of-channel workspace admin fallback decider.
pub async fn get_access_request(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, request)): Path<(String, String)>,
) -> Result<Json<ChannelAccessRequestResponse>, ApiError> {
    require_full_human_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let request_id = path_uuid(&request, "invalid access request id")?;
    let actor = principal.member_id;

    let outcome: DbRejectable<ChannelAccessRequestResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(ws_role_raw) = active_workspace_role(conn, workspace_id, actor).await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let ws_role = to_registration_caller_role(ws_role_raw);
                if ws_role == RegistrationCallerRole::Guest {
                    return Ok(Err(ApiError::forbidden(ACCESS_REQUEST_FORBIDDEN)));
                }

                let Some(req) = load_access_request_in_tx(conn, workspace_id, request_id).await?
                else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };

                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            actor_ms.role::text AS actor_channel_role, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2",
                )
                .bind(workspace_id)
                .bind(req.channel_id)
                .bind(actor)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };
                let actor_channel_role_raw: Option<String> =
                    ch_row.try_get("actor_channel_role")?;
                let actor_channel_role = actor_channel_role_raw
                    .as_deref()
                    .and_then(RegistrationCallerRole::parse);
                let has_approver: bool = ch_row.try_get("channel_has_in_channel_approver")?;

                let redact_channel = match judge_access_request_decider(
                    ws_role,
                    kind,
                    actor_channel_role,
                    has_approver,
                ) {
                    AccessRequestDecisionAuthority::InChannelApprover => false,
                    AccessRequestDecisionAuthority::OutOfChannelFallback => true,
                    AccessRequestDecisionAuthority::Forbidden => {
                        return Ok(Err(ApiError::forbidden(ACCESS_REQUEST_FORBIDDEN)));
                    }
                    AccessRequestDecisionAuthority::NotFound => {
                        return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                    }
                };

                let Some(facts) = load_channel_access_card_facts_in_tx(
                    conn,
                    workspace_id,
                    req.channel_id,
                    req.agent_member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };

                Ok(Ok(ChannelAccessRequestResponse {
                    request: request_dto(&req, &facts, redact_channel),
                }))
            })
        })
        .await;

    let response = settle_db("channel_access_requests.get", outcome)?;
    Ok(Json(response))
}

/// `POST /v1/workspaces/{ws}/channel-access-requests/{request}/decision`
/// (#7663, ADR-0229 R24 · D3).
///
/// Re-verifies decider authority, channel state, and agent channel membership at
/// decision time inside a single locked tenant transaction. Duplicate identical
/// decisions are idempotent (0 extra grants/audits); conflicting concurrent
/// approve/decline returns 409 with 1 outcome and 1 audit row.
pub async fn decide_access_request(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path((workspace, request)): Path<(String, String)>,
    Json(body): Json<DecideChannelAccessRequestBody>,
) -> Result<Json<DecideChannelAccessRequestResponse>, ApiError> {
    require_full_human_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let request_id = path_uuid(&request, "invalid access request id")?;

    if !state.channel_access_layer_enabled {
        return Err(ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CHANNEL_ACCESS_LAYER_DISABLED,
            "channel access layer is currently disabled",
        ));
    }

    let actor = principal.member_id;
    let approve = body.approve;
    let via_token_id = audit_via_token_id(&principal);

    let outcome: DbRejectable<DecideChannelAccessRequestResponse> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                // Lock order: workspace_membership -> agent_channel_access_request -> channel -> member/agent -> grant.
                let Some(ws_role_raw) =
                    active_workspace_role_for_update(conn, workspace_id, actor).await?
                else {
                    return Ok(Err(ApiError::forbidden("not a workspace member")));
                };
                let ws_role = to_registration_caller_role(ws_role_raw);
                if ws_role == RegistrationCallerRole::Guest {
                    return Ok(Err(ApiError::forbidden(ACCESS_REQUEST_FORBIDDEN)));
                }

                let Some(req) =
                    lock_access_request_for_update_in_tx(conn, workspace_id, request_id).await?
                else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };

                let ch_row = sqlx::query(
                    "SELECT c.kind::text AS kind, \
                            (c.archived_at IS NOT NULL) AS archived, \
                            actor_ms.role::text AS actor_channel_role, \
                            EXISTS ( \
                              SELECT 1 \
                                FROM membership cm \
                                JOIN member m \
                                  ON m.workspace_id = cm.workspace_id \
                                 AND m.id = cm.member_id \
                                 AND m.kind = 'human' \
                                 AND m.status = 'active' \
                                 AND m.deleted_at IS NULL \
                                JOIN workspace_membership wm \
                                  ON wm.workspace_id = m.workspace_id \
                                 AND wm.member_id = m.id \
                               WHERE cm.workspace_id = c.workspace_id \
                                 AND cm.channel_id = c.id \
                                 AND cm.left_at IS NULL \
                                 AND wm.role <> 'guest' \
                                 AND (cm.role IN ('owner', 'admin') OR wm.role IN ('owner', 'admin')) \
                            ) AS channel_has_in_channel_approver \
                       FROM channel c \
                       LEFT JOIN membership actor_ms \
                         ON actor_ms.workspace_id = c.workspace_id \
                        AND actor_ms.channel_id = c.id \
                        AND actor_ms.member_id = $3 \
                        AND actor_ms.left_at IS NULL \
                      WHERE c.workspace_id = $1 \
                        AND c.id = $2 \
                      FOR UPDATE OF c",
                )
                .bind(workspace_id)
                .bind(req.channel_id)
                .bind(actor)
                .fetch_optional(&mut *conn)
                .await?;

                let Some(ch_row) = ch_row else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };
                let kind_raw: String = ch_row.try_get("kind")?;
                let Some(kind) = ChannelReadGrantChannelKind::parse(&kind_raw) else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };
                let archived: bool = ch_row.try_get("archived")?;
                let actor_channel_role_raw: Option<String> =
                    ch_row.try_get("actor_channel_role")?;
                let actor_channel_role = actor_channel_role_raw
                    .as_deref()
                    .and_then(RegistrationCallerRole::parse);
                let has_approver: bool = ch_row.try_get("channel_has_in_channel_approver")?;

                let is_fallback = match judge_access_request_decider(
                    ws_role,
                    kind,
                    actor_channel_role,
                    has_approver,
                ) {
                    AccessRequestDecisionAuthority::InChannelApprover => false,
                    AccessRequestDecisionAuthority::OutOfChannelFallback => true,
                    AccessRequestDecisionAuthority::Forbidden => {
                        return Ok(Err(ApiError::forbidden(ACCESS_REQUEST_FORBIDDEN)));
                    }
                    AccessRequestDecisionAuthority::NotFound => {
                        return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                    }
                };

                let Some(facts) = load_channel_access_card_facts_in_tx(
                    conn,
                    workspace_id,
                    req.channel_id,
                    req.agent_member_id,
                )
                .await?
                else {
                    return Ok(Err(ApiError::not_found(ACCESS_REQUEST_NOT_FOUND)));
                };

                // Already settled: same decision is idempotent (changed = false, 0 writes);
                // opposite decision returns 409 (0 writes, 0 audits).
                match (req.status, approve) {
                    (AccessRequestStatus::Approved, true) => {
                        let grant = load_channel_read_grant_state_in_tx(
                            conn,
                            workspace_id,
                            req.channel_id,
                            req.agent_member_id,
                        )
                        .await?
                        .live_grant;
                        return Ok(Ok(DecideChannelAccessRequestResponse {
                            changed: false,
                            request: request_dto(&req, &facts, is_fallback),
                            grant: grant.as_ref().map(|g| grant_summary_dto(g, is_fallback)),
                        }));
                    }
                    (AccessRequestStatus::Declined, false) => {
                        return Ok(Ok(DecideChannelAccessRequestResponse {
                            changed: false,
                            request: request_dto(&req, &facts, is_fallback),
                            grant: None,
                        }));
                    }
                    (AccessRequestStatus::Approved, false)
                    | (AccessRequestStatus::Declined, true) => {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_ACCESS_REQUEST_ALREADY_DECIDED,
                            "this access request has already been decided",
                        )));
                    }
                    (AccessRequestStatus::Pending, _) => {}
                }

                if approve {
                    if archived {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_CHANNEL_ARCHIVED,
                            "cannot approve a channel access request on an archived channel",
                        )));
                    }

                    // Re-verify agent liveness, classification, and active seat in this channel (AC10).
                    let agent_row = sqlx::query(
                        "SELECT a.classification_status, \
                                (ms.id IS NOT NULL) AS agent_in_channel \
                           FROM member m \
                           JOIN agent a \
                             ON a.workspace_id = m.workspace_id \
                            AND a.member_id = m.id \
                           LEFT JOIN membership ms \
                             ON ms.workspace_id = m.workspace_id \
                            AND ms.channel_id = $3 \
                            AND ms.member_id = m.id \
                            AND ms.left_at IS NULL \
                          WHERE m.workspace_id = $1 \
                            AND m.id = $2 \
                            AND m.kind = 'agent' \
                            AND m.status = 'active' \
                            AND m.deleted_at IS NULL \
                          FOR SHARE OF m",
                    )
                    .bind(workspace_id)
                    .bind(req.agent_member_id)
                    .bind(req.channel_id)
                    .fetch_optional(&mut *conn)
                    .await?;

                    let Some(agent_row) = agent_row else {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_AGENT_NOT_IN_CHANNEL,
                            "agent is no longer active in this workspace",
                        )));
                    };
                    let agent_in_channel: bool = agent_row.try_get("agent_in_channel")?;
                    if !agent_in_channel {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_AGENT_NOT_IN_CHANNEL,
                            "agent is no longer a member of this channel",
                        )));
                    }
                    let class_status_raw: String = agent_row.try_get("classification_status")?;
                    let class_status = AgentClassificationStatus::parse(&class_status_raw)
                        .unwrap_or(AgentClassificationStatus::Pending);
                    if class_status != AgentClassificationStatus::Classified {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_CLASSIFICATION_PENDING,
                            "agent classification is pending; resolve classification before approving channel read access",
                        )));
                    }

                    // Supersede any narrower live grant in the same transaction so the
                    // newly approved tier records a fresh approved_at and approver.
                    if let Some(existing_live) = lock_live_channel_read_grant_in_tx(
                        conn,
                        workspace_id,
                        req.channel_id,
                        req.agent_member_id,
                    )
                    .await?
                    {
                        if existing_live.tier >= req.requested_tier {
                            return Ok(Err(ApiError::coded(
                                StatusCode::CONFLICT,
                                CODE_READ_TIER_ALREADY_SATISFIED,
                                "agent already holds this channel read tier or wider",
                            )));
                        }
                        revoke_channel_read_grant_in_tx(
                            conn,
                            workspace_id,
                            req.channel_id,
                            req.agent_member_id,
                            Some(actor),
                        )
                        .await?;
                    }

                    let grant = insert_access_request_channel_read_grant_in_tx(
                        conn,
                        workspace_id,
                        req.channel_id,
                        req.agent_member_id,
                        req.requested_tier,
                        actor,
                    )
                    .await?;

                    let Some(settled) = settle_access_request_in_tx(
                        conn,
                        workspace_id,
                        req.id,
                        AccessRequestStatus::Approved,
                        actor,
                        grant.approved_at,
                        Some(grant.id),
                        is_fallback,
                    )
                    .await?
                    else {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_ACCESS_REQUEST_ALREADY_DECIDED,
                            "this access request has already been decided",
                        )));
                    };

                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED)
                            .by(actor)
                            .about(req.agent_member_id)
                            .target("channel", req.channel_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_CHANNEL_ACCESS_REQUEST_DECISION_SCHEMA,
                                json!({
                                    "accessRequestId": settled.id,
                                    "grantId": grant.id,
                                    "agentMemberId": req.agent_member_id,
                                    "tier": grant.tier.as_str(),
                                    "grantSource": grant.grant_source.as_str(),
                                    "approvedAtMs": grant.approved_at_ms,
                                    "decidedAsFallback": is_fallback,
                                }),
                            ),
                    )
                    .await?;

                    Ok(Ok(DecideChannelAccessRequestResponse {
                        changed: true,
                        request: request_dto(&settled, &facts, is_fallback),
                        grant: Some(grant_summary_dto(&grant, is_fallback)),
                    }))
                } else {
                    let Some(settled) = settle_access_request_in_tx(
                        conn,
                        workspace_id,
                        req.id,
                        AccessRequestStatus::Declined,
                        actor,
                        Utc::now(),
                        None,
                        is_fallback,
                    )
                    .await?
                    else {
                        return Ok(Err(ApiError::coded(
                            StatusCode::CONFLICT,
                            CODE_ACCESS_REQUEST_ALREADY_DECIDED,
                            "this access request has already been decided",
                        )));
                    };

                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_CHANNEL_ACCESS_REQUEST_DECLINED)
                            .by(actor)
                            .about(req.agent_member_id)
                            .target("channel", req.channel_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_CHANNEL_ACCESS_REQUEST_DECISION_SCHEMA,
                                json!({
                                    "accessRequestId": settled.id,
                                    "agentMemberId": req.agent_member_id,
                                    "requestedTier": req.requested_tier.as_str(),
                                    "decidedAsFallback": is_fallback,
                                }),
                            ),
                    )
                    .await?;

                    Ok(Ok(DecideChannelAccessRequestResponse {
                        changed: true,
                        request: request_dto(&settled, &facts, is_fallback),
                        grant: None,
                    }))
                }
            })
        })
        .await;

    let response = settle_db("channel_access_requests.decide", outcome)?;
    Ok(Json(response))
}

/// `GET /v1/workspaces/{ws}/channel-access-notifications` (#7663, ADR-0229 R24).
///
/// Full human app session only. Strictly binds `recipient_member_id = principal.member_id`.
/// Carries zero channel name, zero channel id, and zero message body.
pub async fn list_notifications(
    State(state): State<AppState>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Path(workspace): Path<String>,
    Query(query): Query<ChannelAccessNotificationQuery>,
) -> Result<Json<ChannelAccessNotificationListResponse>, ApiError> {
    require_full_human_session(&principal, full)?;
    let workspace_id = workspace_scope(&workspace, &principal)?;
    let actor = principal.member_id;
    let limit = query
        .limit
        .unwrap_or(DEFAULT_ACCESS_NOTIFICATION_LIMIT)
        .clamp(1, MAX_ACCESS_NOTIFICATION_LIMIT);

    let outcome: DbRejectable<Vec<ChannelAccessNotificationDto>> =
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let Some(ws_role_raw) = active_workspace_role(conn, workspace_id, actor).await?
                else {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                };
                if !is_active_human_member_in_tx(conn, actor).await? {
                    return Ok(Err(ApiError::forbidden(
                        "not an active human workspace member",
                    )));
                }
                let ws_role = to_registration_caller_role(ws_role_raw);
                if ws_role == RegistrationCallerRole::Guest {
                    return Ok(Err(ApiError::forbidden(
                        "guests cannot read channel access notifications",
                    )));
                }
                let include_fallback = ws_role.is_admin();
                let candidate_agents = list_channel_access_notification_agent_ids_in_tx(
                    conn,
                    workspace_id,
                    actor,
                    include_fallback,
                )
                .await?;
                let visible_agents: Vec<Uuid> = momo_messaging::members_visible_to_viewer_in_tx(
                    conn,
                    workspace_id,
                    actor,
                    &candidate_agents,
                )
                .await?
                .into_iter()
                .collect();
                let rows = list_channel_access_notifications_in_tx(
                    conn,
                    workspace_id,
                    actor,
                    &visible_agents,
                    include_fallback,
                    limit,
                )
                .await?;
                Ok(Ok(rows.iter().map(notification_dto).collect()))
            })
        })
        .await;

    let notifications = settle_db("channel_access_requests.list_notifications", outcome)?;
    Ok(Json(ChannelAccessNotificationListResponse {
        notifications,
    }))
}
