//! Per-agent team-memory read grants — storage, single verdict, R55 admin
//! grant/revoke, and R56 owner opt-out/resume (#6668).
//!
//! Grounded in:
//! * `docs/adr/0196-team-memory-v2.md` 증보 2026-12-02 (Accepted 2026-12-03)
//!   불변식 4 첫 줄 · 감사 문장 · 수용 기준 「에이전트별 팀 기억 허용」 ·
//!   「권한 표와의 접점」 R55 · R56 · 「끄기와 복구」
//! * `docs/adr/0229-who-can-do-what.md` R55 · R56
//!
//! ## Core invariants
//!
//! 1. **Default off for every agent (personal and team).** Absence of a row in
//!    `agent_team_memory_grant` evaluates to [`TeamMemoryReadVerdict::Deny`].
//! 2. **Workspace-scoped single verdict.** [`evaluate_team_memory_read`] and
//!    [`evaluate_agent_team_memory_read_in_tx`] return `Allow` ONLY when the
//!    agent is active in `workspace_id`, a workspace administrator grant is
//!    currently live (`granted_at` set, `revoked_at` absent), and the agent's
//!    owner has not opted out (`!owner_opted_out`). A grant in workspace A
//!    never crosses into workspace B.
//! 3. **R55 (admin grant / revoke / eligible list).** ONLY an active human
//!    workspace `owner` or `admin` of the target workspace on a full person
//!    session is authorized. Non-admin agent owners, pure installation
//!    operators, ordinary members, channel admins, guests, agents themselves,
//!    and admins of other workspaces are all refused with zero writes and zero
//!    audits.
//! 4. **R56 (owner opt-out / resume).** ONLY the target agent's own active,
//!    non-deleted, non-guest human owner may change `owner_opted_out`. Non-owners
//!    (explicitly including a workspace admin who does not own the agent) are
//!    refused. Turning off (`opted_out = true`) is always allowed for the owner;
//!    resuming (`opted_out = false`) is ONLY allowed while a workspace admin
//!    grant is currently live (an owner can never undo a missing or revoked
//!    admin grant).
//! 5. **Idempotent writes and zero memory content.** Duplicate same-state
//!    requests produce zero DB mutations and zero audit rows. Neither queries
//!    nor responses nor audit payloads ever touch `mem_*` tables or carry
//!    memory titles, bodies, or counts.
//! 6. **Serving judges the same row in SQL.** This module stores, reads,
//!    updates, and judges the grant for the admin and owner routes. D7 automatic
//!    memory serving judges the same row in SQL (`mem_run_team_memory_ok`, #7353);
//!    `memory_team_memory_grant_serving_pg` keeps the two verdicts equal.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::{
    parse_stored_classification, resolve_agent_axes, AgentAxisInput, AgentClassification,
    AgentClassificationStatus, AgentExecutionPlace, AgentInvocationScope, MemberQualificationFacts,
    RegistrationCallerRole,
};
use crate::subscription::SubscriptionHarness;

/// Audit action when a workspace admin grants team memory reading to an agent (R55).
pub const AUDIT_AGENT_TEAM_MEMORY_GRANTED: &str = "memory.agent_grant.granted";
/// Audit action when a workspace admin revokes team memory reading from an agent (R55).
pub const AUDIT_AGENT_TEAM_MEMORY_REVOKED: &str = "memory.agent_grant.revoked";
/// Audit action when the agent's owner turns off team memory reading (R56).
pub const AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT: &str = "memory.agent_grant.owner_opted_out";
/// Audit action when the agent's owner resumes team memory reading under a live admin grant (R56).
pub const AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED: &str = "memory.agent_grant.owner_resumed";
/// Versioned audit `detail.schema` for all four grant/opt-out events (no memory content).
pub const AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT: &str = "momo.memory.agent_grant.v1";

/// Closed 409 error code when an agent owner attempts to resume team memory
/// reading without a currently live workspace administrator grant (ADR-0229 R56).
pub const CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED: &str = "team_memory_admin_grant_required";

/// One stored row from `agent_team_memory_grant` keyed by `(workspace_id, agent_member_id)`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentTeamMemoryGrant {
    pub workspace_id: Uuid,
    pub agent_member_id: Uuid,
    pub granted_by_member_id: Option<Uuid>,
    pub granted_at: Option<DateTime<Utc>>,
    pub revoked_by_member_id: Option<Uuid>,
    pub revoked_at: Option<DateTime<Utc>>,
    pub owner_opted_out: bool,
    pub owner_opted_out_by: Option<Uuid>,
    pub owner_opted_out_at: Option<DateTime<Utc>>,
}

impl AgentTeamMemoryGrant {
    /// Returns `true` only when a workspace administrator grant is recorded and
    /// has not been revoked.
    pub fn is_admin_grant_live(&self) -> bool {
        self.granted_at.is_some()
            && self.granted_by_member_id.is_some()
            && self.revoked_at.is_none()
    }
}

/// Closed reason why [`evaluate_team_memory_read`] denied team memory reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryReadDenyReason {
    /// No grant record exists for this agent in this workspace (default off).
    NoGrant,
    /// The grant row does not belong to the requested `(workspace_id, agent_member_id)`.
    ScopeMismatch,
    /// The target agent is not an active non-deleted agent in this workspace.
    AgentInactive,
    /// The row exists (for example, owner opted out first) but no admin has granted yet.
    AdminGrantMissing,
    /// A workspace administrator revoked team memory reading.
    AdminGrantRevoked,
    /// The agent's owner has opted out of team memory reading.
    OwnerOptedOut,
}

/// Result of the single per-agent team-memory read verdict (ADR-0196 불변식 4).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryReadVerdict {
    Allow,
    Deny(TeamMemoryReadDenyReason),
}

impl TeamMemoryReadVerdict {
    pub const fn is_allowed(self) -> bool {
        matches!(self, Self::Allow)
    }
}

/// Single pure verdict: may `agent_member_id` read team memory in `workspace_id`?
///
/// Returns [`TeamMemoryReadVerdict::Allow`] ONLY when:
/// 1. the agent is active in `workspace_id`,
/// 2. a grant row exists for the exact `(workspace_id, agent_member_id)` pair,
/// 3. the workspace admin grant is currently live (`granted_at` + `granted_by` set,
///    `revoked_at` absent), and
/// 4. the agent's owner has not opted out (`!owner_opted_out`).
pub fn evaluate_team_memory_read(
    workspace_id: Uuid,
    agent_member_id: Uuid,
    agent_is_active: bool,
    grant: Option<&AgentTeamMemoryGrant>,
) -> TeamMemoryReadVerdict {
    if !agent_is_active {
        return TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AgentInactive);
    }
    let Some(grant) = grant else {
        return TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant);
    };
    if grant.workspace_id != workspace_id || grant.agent_member_id != agent_member_id {
        return TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::ScopeMismatch);
    }
    if grant.granted_at.is_none() || grant.granted_by_member_id.is_none() {
        return TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AdminGrantMissing);
    }
    if grant.revoked_at.is_some() {
        return TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AdminGrantRevoked);
    }
    if grant.owner_opted_out {
        return TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::OwnerOptedOut);
    }
    TeamMemoryReadVerdict::Allow
}

/// Boolean helper over [`evaluate_team_memory_read`].
pub fn can_agent_read_team_memory(
    workspace_id: Uuid,
    agent_member_id: Uuid,
    agent_is_active: bool,
    grant: Option<&AgentTeamMemoryGrant>,
) -> bool {
    evaluate_team_memory_read(workspace_id, agent_member_id, agent_is_active, grant).is_allowed()
}

// ---------------------------------------------------------------------------
// R55 · R56 authorization and state transitions (pure)
// ---------------------------------------------------------------------------

/// Closed refusal reasons for R55/R56 operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryGrantRefusal {
    /// R55 requires an active human workspace owner/admin of the target workspace.
    WorkspaceAdminRequired,
    /// R56 requires the target agent's own active, non-deleted, non-guest human owner.
    AgentOwnerRequired,
    /// Reading one agent's team-memory status requires either R55 admin or R56 owner.
    StatusReadNotAllowed,
    /// R56 resume (`opted_out = false`) requires a currently live admin grant.
    AdminGrantRequiredForOwnerResume,
    /// The target agent does not exist (or is deleted) in this workspace.
    AgentNotFound,
}

/// Caller attributes checked by [`authorize_team_memory_admin`] (R55).
///
/// Channel roles, agent ownership, and installation operator flags are
/// intentionally NOT inputs to this struct — they never grant R55 authority.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamMemoryAdminCaller {
    pub is_human: bool,
    pub is_full_person_session: bool,
    pub caller_workspace_id: Uuid,
    pub target_workspace_id: Uuid,
    pub workspace_role_in_target: Option<RegistrationCallerRole>,
}

/// R55 authority guard: ONLY an active human workspace `owner` or `admin` of
/// `target_workspace_id` on a full person session may grant, revoke, or list
/// eligible agents for team memory reading.
///
/// Refuses all seven negative roles:
/// 1. non-admin agent owner,
/// 2. installation operator without workspace admin role in the target workspace,
/// 3. ordinary workspace member,
/// 4. channel admin (non-workspace-admin),
/// 5. guest,
/// 6. agent itself (non-human),
/// 7. workspace admin of a different workspace.
pub fn authorize_team_memory_admin(
    caller: TeamMemoryAdminCaller,
) -> Result<(), TeamMemoryGrantRefusal> {
    if !caller.is_human
        || !caller.is_full_person_session
        || caller.caller_workspace_id != caller.target_workspace_id
        || !caller
            .workspace_role_in_target
            .is_some_and(RegistrationCallerRole::is_admin)
    {
        return Err(TeamMemoryGrantRefusal::WorkspaceAdminRequired);
    }
    Ok(())
}

/// Caller attributes checked by [`authorize_team_memory_owner`] (R56).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamMemoryOwnerCaller {
    pub is_human: bool,
    pub is_full_person_session: bool,
    pub caller_workspace_id: Uuid,
    pub target_workspace_id: Uuid,
    pub actor_member_id: Uuid,
    pub actor_qualification: Option<MemberQualificationFacts>,
    pub effective_agent_owner_id: Option<Uuid>,
}

/// R56 authority guard: ONLY the target agent's own active, non-deleted,
/// non-guest human owner in `target_workspace_id` on a full person session may
/// change `owner_opted_out`.
///
/// Explicitly refuses any non-owner — including a workspace owner/admin who
/// does not own the target agent.
pub fn authorize_team_memory_owner(
    caller: TeamMemoryOwnerCaller,
) -> Result<(), TeamMemoryGrantRefusal> {
    let qualified_human = caller.is_human
        && caller.is_full_person_session
        && caller.caller_workspace_id == caller.target_workspace_id
        && caller
            .actor_qualification
            .is_some_and(MemberQualificationFacts::is_active_non_guest_human);
    if !qualified_human || caller.effective_agent_owner_id != Some(caller.actor_member_id) {
        return Err(TeamMemoryGrantRefusal::AgentOwnerRequired);
    }
    Ok(())
}

/// Read authority for one agent's team-memory grant status: workspace admin
/// (R55) OR the target agent's active non-guest human owner (R56).
pub fn authorize_team_memory_status_read(
    admin_caller: TeamMemoryAdminCaller,
    owner_caller: TeamMemoryOwnerCaller,
) -> Result<(), TeamMemoryGrantRefusal> {
    if authorize_team_memory_admin(admin_caller).is_ok()
        || authorize_team_memory_owner(owner_caller).is_ok()
    {
        return Ok(());
    }
    Err(TeamMemoryGrantRefusal::StatusReadNotAllowed)
}

/// Resolve the effective current human owner of an agent for R56 and the admin
/// eligible-agents list:
/// * `Classified + Personal` → `agent.owner_human_id`
/// * `Classified + Team` → `active_co_managing_owner_id` (already re-verified as
///   active, non-deleted, non-guest human; `None` once transferred to team only)
/// * `Pending` → `agent.owner_human_id` unless `classification_pending_reason`
///   is `"owner_mismatch"` (fail-closed)
pub fn resolve_effective_team_memory_owner(
    classification_status: AgentClassificationStatus,
    classification: Option<AgentClassification>,
    classification_pending_reason: Option<&str>,
    owner_human_id: Option<Uuid>,
    active_co_managing_owner_id: Option<Uuid>,
) -> Option<Uuid> {
    match (classification_status, classification) {
        (AgentClassificationStatus::Classified, Some(AgentClassification::Personal)) => {
            owner_human_id
        }
        (AgentClassificationStatus::Classified, Some(AgentClassification::Team)) => {
            active_co_managing_owner_id
        }
        _ => {
            if classification_pending_reason == Some("owner_mismatch") {
                None
            } else {
                owner_human_id
            }
        }
    }
}

/// Pure transition for R55 workspace-admin grant/revoke writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AdminGrantTransition {
    /// Target state is already stored — zero DB writes, zero audit rows.
    NoOp,
    /// Transition from absent/never-granted/revoked → live admin grant (1 audit).
    Grant,
    /// Transition from live admin grant → revoked (1 audit).
    Revoke,
}

/// Decide the R55 admin transition from current grant state.
pub fn decide_admin_grant_change(
    current: Option<&AgentTeamMemoryGrant>,
    allow: bool,
) -> AdminGrantTransition {
    let currently_live = current.is_some_and(AgentTeamMemoryGrant::is_admin_grant_live);
    if allow {
        if currently_live {
            AdminGrantTransition::NoOp
        } else {
            AdminGrantTransition::Grant
        }
    } else if currently_live {
        AdminGrantTransition::Revoke
    } else {
        AdminGrantTransition::NoOp
    }
}

/// Pure transition for R56 owner opt-out/resume writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerOptOutTransition {
    /// Target state is already stored — zero DB writes, zero audit rows.
    NoOp,
    /// Transition `owner_opted_out`: `false` → `true` (1 audit).
    SetOptedOut,
    /// Transition `owner_opted_out`: `true` → `false` under a live admin grant (1 audit).
    ClearOptedOut,
}

/// Decide the R56 owner transition from current grant state.
///
/// Turning off (`requested_opted_out = true`) is always allowed for the owner.
/// Resuming (`requested_opted_out = false`) is ONLY allowed while a workspace
/// admin grant is currently live; if no admin grant exists or the admin has
/// revoked it, returns [`TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume`].
pub fn decide_owner_opt_out_change(
    current: Option<&AgentTeamMemoryGrant>,
    requested_opted_out: bool,
) -> Result<OwnerOptOutTransition, TeamMemoryGrantRefusal> {
    let currently_opted_out = current.is_some_and(|grant| grant.owner_opted_out);
    let admin_grant_live = current.is_some_and(AgentTeamMemoryGrant::is_admin_grant_live);

    if requested_opted_out {
        if currently_opted_out {
            return Ok(OwnerOptOutTransition::NoOp);
        }
        return Ok(OwnerOptOutTransition::SetOptedOut);
    }

    if !admin_grant_live {
        return Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume);
    }
    if !currently_opted_out {
        return Ok(OwnerOptOutTransition::NoOp);
    }
    Ok(OwnerOptOutTransition::ClearOptedOut)
}

// ---------------------------------------------------------------------------
// Read/write views and tenant-transaction DB operations (runtime sqlx)
// ---------------------------------------------------------------------------

/// One agent row for the admin eligible-agents list (`GET .../memory/agent-grants`)
/// and single-agent status read (`GET .../agents/{agent}/team-memory-grant`).
///
/// Carries only agent metadata and grant/opt-out flags — never memory titles,
/// bodies, or counts.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentTeamMemoryGrantView {
    pub agent_member_id: Uuid,
    pub handle: String,
    pub display_name: String,
    pub status: String,
    pub classification: Option<AgentClassification>,
    pub classification_status: AgentClassificationStatus,
    pub owner: Option<(Uuid, String)>,
    pub invocation_scope: AgentInvocationScope,
    pub execution_place: AgentExecutionPlace,
    pub grant: Option<AgentTeamMemoryGrant>,
    pub can_read_team_memory: bool,
}

/// Audit event produced when a write actually mutated state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryGrantAuditKind {
    Granted,
    Revoked,
    OwnerOptedOut,
    OwnerResumed,
}

impl TeamMemoryGrantAuditKind {
    pub const fn audit_action(self) -> &'static str {
        match self {
            Self::Granted => AUDIT_AGENT_TEAM_MEMORY_GRANTED,
            Self::Revoked => AUDIT_AGENT_TEAM_MEMORY_REVOKED,
            Self::OwnerOptedOut => AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT,
            Self::OwnerResumed => AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED,
        }
    }

    pub const fn detail_action(self) -> &'static str {
        match self {
            Self::Granted => "granted",
            Self::Revoked => "revoked",
            Self::OwnerOptedOut => "owner_opted_out",
            Self::OwnerResumed => "owner_resumed",
        }
    }
}

/// Outcome of an authorized R55 or R56 mutation inside a tenant transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamMemoryGrantMutationOutcome {
    pub view: AgentTeamMemoryGrantView,
    /// `Some(_)` iff a DB row was inserted or updated (1 audit required);
    /// `None` on idempotent no-op (0 writes, 0 audits).
    pub audit_kind: Option<TeamMemoryGrantAuditKind>,
}

/// Locked target-agent snapshot inside a tenant transaction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LockedTeamMemoryAgent {
    pub agent_member_id: Uuid,
    pub effective_owner_id: Option<Uuid>,
}

fn grant_from_joined_row(
    row: &sqlx::postgres::PgRow,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentTeamMemoryGrant>, DbError> {
    let grant_ws: Option<Uuid> = row.try_get("g_workspace_id")?;
    if grant_ws.is_none() {
        return Ok(None);
    }
    Ok(Some(AgentTeamMemoryGrant {
        workspace_id,
        agent_member_id,
        granted_by_member_id: row.try_get("g_granted_by_member_id")?,
        granted_at: row.try_get("g_granted_at")?,
        revoked_by_member_id: row.try_get("g_revoked_by_member_id")?,
        revoked_at: row.try_get("g_revoked_at")?,
        owner_opted_out: row
            .try_get::<Option<bool>, _>("g_owner_opted_out")?
            .unwrap_or(false),
        owner_opted_out_by: row.try_get("g_owner_opted_out_by")?,
        owner_opted_out_at: row.try_get("g_owner_opted_out_at")?,
    }))
}

fn grant_from_table_row(row: &sqlx::postgres::PgRow) -> Result<AgentTeamMemoryGrant, DbError> {
    Ok(AgentTeamMemoryGrant {
        workspace_id: row.try_get("workspace_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        granted_by_member_id: row.try_get("granted_by_member_id")?,
        granted_at: row.try_get("granted_at")?,
        revoked_by_member_id: row.try_get("revoked_by_member_id")?,
        revoked_at: row.try_get("revoked_at")?,
        owner_opted_out: row.try_get("owner_opted_out")?,
        owner_opted_out_by: row.try_get("owner_opted_out_by")?,
        owner_opted_out_at: row.try_get("owner_opted_out_at")?,
    })
}

/// Lock the target agent row (`FOR UPDATE OF a`) inside a tenant transaction
/// and resolve its effective owner. Returns `Ok(None)` if the agent does not
/// exist or is soft-deleted in `workspace_id`.
pub async fn lock_team_memory_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LockedTeamMemoryAgent>, DbError> {
    let row = sqlx::query(
        "SELECT a.member_id, a.classification, a.classification_status, \
                a.classification_pending_reason, a.owner_human_id, \
                CASE WHEN a.classification_status = 'classified' \
                      AND a.classification = 'team' \
                      AND EXISTS ( \
                        SELECT 1 \
                          FROM member cm \
                          JOIN workspace_membership cwm \
                            ON cwm.workspace_id = cm.workspace_id \
                           AND cwm.member_id = cm.id \
                         WHERE cm.workspace_id = m.workspace_id \
                           AND cm.id = a.co_managing_owner_id \
                           AND cm.kind = 'human' \
                           AND cm.status = 'active' \
                           AND cm.deleted_at IS NULL \
                           AND cwm.role <> 'guest' \
                      ) \
                     THEN a.co_managing_owner_id \
                     ELSE NULL \
                END AS active_co_managing_owner_id \
           FROM agent a \
           JOIN member m \
             ON m.workspace_id = a.workspace_id \
            AND m.id = a.member_id \
          WHERE a.workspace_id = $1 \
            AND a.member_id = $2 \
            AND m.kind = 'agent' \
            AND m.deleted_at IS NULL \
            AND m.status::text <> 'deleted' \
          FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };

    let stored_classification: Option<String> = row.try_get("classification")?;
    let stored_status: String = row.try_get("classification_status")?;
    let pending_reason: Option<String> = row.try_get("classification_pending_reason")?;
    let owner_human_id: Option<Uuid> = row.try_get("owner_human_id")?;
    let active_co_owner: Option<Uuid> = row.try_get("active_co_managing_owner_id")?;
    let (classification, classification_status) =
        parse_stored_classification(stored_classification.as_deref(), &stored_status);
    let effective_owner_id = resolve_effective_team_memory_owner(
        classification_status,
        classification,
        pending_reason.as_deref(),
        owner_human_id,
        active_co_owner,
    );

    Ok(Some(LockedTeamMemoryAgent {
        agent_member_id: row.try_get("member_id")?,
        effective_owner_id,
    }))
}

/// Read the raw grant row for `(workspace_id, agent_member_id)` inside a tenant tx.
pub async fn load_team_memory_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentTeamMemoryGrant>, DbError> {
    let row = sqlx::query(
        "SELECT workspace_id, agent_member_id, granted_by_member_id, granted_at, \
                revoked_by_member_id, revoked_at, owner_opted_out, \
                owner_opted_out_by, owner_opted_out_at \
           FROM agent_team_memory_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(grant_from_table_row).transpose()
}

/// DB-backed verdict for the admin/owner routes and future memory tools. D7
/// serving uses its SQL twin `mem_run_team_memory_ok` (#7353), kept equal by
/// `the_sql_verdict_matches_the_rust_verdict`.
/// (ADR-0196 불변식 4).
///
/// Must run inside a tenant-scoped transaction (`SET LOCAL app.workspace_id = $1`).
/// Immediately reflects committed grant, revoke, opt-out, and resume writes with
/// zero caching.
pub async fn evaluate_agent_team_memory_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<TeamMemoryReadVerdict, DbError> {
    let row = sqlx::query(
        "SELECT (m.status = 'active' AND m.deleted_at IS NULL) AS agent_active, \
                g.workspace_id AS g_workspace_id, \
                g.granted_by_member_id AS g_granted_by_member_id, \
                g.granted_at AS g_granted_at, \
                g.revoked_by_member_id AS g_revoked_by_member_id, \
                g.revoked_at AS g_revoked_at, \
                g.owner_opted_out AS g_owner_opted_out, \
                g.owner_opted_out_by AS g_owner_opted_out_by, \
                g.owner_opted_out_at AS g_owner_opted_out_at \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
           LEFT JOIN agent_team_memory_grant g \
             ON g.workspace_id = m.workspace_id \
            AND g.agent_member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.kind = 'agent' \
            AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(TeamMemoryReadVerdict::Deny(
            TeamMemoryReadDenyReason::NoGrant,
        ));
    };
    let agent_active: bool = row.try_get("agent_active")?;
    let grant = grant_from_joined_row(&row, workspace_id, agent_member_id)?;
    Ok(evaluate_team_memory_read(
        workspace_id,
        agent_member_id,
        agent_active,
        grant.as_ref(),
    ))
}

/// Boolean DB-backed verdict helper over [`evaluate_agent_team_memory_read_in_tx`].
pub async fn can_agent_read_team_memory_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(
        evaluate_agent_team_memory_read_in_tx(conn, workspace_id, agent_member_id)
            .await?
            .is_allowed(),
    )
}

async fn load_views_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_filter: Option<Uuid>,
) -> Result<Vec<AgentTeamMemoryGrantView>, DbError> {
    let rows = sqlx::query(
        "SELECT m.id AS agent_id, m.handle, m.display_name, m.status::text AS member_status, \
                a.invocation_scope, a.subscription_harness, a.owner_human_id, \
                a.uses_owner_key, a.personal_agent, \
                a.classification, a.classification_status, a.classification_pending_reason, \
                CASE WHEN a.classification_status = 'classified' \
                      AND a.classification = 'team' \
                      AND EXISTS ( \
                        SELECT 1 \
                          FROM member cm \
                          JOIN workspace_membership cwm \
                            ON cwm.workspace_id = cm.workspace_id \
                           AND cwm.member_id = cm.id \
                         WHERE cm.workspace_id = m.workspace_id \
                           AND cm.id = a.co_managing_owner_id \
                           AND cm.kind = 'human' \
                           AND cm.status = 'active' \
                           AND cm.deleted_at IS NULL \
                           AND cwm.role <> 'guest' \
                      ) \
                     THEN a.co_managing_owner_id \
                     ELSE NULL \
                END AS active_co_managing_owner_id, \
                a.base_url, COALESCE(a.config->>'execution_mode', '') AS execution_mode, \
                EXISTS (SELECT 1 FROM agent_provider_pin p \
                         WHERE p.workspace_id = m.workspace_id \
                           AND p.agent_member_id = m.id \
                           AND p.kind = 'operator_env') \
                  AS has_operator_env_pin, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = m.workspace_id \
                           AND hc.agent_member_id = m.id) \
                  AS has_connection, \
                EXISTS (SELECT 1 FROM agent_card_registration acr \
                         WHERE acr.workspace_id = m.workspace_id \
                           AND acr.agent_member_id = m.id \
                           AND acr.status = 'confirmed') \
                  AS is_card, \
                (SELECT o.display_name FROM member o \
                  WHERE o.workspace_id = m.workspace_id AND o.id = a.owner_human_id) \
                  AS owner_display_name, \
                (SELECT co.display_name FROM member co \
                  WHERE co.workspace_id = m.workspace_id AND co.id = a.co_managing_owner_id) \
                  AS co_owner_display_name, \
                g.workspace_id AS g_workspace_id, \
                g.granted_by_member_id AS g_granted_by_member_id, \
                g.granted_at AS g_granted_at, \
                g.revoked_by_member_id AS g_revoked_by_member_id, \
                g.revoked_at AS g_revoked_at, \
                g.owner_opted_out AS g_owner_opted_out, \
                g.owner_opted_out_by AS g_owner_opted_out_by, \
                g.owner_opted_out_at AS g_owner_opted_out_at \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
           LEFT JOIN agent_team_memory_grant g \
             ON g.workspace_id = m.workspace_id \
            AND g.agent_member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'agent' \
            AND m.deleted_at IS NULL \
            AND m.status::text <> 'deleted' \
            AND ($2::uuid IS NULL OR m.id = $2) \
          ORDER BY m.created_at ASC, m.id ASC",
    )
    .bind(workspace_id)
    .bind(agent_filter)
    .fetch_all(&mut *conn)
    .await?;

    let mut views = Vec::with_capacity(rows.len());
    for row in &rows {
        let agent_member_id: Uuid = row.try_get("agent_id")?;
        let handle: String = row.try_get("handle")?;
        let display_name: String = row.try_get("display_name")?;
        let status: String = row.try_get("member_status")?;
        let invocation_scope: String = row.try_get("invocation_scope")?;
        let harness = row
            .try_get::<Option<String>, _>("subscription_harness")?
            .as_deref()
            .and_then(SubscriptionHarness::parse);
        let personal_agent: bool = row.try_get("personal_agent")?;
        let uses_owner_key: bool = row.try_get("uses_owner_key")?;
        let stored_classification: Option<String> = row.try_get("classification")?;
        let stored_status: String = row.try_get("classification_status")?;
        let pending_reason: Option<String> = row.try_get("classification_pending_reason")?;
        let owner_human_id: Option<Uuid> = row.try_get("owner_human_id")?;
        let active_co_owner: Option<Uuid> = row.try_get("active_co_managing_owner_id")?;
        let owner_display_name: Option<String> = row.try_get("owner_display_name")?;
        let co_owner_display_name: Option<String> = row.try_get("co_owner_display_name")?;
        let base_url: String = row.try_get("base_url")?;
        let execution_mode: String = row.try_get("execution_mode")?;
        let has_operator_env_pin: bool = row.try_get("has_operator_env_pin")?;
        let has_connection: bool = row.try_get("has_connection")?;
        let is_card: bool = row.try_get("is_card")?;

        let axes = resolve_agent_axes(&AgentAxisInput {
            stored_classification: stored_classification.as_deref(),
            stored_classification_status: &stored_status,
            invocation_scope: &invocation_scope,
            subscription_harness: harness,
            personal_agent,
            uses_owner_key,
            execution_mode: &execution_mode,
            base_url: &base_url,
            has_operator_env_pin,
            has_hosted_connection: has_connection,
            is_card,
        });

        let effective_owner_id = resolve_effective_team_memory_owner(
            axes.classification_status,
            axes.classification,
            pending_reason.as_deref(),
            owner_human_id,
            active_co_owner,
        );
        let owner = effective_owner_id.and_then(|id| {
            let name = if Some(id) == active_co_owner {
                co_owner_display_name.clone()
            } else if Some(id) == owner_human_id {
                owner_display_name.clone()
            } else {
                None
            }?;
            Some((id, name))
        });

        let grant = grant_from_joined_row(row, workspace_id, agent_member_id)?;
        let can_read_team_memory = can_agent_read_team_memory(
            workspace_id,
            agent_member_id,
            status == "active",
            grant.as_ref(),
        );

        views.push(AgentTeamMemoryGrantView {
            agent_member_id,
            handle,
            display_name,
            status,
            classification: axes.classification,
            classification_status: axes.classification_status,
            owner,
            invocation_scope: axes.invocation_scope,
            execution_place: axes.execution_place,
            grant,
            can_read_team_memory,
        });
    }

    Ok(views)
}

/// List all non-deleted agents in `workspace_id` with their team-memory grant
/// status (caller must have already passed [`authorize_team_memory_admin`]).
pub async fn list_agent_team_memory_grants_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<AgentTeamMemoryGrantView>, DbError> {
    load_views_in_tx(conn, workspace_id, None).await
}

/// Read one agent's team-memory grant status inside a tenant transaction.
pub async fn get_agent_team_memory_grant_view_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentTeamMemoryGrantView>, DbError> {
    Ok(load_views_in_tx(conn, workspace_id, Some(agent_member_id))
        .await?
        .into_iter()
        .next())
}

/// Apply an already-authorized R55 workspace-admin grant (`allow = true`) or
/// revoke (`allow = false`) inside a tenant transaction.
///
/// Locks the target `agent` row first (`FOR UPDATE OF a`) so concurrent calls
/// serialize cleanly and duplicate requests become idempotent no-ops with zero
/// writes and zero audits.
pub async fn apply_admin_team_memory_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    admin_member_id: Uuid,
    allow: bool,
) -> Result<Result<TeamMemoryGrantMutationOutcome, TeamMemoryGrantRefusal>, DbError> {
    let Some(_locked) = lock_team_memory_agent_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    let current = load_team_memory_grant_in_tx(conn, workspace_id, agent_member_id).await?;
    let transition = decide_admin_grant_change(current.as_ref(), allow);
    let audit_kind = match transition {
        AdminGrantTransition::NoOp => None,
        AdminGrantTransition::Grant => {
            sqlx::query(
                "INSERT INTO agent_team_memory_grant \
                   (workspace_id, agent_member_id, granted_by_member_id, granted_at, \
                    revoked_by_member_id, revoked_at, owner_opted_out, \
                    owner_opted_out_by, owner_opted_out_at, updated_at) \
                 VALUES ($1, $2, $3, clock_timestamp(), NULL, NULL, false, NULL, NULL, clock_timestamp()) \
                 ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
                    SET granted_by_member_id = EXCLUDED.granted_by_member_id, \
                        granted_at = clock_timestamp(), \
                        revoked_by_member_id = NULL, \
                        revoked_at = NULL, \
                        updated_at = clock_timestamp()",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(admin_member_id)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::Granted)
        }
        AdminGrantTransition::Revoke => {
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET revoked_by_member_id = $3, \
                        revoked_at = GREATEST(clock_timestamp(), granted_at), \
                        updated_at = clock_timestamp() \
                  WHERE workspace_id = $1 \
                    AND agent_member_id = $2 \
                    AND granted_at IS NOT NULL \
                    AND revoked_at IS NULL",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(admin_member_id)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::Revoked)
        }
    };

    let Some(view) =
        get_agent_team_memory_grant_view_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    Ok(Ok(TeamMemoryGrantMutationOutcome { view, audit_kind }))
}

/// Apply an R56 owner opt-out (`opted_out = true`) or resume (`opted_out = false`)
/// inside a tenant transaction.
///
/// Locks the target `agent` row first, verifies [`authorize_team_memory_owner`]
/// against the locked effective owner, and enforces [`decide_owner_opt_out_change`]
/// before issuing any write.
#[allow(clippy::too_many_arguments)]
pub async fn apply_owner_team_memory_opt_out_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    is_human: bool,
    is_full_person_session: bool,
    caller_workspace_id: Uuid,
    actor_member_id: Uuid,
    actor_qualification: Option<MemberQualificationFacts>,
    requested_opted_out: bool,
) -> Result<Result<TeamMemoryGrantMutationOutcome, TeamMemoryGrantRefusal>, DbError> {
    let locked = lock_team_memory_agent_in_tx(conn, workspace_id, agent_member_id).await?;
    let effective_agent_owner_id = locked.as_ref().and_then(|target| target.effective_owner_id);

    if let Err(refusal) = authorize_team_memory_owner(TeamMemoryOwnerCaller {
        is_human,
        is_full_person_session,
        caller_workspace_id,
        target_workspace_id: workspace_id,
        actor_member_id,
        actor_qualification,
        effective_agent_owner_id,
    }) {
        return Ok(Err(refusal));
    }

    if locked.is_none() {
        return Ok(Err(TeamMemoryGrantRefusal::AgentOwnerRequired));
    }

    let current = load_team_memory_grant_in_tx(conn, workspace_id, agent_member_id).await?;
    let transition = match decide_owner_opt_out_change(current.as_ref(), requested_opted_out) {
        Ok(transition) => transition,
        Err(refusal) => return Ok(Err(refusal)),
    };

    let audit_kind = match transition {
        OwnerOptOutTransition::NoOp => None,
        OwnerOptOutTransition::SetOptedOut => {
            sqlx::query(
                "INSERT INTO agent_team_memory_grant \
                   (workspace_id, agent_member_id, granted_by_member_id, granted_at, \
                    revoked_by_member_id, revoked_at, owner_opted_out, \
                    owner_opted_out_by, owner_opted_out_at, updated_at) \
                 VALUES ($1, $2, NULL, NULL, NULL, NULL, true, $3, clock_timestamp(), clock_timestamp()) \
                 ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
                    SET owner_opted_out = true, \
                        owner_opted_out_by = $3, \
                        owner_opted_out_at = clock_timestamp(), \
                        updated_at = clock_timestamp()",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(actor_member_id)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::OwnerOptedOut)
        }
        OwnerOptOutTransition::ClearOptedOut => {
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET owner_opted_out = false, \
                        owner_opted_out_by = NULL, \
                        owner_opted_out_at = NULL, \
                        updated_at = clock_timestamp() \
                  WHERE workspace_id = $1 \
                    AND agent_member_id = $2 \
                    AND granted_at IS NOT NULL \
                    AND revoked_at IS NULL \
                    AND owner_opted_out = true",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::OwnerResumed)
        }
    };

    let Some(view) =
        get_agent_team_memory_grant_view_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    Ok(Ok(TeamMemoryGrantMutationOutcome { view, audit_kind }))
}

#[cfg(test)]
mod tests {
    use super::*;

    const WS_A: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0001);
    const WS_B: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0002);
    const AGENT_1: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0101);
    const AGENT_2: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0102);
    const ADMIN: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0201);
    const OWNER: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0202);
    const OTHER_HUMAN: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0203);

    fn live_grant(ws: Uuid, agent: Uuid) -> AgentTeamMemoryGrant {
        let now = Utc::now();
        AgentTeamMemoryGrant {
            workspace_id: ws,
            agent_member_id: agent,
            granted_by_member_id: Some(ADMIN),
            granted_at: Some(now),
            revoked_by_member_id: None,
            revoked_at: None,
            owner_opted_out: false,
            owner_opted_out_by: None,
            owner_opted_out_at: None,
        }
    }

    fn active_human(role: RegistrationCallerRole) -> MemberQualificationFacts {
        MemberQualificationFacts {
            is_human: true,
            is_active: true,
            is_not_deleted: true,
            role: Some(role),
        }
    }

    #[test]
    fn verdict_defaults_false_isolates_agents_and_workspaces_and_respects_revoke_and_opt_out() {
        // Acceptance #2: missing row (newly added personal or team agent) -> false.
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_1, true, None),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::NoGrant)
        );
        assert!(!can_agent_read_team_memory(WS_A, AGENT_1, true, None));

        // Acceptance #1: granted agent in WS_A -> true; sibling agent in WS_A -> false;
        // same agent in WS_B -> false (grant never crosses workspaces).
        let grant_a1 = live_grant(WS_A, AGENT_1);
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_1, true, Some(&grant_a1)),
            TeamMemoryReadVerdict::Allow
        );
        assert!(can_agent_read_team_memory(
            WS_A,
            AGENT_1,
            true,
            Some(&grant_a1)
        ));
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_2, true, Some(&grant_a1)),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::ScopeMismatch)
        );
        assert_eq!(
            evaluate_team_memory_read(WS_B, AGENT_1, true, Some(&grant_a1)),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::ScopeMismatch)
        );

        // Inactive/suspended agent fails closed even with a live grant row.
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_1, false, Some(&grant_a1)),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AgentInactive)
        );

        // Revoked admin grant -> false.
        let mut revoked = grant_a1.clone();
        revoked.revoked_by_member_id = Some(ADMIN);
        revoked.revoked_at = Some(Utc::now());
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_1, true, Some(&revoked)),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AdminGrantRevoked)
        );

        // Owner opted out while admin grant is live -> false.
        let mut opted_out = grant_a1;
        opted_out.owner_opted_out = true;
        opted_out.owner_opted_out_by = Some(OWNER);
        opted_out.owner_opted_out_at = Some(Utc::now());
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_1, true, Some(&opted_out)),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::OwnerOptedOut)
        );

        // Owner opted out before any admin grant -> false (AdminGrantMissing).
        let opted_out_only = AgentTeamMemoryGrant {
            workspace_id: WS_A,
            agent_member_id: AGENT_1,
            granted_by_member_id: None,
            granted_at: None,
            revoked_by_member_id: None,
            revoked_at: None,
            owner_opted_out: true,
            owner_opted_out_by: Some(OWNER),
            owner_opted_out_at: Some(Utc::now()),
        };
        assert_eq!(
            evaluate_team_memory_read(WS_A, AGENT_1, true, Some(&opted_out_only)),
            TeamMemoryReadVerdict::Deny(TeamMemoryReadDenyReason::AdminGrantMissing)
        );
    }

    /// Acceptance #3: workspace owner/admin succeeds; all seven negative roles are refused.
    /// Removing the workspace-admin check inside `authorize_team_memory_admin` makes all 7 red.
    #[test]
    fn r55_admin_authority_allows_workspace_admin_and_refuses_all_seven_negatives() {
        // Positives: active human workspace owner and admin on a full session in WS_A.
        for role in [RegistrationCallerRole::Owner, RegistrationCallerRole::Admin] {
            assert_eq!(
                authorize_team_memory_admin(TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(role),
                }),
                Ok(()),
                "workspace {role:?} must be authorized for R55"
            );
        }

        // Seven required negatives (Acceptance #3):
        let negatives: [(&str, TeamMemoryAdminCaller); 7] = [
            (
                "1. non-admin agent owner (member in target ws)",
                TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(RegistrationCallerRole::Member),
                },
            ),
            (
                "2. installation operator only (no admin role in target ws)",
                TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_B,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: None,
                },
            ),
            (
                "3. ordinary workspace member",
                TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(RegistrationCallerRole::Member),
                },
            ),
            (
                "4. channel admin (member at workspace level)",
                TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(RegistrationCallerRole::Member),
                },
            ),
            (
                "5. workspace guest",
                TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(RegistrationCallerRole::Guest),
                },
            ),
            (
                "6. agent itself (non-human)",
                TeamMemoryAdminCaller {
                    is_human: false,
                    is_full_person_session: false,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(RegistrationCallerRole::Member),
                },
            ),
            (
                "7. admin of a different workspace (WS_B calling WS_A)",
                TeamMemoryAdminCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_B,
                    target_workspace_id: WS_A,
                    workspace_role_in_target: Some(RegistrationCallerRole::Owner),
                },
            ),
        ];

        let mut unexpectedly_allowed = Vec::new();
        for (label, caller) in negatives {
            if authorize_team_memory_admin(caller)
                != Err(TeamMemoryGrantRefusal::WorkspaceAdminRequired)
            {
                unexpectedly_allowed.push(label);
            }
        }
        assert!(
            unexpectedly_allowed.is_empty(),
            "all 7 R55 negatives must be refused; unexpectedly allowed ({}/7): {unexpectedly_allowed:?}",
            unexpectedly_allowed.len()
        );

        // Narrow human session (e.g., dev token / push token) is also refused.
        assert_eq!(
            authorize_team_memory_admin(TeamMemoryAdminCaller {
                is_human: true,
                is_full_person_session: false,
                caller_workspace_id: WS_A,
                target_workspace_id: WS_A,
                workspace_role_in_target: Some(RegistrationCallerRole::Owner),
            }),
            Err(TeamMemoryGrantRefusal::WorkspaceAdminRequired)
        );
    }

    /// Acceptance #4: owner can turn off, can resume ONLY while admin grant is live,
    /// and resuming after admin revocation (or before any grant) is refused.
    /// Removing `if !admin_grant_live` makes the last two assertions immediately red.
    #[test]
    fn r56_owner_opt_out_and_resume_order_enforces_live_admin_grant() {
        // Owner can opt out even before any admin grant.
        assert_eq!(
            decide_owner_opt_out_change(None, true),
            Ok(OwnerOptOutTransition::SetOptedOut)
        );
        // Resuming before any admin grant is refused.
        assert_eq!(
            decide_owner_opt_out_change(None, false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume)
        );

        // Live admin grant: opt-out succeeds, duplicate opt-out is NoOp, resume succeeds,
        // duplicate resume is NoOp.
        let live = live_grant(WS_A, AGENT_1);
        assert_eq!(
            decide_owner_opt_out_change(Some(&live), true),
            Ok(OwnerOptOutTransition::SetOptedOut)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&live), false),
            Ok(OwnerOptOutTransition::NoOp)
        );

        let mut opted_out = live.clone();
        opted_out.owner_opted_out = true;
        opted_out.owner_opted_out_by = Some(OWNER);
        opted_out.owner_opted_out_at = Some(Utc::now());
        assert_eq!(
            decide_owner_opt_out_change(Some(&opted_out), true),
            Ok(OwnerOptOutTransition::NoOp)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&opted_out), false),
            Ok(OwnerOptOutTransition::ClearOptedOut)
        );

        // After admin revokes: owner opt-out is still allowed/idempotent,
        // but owner resume MUST be refused (owner cannot undo admin revocation).
        let mut revoked_while_opted_out = opted_out;
        revoked_while_opted_out.revoked_by_member_id = Some(ADMIN);
        revoked_while_opted_out.revoked_at = Some(Utc::now());
        assert_eq!(
            decide_owner_opt_out_change(Some(&revoked_while_opted_out), true),
            Ok(OwnerOptOutTransition::NoOp)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&revoked_while_opted_out), false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume),
            "owner must not resume team memory after workspace admin revoked it"
        );

        let mut revoked_not_opted_out = live;
        revoked_not_opted_out.revoked_by_member_id = Some(ADMIN);
        revoked_not_opted_out.revoked_at = Some(Utc::now());
        assert_eq!(
            decide_owner_opt_out_change(Some(&revoked_not_opted_out), false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume),
            "owner resume after revoke must fail even when owner_opted_out was false"
        );
    }

    /// Acceptance #5: only the agent's own active non-guest owner can toggle opt-out;
    /// non-owners — including workspace owner/admin — are refused.
    #[test]
    fn r56_owner_authority_refuses_non_owner_including_workspace_admin() {
        // Positive: active non-guest member who owns the agent.
        assert_eq!(
            authorize_team_memory_owner(TeamMemoryOwnerCaller {
                is_human: true,
                is_full_person_session: true,
                caller_workspace_id: WS_A,
                target_workspace_id: WS_A,
                actor_member_id: OWNER,
                actor_qualification: Some(active_human(RegistrationCallerRole::Member)),
                effective_agent_owner_id: Some(OWNER),
            }),
            Ok(())
        );

        // Positive: workspace admin who owns THIS agent.
        assert_eq!(
            authorize_team_memory_owner(TeamMemoryOwnerCaller {
                is_human: true,
                is_full_person_session: true,
                caller_workspace_id: WS_A,
                target_workspace_id: WS_A,
                actor_member_id: ADMIN,
                actor_qualification: Some(active_human(RegistrationCallerRole::Owner)),
                effective_agent_owner_id: Some(ADMIN),
            }),
            Ok(())
        );

        // Negative: workspace owner/admin who does NOT own the agent.
        assert_eq!(
            authorize_team_memory_owner(TeamMemoryOwnerCaller {
                is_human: true,
                is_full_person_session: true,
                caller_workspace_id: WS_A,
                target_workspace_id: WS_A,
                actor_member_id: ADMIN,
                actor_qualification: Some(active_human(RegistrationCallerRole::Owner)),
                effective_agent_owner_id: Some(OWNER),
            }),
            Err(TeamMemoryGrantRefusal::AgentOwnerRequired)
        );

        // Negative: another ordinary member.
        assert_eq!(
            authorize_team_memory_owner(TeamMemoryOwnerCaller {
                is_human: true,
                is_full_person_session: true,
                caller_workspace_id: WS_A,
                target_workspace_id: WS_A,
                actor_member_id: OTHER_HUMAN,
                actor_qualification: Some(active_human(RegistrationCallerRole::Member)),
                effective_agent_owner_id: Some(OWNER),
            }),
            Err(TeamMemoryGrantRefusal::AgentOwnerRequired)
        );

        // Negative: owner downgraded to guest, suspended, or deleted.
        for bad_qual in [
            Some(active_human(RegistrationCallerRole::Guest)),
            Some(MemberQualificationFacts {
                is_human: true,
                is_active: false,
                is_not_deleted: true,
                role: Some(RegistrationCallerRole::Member),
            }),
            Some(MemberQualificationFacts {
                is_human: true,
                is_active: true,
                is_not_deleted: false,
                role: Some(RegistrationCallerRole::Member),
            }),
            None,
        ] {
            assert_eq!(
                authorize_team_memory_owner(TeamMemoryOwnerCaller {
                    is_human: true,
                    is_full_person_session: true,
                    caller_workspace_id: WS_A,
                    target_workspace_id: WS_A,
                    actor_member_id: OWNER,
                    actor_qualification: bad_qual,
                    effective_agent_owner_id: Some(OWNER),
                }),
                Err(TeamMemoryGrantRefusal::AgentOwnerRequired)
            );
        }

        // Negative: agent with no active owner (e.g. transferred team agent).
        assert_eq!(
            authorize_team_memory_owner(TeamMemoryOwnerCaller {
                is_human: true,
                is_full_person_session: true,
                caller_workspace_id: WS_A,
                target_workspace_id: WS_A,
                actor_member_id: ADMIN,
                actor_qualification: Some(active_human(RegistrationCallerRole::Owner)),
                effective_agent_owner_id: None,
            }),
            Err(TeamMemoryGrantRefusal::AgentOwnerRequired)
        );
    }

    #[test]
    fn admin_grant_and_revoke_transitions_are_idempotent() {
        assert_eq!(
            decide_admin_grant_change(None, true),
            AdminGrantTransition::Grant
        );
        assert_eq!(
            decide_admin_grant_change(None, false),
            AdminGrantTransition::NoOp
        );

        let live = live_grant(WS_A, AGENT_1);
        assert_eq!(
            decide_admin_grant_change(Some(&live), true),
            AdminGrantTransition::NoOp
        );
        assert_eq!(
            decide_admin_grant_change(Some(&live), false),
            AdminGrantTransition::Revoke
        );

        let mut revoked = live;
        revoked.revoked_by_member_id = Some(ADMIN);
        revoked.revoked_at = Some(Utc::now());
        assert_eq!(
            decide_admin_grant_change(Some(&revoked), false),
            AdminGrantTransition::NoOp
        );
        assert_eq!(
            decide_admin_grant_change(Some(&revoked), true),
            AdminGrantTransition::Grant
        );
    }

    #[test]
    fn effective_owner_resolution_respects_classification_and_transfer() {
        assert_eq!(
            resolve_effective_team_memory_owner(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Personal),
                None,
                Some(OWNER),
                None,
            ),
            Some(OWNER)
        );
        // Team agent with co-managing owner -> co-managing owner.
        assert_eq!(
            resolve_effective_team_memory_owner(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                None,
                Some(OTHER_HUMAN),
                Some(OWNER),
            ),
            Some(OWNER)
        );
        // Team agent transferred (co_managing_owner_id = None) -> None even if owner_human_id lingers.
        assert_eq!(
            resolve_effective_team_memory_owner(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                None,
                Some(OTHER_HUMAN),
                None,
            ),
            None
        );
        // Pending with owner_mismatch fails closed to None.
        assert_eq!(
            resolve_effective_team_memory_owner(
                AgentClassificationStatus::Pending,
                None,
                Some("owner_mismatch"),
                Some(OWNER),
                None,
            ),
            None
        );
    }
}
