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
//! 4. **Tenant isolation.** [`migrate_workspace_agent_classifications_in_tx`]
//!    runs inside a normal tenant transaction (`SET LOCAL app.workspace_id`,
//!    no `BYPASSRLS`) and never touches another workspace's rows.
//! 5. **Scope boundary.** This slice records and reads classification only; it
//!    does not change existing call, edit, or billing authorization decisions.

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
    pub const fn is_admin(self) -> bool {
        matches!(self, Self::Owner | Self::Admin)
    }

    pub const fn is_non_guest(self) -> bool {
        !matches!(self, Self::Guest)
    }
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

/// Why a new agent registration request was refused before writing any row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RegistrationRefusal {
    /// Team registration requires a workspace owner or admin (R01).
    WorkspaceAdminRequired,
    /// Personal registration requires an active non-guest member (R02).
    NonGuestMemberRequired,
    /// Nobody — not even a workspace admin — may register a personal agent on
    /// behalf of another member (R02 · ADR-0198 증보 3 D8).
    ProxyPersonalRegistrationForbidden,
}

/// Single pure gate for `POST /v1/workspaces/{ws}/agents` registration (R01 · R02):
///
/// * `Personal`: any active non-guest human (including workspace owner/admin)
///   for **themselves only** (`requested_owner_human_id` absent or equal to
///   `actor_member_id`). Guests and proxy registrations for another member are
///   refused.
/// * `Team`: workspace owner/admin only; optional `requested_owner_human_id`
///   becomes the co-managing owner (defaults to the creating admin).
pub fn authorize_agent_registration(
    caller_role: Option<RegistrationCallerRole>,
    actor_member_id: Uuid,
    requested_classification: AgentClassification,
    requested_owner_human_id: Option<Uuid>,
) -> Result<AgentRegistrationPlan, RegistrationRefusal> {
    match requested_classification {
        AgentClassification::Team => {
            if !caller_role.is_some_and(RegistrationCallerRole::is_admin) {
                return Err(RegistrationRefusal::WorkspaceAdminRequired);
            }
            let owner_human_id = requested_owner_human_id.unwrap_or(actor_member_id);
            Ok(AgentRegistrationPlan {
                owner_human_id,
                metadata: AgentRegistrationMetadata::team(actor_member_id, Some(owner_human_id)),
            })
        }
        AgentClassification::Personal => {
            if !caller_role.is_some_and(RegistrationCallerRole::is_non_guest) {
                return Err(RegistrationRefusal::NonGuestMemberRequired);
            }
            if let Some(requested_owner) = requested_owner_human_id {
                if requested_owner != actor_member_id {
                    return Err(RegistrationRefusal::ProxyPersonalRegistrationForbidden);
                }
            }
            Ok(AgentRegistrationPlan {
                owner_human_id: actor_member_id,
                metadata: AgentRegistrationMetadata::personal_self(actor_member_id),
            })
        }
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
    pub registered_by_member_id: Option<Uuid>,
    pub registered_by_is_admin: bool,
    pub execution_mode: String,
    pub is_team_ai: bool,
    pub base_url: String,
    pub has_operator_env_pin: bool,
    pub has_team_link_pin: bool,
    pub has_confirmed_card: bool,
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

/// Pure ADR-0198 증보 3 D8 classifier for legacy agent rows.
///
/// Mirrors the exact SQL predicate in migration `draft_203_agent_classification.sql`.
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
        let co_managing_owner = e.owner_human_id.filter(|_| e.owner_is_workspace_human);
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

/// Summary returned by [`migrate_workspace_agent_classifications_in_tx`].
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkspaceClassificationMigrationReport {
    pub scanned_pending_rows: usize,
    pub rows_updated: usize,
    pub classified_personal: usize,
    pub classified_team: usize,
    pub held_pending: usize,
    pub pending_reasons_updated: usize,
}

/// Idempotent, tenant-scoped migration for one workspace's `pending` agent rows.
///
/// Runs inside the caller's tenant transaction (`SET LOCAL app.workspace_id`,
/// `momo_app` NOBYPASSRLS). Never touches already-classified rows, never alters
/// member/connection/message/DM/work-item IDs, and never updates a pending row
/// whose reason is already identical — so a second run reports `rows_updated == 0`.
pub async fn migrate_workspace_agent_classifications_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<WorkspaceClassificationMigrationReport, DbError> {
    let rows = sqlx::query(
        "SELECT
            a.member_id,
            a.workspace_id,
            a.invocation_scope,
            a.subscription_harness,
            a.personal_agent,
            a.uses_owner_key,
            (a.subscription_retired_at IS NOT NULL) AS subscription_retired,
            a.owner_human_id,
            (
              a.owner_human_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM member om
                 WHERE om.workspace_id = a.workspace_id
                   AND om.id = a.owner_human_id
                   AND om.kind = 'human'
              )
            ) AS owner_is_workspace_human,
            a.registered_by_member_id,
            (
              a.registered_by_member_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM workspace_membership wm
                 WHERE wm.workspace_id = a.workspace_id
                   AND wm.member_id = a.registered_by_member_id
                   AND wm.role IN ('owner', 'admin')
              )
            ) AS registered_by_is_admin,
            COALESCE(a.config->>'execution_mode', '') AS execution_mode,
            COALESCE(a.config->'team_ai' = 'true'::jsonb, false) AS is_team_ai,
            a.base_url,
            a.classification_pending_reason AS current_pending_reason,
            EXISTS (
              SELECT 1 FROM agent_provider_pin p
               WHERE p.workspace_id = a.workspace_id
                 AND p.agent_member_id = a.member_id
                 AND p.kind = 'operator_env'
            ) AS has_operator_env_pin,
            EXISTS (
              SELECT 1 FROM agent_provider_pin p
               WHERE p.workspace_id = a.workspace_id
                 AND p.agent_member_id = a.member_id
                 AND p.kind = 'team_link'
            ) AS has_team_link_pin,
            EXISTS (
              SELECT 1 FROM agent_card_registration acr
               WHERE acr.workspace_id = a.workspace_id
                 AND acr.agent_member_id = a.member_id
                 AND acr.status = 'confirmed'
            ) AS has_confirmed_card,
            (
              a.owner_human_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM personal_provider_link ppl
                 WHERE ppl.workspace_id = a.workspace_id
                   AND ppl.owner_member_id = a.owner_human_id
              )
            ) AS has_matching_personal_key_for_owner,
            EXISTS (
              SELECT 1 FROM audit_log al
               WHERE al.workspace_id = a.workspace_id
                 AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
                 AND al.action = 'agent.created'
                 AND al.detail ? 'personal_link_id'
                 AND COALESCE(al.detail->>'personal_link_id', '') <> ''
                 AND NOT EXISTS (
                   SELECT 1 FROM personal_provider_link ppl
                    WHERE ppl.workspace_id = a.workspace_id
                      AND ppl.id::text = al.detail->>'personal_link_id'
                      AND ppl.owner_member_id = a.owner_human_id
                 )
            ) AS has_mismatched_recorded_personal_link,
            (
              SELECT count(*) FROM hosted_agent_connection hc
               WHERE hc.workspace_id = a.workspace_id
                 AND hc.agent_member_id = a.member_id
            ) AS hosted_connection_count,
            COALESCE((
              SELECT EXISTS (
                SELECT 1 FROM workspace_membership wm
                 WHERE wm.workspace_id = a.workspace_id
                   AND wm.member_id = hc.created_by
                   AND wm.role IN ('owner', 'admin')
              )
                FROM hosted_agent_connection hc
               WHERE hc.workspace_id = a.workspace_id
                 AND hc.agent_member_id = a.member_id
               ORDER BY hc.created_at ASC, hc.id ASC
               LIMIT 1
            ), false) AS earliest_hosted_creator_is_admin,
            (
              a.owner_human_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM hosted_agent_connection hc
                 WHERE hc.workspace_id = a.workspace_id
                   AND hc.agent_member_id = a.member_id
                   AND hc.created_by IS DISTINCT FROM a.owner_human_id
              )
            ) AS any_hosted_created_by_non_owner,
            (
              a.owner_human_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM hosted_agent_connection hc
                 WHERE hc.workspace_id = a.workspace_id
                   AND hc.agent_member_id = a.member_id
                   AND hc.confirmed_by IS NOT NULL
                   AND hc.confirmed_by IS DISTINCT FROM a.owner_human_id
              )
            ) AS any_hosted_confirmed_by_non_owner,
            (
              a.owner_human_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM audit_log al
                 WHERE al.workspace_id = a.workspace_id
                   AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
                   AND al.action IN (
                     'personal_agent.enabled',
                     'personal_agent.converted',
                     'subscription_agent.registered',
                     'hosted_agent.connection.created',
                     'agent.created'
                   )
                   AND al.actor_member_id = a.owner_human_id
              )
            ) AS has_self_personal_audit,
            (
              a.owner_human_id IS NOT NULL
              AND EXISTS (
                SELECT 1 FROM audit_log al
                 WHERE al.workspace_id = a.workspace_id
                   AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
                   AND al.action IN (
                     'personal_agent.enabled',
                     'personal_agent.converted',
                     'subscription_agent.registered',
                     'hosted_agent.connection.created',
                     'agent.created'
                   )
                   AND al.actor_member_id IS NOT NULL
                   AND al.actor_member_id IS DISTINCT FROM a.owner_human_id
              )
            ) AS has_proxy_registration_audit,
            EXISTS (
              SELECT 1 FROM audit_log al
                JOIN workspace_membership wm
                  ON wm.workspace_id = a.workspace_id
                 AND wm.member_id = al.actor_member_id
                 AND wm.role IN ('owner', 'admin')
               WHERE al.workspace_id = a.workspace_id
                 AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
                 AND al.action = 'agent.created'
                 AND COALESCE(al.detail->>'brain', '') <> 'owner_key'
                 AND COALESCE(al.detail->>'classification', '') <> 'personal'
            ) AS has_admin_team_create_audit,
            EXISTS (
              SELECT 1 FROM audit_log al
               WHERE al.workspace_id = a.workspace_id
                 AND (al.subject_member_id = a.member_id OR al.target_id = a.member_id)
                 AND al.action = 'agent.created'
                 AND al.actor_member_id IS NOT NULL
                 AND NOT EXISTS (
                   SELECT 1 FROM workspace_membership wm
                    WHERE wm.workspace_id = a.workspace_id
                      AND wm.member_id = al.actor_member_id
                      AND wm.role IN ('owner', 'admin')
                 )
            ) AS has_non_admin_create_audit
          FROM agent a
         WHERE a.workspace_id = $1
           AND a.classification_status = 'pending'
         ORDER BY a.member_id
           FOR UPDATE OF a",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;

    let mut report = WorkspaceClassificationMigrationReport {
        scanned_pending_rows: rows.len(),
        ..Default::default()
    };

    for row in &rows {
        let current_pending_reason: Option<String> = row.try_get("current_pending_reason")?;
        let evidence = LegacyAgentEvidence {
            member_id: row.try_get("member_id")?,
            workspace_id: row.try_get("workspace_id")?,
            invocation_scope: row.try_get("invocation_scope")?,
            subscription_harness: row.try_get("subscription_harness")?,
            personal_agent: row.try_get("personal_agent")?,
            uses_owner_key: row.try_get("uses_owner_key")?,
            subscription_retired: row.try_get("subscription_retired")?,
            owner_human_id: row.try_get("owner_human_id")?,
            owner_is_workspace_human: row.try_get("owner_is_workspace_human")?,
            registered_by_member_id: row.try_get("registered_by_member_id")?,
            registered_by_is_admin: row.try_get("registered_by_is_admin")?,
            execution_mode: row.try_get("execution_mode")?,
            is_team_ai: row.try_get("is_team_ai")?,
            base_url: row.try_get("base_url")?,
            has_operator_env_pin: row.try_get("has_operator_env_pin")?,
            has_team_link_pin: row.try_get("has_team_link_pin")?,
            has_confirmed_card: row.try_get("has_confirmed_card")?,
            has_matching_personal_key_for_owner: row
                .try_get("has_matching_personal_key_for_owner")?,
            has_mismatched_recorded_personal_link: row
                .try_get("has_mismatched_recorded_personal_link")?,
            hosted_connection_count: row.try_get("hosted_connection_count")?,
            earliest_hosted_creator_is_admin: row.try_get("earliest_hosted_creator_is_admin")?,
            any_hosted_created_by_non_owner: row.try_get("any_hosted_created_by_non_owner")?,
            any_hosted_confirmed_by_non_owner: row.try_get("any_hosted_confirmed_by_non_owner")?,
            has_self_personal_audit: row.try_get("has_self_personal_audit")?,
            has_proxy_registration_audit: row.try_get("has_proxy_registration_audit")?,
            has_admin_team_create_audit: row.try_get("has_admin_team_create_audit")?,
            has_non_admin_create_audit: row.try_get("has_non_admin_create_audit")?,
        };

        match classify_legacy_agent_row(&evidence) {
            LegacyClassificationDecision::Classified {
                classification,
                source,
                co_managing_owner_id,
            } => {
                let updated = sqlx::query(
                    "UPDATE agent
                        SET classification = $3,
                            classification_status = 'classified',
                            classification_source = $4,
                            classification_pending_reason = NULL,
                            co_managing_owner_id = $5,
                            classified_at = now()
                      WHERE workspace_id = $1
                        AND member_id = $2
                        AND classification_status = 'pending'",
                )
                .bind(workspace_id)
                .bind(evidence.member_id)
                .bind(classification.as_str())
                .bind(source.as_str())
                .bind(co_managing_owner_id)
                .execute(&mut *conn)
                .await?;
                if updated.rows_affected() == 1 {
                    report.rows_updated += 1;
                    match classification {
                        AgentClassification::Personal => report.classified_personal += 1,
                        AgentClassification::Team => report.classified_team += 1,
                    }
                }
            }
            LegacyClassificationDecision::Pending { reason } => {
                report.held_pending += 1;
                if current_pending_reason.as_deref() != Some(reason.as_str()) {
                    let updated = sqlx::query(
                        "UPDATE agent
                            SET classification_pending_reason = $3
                          WHERE workspace_id = $1
                            AND member_id = $2
                            AND classification_status = 'pending'
                            AND classification_pending_reason IS DISTINCT FROM $3",
                    )
                    .bind(workspace_id)
                    .bind(evidence.member_id)
                    .bind(reason.as_str())
                    .execute(&mut *conn)
                    .await?;
                    if updated.rows_affected() == 1 {
                        report.rows_updated += 1;
                        report.pending_reasons_updated += 1;
                    }
                }
            }
        }
    }

    Ok(report)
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
    fn registration_authorization_enforces_r01_and_r02_matrix() {
        let admin = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let guest = Uuid::from_u128(3);
        let other = Uuid::from_u128(4);

        // Workspace admin registering for self -> Personal.
        let admin_self = authorize_agent_registration(
            Some(RegistrationCallerRole::Admin),
            admin,
            AgentClassification::Personal,
            None,
        )
        .expect("admin self personal");
        assert_eq!(admin_self.owner_human_id, admin);
        assert_eq!(
            admin_self.metadata.classification,
            AgentClassification::Personal
        );
        assert_eq!(admin_self.metadata.co_managing_owner_id, None);

        // Workspace admin registering for team -> Team (with optional designated owner).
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

        // Non-guest member registering for self -> Personal.
        let member_self = authorize_agent_registration(
            Some(RegistrationCallerRole::Member),
            member,
            AgentClassification::Personal,
            Some(member),
        )
        .expect("member self personal");
        assert_eq!(member_self.owner_human_id, member);
        assert_eq!(
            member_self.metadata.classification,
            AgentClassification::Personal
        );

        // Negative controls:
        // 1. Guest personal registration -> refused.
        assert_eq!(
            authorize_agent_registration(
                Some(RegistrationCallerRole::Guest),
                guest,
                AgentClassification::Personal,
                None,
            ),
            Err(RegistrationRefusal::NonGuestMemberRequired)
        );
        // 2. Workspace admin registering personal agent for another member -> refused.
        assert_eq!(
            authorize_agent_registration(
                Some(RegistrationCallerRole::Admin),
                admin,
                AgentClassification::Personal,
                Some(other),
            ),
            Err(RegistrationRefusal::ProxyPersonalRegistrationForbidden)
        );
        assert_eq!(
            authorize_agent_registration(
                Some(RegistrationCallerRole::Owner),
                admin,
                AgentClassification::Personal,
                Some(other),
            ),
            Err(RegistrationRefusal::ProxyPersonalRegistrationForbidden)
        );
        // 3. Non-admin member or guest registering team agent -> refused.
        assert_eq!(
            authorize_agent_registration(
                Some(RegistrationCallerRole::Member),
                member,
                AgentClassification::Team,
                None,
            ),
            Err(RegistrationRefusal::WorkspaceAdminRequired)
        );
        assert_eq!(
            authorize_agent_registration(
                Some(RegistrationCallerRole::Guest),
                guest,
                AgentClassification::Team,
                None,
            ),
            Err(RegistrationRefusal::WorkspaceAdminRequired)
        );
        // 4. Non-member -> refused for both.
        assert_eq!(
            authorize_agent_registration(None, other, AgentClassification::Personal, None),
            Err(RegistrationRefusal::NonGuestMemberRequired)
        );
        assert_eq!(
            authorize_agent_registration(None, other, AgentClassification::Team, None),
            Err(RegistrationRefusal::WorkspaceAdminRequired)
        );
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
}
