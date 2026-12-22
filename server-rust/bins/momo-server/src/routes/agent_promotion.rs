//! Personal-to-team agent promotion and ownership transitions (#7756 · 승2, #7787 · 승3).
//!
//! ```text
//! POST /v1/workspaces/{ws}/agents/{agent}/promotion-proposals
//! POST /v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{proposal}/decisions
//! POST /v1/workspaces/{ws}/agents/{agent}/transfer-to-team
//! POST /v1/workspaces/{ws}/agents/{agent}/revert-to-personal
//! POST /v1/workspaces/{ws}/agents/{agent}/personal-connections/detach
//! GET  /v1/workspaces/{ws}/agent-ownership-notifications
//! ```
//!
//! Grounded in ADR-0229 D1-4 · R13~R16 · D3 (「처음 값은 꺼짐」), ADR-0228 D1/위협,
//! and ADR-0198 증보 3 D9.
//!
//! * **Full human app session only.** Absent from agent, developer-token, push, and
//!   work-host allow-lists; every handler checks [`require_human`] and [`FullPersonSession`].
//! * **Default-off switch.** When `state.agent_promotion_enabled` is `false`, promotion,
//!   transfer, and revert routes return `404 Not Found` before opening a DB transaction.
//!   Personal connection detach remains open for the connection owner (ADR-0229 D3).

use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::{Extension, Json};
use momo_agent::{
    decide_agent_promotion_in_tx, detach_retained_personal_connections_in_tx,
    list_ownership_transition_notifications_in_tx, ownership_transition_audit_detail,
    promotion_promoted_audit_detail, propose_agent_promotion_in_tx, revert_agent_to_personal_in_tx,
    transfer_agent_to_team_in_tx, DetachPersonalConnectionsInput, DetachedTeamConnectionsOutcome,
    OwnershipTransitionNotification, OwnershipTransitionOutcome, OwnershipTransitionRefusal,
    PersonalConnectionDetachOutcome, PromotionConnectionOutcome, PromotionDecisionKind,
    PromotionDecisionRecord, PromotionDecisionRole, PromotionOutcome, PromotionRefusal,
    PromotionRetentionInput, RemainingChannelGrantNotice, TransferRetentionInput,
    AUDIT_ACTION_AGENT_PROMOTION_DECIDED, AUDIT_ACTION_AGENT_PROMOTION_PROMOTED,
    AUDIT_ACTION_AGENT_PROMOTION_PROPOSED, AUDIT_ACTION_AGENT_REVERTED_TO_PERSONAL,
    AUDIT_ACTION_AGENT_TRANSFERRED_TO_TEAM, AUDIT_ACTION_PERSONAL_CONNECTION_DETACHED,
    AUDIT_SCHEMA_AGENT_OWNERSHIP_TRANSITION, AUDIT_SCHEMA_AGENT_PROMOTION,
    CODE_ACTING_ROLE_REQUIRED, CODE_CLASSIFICATION_PENDING, CODE_OWNER_ONLY_CONNECTION_SELECTION,
    CODE_OWNER_PAYS_CONFIRMATION_REQUIRED, CODE_PERSONAL_AGENT_REQUIRED,
    CODE_PERSONAL_CONNECTION_OWNER_REQUIRED, CODE_PERSONAL_CONNECTION_SELECTION_REQUIRED,
    CODE_PROMOTION_DECISION_EXISTS, CODE_PROMOTION_HISTORY_REQUIRED, CODE_PROMOTION_OWNER_INACTIVE,
    CODE_PROMOTION_PROPOSAL_CLOSED, CODE_PROMOTION_PROPOSAL_EXISTS, CODE_SECOND_ADMIN_REQUIRED,
    CODE_TEAM_AGENT_REQUIRED, OWNERSHIP_TRANSITION_NOTIFIED_EVENT,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use momo_db::{DbError, PgConnection};
use momo_messaging::read_state_channel;
use momo_outbox::{emit_outbox, OutboxKind};
use momo_wire::payload::BroadcastPayload;
use serde::{Deserialize, Serialize};
use serde_json::json;
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
};
use crate::AppState;

const PROMOTION_HUMAN_ONLY: &str = "agent promotion requires a full human app session";
const SCHEMA_PROMOTION: &str = "momo.agent.promotion.v1";
const SCHEMA_OWNERSHIP_TRANSITION: &str = "momo.agent.ownership_transition.v1";
const SCHEMA_PERSONAL_CONNECTION_DETACH: &str = "momo.agent.personal_connections_detach.v1";
const SCHEMA_OWNERSHIP_NOTIFICATIONS: &str = "momo.agent.ownership_notifications.v1";
const DEFAULT_OWNERSHIP_NOTIFICATION_LIMIT: i64 = 50;
const MAX_OWNERSHIP_NOTIFICATION_LIMIT: i64 = 200;

fn no_store_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers
}

fn require_full_human_session(
    principal: &Principal,
    full: Option<&Extension<FullPersonSession>>,
    raw_workspace: &str,
) -> Result<Uuid, ApiError> {
    require_human(principal, PROMOTION_HUMAN_ONLY)?;
    if full.is_none() {
        return Err(ApiError::forbidden(PROMOTION_HUMAN_ONLY));
    }
    workspace_scope(raw_workspace, principal)
}

fn map_refusal(refusal: PromotionRefusal) -> ApiError {
    match refusal {
        PromotionRefusal::Forbidden => {
            ApiError::forbidden("agent owner or workspace admin required")
        }
        PromotionRefusal::AgentNotFound => ApiError::not_found("agent not found"),
        PromotionRefusal::ProposalNotFound => ApiError::not_found("promotion proposal not found"),
        PromotionRefusal::ClassificationPending => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CLASSIFICATION_PENDING,
            "agent classification is pending; resolve classification first",
        ),
        PromotionRefusal::PersonalAgentRequired => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PERSONAL_AGENT_REQUIRED,
            "only classified personal agents can be promoted to team",
        ),
        PromotionRefusal::OwnerInactive => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PROMOTION_OWNER_INACTIVE,
            "an active non-guest human owner is required for promotion",
        ),
        PromotionRefusal::ActingRoleRequired => ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_ACTING_ROLE_REQUIRED,
            "actingRole (owner or workspace_admin) is required when caller holds both roles",
        ),
        PromotionRefusal::OwnerOnlyConnectionSelection => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_OWNER_ONLY_CONNECTION_SELECTION,
            "only the agent owner may choose to retain personal connections",
        ),
        PromotionRefusal::OwnerPaysConfirmationRequired => ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_OWNER_PAYS_CONFIRMATION_REQUIRED,
            "ownerPaysConfirmed must be true when retaining any personal connection",
        ),
        PromotionRefusal::ProposalAlreadyPending => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PROMOTION_PROPOSAL_EXISTS,
            "an open promotion proposal already exists for this agent",
        ),
        PromotionRefusal::ProposalClosed => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PROMOTION_PROPOSAL_CLOSED,
            "this promotion proposal is already closed",
        ),
        PromotionRefusal::DecisionAlreadyRecorded => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PROMOTION_DECISION_EXISTS,
            "a decision for this role is already recorded on this proposal",
        ),
        PromotionRefusal::SecondAdminRequired => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_SECOND_ADMIN_REQUIRED,
            "another active workspace admin must approve when multiple admins exist",
        ),
    }
}

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct CreateAgentPromotionProposalRequest {
    #[serde(default)]
    pub acting_role: Option<String>,
    #[serde(default)]
    pub keep_personal_subscription: bool,
    #[serde(default)]
    pub keep_personal_key: bool,
    #[serde(default)]
    pub keep_personal_app: bool,
    #[serde(default)]
    pub owner_pays_confirmed: bool,
}

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DecideAgentPromotionRequest {
    #[serde(default)]
    pub acting_role: Option<String>,
    pub decision: String,
    #[serde(default)]
    pub keep_personal_subscription: bool,
    #[serde(default)]
    pub keep_personal_key: bool,
    #[serde(default)]
    pub keep_personal_app: bool,
    #[serde(default)]
    pub owner_pays_confirmed: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionDecisionRecordDto {
    pub role: &'static str,
    pub decided_by_member_id: String,
    pub decision: &'static str,
    pub keep_personal_subscription: bool,
    pub keep_personal_key: bool,
    pub keep_personal_app: bool,
    pub owner_pays_confirmed: bool,
    pub decided_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PromotionConnectionsDto {
    pub personal_subscription: String,
    pub personal_key: String,
    pub personal_app: String,
    pub owner_pays_confirmed: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentPromotionProposalResponse {
    pub schema: &'static str,
    pub proposal_id: String,
    pub agent_id: String,
    pub status: &'static str,
    pub classification: &'static str,
    #[serde(rename = "coManagingOwnerId")]
    pub team_co_owner: Option<String>,
    pub sole_admin_self_promotion: bool,
    pub promoted: bool,
    pub promoted_now: bool,
    pub changed: bool,
    pub decisions: Vec<PromotionDecisionRecordDto>,
    pub connections: Option<PromotionConnectionsDto>,
}

fn parse_optional_role(raw: Option<&str>) -> Result<Option<PromotionDecisionRole>, ApiError> {
    raw.map(|value| {
        PromotionDecisionRole::parse(value)
            .ok_or_else(|| ApiError::bad_request("actingRole must be owner or workspace_admin"))
    })
    .transpose()
}

fn decision_dto(rec: &PromotionDecisionRecord) -> PromotionDecisionRecordDto {
    PromotionDecisionRecordDto {
        role: rec.role.as_str(),
        decided_by_member_id: rec.decided_by_member_id.to_string(),
        decision: rec.decision.as_str(),
        keep_personal_subscription: rec.retention.keep_personal_subscription,
        keep_personal_key: rec.retention.keep_personal_key,
        keep_personal_app: rec.retention.keep_personal_app,
        owner_pays_confirmed: rec.retention.owner_pays_confirmed,
        decided_at_ms: rec.decided_at_ms,
    }
}

fn connections_dto(conn: &PromotionConnectionOutcome) -> PromotionConnectionsDto {
    PromotionConnectionsDto {
        personal_subscription: conn.personal_subscription.clone(),
        personal_key: conn.personal_key.clone(),
        personal_app: conn.personal_app.clone(),
        owner_pays_confirmed: conn.owner_pays_confirmed,
    }
}

fn response_dto(outcome: &PromotionOutcome) -> AgentPromotionProposalResponse {
    AgentPromotionProposalResponse {
        schema: SCHEMA_PROMOTION,
        proposal_id: outcome.proposal_id.to_string(),
        agent_id: outcome.agent_member_id.to_string(),
        status: outcome.status.as_str(),
        classification: outcome.classification.as_str(),
        team_co_owner: outcome.team_co_owner.map(|id| id.to_string()),
        sole_admin_self_promotion: outcome.sole_admin_self_promotion,
        promoted: outcome.promoted,
        promoted_now: outcome.promoted_now,
        changed: outcome.changed,
        decisions: outcome.decisions.iter().map(decision_dto).collect(),
        connections: outcome.connections.as_ref().map(connections_dto),
    }
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/promotion-proposals`
pub async fn propose(
    State(state): State<AppState>,
    Path((raw_workspace, raw_agent)): Path<(String, String)>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Json(req): Json<CreateAgentPromotionProposalRequest>,
) -> Result<(StatusCode, HeaderMap, Json<AgentPromotionProposalResponse>), ApiError> {
    if !state.agent_promotion_enabled {
        return Err(ApiError::not_found("not found"));
    }
    let workspace_id = require_full_human_session(&principal, full.as_ref(), &raw_workspace)?;
    let agent_member_id = path_uuid(&raw_agent, "invalid agent id")?;
    let acting_role = parse_optional_role(req.acting_role.as_deref())?;
    let retention = PromotionRetentionInput {
        keep_personal_subscription: req.keep_personal_subscription,
        keep_personal_key: req.keep_personal_key,
        keep_personal_app: req.keep_personal_app,
        owner_pays_confirmed: req.owner_pays_confirmed,
    };
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome = settle_db(
        "agent_promotion.propose",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let outcome = match propose_agent_promotion_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    acting_role,
                    retention,
                )
                .await?
                {
                    Ok(outcome) => outcome,
                    Err(refusal) => return Ok(Err(map_refusal(refusal))),
                };
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_ACTION_AGENT_PROMOTION_PROPOSED)
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema(
                            AUDIT_SCHEMA_AGENT_PROMOTION,
                            json!({
                                "proposal_id": outcome.proposal_id,
                                "status": outcome.status.as_str(),
                            }),
                        ),
                )
                .await?;
                Ok(Ok(outcome))
            })
        })
        .await,
    )?;

    Ok((
        StatusCode::CREATED,
        no_store_headers(),
        Json(response_dto(&outcome)),
    ))
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{proposal}/decisions`
pub async fn decide(
    State(state): State<AppState>,
    Path((raw_workspace, raw_agent, raw_proposal)): Path<(String, String, String)>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Json(req): Json<DecideAgentPromotionRequest>,
) -> Result<(HeaderMap, Json<AgentPromotionProposalResponse>), ApiError> {
    if !state.agent_promotion_enabled {
        return Err(ApiError::not_found("not found"));
    }
    let workspace_id = require_full_human_session(&principal, full.as_ref(), &raw_workspace)?;
    let agent_member_id = path_uuid(&raw_agent, "invalid agent id")?;
    let proposal_id = path_uuid(&raw_proposal, "invalid proposal id")?;
    let acting_role = parse_optional_role(req.acting_role.as_deref())?;
    let decision = PromotionDecisionKind::parse(&req.decision)
        .ok_or_else(|| ApiError::bad_request("decision must be approve or reject"))?;
    let retention = PromotionRetentionInput {
        keep_personal_subscription: req.keep_personal_subscription,
        keep_personal_key: req.keep_personal_key,
        keep_personal_app: req.keep_personal_app,
        owner_pays_confirmed: req.owner_pays_confirmed,
    };
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome = settle_db(
        "agent_promotion.decide",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let outcome = match decide_agent_promotion_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    proposal_id,
                    actor_member_id,
                    acting_role,
                    decision,
                    retention,
                )
                .await?
                {
                    Ok(outcome) => outcome,
                    Err(refusal) => return Ok(Err(map_refusal(refusal))),
                };
                if outcome.promoted_now {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_AGENT_PROMOTION_PROMOTED)
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_SCHEMA_AGENT_PROMOTION,
                                promotion_promoted_audit_detail(
                                    outcome.proposal_id,
                                    outcome.team_co_owner,
                                    outcome.sole_admin_self_promotion,
                                    json!(outcome.connections.as_ref().map(connections_dto)),
                                ),
                            ),
                    )
                    .await?;
                } else if outcome.changed {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_AGENT_PROMOTION_DECIDED)
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_SCHEMA_AGENT_PROMOTION,
                                json!({
                                    "proposal_id": outcome.proposal_id,
                                    "decision": decision.as_str(),
                                    "status": outcome.status.as_str(),
                                }),
                            ),
                    )
                    .await?;
                }
                Ok(Ok(outcome))
            })
        })
        .await,
    )?;

    Ok((no_store_headers(), Json(response_dto(&outcome))))
}

// ===========================================================================
// Ownership Transitions — Transfer to Team, Revert to Personal, Detach (#7787)
// ===========================================================================

fn map_transition_refusal(refusal: OwnershipTransitionRefusal) -> ApiError {
    match refusal {
        OwnershipTransitionRefusal::Forbidden => {
            ApiError::forbidden("active co-managing owner required")
        }
        OwnershipTransitionRefusal::AgentNotFound => ApiError::not_found("agent not found"),
        OwnershipTransitionRefusal::ClassificationPending => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CLASSIFICATION_PENDING,
            "agent classification is pending; resolve classification first",
        ),
        OwnershipTransitionRefusal::TeamAgentRequired => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_TEAM_AGENT_REQUIRED,
            "only classified team agents support this transition",
        ),
        OwnershipTransitionRefusal::PromotionHistoryRequired => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_PROMOTION_HISTORY_REQUIRED,
            "only a team agent promoted from personal can be reverted to personal",
        ),
        OwnershipTransitionRefusal::OwnerPaysConfirmationRequired => ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_OWNER_PAYS_CONFIRMATION_REQUIRED,
            "ownerPaysConfirmed must be true when retaining personal subscription or key",
        ),
        OwnershipTransitionRefusal::PersonalConnectionSelectionRequired => ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_PERSONAL_CONNECTION_SELECTION_REQUIRED,
            "select at least one personal connection to detach",
        ),
        OwnershipTransitionRefusal::PersonalConnectionOwnerRequired => ApiError::coded(
            StatusCode::FORBIDDEN,
            CODE_PERSONAL_CONNECTION_OWNER_REQUIRED,
            "only the owner of the retained personal connection may detach it",
        ),
    }
}

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TransferAgentToTeamRequest {
    #[serde(default)]
    pub keep_personal_subscription: bool,
    #[serde(default)]
    pub keep_personal_key: bool,
    #[serde(default)]
    pub owner_pays_confirmed: bool,
}

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct RevertAgentToPersonalRequest {}

#[derive(Debug, Default, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DetachPersonalConnectionsRequest {
    #[serde(default)]
    pub detach_personal_subscription: bool,
    #[serde(default)]
    pub detach_personal_key: bool,
}

#[derive(Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OwnershipNotificationQuery {
    #[serde(default)]
    pub limit: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetachedTeamConnectionsDto {
    pub provider_pin_detached: bool,
    pub model_source_reset: bool,
    pub execution_profile_reset: bool,
    pub waiting_team_turns_cancelled: u64,
    pub teammate_calls_disabled: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnershipTransitionResponse {
    pub schema: &'static str,
    pub transition_id: String,
    pub agent_id: String,
    pub transition_kind: &'static str,
    pub classification: &'static str,
    #[serde(rename = "coManagingOwnerId")]
    pub team_co_owner: Option<String>,
    pub source_promotion_proposal_id: Option<String>,
    pub connections: PromotionConnectionsDto,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detached_team_connections: Option<DetachedTeamConnectionsDto>,
    pub team_memory_allowed: bool,
    pub remaining_grant_count: usize,
    pub notified_recipient_count: usize,
    pub changed: bool,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DetachPersonalConnectionsResponse {
    pub schema: &'static str,
    pub transition_id: Option<String>,
    pub agent_id: String,
    pub changed: bool,
    pub connections: PromotionConnectionsDto,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct RemainingChannelGrantNoticeDto {
    pub grant_id: String,
    pub channel_id: Option<String>,
    pub channel_name: Option<String>,
    pub channel_visible: bool,
    pub tier: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnershipNotificationDto {
    pub id: String,
    pub transition_id: String,
    pub agent_member_id: String,
    pub transition_kind: &'static str,
    pub team_memory_allowed: bool,
    pub remaining_grants: Vec<RemainingChannelGrantNoticeDto>,
    pub summary_line: String,
    pub created_at_ms: i64,
    pub read_at_ms: Option<i64>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct AgentOwnershipNotificationListResponse {
    pub schema: &'static str,
    pub notifications: Vec<AgentOwnershipNotificationDto>,
}

fn detached_team_dto(d: &DetachedTeamConnectionsOutcome) -> DetachedTeamConnectionsDto {
    DetachedTeamConnectionsDto {
        provider_pin_detached: d.provider_pin_detached,
        model_source_reset: d.model_source_reset,
        execution_profile_reset: d.execution_profile_reset,
        waiting_team_turns_cancelled: d.waiting_team_turns_cancelled,
        teammate_calls_disabled: d.teammate_calls_disabled,
    }
}

fn transition_response_dto(
    outcome: &OwnershipTransitionOutcome,
) -> AgentOwnershipTransitionResponse {
    AgentOwnershipTransitionResponse {
        schema: SCHEMA_OWNERSHIP_TRANSITION,
        transition_id: outcome.transition_id.to_string(),
        agent_id: outcome.agent_member_id.to_string(),
        transition_kind: outcome.transition_kind.as_str(),
        classification: outcome.classification.as_str(),
        team_co_owner: None,
        source_promotion_proposal_id: outcome
            .source_promotion_proposal_id
            .map(|id| id.to_string()),
        connections: connections_dto(&outcome.connections),
        detached_team_connections: outcome
            .detached_team_connections
            .as_ref()
            .map(detached_team_dto),
        team_memory_allowed: outcome.team_memory_allowed,
        remaining_grant_count: outcome.remaining_grant_count,
        notified_recipient_count: outcome.notifications.len(),
        changed: true,
    }
}

fn detach_response_dto(
    outcome: &PersonalConnectionDetachOutcome,
) -> DetachPersonalConnectionsResponse {
    DetachPersonalConnectionsResponse {
        schema: SCHEMA_PERSONAL_CONNECTION_DETACH,
        transition_id: outcome.transition_id.map(|id| id.to_string()),
        agent_id: outcome.agent_member_id.to_string(),
        changed: outcome.changed,
        connections: connections_dto(&outcome.connections),
    }
}

fn grant_notice_dto(g: &RemainingChannelGrantNotice) -> RemainingChannelGrantNoticeDto {
    RemainingChannelGrantNoticeDto {
        grant_id: g.grant_id.to_string(),
        channel_id: g.channel_id.map(|id| id.to_string()),
        channel_name: g.channel_name.clone(),
        channel_visible: g.channel_visible,
        tier: g.tier.clone(),
    }
}

fn ownership_notification_dto(
    n: &OwnershipTransitionNotification,
) -> AgentOwnershipNotificationDto {
    AgentOwnershipNotificationDto {
        id: n.id.to_string(),
        transition_id: n.transition_id.to_string(),
        agent_member_id: n.agent_member_id.to_string(),
        transition_kind: n.transition_kind.as_str(),
        team_memory_allowed: n.team_memory_allowed,
        remaining_grants: n.remaining_grants.iter().map(grant_notice_dto).collect(),
        summary_line: n.summary_line.clone(),
        created_at_ms: n.created_at_ms,
        read_at_ms: n.read_at_ms,
    }
}

/// Emit thin personal-channel realtime frames for each ownership transition notification
/// inside the same DB transaction. Listed in `momo-relay/tests/room_event_inventory.rs`.
/// Carries zero channel names, zero channel IDs, and zero secrets.
async fn emit_ownership_transition_notifications_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    notifications: &[OwnershipTransitionNotification],
) -> Result<(), DbError> {
    for notice in notifications {
        let channel = read_state_channel(notice.recipient_member_id);
        let data = json!({
            "type": OWNERSHIP_TRANSITION_NOTIFIED_EVENT,
            "v": 1,
            "ts": notice.created_at_ms,
            "payload": {
                "workspace_id": workspace_id.to_string(),
                "notification_id": notice.id.to_string(),
                "transition_id": notice.transition_id.to_string(),
                "agent_member_id": notice.agent_member_id.to_string(),
                "transition_kind": notice.transition_kind.as_str(),
                "remaining_grant_count": notice.remaining_grants.len(),
                "team_memory_allowed": notice.team_memory_allowed,
                "created_at_ms": notice.created_at_ms,
            },
        });
        let envelope = BroadcastPayload {
            idempotency_key: Some(format!(
                "{channel}:agent_ownership_transition:{}:{}",
                notice.transition_id, notice.recipient_member_id
            )),
            channel,
            data,
            version: None,
        };
        let payload = serde_json::to_value(envelope)
            .expect("agent ownership transition notification broadcast serializes");
        emit_outbox(
            &mut *conn,
            workspace_id,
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

/// `POST /v1/workspaces/{ws}/agents/{agent}/transfer-to-team`
pub async fn transfer_to_team(
    State(state): State<AppState>,
    Path((raw_workspace, raw_agent)): Path<(String, String)>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Json(req): Json<TransferAgentToTeamRequest>,
) -> Result<(HeaderMap, Json<AgentOwnershipTransitionResponse>), ApiError> {
    if !state.agent_promotion_enabled {
        return Err(ApiError::not_found("not found"));
    }
    let workspace_id = require_full_human_session(&principal, full.as_ref(), &raw_workspace)?;
    let agent_member_id = path_uuid(&raw_agent, "invalid agent id")?;
    let retention = TransferRetentionInput {
        keep_personal_subscription: req.keep_personal_subscription,
        keep_personal_key: req.keep_personal_key,
        owner_pays_confirmed: req.owner_pays_confirmed,
    };
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;

    let outcome = settle_db(
        "agent_promotion.transfer_to_team",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let outcome = match transfer_agent_to_team_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    retention,
                    agent_default_ok,
                )
                .await?
                {
                    Ok(outcome) => outcome,
                    Err(refusal) => return Ok(Err(map_transition_refusal(refusal))),
                };
                emit_ownership_transition_notifications_in_tx(
                    conn,
                    workspace_id,
                    &outcome.notifications,
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_ACTION_AGENT_TRANSFERRED_TO_TEAM)
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema(
                            AUDIT_SCHEMA_AGENT_OWNERSHIP_TRANSITION,
                            ownership_transition_audit_detail(&outcome),
                        ),
                )
                .await?;
                Ok(Ok(outcome))
            })
        })
        .await,
    )?;

    Ok((no_store_headers(), Json(transition_response_dto(&outcome))))
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/revert-to-personal`
pub async fn revert_to_personal(
    State(state): State<AppState>,
    Path((raw_workspace, raw_agent)): Path<(String, String)>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Json(_req): Json<RevertAgentToPersonalRequest>,
) -> Result<(HeaderMap, Json<AgentOwnershipTransitionResponse>), ApiError> {
    if !state.agent_promotion_enabled {
        return Err(ApiError::not_found("not found"));
    }
    let workspace_id = require_full_human_session(&principal, full.as_ref(), &raw_workspace)?;
    let agent_member_id = path_uuid(&raw_agent, "invalid agent id")?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);
    let agent_default_ok = state.memory_operator_switches.agent_default_enabled;

    let outcome = settle_db(
        "agent_promotion.revert_to_personal",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let outcome = match revert_agent_to_personal_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    agent_default_ok,
                )
                .await?
                {
                    Ok(outcome) => outcome,
                    Err(refusal) => return Ok(Err(map_transition_refusal(refusal))),
                };
                emit_ownership_transition_notifications_in_tx(
                    conn,
                    workspace_id,
                    &outcome.notifications,
                )
                .await?;
                write_audit(
                    conn,
                    &AuditEntry::new(workspace_id, AUDIT_ACTION_AGENT_REVERTED_TO_PERSONAL)
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema(
                            AUDIT_SCHEMA_AGENT_OWNERSHIP_TRANSITION,
                            ownership_transition_audit_detail(&outcome),
                        ),
                )
                .await?;
                Ok(Ok(outcome))
            })
        })
        .await,
    )?;

    Ok((no_store_headers(), Json(transition_response_dto(&outcome))))
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/personal-connections/detach`
pub async fn detach_personal_connections(
    State(state): State<AppState>,
    Path((raw_workspace, raw_agent)): Path<(String, String)>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
    Json(req): Json<DetachPersonalConnectionsRequest>,
) -> Result<(HeaderMap, Json<DetachPersonalConnectionsResponse>), ApiError> {
    let workspace_id = require_full_human_session(&principal, full.as_ref(), &raw_workspace)?;
    let agent_member_id = path_uuid(&raw_agent, "invalid agent id")?;
    let input = DetachPersonalConnectionsInput {
        detach_personal_subscription: req.detach_personal_subscription,
        detach_personal_key: req.detach_personal_key,
    };
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let outcome = settle_db(
        "agent_promotion.detach_personal_connections",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let outcome = match detach_retained_personal_connections_in_tx(
                    conn,
                    workspace_id,
                    agent_member_id,
                    actor_member_id,
                    input,
                )
                .await?
                {
                    Ok(outcome) => outcome,
                    Err(refusal) => return Ok(Err(map_transition_refusal(refusal))),
                };
                if outcome.changed {
                    write_audit(
                        conn,
                        &AuditEntry::new(workspace_id, AUDIT_ACTION_PERSONAL_CONNECTION_DETACHED)
                            .by(actor_member_id)
                            .about(agent_member_id)
                            .target("agent", agent_member_id)
                            .via_token(via_token_id)
                            .with_schema(
                                AUDIT_SCHEMA_AGENT_OWNERSHIP_TRANSITION,
                                json!({
                                    "transition_id": outcome.transition_id,
                                    "connections": connections_dto(&outcome.connections),
                                }),
                            ),
                    )
                    .await?;
                }
                Ok(Ok(outcome))
            })
        })
        .await,
    )?;

    Ok((no_store_headers(), Json(detach_response_dto(&outcome))))
}

/// `GET /v1/workspaces/{ws}/agent-ownership-notifications`
pub async fn list_ownership_notifications(
    State(state): State<AppState>,
    Path(raw_workspace): Path<String>,
    Query(query): Query<OwnershipNotificationQuery>,
    Extension(principal): Extension<Principal>,
    full: Option<Extension<FullPersonSession>>,
) -> Result<(HeaderMap, Json<AgentOwnershipNotificationListResponse>), ApiError> {
    let workspace_id = require_full_human_session(&principal, full.as_ref(), &raw_workspace)?;
    let limit = query
        .limit
        .unwrap_or(DEFAULT_OWNERSHIP_NOTIFICATION_LIMIT)
        .clamp(1, MAX_OWNERSHIP_NOTIFICATION_LIMIT);
    let viewer_id = principal.member_id;

    let notifications = settle_db(
        "agent_promotion.list_ownership_notifications",
        agent_tenant_tx(&state.pool, workspace_id, move |conn| {
            Box::pin(async move {
                let rows = list_ownership_transition_notifications_in_tx(
                    conn,
                    workspace_id,
                    viewer_id,
                    limit,
                )
                .await?;
                Ok(Ok(rows))
            })
        })
        .await,
    )?;

    Ok((
        no_store_headers(),
        Json(AgentOwnershipNotificationListResponse {
            schema: SCHEMA_OWNERSHIP_NOTIFICATIONS,
            notifications: notifications
                .iter()
                .map(ownership_notification_dto)
                .collect(),
        }),
    ))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::PrincipalKind;

    #[test]
    fn request_dtos_reject_unknown_fields() {
        let bad_propose: Result<CreateAgentPromotionProposalRequest, _> =
            serde_json::from_str(r#"{"actingRole":"owner","classification":"team"}"#);
        assert!(bad_propose.is_err());

        let bad_decide: Result<DecideAgentPromotionRequest, _> = serde_json::from_str(
            r#"{"decision":"approve","ownerHumanId":"00000000-0000-0000-0000-000000000001"}"#,
        );
        assert!(bad_decide.is_err());

        let bad_transfer: Result<TransferAgentToTeamRequest, _> =
            serde_json::from_str(r#"{"keepPersonalApp":true,"ownerPaysConfirmed":true}"#);
        assert!(
            bad_transfer.is_err(),
            "transfer must reject keepPersonalApp (personal app is always closed on transfer)"
        );

        let bad_revert: Result<RevertAgentToPersonalRequest, _> =
            serde_json::from_str(r#"{"force":true}"#);
        assert!(bad_revert.is_err());

        let bad_detach: Result<DetachPersonalConnectionsRequest, _> =
            serde_json::from_str(r#"{"detachPersonalKey":true,"revokeLink":true}"#);
        assert!(bad_detach.is_err());
    }

    #[test]
    fn full_human_session_refuses_agents_dev_tokens_and_other_workspaces() {
        let ws = Uuid::new_v4();
        let other = Uuid::new_v4();
        let human = Principal {
            member_id: Uuid::new_v4(),
            workspace_id: ws,
            kind: PrincipalKind::Human,
            token_id: None,
            scopes: vec![],
        };
        let agent = Principal {
            kind: PrincipalKind::Agent,
            ..human.clone()
        };
        assert!(require_full_human_session(
            &human,
            Some(&Extension(FullPersonSession)),
            &ws.to_string()
        )
        .is_ok());
        assert!(require_full_human_session(&human, None, &ws.to_string()).is_err());
        assert!(require_full_human_session(
            &agent,
            Some(&Extension(FullPersonSession)),
            &ws.to_string()
        )
        .is_err());
        assert!(require_full_human_session(
            &human,
            Some(&Extension(FullPersonSession)),
            &other.to_string()
        )
        .is_err());
    }

    #[test]
    fn response_and_audit_preserve_wire_co_managing_owner_keys() {
        let proposal_id = Uuid::from_u128(1);
        let agent_id = Uuid::from_u128(2);
        let owner_id = Uuid::from_u128(3);
        let outcome = PromotionOutcome {
            proposal_id,
            agent_member_id: agent_id,
            owner_member_id: owner_id,
            status: momo_agent::PromotionProposalStatus::Promoted,
            classification: momo_agent::AgentClassification::Team,
            team_co_owner: Some(owner_id),
            sole_admin_self_promotion: false,
            promoted: true,
            promoted_now: true,
            changed: true,
            decisions: vec![],
            connections: None,
        };
        let wire = serde_json::to_value(response_dto(&outcome)).expect("serialize response");
        assert_eq!(wire["coManagingOwnerId"], json!(owner_id.to_string()));

        let audit = promotion_promoted_audit_detail(
            outcome.proposal_id,
            outcome.team_co_owner,
            outcome.sole_admin_self_promotion,
            json!(outcome.connections.as_ref().map(connections_dto)),
        );
        assert_eq!(audit["co_managing_owner_id"], json!(owner_id.to_string()));
    }
}
