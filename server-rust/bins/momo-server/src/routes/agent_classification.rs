//! Joint confirmation of pending legacy agent classifications (#7659 · 아10 ②).
//!
//! Grounded in ADR-0229 D1-2 · R01 · R02 · 「아10 · 분류 이관」 and
//! ADR-0198 증보 3 D8 (Accepted).
//!
//! ```text
//! GET  /v1/workspaces/{ws}/agents/pending-classifications
//! POST /v1/workspaces/{ws}/agents/{agent}/classification-confirmations
//! ```
//!
//! ## Security doors & invariants
//!
//! 1. **Full human app session only.** Absent from `required_agent_scope`,
//!    `required_dev_scope`, `work_host_auth`, and narrow push-token tables; every
//!    handler additionally checks [`require_human`] and [`FullPersonSession`].
//! 2. **Strict workspace & role boundaries.** Never consults installation
//!    operator email lists (`platform_admin_emails`). Other-workspace admins,
//!    ordinary non-designated members, guests, agents, and pure installation
//!    operators are refused with 403 and zero writes.
//! 3. **Two-party agreement before mutation.** A single confirmation or two
//!    mismatching confirmations never alter `agent` and write zero settlement
//!    audits. Only when both required live-qualified parties agree on the exact
//!    same `(classification, evidence)` does `agent` transition once from
//!    `pending` to `classified` alongside one `agent.classification.settled`
//!    audit entry in the same transaction.

use axum::extract::{Path, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::{Extension, Json};
use momo_agent::{
    classification_settlement_audit_detail, confirm_agent_classification_in_tx,
    list_pending_classifications_in_tx, AgentClassification, ClassificationConfirmRefusal,
    ClassificationConfirmationOutcome, ClassificationConfirmationRecord, ClassificationEvidence,
    PendingClassificationAgentView, AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED,
    AUDIT_SCHEMA_AGENT_CLASSIFICATION_SETTLED, CODE_CLASSIFICATION_ALREADY_SETTLED,
    CODE_CLASSIFICATION_EVIDENCE_MISMATCH, CODE_CLASSIFICATION_OWNER_REQUIRED,
    CODE_CLASSIFICATION_REVERT_NOT_ALLOWED,
};
use momo_auth::Principal;
use momo_db::audit::{write_audit, AuditEntry};
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::auth::FullPersonSession;
use crate::dto::AgentOwnerDto;
use crate::error::ApiError;
use crate::routes::shared::{
    agent_tenant_tx, audit_via_token_id, path_uuid, require_human, settle_db, workspace_scope,
};
use crate::AppState;

const HUMAN_FULL_SESSION_ONLY: &str =
    "pending agent classification review requires a person's app session";
const SCHEMA_PENDING_LIST: &str = "momo.agent.pending_classifications.v1";
const SCHEMA_CONFIRMATION: &str = "momo.agent.classification_confirmation.v1";

fn no_store_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers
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

fn map_refusal(refusal: ClassificationConfirmRefusal) -> ApiError {
    match refusal {
        ClassificationConfirmRefusal::Forbidden => {
            ApiError::forbidden("workspace admin or designated manager required")
        }
        ClassificationConfirmRefusal::AgentNotFound => ApiError::not_found("agent not found"),
        ClassificationConfirmRefusal::EvidenceMismatch => ApiError::coded(
            StatusCode::BAD_REQUEST,
            CODE_CLASSIFICATION_EVIDENCE_MISMATCH,
            "evidence does not match the requested classification",
        ),
        ClassificationConfirmRefusal::OwnerRequiredForPersonal => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CLASSIFICATION_OWNER_REQUIRED,
            "an agent without an active designated human owner cannot be classified as personal",
        ),
        ClassificationConfirmRefusal::RevertNotAllowedWithoutPromotionHistory => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CLASSIFICATION_REVERT_NOT_ALLOWED,
            "a team agent without promotion history cannot be reverted to personal",
        ),
        ClassificationConfirmRefusal::AlreadySettled => ApiError::coded(
            StatusCode::CONFLICT,
            CODE_CLASSIFICATION_ALREADY_SETTLED,
            "agent classification is already settled",
        ),
    }
}

// ---------------------------------------------------------------------------
// Wire DTOs (closed request and closed enum projections)
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConfirmAgentClassificationRequest {
    pub classification: String,
    pub evidence: String,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ClassificationConfirmationRecordDto {
    pub role: &'static str,
    pub confirmed_by_member_id: String,
    pub classification: &'static str,
    pub evidence: &'static str,
    pub confirmed_at_ms: i64,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingClassificationAgentDto {
    pub agent_id: String,
    pub handle: String,
    pub display_name: String,
    pub classification_status: &'static str,
    pub pending_reason: &'static str,
    pub invocation_scope: &'static str,
    pub execution_place: &'static str,
    pub auth_location: &'static str,
    pub designated_manager: Option<AgentOwnerDto>,
    pub can_set_personal: bool,
    pub required_roles: [&'static str; 2],
    pub confirmations: Vec<ClassificationConfirmationRecordDto>,
    pub confirmation_state: &'static str,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct PendingClassificationListResponse {
    pub schema: &'static str,
    pub items: Vec<PendingClassificationAgentDto>,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ConfirmAgentClassificationResponse {
    pub schema: &'static str,
    pub agent_id: String,
    pub classification: Option<&'static str>,
    pub classification_status: &'static str,
    pub classification_source: Option<String>,
    pub pending_reason: Option<&'static str>,
    #[serde(rename = "coManagingOwnerId")]
    pub team_co_owner: Option<String>,
    pub settled: bool,
    pub changed: bool,
    pub confirmation_state: &'static str,
    pub confirmations: Vec<ClassificationConfirmationRecordDto>,
}

fn confirmation_record_dto(
    record: &ClassificationConfirmationRecord,
) -> ClassificationConfirmationRecordDto {
    ClassificationConfirmationRecordDto {
        role: record.role.as_str(),
        confirmed_by_member_id: record.confirmed_by_member_id.to_string(),
        classification: record.classification.as_str(),
        evidence: record.evidence.as_str(),
        confirmed_at_ms: record.confirmed_at_ms,
    }
}

fn pending_agent_dto(view: &PendingClassificationAgentView) -> PendingClassificationAgentDto {
    let designated_manager =
        view.designated_manager
            .as_ref()
            .map(|(id, display_name)| AgentOwnerDto {
                id: id.to_string(),
                display_name: display_name.clone(),
            });
    let can_set_personal = designated_manager.is_some();
    PendingClassificationAgentDto {
        agent_id: view.agent_id.to_string(),
        handle: view.handle.clone(),
        display_name: view.display_name.clone(),
        classification_status: view.axes.classification_status.as_str(),
        pending_reason: view.pending_reason.as_str(),
        invocation_scope: view.axes.invocation_scope.as_str(),
        execution_place: view.axes.execution_place.as_str(),
        auth_location: view.axes.auth_location.as_str(),
        designated_manager,
        can_set_personal,
        required_roles: [
            view.required_roles[0].as_str(),
            view.required_roles[1].as_str(),
        ],
        confirmations: view
            .confirmations
            .iter()
            .map(confirmation_record_dto)
            .collect(),
        confirmation_state: view.confirmation_state.as_str(),
    }
}

fn confirm_response_dto(
    outcome: &ClassificationConfirmationOutcome,
) -> ConfirmAgentClassificationResponse {
    ConfirmAgentClassificationResponse {
        schema: SCHEMA_CONFIRMATION,
        agent_id: outcome.agent_id.to_string(),
        classification: outcome.classification.map(AgentClassification::as_str),
        classification_status: outcome.classification_status.as_str(),
        classification_source: outcome.classification_source.clone(),
        pending_reason: outcome.pending_reason.map(|r| r.as_str()),
        team_co_owner: outcome.team_co_owner().map(|id| id.to_string()),
        settled: outcome.settled,
        changed: outcome.changed,
        confirmation_state: outcome.confirmation_state.as_str(),
        confirmations: outcome
            .confirmations
            .iter()
            .map(confirmation_record_dto)
            .collect(),
    }
}

fn parse_confirm_request(
    req: &ConfirmAgentClassificationRequest,
) -> Result<(AgentClassification, ClassificationEvidence), ApiError> {
    let classification = AgentClassification::parse(&req.classification)
        .ok_or_else(|| ApiError::bad_request("classification must be one of personal, team"))?;
    let evidence = ClassificationEvidence::parse(&req.evidence).ok_or_else(|| {
        ApiError::bad_request(
            "evidence must be one of legacy_personal_alias, legacy_assigned_key, \
             legacy_owner_subscription, legacy_team_registration, legacy_cohosted_hermes, \
             legacy_team_hosted",
        )
    })?;
    if !evidence.matches_classification(classification) {
        return Err(map_refusal(ClassificationConfirmRefusal::EvidenceMismatch));
    }
    Ok((classification, evidence))
}

// ---------------------------------------------------------------------------
// Handlers
// ---------------------------------------------------------------------------

/// `GET /v1/workspaces/{ws}/agents/pending-classifications`
pub async fn list_pending(
    State(state): State<AppState>,
    Path(raw_workspace): Path<String>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
) -> Result<(HeaderMap, Json<PendingClassificationListResponse>), ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &raw_workspace)?;
    let actor_member_id = principal.member_id;

    let result = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            Ok(
                list_pending_classifications_in_tx(conn, workspace_id, actor_member_id)
                    .await?
                    .map_err(map_refusal),
            )
        })
    })
    .await;

    let items = settle_db("agent_classification.list_pending", result)?
        .iter()
        .map(pending_agent_dto)
        .collect();

    Ok((
        no_store_headers(),
        Json(PendingClassificationListResponse {
            schema: SCHEMA_PENDING_LIST,
            items,
        }),
    ))
}

/// `POST /v1/workspaces/{ws}/agents/{agent}/classification-confirmations`
pub async fn confirm(
    State(state): State<AppState>,
    Path((raw_workspace, raw_agent)): Path<(String, String)>,
    Extension(principal): Extension<Principal>,
    full_person_session: Option<Extension<FullPersonSession>>,
    Json(req): Json<ConfirmAgentClassificationRequest>,
) -> Result<(HeaderMap, Json<ConfirmAgentClassificationResponse>), ApiError> {
    let workspace_id =
        require_full_human_session(&principal, full_person_session.as_ref(), &raw_workspace)?;
    let agent_member_id = path_uuid(&raw_agent, "invalid agent id")?;
    let (classification, evidence) = parse_confirm_request(&req)?;
    let actor_member_id = principal.member_id;
    let via_token_id = audit_via_token_id(&principal);

    let result = agent_tenant_tx(&state.pool, workspace_id, move |conn| {
        Box::pin(async move {
            let outcome = match confirm_agent_classification_in_tx(
                conn,
                workspace_id,
                agent_member_id,
                actor_member_id,
                classification,
                evidence,
            )
            .await?
            {
                Ok(outcome) => outcome,
                Err(refusal) => return Ok(Err(map_refusal(refusal))),
            };

            if outcome.settled_now {
                let audit =
                    AuditEntry::new(workspace_id, AUDIT_ACTION_AGENT_CLASSIFICATION_SETTLED)
                        .by(actor_member_id)
                        .about(agent_member_id)
                        .target("agent", agent_member_id)
                        .via_token(via_token_id)
                        .with_schema(
                            AUDIT_SCHEMA_AGENT_CLASSIFICATION_SETTLED,
                            classification_settlement_audit_detail(&outcome),
                        );
                write_audit(conn, &audit).await?;
            }

            Ok(Ok(outcome))
        })
    })
    .await;

    let outcome = settle_db("agent_classification.confirm", result)?;
    Ok((no_store_headers(), Json(confirm_response_dto(&outcome))))
}

#[cfg(test)]
mod tests {
    use super::*;
    use momo_auth::PrincipalKind;

    #[test]
    fn confirm_request_rejects_unknown_fields_and_mismatched_evidence() {
        // Attempting to smuggle ownerHumanId or invocationScope fails closed at deserialization.
        let with_owner: Result<ConfirmAgentClassificationRequest, _> = serde_json::from_str(
            r#"{"classification":"personal","evidence":"legacy_assigned_key","ownerHumanId":"00000000-0000-0000-0000-000000000001"}"#,
        );
        assert!(with_owner.is_err());

        let valid: ConfirmAgentClassificationRequest = serde_json::from_str(
            r#"{"classification":"personal","evidence":"legacy_assigned_key"}"#,
        )
        .expect("valid request parses");
        assert_eq!(
            parse_confirm_request(&valid).expect("matching pair accepted"),
            (
                AgentClassification::Personal,
                ClassificationEvidence::LegacyAssignedKey
            )
        );

        let mismatched = ConfirmAgentClassificationRequest {
            classification: "personal".to_string(),
            evidence: "legacy_team_registration".to_string(),
        };
        assert!(parse_confirm_request(&mismatched).is_err());

        let unknown_evidence = ConfirmAgentClassificationRequest {
            classification: "team".to_string(),
            evidence: "free_form".to_string(),
        };
        assert!(parse_confirm_request(&unknown_evidence).is_err());
    }

    #[test]
    fn full_human_session_gate_refuses_agents_dev_tokens_and_other_workspaces() {
        let ws = Uuid::new_v4();
        let other_ws = Uuid::new_v4();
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
            &ws.to_string(),
        )
        .is_ok());
        // Dev token (missing FullPersonSession) -> refused.
        assert!(require_full_human_session(&human, None, &ws.to_string()).is_err());
        // Agent principal -> refused even if FullPersonSession were somehow attached.
        assert!(require_full_human_session(
            &agent,
            Some(&Extension(FullPersonSession)),
            &ws.to_string(),
        )
        .is_err());
        // Cross-workspace token -> refused.
        assert!(require_full_human_session(
            &human,
            Some(&Extension(FullPersonSession)),
            &other_ws.to_string(),
        )
        .is_err());
    }
}
