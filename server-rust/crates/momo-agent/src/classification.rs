//! Agent ownership classification, separate four-axis read contract, and legacy
//! evidence-based migration (#6470 · 아10).
//!
//! Grounded in:
//! * ADR-0229 D1-2 · R01 · R02 · 「아10 · 분류 이관」
//! * ADR-0198 증보 3 D8 (등록과 이관)
//! * ADR-0228 D1 (분류 · 호출 범위 · 실행 자리 · 인증 위치는 별도 값)
//!
//! ## Core invariants
//!
//! 1. **Classification is stored from registration/migration evidence and never
//!    computed from `invocation_scope` or subscription login presence.** Turning
//!    on teammate invocation later (승1) changes the invocation scope while
//!    keeping `classification = Personal`.
//! 2. **Four independent axes in one read place.** [`resolve_agent_axes`] reads
//!    `(classification, classification_status)`, `invocation_scope`,
//!    `execution_place`, and `auth_location` separately.
//! 3. **Fail-closed pending state.** Legacy rows whose registration evidence is
//!    missing or inconsistent stay `classification_status = Pending` with
//!    `classification = None` and `co_managing_owner_id = None`. No owner is
//!    invented, no personal billing or migration approval is created, and
//!    existing member/connection/message/DM/work-item IDs and invocation bounds
//!    remain untouched.
//! 4. **Tenant isolation.** Production backfill runs through
//!    `public.backfill_workspace_agent_classifications(p_workspace_id)` inside a
//!    tenant-scoped transaction (`SET LOCAL app.workspace_id`, no `SECURITY DEFINER`,
//!    pinned `search_path`) and never touches another workspace's rows.
//! 5. **Scope boundary.** This slice records and reads classification only; it
//!    does not change existing agent-creation, call, edit, or billing
//!    authorization decisions.

use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::subscription::{
    SubscriptionHarness, INVOCATION_SCOPE_OWNER_ONLY, INVOCATION_SCOPE_WORKSPACE,
};

/// Placeholder `agent.base_url` stamped by `POST …/cohosted-agent/connect`.
pub const COHOSTED_HERMES_BASE_URL: &str = "https://cohosted-agent.invalid/v1";

/// `agent.config->>'execution_mode'` for hosted dial-in agents (migration 069).
pub const EXECUTION_MODE_HOSTED_DIAL_IN: &str = "hosted_dial_in";
/// `agent.config->>'execution_mode'` for local-machine personal aliases (migration 123).
pub const EXECUTION_MODE_MEMBER_HOST: &str = "member_host";
/// Reserved `agent.config->>'execution_mode'` for dedicated single-owner runners (ADR-0228 D2).
pub const EXECUTION_MODE_DEDICATED_RUNNER: &str = "dedicated_runner";

// ---------------------------------------------------------------------------
// Four separate axes (ADR-0228 D1 · ADR-0229 D1-2 · ADR-0198 증보 3 D8)
// ---------------------------------------------------------------------------

/// Who an agent was registered for — closed two-value vocabulary.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentClassification {
    /// Registered by a non-guest member (including a workspace admin) for their own use.
    Personal,
    /// Registered by a workspace admin for team use (or co-hosted team Hermes).
    Team,
}

impl AgentClassification {
    pub const ALL: [Self; 2] = [Self::Personal, Self::Team];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Personal => "personal",
            Self::Team => "team",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "personal" => Some(Self::Personal),
            "team" => Some(Self::Team),
            _ => None,
        }
    }
}

/// Whether classification has been established from registration evidence or is
/// held pending human review (ADR-0198 증보 3 D8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentClassificationStatus {
    Classified,
    Pending,
}

impl AgentClassificationStatus {
    pub const ALL: [Self; 2] = [Self::Classified, Self::Pending];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Classified => "classified",
            Self::Pending => "pending",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "classified" => Some(Self::Classified),
            "pending" => Some(Self::Pending),
            _ => None,
        }
    }
}

/// Separate invocation-scope axis (`agent.invocation_scope`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentInvocationScope {
    OwnerOnly,
    Workspace,
}

impl AgentInvocationScope {
    pub const ALL: [Self; 2] = [Self::OwnerOnly, Self::Workspace];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OwnerOnly => INVOCATION_SCOPE_OWNER_ONLY,
            Self::Workspace => INVOCATION_SCOPE_WORKSPACE,
        }
    }

    /// Fail-closed parsing: any unrecognized value reads as `OwnerOnly`.
    pub fn from_column(raw: &str) -> Self {
        match raw {
            INVOCATION_SCOPE_WORKSPACE => Self::Workspace,
            _ => Self::OwnerOnly,
        }
    }
}

/// Where the agent executes (ADR-0228 D1 「실행 자리」).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentExecutionPlace {
    /// Owner's local machine (personal alias / member host).
    LocalMachine,
    /// Co-hosted on the same server (co-hosted team Hermes).
    SameServer,
    /// Shared server worker runner (team-key / assigned-key / team helper agents).
    SharedRunner,
    /// Dedicated single-owner runner (ADR-0228 D2).
    DedicatedRunner,
    /// External runtime dialing in via Agent Port or confirmed A2A card.
    ExternalConnection,
}

impl AgentExecutionPlace {
    pub const ALL: [Self; 5] = [
        Self::LocalMachine,
        Self::SameServer,
        Self::SharedRunner,
        Self::DedicatedRunner,
        Self::ExternalConnection,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LocalMachine => "local_machine",
            Self::SameServer => "same_server",
            Self::SharedRunner => "shared_runner",
            Self::DedicatedRunner => "dedicated_runner",
            Self::ExternalConnection => "external_connection",
        }
    }

    /// True when the agent executes outside the oort server (owner's local
    /// machine or an external connection, ADR-0229 R24).
    pub const fn is_outside_server(self) -> bool {
        matches!(self, Self::LocalMachine | Self::ExternalConnection)
    }

    /// True when the agent executes inside the oort server (`same_server`,
    /// `shared_runner`, or `dedicated_runner`).
    pub const fn is_inside_server(self) -> bool {
        !self.is_outside_server()
    }
}

/// Where model authentication credentials live (ADR-0228 D1 「인증 위치」).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentAuthLocation {
    /// Owner's official CLI login on their local machine.
    LocalDevice,
    /// Co-hosted Hermes stores its own model login/credentials on its volume.
    Hermes,
    /// oort server vault (team provider links, operator env key, legacy assigned personal key).
    ServerVault,
    /// External runtime's own provider credentials.
    ExternalProvider,
}

impl AgentAuthLocation {
    pub const ALL: [Self; 4] = [
        Self::LocalDevice,
        Self::Hermes,
        Self::ServerVault,
        Self::ExternalProvider,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LocalDevice => "local_device",
            Self::Hermes => "hermes",
            Self::ServerVault => "server_vault",
            Self::ExternalProvider => "external_provider",
        }
    }
}

/// Closed provenance of an established classification (`agent.classification_source`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClassificationSource {
    SelfRegistration,
    TeamRegistration,
    AssignedKeyRegistration,
    LegacyPersonalAlias,
    LegacyAssignedKey,
    LegacyOwnerSubscription,
    LegacyTeamRegistration,
    LegacyCohostedHermes,
    LegacyTeamHosted,
}

impl ClassificationSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::SelfRegistration => "self_registration",
            Self::TeamRegistration => "team_registration",
            Self::AssignedKeyRegistration => "assigned_key_registration",
            Self::LegacyPersonalAlias => "legacy_personal_alias",
            Self::LegacyAssignedKey => "legacy_assigned_key",
            Self::LegacyOwnerSubscription => "legacy_owner_subscription",
            Self::LegacyTeamRegistration => "legacy_team_registration",
            Self::LegacyCohostedHermes => "legacy_cohosted_hermes",
            Self::LegacyTeamHosted => "legacy_team_hosted",
        }
    }
}

/// Closed reason why a legacy row remains held in `Pending` (`agent.classification_pending_reason`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ClassificationPendingReason {
    MissingEvidence,
    MissingOwner,
    OwnerMismatch,
    ProxyRegistration,
    ConflictingSignals,
    NonAdminTeamEvidence,
}

impl ClassificationPendingReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::MissingEvidence => "missing_evidence",
            Self::MissingOwner => "missing_owner",
            Self::OwnerMismatch => "owner_mismatch",
            Self::ProxyRegistration => "proxy_registration",
            Self::ConflictingSignals => "conflicting_signals",
            Self::NonAdminTeamEvidence => "non_admin_team_evidence",
        }
    }
}

/// The single read-side view that holds all four axes separately.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentReadAxes {
    pub classification: Option<AgentClassification>,
    pub classification_status: AgentClassificationStatus,
    pub invocation_scope: AgentInvocationScope,
    pub execution_place: AgentExecutionPlace,
    pub auth_location: AgentAuthLocation,
}

/// Inputs to [`resolve_agent_axes`].
#[derive(Debug, Clone, Copy)]
pub struct AgentAxisInput<'a> {
    pub stored_classification: Option<&'a str>,
    pub stored_classification_status: &'a str,
    pub invocation_scope: &'a str,
    pub subscription_harness: Option<SubscriptionHarness>,
    pub personal_agent: bool,
    pub uses_owner_key: bool,
    pub execution_mode: &'a str,
    pub base_url: &'a str,
    pub has_operator_env_pin: bool,
    pub has_hosted_connection: bool,
    pub is_card: bool,
}

/// Parse stored classification strictly from the stored columns alone.
///
/// Never inspects `invocation_scope`, `subscription_harness`, `personal_agent`,
/// or `uses_owner_key`. Any missing or inconsistent pair fails closed to
/// `(None, Pending)`.
pub fn parse_stored_classification(
    stored_classification: Option<&str>,
    stored_classification_status: &str,
) -> (Option<AgentClassification>, AgentClassificationStatus) {
    match (
        AgentClassificationStatus::parse(stored_classification_status),
        stored_classification.and_then(AgentClassification::parse),
    ) {
        (Some(AgentClassificationStatus::Classified), Some(class)) => {
            (Some(class), AgentClassificationStatus::Classified)
        }
        _ => (None, AgentClassificationStatus::Pending),
    }
}

/// Derive execution place independently of classification and invocation scope.
pub fn resolve_execution_place(
    personal_agent: bool,
    execution_mode: &str,
    base_url: &str,
    has_operator_env_pin: bool,
    has_hosted_connection: bool,
    is_card: bool,
) -> AgentExecutionPlace {
    if personal_agent || execution_mode == EXECUTION_MODE_MEMBER_HOST {
        AgentExecutionPlace::LocalMachine
    } else if has_hosted_connection || execution_mode == EXECUTION_MODE_HOSTED_DIAL_IN || is_card {
        AgentExecutionPlace::ExternalConnection
    } else if has_operator_env_pin || base_url == COHOSTED_HERMES_BASE_URL {
        AgentExecutionPlace::SameServer
    } else if execution_mode == EXECUTION_MODE_DEDICATED_RUNNER {
        AgentExecutionPlace::DedicatedRunner
    } else {
        AgentExecutionPlace::SharedRunner
    }
}

/// Inputs to [`resolve_auth_location`]. Intentionally omits classification and
/// invocation scope so auth location cannot couple to either axis.
#[derive(Debug, Clone, Copy)]
pub struct AgentAuthLocationInput<'a> {
    pub personal_agent: bool,
    pub subscription_harness: Option<SubscriptionHarness>,
    pub uses_owner_key: bool,
    pub execution_mode: &'a str,
    pub base_url: &'a str,
    pub has_operator_env_pin: bool,
    pub has_hosted_connection: bool,
    pub is_card: bool,
}

/// Derive model-auth storage location independently of classification.
pub fn resolve_auth_location(input: &AgentAuthLocationInput<'_>) -> AgentAuthLocation {
    if input.personal_agent || input.subscription_harness.is_some() {
        AgentAuthLocation::LocalDevice
    } else if input.uses_owner_key {
        AgentAuthLocation::ServerVault
    } else if input.has_operator_env_pin || input.base_url == COHOSTED_HERMES_BASE_URL {
        AgentAuthLocation::Hermes
    } else if input.has_hosted_connection
        || input.execution_mode == EXECUTION_MODE_HOSTED_DIAL_IN
        || input.is_card
    {
        AgentAuthLocation::ExternalProvider
    } else {
        AgentAuthLocation::ServerVault
    }
}

/// The ONE place the server reads classification, invocation scope, execution
/// place, and auth location as separate values (ADR-0228 D1 · #6470).
pub fn resolve_agent_axes(input: &AgentAxisInput<'_>) -> AgentReadAxes {
    let (classification, classification_status) = parse_stored_classification(
        input.stored_classification,
        input.stored_classification_status,
    );
    let invocation_scope = AgentInvocationScope::from_column(input.invocation_scope);
    let execution_place = resolve_execution_place(
        input.personal_agent,
        input.execution_mode,
        input.base_url,
        input.has_operator_env_pin,
        input.has_hosted_connection,
        input.is_card,
    );
    let auth_location = resolve_auth_location(&AgentAuthLocationInput {
        personal_agent: input.personal_agent,
        subscription_harness: input.subscription_harness,
        uses_owner_key: input.uses_owner_key,
        execution_mode: input.execution_mode,
        base_url: input.base_url,
        has_operator_env_pin: input.has_operator_env_pin,
        has_hosted_connection: input.has_hosted_connection,
        is_card: input.is_card,
    });
    AgentReadAxes {
        classification,
        classification_status,
        invocation_scope,
        execution_place,
        auth_location,
    }
}

// ---------------------------------------------------------------------------
// Pending-classification guard (ADR-0198 증보 3 D8)
// ---------------------------------------------------------------------------

/// Actions that remain blocked while an agent's classification is `Pending`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PendingBlockedAction {
    /// New ownership actions (promotion, transfer, revert, assigning a new owner).
    NewOwnershipAction,
    /// Widening invocation scope (e.g., enabling teammate calls).
    InvocationWidening,
    /// Personal-billed execution under a newly asserted personal ownership.
    PersonalBilledExecution,
    /// Granting migration channel/access approval before classification is resolved.
    MigrationApproval,
}

/// Closed 409 error code returned when a caller attempts an action blocked on
/// an agent whose classification is still `Pending` (ADR-0198 증보 3 D8 · #6521).
pub const CODE_CLASSIFICATION_PENDING: &str = "classification_pending";

/// Returns `true` only when the agent's classification is settled (`Classified`)
/// and satisfies the action's precondition. `Pending` rows always return `false`
/// (fail-closed).
pub fn pending_guard_allows(
    status: AgentClassificationStatus,
    classification: Option<AgentClassification>,
    action: PendingBlockedAction,
) -> bool {
    if status != AgentClassificationStatus::Classified {
        return false;
    }
    match action {
        PendingBlockedAction::PersonalBilledExecution => {
            classification == Some(AgentClassification::Personal)
        }
        PendingBlockedAction::NewOwnershipAction
        | PendingBlockedAction::InvocationWidening
        | PendingBlockedAction::MigrationApproval => classification.is_some(),
    }
}

/// Whether the widening guard refuses this agent's outbound-connection channel range
/// (ADR-0198 증보 3 D8, #6581): a `Pending` row keeps the range it held when it was
/// moved, so nothing may add a channel to it. A missing agent row is not blocked here
/// (the caller's own lookup refuses it).
pub async fn invocation_widening_blocked_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(
        match load_agent_classification_in_tx(conn, workspace_id, agent_member_id).await? {
            Some((classification, status)) => !pending_guard_allows(
                status,
                classification,
                PendingBlockedAction::InvocationWidening,
            ),
            None => false,
        },
    )
}

/// [`invocation_widening_blocked_in_tx`] for the agent a hosted connection belongs to.
pub async fn invocation_widening_blocked_for_connection_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    connection_id: Uuid,
) -> Result<bool, DbError> {
    let agent: Option<Uuid> = sqlx::query_scalar(
        "SELECT agent_member_id FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(workspace_id)
    .bind(connection_id)
    .fetch_optional(&mut *conn)
    .await?;
    match agent {
        Some(agent) => invocation_widening_blocked_in_tx(conn, workspace_id, agent).await,
        None => Ok(false),
    }
}

/// Read an agent row's stored classification pair inside a tenant transaction.
///
/// Returns `Ok(None)` when the agent row does not exist in `workspace_id`. Any
/// missing or malformed stored pair fails closed via
/// [`parse_stored_classification`] to `(None, AgentClassificationStatus::Pending)`.
pub async fn load_agent_classification_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<(Option<AgentClassification>, AgentClassificationStatus)>, DbError> {
    let row = sqlx::query(
        "SELECT classification, classification_status \
           FROM agent \
          WHERE workspace_id = $1 AND member_id = $2",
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
    Ok(Some(parse_stored_classification(
        stored_classification.as_deref(),
        &stored_status,
    )))
}

// ---------------------------------------------------------------------------
// New-registration authorization and metadata (ADR-0229 R01 · R02)
// ---------------------------------------------------------------------------

/// Role classification needed by registration authorization (kept crate-local so
/// `momo-agent` does not depend on `momo-messaging`).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationCallerRole {
    Owner,
    Admin,
    Member,
    Guest,
}

impl RegistrationCallerRole {
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "owner" => Some(Self::Owner),
            "admin" => Some(Self::Admin),
            "member" => Some(Self::Member),
            "guest" => Some(Self::Guest),
            _ => None,
        }
    }

    pub const fn is_admin(self) -> bool {
        matches!(self, Self::Owner | Self::Admin)
    }

    pub const fn is_non_guest(self) -> bool {
        !matches!(self, Self::Guest)
    }

    /// ADR-0128 hierarchy rank (lower = higher privilege), matching
    /// `momo_auth::WorkspaceRole::rank`.
    pub const fn rank(self) -> i32 {
        match self {
            Self::Owner => 0,
            Self::Admin => 1,
            Self::Member => 2,
            Self::Guest => 3,
        }
    }

    /// Returns `true` when `self` is a workspace admin (`owner` or `admin`)
    /// strictly outranking `target` (ADR-0128 D2/D3).
    pub const fn can_manage_target(self, target: Self) -> bool {
        self.is_admin() && target.rank() > self.rank()
    }
}

// ---------------------------------------------------------------------------
// Active, non-guest human qualification for co-managing owner & registrant
// (ADR-0229 D1-2 · R01 · R02 · ADR-0198 증보 3 D8 · #6521)
// ---------------------------------------------------------------------------

/// Current lifecycle, kind, and workspace-role facts for a member referenced by
/// `agent.co_managing_owner_id` or `agent.registered_by_member_id`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct MemberQualificationFacts {
    pub is_human: bool,
    pub is_active: bool,
    pub is_not_deleted: bool,
    pub role: Option<RegistrationCallerRole>,
}

impl MemberQualificationFacts {
    /// Returns `true` only when the member is currently an active, non-deleted,
    /// non-guest human workspace member.
    pub const fn is_active_non_guest_human(self) -> bool {
        self.is_human
            && self.is_active
            && self.is_not_deleted
            && match self.role {
                Some(role) => role.is_non_guest(),
                None => false,
            }
    }
}

/// Pure use-time check for whether `actor_member_id` currently holds
/// co-managing owner authority on an agent (#6521).
///
/// Returns `true` ONLY when:
/// 1. the agent is settled as `Classified` + `Team`,
/// 2. `co_managing_owner_id == Some(actor_member_id)`, and
/// 3. `actor_qualification` satisfies
///    [`MemberQualificationFacts::is_active_non_guest_human`].
///
/// Suspended, deleted/withdrawn, guest, and agent members — as well as
/// `Pending` or `Personal` rows — are never treated as co-managing owner.
pub fn co_managing_owner_authorizes(
    classification_status: AgentClassificationStatus,
    classification: Option<AgentClassification>,
    co_managing_owner_id: Option<Uuid>,
    actor_member_id: Uuid,
    actor_qualification: Option<MemberQualificationFacts>,
) -> bool {
    classification_status == AgentClassificationStatus::Classified
        && classification == Some(AgentClassification::Team)
        && co_managing_owner_id == Some(actor_member_id)
        && actor_qualification.is_some_and(MemberQualificationFacts::is_active_non_guest_human)
}

/// Pure check for whether a registrant (`registered_by_member_id`) qualifies as
/// an active, non-deleted, non-guest human workspace member.
pub fn registrant_qualifies(qualification: Option<MemberQualificationFacts>) -> bool {
    qualification.is_some_and(MemberQualificationFacts::is_active_non_guest_human)
}

/// Read current kind, lifecycle, and workspace-role qualification facts for
/// `member_id` inside a tenant-scoped transaction (RLS enforced).
pub async fn member_qualification_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<Option<MemberQualificationFacts>, DbError> {
    let row = sqlx::query(
        "SELECT (m.kind = 'human') AS is_human, \
                (m.status = 'active') AS is_active, \
                (m.deleted_at IS NULL) AS is_not_deleted, \
                wm.role::text AS role \
           FROM member m \
           LEFT JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id \
            AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let role_raw: Option<String> = row.try_get("role")?;
    Ok(Some(MemberQualificationFacts {
        is_human: row.try_get("is_human")?,
        is_active: row.try_get("is_active")?,
        is_not_deleted: row.try_get("is_not_deleted")?,
        role: role_raw.as_deref().and_then(RegistrationCallerRole::parse),
    }))
}

/// Returns `true` only when `member_id` is currently an active, non-deleted,
/// non-guest human member of `workspace_id`.
pub async fn is_active_non_guest_human_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(member_qualification_in_tx(conn, workspace_id, member_id)
        .await?
        .is_some_and(MemberQualificationFacts::is_active_non_guest_human))
}

/// Use-time resolution of a team agent's active co-managing owner (#6521).
///
/// Re-verifies at read/authorization time that the agent is `Classified` +
/// `Team` and that `agent.co_managing_owner_id` currently qualifies as an
/// active, non-deleted, non-guest human workspace member. Returns `Ok(None)`
/// for suspended, deleted/withdrawn, guest, or agent members, or for `Pending`
/// / `Personal` agents.
pub async fn active_co_managing_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let row = sqlx::query(
        "SELECT a.classification, a.classification_status, a.co_managing_owner_id, \
                (cm.kind = 'human') AS cm_is_human, \
                (cm.status = 'active') AS cm_is_active, \
                (cm.deleted_at IS NULL) AS cm_is_not_deleted, \
                cwm.role::text AS cm_role \
           FROM agent a \
           LEFT JOIN member cm \
             ON cm.workspace_id = a.workspace_id \
            AND cm.id = a.co_managing_owner_id \
           LEFT JOIN workspace_membership cwm \
             ON cwm.workspace_id = a.workspace_id \
            AND cwm.member_id = a.co_managing_owner_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2",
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
    let (classification, status) =
        parse_stored_classification(stored_classification.as_deref(), &stored_status);
    let co_id: Option<Uuid> = row.try_get("co_managing_owner_id")?;
    let Some(co_id) = co_id else {
        return Ok(None);
    };
    let is_human: Option<bool> = row.try_get("cm_is_human")?;
    let is_active: Option<bool> = row.try_get("cm_is_active")?;
    let is_not_deleted: Option<bool> = row.try_get("cm_is_not_deleted")?;
    let role_raw: Option<String> = row.try_get("cm_role")?;
    let qualification = match (is_human, is_active, is_not_deleted) {
        (Some(is_human), Some(is_active), Some(is_not_deleted)) => Some(MemberQualificationFacts {
            is_human,
            is_active,
            is_not_deleted,
            role: role_raw.as_deref().and_then(RegistrationCallerRole::parse),
        }),
        _ => None,
    };
    Ok(
        co_managing_owner_authorizes(status, classification, Some(co_id), co_id, qualification)
            .then_some(co_id),
    )
}

/// Use-time authorization check: returns `true` only when `actor_member_id` is
/// the currently active, non-deleted, non-guest human co-managing owner of a
/// `Classified` `Team` agent (#6521).
pub async fn is_active_co_managing_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    Ok(
        active_co_managing_owner_in_tx(conn, workspace_id, agent_member_id).await?
            == Some(actor_member_id),
    )
}

// ---------------------------------------------------------------------------
// Personal-agent edit, connection, and pause authorization (#6651 · 아11)
// ADR-0229 D1-3 · R03 · R04 · R05 · R06 · ADR-0186 증보 v11 Q1 · ADR-0198 D9
// ---------------------------------------------------------------------------

/// Closed 409 error code when a personal agent's owner tries to resume an
/// agent that was stopped by a workspace administrator (#6651 · Acceptance #4).
pub const CODE_PERSONAL_AGENT_ADMIN_PAUSED: &str = "personal_agent_admin_paused";

/// Classification and ownership facts for an active agent target, loaded once
/// per authorization check inside a tenant transaction.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentEditSubject {
    pub classification: Option<AgentClassification>,
    pub classification_status: AgentClassificationStatus,
    pub owner_human_id: Option<Uuid>,
    pub co_managing_owner_id: Option<Uuid>,
}

impl AgentEditSubject {
    /// Returns `true` when the agent is settled as `Classified` + `Personal`.
    pub const fn is_personal(&self) -> bool {
        matches!(
            (self.classification_status, self.classification),
            (
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Personal)
            )
        )
    }
}

/// Pure single-source-of-truth authorization check for editing an agent's
/// name, profile card, instructions, model, or connection settings
/// (ADR-0229 D1-3 · R03 · R04 · ADR-0186 증보 v11 Q1 · #6651).
///
/// * Caller MUST be an active, non-deleted human workspace member.
/// * `(Classified, Personal)`: **ONLY** the current active, non-deleted,
///   non-guest human owner (`owner_human_id == Some(actor_member_id)`).
///   Non-owner workspace admins, guests, departed/suspended owners, and
///   other-workspace owners are refused.
/// * `(Classified, Team)` and `(Pending, None)`: the pre-#6651 editor rule,
///   unchanged (Acceptance #8 — 「팀 에이전트 편집은 전과 같음」): an active
///   workspace admin (`owner` | `admin`) OR the agent's registered owner
///   (`owner_human_id`). Pending guards elsewhere remain unchanged.
pub fn agent_editor_authorizes(
    subject: &AgentEditSubject,
    actor_member_id: Uuid,
    actor_qualification: Option<MemberQualificationFacts>,
) -> bool {
    let Some(qual) = actor_qualification else {
        return false;
    };
    if !qual.is_human || !qual.is_active || !qual.is_not_deleted {
        return false;
    }
    let Some(role) = qual.role else {
        return false;
    };
    match (subject.classification_status, subject.classification) {
        (AgentClassificationStatus::Classified, Some(AgentClassification::Personal)) => {
            qual.is_active_non_guest_human() && subject.owner_human_id == Some(actor_member_id)
        }
        // Team and Pending keep the pre-#6651 rule (admin OR registered owner),
        // exactly as `require_profile_editor_in_tx` judged it before this change.
        (AgentClassificationStatus::Classified, Some(AgentClassification::Team))
        | (AgentClassificationStatus::Pending, _)
        | (_, None) => role.is_admin() || subject.owner_human_id == Some(actor_member_id),
    }
}

/// Pure authorization check for connection-level management (hosted connection
/// read/confirm/regenerate/disconnect/doorbell/OAuth/credentials) — R04.
///
/// * `(Classified, Personal)`: **ONLY** the active non-guest human owner.
/// * `(Classified, Team)` / `(Pending, None)`: active workspace admin
///   (preserving existing admin-only hosted/credential doors).
pub fn agent_connection_manager_authorizes(
    subject: &AgentEditSubject,
    actor_member_id: Uuid,
    actor_qualification: Option<MemberQualificationFacts>,
) -> bool {
    let Some(qual) = actor_qualification else {
        return false;
    };
    if !qual.is_human || !qual.is_active || !qual.is_not_deleted {
        return false;
    }
    let Some(role) = qual.role else {
        return false;
    };
    if subject.is_personal() {
        qual.is_active_non_guest_human() && subject.owner_human_id == Some(actor_member_id)
    } else {
        role.is_admin()
    }
}

/// Pure ADR-0128 hierarchy check for a non-owner workspace admin stopping or
/// removing another member's `Personal` agent (ADR-0229 R06).
///
/// When the personal agent's owner still holds a workspace role (`Some(role)`),
/// the acting admin must strictly outrank the owner (`Owner > Admin > Member > Guest`).
/// When the owner has already departed/been removed (`None`), any active
/// workspace admin may stop or remove the orphaned personal agent.
pub fn admin_can_manage_personal_agent_owner(
    actor_role: RegistrationCallerRole,
    owner_role: Option<RegistrationCallerRole>,
) -> bool {
    if !actor_role.is_admin() {
        return false;
    }
    match owner_role {
        Some(owner_role) => actor_role.can_manage_target(owner_role),
        None => true,
    }
}

/// Outcome of deciding `PUT /agents/{agent}/pause` for a `Classified + Personal`
/// agent (#6651 · R05 · R06 · Acceptance #4 · #5 · #9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PersonalPauseDecision {
    /// Owner sets `paused = true` from running (0 owner notifications).
    ApplyOwnerPause,
    /// Owner clears their own pause (`paused = false`, `paused_by_admin = false`).
    ApplyOwnerResume,
    /// Non-owner admin stops the personal agent (`paused = true, paused_by_admin = true`),
    /// recording 1 audit + 1 owner notification in the same transaction.
    ApplyAdminPause,
    /// Non-owner admin lifts a prior admin-imposed stop (`paused = false, paused_by_admin = false`).
    ApplyAdminLift,
    /// Requested state already holds (or owner requested pause while already admin-paused:
    /// preserves `paused_by_admin = true` without downgrade). Writes 0 mutations/audits/notifications.
    NoOp,
    /// Owner attempted to resume while `paused_by_admin == true` (409).
    RefusedAdminPaused,
    /// Caller lacks authority (non-owner member, guest, admin attempting to unpause an
    /// owner-paused/running agent, or admin failing ADR-0128 hierarchy) (403).
    RefusedForbidden,
    /// Admin failed ADR-0128 role hierarchy against the personal agent's owner (403).
    RefusedHierarchy,
}

/// Pure pause/resume state machine for `(Classified, Personal)` agents.
#[allow(clippy::too_many_arguments)]
pub fn decide_personal_agent_pause(
    subject: &AgentEditSubject,
    actor_member_id: Uuid,
    actor_qualification: Option<MemberQualificationFacts>,
    owner_current_role: Option<RegistrationCallerRole>,
    currently_paused: bool,
    currently_paused_by_admin: bool,
    requested_paused: bool,
) -> PersonalPauseDecision {
    let Some(qual) = actor_qualification else {
        return PersonalPauseDecision::RefusedForbidden;
    };
    if !qual.is_human || !qual.is_active || !qual.is_not_deleted {
        return PersonalPauseDecision::RefusedForbidden;
    }
    let Some(actor_role) = qual.role else {
        return PersonalPauseDecision::RefusedForbidden;
    };
    let is_owner =
        qual.is_active_non_guest_human() && subject.owner_human_id == Some(actor_member_id);
    if is_owner {
        if requested_paused {
            // Preserve `paused_by_admin = true` if already admin-paused so owner
            // cannot downgrade an admin stop to an owner pause.
            if currently_paused {
                PersonalPauseDecision::NoOp
            } else {
                PersonalPauseDecision::ApplyOwnerPause
            }
        } else if currently_paused_by_admin {
            PersonalPauseDecision::RefusedAdminPaused
        } else if currently_paused {
            PersonalPauseDecision::ApplyOwnerResume
        } else {
            PersonalPauseDecision::NoOp
        }
    } else if actor_role.is_admin() {
        if !admin_can_manage_personal_agent_owner(actor_role, owner_current_role) {
            return PersonalPauseDecision::RefusedHierarchy;
        }
        if requested_paused {
            if currently_paused && currently_paused_by_admin {
                PersonalPauseDecision::NoOp
            } else {
                PersonalPauseDecision::ApplyAdminPause
            }
        } else if currently_paused && currently_paused_by_admin {
            PersonalPauseDecision::ApplyAdminLift
        } else {
            PersonalPauseDecision::RefusedForbidden
        }
    } else {
        PersonalPauseDecision::RefusedForbidden
    }
}

/// Load [`AgentEditSubject`] for an **active** agent inside a tenant transaction.
/// Returns `Ok(None)` when the agent does not exist or is not active/non-deleted.
pub async fn load_agent_edit_subject_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentEditSubject>, DbError> {
    let row = sqlx::query(
        "SELECT a.classification, a.classification_status, a.owner_human_id, a.co_managing_owner_id \
           FROM agent a \
           JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
          LIMIT 1",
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
    let (classification, classification_status) =
        parse_stored_classification(stored_classification.as_deref(), &stored_status);
    Ok(Some(AgentEditSubject {
        classification,
        classification_status,
        owner_human_id: row.try_get("owner_human_id")?,
        co_managing_owner_id: row.try_get("co_managing_owner_id")?,
    }))
}

/// Load [`AgentEditSubject`] for an agent row regardless of `member.status`
/// (used by reject/cleanup paths and membership lifecycle notifications where
/// the agent may be paused, suspended, or just deleted).
pub async fn load_agent_subject_any_status_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentEditSubject>, DbError> {
    let row = sqlx::query(
        "SELECT a.classification, a.classification_status, a.owner_human_id, a.co_managing_owner_id \
           FROM agent a \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
          LIMIT 1",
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
    let (classification, classification_status) =
        parse_stored_classification(stored_classification.as_deref(), &stored_status);
    Ok(Some(AgentEditSubject {
        classification,
        classification_status,
        owner_human_id: row.try_get("owner_human_id")?,
        co_managing_owner_id: row.try_get("co_managing_owner_id")?,
    }))
}

/// Single shared DB predicate answering "may `actor_member_id` edit
/// `agent_member_id` right now?" — called by `routes/agents.rs`,
/// `routes/approvals.rs`, `momo-push/src/approvers.rs`, and
/// `momo-workspace-actions/src/team_ai.rs` so every edit/card/push surface
/// evaluates the exact same rule (#6651).
pub async fn agent_editor_allows_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
) -> Result<bool, DbError> {
    let qual = member_qualification_in_tx(conn, workspace_id, actor_member_id).await?;
    if qual.is_none() {
        return Ok(false);
    }
    let Some(subject) = load_agent_edit_subject_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(false);
    };
    Ok(agent_editor_authorizes(&subject, actor_member_id, qual))
}

/// Registration provenance written atomically at agent creation time.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentRegistrationMetadata {
    pub classification: AgentClassification,
    pub source: ClassificationSource,
    pub registered_by_member_id: Uuid,
    pub co_managing_owner_id: Option<Uuid>,
}

impl AgentRegistrationMetadata {
    pub const fn personal_self(owner_member_id: Uuid) -> Self {
        Self {
            classification: AgentClassification::Personal,
            source: ClassificationSource::SelfRegistration,
            registered_by_member_id: owner_member_id,
            co_managing_owner_id: None,
        }
    }

    pub const fn personal_assigned_key(actor_member_id: Uuid, owner_member_id: Uuid) -> Self {
        Self {
            classification: AgentClassification::Personal,
            source: if actor_member_id.as_u128() == owner_member_id.as_u128() {
                ClassificationSource::SelfRegistration
            } else {
                ClassificationSource::AssignedKeyRegistration
            },
            registered_by_member_id: actor_member_id,
            co_managing_owner_id: None,
        }
    }

    pub const fn team(admin_member_id: Uuid, co_managing_owner_id: Option<Uuid>) -> Self {
        Self {
            classification: AgentClassification::Team,
            source: ClassificationSource::TeamRegistration,
            registered_by_member_id: admin_member_id,
            co_managing_owner_id,
        }
    }
}

/// Authorized owner and classification plan produced by [`authorize_agent_registration`].
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentRegistrationPlan {
    pub owner_human_id: Uuid,
    pub metadata: AgentRegistrationMetadata,
}

/// Closed 400 error code when `classification: "personal"` is requested on a
/// workspace-scoped creation route (personal agents must start `owner_only`).
pub const CODE_PERSONAL_CLASSIFICATION_REQUIRES_OWNER_ONLY: &str =
    "personal_classification_requires_owner_only";

/// Closed 400 error code when `classification: "team"` is requested on an
/// `owner_only` subscription-agent creation route.
pub const CODE_OWNER_ONLY_REQUIRES_PERSONAL_CLASSIFICATION: &str =
    "owner_only_requires_personal_classification";

/// Why a `POST /v1/workspaces/{ws}/agents` creation request was refused before
/// writing any row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationRefusal {
    /// Creating a workspace server agent requires a workspace owner or admin
    /// (unchanged pre-#6470 gate, regardless of requested classification).
    WorkspaceAdminRequired,
    /// `POST /v1/workspaces/{ws}/agents` creates workspace-scoped server agents
    /// only; `personal` classification requires an owner-only registration route.
    PersonalRequiresOwnerOnlyRoute,
}

/// Single pure gate for `POST /v1/workspaces/{ws}/agents` (#6470):
///
/// * Preserves the existing workspace owner/admin check for every request
///   regardless of requested `classification` (non-admin callers always receive
///   `WorkspaceAdminRequired` -> 403).
/// * Server agents created here are workspace-scoped (`invocation_scope = 'workspace'`),
///   so only `Team` is accepted here; `Personal` is refused with
///   `PersonalRequiresOwnerOnlyRoute` (-> 400 closed code). Personal agents are
///   registered through the existing owner-only routes (personal alias,
///   subscription registration, personal key).
pub fn authorize_agent_registration(
    caller_role: Option<RegistrationCallerRole>,
    actor_member_id: Uuid,
    requested_classification: AgentClassification,
    requested_owner_human_id: Option<Uuid>,
) -> Result<AgentRegistrationPlan, RegistrationRefusal> {
    if !caller_role.is_some_and(RegistrationCallerRole::is_admin) {
        return Err(RegistrationRefusal::WorkspaceAdminRequired);
    }
    match requested_classification {
        AgentClassification::Team => {
            let owner_human_id = requested_owner_human_id.unwrap_or(actor_member_id);
            Ok(AgentRegistrationPlan {
                owner_human_id,
                metadata: AgentRegistrationMetadata::team(actor_member_id, Some(owner_human_id)),
            })
        }
        AgentClassification::Personal => Err(RegistrationRefusal::PersonalRequiresOwnerOnlyRoute),
    }
}

// ---------------------------------------------------------------------------
// Legacy row migration — pure classifier + tenant-scoped idempotent runner
// ---------------------------------------------------------------------------

/// Evidence collected within a single workspace for one legacy `agent` row.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LegacyAgentEvidence {
    pub member_id: Uuid,
    pub workspace_id: Uuid,
    pub invocation_scope: String,
    pub subscription_harness: Option<String>,
    pub personal_agent: bool,
    pub uses_owner_key: bool,
    pub subscription_retired: bool,
    pub owner_human_id: Option<Uuid>,
    pub owner_is_workspace_human: bool,
    /// Whether `owner_human_id` is currently an active, non-deleted, non-guest
    /// human workspace member — required to carry forward `co_managing_owner_id`
    /// on legacy `Team` rows (#6521).
    pub owner_is_active_non_guest_human: bool,
    pub registered_by_member_id: Option<Uuid>,
    pub registered_by_is_admin: bool,
    pub execution_mode: String,
    pub is_team_ai: bool,
    pub base_url: String,
    pub has_operator_env_pin: bool,
    pub has_team_link_pin: bool,
    pub has_confirmed_card: bool,
    /// Current legacy schema stores personal keys per owner rather than bound to
    /// an individual agent; this checks whether `owner_human_id` holds at least
    /// one active personal key. Revisit this predicate as an acceptance criterion
    /// when a future slice binds keys directly to individual agents (#6521).
    pub has_matching_personal_key_for_owner: bool,
    pub has_mismatched_recorded_personal_link: bool,
    pub hosted_connection_count: i64,
    pub earliest_hosted_creator_is_admin: bool,
    pub any_hosted_created_by_non_owner: bool,
    pub any_hosted_confirmed_by_non_owner: bool,
    pub has_self_personal_audit: bool,
    pub has_proxy_registration_audit: bool,
    pub has_admin_team_create_audit: bool,
    pub has_non_admin_create_audit: bool,
}

/// Outcome of classifying one legacy row from its registration evidence.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LegacyClassificationDecision {
    Classified {
        classification: AgentClassification,
        source: ClassificationSource,
        co_managing_owner_id: Option<Uuid>,
    },
    Pending {
        reason: ClassificationPendingReason,
    },
}

/// Pure ADR-0198 증보 3 D8 reference classifier for legacy agent rows.
///
/// Production backfill runs solely through the SQL function
/// `public.backfill_workspace_agent_classifications` installed by the agent
/// classification migration (`server/Migrations/*_agent_classification.sql`).
/// Isolated PG conformance tests (`agent_classification_migration_pg.rs`)
/// execute that SQL function against seeded legacy + pending rows and assert
/// row-for-row parity with this pure classifier.
///
/// Missing or inconsistent evidence always resolves to `Pending` — never
/// guesses an owner or defaults to `Personal`/`Team`.
pub fn classify_legacy_agent_row(e: &LegacyAgentEvidence) -> LegacyClassificationDecision {
    // 0. Conflicting signals or owner outside this workspace's humans -> Pending.
    if (e.personal_agent && e.uses_owner_key)
        || ((e.personal_agent || e.uses_owner_key || e.subscription_harness.is_some())
            && e.invocation_scope != INVOCATION_SCOPE_OWNER_ONLY)
        || (e.invocation_scope == INVOCATION_SCOPE_OWNER_ONLY
            && !e.uses_owner_key
            && e.subscription_harness.is_none())
        || (e.uses_owner_key && e.subscription_harness.is_some())
    {
        return LegacyClassificationDecision::Pending {
            reason: ClassificationPendingReason::ConflictingSignals,
        };
    }
    if e.owner_human_id.is_some() && !e.owner_is_workspace_human {
        return LegacyClassificationDecision::Pending {
            reason: ClassificationPendingReason::OwnerMismatch,
        };
    }

    // 1. Personal family (owner_only): personal alias, assigned key, owner subscription.
    if e.invocation_scope == INVOCATION_SCOPE_OWNER_ONLY {
        let Some(owner_id) = e.owner_human_id.filter(|_| e.owner_is_workspace_human) else {
            return LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::MissingOwner,
            };
        };
        if e.personal_agent {
            if e.subscription_harness.is_none() || e.subscription_retired {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::ConflictingSignals,
                };
            }
            if e.registered_by_member_id.is_some_and(|r| r != owner_id)
                || (e.has_proxy_registration_audit && !e.has_self_personal_audit)
            {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::ProxyRegistration,
                };
            }
            return LegacyClassificationDecision::Classified {
                classification: AgentClassification::Personal,
                source: ClassificationSource::LegacyPersonalAlias,
                co_managing_owner_id: None,
            };
        }
        if e.uses_owner_key {
            if e.has_mismatched_recorded_personal_link || !e.has_matching_personal_key_for_owner {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::OwnerMismatch,
                };
            }
            return LegacyClassificationDecision::Classified {
                classification: AgentClassification::Personal,
                source: ClassificationSource::LegacyAssignedKey,
                co_managing_owner_id: None,
            };
        }
        if e.subscription_harness.is_some() {
            if e.registered_by_member_id.is_some_and(|r| r != owner_id)
                || e.any_hosted_created_by_non_owner
                || e.any_hosted_confirmed_by_non_owner
                || (e.has_proxy_registration_audit && !e.has_self_personal_audit)
            {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::ProxyRegistration,
                };
            }
            let has_self_evidence = (e.hosted_connection_count > 0
                && !e.any_hosted_created_by_non_owner)
                || e.has_self_personal_audit
                || e.registered_by_member_id == Some(owner_id);
            if has_self_evidence {
                return LegacyClassificationDecision::Classified {
                    classification: AgentClassification::Personal,
                    source: ClassificationSource::LegacyOwnerSubscription,
                    co_managing_owner_id: None,
                };
            }
            return LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::MissingEvidence,
            };
        }
        return LegacyClassificationDecision::Pending {
            reason: ClassificationPendingReason::ConflictingSignals,
        };
    }

    // 2. Team family (workspace): cohosted Hermes, team hosted connection, team registration.
    if e.invocation_scope == INVOCATION_SCOPE_WORKSPACE {
        let co_managing_owner = e
            .owner_human_id
            .filter(|_| e.owner_is_active_non_guest_human);
        let is_hosted_shape =
            e.execution_mode == EXECUTION_MODE_HOSTED_DIAL_IN || e.hosted_connection_count > 0;

        if (e.has_operator_env_pin || e.base_url == COHOSTED_HERMES_BASE_URL) && !is_hosted_shape {
            if e.has_non_admin_create_audit && !e.has_admin_team_create_audit {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::NonAdminTeamEvidence,
                };
            }
            return LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyCohostedHermes,
                co_managing_owner_id: co_managing_owner,
            };
        }

        if is_hosted_shape {
            if e.hosted_connection_count == 0 {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::MissingEvidence,
                };
            }
            if !e.earliest_hosted_creator_is_admin {
                return LegacyClassificationDecision::Pending {
                    reason: ClassificationPendingReason::NonAdminTeamEvidence,
                };
            }
            return LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyTeamHosted,
                co_managing_owner_id: co_managing_owner,
            };
        }

        if e.has_admin_team_create_audit
            || e.is_team_ai
            || e.has_team_link_pin
            || e.has_confirmed_card
            || e.registered_by_is_admin
        {
            return LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyTeamRegistration,
                co_managing_owner_id: co_managing_owner,
            };
        }

        if e.has_non_admin_create_audit {
            return LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::NonAdminTeamEvidence,
            };
        }
        return LegacyClassificationDecision::Pending {
            reason: ClassificationPendingReason::MissingEvidence,
        };
    }

    LegacyClassificationDecision::Pending {
        reason: ClassificationPendingReason::ConflictingSignals,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn base_evidence(workspace_id: Uuid, member_id: Uuid) -> LegacyAgentEvidence {
        LegacyAgentEvidence {
            member_id,
            workspace_id,
            invocation_scope: INVOCATION_SCOPE_WORKSPACE.to_string(),
            subscription_harness: None,
            personal_agent: false,
            uses_owner_key: false,
            subscription_retired: false,
            owner_human_id: None,
            owner_is_workspace_human: false,
            owner_is_active_non_guest_human: false,
            registered_by_member_id: None,
            registered_by_is_admin: false,
            execution_mode: String::new(),
            is_team_ai: false,
            base_url: "https://provider.example/v1".to_string(),
            has_operator_env_pin: false,
            has_team_link_pin: false,
            has_confirmed_card: false,
            has_matching_personal_key_for_owner: false,
            has_mismatched_recorded_personal_link: false,
            hosted_connection_count: 0,
            earliest_hosted_creator_is_admin: false,
            any_hosted_created_by_non_owner: false,
            any_hosted_confirmed_by_non_owner: false,
            has_self_personal_audit: false,
            has_proxy_registration_audit: false,
            has_admin_team_create_audit: false,
            has_non_admin_create_audit: false,
        }
    }

    #[test]
    fn six_legacy_kinds_classify_from_registration_evidence_and_preserve_co_managing_owner() {
        let ws = Uuid::from_u128(1);
        let owner = Uuid::from_u128(10);
        let manager = Uuid::from_u128(11);

        // 1. Personal alias on local machine.
        let mut alias = base_evidence(ws, Uuid::from_u128(101));
        alias.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        alias.subscription_harness = Some("claude_code".into());
        alias.personal_agent = true;
        alias.execution_mode = EXECUTION_MODE_MEMBER_HOST.into();
        alias.owner_human_id = Some(owner);
        alias.owner_is_workspace_human = true;
        alias.has_self_personal_audit = true;
        assert_eq!(
            classify_legacy_agent_row(&alias),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Personal,
                source: ClassificationSource::LegacyPersonalAlias,
                co_managing_owner_id: None,
            }
        );

        // 2. Legacy assigned key (assigned owner == agent owner).
        let mut assigned_key = base_evidence(ws, Uuid::from_u128(102));
        assigned_key.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        assigned_key.uses_owner_key = true;
        assigned_key.owner_human_id = Some(owner);
        assigned_key.owner_is_workspace_human = true;
        assigned_key.has_matching_personal_key_for_owner = true;
        assert_eq!(
            classify_legacy_agent_row(&assigned_key),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Personal,
                source: ClassificationSource::LegacyAssignedKey,
                co_managing_owner_id: None,
            }
        );

        // 3. Owner-only subscription (self-registered hosted connection).
        let mut owner_sub = base_evidence(ws, Uuid::from_u128(103));
        owner_sub.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        owner_sub.subscription_harness = Some("codex".into());
        owner_sub.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
        owner_sub.owner_human_id = Some(owner);
        owner_sub.owner_is_workspace_human = true;
        owner_sub.hosted_connection_count = 1;
        assert_eq!(
            classify_legacy_agent_row(&owner_sub),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Personal,
                source: ClassificationSource::LegacyOwnerSubscription,
                co_managing_owner_id: None,
            }
        );

        // 4. Legacy team registration with explicit managing human -> Team + co_managing_owner.
        let mut team_reg = base_evidence(ws, Uuid::from_u128(104));
        team_reg.owner_human_id = Some(manager);
        team_reg.owner_is_workspace_human = true;
        team_reg.owner_is_active_non_guest_human = true;
        team_reg.has_admin_team_create_audit = true;
        assert_eq!(
            classify_legacy_agent_row(&team_reg),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyTeamRegistration,
                co_managing_owner_id: Some(manager),
            }
        );

        // 5. Admin-created team external hosted connection.
        let mut team_hosted = base_evidence(ws, Uuid::from_u128(105));
        team_hosted.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
        team_hosted.owner_human_id = Some(manager);
        team_hosted.owner_is_workspace_human = true;
        team_hosted.owner_is_active_non_guest_human = true;
        team_hosted.hosted_connection_count = 1;
        team_hosted.earliest_hosted_creator_is_admin = true;
        assert_eq!(
            classify_legacy_agent_row(&team_hosted),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyTeamHosted,
                co_managing_owner_id: Some(manager),
            }
        );

        // 6. Co-hosted team Hermes on the same server.
        let mut cohosted = base_evidence(ws, Uuid::from_u128(106));
        cohosted.base_url = COHOSTED_HERMES_BASE_URL.into();
        cohosted.has_operator_env_pin = true;
        cohosted.owner_human_id = Some(manager);
        cohosted.owner_is_workspace_human = true;
        cohosted.owner_is_active_non_guest_human = true;
        assert_eq!(
            classify_legacy_agent_row(&cohosted),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyCohostedHermes,
                co_managing_owner_id: Some(manager),
            }
        );
    }

    #[test]
    fn missing_or_inconsistent_evidence_is_held_pending_and_never_classified_without_proof() {
        let ws = Uuid::from_u128(2);
        let owner = Uuid::from_u128(20);
        let other = Uuid::from_u128(21);

        // Unknown owner on owner_only row -> Pending(MissingOwner), zero personal assignments.
        let mut no_owner = base_evidence(ws, Uuid::from_u128(201));
        no_owner.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        no_owner.subscription_harness = Some("codex".into());
        assert_eq!(
            classify_legacy_agent_row(&no_owner),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::MissingOwner,
            }
        );

        // Assigned key whose owner does not match personal_provider_link -> Pending(OwnerMismatch).
        let mut key_mismatch = base_evidence(ws, Uuid::from_u128(202));
        key_mismatch.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        key_mismatch.uses_owner_key = true;
        key_mismatch.owner_human_id = Some(owner);
        key_mismatch.owner_is_workspace_human = true;
        key_mismatch.has_matching_personal_key_for_owner = false;
        assert_eq!(
            classify_legacy_agent_row(&key_mismatch),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::OwnerMismatch,
            }
        );

        // Assigned key with an audit record pointing at someone else's link -> Pending(OwnerMismatch).
        let mut recorded_link_mismatch = key_mismatch.clone();
        recorded_link_mismatch.has_matching_personal_key_for_owner = true;
        recorded_link_mismatch.has_mismatched_recorded_personal_link = true;
        assert_eq!(
            classify_legacy_agent_row(&recorded_link_mismatch),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::OwnerMismatch,
            }
        );

        // Admin proxy registration on an owner-only subscription -> Pending(ProxyRegistration).
        let mut proxy_sub = base_evidence(ws, Uuid::from_u128(203));
        proxy_sub.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        proxy_sub.subscription_harness = Some("codex".into());
        proxy_sub.owner_human_id = Some(owner);
        proxy_sub.owner_is_workspace_human = true;
        proxy_sub.hosted_connection_count = 1;
        proxy_sub.any_hosted_created_by_non_owner = true;
        assert_eq!(
            classify_legacy_agent_row(&proxy_sub),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::ProxyRegistration,
            }
        );

        // Admin proxy registration on a personal alias -> Pending(ProxyRegistration).
        let mut proxy_alias = base_evidence(ws, Uuid::from_u128(204));
        proxy_alias.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        proxy_alias.subscription_harness = Some("claude_code".into());
        proxy_alias.personal_agent = true;
        proxy_alias.owner_human_id = Some(owner);
        proxy_alias.owner_is_workspace_human = true;
        proxy_alias.registered_by_member_id = Some(other);
        assert_eq!(
            classify_legacy_agent_row(&proxy_alias),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::ProxyRegistration,
            }
        );

        // Owner-only subscription with neither connection nor self-registration audit -> Pending(MissingEvidence).
        let mut bare_sub = base_evidence(ws, Uuid::from_u128(205));
        bare_sub.invocation_scope = INVOCATION_SCOPE_OWNER_ONLY.into();
        bare_sub.subscription_harness = Some("codex".into());
        bare_sub.owner_human_id = Some(owner);
        bare_sub.owner_is_workspace_human = true;
        assert_eq!(
            classify_legacy_agent_row(&bare_sub),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::MissingEvidence,
            }
        );

        // Bare workspace agent with no admin/team evidence at all -> Pending(MissingEvidence).
        let bare_ws = base_evidence(ws, Uuid::from_u128(206));
        assert_eq!(
            classify_legacy_agent_row(&bare_ws),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::MissingEvidence,
            }
        );

        // Hosted external connection created by a non-admin -> Pending(NonAdminTeamEvidence).
        let mut non_admin_hosted = base_evidence(ws, Uuid::from_u128(207));
        non_admin_hosted.execution_mode = EXECUTION_MODE_HOSTED_DIAL_IN.into();
        non_admin_hosted.hosted_connection_count = 1;
        non_admin_hosted.earliest_hosted_creator_is_admin = false;
        assert_eq!(
            classify_legacy_agent_row(&non_admin_hosted),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::NonAdminTeamEvidence,
            }
        );

        // Conflicting flags (workspace scope with personal_agent=true) -> Pending(ConflictingSignals).
        let mut conflicting = base_evidence(ws, Uuid::from_u128(208));
        conflicting.personal_agent = true;
        assert_eq!(
            classify_legacy_agent_row(&conflicting),
            LegacyClassificationDecision::Pending {
                reason: ClassificationPendingReason::ConflictingSignals,
            }
        );
    }

    #[test]
    fn classification_is_completely_independent_of_invocation_scope_and_subscription_login() {
        for (stored_class, stored_status, expected_class, expected_status) in [
            (
                Some("personal"),
                "classified",
                Some(AgentClassification::Personal),
                AgentClassificationStatus::Classified,
            ),
            (
                Some("team"),
                "classified",
                Some(AgentClassification::Team),
                AgentClassificationStatus::Classified,
            ),
            (None, "pending", None, AgentClassificationStatus::Pending),
        ] {
            for scope in [INVOCATION_SCOPE_OWNER_ONLY, INVOCATION_SCOPE_WORKSPACE] {
                for harness in [
                    None,
                    Some(SubscriptionHarness::ClaudeCode),
                    Some(SubscriptionHarness::Codex),
                ] {
                    for personal_agent in [false, true] {
                        for uses_owner_key in [false, true] {
                            let axes = resolve_agent_axes(&AgentAxisInput {
                                stored_classification: stored_class,
                                stored_classification_status: stored_status,
                                invocation_scope: scope,
                                subscription_harness: harness,
                                personal_agent,
                                uses_owner_key,
                                execution_mode: "",
                                base_url: "https://provider.example/v1",
                                has_operator_env_pin: false,
                                has_hosted_connection: false,
                                is_card: false,
                            });
                            assert_eq!(
                                axes.classification, expected_class,
                                "classification must stay {expected_class:?} across scope={scope} harness={harness:?}"
                            );
                            assert_eq!(axes.classification_status, expected_status);
                            assert_eq!(axes.invocation_scope.as_str(), scope);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn cohosted_hermes_and_all_execution_places_report_separate_place_and_auth_location() {
        // Co-hosted Hermes: same_server + hermes auth (ADR-0228 D1).
        let hermes = resolve_agent_axes(&AgentAxisInput {
            stored_classification: Some("team"),
            stored_classification_status: "classified",
            invocation_scope: INVOCATION_SCOPE_WORKSPACE,
            subscription_harness: None,
            personal_agent: false,
            uses_owner_key: false,
            execution_mode: "",
            base_url: COHOSTED_HERMES_BASE_URL,
            has_operator_env_pin: true,
            has_hosted_connection: false,
            is_card: false,
        });
        assert_eq!(hermes.classification, Some(AgentClassification::Team));
        assert_eq!(hermes.execution_place, AgentExecutionPlace::SameServer);
        assert_eq!(hermes.auth_location, AgentAuthLocation::Hermes);

        // Local personal alias: local_machine + local_device.
        let alias = resolve_agent_axes(&AgentAxisInput {
            stored_classification: Some("personal"),
            stored_classification_status: "classified",
            invocation_scope: INVOCATION_SCOPE_OWNER_ONLY,
            subscription_harness: Some(SubscriptionHarness::ClaudeCode),
            personal_agent: true,
            uses_owner_key: false,
            execution_mode: EXECUTION_MODE_MEMBER_HOST,
            base_url: "https://hosted-agent.invalid/disabled",
            has_operator_env_pin: false,
            has_hosted_connection: false,
            is_card: false,
        });
        assert_eq!(alias.execution_place, AgentExecutionPlace::LocalMachine);
        assert_eq!(alias.auth_location, AgentAuthLocation::LocalDevice);

        // Legacy assigned personal key: shared_runner + server_vault.
        let assigned = resolve_agent_axes(&AgentAxisInput {
            stored_classification: Some("personal"),
            stored_classification_status: "classified",
            invocation_scope: INVOCATION_SCOPE_OWNER_ONLY,
            subscription_harness: None,
            personal_agent: false,
            uses_owner_key: true,
            execution_mode: "",
            base_url: "https://api.openai.com/v1",
            has_operator_env_pin: false,
            has_hosted_connection: false,
            is_card: false,
        });
        assert_eq!(assigned.execution_place, AgentExecutionPlace::SharedRunner);
        assert_eq!(assigned.auth_location, AgentAuthLocation::ServerVault);

        // Team external connection: external_connection + external_provider.
        let ext = resolve_agent_axes(&AgentAxisInput {
            stored_classification: Some("team"),
            stored_classification_status: "classified",
            invocation_scope: INVOCATION_SCOPE_WORKSPACE,
            subscription_harness: None,
            personal_agent: false,
            uses_owner_key: false,
            execution_mode: EXECUTION_MODE_HOSTED_DIAL_IN,
            base_url: "https://hosted-agent.invalid/disabled",
            has_operator_env_pin: false,
            has_hosted_connection: true,
            is_card: false,
        });
        assert_eq!(ext.execution_place, AgentExecutionPlace::ExternalConnection);
        assert_eq!(ext.auth_location, AgentAuthLocation::ExternalProvider);

        // Dedicated runner placeholder: dedicated_runner + server_vault.
        let dedicated = resolve_agent_axes(&AgentAxisInput {
            stored_classification: Some("personal"),
            stored_classification_status: "classified",
            invocation_scope: INVOCATION_SCOPE_OWNER_ONLY,
            subscription_harness: None,
            personal_agent: false,
            uses_owner_key: false,
            execution_mode: EXECUTION_MODE_DEDICATED_RUNNER,
            base_url: "https://provider.example/v1",
            has_operator_env_pin: false,
            has_hosted_connection: false,
            is_card: false,
        });
        assert_eq!(
            dedicated.execution_place,
            AgentExecutionPlace::DedicatedRunner
        );
        assert_eq!(dedicated.auth_location, AgentAuthLocation::ServerVault);
    }

    #[test]
    fn workspace_agent_create_requires_admin_and_refuses_personal_classification() {
        let admin = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let guest = Uuid::from_u128(3);
        let other = Uuid::from_u128(4);

        // Workspace admin/owner registering for team -> Team (with optional co-managing owner).
        let admin_team = authorize_agent_registration(
            Some(RegistrationCallerRole::Owner),
            admin,
            AgentClassification::Team,
            Some(member),
        )
        .expect("owner team registration");
        assert_eq!(admin_team.owner_human_id, member);
        assert_eq!(
            admin_team.metadata.classification,
            AgentClassification::Team
        );
        assert_eq!(admin_team.metadata.co_managing_owner_id, Some(member));

        let admin_team_default_owner = authorize_agent_registration(
            Some(RegistrationCallerRole::Admin),
            admin,
            AgentClassification::Team,
            None,
        )
        .expect("admin team default owner");
        assert_eq!(admin_team_default_owner.owner_human_id, admin);
        assert_eq!(
            admin_team_default_owner.metadata.co_managing_owner_id,
            Some(admin)
        );

        // Admin requesting `personal` on workspace-scoped route -> refused (400 closed code).
        for role in [RegistrationCallerRole::Owner, RegistrationCallerRole::Admin] {
            for target_owner in [None, Some(admin), Some(other)] {
                assert_eq!(
                    authorize_agent_registration(
                        Some(role),
                        admin,
                        AgentClassification::Personal,
                        target_owner,
                    ),
                    Err(RegistrationRefusal::PersonalRequiresOwnerOnlyRoute),
                    "{role:?} {target_owner:?}"
                );
            }
        }

        // Non-admin (member, guest, non-member) -> always WorkspaceAdminRequired (403),
        // regardless of requested classification.
        for (role, actor) in [
            (Some(RegistrationCallerRole::Member), member),
            (Some(RegistrationCallerRole::Guest), guest),
            (None, other),
        ] {
            for classification in AgentClassification::ALL {
                assert_eq!(
                    authorize_agent_registration(role, actor, classification, None),
                    Err(RegistrationRefusal::WorkspaceAdminRequired),
                    "{role:?} {classification:?}"
                );
            }
        }
    }

    #[test]
    fn pending_guard_blocks_all_new_ownership_widening_personal_billing_and_migration_approvals() {
        for action in [
            PendingBlockedAction::NewOwnershipAction,
            PendingBlockedAction::InvocationWidening,
            PendingBlockedAction::PersonalBilledExecution,
            PendingBlockedAction::MigrationApproval,
        ] {
            assert!(
                !pending_guard_allows(AgentClassificationStatus::Pending, None, action),
                "pending must block {action:?}"
            );
            assert!(
                !pending_guard_allows(
                    AgentClassificationStatus::Pending,
                    Some(AgentClassification::Personal),
                    action
                ),
                "inconsistent pending+personal must still block {action:?}"
            );
            assert!(
                pending_guard_allows(
                    AgentClassificationStatus::Classified,
                    Some(AgentClassification::Personal),
                    action
                ),
                "classified personal allows {action:?}"
            );
        }
        assert!(
            !pending_guard_allows(
                AgentClassificationStatus::Classified,
                Some(AgentClassification::Team),
                PendingBlockedAction::PersonalBilledExecution
            ),
            "team classification must never allow personal-billed execution"
        );
    }

    #[test]
    fn malformed_stored_classification_fails_closed_to_pending() {
        for (class, status) in [
            (None, "classified"),
            (Some("personal"), "pending"),
            (Some("team"), "pending"),
            (Some("unknown"), "classified"),
            (Some("personal"), "unknown"),
        ] {
            assert_eq!(
                parse_stored_classification(class, status),
                (None, AgentClassificationStatus::Pending),
                "({class:?}, {status:?}) must fail closed"
            );
        }
    }

    #[test]
    fn co_managing_owner_and_registrant_require_active_non_guest_human() {
        let actor = Uuid::from_u128(0x1111);
        let other = Uuid::from_u128(0x2222);

        // Positive controls: active, non-deleted owner/admin/member humans qualify.
        for role in [
            RegistrationCallerRole::Owner,
            RegistrationCallerRole::Admin,
            RegistrationCallerRole::Member,
        ] {
            let active_human = MemberQualificationFacts {
                is_human: true,
                is_active: true,
                is_not_deleted: true,
                role: Some(role),
            };
            assert!(
                registrant_qualifies(Some(active_human)),
                "{role:?} must qualify as registrant"
            );
            assert!(
                co_managing_owner_authorizes(
                    AgentClassificationStatus::Classified,
                    Some(AgentClassification::Team),
                    Some(actor),
                    actor,
                    Some(active_human),
                ),
                "{role:?} active human must authorize as co-managing owner on classified team agent"
            );
        }

        // Negative controls: suspended, deleted, withdrawn (no membership), guest, agent, missing.
        let disqualified = [
            (
                "suspended",
                Some(MemberQualificationFacts {
                    is_human: true,
                    is_active: false,
                    is_not_deleted: true,
                    role: Some(RegistrationCallerRole::Member),
                }),
            ),
            (
                "deleted",
                Some(MemberQualificationFacts {
                    is_human: true,
                    is_active: true,
                    is_not_deleted: false,
                    role: Some(RegistrationCallerRole::Member),
                }),
            ),
            (
                "withdrawn_no_membership",
                Some(MemberQualificationFacts {
                    is_human: true,
                    is_active: true,
                    is_not_deleted: true,
                    role: None,
                }),
            ),
            (
                "guest",
                Some(MemberQualificationFacts {
                    is_human: true,
                    is_active: true,
                    is_not_deleted: true,
                    role: Some(RegistrationCallerRole::Guest),
                }),
            ),
            (
                "agent",
                Some(MemberQualificationFacts {
                    is_human: false,
                    is_active: true,
                    is_not_deleted: true,
                    role: Some(RegistrationCallerRole::Member),
                }),
            ),
            ("missing", None),
        ];
        for (label, qualification) in disqualified {
            assert!(
                !registrant_qualifies(qualification),
                "{label} must NOT qualify as registrant"
            );
            assert!(
                !co_managing_owner_authorizes(
                    AgentClassificationStatus::Classified,
                    Some(AgentClassification::Team),
                    Some(actor),
                    actor,
                    qualification,
                ),
                "{label} must NOT authorize as co-managing owner"
            );
        }

        // Valid actor is still denied on Pending, Personal, or mismatched co_managing_owner_id.
        let active_member = Some(MemberQualificationFacts {
            is_human: true,
            is_active: true,
            is_not_deleted: true,
            role: Some(RegistrationCallerRole::Member),
        });
        assert!(!co_managing_owner_authorizes(
            AgentClassificationStatus::Pending,
            None,
            Some(actor),
            actor,
            active_member,
        ));
        assert!(!co_managing_owner_authorizes(
            AgentClassificationStatus::Classified,
            Some(AgentClassification::Personal),
            Some(actor),
            actor,
            active_member,
        ));
        assert!(!co_managing_owner_authorizes(
            AgentClassificationStatus::Classified,
            Some(AgentClassification::Team),
            Some(other),
            actor,
            active_member,
        ));
    }

    #[test]
    fn legacy_team_backfill_drops_co_managing_owner_when_owner_is_not_active_non_guest_human() {
        let ws = Uuid::from_u128(9);
        let disqualified_human = Uuid::from_u128(90);

        let mut team_with_guest_or_suspended_owner = base_evidence(ws, Uuid::from_u128(901));
        team_with_guest_or_suspended_owner.owner_human_id = Some(disqualified_human);
        team_with_guest_or_suspended_owner.owner_is_workspace_human = true;
        team_with_guest_or_suspended_owner.owner_is_active_non_guest_human = false;
        team_with_guest_or_suspended_owner.has_admin_team_create_audit = true;

        assert_eq!(
            classify_legacy_agent_row(&team_with_guest_or_suspended_owner),
            LegacyClassificationDecision::Classified {
                classification: AgentClassification::Team,
                source: ClassificationSource::LegacyTeamRegistration,
                co_managing_owner_id: None,
            },
            "a suspended/deleted/guest human must not be copied into co_managing_owner_id"
        );
    }

    #[test]
    fn personal_agent_editor_allows_only_active_non_guest_owner_and_preserves_team_and_pending() {
        let owner = Uuid::from_u128(0x10);
        let admin = Uuid::from_u128(0x20);
        let teammate = Uuid::from_u128(0x30);

        let qual = |role: Option<RegistrationCallerRole>,
                    is_human: bool,
                    is_active: bool,
                    is_not_deleted: bool| {
            Some(MemberQualificationFacts {
                is_human,
                is_active,
                is_not_deleted,
                role,
            })
        };
        let active_member = qual(Some(RegistrationCallerRole::Member), true, true, true);
        let active_admin = qual(Some(RegistrationCallerRole::Admin), true, true, true);
        let active_owner_role = qual(Some(RegistrationCallerRole::Owner), true, true, true);
        let active_guest = qual(Some(RegistrationCallerRole::Guest), true, true, true);
        let departed = qual(None, true, false, false);
        let suspended = qual(Some(RegistrationCallerRole::Member), true, false, true);

        // 1. Classified Personal: ONLY active non-guest owner.
        let personal = AgentEditSubject {
            classification: Some(AgentClassification::Personal),
            classification_status: AgentClassificationStatus::Classified,
            owner_human_id: Some(owner),
            co_managing_owner_id: None,
        };
        assert!(agent_editor_authorizes(&personal, owner, active_member));
        assert!(agent_editor_authorizes(&personal, owner, active_admin));
        assert!(agent_connection_manager_authorizes(
            &personal,
            owner,
            active_member
        ));
        // Non-owner workspace owner/admin and regular teammate MUST be refused.
        assert!(
            !agent_editor_authorizes(&personal, admin, active_owner_role),
            "non-owner workspace owner must not edit another member's personal agent"
        );
        assert!(
            !agent_editor_authorizes(&personal, admin, active_admin),
            "non-owner workspace admin must not edit another member's personal agent"
        );
        assert!(
            !agent_connection_manager_authorizes(&personal, admin, active_owner_role),
            "non-owner workspace owner must not read/manage another member's personal connection"
        );
        assert!(!agent_editor_authorizes(&personal, teammate, active_member));
        // Disqualified owner (guest / departed / suspended / other workspace None).
        assert!(!agent_editor_authorizes(&personal, owner, active_guest));
        assert!(!agent_editor_authorizes(&personal, owner, departed));
        assert!(!agent_editor_authorizes(&personal, owner, suspended));
        assert!(!agent_editor_authorizes(&personal, owner, None));

        // 2. Classified Team: unchanged pre-#6651 rule — admin OR registered owner
        //    (`owner_human_id`), Acceptance #8.
        let team = AgentEditSubject {
            classification: Some(AgentClassification::Team),
            classification_status: AgentClassificationStatus::Classified,
            owner_human_id: Some(owner),
            co_managing_owner_id: Some(owner),
        };
        assert!(agent_editor_authorizes(&team, admin, active_admin));
        assert!(agent_editor_authorizes(&team, owner, active_member));
        assert!(!agent_editor_authorizes(&team, teammate, active_member));
        assert!(!agent_editor_authorizes(&team, owner, departed));
        assert!(!agent_editor_authorizes(&team, owner, None));
        // The registered owner still edits when `co_managing_owner_id` is absent
        // or names someone else — the team rule is keyed on `owner_human_id`.
        let owner_only_team = AgentEditSubject {
            co_managing_owner_id: None,
            ..team
        };
        assert!(
            agent_editor_authorizes(&owner_only_team, owner, active_member),
            "a team agent's registered owner must keep editing it (Acceptance #8)"
        );
        assert!(agent_editor_authorizes(
            &owner_only_team,
            admin,
            active_admin
        ));
        let co_managed_by_teammate = AgentEditSubject {
            co_managing_owner_id: Some(teammate),
            ..team
        };
        assert!(agent_editor_authorizes(
            &co_managed_by_teammate,
            owner,
            active_member
        ));
        assert!(!agent_editor_authorizes(
            &co_managed_by_teammate,
            teammate,
            active_member
        ));
        // Team connection stays admin-only.
        assert!(agent_connection_manager_authorizes(
            &team,
            admin,
            active_admin
        ));
        assert!(!agent_connection_manager_authorizes(
            &team,
            owner,
            active_member
        ));

        // 3. Pending: keeps pre-#6651 admin-or-owner rule.
        let pending = AgentEditSubject {
            classification: None,
            classification_status: AgentClassificationStatus::Pending,
            owner_human_id: Some(owner),
            co_managing_owner_id: None,
        };
        assert!(agent_editor_authorizes(&pending, admin, active_admin));
        assert!(agent_editor_authorizes(&pending, owner, active_member));
        assert!(!agent_editor_authorizes(&pending, teammate, active_member));
    }

    #[test]
    fn personal_agent_pause_state_machine_enforces_admin_lock_hierarchy_and_idempotency() {
        let owner = Uuid::from_u128(0x10);
        let admin = Uuid::from_u128(0x20);
        let ws_owner = Uuid::from_u128(0x30);
        let teammate = Uuid::from_u128(0x40);
        let personal = AgentEditSubject {
            classification: Some(AgentClassification::Personal),
            classification_status: AgentClassificationStatus::Classified,
            owner_human_id: Some(owner),
            co_managing_owner_id: None,
        };
        let member_q = Some(MemberQualificationFacts {
            is_human: true,
            is_active: true,
            is_not_deleted: true,
            role: Some(RegistrationCallerRole::Member),
        });
        let admin_q = Some(MemberQualificationFacts {
            is_human: true,
            is_active: true,
            is_not_deleted: true,
            role: Some(RegistrationCallerRole::Admin),
        });
        let ws_owner_q = Some(MemberQualificationFacts {
            is_human: true,
            is_active: true,
            is_not_deleted: true,
            role: Some(RegistrationCallerRole::Owner),
        });

        // Owner pauses and clears their own pause; repeated pause is NoOp.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                owner,
                member_q,
                Some(RegistrationCallerRole::Member),
                false,
                false,
                true
            ),
            PersonalPauseDecision::ApplyOwnerPause
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                owner,
                member_q,
                Some(RegistrationCallerRole::Member),
                true,
                false,
                true
            ),
            PersonalPauseDecision::NoOp
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                owner,
                member_q,
                Some(RegistrationCallerRole::Member),
                true,
                false,
                false
            ),
            PersonalPauseDecision::ApplyOwnerResume
        );

        // Non-owner admin pauses member's personal agent; repeat is NoOp.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Member),
                false,
                false,
                true
            ),
            PersonalPauseDecision::ApplyAdminPause
        );
        // Escalating an owner-pause to an admin-pause is a real change.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Member),
                true,
                false,
                true
            ),
            PersonalPauseDecision::ApplyAdminPause
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Member),
                true,
                true,
                true
            ),
            PersonalPauseDecision::NoOp
        );

        // Admin-paused personal agent CANNOT be resumed or downgraded by its owner.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                owner,
                member_q,
                Some(RegistrationCallerRole::Member),
                true,
                true,
                false
            ),
            PersonalPauseDecision::RefusedAdminPaused
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                owner,
                member_q,
                Some(RegistrationCallerRole::Member),
                true,
                true,
                true
            ),
            PersonalPauseDecision::NoOp
        );

        // Admin CANNOT unpause an owner-paused agent; admin CAN lift an admin-imposed pause.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Member),
                true,
                false,
                false
            ),
            PersonalPauseDecision::RefusedForbidden
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Member),
                true,
                true,
                false
            ),
            PersonalPauseDecision::ApplyAdminLift
        );

        // ADR-0128 hierarchy: admin cannot pause workspace owner's or peer admin's personal agent;
        // workspace owner can pause admin's personal agent; any admin can pause departed owner's agent.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Owner),
                false,
                false,
                true
            ),
            PersonalPauseDecision::RefusedHierarchy
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                admin,
                admin_q,
                Some(RegistrationCallerRole::Admin),
                false,
                false,
                true
            ),
            PersonalPauseDecision::RefusedHierarchy
        );
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                ws_owner,
                ws_owner_q,
                Some(RegistrationCallerRole::Admin),
                false,
                false,
                true
            ),
            PersonalPauseDecision::ApplyAdminPause
        );
        assert_eq!(
            decide_personal_agent_pause(&personal, admin, admin_q, None, false, false, true),
            PersonalPauseDecision::ApplyAdminPause
        );
        // Teammate is always refused.
        assert_eq!(
            decide_personal_agent_pause(
                &personal,
                teammate,
                member_q,
                Some(RegistrationCallerRole::Member),
                false,
                false,
                true
            ),
            PersonalPauseDecision::RefusedForbidden
        );
    }
}
