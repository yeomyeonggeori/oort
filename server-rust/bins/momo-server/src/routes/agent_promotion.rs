//! Personal-to-team agent promotion routes (#7756 · 승2).
//!
//! ```text
//! POST /v1/workspaces/{ws}/agents/{agent}/promotion-proposals
//! POST /v1/workspaces/{ws}/agents/{agent}/promotion-proposals/{proposal}/decisions
//! ```
//!
//! Grounded in ADR-0229 D1-4 · R13~R15 · D3 (「처음 값은 꺼짐」), ADR-0228 D1,
//! and ADR-0198 증보 3 D9.
//!
//! * **Full human app session only.** Absent from agent, developer-token, push, and
//!   work-host allow-lists; every handler checks [`require_human`] and [`FullPersonSession`].
//! * **Default-off switch.** When `state.agent_promotion_enabled` is `false`, both routes
//!   return `404 Not Found` before opening a DB transaction (0 proposals, 0 promotions).

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::{Extension, Json};
use momo_agent::{
    decide_agent_promotion_in_tx, promotion_promoted_audit_detail, propose_agent_promotion_in_tx,
    PromotionConnectionOutcome, PromotionDecisionKind, PromotionDecisionRecord,
    PromotionDecisionRole, PromotionOutcome, PromotionRefusal, PromotionRetentionInput,
    AUDIT_ACTION_AGENT_PROMOTION_DECIDED, AUDIT_ACTION_AGENT_PROMOTION_PROMOTED,
    AUDIT_ACTION_AGENT_PROMOTION_PROPOSED, AUDIT_SCHEMA_AGENT_PROMOTION, CODE_ACTING_ROLE_REQUIRED,
    CODE_CLASSIFICATION_PENDING, CODE_OWNER_ONLY_CONNECTION_SELECTION,
    CODE_OWNER_PAYS_CONFIRMATION_REQUIRED, CODE_PERSONAL_AGENT_REQUIRED,
    CODE_PROMOTION_DECISION_EXISTS, CODE_PROMOTION_OWNER_INACTIVE, CODE_PROMOTION_PROPOSAL_CLOSED,
    CODE_PROMOTION_PROPOSAL_EXISTS, CODE_SECOND_ADMIN_REQUIRED,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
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
