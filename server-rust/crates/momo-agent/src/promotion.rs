//! Personal-to-team agent promotion (#7756 · 승2).
//!
//! Grounded in ADR-0229 D1-4 · R13~R15 · D3, ADR-0228 D1, and ADR-0198 증보 3 D9.
//!
//! Split along the natural boundary for review or staged landing:
//! * **Part 1 — Proposal & Two-Role Decisions**: proposal creation, role/qualification
//!   checks, sole-admin dual-role enforcement, and pure verdict evaluation
//!   ([`evaluate_promotion_decisions`]).
//! * **Part 2 — Connection Handling & Classification Transition**: detaching unselected
//!   personal subscription/key/app connections, recording owner-pays-confirmed retentions
//!   without deleting owner credentials/grants, flipping `agent.classification` to `team`
//!   with the owner recorded as the team co-managing owner, and blocking personal app reads
//!   while team ([`blocks_personal_app_reads_while_team_in_tx`]).

use std::collections::BTreeSet;

use chrono::{DateTime, Utc};
use momo_db::DbError;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::{
    active_co_managing_owner_in_tx, apply_personal_to_team_promotion_on_agent_in_tx,
    apply_revert_to_personal_on_agent_in_tx, apply_team_transfer_on_agent_in_tx,
    co_managing_owner_authorizes, detach_personal_subscription_on_agent_in_tx,
    member_qualification_in_tx, parse_stored_classification, AgentClassification,
    AgentClassificationStatus, ClassificationSource, MemberQualificationFacts,
    RegistrationCallerRole,
};

pub const AUDIT_ACTION_AGENT_PROMOTION_PROPOSED: &str = "agent.promotion.proposed";
pub const AUDIT_ACTION_AGENT_PROMOTION_DECIDED: &str = "agent.promotion.decided";
pub const AUDIT_ACTION_AGENT_PROMOTION_PROMOTED: &str = "agent.promotion.promoted";
pub const AUDIT_SCHEMA_AGENT_PROMOTION: &str = "momo.agent.promotion.v1";

pub const CODE_PERSONAL_AGENT_REQUIRED: &str = "personal_agent_required";
pub const CODE_PROMOTION_PROPOSAL_EXISTS: &str = "promotion_proposal_exists";
pub const CODE_PROMOTION_PROPOSAL_CLOSED: &str = "promotion_proposal_closed";
pub const CODE_PROMOTION_DECISION_EXISTS: &str = "promotion_decision_already_recorded";
pub const CODE_OWNER_ONLY_CONNECTION_SELECTION: &str = "owner_only_connection_selection";
pub const CODE_OWNER_PAYS_CONFIRMATION_REQUIRED: &str = "owner_pays_confirmation_required";
pub const CODE_SECOND_ADMIN_REQUIRED: &str = "second_admin_required";
pub const CODE_ACTING_ROLE_REQUIRED: &str = "acting_role_required";
pub const CODE_PROMOTION_OWNER_INACTIVE: &str = "promotion_owner_inactive";

pub const AUDIT_ACTION_AGENT_TRANSFERRED_TO_TEAM: &str = "agent.ownership.transferred_to_team";
pub const AUDIT_ACTION_AGENT_REVERTED_TO_PERSONAL: &str = "agent.ownership.reverted_to_personal";
pub const AUDIT_ACTION_PERSONAL_CONNECTION_DETACHED: &str =
    "agent.ownership.personal_connection_detached";
pub const AUDIT_SCHEMA_AGENT_OWNERSHIP_TRANSITION: &str = "momo.agent.ownership_transition.v1";
pub const OWNERSHIP_TRANSITION_NOTIFIED_EVENT: &str = "agent.ownership_transition.notified";

pub const CODE_PROMOTION_HISTORY_REQUIRED: &str = "promotion_history_required";
pub const CODE_PERSONAL_CONNECTION_SELECTION_REQUIRED: &str =
    "personal_connection_selection_required";
pub const CODE_PERSONAL_CONNECTION_OWNER_REQUIRED: &str = "personal_connection_owner_required";

// ===========================================================================
// Part 1 — Proposal & Two-Role Decisions
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromotionDecisionRole {
    Owner,
    WorkspaceAdmin,
}

impl PromotionDecisionRole {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::WorkspaceAdmin => "workspace_admin",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "owner" => Some(Self::Owner),
            "workspace_admin" => Some(Self::WorkspaceAdmin),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromotionDecisionKind {
    Approve,
    Reject,
}

impl PromotionDecisionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Approve => "approve",
            Self::Reject => "reject",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "approve" => Some(Self::Approve),
            "reject" => Some(Self::Reject),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromotionProposalStatus {
    Pending,
    Promoted,
    Rejected,
}

impl PromotionProposalStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Promoted => "promoted",
            Self::Rejected => "rejected",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "promoted" => Some(Self::Promoted),
            "rejected" => Some(Self::Rejected),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct PromotionRetentionInput {
    pub keep_personal_subscription: bool,
    pub keep_personal_key: bool,
    pub keep_personal_app: bool,
    pub owner_pays_confirmed: bool,
}

impl PromotionRetentionInput {
    pub const fn any_kept(self) -> bool {
        self.keep_personal_subscription || self.keep_personal_key || self.keep_personal_app
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromotionDecisionRecord {
    pub role: PromotionDecisionRole,
    pub decided_by_member_id: Uuid,
    pub decision: PromotionDecisionKind,
    pub retention: PromotionRetentionInput,
    pub decided_at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct QualifiedPromotionDecision {
    pub record: PromotionDecisionRecord,
    pub is_live_qualified: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromotionConnectionOutcome {
    pub personal_subscription: String,
    pub personal_key: String,
    pub personal_app: String,
    pub owner_pays_confirmed: bool,
    pub retained_personal_link_id: Option<Uuid>,
    pub retained_app_owner_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PromotionOutcome {
    pub proposal_id: Uuid,
    pub agent_member_id: Uuid,
    pub owner_member_id: Uuid,
    pub status: PromotionProposalStatus,
    pub classification: AgentClassification,
    pub team_co_owner: Option<Uuid>,
    pub sole_admin_self_promotion: bool,
    pub promoted: bool,
    pub promoted_now: bool,
    pub changed: bool,
    pub decisions: Vec<PromotionDecisionRecord>,
    pub connections: Option<PromotionConnectionOutcome>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromotionVerdict {
    Pending,
    Rejected,
    Promote {
        retention: PromotionRetentionInput,
        sole_admin_self_promotion: bool,
    },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PromotionRefusal {
    Forbidden,
    AgentNotFound,
    ProposalNotFound,
    ClassificationPending,
    PersonalAgentRequired,
    OwnerInactive,
    ActingRoleRequired,
    OwnerOnlyConnectionSelection,
    OwnerPaysConfirmationRequired,
    ProposalAlreadyPending,
    ProposalClosed,
    DecisionAlreadyRecorded,
    SecondAdminRequired,
}

/// Pure caller role resolver (R13 · R14).
pub fn resolve_promotion_caller_role(
    caller_member_id: Uuid,
    caller_qual: Option<MemberQualificationFacts>,
    owner_member_id: Uuid,
    requested_role: Option<PromotionDecisionRole>,
) -> Result<PromotionDecisionRole, PromotionRefusal> {
    let Some(qual) = caller_qual else {
        return Err(PromotionRefusal::Forbidden);
    };
    if !qual.is_active_non_guest_human() {
        return Err(PromotionRefusal::Forbidden);
    }
    let is_owner = caller_member_id == owner_member_id;
    let is_admin = qual.role.is_some_and(|r| r.is_admin());
    match requested_role {
        Some(PromotionDecisionRole::Owner) => {
            if is_owner {
                Ok(PromotionDecisionRole::Owner)
            } else {
                Err(PromotionRefusal::Forbidden)
            }
        }
        Some(PromotionDecisionRole::WorkspaceAdmin) => {
            if is_admin {
                Ok(PromotionDecisionRole::WorkspaceAdmin)
            } else {
                Err(PromotionRefusal::Forbidden)
            }
        }
        None => match (is_owner, is_admin) {
            (true, false) => Ok(PromotionDecisionRole::Owner),
            (false, true) => Ok(PromotionDecisionRole::WorkspaceAdmin),
            (true, true) => Err(PromotionRefusal::ActingRoleRequired),
            (false, false) => Err(PromotionRefusal::Forbidden),
        },
    }
}

/// Pure connection-selection gate (R15): only the owner may keep connections and must
/// explicitly re-confirm owner-pays whenever keeping any connection.
pub fn validate_promotion_retention(
    role: PromotionDecisionRole,
    decision: PromotionDecisionKind,
    retention: PromotionRetentionInput,
) -> Result<(), PromotionRefusal> {
    if role != PromotionDecisionRole::Owner
        && (retention.any_kept() || retention.owner_pays_confirmed)
    {
        return Err(PromotionRefusal::OwnerOnlyConnectionSelection);
    }
    if decision == PromotionDecisionKind::Reject
        && (retention.any_kept() || retention.owner_pays_confirmed)
    {
        return Err(PromotionRefusal::OwnerPaysConfirmationRequired);
    }
    if decision == PromotionDecisionKind::Approve
        && retention.any_kept()
        && !retention.owner_pays_confirmed
    {
        return Err(PromotionRefusal::OwnerPaysConfirmationRequired);
    }
    Ok(())
}

/// Pure two-role settlement evaluator (R14 · ADR-0198 D9).
pub fn evaluate_promotion_decisions(
    owner_member_id: Uuid,
    owner_is_live_qualified: bool,
    active_admin_count: i64,
    decisions: &[QualifiedPromotionDecision],
) -> PromotionVerdict {
    if decisions
        .iter()
        .any(|d| d.record.decision == PromotionDecisionKind::Reject)
    {
        return PromotionVerdict::Rejected;
    }

    let owner_dec = decisions
        .iter()
        .find(|d| d.record.role == PromotionDecisionRole::Owner);
    let admin_dec = decisions
        .iter()
        .find(|d| d.record.role == PromotionDecisionRole::WorkspaceAdmin);

    let has_owner_approval = owner_dec.is_some_and(|d| {
        d.record.decision == PromotionDecisionKind::Approve
            && d.record.decided_by_member_id == owner_member_id
            && d.is_live_qualified
            && owner_is_live_qualified
    });
    let has_admin_approval = admin_dec.is_some_and(|d| {
        d.record.decision == PromotionDecisionKind::Approve && d.is_live_qualified
    });
    if !has_owner_approval {
        return PromotionVerdict::Pending;
    }
    if !has_admin_approval {
        return PromotionVerdict::Pending;
    }

    let owner_actor = owner_dec.map_or(owner_member_id, |d| d.record.decided_by_member_id);
    let admin_actor = admin_dec.map_or(owner_member_id, |d| d.record.decided_by_member_id);
    let retention = owner_dec.map_or_else(PromotionRetentionInput::default, |d| d.record.retention);
    let sole_admin_self_promotion = if owner_actor == admin_actor {
        if active_admin_count != 1 || owner_actor != owner_member_id {
            return PromotionVerdict::Pending;
        }
        true
    } else {
        false
    };

    if retention.any_kept() && !retention.owner_pays_confirmed {
        return PromotionVerdict::Pending;
    }

    PromotionVerdict::Promote {
        retention,
        sole_admin_self_promotion,
    }
}

struct LockedPromotableAgent {
    classification: Option<AgentClassification>,
    classification_status: AgentClassificationStatus,
    owner_human_id: Option<Uuid>,
    has_subscription: bool,
    uses_owner_key: bool,
    has_connector_owner: bool,
}

async fn lock_agent_for_promotion_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LockedPromotableAgent>, DbError> {
    let Some(row) = sqlx::query(
        "SELECT a.classification, a.classification_status, a.owner_human_id, \
                (a.subscription_harness IS NOT NULL OR a.personal_agent) AS has_subscription, \
                a.uses_owner_key, \
                (a.connector_owner_human_id IS NOT NULL) AS has_connector_owner \
           FROM agent a \
           JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
          FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };

    let raw_class: Option<String> = row.try_get("classification")?;
    let raw_status: String = row.try_get("classification_status")?;
    let (classification, classification_status) =
        parse_stored_classification(raw_class.as_deref(), &raw_status);

    Ok(Some(LockedPromotableAgent {
        classification,
        classification_status,
        owner_human_id: row.try_get("owner_human_id")?,
        has_subscription: row.try_get("has_subscription")?,
        uses_owner_key: row.try_get("uses_owner_key")?,
        has_connector_owner: row.try_get("has_connector_owner")?,
    }))
}

async fn count_active_workspace_admins_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<i64, DbError> {
    sqlx::query_scalar(
        "SELECT count(*)::bigint \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
            AND wm.role IN ('owner', 'admin')",
    )
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

async fn load_proposal_decisions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    proposal_id: Uuid,
) -> Result<Vec<PromotionDecisionRecord>, DbError> {
    let rows = sqlx::query(
        "SELECT decision_role, decided_by_member_id, decision, \
                keep_personal_subscription, keep_personal_key, keep_personal_app, \
                owner_pays_confirmed, decided_at \
           FROM agent_promotion_decision \
          WHERE workspace_id = $1 AND proposal_id = $2 \
          ORDER BY decided_at ASC, decision_role ASC",
    )
    .bind(workspace_id)
    .bind(proposal_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let role_raw: String = row.try_get("decision_role")?;
        let dec_raw: String = row.try_get("decision")?;
        let decided_at: DateTime<Utc> = row.try_get("decided_at")?;
        let (Some(role), Some(decision)) = (
            PromotionDecisionRole::parse(&role_raw),
            PromotionDecisionKind::parse(&dec_raw),
        ) else {
            continue;
        };
        out.push(PromotionDecisionRecord {
            role,
            decided_by_member_id: row.try_get("decided_by_member_id")?,
            decision,
            retention: PromotionRetentionInput {
                keep_personal_subscription: row.try_get("keep_personal_subscription")?,
                keep_personal_key: row.try_get("keep_personal_key")?,
                keep_personal_app: row.try_get("keep_personal_app")?,
                owner_pays_confirmed: row.try_get("owner_pays_confirmed")?,
            },
            decided_at_ms: decided_at.timestamp_millis(),
        });
    }
    Ok(out)
}

async fn qualify_decisions_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    owner_member_id: Uuid,
    decisions: &[PromotionDecisionRecord],
) -> Result<Vec<QualifiedPromotionDecision>, DbError> {
    let mut qualified = Vec::with_capacity(decisions.len());
    for rec in decisions {
        let qual = member_qualification_in_tx(conn, workspace_id, rec.decided_by_member_id).await?;
        let is_live_qualified = match rec.role {
            PromotionDecisionRole::Owner => {
                rec.decided_by_member_id == owner_member_id
                    && qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human)
            }
            PromotionDecisionRole::WorkspaceAdmin => qual.is_some_and(|q| {
                q.is_active_non_guest_human() && q.role.is_some_and(|r| r.is_admin())
            }),
        };
        qualified.push(QualifiedPromotionDecision {
            record: rec.clone(),
            is_live_qualified,
        });
    }
    Ok(qualified)
}

/// Create a promotion proposal and record the proposer's first `approve` decision.
/// A single decision never mutates `agent` or its connections.
pub async fn propose_agent_promotion_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    requested_role: Option<PromotionDecisionRole>,
    retention: PromotionRetentionInput,
) -> Result<Result<PromotionOutcome, PromotionRefusal>, DbError> {
    let actor_qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
    if !actor_qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human) {
        return Ok(Err(PromotionRefusal::Forbidden));
    }

    let Some(agent) = lock_agent_for_promotion_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(PromotionRefusal::AgentNotFound));
    };

    if agent.classification_status != AgentClassificationStatus::Classified {
        return Ok(Err(PromotionRefusal::ClassificationPending));
    }
    if agent.classification != Some(AgentClassification::Personal) {
        return Ok(Err(PromotionRefusal::PersonalAgentRequired));
    }
    let Some(owner_member_id) = agent.owner_human_id else {
        return Ok(Err(PromotionRefusal::OwnerInactive));
    };
    let owner_qual = member_qualification_in_tx(conn, workspace_id, owner_member_id).await?;
    if !owner_qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human) {
        return Ok(Err(PromotionRefusal::OwnerInactive));
    }

    let role = match resolve_promotion_caller_role(
        actor_member_id,
        actor_qual,
        owner_member_id,
        requested_role,
    ) {
        Ok(role) => role,
        Err(refusal) => return Ok(Err(refusal)),
    };

    if let Err(refusal) =
        validate_promotion_retention(role, PromotionDecisionKind::Approve, retention)
    {
        return Ok(Err(refusal));
    }

    let existing_pending: Option<Uuid> = sqlx::query_scalar(
        "SELECT id FROM agent_promotion_proposal \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND status = 'pending'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if existing_pending.is_some() {
        return Ok(Err(PromotionRefusal::ProposalAlreadyPending));
    }

    let proposal_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_promotion_proposal \
           (workspace_id, agent_member_id, owner_member_id, proposed_by_member_id, proposed_role, \
            keep_personal_subscription, keep_personal_key, keep_personal_app, owner_pays_confirmed) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(owner_member_id)
    .bind(actor_member_id)
    .bind(role.as_str())
    .bind(retention.keep_personal_subscription)
    .bind(retention.keep_personal_key)
    .bind(retention.keep_personal_app)
    .bind(retention.owner_pays_confirmed)
    .fetch_one(&mut *conn)
    .await?;

    sqlx::query(
        "INSERT INTO agent_promotion_decision \
           (workspace_id, proposal_id, decision_role, decided_by_member_id, decision, \
            keep_personal_subscription, keep_personal_key, keep_personal_app, owner_pays_confirmed) \
         VALUES ($1, $2, $3, $4, 'approve', $5, $6, $7, $8)",
    )
    .bind(workspace_id)
    .bind(proposal_id)
    .bind(role.as_str())
    .bind(actor_member_id)
    .bind(retention.keep_personal_subscription)
    .bind(retention.keep_personal_key)
    .bind(retention.keep_personal_app)
    .bind(retention.owner_pays_confirmed)
    .execute(&mut *conn)
    .await?;

    let decisions = load_proposal_decisions_in_tx(conn, workspace_id, proposal_id).await?;
    let active_admin_count = count_active_workspace_admins_in_tx(conn, workspace_id).await?;
    let qualified =
        qualify_decisions_in_tx(conn, workspace_id, owner_member_id, &decisions).await?;
    match evaluate_promotion_decisions(owner_member_id, true, active_admin_count, &qualified) {
        PromotionVerdict::Promote {
            retention: owner_retention,
            sole_admin_self_promotion,
        } => {
            let connections = apply_promotion_in_tx(
                conn,
                workspace_id,
                agent_member_id,
                owner_member_id,
                proposal_id,
                &agent,
                owner_retention,
                sole_admin_self_promotion,
            )
            .await?;
            Ok(Ok(PromotionOutcome {
                proposal_id,
                agent_member_id,
                owner_member_id,
                status: PromotionProposalStatus::Promoted,
                classification: AgentClassification::Team,
                team_co_owner: Some(owner_member_id),
                sole_admin_self_promotion,
                promoted: true,
                promoted_now: true,
                changed: true,
                decisions,
                connections: Some(connections),
            }))
        }
        PromotionVerdict::Pending | PromotionVerdict::Rejected => Ok(Ok(PromotionOutcome {
            proposal_id,
            agent_member_id,
            owner_member_id,
            status: PromotionProposalStatus::Pending,
            classification: AgentClassification::Personal,
            team_co_owner: None,
            sole_admin_self_promotion: false,
            promoted: false,
            promoted_now: false,
            changed: true,
            decisions,
            connections: None,
        })),
    }
}

/// Record a decision on an existing promotion proposal. Promotes atomically only when
/// both `owner` and `workspace_admin` approve the exact same proposal.
#[allow(clippy::too_many_arguments)]
pub async fn decide_agent_promotion_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    proposal_id: Uuid,
    actor_member_id: Uuid,
    requested_role: Option<PromotionDecisionRole>,
    decision: PromotionDecisionKind,
    retention: PromotionRetentionInput,
) -> Result<Result<PromotionOutcome, PromotionRefusal>, DbError> {
    let actor_qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
    if !actor_qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human) {
        return Ok(Err(PromotionRefusal::Forbidden));
    }

    let Some(agent) = lock_agent_for_promotion_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(PromotionRefusal::AgentNotFound));
    };

    let Some(prop_row) = sqlx::query(
        "SELECT owner_member_id, status, sole_admin_self_promotion, \
                personal_subscription_state, personal_key_state, personal_app_state, \
                owner_pays_confirmed, retained_personal_link_id, retained_app_owner_id \
           FROM agent_promotion_proposal \
          WHERE workspace_id = $1 AND id = $2 AND agent_member_id = $3 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(proposal_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(Err(PromotionRefusal::ProposalNotFound));
    };

    let owner_member_id: Uuid = prop_row.try_get("owner_member_id")?;
    let status_raw: String = prop_row.try_get("status")?;
    let status =
        PromotionProposalStatus::parse(&status_raw).unwrap_or(PromotionProposalStatus::Rejected);

    let role = match resolve_promotion_caller_role(
        actor_member_id,
        actor_qual,
        owner_member_id,
        requested_role,
    ) {
        Ok(role) => role,
        Err(refusal) => return Ok(Err(refusal)),
    };

    if let Err(refusal) = validate_promotion_retention(role, decision, retention) {
        return Ok(Err(refusal));
    }

    let existing_decisions = load_proposal_decisions_in_tx(conn, workspace_id, proposal_id).await?;

    if status == PromotionProposalStatus::Promoted {
        let team_co_owner =
            active_co_managing_owner_in_tx(conn, workspace_id, agent_member_id).await?;
        let connections = Some(PromotionConnectionOutcome {
            personal_subscription: prop_row
                .try_get::<Option<String>, _>("personal_subscription_state")?
                .unwrap_or_else(|| "none".to_string()),
            personal_key: prop_row
                .try_get::<Option<String>, _>("personal_key_state")?
                .unwrap_or_else(|| "none".to_string()),
            personal_app: prop_row
                .try_get::<Option<String>, _>("personal_app_state")?
                .unwrap_or_else(|| "none".to_string()),
            owner_pays_confirmed: prop_row.try_get("owner_pays_confirmed")?,
            retained_personal_link_id: prop_row.try_get("retained_personal_link_id")?,
            retained_app_owner_id: prop_row.try_get("retained_app_owner_id")?,
        });
        return Ok(Ok(PromotionOutcome {
            proposal_id,
            agent_member_id,
            owner_member_id,
            status: PromotionProposalStatus::Promoted,
            classification: AgentClassification::Team,
            team_co_owner,
            sole_admin_self_promotion: prop_row.try_get("sole_admin_self_promotion")?,
            promoted: true,
            promoted_now: false,
            changed: false,
            decisions: existing_decisions,
            connections,
        }));
    }

    if status == PromotionProposalStatus::Rejected {
        return Ok(Err(PromotionRefusal::ProposalClosed));
    }

    if agent.classification_status != AgentClassificationStatus::Classified {
        return Ok(Err(PromotionRefusal::ClassificationPending));
    }
    if agent.classification != Some(AgentClassification::Personal) {
        return Ok(Err(PromotionRefusal::PersonalAgentRequired));
    }
    if agent.owner_human_id != Some(owner_member_id) {
        return Ok(Err(PromotionRefusal::OwnerInactive));
    }
    let owner_qual = member_qualification_in_tx(conn, workspace_id, owner_member_id).await?;
    let owner_live = owner_qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human);
    if !owner_live {
        return Ok(Err(PromotionRefusal::OwnerInactive));
    }

    if let Some(prev) = existing_decisions.iter().find(|d| d.role == role) {
        if prev.decided_by_member_id == actor_member_id
            && prev.decision == decision
            && prev.retention == retention
        {
            return Ok(Ok(PromotionOutcome {
                proposal_id,
                agent_member_id,
                owner_member_id,
                status: PromotionProposalStatus::Pending,
                classification: AgentClassification::Personal,
                team_co_owner: None,
                sole_admin_self_promotion: false,
                promoted: false,
                promoted_now: false,
                changed: false,
                decisions: existing_decisions,
                connections: None,
            }));
        }
        return Ok(Err(PromotionRefusal::DecisionAlreadyRecorded));
    }

    let active_admin_count = count_active_workspace_admins_in_tx(conn, workspace_id).await?;
    if let Some(other) = existing_decisions.iter().find(|d| d.role != role) {
        if other.decided_by_member_id == actor_member_id
            && (active_admin_count != 1 || actor_member_id != owner_member_id)
        {
            return Ok(Err(PromotionRefusal::SecondAdminRequired));
        }
    }

    sqlx::query(
        "INSERT INTO agent_promotion_decision \
           (workspace_id, proposal_id, decision_role, decided_by_member_id, decision, \
            keep_personal_subscription, keep_personal_key, keep_personal_app, owner_pays_confirmed) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)",
    )
    .bind(workspace_id)
    .bind(proposal_id)
    .bind(role.as_str())
    .bind(actor_member_id)
    .bind(decision.as_str())
    .bind(retention.keep_personal_subscription)
    .bind(retention.keep_personal_key)
    .bind(retention.keep_personal_app)
    .bind(retention.owner_pays_confirmed)
    .execute(&mut *conn)
    .await?;

    let decisions = load_proposal_decisions_in_tx(conn, workspace_id, proposal_id).await?;
    let qualified =
        qualify_decisions_in_tx(conn, workspace_id, owner_member_id, &decisions).await?;

    match evaluate_promotion_decisions(owner_member_id, owner_live, active_admin_count, &qualified)
    {
        PromotionVerdict::Rejected => {
            sqlx::query(
                "UPDATE agent_promotion_proposal \
                    SET status = 'rejected', settled_at = now() \
                  WHERE workspace_id = $1 AND id = $2",
            )
            .bind(workspace_id)
            .bind(proposal_id)
            .execute(&mut *conn)
            .await?;

            Ok(Ok(PromotionOutcome {
                proposal_id,
                agent_member_id,
                owner_member_id,
                status: PromotionProposalStatus::Rejected,
                classification: AgentClassification::Personal,
                team_co_owner: None,
                sole_admin_self_promotion: false,
                promoted: false,
                promoted_now: false,
                changed: true,
                decisions,
                connections: None,
            }))
        }
        PromotionVerdict::Pending => Ok(Ok(PromotionOutcome {
            proposal_id,
            agent_member_id,
            owner_member_id,
            status: PromotionProposalStatus::Pending,
            classification: AgentClassification::Personal,
            team_co_owner: None,
            sole_admin_self_promotion: false,
            promoted: false,
            promoted_now: false,
            changed: true,
            decisions,
            connections: None,
        })),
        PromotionVerdict::Promote {
            retention: owner_retention,
            sole_admin_self_promotion,
        } => {
            let connections = apply_promotion_in_tx(
                conn,
                workspace_id,
                agent_member_id,
                owner_member_id,
                proposal_id,
                &agent,
                owner_retention,
                sole_admin_self_promotion,
            )
            .await?;
            Ok(Ok(PromotionOutcome {
                proposal_id,
                agent_member_id,
                owner_member_id,
                status: PromotionProposalStatus::Promoted,
                classification: AgentClassification::Team,
                team_co_owner: Some(owner_member_id),
                sole_admin_self_promotion,
                promoted: true,
                promoted_now: true,
                changed: true,
                decisions,
                connections: Some(connections),
            }))
        }
    }
}

// ===========================================================================
// Part 2 — Connection Handling, Classification Transition & Team App Read Block
// ===========================================================================

#[allow(clippy::too_many_arguments)]
async fn apply_promotion_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    owner_member_id: Uuid,
    proposal_id: Uuid,
    agent: &LockedPromotableAgent,
    retention: PromotionRetentionInput,
    sole_admin_self_promotion: bool,
) -> Result<PromotionConnectionOutcome, DbError> {
    let sub_state = if !agent.has_subscription {
        "none"
    } else if retention.keep_personal_subscription && retention.owner_pays_confirmed {
        "retained"
    } else {
        "detached"
    };
    let detach_subscription = sub_state == "detached";

    let (key_state, retained_personal_link_id) = if !agent.uses_owner_key {
        ("none", None)
    } else if retention.keep_personal_key && retention.owner_pays_confirmed {
        let link_id: Option<Uuid> = sqlx::query_scalar(
            "SELECT id FROM personal_provider_link \
              WHERE workspace_id = $1 AND owner_member_id = $2 AND revoked_at IS NULL \
              LIMIT 1",
        )
        .bind(workspace_id)
        .bind(owner_member_id)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(id) = link_id {
            ("retained", Some(id))
        } else {
            ("detached", None)
        }
    } else {
        ("detached", None)
    };

    let (app_state, retained_app_owner_id) = if !agent.has_connector_owner {
        ("none", None)
    } else if retention.keep_personal_app && retention.owner_pays_confirmed {
        ("retained_suspended", Some(owner_member_id))
    } else {
        ("detached", None)
    };

    sqlx::query(
        "UPDATE agent_promotion_proposal \
            SET status = 'promoted', \
                keep_personal_subscription = $3, \
                keep_personal_key = $4, \
                keep_personal_app = $5, \
                owner_pays_confirmed = $6, \
                personal_subscription_state = $7, \
                personal_key_state = $8, \
                personal_app_state = $9, \
                retained_personal_link_id = $10, \
                retained_app_owner_id = $11, \
                sole_admin_self_promotion = $12, \
                settled_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(proposal_id)
    .bind(retention.keep_personal_subscription)
    .bind(retention.keep_personal_key)
    .bind(retention.keep_personal_app)
    .bind(retention.owner_pays_confirmed)
    .bind(sub_state)
    .bind(key_state)
    .bind(app_state)
    .bind(retained_personal_link_id)
    .bind(retained_app_owner_id)
    .bind(sole_admin_self_promotion)
    .execute(&mut *conn)
    .await?;

    // Preserve member.id, channel memberships, agent_channel_read_grant rows, owner's
    // personal_provider_link rows, and owner's plugin_grant rows untouched.
    // While classified as team, connector_owner_human_id is cleared so retained personal
    // apps cannot be read on anyone's request (owner or teammate).
    apply_personal_to_team_promotion_on_agent_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        owner_member_id,
        detach_subscription,
    )
    .await?;

    Ok(PromotionConnectionOutcome {
        personal_subscription: sub_state.to_string(),
        personal_key: key_state.to_string(),
        personal_app: app_state.to_string(),
        owner_pays_confirmed: retention.owner_pays_confirmed,
        retained_personal_link_id,
        retained_app_owner_id,
    })
}

/// Returns `true` when `agent_member_id` is currently a classified `team` agent that was
/// promoted from personal (including when a personal app was retained in suspended storage).
/// ADR-0229 D1-4 · ADR-0228 D1 (#7756): while team, retained personal apps return 0 reads
/// for both the owner and teammates.
pub async fn blocks_personal_app_reads_while_team_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 \
              FROM agent a \
              JOIN agent_promotion_proposal p \
                ON p.workspace_id = a.workspace_id \
               AND p.agent_member_id = a.member_id \
               AND p.status = 'promoted' \
             WHERE a.workspace_id = $1 \
               AND a.member_id = $2 \
               AND a.classification_status = 'classified' \
               AND a.classification = 'team' \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

// ===========================================================================
// Part 3 — Co-Management & Promotion History Eligibility (#7787 · 승3 ①)
// ===========================================================================

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnershipTransitionKind {
    TransferToTeam,
    RevertToPersonal,
    DetachPersonalConnection,
}

impl OwnershipTransitionKind {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::TransferToTeam => "transfer_to_team",
            Self::RevertToPersonal => "revert_to_personal",
            Self::DetachPersonalConnection => "detach_personal_connection",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "transfer_to_team" => Some(Self::TransferToTeam),
            "revert_to_personal" => Some(Self::RevertToPersonal),
            "detach_personal_connection" => Some(Self::DetachPersonalConnection),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct TransferRetentionInput {
    pub keep_personal_subscription: bool,
    pub keep_personal_key: bool,
    pub owner_pays_confirmed: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct DetachPersonalConnectionsInput {
    pub detach_personal_subscription: bool,
    pub detach_personal_key: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnershipTransitionRefusal {
    Forbidden,
    AgentNotFound,
    ClassificationPending,
    TeamAgentRequired,
    PromotionHistoryRequired,
    OwnerPaysConfirmationRequired,
    PersonalConnectionSelectionRequired,
    PersonalConnectionOwnerRequired,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LatestPromotedProposal {
    pub proposal_id: Uuid,
    pub owner_member_id: Uuid,
    pub personal_subscription_state: String,
    pub personal_key_state: String,
    pub personal_app_state: String,
    pub owner_pays_confirmed: bool,
    pub retained_personal_link_id: Option<Uuid>,
    pub retained_app_owner_id: Option<Uuid>,
    pub already_reverted: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LivePersonalConnectionState {
    pub source_promotion_proposal_id: Option<Uuid>,
    pub connection_owner_member_id: Option<Uuid>,
    pub personal_subscription: String,
    pub personal_key: String,
    pub personal_app: String,
    pub owner_pays_confirmed: bool,
    pub retained_personal_link_id: Option<Uuid>,
    pub retained_app_owner_id: Option<Uuid>,
}

impl LivePersonalConnectionState {
    pub fn none() -> Self {
        Self {
            source_promotion_proposal_id: None,
            connection_owner_member_id: None,
            personal_subscription: "none".to_string(),
            personal_key: "none".to_string(),
            personal_app: "none".to_string(),
            owner_pays_confirmed: false,
            retained_personal_link_id: None,
            retained_app_owner_id: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetachedTeamConnectionsOutcome {
    pub provider_pin_detached: bool,
    pub model_source_reset: bool,
    pub execution_profile_reset: bool,
    pub waiting_team_turns_cancelled: u64,
    pub teammate_calls_disabled: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RemainingChannelGrantNotice {
    pub grant_id: Uuid,
    pub channel_id: Option<Uuid>,
    pub channel_name: Option<String>,
    pub channel_visible: bool,
    pub tier: String,
}

impl RemainingChannelGrantNotice {
    pub fn to_json(&self) -> Value {
        json!({
            "grantId": self.grant_id.to_string(),
            "channelId": self.channel_id.map(|id| id.to_string()),
            "channelName": self.channel_name,
            "channelVisible": self.channel_visible,
            "tier": self.tier,
        })
    }

    pub fn from_json(value: &Value) -> Option<Self> {
        let obj = value.as_object()?;
        let grant_id = Uuid::parse_str(obj.get("grantId")?.as_str()?).ok()?;
        let channel_id = obj
            .get("channelId")
            .and_then(Value::as_str)
            .and_then(|raw| Uuid::parse_str(raw).ok());
        let channel_name = obj
            .get("channelName")
            .and_then(Value::as_str)
            .map(str::to_string);
        let channel_visible = obj.get("channelVisible")?.as_bool()?;
        let tier = obj.get("tier")?.as_str()?.to_string();
        Some(Self {
            grant_id,
            channel_id,
            channel_name,
            channel_visible,
            tier,
        })
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveChannelGrantFact {
    pub grant_id: Uuid,
    pub channel_id: Uuid,
    pub channel_kind: String,
    pub channel_name: Option<String>,
    pub tier: String,
    pub approved_by_member_id: Option<Uuid>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnershipTransitionNotification {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub transition_id: Uuid,
    pub recipient_member_id: Uuid,
    pub agent_member_id: Uuid,
    pub transition_kind: OwnershipTransitionKind,
    pub team_memory_allowed: bool,
    pub remaining_grants: Vec<RemainingChannelGrantNotice>,
    pub summary_line: String,
    pub created_at_ms: i64,
    pub read_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OwnershipTransitionOutcome {
    pub transition_id: Uuid,
    pub agent_member_id: Uuid,
    pub transition_kind: OwnershipTransitionKind,
    pub classification: AgentClassification,
    pub previous_co_owner: Uuid,
    pub source_promotion_proposal_id: Option<Uuid>,
    pub connections: PromotionConnectionOutcome,
    pub detached_team_connections: Option<DetachedTeamConnectionsOutcome>,
    pub team_memory_allowed: bool,
    pub remaining_grant_count: usize,
    pub notifications: Vec<OwnershipTransitionNotification>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PersonalConnectionDetachOutcome {
    pub transition_id: Option<Uuid>,
    pub agent_member_id: Uuid,
    pub changed: bool,
    pub connections: PromotionConnectionOutcome,
}

/// Pure eligibility gate for co-managed team transitions (ADR-0229 R16 · #7787 ①).
///
/// Strictly checks current live classification and active non-guest human co-managing
/// owner qualification — never reuses historical `agent_promotion_decision` records.
pub fn evaluate_co_managing_owner_eligibility(
    classification_status: AgentClassificationStatus,
    classification: Option<AgentClassification>,
    active_co_managing_owner: Option<Uuid>,
    actor_member_id: Uuid,
    actor_qual: Option<MemberQualificationFacts>,
) -> Result<(), OwnershipTransitionRefusal> {
    if classification_status != AgentClassificationStatus::Classified {
        return Err(OwnershipTransitionRefusal::ClassificationPending);
    }
    if classification != Some(AgentClassification::Team) {
        return Err(OwnershipTransitionRefusal::TeamAgentRequired);
    }
    if !co_managing_owner_authorizes(
        classification_status,
        classification,
        active_co_managing_owner,
        actor_member_id,
        actor_qual,
    ) {
        return Err(OwnershipTransitionRefusal::Forbidden);
    }
    Ok(())
}

/// Pure eligibility gate for reverting a promoted team agent back to personal
/// (ADR-0229 D1-4 · R16 · ADR-0198 D9 · #7787 ①).
///
/// Requires live co-managing owner authority AND a matching un-reverted
/// `promoted_from_personal` promotion record owned by the same actor.
#[allow(clippy::too_many_arguments)]
pub fn evaluate_revert_promotion_eligibility(
    classification_status: AgentClassificationStatus,
    classification: Option<AgentClassification>,
    classification_source: Option<&str>,
    active_co_managing_owner: Option<Uuid>,
    owner_human_id: Option<Uuid>,
    actor_member_id: Uuid,
    actor_qual: Option<MemberQualificationFacts>,
    latest_promotion: Option<LatestPromotedProposal>,
) -> Result<LatestPromotedProposal, OwnershipTransitionRefusal> {
    evaluate_co_managing_owner_eligibility(
        classification_status,
        classification,
        active_co_managing_owner,
        actor_member_id,
        actor_qual,
    )?;
    if classification_source != Some(ClassificationSource::PromotedFromPersonal.as_str()) {
        return Err(OwnershipTransitionRefusal::PromotionHistoryRequired);
    }
    if owner_human_id != Some(actor_member_id) {
        return Err(OwnershipTransitionRefusal::PromotionHistoryRequired);
    }
    let Some(prop) = latest_promotion else {
        return Err(OwnershipTransitionRefusal::PromotionHistoryRequired);
    };
    if prop.owner_member_id != actor_member_id || prop.already_reverted {
        return Err(OwnershipTransitionRefusal::PromotionHistoryRequired);
    }
    Ok(prop)
}

/// Pure transfer retention validator (ADR-0229 R16 · ADR-0228 위협 · #7787 ③):
/// retaining personal subscription or personal key on transfer requires explicit
/// `owner_pays_confirmed = true`.
pub fn validate_transfer_retention(
    input: TransferRetentionInput,
) -> Result<(), OwnershipTransitionRefusal> {
    if (input.keep_personal_subscription || input.keep_personal_key) && !input.owner_pays_confirmed
    {
        return Err(OwnershipTransitionRefusal::OwnerPaysConfirmationRequired);
    }
    Ok(())
}

/// Resolve post-transfer personal connection states (default detach; personal app
/// allowance on this agent is always closed while owner's `plugin_grant` stays intact).
pub fn resolve_transfer_connections(
    current: &LivePersonalConnectionState,
    input: TransferRetentionInput,
    retained_link_still_active: bool,
) -> PromotionConnectionOutcome {
    let personal_subscription = if current.personal_subscription == "retained" {
        if input.keep_personal_subscription && input.owner_pays_confirmed {
            "retained".to_string()
        } else {
            "detached".to_string()
        }
    } else {
        current.personal_subscription.clone()
    };

    let (personal_key, retained_personal_link_id) = if current.personal_key == "retained" {
        if input.keep_personal_key && input.owner_pays_confirmed && retained_link_still_active {
            ("retained".to_string(), current.retained_personal_link_id)
        } else {
            ("detached".to_string(), None)
        }
    } else {
        (current.personal_key.clone(), None)
    };

    let personal_app = if current.personal_app == "retained_suspended" {
        "detached".to_string()
    } else {
        current.personal_app.clone()
    };

    let owner_pays_confirmed = personal_subscription == "retained" || personal_key == "retained";

    PromotionConnectionOutcome {
        personal_subscription,
        personal_key,
        personal_app,
        owner_pays_confirmed,
        retained_personal_link_id,
        retained_app_owner_id: None,
    }
}

/// Pure result of a selective personal-connection detach request (#7787).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DetachConnectionResolution {
    pub detach_sub_now: bool,
    pub detach_key_now: bool,
    pub connections: PromotionConnectionOutcome,
}

impl DetachConnectionResolution {
    pub const fn changed(&self) -> bool {
        self.detach_sub_now || self.detach_key_now
    }
}

/// Resolve post-detach personal connection states (ADR-0198 증보 3 D9 · #7787):
/// detaches ONLY the selected retained subscription and/or personal key without
/// touching the agent's stored personal app state (`retained_suspended` stays
/// `retained_suspended` during co-management so a later revert can restore it;
/// only `transfer_to_team` closes the agent's personal app allowance).
pub fn resolve_detach_connections(
    current: &LivePersonalConnectionState,
    input: DetachPersonalConnectionsInput,
) -> DetachConnectionResolution {
    let sub_was_retained = current.personal_subscription == "retained";
    let key_was_retained = current.personal_key == "retained";
    let detach_sub_now = input.detach_personal_subscription && sub_was_retained;
    let detach_key_now = input.detach_personal_key && key_was_retained;

    let personal_subscription = if detach_sub_now {
        "detached".to_string()
    } else {
        current.personal_subscription.clone()
    };
    let (personal_key, retained_personal_link_id) = if detach_key_now {
        ("detached".to_string(), None)
    } else {
        (
            current.personal_key.clone(),
            current.retained_personal_link_id,
        )
    };
    let personal_app = current.personal_app.clone();
    let retained_app_owner_id = if personal_app == "retained_suspended" {
        current.retained_app_owner_id
    } else {
        None
    };
    let owner_pays_confirmed = personal_subscription == "retained" || personal_key == "retained";

    DetachConnectionResolution {
        detach_sub_now,
        detach_key_now,
        connections: PromotionConnectionOutcome {
            personal_subscription,
            personal_key,
            personal_app,
            owner_pays_confirmed,
            retained_personal_link_id,
            retained_app_owner_id,
        },
    }
}

/// Resolve unique notification recipients for an ownership transition
/// (ADR-0198 증보 3 D9 · ADR-0229 R16 · #7787).
///
/// Includes every active workspace admin and every active non-guest human
/// channel-grant approver — including the transition actor when the actor holds
/// either role (e.g., sole workspace admin who is also the co-managing owner).
/// Dual-role holders (both workspace admin and grant approver) are deduplicated
/// to one notification per recipient per transition.
pub fn resolve_transition_notification_recipients(
    workspace_admin_ids: &[Uuid],
    eligible_grant_approver_ids: &[Uuid],
) -> Vec<Uuid> {
    let mut recipients = BTreeSet::new();
    for &id in workspace_admin_ids {
        recipients.insert(id);
    }
    for &id in eligible_grant_approver_ids {
        recipients.insert(id);
    }
    recipients.into_iter().collect()
}

/// Mask any channel not currently visible to `recipient` so invisible private
/// channel names and IDs are never stored or returned (#7787 ② · ADR-0198 D9).
pub fn mask_remaining_grants_for_recipient(
    grants: &[LiveChannelGrantFact],
    visible_channel_ids: &BTreeSet<Uuid>,
) -> Vec<RemainingChannelGrantNotice> {
    grants
        .iter()
        .map(|grant| {
            let visible = visible_channel_ids.contains(&grant.channel_id);
            RemainingChannelGrantNotice {
                grant_id: grant.grant_id,
                channel_id: visible.then_some(grant.channel_id),
                channel_name: if visible {
                    grant.channel_name.clone()
                } else {
                    None
                },
                channel_visible: visible,
                tier: grant.tier.clone(),
            }
        })
        .collect()
}

// ===========================================================================
// Part 4 — Notifications, Audit Detail & Team Connection Detach (#7787 · 승3 ②)
// ===========================================================================

fn truncate_utf8_chars_and_bytes(input: &str, max_chars: usize, max_bytes: usize) -> String {
    let mut out = String::new();
    for (chars, ch) in input.chars().enumerate() {
        let next_bytes = out.len() + ch.len_utf8();
        if chars >= max_chars || next_bytes > max_bytes {
            break;
        }
        out.push(ch);
    }
    out
}

/// Safe summary line containing only agent display name, transition kind, grant count,
/// and team-memory flag — never any channel name, secret, or conversation content.
pub fn ownership_transition_summary_line(
    agent_display_name: &str,
    kind: OwnershipTransitionKind,
    remaining_grant_count: usize,
    team_memory_allowed: bool,
) -> String {
    let clean_name = truncate_utf8_chars_and_bytes(agent_display_name.trim(), 60, 120);
    let label = if clean_name.is_empty() {
        "에이전트"
    } else {
        clean_name.as_str()
    };
    let verb = match kind {
        OwnershipTransitionKind::TransferToTeam => "팀에 양도되었어요",
        OwnershipTransitionKind::RevertToPersonal => "개인으로 되돌아갔어요",
        OwnershipTransitionKind::DetachPersonalConnection => "개인 연결이 해제되었어요",
    };
    let mem_label = if team_memory_allowed {
        "허용"
    } else {
        "없음"
    };
    let line = format!(
        "{label}이(가) {verb} (유지된 채널 승인 {remaining_grant_count}건, 팀 기억 {mem_label})."
    );
    truncate_utf8_chars_and_bytes(&line, 280, 512)
}

/// Structured audit payload for `transfer_to_team` / `revert_to_personal` (#7787 ②).
/// Never carries channel names, keys, or secrets.
pub fn ownership_transition_audit_detail(outcome: &OwnershipTransitionOutcome) -> Value {
    let detached = outcome.detached_team_connections.as_ref().map(|d| {
        json!({
            "provider_pin_detached": d.provider_pin_detached,
            "model_source_reset": d.model_source_reset,
            "execution_profile_reset": d.execution_profile_reset,
            "waiting_team_turns_cancelled": d.waiting_team_turns_cancelled,
            "teammate_calls_disabled": d.teammate_calls_disabled,
        })
    });
    json!({
        "transition_id": outcome.transition_id,
        "transition_kind": outcome.transition_kind.as_str(),
        "classification": outcome.classification.as_str(),
        "previous_co_owner_member_id": outcome.previous_co_owner,
        "source_promotion_proposal_id": outcome.source_promotion_proposal_id,
        "connections": {
            "personal_subscription": outcome.connections.personal_subscription,
            "personal_key": outcome.connections.personal_key,
            "personal_app": outcome.connections.personal_app,
            "owner_pays_confirmed": outcome.connections.owner_pays_confirmed,
        },
        "detached_team_connections": detached,
        "remaining_grant_count": outcome.remaining_grant_count,
        "team_memory_allowed": outcome.team_memory_allowed,
        "notified_recipient_count": outcome.notifications.len(),
    })
}

struct LockedTransitionAgent {
    display_name: String,
    classification: Option<AgentClassification>,
    classification_status: AgentClassificationStatus,
    classification_source: Option<String>,
    owner_human_id: Option<Uuid>,
    active_co_managing_owner: Option<Uuid>,
    model_source: String,
}

/// Lock the actor's `workspace_membership` and `member` rows `FOR SHARE` in the
/// same table order as `momo_settings::membership_lifecycle` (`wm` -> `m`, before
/// `agent`) so an overlapping suspension, removal, or guest demotion blocks this
/// read until commit and is always observed before any transition mutates state.
async fn lock_member_qualification_for_share_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<MemberQualificationFacts>, DbError> {
    let role_raw: Option<String> = sqlx::query_scalar(
        "SELECT wm.role::text \
           FROM workspace_membership wm \
          WHERE wm.workspace_id = $1 AND wm.member_id = $2 \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = sqlx::query(
        "SELECT (m.kind = 'human') AS is_human, \
                (m.status = 'active') AS is_active, \
                (m.deleted_at IS NULL) AS is_not_deleted \
           FROM member m \
          WHERE m.workspace_id = $1 AND m.id = $2 \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };

    Ok(Some(MemberQualificationFacts {
        is_human: row.try_get("is_human")?,
        is_active: row.try_get("is_active")?,
        is_not_deleted: row.try_get("is_not_deleted")?,
        role: role_raw.as_deref().and_then(RegistrationCallerRole::parse),
    }))
}

async fn lock_agent_for_ownership_transition_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LockedTransitionAgent>, DbError> {
    let Some(row) = sqlx::query(
        "SELECT m.display_name, a.classification, a.classification_status, \
                a.classification_source, a.owner_human_id, a.model_source \
           FROM agent a \
           JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
          FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };

    let raw_class: Option<String> = row.try_get("classification")?;
    let raw_status: String = row.try_get("classification_status")?;
    let (classification, classification_status) =
        parse_stored_classification(raw_class.as_deref(), &raw_status);
    let active_co_managing_owner =
        active_co_managing_owner_in_tx(conn, workspace_id, agent_member_id).await?;

    Ok(Some(LockedTransitionAgent {
        display_name: row.try_get("display_name")?,
        classification,
        classification_status,
        classification_source: row.try_get("classification_source")?,
        owner_human_id: row.try_get("owner_human_id")?,
        active_co_managing_owner,
        model_source: row.try_get("model_source")?,
    }))
}

async fn load_latest_promoted_proposal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LatestPromotedProposal>, DbError> {
    let Some(row) = sqlx::query(
        "SELECT p.id, p.owner_member_id, \
                COALESCE(p.personal_subscription_state, 'none') AS sub_state, \
                COALESCE(p.personal_key_state, 'none') AS key_state, \
                COALESCE(p.personal_app_state, 'none') AS app_state, \
                p.owner_pays_confirmed, p.retained_personal_link_id, p.retained_app_owner_id, \
                EXISTS ( \
                  SELECT 1 FROM agent_ownership_transition t \
                   WHERE t.workspace_id = p.workspace_id \
                     AND t.source_promotion_proposal_id = p.id \
                     AND t.transition_kind = 'revert_to_personal' \
                ) AS already_reverted \
           FROM agent_promotion_proposal p \
          WHERE p.workspace_id = $1 \
            AND p.agent_member_id = $2 \
            AND p.status = 'promoted' \
          ORDER BY p.settled_at DESC, p.id DESC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?
    else {
        return Ok(None);
    };

    Ok(Some(LatestPromotedProposal {
        proposal_id: row.try_get("id")?,
        owner_member_id: row.try_get("owner_member_id")?,
        personal_subscription_state: row.try_get("sub_state")?,
        personal_key_state: row.try_get("key_state")?,
        personal_app_state: row.try_get("app_state")?,
        owner_pays_confirmed: row.try_get("owner_pays_confirmed")?,
        retained_personal_link_id: row.try_get("retained_personal_link_id")?,
        retained_app_owner_id: row.try_get("retained_app_owner_id")?,
        already_reverted: row.try_get("already_reverted")?,
    }))
}

async fn load_live_personal_connection_state_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<LivePersonalConnectionState, DbError> {
    let Some(prop) =
        load_latest_promoted_proposal_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(LivePersonalConnectionState::none());
    };
    if prop.already_reverted {
        return Ok(LivePersonalConnectionState::none());
    }

    let latest_tr = sqlx::query(
        "SELECT connection_owner_member_id, personal_subscription_state, \
                personal_key_state, personal_app_state, owner_pays_confirmed, \
                retained_personal_link_id \
           FROM agent_ownership_transition \
          WHERE workspace_id = $1 \
            AND agent_member_id = $2 \
            AND source_promotion_proposal_id = $3 \
          ORDER BY transition_seq DESC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(prop.proposal_id)
    .fetch_optional(&mut *conn)
    .await?;

    if let Some(tr) = latest_tr {
        let personal_app: String = tr.try_get("personal_app_state")?;
        let retained_app_owner_id = if personal_app == "retained_suspended" {
            prop.retained_app_owner_id
        } else {
            None
        };
        return Ok(LivePersonalConnectionState {
            source_promotion_proposal_id: Some(prop.proposal_id),
            connection_owner_member_id: tr.try_get("connection_owner_member_id")?,
            personal_subscription: tr.try_get("personal_subscription_state")?,
            personal_key: tr.try_get("personal_key_state")?,
            personal_app,
            owner_pays_confirmed: tr.try_get("owner_pays_confirmed")?,
            retained_personal_link_id: tr.try_get("retained_personal_link_id")?,
            retained_app_owner_id,
        });
    }

    Ok(LivePersonalConnectionState {
        source_promotion_proposal_id: Some(prop.proposal_id),
        connection_owner_member_id: Some(prop.owner_member_id),
        personal_subscription: prop.personal_subscription_state,
        personal_key: prop.personal_key_state,
        personal_app: prop.personal_app_state,
        owner_pays_confirmed: prop.owner_pays_confirmed,
        retained_personal_link_id: prop.retained_personal_link_id,
        retained_app_owner_id: prop.retained_app_owner_id,
    })
}

async fn next_transition_seq_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<i32, DbError> {
    let max_seq: Option<i32> = sqlx::query_scalar(
        "SELECT MAX(transition_seq) \
           FROM agent_ownership_transition \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(max_seq.unwrap_or(0).saturating_add(1))
}

async fn load_live_channel_grants_for_transition_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Vec<LiveChannelGrantFact>, DbError> {
    let rows = sqlx::query(
        "SELECT g.id AS grant_id, g.channel_id, c.kind::text AS channel_kind, \
                c.name AS channel_name, g.tier, g.approved_by_member_id \
           FROM agent_channel_read_grant g \
           JOIN channel c \
             ON c.workspace_id = g.workspace_id AND c.id = g.channel_id \
          WHERE g.workspace_id = $1 \
            AND g.agent_member_id = $2 \
            AND g.revoked_at IS NULL \
          ORDER BY g.approved_at ASC, g.id ASC",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        out.push(LiveChannelGrantFact {
            grant_id: row.try_get("grant_id")?,
            channel_id: row.try_get("channel_id")?,
            channel_kind: row.try_get("channel_kind")?,
            channel_name: row.try_get("channel_name")?,
            tier: row.try_get("tier")?,
            approved_by_member_id: row.try_get("approved_by_member_id")?,
        });
    }
    Ok(out)
}

async fn is_team_memory_allowed_for_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM agent_team_memory_grant g \
             WHERE g.workspace_id = $1 \
               AND g.agent_member_id = $2 \
               AND g.granted_at IS NOT NULL \
               AND g.revoked_at IS NULL \
               AND NOT g.owner_opted_out \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

async fn resolve_transition_notification_recipients_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    grants: &[LiveChannelGrantFact],
) -> Result<Vec<Uuid>, DbError> {
    let admin_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT m.id \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' AND m.status = 'active' AND m.deleted_at IS NULL \
            AND wm.role IN ('owner', 'admin') \
          ORDER BY m.id ASC",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut seen: BTreeSet<Uuid> = admin_ids.iter().copied().collect();
    let mut approver_ids = Vec::new();
    for grant in grants {
        let Some(approver_id) = grant.approved_by_member_id else {
            continue;
        };
        if !seen.insert(approver_id) {
            continue;
        }
        let qual = member_qualification_in_tx(conn, workspace_id, approver_id).await?;
        if qual.is_some_and(MemberQualificationFacts::is_active_non_guest_human) {
            approver_ids.push(approver_id);
        }
    }

    Ok(resolve_transition_notification_recipients(
        &admin_ids,
        &approver_ids,
    ))
}

async fn visible_channel_ids_for_member_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
    channel_ids: &[Uuid],
) -> Result<BTreeSet<Uuid>, DbError> {
    if channel_ids.is_empty() {
        return Ok(BTreeSet::new());
    }
    let rows: Vec<Uuid> = sqlx::query_scalar(
        "SELECT c.id \
           FROM channel c \
          WHERE c.workspace_id = $1 \
            AND c.id = ANY($2) \
            AND ( \
              c.kind = 'public' \
              OR EXISTS ( \
                SELECT 1 FROM membership ms \
                 WHERE ms.workspace_id = c.workspace_id \
                   AND ms.channel_id = c.id \
                   AND ms.member_id = $3 \
                   AND ms.left_at IS NULL \
              ) \
            )",
    )
    .bind(workspace_id)
    .bind(channel_ids)
    .bind(member_id)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows.into_iter().collect())
}

#[allow(clippy::too_many_arguments)]
async fn record_ownership_transition_notifications_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    transition_id: Uuid,
    agent_member_id: Uuid,
    agent_display_name: &str,
    transition_kind: OwnershipTransitionKind,
    grants: &[LiveChannelGrantFact],
    team_memory_allowed: bool,
) -> Result<Vec<OwnershipTransitionNotification>, DbError> {
    let recipients =
        resolve_transition_notification_recipients_in_tx(conn, workspace_id, grants).await?;
    let channel_ids: Vec<Uuid> = grants.iter().map(|g| g.channel_id).collect();
    let summary_line = ownership_transition_summary_line(
        agent_display_name,
        transition_kind,
        grants.len(),
        team_memory_allowed,
    );

    let mut inserted = Vec::with_capacity(recipients.len());
    for recipient_id in recipients {
        let visible =
            visible_channel_ids_for_member_in_tx(conn, workspace_id, recipient_id, &channel_ids)
                .await?;
        let masked_grants = mask_remaining_grants_for_recipient(grants, &visible);
        let grants_json = Value::Array(
            masked_grants
                .iter()
                .map(RemainingChannelGrantNotice::to_json)
                .collect(),
        );

        let row = sqlx::query(
            "INSERT INTO agent_ownership_transition_notification \
               (workspace_id, transition_id, recipient_member_id, agent_member_id, \
                transition_kind, team_memory_allowed, remaining_grants, summary_line) \
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) \
             RETURNING id, created_at, read_at",
        )
        .bind(workspace_id)
        .bind(transition_id)
        .bind(recipient_id)
        .bind(agent_member_id)
        .bind(transition_kind.as_str())
        .bind(team_memory_allowed)
        .bind(grants_json)
        .bind(&summary_line)
        .fetch_one(&mut *conn)
        .await?;

        let created_at: DateTime<Utc> = row.try_get("created_at")?;
        let read_at: Option<DateTime<Utc>> = row.try_get("read_at")?;
        inserted.push(OwnershipTransitionNotification {
            id: row.try_get("id")?,
            workspace_id,
            transition_id,
            recipient_member_id: recipient_id,
            agent_member_id,
            transition_kind,
            team_memory_allowed,
            remaining_grants: masked_grants,
            summary_line: summary_line.clone(),
            created_at_ms: created_at.timestamp_millis(),
            read_at_ms: read_at.map(|ts| ts.timestamp_millis()),
        });
    }

    Ok(inserted)
}

/// Read the caller's own ownership transition notifications (`recipient_member_id = caller`),
/// re-verifying live channel visibility at read time so channels later made private or left
/// are masked (#7787 ②).
pub async fn list_ownership_transition_notifications_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    recipient_member_id: Uuid,
    limit: i64,
) -> Result<Vec<OwnershipTransitionNotification>, DbError> {
    let rows = sqlx::query(
        "SELECT id, transition_id, agent_member_id, transition_kind, \
                team_memory_allowed, remaining_grants, summary_line, created_at, read_at \
           FROM agent_ownership_transition_notification \
          WHERE workspace_id = $1 AND recipient_member_id = $2 \
          ORDER BY created_at DESC, id DESC \
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(recipient_member_id)
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;

    let mut notices = Vec::with_capacity(rows.len());
    let mut candidate_channels = BTreeSet::new();
    for row in rows {
        let kind_raw: String = row.try_get("transition_kind")?;
        let Some(transition_kind) = OwnershipTransitionKind::parse(&kind_raw) else {
            continue;
        };
        let grants_val: Value = row.try_get("remaining_grants")?;
        let remaining_grants: Vec<RemainingChannelGrantNotice> = grants_val
            .as_array()
            .map(|items| {
                items
                    .iter()
                    .filter_map(RemainingChannelGrantNotice::from_json)
                    .collect()
            })
            .unwrap_or_default();
        for g in &remaining_grants {
            if let Some(ch_id) = g.channel_id {
                candidate_channels.insert(ch_id);
            }
        }
        let created_at: DateTime<Utc> = row.try_get("created_at")?;
        let read_at: Option<DateTime<Utc>> = row.try_get("read_at")?;
        notices.push(OwnershipTransitionNotification {
            id: row.try_get("id")?,
            workspace_id,
            transition_id: row.try_get("transition_id")?,
            recipient_member_id,
            agent_member_id: row.try_get("agent_member_id")?,
            transition_kind,
            team_memory_allowed: row.try_get("team_memory_allowed")?,
            remaining_grants,
            summary_line: row.try_get("summary_line")?,
            created_at_ms: created_at.timestamp_millis(),
            read_at_ms: read_at.map(|ts| ts.timestamp_millis()),
        });
    }

    if !candidate_channels.is_empty() {
        let channel_vec: Vec<Uuid> = candidate_channels.into_iter().collect();
        let visible = visible_channel_ids_for_member_in_tx(
            conn,
            workspace_id,
            recipient_member_id,
            &channel_vec,
        )
        .await?;
        for notice in &mut notices {
            for grant in &mut notice.remaining_grants {
                if let Some(ch_id) = grant.channel_id {
                    if !visible.contains(&ch_id) {
                        grant.channel_id = None;
                        grant.channel_name = None;
                        grant.channel_visible = false;
                    }
                }
            }
        }
    }

    Ok(notices)
}

async fn detach_team_connections_on_revert_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    previous_model_source: &str,
) -> Result<DetachedTeamConnectionsOutcome, DbError> {
    let provider_pin_detached: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
            SELECT 1 FROM agent_provider_pin \
             WHERE workspace_id = $1 AND agent_member_id = $2 \
         )",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;

    let execution_profile_reset = sqlx::query(
        "UPDATE agent_profile \
            SET model_pref = NULL, \
                enabled_tools = '[]'::jsonb, \
                effort_pref = NULL, \
                updated_by = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND (model_pref IS NOT NULL OR enabled_tools <> '[]'::jsonb OR effort_pref IS NOT NULL)",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await?
    .rows_affected()
        > 0;

    let waiting_team_turns_cancelled = sqlx::query(
        "UPDATE team_subscription_turn \
            SET status = 'cancelled', \
                cancel_reason = 'reverted_to_personal', \
                updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND status = 'waiting'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?
    .rows_affected();

    let server_tc_disabled = sqlx::query(
        "UPDATE agent_teammate_call \
            SET enabled_since = NULL \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND enabled_since IS NOT NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?
    .rows_affected()
        > 0;

    let ext_tc_disabled = sqlx::query(
        "UPDATE hosted_channel_call_policy \
            SET value = 'owner_only', set_by_member_id = $3, updated_at = now() \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND value <> 'owner_only'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(actor_member_id)
    .execute(&mut *conn)
    .await?
    .rows_affected()
        > 0;

    Ok(DetachedTeamConnectionsOutcome {
        provider_pin_detached,
        model_source_reset: previous_model_source != "agent",
        execution_profile_reset,
        waiting_team_turns_cancelled,
        teammate_calls_disabled: server_tc_disabled || ext_tc_disabled,
    })
}

// ===========================================================================
// Part 5 — Transfer to Team & Former-Owner Connection Detach (#7787 · 승3 ③)
// ===========================================================================

/// Transfer a co-managed team agent to full team ownership in a single tenant tx.
/// Only the current active non-guest human co-managing owner may transfer.
pub async fn transfer_agent_to_team_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    retention: TransferRetentionInput,
) -> Result<Result<OwnershipTransitionOutcome, OwnershipTransitionRefusal>, DbError> {
    if let Err(refusal) = validate_transfer_retention(retention) {
        return Ok(Err(refusal));
    }

    let actor_qual =
        lock_member_qualification_for_share_in_tx(conn, workspace_id, actor_member_id).await?;
    let Some(agent) =
        lock_agent_for_ownership_transition_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(OwnershipTransitionRefusal::AgentNotFound));
    };

    if let Err(refusal) = evaluate_co_managing_owner_eligibility(
        agent.classification_status,
        agent.classification,
        agent.active_co_managing_owner,
        actor_member_id,
        actor_qual,
    ) {
        return Ok(Err(refusal));
    }

    let live_conn =
        load_live_personal_connection_state_in_tx(conn, workspace_id, agent_member_id).await?;
    let retained_link_active = match live_conn.retained_personal_link_id {
        Some(link_id) => {
            sqlx::query_scalar(
                "SELECT EXISTS ( \
                SELECT 1 FROM personal_provider_link \
                 WHERE id = $1 AND workspace_id = $2 \
                   AND owner_member_id = $3 AND revoked_at IS NULL \
             )",
            )
            .bind(link_id)
            .bind(workspace_id)
            .bind(actor_member_id)
            .fetch_one(&mut *conn)
            .await?
        }
        None => false,
    };

    let connections = resolve_transfer_connections(&live_conn, retention, retained_link_active);
    let detach_sub = live_conn.personal_subscription == "retained"
        && connections.personal_subscription == "detached";

    apply_team_transfer_on_agent_in_tx(conn, workspace_id, agent_member_id, detach_sub).await?;

    let transition_seq = next_transition_seq_in_tx(conn, workspace_id, agent_member_id).await?;
    let conn_owner = if connections.personal_subscription == "retained"
        || connections.personal_key == "retained"
    {
        Some(actor_member_id)
    } else {
        live_conn.connection_owner_member_id
    };

    let transition_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_ownership_transition \
           (workspace_id, agent_member_id, transition_seq, transition_kind, \
            actor_member_id, previous_co_owner_member_id, connection_owner_member_id, \
            source_promotion_proposal_id, personal_subscription_state, personal_key_state, \
            personal_app_state, owner_pays_confirmed, retained_personal_link_id) \
         VALUES ($1, $2, $3, 'transfer_to_team', $4, $4, $5, $6, $7, $8, $9, $10, $11) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(transition_seq)
    .bind(actor_member_id)
    .bind(conn_owner)
    .bind(live_conn.source_promotion_proposal_id)
    .bind(&connections.personal_subscription)
    .bind(&connections.personal_key)
    .bind(&connections.personal_app)
    .bind(connections.owner_pays_confirmed)
    .bind(connections.retained_personal_link_id)
    .fetch_one(&mut *conn)
    .await?;

    let grants =
        load_live_channel_grants_for_transition_in_tx(conn, workspace_id, agent_member_id).await?;
    let team_memory_allowed =
        is_team_memory_allowed_for_agent_in_tx(conn, workspace_id, agent_member_id).await?;
    let notifications = record_ownership_transition_notifications_in_tx(
        conn,
        workspace_id,
        transition_id,
        agent_member_id,
        &agent.display_name,
        OwnershipTransitionKind::TransferToTeam,
        &grants,
        team_memory_allowed,
    )
    .await?;

    Ok(Ok(OwnershipTransitionOutcome {
        transition_id,
        agent_member_id,
        transition_kind: OwnershipTransitionKind::TransferToTeam,
        classification: AgentClassification::Team,
        previous_co_owner: actor_member_id,
        source_promotion_proposal_id: live_conn.source_promotion_proposal_id,
        connections,
        detached_team_connections: None,
        team_memory_allowed,
        remaining_grant_count: grants.len(),
        notifications,
    }))
}

/// Allow the owner of a retained personal subscription or key to detach their own
/// connection from a team agent at any time (including after transfer to team).
/// Never deletes or revokes the owner's underlying `personal_provider_link` row.
pub async fn detach_retained_personal_connections_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    input: DetachPersonalConnectionsInput,
) -> Result<Result<PersonalConnectionDetachOutcome, OwnershipTransitionRefusal>, DbError> {
    if !input.detach_personal_subscription && !input.detach_personal_key {
        return Ok(Err(
            OwnershipTransitionRefusal::PersonalConnectionSelectionRequired,
        ));
    }

    let actor_qual =
        lock_member_qualification_for_share_in_tx(conn, workspace_id, actor_member_id).await?;
    if !actor_qual.is_some_and(|q| q.is_human && q.is_active && q.is_not_deleted) {
        return Ok(Err(OwnershipTransitionRefusal::Forbidden));
    }

    let Some(agent) =
        lock_agent_for_ownership_transition_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(OwnershipTransitionRefusal::AgentNotFound));
    };
    if agent.classification_status != AgentClassificationStatus::Classified {
        return Ok(Err(OwnershipTransitionRefusal::ClassificationPending));
    }
    if agent.classification != Some(AgentClassification::Team) {
        return Ok(Err(OwnershipTransitionRefusal::TeamAgentRequired));
    }

    let live_conn =
        load_live_personal_connection_state_in_tx(conn, workspace_id, agent_member_id).await?;
    if live_conn.connection_owner_member_id != Some(actor_member_id) {
        return Ok(Err(
            OwnershipTransitionRefusal::PersonalConnectionOwnerRequired,
        ));
    }

    let resolved = resolve_detach_connections(&live_conn, input);
    if !resolved.changed() {
        return Ok(Ok(PersonalConnectionDetachOutcome {
            transition_id: None,
            agent_member_id,
            changed: false,
            connections: resolved.connections,
        }));
    }

    if resolved.detach_sub_now {
        detach_personal_subscription_on_agent_in_tx(conn, workspace_id, agent_member_id).await?;
    }

    let transition_seq = next_transition_seq_in_tx(conn, workspace_id, agent_member_id).await?;
    let transition_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_ownership_transition \
           (workspace_id, agent_member_id, transition_seq, transition_kind, \
            actor_member_id, previous_co_owner_member_id, connection_owner_member_id, \
            source_promotion_proposal_id, personal_subscription_state, personal_key_state, \
            personal_app_state, owner_pays_confirmed, retained_personal_link_id) \
         VALUES ($1, $2, $3, 'detach_personal_connection', $4, NULL, $4, $5, $6, $7, $8, $9, $10) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(transition_seq)
    .bind(actor_member_id)
    .bind(live_conn.source_promotion_proposal_id)
    .bind(&resolved.connections.personal_subscription)
    .bind(&resolved.connections.personal_key)
    .bind(&resolved.connections.personal_app)
    .bind(resolved.connections.owner_pays_confirmed)
    .bind(resolved.connections.retained_personal_link_id)
    .fetch_one(&mut *conn)
    .await?;

    Ok(Ok(PersonalConnectionDetachOutcome {
        transition_id: Some(transition_id),
        agent_member_id,
        changed: true,
        connections: resolved.connections,
    }))
}

// ===========================================================================
// Part 6 — Revert Promoted Team Agent to Personal (#7787 · 승3 ④)
// ===========================================================================

/// Revert a promoted team agent back to `personal` in a single tenant tx.
///
/// Only the current active non-guest human co-managing owner of an agent promoted
/// from personal (with matching un-reverted `agent_promotion_proposal`) succeeds.
/// Detaches team connections and disables teammate calls until the owner re-enables.
pub async fn revert_agent_to_personal_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<Result<OwnershipTransitionOutcome, OwnershipTransitionRefusal>, DbError> {
    let actor_qual =
        lock_member_qualification_for_share_in_tx(conn, workspace_id, actor_member_id).await?;
    let Some(agent) =
        lock_agent_for_ownership_transition_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(OwnershipTransitionRefusal::AgentNotFound));
    };

    let latest_prop =
        load_latest_promoted_proposal_in_tx(conn, workspace_id, agent_member_id).await?;
    let prop = match evaluate_revert_promotion_eligibility(
        agent.classification_status,
        agent.classification,
        agent.classification_source.as_deref(),
        agent.active_co_managing_owner,
        agent.owner_human_id,
        actor_member_id,
        actor_qual,
        latest_prop,
    ) {
        Ok(prop) => prop,
        Err(refusal) => return Ok(Err(refusal)),
    };

    let live_conn =
        load_live_personal_connection_state_in_tx(conn, workspace_id, agent_member_id).await?;
    let (personal_app_state, restored_connector_owner_id) = if live_conn.personal_app
        == "retained_suspended"
        && live_conn.retained_app_owner_id == Some(actor_member_id)
    {
        ("restored".to_string(), Some(actor_member_id))
    } else {
        (live_conn.personal_app.clone(), None)
    };

    apply_revert_to_personal_on_agent_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        restored_connector_owner_id,
    )
    .await?;

    let detached_team = detach_team_connections_on_revert_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        actor_member_id,
        &agent.model_source,
    )
    .await?;

    let transition_seq = next_transition_seq_in_tx(conn, workspace_id, agent_member_id).await?;
    let retained_link_still_active = match live_conn.retained_personal_link_id {
        Some(link_id) if live_conn.personal_key == "retained" => {
            sqlx::query_scalar(
                "SELECT EXISTS ( \
                SELECT 1 FROM personal_provider_link \
                 WHERE id = $1 AND workspace_id = $2 \
                   AND owner_member_id = $3 AND revoked_at IS NULL \
             )",
            )
            .bind(link_id)
            .bind(workspace_id)
            .bind(actor_member_id)
            .fetch_one(&mut *conn)
            .await?
        }
        _ => false,
    };
    let (personal_key_state, retained_personal_link_id) =
        if live_conn.personal_key == "retained" && retained_link_still_active {
            ("retained".to_string(), live_conn.retained_personal_link_id)
        } else if live_conn.personal_key == "retained" {
            ("detached".to_string(), None)
        } else {
            (live_conn.personal_key.clone(), None)
        };
    let owner_pays_confirmed =
        live_conn.personal_subscription == "retained" || personal_key_state == "retained";

    let transition_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_ownership_transition \
           (workspace_id, agent_member_id, transition_seq, transition_kind, \
            actor_member_id, previous_co_owner_member_id, connection_owner_member_id, \
            source_promotion_proposal_id, personal_subscription_state, personal_key_state, \
            personal_app_state, owner_pays_confirmed, retained_personal_link_id) \
         VALUES ($1, $2, $3, 'revert_to_personal', $4, $4, $4, $5, $6, $7, $8, $9, $10) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(transition_seq)
    .bind(actor_member_id)
    .bind(prop.proposal_id)
    .bind(&live_conn.personal_subscription)
    .bind(&personal_key_state)
    .bind(&personal_app_state)
    .bind(owner_pays_confirmed)
    .bind(retained_personal_link_id)
    .fetch_one(&mut *conn)
    .await?;

    let grants =
        load_live_channel_grants_for_transition_in_tx(conn, workspace_id, agent_member_id).await?;
    let team_memory_allowed =
        is_team_memory_allowed_for_agent_in_tx(conn, workspace_id, agent_member_id).await?;
    let notifications = record_ownership_transition_notifications_in_tx(
        conn,
        workspace_id,
        transition_id,
        agent_member_id,
        &agent.display_name,
        OwnershipTransitionKind::RevertToPersonal,
        &grants,
        team_memory_allowed,
    )
    .await?;

    Ok(Ok(OwnershipTransitionOutcome {
        transition_id,
        agent_member_id,
        transition_kind: OwnershipTransitionKind::RevertToPersonal,
        classification: AgentClassification::Personal,
        previous_co_owner: actor_member_id,
        source_promotion_proposal_id: Some(prop.proposal_id),
        connections: PromotionConnectionOutcome {
            personal_subscription: live_conn.personal_subscription,
            personal_key: personal_key_state,
            personal_app: personal_app_state,
            owner_pays_confirmed,
            retained_personal_link_id,
            retained_app_owner_id: restored_connector_owner_id,
        },
        detached_team_connections: Some(detached_team),
        team_memory_allowed,
        remaining_grant_count: grants.len(),
        notifications,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn qual(role: RegistrationCallerRole) -> MemberQualificationFacts {
        MemberQualificationFacts {
            is_human: true,
            is_active: true,
            is_not_deleted: true,
            role: Some(role),
        }
    }

    fn qdec(
        role: PromotionDecisionRole,
        actor: Uuid,
        decision: PromotionDecisionKind,
        retention: PromotionRetentionInput,
    ) -> QualifiedPromotionDecision {
        QualifiedPromotionDecision {
            record: PromotionDecisionRecord {
                role,
                decided_by_member_id: actor,
                decision,
                retention,
                decided_at_ms: 1,
            },
            is_live_qualified: true,
        }
    }

    #[test]
    fn single_party_or_rejection_never_promotes_and_both_orders_promote() {
        let owner = Uuid::from_u128(1);
        let admin = Uuid::from_u128(2);
        let none = PromotionRetentionInput::default();

        // Owner alone -> Pending
        assert_eq!(
            evaluate_promotion_decisions(
                owner,
                true,
                2,
                &[qdec(
                    PromotionDecisionRole::Owner,
                    owner,
                    PromotionDecisionKind::Approve,
                    none
                )]
            ),
            PromotionVerdict::Pending
        );
        // Admin alone -> Pending
        assert_eq!(
            evaluate_promotion_decisions(
                owner,
                true,
                2,
                &[qdec(
                    PromotionDecisionRole::WorkspaceAdmin,
                    admin,
                    PromotionDecisionKind::Approve,
                    none
                )]
            ),
            PromotionVerdict::Pending
        );
        // Rejection -> Rejected even if other approved
        assert_eq!(
            evaluate_promotion_decisions(
                owner,
                true,
                2,
                &[
                    qdec(
                        PromotionDecisionRole::Owner,
                        owner,
                        PromotionDecisionKind::Approve,
                        none
                    ),
                    qdec(
                        PromotionDecisionRole::WorkspaceAdmin,
                        admin,
                        PromotionDecisionKind::Reject,
                        none
                    ),
                ]
            ),
            PromotionVerdict::Rejected
        );
        // Both approve -> Promote
        assert_eq!(
            evaluate_promotion_decisions(
                owner,
                true,
                2,
                &[
                    qdec(
                        PromotionDecisionRole::WorkspaceAdmin,
                        admin,
                        PromotionDecisionKind::Approve,
                        none
                    ),
                    qdec(
                        PromotionDecisionRole::Owner,
                        owner,
                        PromotionDecisionKind::Approve,
                        none
                    ),
                ]
            ),
            PromotionVerdict::Promote {
                retention: none,
                sole_admin_self_promotion: false,
            }
        );
    }

    #[test]
    fn sole_admin_owner_needs_two_decisions_and_second_admin_blocks_self_promotion() {
        let owner_admin = Uuid::from_u128(10);
        let none = PromotionRetentionInput::default();

        // Sole admin with only 1 decision (owner only) -> Pending
        assert_eq!(
            evaluate_promotion_decisions(
                owner_admin,
                true,
                1,
                &[qdec(
                    PromotionDecisionRole::Owner,
                    owner_admin,
                    PromotionDecisionKind::Approve,
                    none
                )]
            ),
            PromotionVerdict::Pending
        );
        // Sole admin with both owner + workspace_admin decisions -> Promote
        assert_eq!(
            evaluate_promotion_decisions(
                owner_admin,
                true,
                1,
                &[
                    qdec(
                        PromotionDecisionRole::Owner,
                        owner_admin,
                        PromotionDecisionKind::Approve,
                        none
                    ),
                    qdec(
                        PromotionDecisionRole::WorkspaceAdmin,
                        owner_admin,
                        PromotionDecisionKind::Approve,
                        none,
                    ),
                ]
            ),
            PromotionVerdict::Promote {
                retention: none,
                sole_admin_self_promotion: true,
            }
        );
        // Two workspace admins exist -> same person deciding both stays Pending
        assert_eq!(
            evaluate_promotion_decisions(
                owner_admin,
                true,
                2,
                &[
                    qdec(
                        PromotionDecisionRole::Owner,
                        owner_admin,
                        PromotionDecisionKind::Approve,
                        none
                    ),
                    qdec(
                        PromotionDecisionRole::WorkspaceAdmin,
                        owner_admin,
                        PromotionDecisionKind::Approve,
                        none,
                    ),
                ]
            ),
            PromotionVerdict::Pending
        );
    }

    #[test]
    fn retention_validation_enforces_owner_only_and_owner_pays_reconfirmation() {
        let keep_key = PromotionRetentionInput {
            keep_personal_key: true,
            owner_pays_confirmed: false,
            ..Default::default()
        };
        assert_eq!(
            validate_promotion_retention(
                PromotionDecisionRole::Owner,
                PromotionDecisionKind::Approve,
                keep_key,
            ),
            Err(PromotionRefusal::OwnerPaysConfirmationRequired)
        );
        assert_eq!(
            validate_promotion_retention(
                PromotionDecisionRole::WorkspaceAdmin,
                PromotionDecisionKind::Approve,
                PromotionRetentionInput {
                    owner_pays_confirmed: true,
                    ..keep_key
                },
            ),
            Err(PromotionRefusal::OwnerOnlyConnectionSelection)
        );
        assert_eq!(
            validate_promotion_retention(
                PromotionDecisionRole::Owner,
                PromotionDecisionKind::Approve,
                PromotionRetentionInput {
                    owner_pays_confirmed: true,
                    ..keep_key
                },
            ),
            Ok(())
        );
    }

    #[test]
    fn caller_role_resolution_refuses_guests_and_requires_explicit_role_for_dual_holder() {
        let owner = Uuid::from_u128(1);
        let other = Uuid::from_u128(2);
        assert_eq!(
            resolve_promotion_caller_role(
                owner,
                Some(qual(RegistrationCallerRole::Guest)),
                owner,
                None
            ),
            Err(PromotionRefusal::Forbidden)
        );
        assert_eq!(
            resolve_promotion_caller_role(
                other,
                Some(qual(RegistrationCallerRole::Member)),
                owner,
                None
            ),
            Err(PromotionRefusal::Forbidden)
        );
        assert_eq!(
            resolve_promotion_caller_role(
                owner,
                Some(qual(RegistrationCallerRole::Admin)),
                owner,
                None
            ),
            Err(PromotionRefusal::ActingRoleRequired)
        );
        assert_eq!(
            resolve_promotion_caller_role(
                owner,
                Some(qual(RegistrationCallerRole::Admin)),
                owner,
                Some(PromotionDecisionRole::Owner),
            ),
            Ok(PromotionDecisionRole::Owner)
        );
    }

    #[test]
    fn co_managing_owner_eligibility_refuses_non_owner_admin_guest_and_transferred() {
        let owner = Uuid::from_u128(101);
        let admin = Uuid::from_u128(102);
        // Active co-managing owner -> Ok
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(owner),
                owner,
                Some(qual(RegistrationCallerRole::Member)),
            ),
            Ok(())
        );
        // Workspace admin who is not co-managing owner -> Forbidden
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(owner),
                admin,
                Some(qual(RegistrationCallerRole::Admin)),
            ),
            Err(OwnershipTransitionRefusal::Forbidden)
        );
        // Former owner after transfer (co_managing_owner_id == None) -> Forbidden
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                None,
                owner,
                Some(qual(RegistrationCallerRole::Member)),
            ),
            Err(OwnershipTransitionRefusal::Forbidden)
        );
        // Demoted to guest -> Forbidden
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(owner),
                owner,
                Some(qual(RegistrationCallerRole::Guest)),
            ),
            Err(OwnershipTransitionRefusal::Forbidden)
        );
        // Suspended co-managing owner -> Forbidden
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(owner),
                owner,
                Some(MemberQualificationFacts {
                    is_active: false,
                    ..qual(RegistrationCallerRole::Member)
                }),
            ),
            Err(OwnershipTransitionRefusal::Forbidden)
        );
        // Pending classification -> ClassificationPending
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Pending,
                None,
                None,
                owner,
                Some(qual(RegistrationCallerRole::Member)),
            ),
            Err(OwnershipTransitionRefusal::ClassificationPending)
        );
        // Already personal -> TeamAgentRequired
        assert_eq!(
            evaluate_co_managing_owner_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Personal),
                None,
                owner,
                Some(qual(RegistrationCallerRole::Member)),
            ),
            Err(OwnershipTransitionRefusal::TeamAgentRequired)
        );
    }

    #[test]
    fn revert_eligibility_allows_only_unreverted_promoted_team_agent_for_live_co_owner() {
        let owner = Uuid::from_u128(201);
        let prop = LatestPromotedProposal {
            proposal_id: Uuid::from_u128(202),
            owner_member_id: owner,
            personal_subscription_state: "retained".into(),
            personal_key_state: "none".into(),
            personal_app_state: "retained_suspended".into(),
            owner_pays_confirmed: true,
            retained_personal_link_id: None,
            retained_app_owner_id: Some(owner),
            already_reverted: false,
        };
        // Team-registered agent (no promoted_from_personal) -> PromotionHistoryRequired
        assert_eq!(
            evaluate_revert_promotion_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(ClassificationSource::TeamRegistration.as_str()),
                Some(owner),
                Some(owner),
                owner,
                Some(qual(RegistrationCallerRole::Member)),
                None,
            ),
            Err(OwnershipTransitionRefusal::PromotionHistoryRequired)
        );
        // Already reverted promotion -> PromotionHistoryRequired
        assert_eq!(
            evaluate_revert_promotion_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(ClassificationSource::PromotedFromPersonal.as_str()),
                Some(owner),
                Some(owner),
                owner,
                Some(qual(RegistrationCallerRole::Member)),
                Some(LatestPromotedProposal {
                    already_reverted: true,
                    ..prop.clone()
                }),
            ),
            Err(OwnershipTransitionRefusal::PromotionHistoryRequired)
        );
        // Valid promoted team agent + live co-owner -> Ok
        assert_eq!(
            evaluate_revert_promotion_eligibility(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                Some(ClassificationSource::PromotedFromPersonal.as_str()),
                Some(owner),
                Some(owner),
                owner,
                Some(qual(RegistrationCallerRole::Member)),
                Some(prop.clone()),
            ),
            Ok(prop)
        );
    }

    #[test]
    fn transfer_retention_defaults_to_detach_and_closes_personal_app() {
        let owner = Uuid::from_u128(301);
        let link = Uuid::from_u128(302);
        let live = LivePersonalConnectionState {
            source_promotion_proposal_id: Some(Uuid::from_u128(303)),
            connection_owner_member_id: Some(owner),
            personal_subscription: "retained".into(),
            personal_key: "retained".into(),
            personal_app: "retained_suspended".into(),
            owner_pays_confirmed: true,
            retained_personal_link_id: Some(link),
            retained_app_owner_id: Some(owner),
        };
        assert_eq!(
            validate_transfer_retention(TransferRetentionInput {
                keep_personal_key: true,
                owner_pays_confirmed: false,
                ..Default::default()
            }),
            Err(OwnershipTransitionRefusal::OwnerPaysConfirmationRequired)
        );
        // Default transfer detaches sub, key, and app
        let default_out =
            resolve_transfer_connections(&live, TransferRetentionInput::default(), true);
        assert_eq!(default_out.personal_subscription, "detached");
        assert_eq!(default_out.personal_key, "detached");
        assert_eq!(default_out.personal_app, "detached");
        assert_eq!(default_out.retained_personal_link_id, None);
        assert!(!default_out.owner_pays_confirmed);

        // Re-selecting only key with owner_pays_confirmed keeps key, detaches sub & closes app
        let selective_out = resolve_transfer_connections(
            &live,
            TransferRetentionInput {
                keep_personal_subscription: false,
                keep_personal_key: true,
                owner_pays_confirmed: true,
            },
            true,
        );
        assert_eq!(selective_out.personal_subscription, "detached");
        assert_eq!(selective_out.personal_key, "retained");
        assert_eq!(selective_out.personal_app, "detached");
        assert_eq!(selective_out.retained_personal_link_id, Some(link));
        assert!(selective_out.owner_pays_confirmed);
    }

    #[test]
    fn invisible_private_channel_name_and_id_are_masked_in_transition_notice() {
        let pub_ch = Uuid::from_u128(401);
        let priv_ch = Uuid::from_u128(402);
        let grants = vec![
            LiveChannelGrantFact {
                grant_id: Uuid::from_u128(411),
                channel_id: pub_ch,
                channel_kind: "public".into(),
                channel_name: Some("general".into()),
                tier: "since_approved".into(),
                approved_by_member_id: None,
            },
            LiveChannelGrantFact {
                grant_id: Uuid::from_u128(412),
                channel_id: priv_ch,
                channel_kind: "private".into(),
                channel_name: Some("secret-finance".into()),
                tier: "history".into(),
                approved_by_member_id: None,
            },
        ];
        let visible: BTreeSet<Uuid> = [pub_ch].into_iter().collect();
        let masked = mask_remaining_grants_for_recipient(&grants, &visible);
        assert_eq!(masked.len(), 2);
        assert_eq!(masked[0].channel_id, Some(pub_ch));
        assert_eq!(masked[0].channel_name.as_deref(), Some("general"));
        assert!(masked[0].channel_visible);
        assert_eq!(masked[1].channel_id, None);
        assert_eq!(masked[1].channel_name, None);
        assert!(!masked[1].channel_visible);
        assert_eq!(masked[1].tier, "history");

        let summary = ownership_transition_summary_line(
            "Bot",
            OwnershipTransitionKind::TransferToTeam,
            2,
            true,
        );
        assert!(!summary.contains("secret-finance"));
        assert!(!summary.contains("general"));
    }

    #[test]
    fn detach_preserves_retained_suspended_personal_app_while_transfer_closes_it() {
        let owner = Uuid::from_u128(501);
        let link = Uuid::from_u128(502);
        let co_managed_live = LivePersonalConnectionState {
            source_promotion_proposal_id: Some(Uuid::from_u128(503)),
            connection_owner_member_id: Some(owner),
            personal_subscription: "none".into(),
            personal_key: "retained".into(),
            personal_app: "retained_suspended".into(),
            owner_pays_confirmed: true,
            retained_personal_link_id: Some(link),
            retained_app_owner_id: Some(owner),
        };

        // 1. No-op detach during co-management (asking to detach subscription when none) keeps
        //    both retained key and retained_suspended personal app intact.
        let noop = resolve_detach_connections(
            &co_managed_live,
            DetachPersonalConnectionsInput {
                detach_personal_subscription: true,
                detach_personal_key: false,
            },
        );
        assert!(!noop.changed());
        assert_eq!(noop.connections.personal_subscription, "none");
        assert_eq!(noop.connections.personal_key, "retained");
        assert_eq!(noop.connections.personal_app, "retained_suspended");
        assert_eq!(noop.connections.retained_personal_link_id, Some(link));
        assert_eq!(noop.connections.retained_app_owner_id, Some(owner));
        assert!(noop.connections.owner_pays_confirmed);

        // 2. Selective key detach during co-management detaches ONLY the key and preserves
        //    `retained_suspended` + `retained_app_owner_id` for a later revert.
        let det_key = resolve_detach_connections(
            &co_managed_live,
            DetachPersonalConnectionsInput {
                detach_personal_subscription: false,
                detach_personal_key: true,
            },
        );
        assert!(det_key.changed());
        assert!(det_key.detach_key_now);
        assert!(!det_key.detach_sub_now);
        assert_eq!(det_key.connections.personal_key, "detached");
        assert_eq!(det_key.connections.personal_app, "retained_suspended");
        assert_eq!(det_key.connections.retained_personal_link_id, None);
        assert_eq!(det_key.connections.retained_app_owner_id, Some(owner));
        assert!(!det_key.connections.owner_pays_confirmed);

        // 3. Transfer to team DOES close `retained_suspended` -> `detached`.
        let after_transfer =
            resolve_transfer_connections(&co_managed_live, TransferRetentionInput::default(), true);
        assert_eq!(after_transfer.personal_app, "detached");
        assert_eq!(after_transfer.retained_app_owner_id, None);

        // 4. Post-transfer detach keeps `personal_app = "detached"`.
        let post_transfer_live = LivePersonalConnectionState {
            personal_app: "detached".into(),
            retained_app_owner_id: None,
            ..co_managed_live
        };
        let post_det = resolve_detach_connections(
            &post_transfer_live,
            DetachPersonalConnectionsInput {
                detach_personal_subscription: false,
                detach_personal_key: true,
            },
        );
        assert!(post_det.changed());
        assert_eq!(post_det.connections.personal_key, "detached");
        assert_eq!(post_det.connections.personal_app, "detached");
        assert_eq!(post_det.connections.retained_app_owner_id, None);
    }

    #[test]
    fn transition_notification_recipients_include_sole_admin_actor_and_deduplicate_dual_roles() {
        let sole_admin = Uuid::from_u128(601);
        let ch_approver = Uuid::from_u128(602);
        let other_admin = Uuid::from_u128(603);

        // Sole workspace admin acting as co-managing owner -> receives 1 notification (not 0).
        assert_eq!(
            resolve_transition_notification_recipients(&[sole_admin], &[]),
            vec![sole_admin]
        );

        // Actor who is BOTH sole workspace admin AND channel grant approver -> deduplicated to 1.
        assert_eq!(
            resolve_transition_notification_recipients(&[sole_admin], &[sole_admin, sole_admin]),
            vec![sole_admin]
        );

        // Dual-role admin + separate channel approver -> sorted unique recipients.
        assert_eq!(
            resolve_transition_notification_recipients(
                &[other_admin, sole_admin],
                &[sole_admin, ch_approver, ch_approver],
            ),
            vec![sole_admin, ch_approver, other_admin]
        );
    }
}
