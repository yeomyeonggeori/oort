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
//! 1. Existing workspaces start undecided. Only an explicit grant or an enabled
//!    workspace default within the server allow-list permits reading (ADR-0196 MG2).
//! 2. **One verdict, in SQL.** `public.mem_agent_memory_verdict` (migration 324,
//!    #8222, ADR-0196 증보 2026-12-23 MG9) answers "may this agent read team
//!    memory" for serving, the tool and Agent Port gates, these routes and the
//!    previews. This module never decides it again: [`agent_memory_verdict_in_tx`]
//!    asks the function. The grant row is read here only on the write paths.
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
//!    resuming (`opted_out = false`) undoes only the owner's own turning off and
//!    is refused while a workspace admin has turned the agent off (#8222,
//!    ADR-0196 MG2). Whether the agent then reads is the verdict's answer.
//! 5. **Idempotent writes and zero memory content.** Duplicate same-state
//!    requests produce zero DB mutations and zero audit rows. Neither queries
//!    nor responses nor audit payloads ever touch `mem_*` tables or carry
//!    memory titles, bodies, or counts.
//! 6. **Lock order.** Granting or turning off one agent takes the workspace default
//!    row (`FOR SHARE`) before the agent row, so it lands on one side of a
//!    concurrent "turn every agent off" (`FOR UPDATE` on that row, MG9).

use chrono::{DateTime, Utc};
use momo_db::DbError;
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::{
    parse_stored_classification, resolve_agent_axes, AgentAuthLocation, AgentAxisInput,
    AgentClassification, AgentClassificationStatus, AgentExecutionPlace, AgentInvocationScope,
    MemberQualificationFacts, RegistrationCallerRole,
};
use crate::mention::resolve_agent_model;
use crate::provisioning::ModelSource;
use crate::subscription::SubscriptionHarness;
use crate::team_key_models::{load_team_key_models_in_tx, TeamKeyModels, ANSWERS_ON_TEAM_KEYS_SQL};
use crate::teammate_call::TEAMMATES_OPEN_SQL;

/// Audit action when a workspace admin grants team memory reading to an agent (R55).
pub const AUDIT_AGENT_TEAM_MEMORY_GRANTED: &str = "memory.agent_grant.granted";
/// Audit action when a workspace admin revokes team memory reading from an agent (R55).
pub const AUDIT_AGENT_TEAM_MEMORY_REVOKED: &str = "memory.agent_grant.revoked";
/// Audit action when the agent's owner turns off team memory reading (R56).
pub const AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT: &str = "memory.agent_grant.owner_opted_out";
/// Audit action when the agent's owner resumes team memory reading under a live admin grant (R56).
pub const AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED: &str = "memory.agent_grant.owner_resumed";
/// Audit action when a workspace admin toggles teammate-invoked team-memory delivery to an owner's device (#7788).
pub const AUDIT_AGENT_TEAM_MEMORY_TEAMMATE_DEVICE_DELIVERY: &str =
    "memory.agent_grant.teammate_device_delivery_updated";
/// Versioned audit `detail.schema` for all four grant/opt-out events (no memory content).
pub const AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT: &str = "momo.memory.agent_grant.v1";

/// Closed 409 error code when an agent owner attempts to resume team memory reading while a workspace
/// administrator has turned the agent off, or when teammate device delivery is asked for without a
/// live administrator grant (ADR-0229 R56 · #8222).
pub const CODE_TEAM_MEMORY_ADMIN_GRANT_REQUIRED: &str = "team_memory_admin_grant_required";
/// Closed 409 error code when separate teammate device delivery is requested on an agent that does
/// not run on the owner's device (`local_machine`, ADR-0228 로5 · #7788).
pub const CODE_TEAM_MEMORY_DEVICE_DELIVERY_NOT_LOCAL_MACHINE: &str =
    "team_memory_device_delivery_not_local_machine";

/// Admin notification kind: first-time rollout notice per workspace when
/// per-agent team memory gating is active (#7381, ADR-0196 증보 「배포 날의 자동 싣기」).
pub const TEAM_MEMORY_NOTIF_KIND_ROLLOUT: &str = "agent_default_ask";
/// Admin notification kind: a granted personal agent's owner turned on
/// teammate calling (#7381, ADR-0196 증보 「허용 뒤 팀원 호출을 켬」).
pub const TEAM_MEMORY_NOTIF_KIND_TEAMMATE_CALL: &str = "teammate_call_enabled";
/// Deterministic dedup key for the one-time rollout notice per admin.
pub const TEAM_MEMORY_ROLLOUT_DEDUP_KEY: &str = "agent_default_ask_v1";
/// Thin realtime event emitted on the recipient admin's personal channel
/// (`user:read-state#<ADMIN>`). Carries IDs and kind only — zero memory content.
pub const TEAM_MEMORY_ADMIN_NOTIFIED_EVENT: &str = "memory.agent_grant.admin_notified";

/// Closed four-state status of an agent's team-memory read grant (#7381 AC1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryGrantState {
    /// Never granted by a workspace administrator (default off).
    NotGranted,
    /// Workspace admin grant is live and owner has not opted out.
    Granted,
    /// Workspace admin revoked a previous grant.
    Revoked,
    /// The agent's owner turned off team memory reading.
    OwnerOptedOut,
}

impl TeamMemoryGrantState {
    pub const ALL: [Self; 4] = [
        Self::NotGranted,
        Self::Granted,
        Self::Revoked,
        Self::OwnerOptedOut,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::NotGranted => "not_granted",
            Self::Granted => "granted",
            Self::Revoked => "revoked",
            Self::OwnerOptedOut => "owner_opted_out",
        }
    }
}

/// Derive the closed four-state grant status from a stored grant row (#7381 AC1).
pub fn resolve_grant_state(grant: Option<&AgentTeamMemoryGrant>) -> TeamMemoryGrantState {
    let Some(grant) = grant else {
        return TeamMemoryGrantState::NotGranted;
    };
    if grant.is_admin_grant_live() {
        if grant.owner_opted_out {
            TeamMemoryGrantState::OwnerOptedOut
        } else {
            TeamMemoryGrantState::Granted
        }
    } else if grant.revoked_at.is_some() {
        TeamMemoryGrantState::Revoked
    } else if grant.owner_opted_out {
        TeamMemoryGrantState::OwnerOptedOut
    } else {
        TeamMemoryGrantState::NotGranted
    }
}

/// Closed owner-class of the model license / credential paying for an agent
/// (#7381 AC1, ADR-0228 D1 · D3). Never exposes secrets or key values.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelLicenseOwner {
    /// Agent owner's personal key, local subscription, or personal external connection.
    Owner,
    /// Workspace team key, team credit, or co-hosted team Hermes.
    Team,
    /// External runtime authenticating with its own provider credentials (team external connection).
    ExternalRuntime,
}

impl ModelLicenseOwner {
    pub const ALL: [Self; 3] = [Self::Owner, Self::Team, Self::ExternalRuntime];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Owner => "owner",
            Self::Team => "team",
            Self::ExternalRuntime => "external_runtime",
        }
    }
}

/// Derive model license owner strictly from stored agent columns and auth location
/// (#7381 AC1, ADR-0228 D1 · D3).
pub fn resolve_model_license_owner(
    uses_owner_key: bool,
    personal_agent: bool,
    has_subscription_harness: bool,
    has_personal_external_owner: bool,
    auth_location: AgentAuthLocation,
) -> ModelLicenseOwner {
    if uses_owner_key || personal_agent || has_subscription_harness || has_personal_external_owner {
        ModelLicenseOwner::Owner
    } else if auth_location == AgentAuthLocation::ExternalProvider {
        ModelLicenseOwner::ExternalRuntime
    } else {
        ModelLicenseOwner::Team
    }
}

/// Non-model placeholder strings stored in `agent.model` for external connections,
/// local personal aliases, co-hosted Hermes virtual alias, and team helper rows.
/// Never emitted as a verified model name on the team-memory grant surface (#7428).
pub const PLACEHOLDER_MODEL_NAMES: [&str; 3] = ["hosted-agent", "hermes-agent", "team-ai-default"];

/// Returns `true` when `raw` is empty/whitespace or one of the closed placeholder
/// model strings (case-insensitive).
pub fn is_placeholder_model_name(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.is_empty()
        || PLACEHOLDER_MODEL_NAMES
            .iter()
            .any(|placeholder| trimmed.eq_ignore_ascii_case(placeholder))
}

/// Closed reason why the server cannot report a verified model name on the
/// team-memory grant surface (#7428, ADR-0196 불변식 4 · ADR-0229 R04).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryModelUnknownReason {
    /// Same-server Hermes without a pinned `(model_provider, model_id)` pair.
    HermesDefault,
    /// Agent follows the workspace/instance team default AI (`model_source = 'instance_default'`
    /// with no applied profile `model_pref`).
    TeamDefaultAi,
    /// Server-side personal (or pending-classification) agent viewed by a non-owner (R04).
    OwnerOnly,
    /// Agent runs on the owner's local machine (`local_machine`).
    LocalMachine,
    /// Agent runs behind an external connection (Agent Port or confirmed card).
    ExternalRuntime,
    /// Fallback when a server-side candidate carries only a placeholder or blank model string.
    Unknown,
}

impl TeamMemoryModelUnknownReason {
    pub const ALL: [Self; 6] = [
        Self::HermesDefault,
        Self::TeamDefaultAi,
        Self::OwnerOnly,
        Self::LocalMachine,
        Self::ExternalRuntime,
        Self::Unknown,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::HermesDefault => "hermes_default",
            Self::TeamDefaultAi => "team_default_ai",
            Self::OwnerOnly => "owner_only",
            Self::LocalMachine => "local_machine",
            Self::ExternalRuntime => "external_runtime",
            Self::Unknown => "unknown",
        }
    }
}

/// Verified model disclosure on the team-memory grant surface (#7428):
/// strictly either a verified model name (`Known`) or a closed unknown reason
/// (`Unknown`), never both and never neither.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum TeamMemoryGrantModel {
    Known(String),
    Unknown(TeamMemoryModelUnknownReason),
}

impl TeamMemoryGrantModel {
    /// Single placeholder / blank filter chokepoint. Every known candidate passes
    /// through here so no placeholder string can leave as a model name.
    pub fn sanitized(&self) -> Self {
        match self {
            Self::Known(raw) => {
                let trimmed = raw.trim();
                if is_placeholder_model_name(trimmed) {
                    Self::Unknown(TeamMemoryModelUnknownReason::Unknown)
                } else {
                    Self::Known(trimmed.to_string())
                }
            }
            Self::Unknown(reason) => Self::Unknown(*reason),
        }
    }

    /// Convert to the explicit wire pair `(modelName, modelUnknownReason)` where
    /// strictly one side is `Some(_)` and the other is `None` (serialized as `null`).
    pub fn to_wire_fields(&self) -> (Option<String>, Option<&'static str>) {
        match self.sanitized() {
            Self::Known(name) => (Some(name), None),
            Self::Unknown(reason) => (None, Some(reason.as_str())),
        }
    }
}

/// Disclosure switches for ADR-0229 증보 2026-12-15 (#7461 · #7462, D-2 · D-3).
/// Closing either switch reverts that single exception to #7428's closed reason
/// (`owner_only` / `team_default_ai`) while preserving wire fields and grants.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TeamMemoryGrantModelPolicy {
    /// D-2: allow a same-workspace active human admin on R55 to view the verified
    /// model name of a server-side personal (or pending-classification) agent.
    pub open_personal_for_admin: bool,
    /// D-3: allow a same-workspace active human admin (R55, or admin-owner R56)
    /// to resolve `model_source = 'instance_default'` through the restricted
    /// single-column definer function.
    pub open_team_default_for_admin: bool,
}

impl TeamMemoryGrantModelPolicy {
    /// Accepted 2026-12-15 policy (#7461 · #7462): both D-2 and D-3 are open.
    pub const CURRENT: Self = Self {
        open_personal_for_admin: true,
        open_team_default_for_admin: true,
    };

    /// Pre-#7462 closed policy (#7428): both exceptions closed (`owner_only` / `team_default_ai`).
    pub const CLOSED: Self = Self {
        open_personal_for_admin: false,
        open_team_default_for_admin: false,
    };
}

/// Inputs to [`resolve_team_memory_grant_model`] and
/// [`resolve_team_memory_grant_model_with_policy`].
#[derive(Debug, Clone, Copy)]
pub struct TeamMemoryGrantModelInput<'a> {
    pub execution_place: AgentExecutionPlace,
    pub classification_status: AgentClassificationStatus,
    pub classification: Option<AgentClassification>,
    pub viewer_is_owner: bool,
    pub viewer_is_workspace_admin: bool,
    pub base_model: &'a str,
    pub base_model_source: ModelSource,
    pub model_pref: Option<&'a str>,
    pub workspace_settings: &'a Value,
    pub team_key_models: Option<&'a TeamKeyModels>,
    pub hermes_pin_model_provider: Option<&'a str>,
    pub hermes_pin_model_id: Option<&'a str>,
    /// Single `model_id` column returned by the restricted definer function
    /// (loaded only for active human workspace admins when D-3 is open; always
    /// `None` for non-admin owners or when no row/model is configured).
    pub team_default_ai_model_id: Option<&'a str>,
}

/// Resolve the verified model name (or closed unknown reason) for one agent row
/// on the team-memory grant surface under [`TeamMemoryGrantModelPolicy::CURRENT`]
/// (#7428 · #7462, ADR-0196 불변식 4 · ADR-0229 D-2 · D-3).
pub fn resolve_team_memory_grant_model(
    input: &TeamMemoryGrantModelInput<'_>,
) -> TeamMemoryGrantModel {
    resolve_team_memory_grant_model_with_policy(input, TeamMemoryGrantModelPolicy::CURRENT)
}

/// Resolve the verified model name (or closed unknown reason) for one agent row
/// under an explicit [`TeamMemoryGrantModelPolicy`] (used by production via
/// [`TeamMemoryGrantModelPolicy::CURRENT`] and rollback verification via
/// [`TeamMemoryGrantModelPolicy::CLOSED`]).
///
/// * Never enables operator RLS flags and never queries operator tables directly.
/// * Never queries co-hosted Hermes over HTTP.
/// * Never uses self-reported usage or run-event model names.
/// * Delegates shared/dedicated runner model selection directly to
///   [`crate::mention::resolve_agent_model`] (same logic as execution time), so
///   an applied profile `model_pref` is never replaced by the team default AI.
/// * Filters placeholder/blank strings in one central step at the end.
pub fn resolve_team_memory_grant_model_with_policy(
    input: &TeamMemoryGrantModelInput<'_>,
    policy: TeamMemoryGrantModelPolicy,
) -> TeamMemoryGrantModel {
    let raw = match input.execution_place {
        // Case 6: runs on the owner's local machine.
        AgentExecutionPlace::LocalMachine => {
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::LocalMachine)
        }
        // Case 7: external connection (approved Agent Port or confirmed card).
        AgentExecutionPlace::ExternalConnection => {
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::ExternalRuntime)
        }
        AgentExecutionPlace::SameServer
        | AgentExecutionPlace::SharedRunner
        | AgentExecutionPlace::DedicatedRunner => {
            // Case 5 / D-2 (R04 · R55 · R56): server-side personal or pending
            // agent is visible to its owner, and (while D-2 is open) to a
            // same-workspace active human admin on R55. When D-2 is closed (or
            // for any viewer who is neither), fail closed to `OwnerOnly` before
            // inspecting any model or default-source configuration.
            let is_team_classified = input.classification_status
                == AgentClassificationStatus::Classified
                && input.classification == Some(AgentClassification::Team);
            let can_view_personal_model = input.viewer_is_owner
                || (policy.open_personal_for_admin && input.viewer_is_workspace_admin);
            if !is_team_classified && !can_view_personal_model {
                TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly)
            } else if input.execution_place == AgentExecutionPlace::SameServer {
                // Case 2 / Case 3: co-hosted Hermes only honors an explicit
                // `(model_provider, model_id)` pair pinned on `agent_provider_pin`.
                let provider = input
                    .hermes_pin_model_provider
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                let model_id = input
                    .hermes_pin_model_id
                    .map(str::trim)
                    .filter(|value| !value.is_empty());
                match (provider, model_id) {
                    (Some(_), Some(model_id)) => TeamMemoryGrantModel::Known(model_id.to_string()),
                    _ => TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::HermesDefault),
                }
            } else {
                // Case 1 / Case 4 / D-3: shared or dedicated runner delegates to
                // the exact execution-time resolver (`resolve_agent_model`).
                // An applied profile `model_pref` yields `ModelSource::Agent`,
                // so it is never overwritten by the team default AI.
                let resolved = resolve_agent_model(
                    input.base_model,
                    input.base_model_source,
                    input.model_pref,
                    input.workspace_settings,
                    input.team_key_models,
                    None,
                )
                .expect("resolve_agent_model with requested_model=None is infallible");
                match resolved.model_source {
                    ModelSource::InstanceDefault => {
                        if policy.open_team_default_for_admin && input.viewer_is_workspace_admin {
                            match input
                                .team_default_ai_model_id
                                .map(str::trim)
                                .filter(|value| !value.is_empty())
                            {
                                Some(model_id) => TeamMemoryGrantModel::Known(model_id.to_string()),
                                None => TeamMemoryGrantModel::Unknown(
                                    TeamMemoryModelUnknownReason::TeamDefaultAi,
                                ),
                            }
                        } else {
                            TeamMemoryGrantModel::Unknown(
                                TeamMemoryModelUnknownReason::TeamDefaultAi,
                            )
                        }
                    }
                    ModelSource::Agent => TeamMemoryGrantModel::Known(resolved.model),
                }
            }
        }
    };

    raw.sanitized()
}

/// Closed summary of who can currently invoke an agent (#7381 AC1):
/// `owner_only` (주인만) or `teammates` (팀원도).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryCallableBy {
    OwnerOnly,
    Teammates,
}

impl TeamMemoryCallableBy {
    pub const ALL: [Self; 2] = [Self::OwnerOnly, Self::Teammates];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::OwnerOnly => "owner_only",
            Self::Teammates => "teammates",
        }
    }
}

/// Resolve who can currently invoke an agent across all execution places,
/// including personal external connections whose per-channel values live in
/// `hosted_channel_call_policy` / `approved_dm_channel_ids` (#7381 AC1).
pub fn resolve_callable_by(
    invocation_scope: AgentInvocationScope,
    has_connector_owner: bool,
    has_personal_external_owner: bool,
    personal_external_teammates_open: bool,
) -> TeamMemoryCallableBy {
    if has_connector_owner {
        return TeamMemoryCallableBy::OwnerOnly;
    }
    if has_personal_external_owner {
        return if personal_external_teammates_open {
            TeamMemoryCallableBy::Teammates
        } else {
            TeamMemoryCallableBy::OwnerOnly
        };
    }
    match invocation_scope {
        AgentInvocationScope::OwnerOnly => TeamMemoryCallableBy::OwnerOnly,
        AgentInvocationScope::Workspace => TeamMemoryCallableBy::Teammates,
    }
}

/// Live execution-site / connection / device / model fingerprint of an agent (#7788 · R57).
///
/// Mirrors the exact SQL predicate in `agent_team_memory_grant_guard`,
/// `mem_run_team_memory_ok`, `mem_run_read_tools_gate`, and `mem_agent_port_gate`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveExecutionSiteBinding {
    pub execution_place: String,
    pub connection_id: Option<Uuid>,
    pub device_id: Option<String>,
    pub model_fingerprint: String,
    pub is_local_personal: bool,
}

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
    pub approved_execution_place: Option<String>,
    pub approved_connection_id: Option<Uuid>,
    pub approved_device_id: Option<String>,
    pub approved_model_fingerprint: Option<String>,
    pub teammate_device_delivery_allowed: bool,
    pub teammate_device_delivery_by: Option<Uuid>,
    pub teammate_device_delivery_at: Option<DateTime<Utc>>,
    pub teammate_device_delivery_device_id: Option<String>,
    pub teammate_device_delivery_model: Option<String>,
    pub teammate_device_delivery_connection_id: Option<Uuid>,
}

impl AgentTeamMemoryGrant {
    /// Returns `true` only when a workspace administrator grant is recorded and
    /// has not been revoked.
    pub fn is_admin_grant_live(&self) -> bool {
        self.granted_at.is_some()
            && self.granted_by_member_id.is_some()
            && self.revoked_at.is_none()
    }

    /// Returns `true` when the stored off-server site / connection / device / model binding still
    /// matches `live` (ADR-0196:262 · R57). Server-side execution keeps its existing grant.
    pub fn off_server_binding_matches(&self, live: &LiveExecutionSiteBinding) -> bool {
        if live.execution_place == "server" {
            return true;
        }
        self.approved_execution_place.as_deref() == Some(live.execution_place.as_str())
            && self.approved_connection_id == live.connection_id
            && self.approved_device_id == live.device_id
            && self.approved_model_fingerprint.as_deref() == Some(live.model_fingerprint.as_str())
    }
}

/// Why `public.mem_agent_memory_verdict` answered what it did (#8222, ADR-0196 MG2). The six steps of
/// the ADR, first match wins; the two refusals inside step 4 keep today's off-server conditions apart.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AgentMemoryVerdictReason {
    /// ADR-0196 #8097 excludes dedicated identities before the six steps.
    DedicatedCometto,
    /// MG4 blocks the workspace default until source filtering is available.
    ConfidentialChannel,
    /// Step 1 — no such agent in this workspace.
    AgentNotFound,
    /// Step 1 — the agent is not active.
    AgentInactive,
    /// Step 2 — its owner turned it off.
    OwnerOff,
    /// Step 3 — an administrator turned this agent off, granted before or not.
    AdminOff,
    /// Step 4 — an administrator granted it, after the last "turn every agent off".
    DirectGrant,
    /// Step 4 — granted, but it now runs off the server somewhere the administrator did not see.
    GrantSiteChanged,
    /// Step 4 — granted, but this teammate's call would go to the owner's device.
    TeammateCallNotGranted,
    /// Step 5 — the workspace default reaches this team agent.
    WorkspaceDefault,
    /// Step 5 — the default reaches this personal agent, for work its owner asked for only.
    WorkspaceDefaultOwnerCalls,
    /// Step 6 — nothing says yes; an administrator has to grant it.
    NeedsGrant,
    /// A code this build does not know. Read as a refusal.
    Unknown,
}

impl AgentMemoryVerdictReason {
    pub fn from_db(code: &str) -> Self {
        match code {
            "dedicated_cometto" => Self::DedicatedCometto,
            "confidential_channel" => Self::ConfidentialChannel,
            "agent_not_found" => Self::AgentNotFound,
            "agent_inactive" => Self::AgentInactive,
            "owner_off" => Self::OwnerOff,
            "admin_off" => Self::AdminOff,
            "direct_grant" => Self::DirectGrant,
            "grant_site_changed" => Self::GrantSiteChanged,
            "teammate_call_not_granted" => Self::TeammateCallNotGranted,
            "workspace_default" => Self::WorkspaceDefault,
            "workspace_default_owner_calls" => Self::WorkspaceDefaultOwnerCalls,
            "needs_grant" => Self::NeedsGrant,
            _ => Self::Unknown,
        }
    }

    /// The administrator's one-by-one grant plays no part in this answer (steps 5 and 6): either there
    /// is none, or "turn every agent off" ended it.
    const fn without_direct_grant(self) -> bool {
        matches!(
            self,
            Self::WorkspaceDefault
                | Self::WorkspaceDefaultOwnerCalls
                | Self::NeedsGrant
                | Self::ConfidentialChannel
                | Self::DedicatedCometto
        )
    }
}

/// One answer of `public.mem_agent_memory_verdict`, asked for "anyone" (no particular caller).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentMemoryVerdict {
    pub allowed: bool,
    pub reason: AgentMemoryVerdictReason,
    /// The separate teammate-to-owner's-device permission is live on the device, model and connection
    /// of right now.
    pub teammate_device_delivery: bool,
    /// The stored row the verdict looked at, for showing who granted or turned it off and when.
    pub grant: Option<AgentTeamMemoryGrant>,
}

/// Closed reason why the single verdict denied team memory reading.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryReadDenyReason {
    /// No grant record exists for this agent in this workspace, and the default does not reach it.
    NoGrant,
    /// The target agent is not an active non-deleted agent in this workspace.
    AgentInactive,
    /// The row exists but carries no grant that counts (never granted, or ended by "turn every agent
    /// off").
    AdminGrantMissing,
    /// A workspace administrator turned this agent off.
    AdminGrantRevoked,
    /// The agent's owner has opted out of team memory reading.
    OwnerOptedOut,
    /// Granted for another off-server place, connection, device or model.
    GrantSiteChanged,
    /// The verdict answered with something this build does not know.
    Unknown,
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

impl AgentMemoryVerdict {
    fn read_verdict(&self) -> TeamMemoryReadVerdict {
        if self.allowed {
            return TeamMemoryReadVerdict::Allow;
        }
        TeamMemoryReadVerdict::Deny(match self.reason {
            AgentMemoryVerdictReason::AgentNotFound
            | AgentMemoryVerdictReason::DedicatedCometto
            | AgentMemoryVerdictReason::ConfidentialChannel => TeamMemoryReadDenyReason::NoGrant,
            AgentMemoryVerdictReason::AgentInactive => TeamMemoryReadDenyReason::AgentInactive,
            AgentMemoryVerdictReason::OwnerOff => TeamMemoryReadDenyReason::OwnerOptedOut,
            AgentMemoryVerdictReason::AdminOff => TeamMemoryReadDenyReason::AdminGrantRevoked,
            AgentMemoryVerdictReason::GrantSiteChanged => {
                TeamMemoryReadDenyReason::GrantSiteChanged
            }
            AgentMemoryVerdictReason::NeedsGrant
            | AgentMemoryVerdictReason::WorkspaceDefaultOwnerCalls => {
                if self.grant.is_none() {
                    TeamMemoryReadDenyReason::NoGrant
                } else {
                    TeamMemoryReadDenyReason::AdminGrantMissing
                }
            }
            AgentMemoryVerdictReason::DirectGrant
            | AgentMemoryVerdictReason::TeammateCallNotGranted
            | AgentMemoryVerdictReason::WorkspaceDefault
            | AgentMemoryVerdictReason::Unknown => TeamMemoryReadDenyReason::Unknown,
        })
    }

    /// The four-state status shown for the agent. An agent that reads by the workspace default shows as
    /// granted (MG9), so a client that does not know the default never shows it as off.
    fn grant_state(&self) -> TeamMemoryGrantState {
        match self.reason {
            AgentMemoryVerdictReason::WorkspaceDefault
            | AgentMemoryVerdictReason::WorkspaceDefaultOwnerCalls => TeamMemoryGrantState::Granted,
            AgentMemoryVerdictReason::NeedsGrant
            | AgentMemoryVerdictReason::ConfidentialChannel
            | AgentMemoryVerdictReason::DedicatedCometto => TeamMemoryGrantState::NotGranted,
            _ => resolve_grant_state(self.grant.as_ref()),
        }
    }
}

// ---------------------------------------------------------------------------
// R55 · R56 authorization and state transitions (pure)
// ---------------------------------------------------------------------------

/// Closed refusal reasons for R55/R56 operations.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryGrantRefusal {
    /// Dedicated identities cannot receive a direct grant (ADR-0196 #8097).
    DedicatedCometto,
    /// R55 requires an active human workspace owner/admin of the target workspace.
    WorkspaceAdminRequired,
    /// R56 requires the target agent's own active, non-deleted, non-guest human owner.
    AgentOwnerRequired,
    /// Reading one agent's team-memory status requires either R55 admin or R56 owner.
    StatusReadNotAllowed,
    /// R56 resume (`opted_out = false`) is refused while an administrator has turned the agent off, and
    /// teammate device delivery needs a live administrator grant.
    AdminGrantRequiredForOwnerResume,
    /// Separate teammate device delivery applies only to a confirmed personal `local_machine` agent.
    DeviceDeliveryRequiresLocalPersonalAgent,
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
    /// Transition to turned off by the administrator, granted before or not (1 audit).
    Revoke,
}

/// Turning off writes unless the administrator already turned this agent off: an agent nobody granted
/// may still be reading by the workspace default (#8222, ADR-0196 MG2).
fn decide_admin_turn_off(current: Option<&AgentTeamMemoryGrant>) -> AdminGrantTransition {
    if current.is_some_and(|grant| grant.revoked_at.is_some()) {
        AdminGrantTransition::NoOp
    } else {
        AdminGrantTransition::Revoke
    }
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
    } else {
        decide_admin_turn_off(current)
    }
}

/// Decide the R55/R57 admin transition against the agent's live execution site, connection,
/// device, and model binding (#7788 · ADR-0196:262). Re-approves (`Grant`) if an off-server
/// agent moved to a new site, connection, device, or model after the previous grant.
pub fn decide_admin_grant_change_for_site(
    current: Option<&AgentTeamMemoryGrant>,
    live: &LiveExecutionSiteBinding,
    allow: bool,
) -> AdminGrantTransition {
    let currently_live = current.is_some_and(AgentTeamMemoryGrant::is_admin_grant_live);
    if allow {
        if currently_live && current.is_some_and(|g| g.off_server_binding_matches(live)) {
            AdminGrantTransition::NoOp
        } else {
            AdminGrantTransition::Grant
        }
    } else {
        decide_admin_turn_off(current)
    }
}

/// Pure transition for R56 owner opt-out/resume writes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerOptOutTransition {
    /// Target state is already stored — zero DB writes, zero audit rows.
    NoOp,
    /// Transition `owner_opted_out`: `false` → `true` (1 audit).
    SetOptedOut,
    /// Transition `owner_opted_out`: `true` → `false` (1 audit).
    ClearOptedOut,
}

/// Decide the R56 owner transition from current grant state.
///
/// Turning off (`requested_opted_out = true`) is always allowed for the owner.
/// Resuming (`requested_opted_out = false`) undoes the owner's own turning off. It returns
/// [`TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume`] while an administrator has turned the
/// agent off, and, in a workspace that has not decided a default (`workspace_decided = false`), without a
/// live administrator grant, as before the default existed (ADR-0196 MG1 · MG2). Whether the agent reads
/// afterwards is the verdict's answer.
pub fn decide_owner_opt_out_change(
    current: Option<&AgentTeamMemoryGrant>,
    workspace_decided: bool,
    requested_opted_out: bool,
) -> Result<OwnerOptOutTransition, TeamMemoryGrantRefusal> {
    let currently_opted_out = current.is_some_and(|grant| grant.owner_opted_out);
    let admin_turned_off = current.is_some_and(|grant| grant.revoked_at.is_some());

    if requested_opted_out {
        if currently_opted_out {
            return Ok(OwnerOptOutTransition::NoOp);
        }
        return Ok(OwnerOptOutTransition::SetOptedOut);
    }

    let admin_grant_live = current.is_some_and(AgentTeamMemoryGrant::is_admin_grant_live);
    if admin_turned_off || !(workspace_decided || admin_grant_live) {
        return Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume);
    }
    if !currently_opted_out {
        return Ok(OwnerOptOutTransition::NoOp);
    }
    Ok(OwnerOptOutTransition::ClearOptedOut)
}

/// Pure transition for separate teammate-invoked team-memory delivery to an owner's device (#7788).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeammateDeviceDeliveryTransition {
    NoOp,
    Allow,
    Revoke,
}

/// Decide the R55/R57 teammate-device-delivery transition from current grant state.
///
/// Enabling requires a confirmed personal `local_machine` agent AND a currently live workspace
/// admin grant. Disabling (`requested_allowed = false`) is idempotent and clears any live flag.
pub fn decide_teammate_device_delivery_change(
    is_local_personal: bool,
    current: Option<&AgentTeamMemoryGrant>,
    requested_allowed: bool,
) -> Result<TeammateDeviceDeliveryTransition, TeamMemoryGrantRefusal> {
    if !is_local_personal {
        return Err(TeamMemoryGrantRefusal::DeviceDeliveryRequiresLocalPersonalAgent);
    }
    let currently_allowed = current.is_some_and(|g| g.teammate_device_delivery_allowed);
    if !requested_allowed {
        return Ok(if currently_allowed {
            TeammateDeviceDeliveryTransition::Revoke
        } else {
            TeammateDeviceDeliveryTransition::NoOp
        });
    }
    if !current.is_some_and(AgentTeamMemoryGrant::is_admin_grant_live) {
        return Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume);
    }
    Ok(if currently_allowed {
        TeammateDeviceDeliveryTransition::NoOp
    } else {
        TeammateDeviceDeliveryTransition::Allow
    })
}

/// Decide the R55/R57 teammate-device-delivery transition against the live device, model/harness,
/// and hosted connection binding (#7788 · ADR-0196:262-263). When the device, model/harness, or
/// connection changed after a prior approval, `requested_allowed = true` yields `Allow` so the
/// administrator explicitly re-approves the new target.
pub fn decide_teammate_device_delivery_change_for_site(
    live: &LiveExecutionSiteBinding,
    current: Option<&AgentTeamMemoryGrant>,
    requested_allowed: bool,
) -> Result<TeammateDeviceDeliveryTransition, TeamMemoryGrantRefusal> {
    if !live.is_local_personal {
        return Err(TeamMemoryGrantRefusal::DeviceDeliveryRequiresLocalPersonalAgent);
    }
    let currently_allowed = current.is_some_and(|g| g.teammate_device_delivery_allowed);
    if !requested_allowed {
        return Ok(if currently_allowed {
            TeammateDeviceDeliveryTransition::Revoke
        } else {
            TeammateDeviceDeliveryTransition::NoOp
        });
    }
    let Some(grant) = current.filter(|g| g.is_admin_grant_live()) else {
        return Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume);
    };
    let binding_matches = grant.teammate_device_delivery_allowed
        && grant.teammate_device_delivery_device_id == live.device_id
        && grant.teammate_device_delivery_model.as_deref() == Some(live.model_fingerprint.as_str())
        && grant.teammate_device_delivery_connection_id == live.connection_id;
    Ok(if binding_matches {
        TeammateDeviceDeliveryTransition::NoOp
    } else {
        TeammateDeviceDeliveryTransition::Allow
    })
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
    pub reason: String,
    pub default_eligible: bool,
    pub model_provider: Option<String>,
    pub agent_member_id: Uuid,
    pub handle: String,
    pub display_name: String,
    pub status: String,
    pub classification: Option<AgentClassification>,
    pub classification_status: AgentClassificationStatus,
    pub owner: Option<(Uuid, String)>,
    pub invocation_scope: AgentInvocationScope,
    pub callable_by: TeamMemoryCallableBy,
    pub execution_place: AgentExecutionPlace,
    pub auth_location: AgentAuthLocation,
    pub model_license_owner: ModelLicenseOwner,
    pub model: TeamMemoryGrantModel,
    pub grant_state: TeamMemoryGrantState,
    pub grant: Option<AgentTeamMemoryGrant>,
    pub teammate_device_delivery_effective: bool,
    pub can_read_team_memory: bool,
}

/// Audit event produced when a write actually mutated state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum TeamMemoryGrantAuditKind {
    Granted,
    Revoked,
    OwnerOptedOut,
    OwnerResumed,
    TeammateDeviceDeliveryUpdated,
}

impl TeamMemoryGrantAuditKind {
    pub const fn audit_action(self) -> &'static str {
        match self {
            Self::Granted => AUDIT_AGENT_TEAM_MEMORY_GRANTED,
            Self::Revoked => AUDIT_AGENT_TEAM_MEMORY_REVOKED,
            Self::OwnerOptedOut => AUDIT_AGENT_TEAM_MEMORY_OWNER_OPTED_OUT,
            Self::OwnerResumed => AUDIT_AGENT_TEAM_MEMORY_OWNER_RESUMED,
            Self::TeammateDeviceDeliveryUpdated => AUDIT_AGENT_TEAM_MEMORY_TEAMMATE_DEVICE_DELIVERY,
        }
    }

    pub const fn detail_action(self) -> &'static str {
        match self {
            Self::Granted => "granted",
            Self::Revoked => "revoked",
            Self::OwnerOptedOut => "owner_opted_out",
            Self::OwnerResumed => "owner_resumed",
            Self::TeammateDeviceDeliveryUpdated => "teammate_device_delivery_updated",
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
    dedicated: bool,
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
        approved_execution_place: row
            .try_get::<Option<String>, _>("g_approved_execution_place")
            .ok()
            .flatten(),
        approved_connection_id: row
            .try_get::<Option<Uuid>, _>("g_approved_connection_id")
            .ok()
            .flatten(),
        approved_device_id: row
            .try_get::<Option<String>, _>("g_approved_device_id")
            .ok()
            .flatten(),
        approved_model_fingerprint: row
            .try_get::<Option<String>, _>("g_approved_model_fingerprint")
            .ok()
            .flatten(),
        teammate_device_delivery_allowed: row
            .try_get::<Option<bool>, _>("g_teammate_device_delivery_allowed")
            .ok()
            .flatten()
            .unwrap_or(false),
        teammate_device_delivery_by: row
            .try_get::<Option<Uuid>, _>("g_teammate_device_delivery_by")
            .ok()
            .flatten(),
        teammate_device_delivery_at: row
            .try_get::<Option<DateTime<Utc>>, _>("g_teammate_device_delivery_at")
            .ok()
            .flatten(),
        teammate_device_delivery_device_id: row
            .try_get::<Option<String>, _>("g_teammate_device_delivery_device_id")
            .ok()
            .flatten(),
        teammate_device_delivery_model: row
            .try_get::<Option<String>, _>("g_teammate_device_delivery_model")
            .ok()
            .flatten(),
        teammate_device_delivery_connection_id: row
            .try_get::<Option<Uuid>, _>("g_teammate_device_delivery_connection_id")
            .ok()
            .flatten(),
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
        approved_execution_place: row.try_get("approved_execution_place")?,
        approved_connection_id: row.try_get("approved_connection_id")?,
        approved_device_id: row.try_get("approved_device_id")?,
        approved_model_fingerprint: row.try_get("approved_model_fingerprint")?,
        teammate_device_delivery_allowed: row.try_get("teammate_device_delivery_allowed")?,
        teammate_device_delivery_by: row.try_get("teammate_device_delivery_by")?,
        teammate_device_delivery_at: row.try_get("teammate_device_delivery_at")?,
        teammate_device_delivery_device_id: row.try_get("teammate_device_delivery_device_id")?,
        teammate_device_delivery_model: row.try_get("teammate_device_delivery_model")?,
        teammate_device_delivery_connection_id: row
            .try_get("teammate_device_delivery_connection_id")?,
    })
}

/// Load the live execution-site / connection / device / model binding for an agent inside a
/// tenant transaction (#7788 · R57).
pub async fn load_live_execution_site_binding_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<LiveExecutionSiteBinding>, DbError> {
    let row = sqlx::query(
        "SELECT (COALESCE(a.personal_agent, false) \
                 OR a.subscription_device_id IS NOT NULL \
                 OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host') AS is_local_machine, \
                (a.classification_status = 'classified' AND a.classification = 'personal') \
                  AS is_personal_classified, \
                CASE \
                  WHEN COALESCE(a.personal_agent, false) \
                       OR a.subscription_device_id IS NOT NULL \
                       OR COALESCE(a.config ->> 'execution_mode', '') = 'member_host' \
                  THEN COALESCE(NULLIF(pg_catalog.btrim(a.subscription_device_id), ''), 'member_host') \
                  ELSE NULL \
                END AS live_device_id, \
                COALESCE( \
                  NULLIF( \
                    pg_catalog.concat_ws( \
                      ':', \
                      NULLIF(pg_catalog.btrim(a.subscription_harness), ''), \
                      NULLIF(pg_catalog.btrim(a.model), '') \
                    ), \
                    '' \
                  ), \
                  'unknown' \
                ) AS live_model_fp, \
                (SELECT hc.id \
                   FROM hosted_agent_connection hc \
                  WHERE hc.workspace_id = a.workspace_id \
                    AND hc.agent_member_id = a.member_id \
                    AND hc.status <> 'disconnected' \
                  ORDER BY CASE WHEN hc.status = 'active' THEN 0 ELSE 1 END, \
                           hc.proved_at DESC NULLS LAST, \
                           hc.id DESC \
                  LIMIT 1) AS live_conn_id \
           FROM agent a \
          WHERE a.workspace_id = $1 AND a.member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let is_local_machine: bool = row.try_get("is_local_machine")?;
    let is_personal_classified: bool = row.try_get("is_personal_classified")?;
    let connection_id: Option<Uuid> = row.try_get("live_conn_id")?;
    let device_id: Option<String> = row.try_get("live_device_id")?;
    let model_fingerprint: String = row.try_get("live_model_fp")?;
    let execution_place = if is_local_machine {
        "local_machine"
    } else if connection_id.is_some() {
        "external_connection"
    } else {
        "server"
    }
    .to_string();
    Ok(Some(LiveExecutionSiteBinding {
        execution_place,
        connection_id,
        device_id,
        model_fingerprint,
        is_local_personal: is_local_machine && is_personal_classified,
    }))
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
        "SELECT public.agent_memory_is_dedicated(a.workspace_id,a.member_id) AS dedicated, \
                a.member_id, a.classification, a.classification_status, \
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
        dedicated: row.try_get("dedicated")?,
        agent_member_id: row.try_get("member_id")?,
        effective_owner_id,
    }))
}

/// Read the raw grant row for `(workspace_id, agent_member_id)` inside a tenant tx.
///
/// Write paths only: they decide a transition from what is stored. Whether the agent may read is
/// [`agent_memory_verdict_in_tx`]'s answer.
async fn load_team_memory_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentTeamMemoryGrant>, DbError> {
    let row = sqlx::query(
        "SELECT workspace_id, agent_member_id, granted_by_member_id, granted_at, \
                revoked_by_member_id, revoked_at, owner_opted_out, \
                owner_opted_out_by, owner_opted_out_at, \
                approved_execution_place, approved_connection_id, \
                approved_device_id, approved_model_fingerprint, \
                teammate_device_delivery_allowed, teammate_device_delivery_by, \
                teammate_device_delivery_at, teammate_device_delivery_device_id, \
                teammate_device_delivery_model, teammate_device_delivery_connection_id \
           FROM agent_team_memory_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(grant_from_table_row).transpose()
}

// ADR-0196 MG9. Lock the parent too: FOR SHARE on an absent default
// cannot serialize a first all_off with a simultaneous individual grant.
pub async fn lock_default_parent(
    conn: &mut PgConnection,
    ws: Uuid,
    exclusive: bool,
) -> Result<(), DbError> {
    let sql = if exclusive {
        "SELECT id FROM workspace WHERE id=$1 FOR NO KEY UPDATE"
    } else {
        "SELECT id FROM workspace WHERE id=$1 FOR SHARE"
    };
    sqlx::query(sql).bind(ws).fetch_one(conn).await?;
    Ok(())
}

pub async fn initialize_default_in_tx(conn: &mut PgConnection, ws: Uuid) -> Result<(), DbError> {
    sqlx::query("SELECT public.initialize_agent_memory_default($1)")
        .bind(ws)
        .execute(conn)
        .await?;
    Ok(())
}

pub async fn effective_default_in_tx(conn: &mut PgConnection, ws: Uuid) -> Result<bool, DbError> {
    Ok(sqlx::query_scalar(
        "SELECT default_on AND public.agent_memory_default_available(workspace_id)
           FROM workspace_agent_memory_default WHERE workspace_id=$1",
    )
    .bind(ws)
    .fetch_optional(conn)
    .await?
    .unwrap_or(false))
}

#[derive(Debug, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentMemoryDefault {
    pub default_on: Option<bool>,
    pub seq: i64,
    pub operator_enabled: bool,
    pub kept_off_count: i64,
    pub eligible_count: i64,
    pub set_place: Option<String>,
    pub set_by_member_id: Option<Uuid>,
    #[serde(skip)]
    can_end_grants: bool,
}

pub async fn read_default_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    enabled: bool,
    changing: bool,
) -> Result<AgentMemoryDefault, DbError> {
    lock_default_parent(conn, ws, changing).await?;
    let lock = if changing { "FOR UPDATE" } else { "FOR SHARE" };
    let current = sqlx::query(&format!(
        "SELECT default_on, seq, set_place, set_by_member_id, last_all_off_at
        FROM workspace_agent_memory_default WHERE workspace_id=$1 {lock}"
    ))
    .bind(ws)
    .fetch_optional(&mut *conn)
    .await?;
    let last_off: Option<DateTime<Utc>> = current
        .as_ref()
        .map(|r| r.try_get("last_all_off_at"))
        .transpose()?
        .flatten();
    let (kept_off_count, eligible_count, can_end_grants): (i64,i64,bool) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE off_by_choice),
                count(*) FILTER (WHERE NOT off_by_choice AND active AND eligible),
                count(*) FILTER (WHERE grant_time > COALESCE($2,'-infinity'::timestamptz)) > 0
         FROM (SELECT COALESCE((v.grant_row).owner_opted_out,false) OR (v.grant_row).revoked_at IS NOT NULL AS off_by_choice,
                      CASE WHEN (v.grant_row).revoked_at IS NULL THEN (v.grant_row).granted_at END AS grant_time, m.status='active' AS active,
                      public.mem_agent_default_reach(m.workspace_id,m.id) IS NOT NULL AS eligible
               FROM member m CROSS JOIN LATERAL public.mem_agent_memory_verdict(m.workspace_id,m.id,NULL,true,$3) v
               WHERE m.workspace_id=$1 AND m.kind='agent' AND m.deleted_at IS NULL AND m.status <> 'deleted') agents")
        .bind(ws).bind(last_off).bind(enabled).fetch_one(&mut *conn).await?;
    Ok(AgentMemoryDefault {
        default_on: current
            .as_ref()
            .map(|r| r.try_get("default_on"))
            .transpose()?,
        seq: current
            .as_ref()
            .map(|r| r.try_get("seq"))
            .transpose()?
            .unwrap_or(0),
        operator_enabled: enabled,
        kept_off_count,
        eligible_count,
        set_place: current
            .as_ref()
            .map(|r| r.try_get("set_place"))
            .transpose()?,
        set_by_member_id: current
            .as_ref()
            .map(|r| r.try_get("set_by_member_id"))
            .transpose()?
            .flatten(),
        can_end_grants: last_off.is_none() || can_end_grants,
    })
}

#[derive(Debug, Clone, Copy, serde::Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum DefaultChoice {
    AllOn,
    AllOff,
    OneByOne,
}

#[derive(Debug, Clone, Copy, serde::Deserialize, Default)]
#[serde(rename_all = "snake_case")]
pub enum DefaultPlace {
    Onboarding,
    OneTimeAsk,
    #[default]
    Settings,
}

#[derive(Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SetAgentDefault {
    pub choice: DefaultChoice,
    pub expected_seq: i64,
    #[serde(default)]
    pub set_place: DefaultPlace,
}

/// Err carries the value that won. The comparison precedes even a same-value retry.
pub async fn change_default_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    actor: Uuid,
    enabled: bool,
    request: SetAgentDefault,
) -> Result<Result<AgentMemoryDefault, AgentMemoryDefault>, DbError> {
    let mut current = read_default_in_tx(conn, ws, enabled, true).await?;
    if request.expected_seq != current.seq {
        return Ok(Err(current));
    }
    let on = request.choice == DefaultChoice::AllOn;
    let all_off = request.choice == DefaultChoice::AllOff;
    if current.default_on == Some(on) && !(all_off && current.can_end_grants) {
        return Ok(Ok(current));
    }
    let place = match request.set_place {
        DefaultPlace::OneTimeAsk => "one_time_ask",
        DefaultPlace::Onboarding => "onboarding",
        DefaultPlace::Settings => "settings",
    };
    let seq: Option<i64> = if current.seq == 0 {
        sqlx::query_scalar(
            "INSERT INTO workspace_agent_memory_default
            (workspace_id,default_on,set_by_member_id,set_place,last_all_off_at)
            VALUES ($1,$2,$3,$4,CASE WHEN $5 THEN clock_timestamp() END)
            ON CONFLICT DO NOTHING RETURNING seq",
        )
        .bind(ws)
        .bind(on)
        .bind(actor)
        .bind(place)
        .bind(all_off)
        .fetch_optional(&mut *conn)
        .await?
    } else {
        sqlx::query_scalar(
            "UPDATE workspace_agent_memory_default SET default_on=$2,
            set_by_member_id=$3,set_place=$4,seq=seq+1,
            last_all_off_at=CASE WHEN $5 THEN clock_timestamp() ELSE last_all_off_at END
            WHERE workspace_id=$1 AND seq=$6 RETURNING seq",
        )
        .bind(ws)
        .bind(on)
        .bind(actor)
        .bind(place)
        .bind(all_off)
        .bind(current.seq)
        .fetch_optional(&mut *conn)
        .await?
    };
    let Some(seq) = seq else {
        return Ok(Err(read_default_in_tx(conn, ws, enabled, true).await?));
    };
    momo_db::audit::write_audit(
        conn,
        &momo_db::audit::AuditEntry::new(ws, "memory.agent_default.changed")
            .by(actor)
            .target("workspace", ws)
            .with_schema(
                "momo.memory.agent_default.v1",
                json!({
                    "previous":current.default_on,"default_on":on,"seq":seq,"set_place":place,
                    "all_off":all_off,"kept_off_count":current.kept_off_count
                }),
            ),
    )
    .await?;
    current.seq = seq;
    current.default_on = Some(on);
    current.set_by_member_id = Some(actor);
    current.set_place = Some(place.to_string());
    Ok(Ok(current))
}

/// MG5. No positive permission crosses a removal. Only a writer reads the
/// departed member's row: the live verdict intentionally cannot see it.
pub(crate) async fn inherit_memory_off_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    input: &crate::provisioning::NewAgentMember,
) -> Result<(), DbError> {
    let team = input.registration.classification == AgentClassification::Team;
    let seat = if team && input.base_url == crate::COHOSTED_HERMES_BASE_URL {
        Some("hermes")
    } else if team && input.config.get("team_ai").and_then(Value::as_bool) == Some(true) {
        Some("team_ai")
    } else if !team
        && input.config.get("execution_mode").and_then(Value::as_str) == Some("shared_runner")
    {
        Some("profile")
    } else {
        None
    };
    if !team && seat.is_none() {
        return Ok(());
    }
    share_lock_workspace_default_in_tx(conn, ws).await?;
    let admin: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT FROM workspace_membership
        WHERE workspace_id=$1 AND member_id=$2 AND role IN ('owner','admin'))",
    )
    .bind(ws)
    .bind(input.registration.registered_by_member_id)
    .fetch_one(&mut *conn)
    .await?;
    let previous: Option<(Uuid, Option<Uuid>)> = if let Some(seat) = seat {
        sqlx::query_as("SELECT m.id,a.owner_human_id FROM member m JOIN agent a
            ON m.workspace_id=a.workspace_id AND m.id=a.member_id
            WHERE m.workspace_id=$1 AND m.id<>$2 AND m.kind='agent'
              AND (m.deleted_at IS NOT NULL OR m.status='deleted' OR NOT EXISTS (
                  SELECT FROM workspace_membership wm WHERE wm.workspace_id=m.workspace_id AND wm.member_id=m.id))
              AND CASE $3
                WHEN 'hermes' THEN a.base_url=$4 AND a.classification='team'
                WHEN 'team_ai' THEN a.config @> '{\"team_ai\":true}' AND a.classification='team'
                WHEN 'profile' THEN a.config->>'execution_mode'='shared_runner' AND a.owner_human_id=$5
              END
            ORDER BY COALESCE(m.deleted_at,m.updated_at) DESC,m.id DESC LIMIT 1")
            .bind(ws).bind(agent).bind(seat).bind(crate::COHOSTED_HERMES_BASE_URL)
            .bind(input.owner_human_id).fetch_optional(&mut *conn).await?
    } else {
        None
    };
    let prior = match previous {
        Some((id, _)) => load_team_memory_grant_in_tx(conn, ws, id).await?,
        None => None,
    };
    let inherit_admin = prior.as_ref().is_some_and(|g| g.revoked_at.is_some());
    let inherit_owner = previous.is_some_and(|(_, owner)| owner == Some(input.owner_human_id))
        && prior.as_ref().is_some_and(|g| {
            g.owner_opted_out && g.owner_opted_out_by == Some(input.owner_human_id)
        });
    let reason = if inherit_admin {
        Some("inherited")
    } else if team && !admin {
        Some("not_admin_added")
    } else {
        None
    };
    if reason.is_none() && !inherit_owner {
        return Ok(());
    }
    sqlx::query("INSERT INTO agent_team_memory_grant
        (workspace_id,agent_member_id,revoked_at,revoked_reason,owner_opted_out,owner_opted_out_by,owner_opted_out_at)
        VALUES ($1,$2,CASE WHEN $3::text IS NOT NULL THEN clock_timestamp() END,$3,
                $4,CASE WHEN $4 THEN $5::uuid END,CASE WHEN $4 THEN clock_timestamp() END)")
        .bind(ws).bind(agent).bind(reason).bind(inherit_owner).bind(input.owner_human_id).execute(&mut *conn).await?;
    let from = previous
        .filter(|_| inherit_admin || inherit_owner)
        .map(|(id, _)| id);
    let entry = momo_db::audit::AuditEntry::new(ws, AUDIT_AGENT_TEAM_MEMORY_REVOKED)
        .about(agent)
        .target("agent", agent)
        .with_schema(
            AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT,
            json!({
                "reason": reason.unwrap_or("inherited"),
                "inherited_from": from,
                "owner_opted_out": inherit_owner
            }),
        );
    momo_db::audit::write_audit(conn, &entry).await?;
    Ok(())
}

/// MG5 also applies when an operator pins an existing agent. Serialize with
/// individual choices and retain any prior row, including an owner's opt-out.
pub async fn memory_on_operator_pin_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    actor: Uuid,
) -> Result<(), DbError> {
    share_lock_workspace_default_in_tx(conn, ws).await?;
    let admin = sqlx::query_scalar::<_, bool>(
        "SELECT true FROM workspace_membership w JOIN member m
           ON m.workspace_id=w.workspace_id AND m.id=w.member_id
          WHERE w.workspace_id=$1 AND w.member_id=$2 AND w.role IN ('owner','admin')
            AND m.kind='human' AND m.status='active' AND m.deleted_at IS NULL
          FOR SHARE OF w,m",
    )
    .bind(ws)
    .bind(actor)
    .fetch_optional(&mut *conn)
    .await?;
    if admin.is_some() {
        return Ok(());
    }
    lock_team_memory_agent_in_tx(conn, ws, agent).await?;
    let inserted = sqlx::query(
        "INSERT INTO agent_team_memory_grant (workspace_id,agent_member_id,revoked_at,revoked_reason)
         VALUES ($1,$2,clock_timestamp(),'not_admin_added')
         ON CONFLICT (workspace_id,agent_member_id) DO NOTHING",
    ).bind(ws).bind(agent).execute(&mut *conn).await?;
    if inserted.rows_affected() == 1 {
        let entry = momo_db::audit::AuditEntry::new(ws, AUDIT_AGENT_TEAM_MEMORY_REVOKED)
            .about(agent)
            .target("agent", agent)
            .with_schema(
                AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT,
                json!({"reason":"not_admin_added"}),
            );
        momo_db::audit::write_audit(conn, &entry).await?;
    }
    Ok(())
}

/// Called only for a newly created identity, after its server-owned marker,
/// pin or profile has been written. Other administrators get an inbox item, never a push.
pub async fn memory_on_join_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    actor: Uuid,
    enabled: bool,
) -> Result<bool, DbError> {
    if !enabled {
        return Ok(false);
    }
    let v = agent_memory_verdict_in_tx(conn, ws, agent, enabled).await?;
    if v.allowed && v.reason == AgentMemoryVerdictReason::WorkspaceDefault {
        sqlx::query("INSERT INTO agent_team_memory_notification
            (workspace_id,recipient_member_id,kind,agent_member_id,actor_member_id,dedup_key,summary_line)
            SELECT $1,m.id,'agent_default_reading',$2,$3,$2::uuid::text,
                   left(regexp_replace(a.display_name,'[[:cntrl:]]','','g'),80) || ' 에이전트가 팀 기억을 읽어요.'
              FROM member m JOIN workspace_membership w ON w.workspace_id=m.workspace_id AND w.member_id=m.id
              JOIN member a ON a.workspace_id=m.workspace_id AND a.id=$2
             WHERE m.workspace_id=$1 AND m.id<>$3 AND m.kind='human' AND m.status='active'
               AND m.deleted_at IS NULL AND w.role IN ('owner','admin') ON CONFLICT DO NOTHING")
            .bind(ws).bind(agent).bind(actor).execute(conn).await?;
    }
    Ok(v.allowed
        && matches!(
            v.reason,
            AgentMemoryVerdictReason::WorkspaceDefault
                | AgentMemoryVerdictReason::WorkspaceDefaultOwnerCalls
        ))
}

pub async fn revoke_returned_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    agent: Uuid,
    actor: Uuid,
) -> Result<bool, DbError> {
    share_lock_workspace_default_in_tx(conn, ws).await?;
    lock_team_memory_agent_in_tx(conn, ws, agent)
        .await?
        .ok_or(sqlx::Error::RowNotFound)?;
    let changed = revoke_in_tx(conn, ws, agent, actor, "returned").await?;
    if changed {
        momo_db::audit::write_audit(
            conn,
            &momo_db::audit::AuditEntry::new(ws, AUDIT_AGENT_TEAM_MEMORY_REVOKED)
                .by(actor)
                .about(agent)
                .target("agent", agent)
                .with_schema(
                    AUDIT_SCHEMA_AGENT_TEAM_MEMORY_GRANT,
                    json!({"reason":"returned","can_read_team_memory":false}),
                ),
        )
        .await?;
    }
    Ok(changed)
}

async fn revoke_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    admin_member_id: Uuid,
    reason: &str,
) -> Result<bool, DbError> {
    let result = sqlx::query(
                "INSERT INTO agent_team_memory_grant \
                   (workspace_id, agent_member_id, revoked_by_member_id, revoked_at, \
                    revoked_reason, updated_at) \
                 VALUES ($1, $2, $3, clock_timestamp(), $4, clock_timestamp()) \
                 ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
                    SET revoked_by_member_id = EXCLUDED.revoked_by_member_id, \
                        revoked_at = GREATEST(clock_timestamp(), agent_team_memory_grant.granted_at), \
                        revoked_reason = EXCLUDED.revoked_reason, \
                        updated_at = clock_timestamp() \
                  WHERE agent_team_memory_grant.revoked_at IS NULL",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(admin_member_id)
            .bind(reason)
            .execute(&mut *conn)
            .await?;
    Ok(result.rows_affected() == 1)
}

/// What a one-by-one change has to know of the workspace default, read with the row held.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
struct HeldWorkspaceDefault {
    /// The workspace decided on or off. `false` = no row: everything answers as before the default
    /// existed (ADR-0196 MG1).
    decided: bool,
    /// The time of the last "turn every agent off".
    last_all_off_at: Option<DateTime<Utc>>,
}

/// Read the workspace default and hold its row `FOR SHARE`. Every one-by-one grant or turning off calls
/// this **before** locking the agent, so it falls on one side of a concurrent "turn every agent off"
/// (ADR-0196 MG9).
async fn share_lock_workspace_default_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<HeldWorkspaceDefault, DbError> {
    lock_default_parent(conn, workspace_id, false).await?;
    let last_all_off_at: Option<Option<DateTime<Utc>>> = sqlx::query_scalar(
        "SELECT last_all_off_at FROM workspace_agent_memory_default \
          WHERE workspace_id = $1 FOR SHARE",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(HeldWorkspaceDefault {
        decided: last_all_off_at.is_some(),
        last_all_off_at: last_all_off_at.flatten(),
    })
}

/// The stored row without a grant that "turn every agent off" already ended: such a grant has to be
/// given again, and nothing may be built on top of it. Equal times mean ended (ADR-0196 MG2).
fn unless_ended_by_all_off(
    grant: Option<&AgentTeamMemoryGrant>,
    last_all_off_at: Option<DateTime<Utc>>,
) -> Option<&AgentTeamMemoryGrant> {
    grant.filter(|grant| match (grant.granted_at, last_all_off_at) {
        (Some(granted_at), Some(all_off_at)) => granted_at > all_off_at,
        _ => true,
    })
}

/// The grant columns of `v.grant_row`, under the names [`grant_from_joined_row`] reads.
const VERDICT_GRANT_COLUMNS: &str = "(v.grant_row).workspace_id AS g_workspace_id, \
     (v.grant_row).granted_by_member_id AS g_granted_by_member_id, \
     (v.grant_row).granted_at AS g_granted_at, \
     (v.grant_row).revoked_by_member_id AS g_revoked_by_member_id, \
     (v.grant_row).revoked_at AS g_revoked_at, \
     (v.grant_row).owner_opted_out AS g_owner_opted_out, \
     (v.grant_row).owner_opted_out_by AS g_owner_opted_out_by, \
     (v.grant_row).owner_opted_out_at AS g_owner_opted_out_at, \
     (v.grant_row).approved_execution_place AS g_approved_execution_place, \
     (v.grant_row).approved_connection_id AS g_approved_connection_id, \
     (v.grant_row).approved_device_id AS g_approved_device_id, \
     (v.grant_row).approved_model_fingerprint AS g_approved_model_fingerprint, \
     (v.grant_row).teammate_device_delivery_allowed AS g_teammate_device_delivery_allowed, \
     (v.grant_row).teammate_device_delivery_by AS g_teammate_device_delivery_by, \
     (v.grant_row).teammate_device_delivery_at AS g_teammate_device_delivery_at, \
     (v.grant_row).teammate_device_delivery_device_id AS g_teammate_device_delivery_device_id, \
     (v.grant_row).teammate_device_delivery_model AS g_teammate_device_delivery_model, \
     (v.grant_row).teammate_device_delivery_connection_id \
       AS g_teammate_device_delivery_connection_id";

fn verdict_from_row(
    row: &sqlx::postgres::PgRow,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<AgentMemoryVerdict, DbError> {
    let reason = AgentMemoryVerdictReason::from_db(row.try_get("v_reason")?);
    let allowed: bool = row.try_get("v_allowed")?;
    Ok(AgentMemoryVerdict {
        allowed: allowed && reason != AgentMemoryVerdictReason::Unknown,
        reason,
        teammate_device_delivery: row.try_get("v_teammate_device_delivery")?,
        grant: grant_from_joined_row(row, workspace_id, agent_member_id)?,
    })
}

/// Ask the one verdict (`public.mem_agent_memory_verdict`, ADR-0196 MG9) whether an agent may read
/// team memory, for "anyone": a personal agent the default reaches answers yes with
/// [`AgentMemoryVerdictReason::WorkspaceDefaultOwnerCalls`]. Serving asks the same function per run.
///
/// Must run inside a tenant-scoped transaction (`SET LOCAL app.workspace_id = $1`). Reads what is
/// committed now; nothing is cached. `agent_default_ok` is the operator's switch
/// ([`crate::MemoryOperatorSwitches::agent_default_enabled`]).
pub async fn agent_memory_verdict_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    agent_default_ok: bool,
) -> Result<AgentMemoryVerdict, DbError> {
    let row = sqlx::query(&format!(
        "SELECT v.allowed AS v_allowed, v.reason AS v_reason, \
                v.teammate_device_delivery AS v_teammate_device_delivery, {VERDICT_GRANT_COLUMNS} \
           FROM public.mem_agent_memory_verdict($1, $2, NULL, true, $3) v"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(agent_default_ok)
    .fetch_one(&mut *conn)
    .await?;
    verdict_from_row(&row, workspace_id, agent_member_id)
}

/// [`agent_memory_verdict_in_tx`] as allow or a closed refusal.
pub async fn evaluate_agent_team_memory_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    agent_default_ok: bool,
) -> Result<TeamMemoryReadVerdict, DbError> {
    Ok(
        agent_memory_verdict_in_tx(conn, workspace_id, agent_member_id, agent_default_ok)
            .await?
            .read_verdict(),
    )
}

/// Only the yes or no of [`agent_memory_verdict_in_tx`].
pub async fn can_agent_read_team_memory_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    agent_default_ok: bool,
) -> Result<bool, DbError> {
    Ok(
        agent_memory_verdict_in_tx(conn, workspace_id, agent_member_id, agent_default_ok)
            .await?
            .allowed,
    )
}

/// Read the single `model_id` column of the instance team-agent default AI row
/// through the restricted `SECURITY DEFINER` function (#7462, ADR-0229 D-3).
///
/// * Must be called only for an active human workspace `owner`/`admin` inside a
///   tenant transaction carrying `app.workspace_id` and `app.requester_member_id`.
/// * PostgreSQL re-verifies `session_user`, `app.workspace_id`, and
///   `app.requester_member_id` (refusing non-admins with `42501`).
/// * Returns `Ok(None)` when no `team_agent` row exists or its `model_id` is
///   `NULL`/blank. Never enables operator RLS flags or reads tables directly.
pub async fn read_workspace_admin_team_agent_default_model_in_tx(
    conn: &mut PgConnection,
) -> Result<Option<String>, DbError> {
    let model_id: Option<String> = sqlx::query_scalar(
        "SELECT model_id FROM momo_default_ai_private.workspace_admin_team_agent_model_id()",
    )
    .fetch_optional(&mut *conn)
    .await?;
    Ok(model_id
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty()))
}

async fn load_views_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_filter: Option<Uuid>,
    viewer_member_id: Uuid,
    viewer_is_workspace_admin: bool,
    agent_default_ok: bool,
    policy: TeamMemoryGrantModelPolicy,
) -> Result<Vec<AgentTeamMemoryGrantView>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT m.id AS agent_id, m.handle, m.display_name, m.status::text AS member_status, \
                a.invocation_scope, a.subscription_harness, \
                a.owner_human_id, \
                a.uses_owner_key, a.personal_agent, \
                a.model AS base_model, a.model_source, \
                ap.model_pref, w.settings AS workspace_settings, \
                {ANSWERS_ON_TEAM_KEYS_SQL} AS answers_on_team_keys, \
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
                EXISTS (SELECT 1 FROM agent_teammate_call tc \
                         WHERE tc.workspace_id=m.workspace_id AND tc.agent_member_id=m.id \
                           AND tc.owner_member_id=a.owner_human_id AND tc.enabled_since IS NOT NULL) \
                  AS server_teammates_open, \
                (a.personal_external_owner_id IS NOT NULL) AS has_personal_external_owner, \
                (a.connector_owner_human_id IS NOT NULL) AS has_connector_owner, \
                {TEAMMATES_OPEN_SQL} AS personal_external_teammates_open, \
                (op_pin.agent_member_id IS NOT NULL) AS has_operator_env_pin, \
                op_pin.model_provider AS hermes_pin_model_provider, \
                op_pin.model_id AS hermes_pin_model_id, \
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
                v.allowed AS v_allowed, v.reason AS v_reason, \
                public.mem_agent_default_reach(m.workspace_id,m.id) IS NOT NULL AS default_eligible, \
                v.teammate_device_delivery AS v_teammate_device_delivery, {VERDICT_GRANT_COLUMNS} \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
           JOIN workspace w \
             ON w.id = m.workspace_id \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = m.workspace_id \
            AND ap.agent_member_id = m.id \
           LEFT JOIN agent_provider_pin op_pin \
             ON op_pin.workspace_id = m.workspace_id \
            AND op_pin.agent_member_id = m.id \
            AND op_pin.kind = 'operator_env' \
          CROSS JOIN LATERAL public.mem_agent_memory_verdict( \
                       m.workspace_id, m.id, NULL, true, $3) v \
          WHERE m.workspace_id = $1 AND ($2::uuid IS NULL OR m.id = $2) \
            AND m.kind = 'agent' \
            AND m.deleted_at IS NULL \
            AND m.status::text <> 'deleted' \
          ORDER BY m.created_at ASC, m.id ASC"
    ))
    .bind(workspace_id)
    .bind(agent_filter)
    .bind(agent_default_ok)
    .fetch_all(&mut *conn)
    .await?;

    let mut cached_team_default_ai_model: Option<Option<String>> = None;
    let mut team_keys = None;
    let mut views = Vec::with_capacity(rows.len());
    for row in &rows {
        let agent_member_id: Uuid = row.try_get("agent_id")?;
        let handle: String = row.try_get("handle")?;
        let display_name: String = row.try_get("display_name")?;
        let status: String = row.try_get("member_status")?;
        let invocation_scope: String = row.try_get("invocation_scope")?;
        let raw_harness: Option<String> = row.try_get("subscription_harness")?;
        let harness = raw_harness.as_deref().and_then(SubscriptionHarness::parse);
        let personal_agent: bool = row.try_get("personal_agent")?;
        let uses_owner_key: bool = row.try_get("uses_owner_key")?;
        let base_model: String = row.try_get("base_model")?;
        let base_model_source =
            ModelSource::from_column(&row.try_get::<String, _>("model_source")?);
        let model_pref: Option<String> = row.try_get("model_pref")?;
        let workspace_settings: Value = row.try_get("workspace_settings")?;
        let on_team_keys: bool = row.try_get("answers_on_team_keys")?;
        if on_team_keys && model_pref.is_some() && team_keys.is_none() {
            team_keys = Some(load_team_key_models_in_tx(conn).await?);
        }
        let team_key_models = team_keys.as_deref().filter(|_| on_team_keys);
        let stored_classification: Option<String> = row.try_get("classification")?;
        let stored_status: String = row.try_get("classification_status")?;
        let pending_reason: Option<String> = row.try_get("classification_pending_reason")?;
        let owner_human_id: Option<Uuid> = row.try_get("owner_human_id")?;
        let active_co_owner: Option<Uuid> = row.try_get("active_co_managing_owner_id")?;
        let owner_display_name: Option<String> = row.try_get("owner_display_name")?;
        let co_owner_display_name: Option<String> = row.try_get("co_owner_display_name")?;
        let base_url: String = row.try_get("base_url")?;
        let execution_mode: String = row.try_get("execution_mode")?;
        let has_personal_external_owner: bool = row.try_get("has_personal_external_owner")?;
        let has_connector_owner: bool = row.try_get("has_connector_owner")?;
        let personal_external_teammates_open: bool =
            row.try_get("personal_external_teammates_open")?;
        let has_operator_env_pin: bool = row.try_get("has_operator_env_pin")?;
        let hermes_pin_model_provider: Option<String> = row.try_get("hermes_pin_model_provider")?;
        let hermes_pin_model_id: Option<String> = row.try_get("hermes_pin_model_id")?;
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
        let viewer_is_owner = effective_owner_id == Some(viewer_member_id);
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

        let verdict = verdict_from_row(row, workspace_id, agent_member_id)?;
        let grant_state = verdict.grant_state();
        // What the screen shows is the verdict, never a second reading of the row: a grant that "turn
        // every agent off" ended names nobody, and neither does the workspace default (MG9).
        let can_read_team_memory = verdict.allowed;
        let teammate_device_delivery_effective =
            verdict.allowed && verdict.teammate_device_delivery;
        let grant = if verdict.reason.without_direct_grant() {
            None
        } else {
            verdict.grant
        };
        let model_license_owner = resolve_model_license_owner(
            uses_owner_key,
            personal_agent,
            harness.is_some(),
            has_personal_external_owner,
            axes.auth_location,
        );
        let is_team_classified = axes.classification_status
            == AgentClassificationStatus::Classified
            && axes.classification == Some(AgentClassification::Team);
        let can_view_personal_model =
            viewer_is_owner || (policy.open_personal_for_admin && viewer_is_workspace_admin);
        let needs_team_default_ai_lookup = viewer_is_workspace_admin
            && policy.open_team_default_for_admin
            && matches!(
                axes.execution_place,
                AgentExecutionPlace::SharedRunner | AgentExecutionPlace::DedicatedRunner
            )
            && (is_team_classified || can_view_personal_model)
            && resolve_agent_model(
                &base_model,
                base_model_source,
                model_pref.as_deref(),
                &workspace_settings,
                team_key_models,
                None,
            )
            .expect("resolve_agent_model with requested_model=None is infallible")
            .model_source
                == ModelSource::InstanceDefault;

        if needs_team_default_ai_lookup && cached_team_default_ai_model.is_none() {
            cached_team_default_ai_model =
                Some(read_workspace_admin_team_agent_default_model_in_tx(conn).await?);
        }

        let team_default_ai_model_id = cached_team_default_ai_model
            .as_ref()
            .and_then(|opt| opt.as_deref());

        let model = resolve_team_memory_grant_model_with_policy(
            &TeamMemoryGrantModelInput {
                execution_place: axes.execution_place,
                classification_status: axes.classification_status,
                classification: axes.classification,
                viewer_is_owner,
                viewer_is_workspace_admin,
                base_model: &base_model,
                base_model_source,
                model_pref: model_pref.as_deref(),
                workspace_settings: &workspace_settings,
                team_key_models,
                hermes_pin_model_provider: hermes_pin_model_provider.as_deref(),
                hermes_pin_model_id: hermes_pin_model_id.as_deref(),
                team_default_ai_model_id,
            },
            policy,
        );
        let callable_by = if axes.classification == Some(AgentClassification::Personal)
            && !has_personal_external_owner
            && !has_connector_owner
            && crate::teammate_call::server::runs_on_server(axes.execution_place)
        {
            if row.try_get("server_teammates_open")? {
                TeamMemoryCallableBy::Teammates
            } else {
                TeamMemoryCallableBy::OwnerOnly
            }
        } else {
            resolve_callable_by(
                axes.invocation_scope,
                has_connector_owner,
                has_personal_external_owner,
                personal_external_teammates_open,
            )
        };

        let model_provider = if viewer_is_workspace_admin {
            model.to_wire_fields().0.and_then(|name| {
                if hermes_pin_model_id.as_deref() == Some(name.as_str()) {
                    hermes_pin_model_provider.clone()
                } else if crate::effort::is_provider_catalog_model(&name) {
                    Some(crate::effort::PROVIDER_OPENAI_CODEX.to_owned())
                } else {
                    None
                }
            })
        } else {
            None
        };
        views.push(AgentTeamMemoryGrantView {
            reason: if !viewer_is_workspace_admin
                && verdict.reason == AgentMemoryVerdictReason::ConfidentialChannel
            {
                "needs_grant".to_owned()
            } else {
                row.try_get("v_reason")?
            },
            default_eligible: row.try_get("default_eligible")?,
            model_provider,
            agent_member_id,
            handle,
            display_name,
            status,
            classification: axes.classification,
            classification_status: axes.classification_status,
            owner,
            invocation_scope: axes.invocation_scope,
            callable_by,
            execution_place: axes.execution_place,
            auth_location: axes.auth_location,
            model_license_owner,
            model,
            grant_state,
            grant,
            teammate_device_delivery_effective,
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
    viewer_member_id: Uuid,
    agent_default_ok: bool,
) -> Result<Vec<AgentTeamMemoryGrantView>, DbError> {
    list_agent_team_memory_grants_with_policy_in_tx(
        conn,
        workspace_id,
        viewer_member_id,
        agent_default_ok,
        TeamMemoryGrantModelPolicy::CURRENT,
    )
    .await
}

/// Policy-parameterized variant of [`list_agent_team_memory_grants_in_tx`] for
/// rollback verification (closing D-2 / D-3 without changing grant rows).
pub async fn list_agent_team_memory_grants_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    agent_default_ok: bool,
    policy: TeamMemoryGrantModelPolicy,
) -> Result<Vec<AgentTeamMemoryGrantView>, DbError> {
    load_views_with_policy_in_tx(
        conn,
        workspace_id,
        None,
        viewer_member_id,
        true,
        agent_default_ok,
        policy,
    )
    .await
}

/// Read one agent's team-memory grant status inside a tenant transaction.
///
/// `viewer_is_workspace_admin` MUST reflect whether `viewer_member_id` passed
/// [`authorize_team_memory_admin`] in `workspace_id`. Non-admin owners pass
/// `false` so the restricted team-default-AI definer function is never called.
pub async fn get_agent_team_memory_grant_view_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    viewer_member_id: Uuid,
    viewer_is_workspace_admin: bool,
    agent_default_ok: bool,
) -> Result<Option<AgentTeamMemoryGrantView>, DbError> {
    get_agent_team_memory_grant_view_with_policy_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        viewer_member_id,
        viewer_is_workspace_admin,
        agent_default_ok,
        TeamMemoryGrantModelPolicy::CURRENT,
    )
    .await
}

/// Policy-parameterized variant of [`get_agent_team_memory_grant_view_in_tx`].
pub async fn get_agent_team_memory_grant_view_with_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    viewer_member_id: Uuid,
    viewer_is_workspace_admin: bool,
    agent_default_ok: bool,
    policy: TeamMemoryGrantModelPolicy,
) -> Result<Option<AgentTeamMemoryGrantView>, DbError> {
    Ok(load_views_with_policy_in_tx(
        conn,
        workspace_id,
        Some(agent_member_id),
        viewer_member_id,
        viewer_is_workspace_admin,
        agent_default_ok,
        policy,
    )
    .await?
    .into_iter()
    .next())
}

/// Apply an already-authorized R55 workspace-admin grant (`allow = true`) or
/// revoke (`allow = false`) inside a tenant transaction.
///
/// Turning off works on an agent nobody granted, too, and the returned view is the
/// verdict re-read after the write (#8222, ADR-0196 MG2).
///
/// Locks the workspace default (`FOR SHARE`), then the target `agent` row (`FOR UPDATE
/// OF a`), so concurrent calls serialize cleanly and duplicate requests become
/// idempotent no-ops with zero writes and zero audits.
pub async fn apply_admin_team_memory_grant_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    admin_member_id: Uuid,
    allow: bool,
    agent_default_ok: bool,
) -> Result<Result<TeamMemoryGrantMutationOutcome, TeamMemoryGrantRefusal>, DbError> {
    let default = share_lock_workspace_default_in_tx(conn, workspace_id).await?;
    let Some(locked) = lock_team_memory_agent_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    if allow && locked.dedicated {
        return Ok(Err(TeamMemoryGrantRefusal::DedicatedCometto));
    }

    let Some(live_site) =
        load_live_execution_site_binding_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    let current = load_team_memory_grant_in_tx(conn, workspace_id, agent_member_id).await?;
    let judged = if allow {
        unless_ended_by_all_off(current.as_ref(), default.last_all_off_at)
    } else {
        current.as_ref()
    };
    let transition = decide_admin_grant_change_for_site(judged, &live_site, allow);
    let audit_kind = match transition {
        AdminGrantTransition::NoOp => None,
        AdminGrantTransition::Grant => {
            sqlx::query(
                "INSERT INTO agent_team_memory_grant \
                   (workspace_id, agent_member_id, granted_by_member_id, granted_at, \
                    revoked_by_member_id, revoked_at, owner_opted_out, \
                    owner_opted_out_by, owner_opted_out_at, \
                    approved_execution_place, approved_connection_id, \
                    approved_device_id, approved_model_fingerprint, updated_at) \
                 VALUES ($1, $2, $3, clock_timestamp(), NULL, NULL, false, NULL, NULL, \
                         $4, $5, $6, $7, clock_timestamp()) \
                 ON CONFLICT (workspace_id, agent_member_id) DO UPDATE \
                    SET granted_by_member_id = EXCLUDED.granted_by_member_id, \
                        granted_at = clock_timestamp(), \
                        revoked_by_member_id = NULL, \
                        revoked_at = NULL, \
                        approved_execution_place = EXCLUDED.approved_execution_place, \
                        approved_connection_id = EXCLUDED.approved_connection_id, \
                        approved_device_id = EXCLUDED.approved_device_id, \
                        approved_model_fingerprint = EXCLUDED.approved_model_fingerprint, \
                        updated_at = clock_timestamp()",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(admin_member_id)
            .bind(&live_site.execution_place)
            .bind(live_site.connection_id)
            .bind(live_site.device_id.as_deref())
            .bind(&live_site.model_fingerprint)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::Granted)
        }
        AdminGrantTransition::Revoke => {
            revoke_in_tx(
                conn,
                workspace_id,
                agent_member_id,
                admin_member_id,
                "person",
            )
            .await?;
            Some(TeamMemoryGrantAuditKind::Revoked)
        }
    };

    let Some(view) = get_agent_team_memory_grant_view_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        admin_member_id,
        true,
        agent_default_ok,
    )
    .await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    Ok(Ok(TeamMemoryGrantMutationOutcome { view, audit_kind }))
}

/// Apply an already-authorized R55/R57 workspace-admin update to separate teammate-invoked
/// team-memory delivery for a confirmed personal `local_machine` agent (#7788).
///
/// Locks the workspace default and then the target `agent` row (`FOR UPDATE OF a`) so concurrent calls
/// serialize cleanly
/// and duplicate requests are idempotent no-ops (`audit_kind = None`).
pub async fn apply_admin_teammate_device_delivery_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    admin_member_id: Uuid,
    allowed: bool,
    agent_default_ok: bool,
) -> Result<Result<TeamMemoryGrantMutationOutcome, TeamMemoryGrantRefusal>, DbError> {
    let default = share_lock_workspace_default_in_tx(conn, workspace_id).await?;
    let Some(_locked) = lock_team_memory_agent_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    let Some(live_site) =
        load_live_execution_site_binding_in_tx(conn, workspace_id, agent_member_id).await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    let current = load_team_memory_grant_in_tx(conn, workspace_id, agent_member_id).await?;
    let transition = match decide_teammate_device_delivery_change_for_site(
        &live_site,
        if allowed {
            unless_ended_by_all_off(current.as_ref(), default.last_all_off_at)
        } else {
            current.as_ref()
        },
        allowed,
    ) {
        Ok(transition) => transition,
        Err(refusal) => return Ok(Err(refusal)),
    };

    let audit_kind = match transition {
        TeammateDeviceDeliveryTransition::NoOp => None,
        TeammateDeviceDeliveryTransition::Allow => {
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET teammate_device_delivery_allowed = true, \
                        teammate_device_delivery_by = $3, \
                        teammate_device_delivery_at = clock_timestamp(), \
                        teammate_device_delivery_device_id = $4, \
                        teammate_device_delivery_model = $5, \
                        teammate_device_delivery_connection_id = $6, \
                        updated_at = clock_timestamp() \
                  WHERE workspace_id = $1 \
                    AND agent_member_id = $2 \
                    AND granted_at IS NOT NULL \
                    AND revoked_at IS NULL",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(admin_member_id)
            .bind(live_site.device_id.as_deref())
            .bind(&live_site.model_fingerprint)
            .bind(live_site.connection_id)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::TeammateDeviceDeliveryUpdated)
        }
        TeammateDeviceDeliveryTransition::Revoke => {
            sqlx::query(
                "UPDATE agent_team_memory_grant \
                    SET teammate_device_delivery_allowed = false, \
                        teammate_device_delivery_by = NULL, \
                        teammate_device_delivery_at = NULL, \
                        teammate_device_delivery_device_id = NULL, \
                        teammate_device_delivery_model = NULL, \
                        teammate_device_delivery_connection_id = NULL, \
                        updated_at = clock_timestamp() \
                  WHERE workspace_id = $1 \
                    AND agent_member_id = $2 \
                    AND teammate_device_delivery_allowed = true",
            )
            .bind(workspace_id)
            .bind(agent_member_id)
            .execute(&mut *conn)
            .await?;
            Some(TeamMemoryGrantAuditKind::TeammateDeviceDeliveryUpdated)
        }
    };

    let Some(view) = get_agent_team_memory_grant_view_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        admin_member_id,
        true,
        agent_default_ok,
    )
    .await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    Ok(Ok(TeamMemoryGrantMutationOutcome { view, audit_kind }))
}

/// Apply an R56 owner opt-out (`opted_out = true`) or resume (`opted_out = false`)
/// inside a tenant transaction.
///
/// Locks the workspace default, then the target `agent` row, verifies [`authorize_team_memory_owner`]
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
    actor_is_workspace_admin: bool,
    requested_opted_out: bool,
    agent_default_ok: bool,
) -> Result<Result<TeamMemoryGrantMutationOutcome, TeamMemoryGrantRefusal>, DbError> {
    let default = share_lock_workspace_default_in_tx(conn, workspace_id).await?;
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
    let transition =
        match decide_owner_opt_out_change(current.as_ref(), default.decided, requested_opted_out) {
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

    let Some(view) = get_agent_team_memory_grant_view_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        actor_member_id,
        actor_is_workspace_admin,
        agent_default_ok,
    )
    .await?
    else {
        return Ok(Err(TeamMemoryGrantRefusal::AgentNotFound));
    };

    Ok(Ok(TeamMemoryGrantMutationOutcome { view, audit_kind }))
}

// ---------------------------------------------------------------------------
// Admin notifications: rollout-day notice & teammate-call-enabled notice (#7381)
// ---------------------------------------------------------------------------

/// One persisted admin notification row from `agent_team_memory_notification`.
/// Surfaced to the recipient admin via the existing inbox read path (`GET …/inbox`),
/// carrying only the agent name and the changed fact — never memory titles, bodies,
/// or counts (#7381 AC4 · AC5 · AC6).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TeamMemoryAdminNotice {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub recipient_member_id: Uuid,
    pub kind: String,
    pub agent_member_id: Option<Uuid>,
    pub actor_member_id: Option<Uuid>,
    pub summary_line: String,
    pub created_at: DateTime<Utc>,
    pub read_at: Option<DateTime<Utc>>,
}

/// Summary line for the one-time rollout-day notice to workspace admins
/// (`<= 280` UTF-8 bytes, zero memory content).
pub fn rollout_admin_notice_line() -> String {
    "팀 기억을 에이전트가 읽게 할까요? 서버 안의 에이전트가 정리된 기억을 읽고 답해요. 부른 사람이 볼 수 있는 것만 읽어요.".to_string()
}

/// Summary line when a granted personal agent's owner turns on teammate calling
/// (`<= 280` UTF-8 bytes, strips control chars, carries ONLY the agent display
/// name and the changed fact — zero memory content).
pub fn teammate_call_enabled_admin_notice_line(agent_display_name: &str) -> String {
    let cleaned: String = agent_display_name
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    let trimmed = cleaned.trim();
    let short_name: String = if trimmed.is_empty() {
        "개인 에이전트".to_string()
    } else {
        trimmed.chars().take(48).collect()
    };
    format!("개인 에이전트 「{short_name}」의 주인이 팀원 호출을 켰어요. 팀 기억 허용 상태를 확인해 주세요")
}

/// Pure verdict for whether turning on teammate calling on an agent should
/// notify the workspace admin who granted its team memory reading (#7381 AC5).
///
/// Returns `Some(granted_by_member_id)` ONLY when:
/// 1. `turned_on` is `true` (a real off -> on transition; re-saving the same
///    value passes `false`),
/// 2. the agent is classified `personal` and active, and
/// 3. a workspace administrator team-memory grant is currently live
///    (`granted_at` + `granted_by` present, `revoked_at` absent).
pub fn decide_teammate_call_grant_notice(
    is_personal: bool,
    agent_is_active: bool,
    grant: Option<&AgentTeamMemoryGrant>,
    turned_on: bool,
) -> Option<Uuid> {
    if !turned_on || !is_personal || !agent_is_active {
        return None;
    }
    let grant = grant?;
    if !grant.is_admin_grant_live() {
        return None;
    }
    grant.granted_by_member_id
}

/// Thin realtime broadcast payload for `user:read-state#<RECIPIENT>`.
/// Carries IDs and kind only — zero summary text or memory content.
pub fn team_memory_admin_notification_broadcast_payload(
    personal_channel: String,
    notice: &TeamMemoryAdminNotice,
    timestamp_ms: i64,
) -> Value {
    let data = json!({
        "type": TEAM_MEMORY_ADMIN_NOTIFIED_EVENT,
        "v": 1,
        "ts": timestamp_ms,
        "payload": {
            "workspace_id": notice.workspace_id.to_string(),
            "notification_id": notice.id.to_string(),
            "kind": notice.kind,
            "agent_member_id": notice.agent_member_id.map(|id| id.to_string()),
            "actor_member_id": notice.actor_member_id.map(|id| id.to_string()),
        },
    });
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!(
            "{personal_channel}:team_memory_admin_notice:{}",
            notice.id
        )),
        channel: personal_channel,
        data,
        version: None,
    };
    serde_json::to_value(envelope).expect("team memory admin notice broadcast serializes")
}

fn notice_from_row(row: &sqlx::postgres::PgRow) -> Result<TeamMemoryAdminNotice, DbError> {
    Ok(TeamMemoryAdminNotice {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        recipient_member_id: row.try_get("recipient_member_id")?,
        kind: row.try_get("kind")?,
        agent_member_id: row.try_get("agent_member_id")?,
        actor_member_id: row.try_get("actor_member_id")?,
        summary_line: row.try_get("summary_line")?,
        created_at: row.try_get("created_at")?,
        read_at: row.try_get("read_at")?,
    })
}

/// Cross-tenant **read-only** discovery of workspaces that have at least one
/// non-deleted agent and have not yet recorded their one-time team-memory
/// rollout notification (#7381 AC4).
///
/// Called on `momo_notifier`'s read pool (using `col-select` on
/// `agent_team_memory_rollout.workspace_id`); writes ALWAYS happen per
/// workspace on an RLS-bound `momo_app` connection via
/// [`emit_team_memory_rollout_notices_in_tx`].
pub async fn workspaces_pending_team_memory_rollout(
    conn: &mut PgConnection,
    batch: i64,
) -> Result<Vec<Uuid>, DbError> {
    let limit = batch.clamp(1, 500);
    let rows = sqlx::query_scalar(
        "SELECT DISTINCT m.workspace_id \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
          WHERE m.kind = 'agent' \
            AND m.deleted_at IS NULL \
            AND m.status::text <> 'deleted' \
            AND NOT EXISTS ( \
              SELECT 1 FROM agent_team_memory_rollout r \
               WHERE r.workspace_id = m.workspace_id \
            ) \
          ORDER BY m.workspace_id \
          LIMIT $1",
    )
    .bind(limit)
    .fetch_all(&mut *conn)
    .await?;
    Ok(rows)
}

/// Emit the one-time rollout-day notification to every active human workspace
/// admin (`owner` / `admin`) in `workspace_id`, inside an **RLS-bound** tenant
/// transaction (`SET LOCAL app.workspace_id`, never BYPASSRLS) (#7381 AC4).
///
/// * Workspaces with zero non-deleted agents receive 0 notifications.
/// * Re-running after a deploy or worker restart finds the existing
///   `agent_team_memory_rollout` row and produces 0 additional notifications.
/// * Caller emits the personal-channel realtime broadcast frames for the
///   returned notices in the same transaction.
pub async fn emit_team_memory_rollout_notices_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Vec<TeamMemoryAdminNotice>, DbError> {
    let has_agents: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM member m \
             JOIN agent a \
               ON a.workspace_id = m.workspace_id \
              AND a.member_id = m.id \
            WHERE m.workspace_id = $1 \
              AND m.kind = 'agent' \
              AND m.deleted_at IS NULL \
              AND m.status::text <> 'deleted' \
         )",
    )
    .bind(workspace_id)
    .fetch_one(&mut *conn)
    .await?;
    if !has_agents {
        return Ok(Vec::new());
    }

    let admin_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT m.id \
           FROM member m \
           JOIN workspace_membership wm \
             ON wm.workspace_id = m.workspace_id \
            AND wm.member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND wm.role IN ('owner', 'admin') \
          ORDER BY m.id",
    )
    .bind(workspace_id)
    .fetch_all(&mut *conn)
    .await?;

    let admin_count = i32::try_from(admin_ids.len()).unwrap_or(i32::MAX);
    let claimed: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO agent_team_memory_rollout (workspace_id, notified_admin_count) \
         VALUES ($1, $2) \
         ON CONFLICT (workspace_id) DO NOTHING \
         RETURNING workspace_id",
    )
    .bind(workspace_id)
    .bind(admin_count)
    .fetch_optional(&mut *conn)
    .await?;
    if claimed.is_none() || !ask_open(conn, workspace_id).await? {
        return Ok(Vec::new());
    }

    let mut inserted = Vec::with_capacity(admin_ids.len());
    for admin_id in admin_ids {
        if let Some(notice) = insert_ask(conn, workspace_id, admin_id).await? {
            inserted.push(notice);
        }
    }
    Ok(inserted)
}

async fn ask_open(conn: &mut PgConnection, ws: Uuid) -> Result<bool, DbError> {
    Ok(
        sqlx::query_scalar("SELECT public.agent_memory_ask_open($1)")
            .bind(ws)
            .fetch_one(conn)
            .await?,
    )
}

async fn insert_ask(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    admin_id: Uuid,
) -> Result<Option<TeamMemoryAdminNotice>, DbError> {
    let summary_line = rollout_admin_notice_line();
    let row = sqlx::query(
        "INSERT INTO agent_team_memory_notification \
               (workspace_id, recipient_member_id, kind, agent_member_id, \
                actor_member_id, dedup_key, summary_line) \
             VALUES ($1, $2, $3, NULL, NULL, $4, $5) \
             ON CONFLICT (workspace_id, recipient_member_id, kind, dedup_key) DO NOTHING \
             RETURNING id, workspace_id, recipient_member_id, kind, \
                       agent_member_id, actor_member_id, summary_line, created_at, read_at",
    )
    .bind(workspace_id)
    .bind(admin_id)
    .bind(TEAM_MEMORY_NOTIF_KIND_ROLLOUT)
    .bind(TEAM_MEMORY_ROLLOUT_DEDUP_KEY)
    .bind(&summary_line)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(notice_from_row).transpose()
}

// A pre-MG7 rollout has an immutable marker already. Reuse its shared clock,
// also for a new administrator who joins during the same thirty days.
async fn ensure_ask(conn: &mut PgConnection, ws: Uuid, actor: Uuid) -> Result<(), DbError> {
    let missing: bool = sqlx::query_scalar(
        "SELECT NOT EXISTS (SELECT FROM agent_team_memory_notification
           WHERE workspace_id=$1 AND recipient_member_id=$2 AND kind='agent_default_ask')
         AND public.agent_memory_notice_visible($1,$2,'agent_default_ask',NULL)",
    )
    .bind(ws)
    .bind(actor)
    .fetch_one(&mut *conn)
    .await?;
    if missing {
        insert_ask(conn, ws, actor).await?;
    }
    Ok(())
}

pub async fn ask_later_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    actor: Uuid,
) -> Result<bool, DbError> {
    ensure_ask(conn, ws, actor).await?;
    Ok(sqlx::query(
        "UPDATE agent_team_memory_notification SET read_at=GREATEST(now(),created_at)
        WHERE workspace_id=$1 AND recipient_member_id=$2 AND kind='agent_default_ask'
        AND read_at IS NULL AND public.agent_memory_ask_open($1)",
    )
    .bind(ws)
    .bind(actor)
    .execute(conn)
    .await?
    .rows_affected()
        == 1)
}

/// Record one notification for the workspace administrator who granted team
/// memory reading when the owner of a granted personal agent turns on teammate
/// calling (#7381 AC5 · AC6).
///
/// Returns `Ok(Some(notice))` when a notification row was inserted (caller
/// emits the personal-channel realtime broadcast in the same transaction), or
/// `Ok(None)` when skipped (`!turned_on`, non-personal agent, no live admin
/// grant, revoked grant, granter no longer an active workspace admin, or
/// duplicate `dedup_event_key`).
pub async fn notify_granter_on_teammate_call_enabled_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    turned_on: bool,
    dedup_event_key: &str,
) -> Result<Option<TeamMemoryAdminNotice>, DbError> {
    if !turned_on {
        return Ok(None);
    }

    // The stored facts, not `allowed`: whoever granted it is told even while the owner has it off or the
    // device changed, as before. The workspace default has nobody to tell (ADR-0196 MG3).
    let row = sqlx::query(&format!(
        "SELECT m.display_name, \
                (m.status = 'active' AND m.deleted_at IS NULL) AS agent_active, \
                a.classification, a.classification_status, \
                v.allowed AS v_allowed, v.reason AS v_reason, \
                v.teammate_device_delivery AS v_teammate_device_delivery, {VERDICT_GRANT_COLUMNS} \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
          CROSS JOIN LATERAL public.mem_agent_memory_verdict( \
                       m.workspace_id, m.id, NULL, true, false) v \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.kind = 'agent' \
            AND m.deleted_at IS NULL"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;

    let Some(row) = row else {
        return Ok(None);
    };
    let display_name: String = row.try_get("display_name")?;
    let agent_active: bool = row.try_get("agent_active")?;
    let stored_classification: Option<String> = row.try_get("classification")?;
    let stored_status: String = row.try_get("classification_status")?;
    let (classification, classification_status) =
        parse_stored_classification(stored_classification.as_deref(), &stored_status);
    let is_personal = classification_status == AgentClassificationStatus::Classified
        && classification == Some(AgentClassification::Personal);
    let verdict = verdict_from_row(&row, workspace_id, agent_member_id)?;
    let grant = if verdict.reason.without_direct_grant() {
        None
    } else {
        verdict.grant
    };

    let Some(granter_id) =
        decide_teammate_call_grant_notice(is_personal, agent_active, grant.as_ref(), turned_on)
    else {
        return Ok(None);
    };

    // Only deliver if the granter is still an active non-deleted human workspace admin.
    let granter_is_active_admin: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 \
             FROM member m \
             JOIN workspace_membership wm \
               ON wm.workspace_id = m.workspace_id \
              AND wm.member_id = m.id \
            WHERE m.workspace_id = $1 \
              AND m.id = $2 \
              AND m.kind = 'human' \
              AND m.status = 'active' \
              AND m.deleted_at IS NULL \
              AND wm.role IN ('owner', 'admin') \
         )",
    )
    .bind(workspace_id)
    .bind(granter_id)
    .fetch_one(&mut *conn)
    .await?;
    if !granter_is_active_admin {
        return Ok(None);
    }

    let summary_line = teammate_call_enabled_admin_notice_line(&display_name);
    let dedup_key = format!("teammate_call:{agent_member_id}:{dedup_event_key}");
    let inserted = sqlx::query(
        "INSERT INTO agent_team_memory_notification \
           (workspace_id, recipient_member_id, kind, agent_member_id, \
            actor_member_id, dedup_key, summary_line) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT (workspace_id, recipient_member_id, kind, dedup_key) DO NOTHING \
         RETURNING id, workspace_id, recipient_member_id, kind, \
                   agent_member_id, actor_member_id, summary_line, created_at, read_at",
    )
    .bind(workspace_id)
    .bind(granter_id)
    .bind(TEAM_MEMORY_NOTIF_KIND_TEAMMATE_CALL)
    .bind(agent_member_id)
    .bind(actor_member_id)
    .bind(&dedup_key)
    .bind(&summary_line)
    .fetch_optional(&mut *conn)
    .await?;

    inserted.as_ref().map(notice_from_row).transpose()
}

/// Read the authenticated member's own team-memory admin notifications for
/// merging into the existing inbox read path (`GET /v1/workspaces/{ws}/inbox`).
/// Always binds `recipient_member_id = viewer_member_id`.
pub async fn list_team_memory_admin_notices_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    limit: i64,
) -> Result<Vec<TeamMemoryAdminNotice>, DbError> {
    ensure_ask(conn, workspace_id, viewer_member_id).await?;
    let rows = sqlx::query(
        "SELECT id, workspace_id, recipient_member_id, kind, \
                agent_member_id, actor_member_id, summary_line, created_at, read_at \
           FROM agent_team_memory_notification \
          WHERE workspace_id = $1 \
            AND recipient_member_id = $2 \
            AND public.agent_memory_notice_visible(workspace_id,recipient_member_id,kind,read_at) \
          ORDER BY (kind='agent_default_ask') DESC, created_at DESC, id DESC \
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .bind(limit.clamp(1, 100))
    .fetch_all(&mut *conn)
    .await?;
    rows.iter().map(notice_from_row).collect()
}

/// Count unread team-memory admin notifications for `viewer_member_id`.
pub async fn unread_team_memory_admin_notice_count_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) \
           FROM agent_team_memory_notification \
          WHERE workspace_id = $1 \
            AND recipient_member_id = $2 \
            AND kind <> 'agent_default_ask' \
            AND public.agent_memory_notice_visible(workspace_id,recipient_member_id,kind,read_at) \
            AND read_at IS NULL",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(count)
}

/// Idempotently mark one team-memory admin notification read for its recipient.
/// Returns `Ok(None)` when no row matches `(workspace_id, viewer_member_id, notice_id)`.
pub async fn mark_team_memory_admin_notice_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
    notice_id: Uuid,
) -> Result<Option<DateTime<Utc>>, DbError> {
    let read_at: Option<DateTime<Utc>> = sqlx::query_scalar(
        "UPDATE agent_team_memory_notification \
            SET read_at = COALESCE(read_at, GREATEST(now(), created_at)) \
          WHERE workspace_id = $1 \
            AND recipient_member_id = $2 \
            AND public.agent_memory_notice_visible(workspace_id,recipient_member_id,kind,NULL) \
            AND id = $3 \
          RETURNING read_at",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .bind(notice_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(read_at)
}

/// Mark every unread team-memory admin notification read for `viewer_member_id`.
pub async fn mark_all_team_memory_admin_notices_read_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    viewer_member_id: Uuid,
) -> Result<i64, DbError> {
    let result = sqlx::query(
        "UPDATE agent_team_memory_notification \
            SET read_at = GREATEST(now(), created_at) \
          WHERE workspace_id = $1 \
            AND recipient_member_id = $2 \
            AND kind <> 'agent_default_ask' \
            AND public.agent_memory_notice_visible(workspace_id,recipient_member_id,kind,read_at) \
            AND read_at IS NULL",
    )
    .bind(workspace_id)
    .bind(viewer_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(i64::try_from(result.rows_affected()).unwrap_or(i64::MAX))
}

#[cfg(test)]
mod tests {
    use super::*;

    const WS_A: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0001);
    const WS_B: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0002);
    const AGENT_1: Uuid = Uuid::from_u128(0x6668_0000_0000_4000_8000_0000_0000_0101);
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
            approved_execution_place: Some("server".to_string()),
            approved_connection_id: None,
            approved_device_id: None,
            approved_model_fingerprint: Some("gpt-5".to_string()),
            teammate_device_delivery_allowed: false,
            teammate_device_delivery_by: None,
            teammate_device_delivery_at: None,
            teammate_device_delivery_device_id: None,
            teammate_device_delivery_model: None,
            teammate_device_delivery_connection_id: None,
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

    /// The SQL verdict's codes, one by one: what the status shows and why it refuses. The decision
    /// itself is measured on a real database (`workspace_agent_memory_default_pg`).
    #[test]
    fn verdict_codes_map_to_the_shown_state_and_a_closed_refusal() {
        use AgentMemoryVerdictReason as Reason;
        let live = live_grant(WS_A, AGENT_1);
        let mut owner_off = live.clone();
        owner_off.owner_opted_out = true;
        let mut admin_off = live.clone();
        admin_off.revoked_at = Some(Utc::now());
        for (code, reason, allowed, grant, state, refusal) in [
            (
                "agent_not_found",
                Reason::AgentNotFound,
                false,
                None,
                "not_granted",
                Some(TeamMemoryReadDenyReason::NoGrant),
            ),
            (
                "agent_inactive",
                Reason::AgentInactive,
                false,
                Some(&live),
                "granted",
                Some(TeamMemoryReadDenyReason::AgentInactive),
            ),
            (
                "owner_off",
                Reason::OwnerOff,
                false,
                Some(&owner_off),
                "owner_opted_out",
                Some(TeamMemoryReadDenyReason::OwnerOptedOut),
            ),
            (
                "admin_off",
                Reason::AdminOff,
                false,
                Some(&admin_off),
                "revoked",
                Some(TeamMemoryReadDenyReason::AdminGrantRevoked),
            ),
            (
                "direct_grant",
                Reason::DirectGrant,
                true,
                Some(&live),
                "granted",
                None,
            ),
            (
                "grant_site_changed",
                Reason::GrantSiteChanged,
                false,
                Some(&live),
                "granted",
                Some(TeamMemoryReadDenyReason::GrantSiteChanged),
            ),
            (
                "workspace_default",
                Reason::WorkspaceDefault,
                true,
                None,
                "granted",
                None,
            ),
            (
                "workspace_default_owner_calls",
                Reason::WorkspaceDefaultOwnerCalls,
                true,
                None,
                "granted",
                None,
            ),
            (
                "needs_grant",
                Reason::NeedsGrant,
                false,
                None,
                "not_granted",
                Some(TeamMemoryReadDenyReason::NoGrant),
            ),
            // Ended by "turn every agent off": the old grant is still stored and shows as nothing.
            (
                "needs_grant",
                Reason::NeedsGrant,
                false,
                Some(&live),
                "not_granted",
                Some(TeamMemoryReadDenyReason::AdminGrantMissing),
            ),
            (
                "a code from a later build",
                Reason::Unknown,
                false,
                None,
                "not_granted",
                Some(TeamMemoryReadDenyReason::Unknown),
            ),
        ] {
            assert_eq!(AgentMemoryVerdictReason::from_db(code), reason);
            let verdict = AgentMemoryVerdict {
                allowed,
                reason,
                teammate_device_delivery: false,
                grant: grant.cloned(),
            };
            assert_eq!(verdict.grant_state().as_str(), state, "{code}");
            assert_eq!(
                verdict.read_verdict(),
                refusal.map_or(TeamMemoryReadVerdict::Allow, TeamMemoryReadVerdict::Deny),
                "{code}"
            );
        }
    }

    /// "Turn every agent off" ends the grants before it, and a grant of the same instant (ADR-0196 MG2).
    #[test]
    fn a_grant_not_later_than_the_last_all_off_has_to_be_given_again() {
        let grant = live_grant(WS_A, AGENT_1);
        let granted_at = grant.granted_at.expect("granted");
        let tick = chrono::Duration::microseconds(1);
        for (all_off_at, counts) in [
            (None, true),
            (Some(granted_at - tick), true),
            (Some(granted_at), false),
            (Some(granted_at + tick), false),
        ] {
            let judged = unless_ended_by_all_off(Some(&grant), all_off_at);
            assert_eq!(judged.is_some(), counts, "{all_off_at:?}");
            assert_eq!(
                decide_admin_grant_change(judged, true),
                if counts {
                    AdminGrantTransition::NoOp
                } else {
                    AdminGrantTransition::Grant
                }
            );
        }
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
    /// and resuming after an admin turned the agent off is refused.
    /// Removing `if admin_turned_off` makes the last two assertions immediately red.
    #[test]
    fn r56_owner_resumes_what_the_owner_turned_off_but_never_what_an_admin_did() {
        // Owner can opt out even before any admin grant.
        assert_eq!(
            decide_owner_opt_out_change(None, true, true),
            Ok(OwnerOptOutTransition::SetOptedOut)
        );
        // A workspace that decided no default: no live grant, no resuming — today's answer.
        assert_eq!(
            decide_owner_opt_out_change(None, false, false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume)
        );
        // With nothing turned off there is nothing to resume.
        assert_eq!(
            decide_owner_opt_out_change(None, true, false),
            Ok(OwnerOptOutTransition::NoOp)
        );
        // Turned off by the owner before any grant: the owner may undo it (#8222). Whether the agent
        // reads afterwards is the verdict's answer.
        let mut never_granted = live_grant(WS_A, AGENT_1);
        never_granted.granted_by_member_id = None;
        never_granted.granted_at = None;
        never_granted.owner_opted_out = true;
        assert_eq!(
            decide_owner_opt_out_change(Some(&never_granted), true, false),
            Ok(OwnerOptOutTransition::ClearOptedOut)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&never_granted), false, false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume)
        );

        // Live admin grant: opt-out succeeds, duplicate opt-out is NoOp, resume succeeds,
        // duplicate resume is NoOp.
        let live = live_grant(WS_A, AGENT_1);
        assert_eq!(
            decide_owner_opt_out_change(Some(&live), true, true),
            Ok(OwnerOptOutTransition::SetOptedOut)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&live), true, false),
            Ok(OwnerOptOutTransition::NoOp)
        );

        let mut opted_out = live.clone();
        opted_out.owner_opted_out = true;
        opted_out.owner_opted_out_by = Some(OWNER);
        opted_out.owner_opted_out_at = Some(Utc::now());
        assert_eq!(
            decide_owner_opt_out_change(Some(&opted_out), true, true),
            Ok(OwnerOptOutTransition::NoOp)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&opted_out), true, false),
            Ok(OwnerOptOutTransition::ClearOptedOut)
        );

        // After admin revokes: owner opt-out is still allowed/idempotent,
        // but owner resume MUST be refused (owner cannot undo admin revocation).
        let mut revoked_while_opted_out = opted_out;
        revoked_while_opted_out.revoked_by_member_id = Some(ADMIN);
        revoked_while_opted_out.revoked_at = Some(Utc::now());
        assert_eq!(
            decide_owner_opt_out_change(Some(&revoked_while_opted_out), true, true),
            Ok(OwnerOptOutTransition::NoOp)
        );
        assert_eq!(
            decide_owner_opt_out_change(Some(&revoked_while_opted_out), true, false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume),
            "owner must not resume team memory after workspace admin revoked it"
        );

        let mut revoked_not_opted_out = live;
        revoked_not_opted_out.revoked_by_member_id = Some(ADMIN);
        revoked_not_opted_out.revoked_at = Some(Utc::now());
        assert_eq!(
            decide_owner_opt_out_change(Some(&revoked_not_opted_out), true, false),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume),
            "owner resume after revoke must fail even when owner_opted_out was false"
        );
    }

    #[test]
    fn r57_teammate_device_delivery_requires_local_personal_agent_and_live_grant() {
        let mut live = live_grant(WS_A, AGENT_1);
        assert_eq!(
            decide_teammate_device_delivery_change(false, Some(&live), true),
            Err(TeamMemoryGrantRefusal::DeviceDeliveryRequiresLocalPersonalAgent)
        );
        assert_eq!(
            decide_teammate_device_delivery_change(true, None, true),
            Err(TeamMemoryGrantRefusal::AdminGrantRequiredForOwnerResume)
        );
        assert_eq!(
            decide_teammate_device_delivery_change(true, Some(&live), true),
            Ok(TeammateDeviceDeliveryTransition::Allow)
        );
        assert_eq!(
            decide_teammate_device_delivery_change(true, Some(&live), false),
            Ok(TeammateDeviceDeliveryTransition::NoOp)
        );
        live.teammate_device_delivery_allowed = true;
        assert_eq!(
            decide_teammate_device_delivery_change(true, Some(&live), true),
            Ok(TeammateDeviceDeliveryTransition::NoOp)
        );
        assert_eq!(
            decide_teammate_device_delivery_change(true, Some(&live), false),
            Ok(TeammateDeviceDeliveryTransition::Revoke)
        );
    }

    #[test]
    fn r57_site_device_model_and_connection_drift_requires_reapproval() {
        let conn_a = Uuid::from_u128(0x7788_0001);
        let conn_b = Uuid::from_u128(0x7788_0002);
        let site_a = LiveExecutionSiteBinding {
            execution_place: "local_machine".to_string(),
            connection_id: Some(conn_a),
            device_id: Some("dev-a".to_string()),
            model_fingerprint: "claude_code:hosted-agent".to_string(),
            is_local_personal: true,
        };
        let mut grant = live_grant(WS_A, AGENT_1);
        grant.approved_execution_place = Some("local_machine".to_string());
        grant.approved_connection_id = Some(conn_a);
        grant.approved_device_id = Some("dev-a".to_string());
        grant.approved_model_fingerprint = Some("claude_code:hosted-agent".to_string());
        grant.teammate_device_delivery_allowed = true;
        grant.teammate_device_delivery_device_id = Some("dev-a".to_string());
        grant.teammate_device_delivery_model = Some("claude_code:hosted-agent".to_string());
        grant.teammate_device_delivery_connection_id = Some(conn_a);

        // Matching device + model + connection -> active & NoOp.
        assert!(grant.off_server_binding_matches(&site_a));
        assert_eq!(
            decide_admin_grant_change_for_site(Some(&grant), &site_a, true),
            AdminGrantTransition::NoOp
        );
        assert_eq!(
            decide_teammate_device_delivery_change_for_site(&site_a, Some(&grant), true),
            Ok(TeammateDeviceDeliveryTransition::NoOp)
        );

        // Device changed, model/harness changed, or hosted connection replaced -> binding invalid
        // and admin PUT allow=true transitions to Grant / Allow (re-approval).
        let mut site_new_device = site_a.clone();
        site_new_device.device_id = Some("dev-b".to_string());
        let mut site_new_model = site_a.clone();
        site_new_model.model_fingerprint = "codex:hosted-agent".to_string();
        let mut site_new_conn = site_a.clone();
        site_new_conn.connection_id = Some(conn_b);

        for drifted in [&site_new_device, &site_new_model, &site_new_conn] {
            assert!(!grant.off_server_binding_matches(drifted));
            assert_eq!(
                decide_admin_grant_change_for_site(Some(&grant), drifted, true),
                AdminGrantTransition::Grant
            );
            assert_eq!(
                decide_teammate_device_delivery_change_for_site(drifted, Some(&grant), true),
                Ok(TeammateDeviceDeliveryTransition::Allow)
            );
        }

        // Server-approved agent moving to external connection requires main re-approval.
        let srv_grant = live_grant(WS_A, AGENT_1);
        let ext_site = LiveExecutionSiteBinding {
            execution_place: "external_connection".to_string(),
            connection_id: Some(conn_a),
            device_id: None,
            model_fingerprint: "hosted-agent".to_string(),
            is_local_personal: false,
        };
        assert!(!srv_grant.off_server_binding_matches(&ext_site));
        assert_eq!(
            decide_admin_grant_change_for_site(Some(&srv_grant), &ext_site, true),
            AdminGrantTransition::Grant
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
        // An agent nobody granted can be turned off: it may be reading by the workspace default (#8222).
        assert_eq!(
            decide_admin_grant_change(None, false),
            AdminGrantTransition::Revoke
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

    #[test]
    fn grant_state_resolves_all_four_closed_states() {
        assert_eq!(resolve_grant_state(None), TeamMemoryGrantState::NotGranted);

        let live = live_grant(WS_A, AGENT_1);
        assert_eq!(
            resolve_grant_state(Some(&live)),
            TeamMemoryGrantState::Granted
        );

        let mut owner_off = live.clone();
        owner_off.owner_opted_out = true;
        owner_off.owner_opted_out_by = Some(OWNER);
        owner_off.owner_opted_out_at = Some(Utc::now());
        assert_eq!(
            resolve_grant_state(Some(&owner_off)),
            TeamMemoryGrantState::OwnerOptedOut
        );

        let mut revoked = live.clone();
        revoked.revoked_by_member_id = Some(ADMIN);
        revoked.revoked_at = Some(Utc::now());
        assert_eq!(
            resolve_grant_state(Some(&revoked)),
            TeamMemoryGrantState::Revoked
        );

        // Revoked takes precedence over owner opt-out because owner cannot resume.
        let mut revoked_and_off = owner_off;
        revoked_and_off.revoked_by_member_id = Some(ADMIN);
        revoked_and_off.revoked_at = Some(Utc::now());
        assert_eq!(
            resolve_grant_state(Some(&revoked_and_off)),
            TeamMemoryGrantState::Revoked
        );

        // Preemptive owner opt-out before any admin grant reports OwnerOptedOut.
        let preemptive_off = AgentTeamMemoryGrant {
            workspace_id: WS_A,
            agent_member_id: AGENT_1,
            granted_by_member_id: None,
            granted_at: None,
            revoked_by_member_id: None,
            revoked_at: None,
            owner_opted_out: true,
            owner_opted_out_by: Some(OWNER),
            owner_opted_out_at: Some(Utc::now()),
            approved_execution_place: None,
            approved_connection_id: None,
            approved_device_id: None,
            approved_model_fingerprint: None,
            teammate_device_delivery_allowed: false,
            teammate_device_delivery_by: None,
            teammate_device_delivery_at: None,
            teammate_device_delivery_device_id: None,
            teammate_device_delivery_model: None,
            teammate_device_delivery_connection_id: None,
        };
        assert_eq!(
            resolve_grant_state(Some(&preemptive_off)),
            TeamMemoryGrantState::OwnerOptedOut
        );
    }

    #[test]
    fn model_license_owner_and_callable_by_cover_every_agent_shape() {
        // Owner key / local alias / personal external -> Owner.
        assert_eq!(
            resolve_model_license_owner(true, false, false, false, AgentAuthLocation::ServerVault),
            ModelLicenseOwner::Owner
        );
        assert_eq!(
            resolve_model_license_owner(false, true, true, false, AgentAuthLocation::LocalDevice),
            ModelLicenseOwner::Owner
        );
        assert_eq!(
            resolve_model_license_owner(
                false,
                false,
                false,
                true,
                AgentAuthLocation::ExternalProvider
            ),
            ModelLicenseOwner::Owner
        );
        // Team server vault / co-hosted Hermes -> Team.
        assert_eq!(
            resolve_model_license_owner(false, false, false, false, AgentAuthLocation::ServerVault),
            ModelLicenseOwner::Team
        );
        assert_eq!(
            resolve_model_license_owner(false, false, false, false, AgentAuthLocation::Hermes),
            ModelLicenseOwner::Team
        );
        // Team external connection -> ExternalRuntime.
        assert_eq!(
            resolve_model_license_owner(
                false,
                false,
                false,
                false,
                AgentAuthLocation::ExternalProvider
            ),
            ModelLicenseOwner::ExternalRuntime
        );

        // Callable-by: connector owner forces OwnerOnly; personal external reads per-channel/DM flag.
        assert_eq!(
            resolve_callable_by(AgentInvocationScope::Workspace, true, false, false),
            TeamMemoryCallableBy::OwnerOnly
        );
        assert_eq!(
            resolve_callable_by(AgentInvocationScope::Workspace, false, true, false),
            TeamMemoryCallableBy::OwnerOnly
        );
        assert_eq!(
            resolve_callable_by(AgentInvocationScope::Workspace, false, true, true),
            TeamMemoryCallableBy::Teammates
        );
        assert_eq!(
            resolve_callable_by(AgentInvocationScope::OwnerOnly, false, false, false),
            TeamMemoryCallableBy::OwnerOnly
        );
        assert_eq!(
            resolve_callable_by(AgentInvocationScope::Workspace, false, false, false),
            TeamMemoryCallableBy::Teammates
        );
    }

    #[test]
    fn decide_teammate_call_grant_notice_fires_only_on_live_granted_personal_agent_turn_on() {
        let live = live_grant(WS_A, AGENT_1);
        assert_eq!(
            decide_teammate_call_grant_notice(true, true, Some(&live), true),
            Some(ADMIN)
        );
        // Same value re-save (turned_on = false) -> None.
        assert_eq!(
            decide_teammate_call_grant_notice(true, true, Some(&live), false),
            None
        );
        // No grant -> None.
        assert_eq!(
            decide_teammate_call_grant_notice(true, true, None, true),
            None
        );
        // Revoked grant -> None.
        let mut revoked = live.clone();
        revoked.revoked_by_member_id = Some(ADMIN);
        revoked.revoked_at = Some(Utc::now());
        assert_eq!(
            decide_teammate_call_grant_notice(true, true, Some(&revoked), true),
            None
        );
        // Team agent or inactive agent -> None.
        assert_eq!(
            decide_teammate_call_grant_notice(false, true, Some(&live), true),
            None
        );
        assert_eq!(
            decide_teammate_call_grant_notice(true, false, Some(&live), true),
            None
        );
    }

    #[test]
    fn admin_notice_summary_lines_are_bounded_sanitized_and_free_of_memory_content() {
        let rollout = rollout_admin_notice_line();
        assert!(!rollout.is_empty());
        assert!(
            rollout.len() <= 280,
            "rollout line bytes: {}",
            rollout.len()
        );
        assert!(!rollout.chars().any(char::is_control));

        let line = teammate_call_enabled_admin_notice_line("  내 비서\n\t봇  ");
        assert!(!line.is_empty());
        assert!(line.len() <= 280, "teammate line bytes: {}", line.len());
        assert!(!line.chars().any(char::is_control));
        assert!(line.contains("내 비서봇"), "{line}");

        let long = teammate_call_enabled_admin_notice_line(&"가".repeat(200));
        assert!(long.len() <= 280, "truncated line bytes: {}", long.len());

        let blank = teammate_call_enabled_admin_notice_line("   ");
        assert!(blank.contains("개인 에이전트"), "{blank}");
    }

    #[test]
    fn grant_model_resolution_covers_all_seven_cases_placeholders_and_viewer_visibility() {
        let empty_settings = json!({});
        let allow_settings = json!({
            "allowed_agent_models": ["gpt-5.6-sol", "claude-opus-4-6"]
        });

        // Case 1a: shared runner team agent with allowed model_pref (even when base is instance_default
        // AND a team default AI model_id is available -> profile pin MUST NOT be replaced).
        let c1_pref_over_default = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Team),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "team-ai-default",
            base_model_source: ModelSource::InstanceDefault,
            model_pref: Some("claude-opus-4-6"),
            workspace_settings: &allow_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: Some("gpt-team-default-live"),
        });
        assert_eq!(
            c1_pref_over_default,
            TeamMemoryGrantModel::Known("claude-opus-4-6".to_string())
        );

        // Case 1b: shared runner team agent with disallowed model_pref falls back to base_model.
        let c1_fallback_base = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Team),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "gpt-5.6-sol",
            base_model_source: ModelSource::Agent,
            model_pref: Some("disallowed-model"),
            workspace_settings: &allow_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: Some("gpt-team-default-live"),
        });
        assert_eq!(
            c1_fallback_base,
            TeamMemoryGrantModel::Known("gpt-5.6-sol".to_string())
        );

        // Case 1c: dedicated runner team agent with own model.
        let c1_dedicated = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::DedicatedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Team),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "claude-sonnet-4-6",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c1_dedicated,
            TeamMemoryGrantModel::Known("claude-sonnet-4-6".to_string())
        );

        // Case 1d: unconfigured workspace uses the exact same provider-catalog widening as execution.
        let c1_catalog = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Team),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "gpt-5.6-sol",
            base_model_source: ModelSource::Agent,
            model_pref: Some("gpt-5.6-luna"),
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c1_catalog,
            TeamMemoryGrantModel::Known("gpt-5.6-luna".to_string())
        );

        // Case 2: co-hosted Hermes with a pinned (provider, model) pair.
        let c2_hermes_pinned = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SameServer,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Team),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "hermes-agent",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: Some("anthropic"),
            hermes_pin_model_id: Some("claude-sonnet-4-6"),
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c2_hermes_pinned,
            TeamMemoryGrantModel::Known("claude-sonnet-4-6".to_string())
        );

        // Case 3: co-hosted Hermes without a complete pinned pair -> hermes_default
        // (ignores bare agent.model / model_pref and never queries Hermes).
        for (prov, model) in [
            (None, None),
            (Some("anthropic"), None),
            (None, Some("claude-sonnet-4-6")),
            (Some("  "), Some("claude-sonnet-4-6")),
        ] {
            let c3 = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::SameServer,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Team),
                viewer_is_owner: false,
                viewer_is_workspace_admin: true,
                base_model: "claude-sonnet-4-6",
                base_model_source: ModelSource::Agent,
                model_pref: Some("claude-opus-4-6"),
                workspace_settings: &allow_settings,
                team_key_models: None,
                hermes_pin_model_provider: prov,
                hermes_pin_model_id: model,
                team_default_ai_model_id: Some("gpt-team-default-live"),
            });
            assert_eq!(
                c3,
                TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::HermesDefault),
                "provider={prov:?} model={model:?} must resolve to hermes_default"
            );
        }

        // Case 4 / D-3: team default AI (model_source = instance_default, no applied model_pref).
        // - Admin with valid model_id -> Known(model_id)
        // - Admin with missing/blank model_id -> Unknown(TeamDefaultAi)
        // - Admin with placeholder model_id -> Unknown(Unknown)
        // - Non-admin owner -> Unknown(TeamDefaultAi) even if a value were supplied
        for pref in [None, Some("disallowed-model")] {
            let c4_admin_open = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::SharedRunner,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Team),
                viewer_is_owner: false,
                viewer_is_workspace_admin: true,
                base_model: "team-ai-default",
                base_model_source: ModelSource::InstanceDefault,
                model_pref: pref,
                workspace_settings: &allow_settings,
                team_key_models: None,
                hermes_pin_model_provider: None,
                hermes_pin_model_id: None,
                team_default_ai_model_id: Some("gpt-team-default-live"),
            });
            assert_eq!(
                c4_admin_open,
                TeamMemoryGrantModel::Known("gpt-team-default-live".to_string())
            );

            for absent in [None, Some(""), Some("   ")] {
                let c4_admin_absent = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                    execution_place: AgentExecutionPlace::SharedRunner,
                    classification_status: AgentClassificationStatus::Classified,
                    classification: Some(AgentClassification::Team),
                    viewer_is_owner: false,
                    viewer_is_workspace_admin: true,
                    base_model: "team-ai-default",
                    base_model_source: ModelSource::InstanceDefault,
                    model_pref: pref,
                    workspace_settings: &allow_settings,
                    team_key_models: None,
                    hermes_pin_model_provider: None,
                    hermes_pin_model_id: None,
                    team_default_ai_model_id: absent,
                });
                assert_eq!(
                    c4_admin_absent,
                    TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::TeamDefaultAi)
                );
            }

            let c4_non_admin_owner = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::SharedRunner,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Personal),
                viewer_is_owner: true,
                viewer_is_workspace_admin: false,
                base_model: "team-ai-default",
                base_model_source: ModelSource::InstanceDefault,
                model_pref: pref,
                workspace_settings: &allow_settings,
                team_key_models: None,
                hermes_pin_model_provider: None,
                hermes_pin_model_id: None,
                team_default_ai_model_id: Some("gpt-team-default-live"),
            });
            assert_eq!(
                c4_non_admin_owner,
                TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::TeamDefaultAi),
                "non-admin owner must never see team_default_ai model_id"
            );
        }

        // Case 5 / D-2: server-side personal & pending agents — same-workspace admin and owner
        // both see the verified model name; non-owner non-admin still fails closed to owner_only.
        let c5_admin = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Personal),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "claude-personal-secret-4-6",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c5_admin,
            TeamMemoryGrantModel::Known("claude-personal-secret-4-6".to_string())
        );
        let c5_neither = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Personal),
            viewer_is_owner: false,
            viewer_is_workspace_admin: false,
            base_model: "claude-personal-secret-4-6",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c5_neither,
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly)
        );
        let c5_admin_personal_default =
            resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::SharedRunner,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Personal),
                viewer_is_owner: false,
                viewer_is_workspace_admin: true,
                base_model: "team-ai-default",
                base_model_source: ModelSource::InstanceDefault,
                model_pref: None,
                workspace_settings: &empty_settings,
                team_key_models: None,
                hermes_pin_model_provider: None,
                hermes_pin_model_id: None,
                team_default_ai_model_id: Some("gpt-team-default-live"),
            });
        assert_eq!(
            c5_admin_personal_default,
            TeamMemoryGrantModel::Known("gpt-team-default-live".to_string())
        );
        let c5_owner = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Personal),
            viewer_is_owner: true,
            viewer_is_workspace_admin: false,
            base_model: "claude-personal-secret-4-6",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c5_owner,
            TeamMemoryGrantModel::Known("claude-personal-secret-4-6".to_string())
        );

        // Case 5 (pending classification): open to same-workspace admin and owner under D-2,
        // still closed to non-owner non-admin.
        let c5_pending_admin = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Pending,
            classification: None,
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "claude-pending-model",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c5_pending_admin,
            TeamMemoryGrantModel::Known("claude-pending-model".to_string())
        );
        let c5_pending_owner = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Pending,
            classification: None,
            viewer_is_owner: true,
            viewer_is_workspace_admin: false,
            base_model: "claude-pending-model",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &empty_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: None,
        });
        assert_eq!(
            c5_pending_owner,
            TeamMemoryGrantModel::Known("claude-pending-model".to_string())
        );

        // Case 6: local machine -> local_machine for both admin and owner.
        for (viewer_is_owner, viewer_is_workspace_admin) in
            [(false, true), (true, false), (true, true)]
        {
            let c6 = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::LocalMachine,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Personal),
                viewer_is_owner,
                viewer_is_workspace_admin,
                base_model: "hosted-agent",
                base_model_source: ModelSource::Agent,
                model_pref: None,
                workspace_settings: &empty_settings,
                team_key_models: None,
                hermes_pin_model_provider: None,
                hermes_pin_model_id: None,
                team_default_ai_model_id: Some("gpt-team-default-live"),
            });
            assert_eq!(
                c6,
                TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::LocalMachine)
            );
        }

        // Case 7: external connection -> external_runtime for both admin and owner.
        for (viewer_is_owner, viewer_is_workspace_admin) in
            [(false, true), (true, false), (true, true)]
        {
            let c7 = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::ExternalConnection,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Team),
                viewer_is_owner,
                viewer_is_workspace_admin,
                base_model: "hosted-agent",
                base_model_source: ModelSource::Agent,
                model_pref: None,
                workspace_settings: &empty_settings,
                team_key_models: None,
                hermes_pin_model_provider: None,
                hermes_pin_model_id: None,
                team_default_ai_model_id: Some("gpt-team-default-live"),
            });
            assert_eq!(
                c7,
                TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::ExternalRuntime)
            );
        }

        // Placeholder filter (one central place): no placeholder or blank ever leaves as Known,
        // including values coming from team_default_ai_model_id.
        for placeholder in [
            "hosted-agent",
            "hermes-agent",
            "team-ai-default",
            "HERMES-AGENT",
            "  hosted-agent  ",
            "",
            "   ",
        ] {
            let c1_ph = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                execution_place: AgentExecutionPlace::SharedRunner,
                classification_status: AgentClassificationStatus::Classified,
                classification: Some(AgentClassification::Team),
                viewer_is_owner: false,
                viewer_is_workspace_admin: true,
                base_model: placeholder,
                base_model_source: ModelSource::Agent,
                model_pref: None,
                workspace_settings: &empty_settings,
                team_key_models: None,
                hermes_pin_model_provider: None,
                hermes_pin_model_id: None,
                team_default_ai_model_id: None,
            });
            assert_eq!(
                c1_ph,
                TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::Unknown),
                "placeholder `{placeholder}` in case 1 must yield Unknown"
            );
            if !placeholder.trim().is_empty() {
                let c2_ph = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                    execution_place: AgentExecutionPlace::SameServer,
                    classification_status: AgentClassificationStatus::Classified,
                    classification: Some(AgentClassification::Team),
                    viewer_is_owner: false,
                    viewer_is_workspace_admin: true,
                    base_model: "hermes-agent",
                    base_model_source: ModelSource::Agent,
                    model_pref: None,
                    workspace_settings: &empty_settings,
                    team_key_models: None,
                    hermes_pin_model_provider: Some("anthropic"),
                    hermes_pin_model_id: Some(placeholder),
                    team_default_ai_model_id: None,
                });
                assert_eq!(
                    c2_ph,
                    TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::Unknown),
                    "placeholder `{placeholder}` in case 2 must yield Unknown"
                );
                let c4_ph = resolve_team_memory_grant_model(&TeamMemoryGrantModelInput {
                    execution_place: AgentExecutionPlace::SharedRunner,
                    classification_status: AgentClassificationStatus::Classified,
                    classification: Some(AgentClassification::Team),
                    viewer_is_owner: false,
                    viewer_is_workspace_admin: true,
                    base_model: "team-ai-default",
                    base_model_source: ModelSource::InstanceDefault,
                    model_pref: None,
                    workspace_settings: &empty_settings,
                    team_key_models: None,
                    hermes_pin_model_provider: None,
                    hermes_pin_model_id: None,
                    team_default_ai_model_id: Some(placeholder),
                });
                assert_eq!(
                    c4_ph,
                    TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::Unknown),
                    "placeholder `{placeholder}` in D-3 team_default_ai must yield Unknown"
                );
            }
            assert_eq!(
                TeamMemoryGrantModel::Known(placeholder.to_string()).to_wire_fields(),
                (None, Some("unknown"))
            );
        }

        // Wire XOR invariant: strictly one of (modelName, modelUnknownReason) is Some.
        assert_eq!(
            TeamMemoryGrantModel::Known("gpt-5.6-sol".to_string()).to_wire_fields(),
            (Some("gpt-5.6-sol".to_string()), None)
        );
        for reason in TeamMemoryModelUnknownReason::ALL {
            let (name, unknown_reason) = TeamMemoryGrantModel::Unknown(reason).to_wire_fields();
            assert_eq!(name, None);
            assert_eq!(unknown_reason, Some(reason.as_str()));
        }
    }

    #[test]
    fn grant_model_rollback_switches_close_d2_and_d3_independently_and_preserve_profile_pins() {
        let allow_settings = json!({
            "allowed_agent_models": ["m-profile-pinned", "m-team-own"]
        });

        let personal_own = TeamMemoryGrantModelInput {
            execution_place: AgentExecutionPlace::SharedRunner,
            classification_status: AgentClassificationStatus::Classified,
            classification: Some(AgentClassification::Personal),
            viewer_is_owner: false,
            viewer_is_workspace_admin: true,
            base_model: "m-personal-secret",
            base_model_source: ModelSource::Agent,
            model_pref: None,
            workspace_settings: &allow_settings,
            team_key_models: None,
            hermes_pin_model_provider: None,
            hermes_pin_model_id: None,
            team_default_ai_model_id: Some("m-team-default-live"),
        };
        let personal_default_ai = TeamMemoryGrantModelInput {
            base_model: "team-ai-default",
            base_model_source: ModelSource::InstanceDefault,
            ..personal_own
        };
        let personal_profile_pinned = TeamMemoryGrantModelInput {
            base_model: "team-ai-default",
            base_model_source: ModelSource::InstanceDefault,
            model_pref: Some("m-profile-pinned"),
            ..personal_own
        };
        let team_default_ai = TeamMemoryGrantModelInput {
            classification: Some(AgentClassification::Team),
            base_model: "team-ai-default",
            base_model_source: ModelSource::InstanceDefault,
            ..personal_own
        };
        let team_profile_pinned = TeamMemoryGrantModelInput {
            classification: Some(AgentClassification::Team),
            base_model: "team-ai-default",
            base_model_source: ModelSource::InstanceDefault,
            model_pref: Some("m-profile-pinned"),
            ..personal_own
        };

        // Current (D-2 & D-3 open): personal, team default AI, and profile-pinned all resolve;
        // profile-pinned NEVER becomes team default AI.
        assert_eq!(
            resolve_team_memory_grant_model(&personal_own),
            TeamMemoryGrantModel::Known("m-personal-secret".to_string())
        );
        assert_eq!(
            resolve_team_memory_grant_model(&personal_default_ai),
            TeamMemoryGrantModel::Known("m-team-default-live".to_string())
        );
        assert_eq!(
            resolve_team_memory_grant_model(&personal_profile_pinned),
            TeamMemoryGrantModel::Known("m-profile-pinned".to_string())
        );
        assert_eq!(
            resolve_team_memory_grant_model(&team_default_ai),
            TeamMemoryGrantModel::Known("m-team-default-live".to_string())
        );
        assert_eq!(
            resolve_team_memory_grant_model(&team_profile_pinned),
            TeamMemoryGrantModel::Known("m-profile-pinned".to_string())
        );

        // Close D-2 only: non-owner admin gets owner_only BEFORE inspecting model/default config;
        // team agents and owner's own R56 view stay intact.
        let d2_closed = TeamMemoryGrantModelPolicy {
            open_personal_for_admin: false,
            open_team_default_for_admin: true,
        };
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&personal_own, d2_closed),
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly)
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&personal_default_ai, d2_closed),
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly)
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&team_default_ai, d2_closed),
            TeamMemoryGrantModel::Known("m-team-default-live".to_string())
        );
        let owner_view = TeamMemoryGrantModelInput {
            viewer_is_owner: true,
            viewer_is_workspace_admin: false,
            ..personal_own
        };
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&owner_view, d2_closed),
            TeamMemoryGrantModel::Known("m-personal-secret".to_string())
        );

        // Close D-3 only: instance_default returns team_default_ai, while personal own model
        // and profile-pinned models stay Known.
        let d3_closed = TeamMemoryGrantModelPolicy {
            open_personal_for_admin: true,
            open_team_default_for_admin: false,
        };
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&team_default_ai, d3_closed),
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::TeamDefaultAi)
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&personal_default_ai, d3_closed),
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::TeamDefaultAi)
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&personal_own, d3_closed),
            TeamMemoryGrantModel::Known("m-personal-secret".to_string())
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(&team_profile_pinned, d3_closed),
            TeamMemoryGrantModel::Known("m-profile-pinned".to_string())
        );

        // Close both (pre-#7462 behavior): personal -> owner_only, team default -> team_default_ai.
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(
                &personal_own,
                TeamMemoryGrantModelPolicy::CLOSED
            ),
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::OwnerOnly)
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(
                &team_default_ai,
                TeamMemoryGrantModelPolicy::CLOSED
            ),
            TeamMemoryGrantModel::Unknown(TeamMemoryModelUnknownReason::TeamDefaultAi)
        );
        assert_eq!(
            resolve_team_memory_grant_model_with_policy(
                &team_profile_pinned,
                TeamMemoryGrantModelPolicy::CLOSED
            ),
            TeamMemoryGrantModel::Known("m-profile-pinned".to_string())
        );
    }
}
