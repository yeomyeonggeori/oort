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
//!   with `co_managing_owner_id = owner_human_id`, and blocking personal app reads while team
//!   ([`blocks_personal_app_reads_while_team_in_tx`]).

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::{
    member_qualification_in_tx, parse_stored_classification, AgentClassification,
    AgentClassificationStatus, ClassificationSource, MemberQualificationFacts,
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
    pub co_managing_owner_id: Option<Uuid>,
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
    co_managing_owner_id: Option<Uuid>,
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
                a.co_managing_owner_id, \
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
        co_managing_owner_id: row.try_get("co_managing_owner_id")?,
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
                co_managing_owner_id: Some(owner_member_id),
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
            co_managing_owner_id: None,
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
            co_managing_owner_id: agent.co_managing_owner_id,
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
                co_managing_owner_id: None,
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
                co_managing_owner_id: None,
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
            co_managing_owner_id: None,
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
                co_managing_owner_id: Some(owner_member_id),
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
    sqlx::query(
        "UPDATE agent \
            SET classification = 'team', \
                classification_status = 'classified', \
                classification_source = $3, \
                classification_pending_reason = NULL, \
                co_managing_owner_id = $4, \
                classified_at = now(), \
                connector_owner_human_id = NULL, \
                personal_agent = CASE WHEN $5 THEN false ELSE personal_agent END, \
                personal_disabled_at = CASE WHEN $5 THEN NULL ELSE personal_disabled_at END, \
                subscription_device_id = CASE WHEN $5 THEN NULL ELSE subscription_device_id END \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(ClassificationSource::PromotedFromPersonal.as_str())
    .bind(owner_member_id)
    .bind(detach_subscription)
    .execute(&mut *conn)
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::classification::RegistrationCallerRole;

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
}
