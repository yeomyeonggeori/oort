//! Agent identity + profile: how an agent becomes a first-class member (B5.2).
//!
//! Measured against Swift `AgentRoutes.createAgentIdentity` (:98-183) and
//! `AgentProfileRoutes` (:115-367). This is the surface the packet calls
//! "에이전트 초대": in momo there is no bot to install, so inviting an agent is
//! creating a `member` with `kind='agent'` (invariant #5) and then adding it to
//! channels through the ordinary membership route.
//!
//! ## Three boundaries this module keeps
//!
//! 1. **Creation stops at the workspace identity boundary.** No channel
//!    membership and no credential are issued here — Swift's own header says so,
//!    and both are separate, explicit decisions. That is also why creating an
//!    agent does not make it mentionable *yet*: it has to be added to a channel
//!    first, which is exactly the state
//!    [`crate::mention::MentionCandidate::is_channel_member`] reports on.
//! 2. **No credential ever enters a stored field.** [`reject_credential_shaped_fields`]
//!    walks `config` / `profile.triggers` and refuses anything credential-shaped
//!    (ADR-0004: provider credentials do not flow into momo rows).
//! 3. **The `audit_log` row is the caller's**, written through `momo_db::audit`
//!    in the same transaction — the same split `routes::agent_runs` already uses.
//!
//! The `workspace_ban` predicate is deliberately **not** re-implemented here:
//! `momo_settings::is_handle_banned_in_tx` owns that table, and a second copy
//! would be a second answer to "may this handle exist".

use momo_db::DbError;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};
use std::sync::Arc;
use uuid::Uuid;

use crate::classification::AgentRegistrationMetadata;
use crate::effort::{known_level, supports, MAX_EFFORT_LENGTH};
use crate::mention::{allowed_agent_models, profile_may_hold};
use crate::team_key_models::{load_team_key_models_in_tx, TeamKeyModels, ANSWERS_ON_TEAM_KEYS_SQL};

/// Fragments that make a JSON key credential-shaped — Swift
/// `AgentCredentialFieldPolicy.forbiddenFragments` (:5-9), verbatim.
const FORBIDDEN_KEY_FRAGMENTS: [&str; 13] = [
    "credential",
    "accesstoken",
    "refreshtoken",
    "oauthtoken",
    "authorization",
    "clientsecret",
    "privatekey",
    "password",
    "bearertoken",
    "apikey",
    "codexaccess",
    "codexrefresh",
    "openaioauth",
];

pub const MODEL_MAX_CHARS: usize = 200;
pub const SYSTEM_PROMPT_MAX_BYTES: usize = 32_768;
pub const CONFIG_MAX_BYTES: usize = 65_536;
pub const INSTRUCTIONS_MAX_BYTES: usize = 8_192;
pub const TRIGGERS_MAX_BYTES: usize = 8_192;
pub const ENABLED_TOOLS_MAX: usize = 128;
pub const ENABLED_TOOL_NAME_MAX_CHARS: usize = 200;

/// The tools a **new** agent's profile starts with when its creator did not
/// say (GC-8, #2949, planner 2026-09-27).
///
/// Only `card_suggest`: it changes no server state (ADR-0186 D3 risk `none`)
/// and it is the one catalog tool whose name exemption from approval makes the
/// profile its only switch (`tools::exempt_tool_not_enabled`). An agent a
/// person asks 「내 클로드 구독 연결해 줘」 should answer with the card from its
/// first turn, not after an operator discovers a toggle.
///
/// This is a **create-time** default, written into the row, never a read-time
/// one: the hub reads `enabledTools` back from the row, so what it shows is
/// what runs, and an operator who saves a list without it (`[]` included)
/// turns it off for good. A profile PUT that omits `enabledTools` still means
/// `[]` — the default is not re-applied on edit.
pub const DEFAULT_ENABLED_TOOLS: &[&str] = &[crate::tools::CARD_SUGGEST];

/// [`DEFAULT_ENABLED_TOOLS`] as the owned list the validator takes.
pub fn default_enabled_tools() -> Vec<String> {
    DEFAULT_ENABLED_TOOLS
        .iter()
        .map(|tool| tool.to_string())
        .collect()
}

/// Every way a create/profile body can be malformed, with Swift's wording so a
/// client that already renders the Swift server's errors needs no second
/// vocabulary.
#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum AgentSpecInvalid {
    #[error("model must contain 1...200 characters")]
    Model,
    #[error("systemPrompt must be at most 32768 bytes")]
    SystemPrompt,
    #[error("config must be at most 65536 bytes")]
    ConfigTooLarge,
    #[error("config must be a JSON object")]
    ConfigShape,
    #[error("credential-shaped field is forbidden at {0}")]
    CredentialShaped(String),
    #[error("instructions must be at most 8192 bytes")]
    Instructions,
    #[error("modelPref must contain 1...200 characters")]
    ModelPref,
    #[error("effortPref must be one of low, medium, high, xhigh, max")]
    EffortPref,
    #[error("effortPref '{level}' is not supported by modelPref '{model}'")]
    EffortPrefUnsupported { level: String, model: String },
    #[error("enabledTools must contain at most 128 entries")]
    EnabledToolsCount,
    #[error("enabledTools entries must be unique non-empty names")]
    EnabledToolsEntries,
    #[error("triggers must contain mention=true and only optional schedule")]
    Triggers,
    #[error("triggers must be at most 8192 bytes")]
    TriggersTooLarge,
    #[error("modelPref is not in workspace.settings.allowed_agent_models")]
    ModelPrefNotAllowed,
}

/// Refuse any object key whose normalized spelling contains a credential
/// fragment, at any depth — Swift `rejectCredentialShapedFields` (:11-34).
///
/// Normalization strips every non-alphanumeric character and lowercases, so
/// `API_KEY`, `api-key` and `apiKey` are one key to this check. Without that,
/// the policy would be a spelling test rather than a policy.
pub fn reject_credential_shaped_fields(value: &Value, path: &str) -> Result<(), AgentSpecInvalid> {
    match value {
        Value::Object(object) => {
            for (key, child) in object {
                let normalized: String = key
                    .to_lowercase()
                    .chars()
                    .filter(|c| c.is_alphanumeric())
                    .collect();
                if FORBIDDEN_KEY_FRAGMENTS
                    .iter()
                    .any(|fragment| normalized.contains(fragment))
                {
                    return Err(AgentSpecInvalid::CredentialShaped(format!("{path}.{key}")));
                }
                reject_credential_shaped_fields(child, &format!("{path}.{key}"))?;
            }
            Ok(())
        }
        Value::Array(values) => {
            for (index, child) in values.iter().enumerate() {
                reject_credential_shaped_fields(child, &format!("{path}[{index}]"))?;
            }
            Ok(())
        }
        _ => Ok(()),
    }
}

/// Where an agent's model comes from (#3147, ADR-0147 증보 2026-09-29).
///
/// `agent.model` is `NOT NULL`, so the column alone cannot tell "the operator
/// picked this model" from "the placeholder stored because nothing was picked".
/// The source says which one it is, and it travels on the `agent_job` payload
/// (`model_source`) so the worker never has to guess from the model's name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelSource {
    /// The agent's own choice (its `model`, an applied `model_pref`, or an
    /// explicit request `routing.model`). The team's 「기본 AI」 row never applies.
    Agent,
    /// The agent follows the instance default: the team's 「기본 AI」 row applies,
    /// and `model` is only what runs when the row names no model.
    InstanceDefault,
}

impl ModelSource {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Agent => "agent",
            Self::InstanceDefault => "instance_default",
        }
    }

    /// The closed vocabulary; anything else is not a source.
    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "agent" => Some(Self::Agent),
            "instance_default" => Some(Self::InstanceDefault),
            _ => None,
        }
    }

    /// A stored column value. An unknown value reads as the agent's own choice —
    /// the fail-closed direction (the team row is not applied to a model nobody
    /// declared as a default); the column CHECK keeps that unreachable.
    pub fn from_column(raw: &str) -> Self {
        Self::parse(raw).unwrap_or(Self::Agent)
    }
}

/// Swift `AgentRoutes.normalizedModel` (:88-94).
pub fn normalized_model(raw: &str) -> Result<String, AgentSpecInvalid> {
    let value = raw.trim();
    let length = value.chars().count();
    if length == 0 || length > MODEL_MAX_CHARS {
        return Err(AgentSpecInvalid::Model);
    }
    Ok(value.to_string())
}

/// Swift `AgentRoutes.normalizedSystemPrompt` (:185-193). A blank prompt is
/// `None`, not `Some("")` — an empty section in the effective prompt would be
/// noise the model has to read.
pub fn normalized_system_prompt(raw: Option<&str>) -> Result<Option<String>, AgentSpecInvalid> {
    let Some(raw) = raw else { return Ok(None) };
    let value = raw.trim();
    if value.is_empty() {
        return Ok(None);
    }
    if value.len() > SYSTEM_PROMPT_MAX_BYTES {
        return Err(AgentSpecInvalid::SystemPrompt);
    }
    Ok(Some(value.to_string()))
}

/// Swift `AgentRoutes.validatedConfig` (:249-257): an object, credential-free,
/// under the byte ceiling.
pub fn validated_config(raw: Option<&Value>) -> Result<Value, AgentSpecInvalid> {
    let config = match raw {
        None | Some(Value::Null) => Value::Object(Map::new()),
        Some(value) => value.clone(),
    };
    if !config.is_object() {
        return Err(AgentSpecInvalid::ConfigShape);
    }
    reject_credential_shaped_fields(&config, "config")?;
    if serde_json::to_string(&config)
        .map(|text| text.len())
        .unwrap_or(usize::MAX)
        > CONFIG_MAX_BYTES
    {
        return Err(AgentSpecInvalid::ConfigTooLarge);
    }
    Ok(config)
}

/// A validated `agent_profile` body — Swift `ValidatedAgentProfile` (:553-560).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentProfileSpec {
    pub instructions: String,
    pub model_pref: Option<String>,
    pub effort_pref: Option<String>,
    pub enabled_tools: Vec<String>,
    pub triggers: Value,
}

/// Swift `AgentProfileValidation.validate` (:479-521).
///
/// `triggers` defaults to `{"mention": true}` and `mention` may not be turned
/// off: v0 has exactly one executor, and a profile that claimed a `schedule`
/// trigger without one would be a promise the server cannot keep (the column
/// comment in migration 036 says so).
pub fn validate_agent_profile(
    instructions: &str,
    model_pref: Option<&str>,
    effort_pref: Option<&str>,
    enabled_tools: &[String],
    triggers: Option<&Value>,
) -> Result<AgentProfileSpec, AgentSpecInvalid> {
    if instructions.len() > INSTRUCTIONS_MAX_BYTES {
        return Err(AgentSpecInvalid::Instructions);
    }
    let model_pref = match model_pref.map(str::trim) {
        None => None,
        Some(value) => {
            let length = value.chars().count();
            if length == 0 || length > MODEL_MAX_CHARS {
                return Err(AgentSpecInvalid::ModelPref);
            }
            Some(value.to_string())
        }
    };
    let effort_pref = normalized_effort_pref(effort_pref, model_pref.as_deref())?;

    if enabled_tools.len() > ENABLED_TOOLS_MAX {
        return Err(AgentSpecInvalid::EnabledToolsCount);
    }
    let tools: Vec<String> = enabled_tools
        .iter()
        .map(|tool| tool.trim().to_string())
        .collect();
    let all_shaped = tools
        .iter()
        .all(|tool| !tool.is_empty() && tool.chars().count() <= ENABLED_TOOL_NAME_MAX_CHARS);
    let mut unique = tools.clone();
    unique.sort();
    unique.dedup();
    if !all_shaped || unique.len() != tools.len() {
        return Err(AgentSpecInvalid::EnabledToolsEntries);
    }

    let triggers = triggers
        .cloned()
        .unwrap_or_else(|| json!({"mention": true}));
    let object = triggers.as_object().ok_or(AgentSpecInvalid::Triggers)?;
    if object.get("mention") != Some(&Value::Bool(true))
        || object
            .keys()
            .any(|key| key != "mention" && key != "schedule")
    {
        return Err(AgentSpecInvalid::Triggers);
    }
    reject_credential_shaped_fields(&triggers, "profile.triggers")?;
    if serde_json::to_string(&triggers)
        .map(|text| text.len())
        .unwrap_or(usize::MAX)
        > TRIGGERS_MAX_BYTES
    {
        return Err(AgentSpecInvalid::TriggersTooLarge);
    }

    Ok(AgentProfileSpec {
        instructions: instructions.to_string(),
        model_pref,
        effort_pref,
        enabled_tools: tools,
        triggers,
    })
}

/// Swift `AgentProfileValidation.normalizedEffortPref` (:540-550).
///
/// The asymmetry is the decision (ADR-0134 D3): writing a preference is an
/// explicit act, so an unusable one is a **400 here** — while at *run* time the
/// same stored value is silently ignored, because by then the resolved model may
/// have changed under a profile nobody re-saved.
fn normalized_effort_pref(
    raw: Option<&str>,
    model_pref: Option<&str>,
) -> Result<Option<String>, AgentSpecInvalid> {
    let Some(raw) = raw else { return Ok(None) };
    if raw.len() > MAX_EFFORT_LENGTH {
        return Err(AgentSpecInvalid::EffortPref);
    }
    let level = known_level(Some(raw)).ok_or(AgentSpecInvalid::EffortPref)?;
    if let Some(model) = model_pref {
        if !supports(model, level) {
            return Err(AgentSpecInvalid::EffortPrefUnsupported {
                level: level.to_string(),
                model: model.to_string(),
            });
        }
    }
    Ok(Some(level.to_string()))
}

/// The workspace-identity half of an agent — everything
/// [`create_agent_identity_in_tx`] writes.
#[derive(Debug, Clone)]
pub struct NewAgentMember {
    pub display_name: String,
    pub handle: String,
    pub model: String,
    /// #3147: whether `model` is the agent's own choice or only the stored
    /// placeholder of "follow the instance default".
    pub model_source: ModelSource,
    /// Already through `momo_settings::validated_base_url`.
    pub base_url: String,
    pub system_prompt: Option<String>,
    pub config: Value,
    /// The human who operates it. Verified to be an active human of this
    /// workspace **inside** the same statement's transaction.
    pub owner_human_id: Uuid,
    /// #6470 (ADR-0229 R01 · R02): classification and registration provenance
    /// written atomically with the agent row.
    pub registration: AgentRegistrationMetadata,
}

/// The created agent, as the create response projects it (Swift `AgentMemberDTO`).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentMember {
    pub id: Uuid,
    pub handle: String,
    pub display_name: String,
}

/// Why a create did not happen — Swift `AgentCreationResult` (:270-275) minus
/// `forbidden`, which is an authorization decision the route makes before this
/// is called.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AgentCreation {
    Created(AgentMember),
    DuplicateHandle,
    InvalidOwner,
}

/// Create the agent's `member`, `agent` and `workspace_membership` rows.
///
/// The owner check is a query rather than an assumption: `agent.owner_human_id`
/// is who may edit the profile without being a workspace admin
/// (`AgentProfileRoutes.requireEditor`), so accepting an unverified id would
/// hand profile-edit rights to any member id a caller can guess.
///
/// `ON CONFLICT (workspace_id, handle) DO NOTHING` is Swift's, and the empty
/// result **is** the 409: a pre-read would report a free handle to two
/// concurrent creates.
pub async fn create_agent_identity_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    input: &NewAgentMember,
) -> Result<AgentCreation, DbError> {
    // #6521 (ADR-0229 D1-2 · R01 · R02): owner, registrant, and co-managing owner
    // must each be an active, non-deleted, non-guest human workspace member.
    let mut required_people = vec![
        input.owner_human_id,
        input.registration.registered_by_member_id,
    ];
    if let Some(co_owner) = input.registration.co_managing_owner_id {
        required_people.push(co_owner);
    }
    required_people.sort_unstable();
    required_people.dedup();
    for person_id in required_people {
        if !crate::classification::is_active_non_guest_human_in_tx(conn, workspace_id, person_id)
            .await?
        {
            return Ok(AgentCreation::InvalidOwner);
        }
    }

    // Match dedicated registration (351): workspace before the unique handle.
    crate::team_memory_grant::lock_default_parent(conn, workspace_id, false).await?;
    let agent_id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO member (workspace_id, kind, status, display_name, handle) \
         VALUES ($1, 'agent', 'active', $2, $3) \
         ON CONFLICT (workspace_id, handle) DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(&input.display_name)
    .bind(&input.handle)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(agent_id) = agent_id else {
        return Ok(AgentCreation::DuplicateHandle);
    };

    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, system_prompt, \
            tool_schema, config, owner_human_id, model_source, \
            classification, classification_status, classification_source, \
            registered_by_member_id, co_managing_owner_id, classified_at) \
         VALUES ($1, $2, $3, $4, $5, '[]'::jsonb, $6, $7, $8, \
                 $9, 'classified', $10, $11, $12, now())",
    )
    .bind(agent_id)
    .bind(workspace_id)
    .bind(&input.model)
    .bind(&input.base_url)
    .bind(input.system_prompt.as_deref())
    .bind(&input.config)
    .bind(input.owner_human_id)
    .bind(input.model_source.as_str())
    .bind(input.registration.classification.as_str())
    .bind(input.registration.source.as_str())
    .bind(input.registration.registered_by_member_id)
    .bind(input.registration.co_managing_owner_id)
    .execute(&mut *conn)
    .await?;

    // Invariant #5 in one row: an agent holds an ordinary workspace membership,
    // which is what puts it in the roster beside the humans instead of in a
    // separate "integrations" list.
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace_id)
    .bind(agent_id)
    .execute(&mut *conn)
    .await?;

    crate::team_memory_grant::inherit_memory_off_in_tx(conn, workspace_id, agent_id, input).await?;
    Ok(AgentCreation::Created(AgentMember {
        id: agent_id,
        handle: input.handle.clone(),
        display_name: input.display_name.clone(),
    }))
}

/// One `agent_profile` row as the read surface projects it (Swift
/// `AgentProfileDTO`, :562-575).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentProfile {
    pub agent_member_id: Uuid,
    pub workspace_id: Uuid,
    pub instructions: String,
    pub model_pref: Option<String>,
    pub effort_pref: Option<String>,
    pub enabled_tools: Vec<String>,
    pub triggers: Value,
    pub paused: bool,
    /// `#6651` (ADR-0229 D1-3 · R06): `true` when the active pause was imposed
    /// by a workspace administrator on a personal agent; blocks owner resume
    /// and alias re-enable until cleared.
    pub paused_by_admin: bool,
    pub version: i32,
    pub updated_by: Uuid,
    pub updated_at_ms: i64,
    /// `agent.model_source` (#3147) — not an `agent_profile` column, read with it.
    pub model_source: ModelSource,
    /// `agent.thread_reply_wake` (ADR-0162 증보 5 W3, #3851) — whether a human's
    /// plain reply in a thread this agent opened wakes it. Also an `agent`
    /// column read with the profile, like `model_source`.
    pub thread_reply_wake: bool,
    /// `agent.agent_reactions` (ADR-0200 증보 8 L10, #6067) — the agent's own reaction switch as
    /// stored (`off` · `status` · `free`), `None` = follow the workspace. The **effective** value is
    /// the narrower of this and the workspace's; this is the stored one, for the profile screen.
    pub agent_reactions: Option<String>,
    /// `agent.model_only` (ADR-0135 증보 2027-01-02 KR6, #8099) — answer on the chosen model or not at all: no other model
    /// of its company stands in, and no other company.
    pub model_only: bool,
}

fn decode_profile(
    row: &sqlx::postgres::PgRow,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<AgentProfile, sqlx::Error> {
    let enabled_tools: Value = row.try_get("enabled_tools")?;
    let tools = enabled_tools
        .as_array()
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| entry.as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default();
    let updated_at: chrono::DateTime<chrono::Utc> = row.try_get("updated_at")?;
    Ok(AgentProfile {
        agent_member_id,
        workspace_id,
        instructions: row.try_get("instructions")?,
        model_pref: row.try_get("model_pref")?,
        effort_pref: row.try_get("effort_pref")?,
        enabled_tools: tools,
        triggers: row.try_get("triggers")?,
        paused: row.try_get("paused")?,
        paused_by_admin: row.try_get("paused_by_admin")?,
        version: row.try_get("version")?,
        updated_by: row.try_get("updated_by")?,
        updated_at_ms: updated_at.timestamp_millis(),
        model_source: ModelSource::from_column(
            &row.try_get::<Option<String>, _>("model_source")?
                .unwrap_or_default(),
        ),
        // The column is NOT NULL DEFAULT true; a missing agent row (the
        // subselect's NULL) reads as the default, never as "off".
        thread_reply_wake: row
            .try_get::<Option<bool>, _>("thread_reply_wake")?
            .unwrap_or(true),
        agent_reactions: row.try_get("agent_reactions")?,
        model_only: row
            .try_get::<Option<bool>, _>("model_only")?
            .unwrap_or(false),
    })
}

/// Set `agent.thread_reply_wake` (ADR-0162 증보 5 W3, #3851). `false` when no
/// such agent exists in the workspace (the caller's 404). Like
/// [`set_agent_model_source_in_tx`], the profile PUT calls it before its upsert
/// so the returned profile already shows the new value.
pub async fn set_agent_thread_reply_wake_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    enabled: bool,
) -> Result<bool, DbError> {
    let done = sqlx::query(
        "UPDATE agent SET thread_reply_wake = $3 WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(enabled)
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

/// Set `agent.model_only` (#8099). `false` when no such agent exists in the workspace (the caller's 404); called before the
/// profile's upsert, like its neighbours here.
pub async fn set_agent_model_only_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    only: bool,
) -> Result<bool, DbError> {
    let done =
        sqlx::query("UPDATE agent SET model_only = $3 WHERE workspace_id = $1 AND member_id = $2")
            .bind(workspace_id)
            .bind(agent_member_id)
            .bind(only)
            .execute(&mut *conn)
            .await?;
    Ok(done.rows_affected() == 1)
}

/// Set `agent.model_source` (#3147). `false` when no such agent exists in the
/// workspace (the caller's 404); the profile PUT calls this **before** its
/// upsert so the returned profile already shows the new source.
pub async fn set_agent_model_source_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    source: ModelSource,
) -> Result<bool, DbError> {
    let done = sqlx::query(
        "UPDATE agent SET model_source = $3 WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(source.as_str())
    .execute(&mut *conn)
    .await?;
    Ok(done.rows_affected() == 1)
}

const PROFILE_COLS: &str = "instructions, model_pref, effort_pref, enabled_tools, triggers, \
     paused, paused_by_admin, version, updated_by, updated_at, \
     (SELECT a.model_source FROM agent a \
       WHERE a.member_id = agent_profile.agent_member_id \
         AND a.workspace_id = agent_profile.workspace_id) AS model_source, \
     (SELECT a.thread_reply_wake FROM agent a \
       WHERE a.member_id = agent_profile.agent_member_id \
         AND a.workspace_id = agent_profile.workspace_id) AS thread_reply_wake, \
     (SELECT a.agent_reactions FROM agent a \
       WHERE a.member_id = agent_profile.agent_member_id \
         AND a.workspace_id = agent_profile.workspace_id) AS agent_reactions, \
     (SELECT a.model_only FROM agent a \
       WHERE a.member_id = agent_profile.agent_member_id \
         AND a.workspace_id = agent_profile.workspace_id) AS model_only";

/// The agent's own `agent.model` + its workspace's `settings` — the two inputs
/// the ADR-0131 D2 allow-list needs, read inside the transaction that is about
/// to write the profile.
///
/// `None` when the target is not an active agent of this workspace, which the
/// caller answers with a 404 rather than writing a profile for a member that
/// does not exist.
pub async fn load_agent_model_policy_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentModelPolicy>, DbError> {
    let row = sqlx::query(&format!(
        "SELECT a.model, w.settings, {ANSWERS_ON_TEAM_KEYS_SQL} AS answers_on_team_keys \
           FROM agent a \
           JOIN member m ON m.workspace_id = a.workspace_id AND m.id = a.member_id \
           JOIN workspace w ON w.id = a.workspace_id \
          WHERE a.workspace_id = $1 AND a.member_id = $2 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
          LIMIT 1"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    let team_keys = match row.try_get("answers_on_team_keys").map_err(DbError::from)? {
        true => Some(load_team_key_models_in_tx(conn).await?),
        false => None,
    };
    Ok(Some(AgentModelPolicy {
        base_model: row.try_get("model").map_err(DbError::from)?,
        settings: row.try_get("settings").map_err(DbError::from)?,
        team_keys,
    }))
}

/// What one agent's model may be.
pub struct AgentModelPolicy {
    pub base_model: String,
    pub settings: Value,
    team_keys: Option<Arc<TeamKeyModels>>,
}

impl AgentModelPolicy {
    /// What may be picked now.
    pub fn allowed(&self) -> Vec<String> {
        allowed_agent_models(&self.base_model, &self.settings, self.team_keys.as_deref())
    }

    /// May its profile be written with `model`, where it held `before`?
    pub fn may_hold(&self, model: &str, before: Option<&str>) -> bool {
        profile_may_hold(
            &self.base_model,
            &self.settings,
            self.team_keys.as_deref(),
            model,
            before.map(str::trim) == Some(model),
        )
    }
}

/// `agent.owner_human_id` for an **active** agent — the input to
/// `AgentProfileRoutes.requireEditor` (:369-406).
///
/// `Ok(None)` means "no such active agent", which is a 404; `Ok(Some(None))`
/// means the agent has no owner, so only a workspace admin may edit it.
#[allow(clippy::type_complexity)]
pub async fn agent_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<Option<Uuid>>, DbError> {
    let row = sqlx::query(
        "SELECT a.owner_human_id \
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
    Ok(match row {
        Some(row) => Some(row.try_get("owner_human_id").map_err(DbError::from)?),
        None => None,
    })
}

/// Insert or update the agent's profile — Swift `AgentProfileRoutes.upsert`
/// (:192-268), minus its audit row (the caller's).
///
/// `version` increments on every write, which is what a hub UI shows as "edited
/// N times" and what `load_mention_candidates_in_tx` reads to tell "no profile"
/// from "a profile with empty instructions".
pub async fn upsert_agent_profile_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    profile: &AgentProfileSpec,
) -> Result<Option<AgentProfile>, DbError> {
    let sql = format!(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, model_pref, effort_pref, \
            enabled_tools, triggers, version, updated_by, updated_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 1, $8, now()) \
         ON CONFLICT (agent_member_id) DO UPDATE \
            SET instructions = EXCLUDED.instructions, \
                model_pref = EXCLUDED.model_pref, \
                effort_pref = EXCLUDED.effort_pref, \
                enabled_tools = EXCLUDED.enabled_tools, \
                triggers = EXCLUDED.triggers, \
                version = agent_profile.version + 1, \
                updated_by = EXCLUDED.updated_by, \
                updated_at = now() \
            WHERE agent_profile.workspace_id = EXCLUDED.workspace_id \
         RETURNING {PROFILE_COLS}"
    );
    let tools = Value::Array(
        profile
            .enabled_tools
            .iter()
            .map(|tool| Value::String(tool.clone()))
            .collect(),
    );
    let row = sqlx::query(&sql)
        .bind(agent_member_id)
        .bind(workspace_id)
        .bind(&profile.instructions)
        .bind(profile.model_pref.as_deref())
        .bind(profile.effort_pref.as_deref())
        .bind(&tools)
        .bind(&profile.triggers)
        .bind(actor_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(|row| decode_profile(row, workspace_id, agent_member_id))
        .transpose()
        .map_err(DbError::from)
}

/// Current pause flags for an agent, locked for serialized pause transitions.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentPauseState {
    pub paused: bool,
    pub paused_by_admin: bool,
}

/// Lock the agent's member row (`FOR NO KEY UPDATE`) and read its current
/// `(paused, paused_by_admin)` state inside the caller's tenant transaction so
/// concurrent pause/resume/alias-enable requests serialize even before an
/// `agent_profile` row exists (#6651).
pub async fn lock_agent_pause_state_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentPauseState>, DbError> {
    let exists: Option<Uuid> = sqlx::query_scalar(
        "SELECT m.id \
           FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2 \
            AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
          FOR NO KEY UPDATE OF m",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    if exists.is_none() {
        return Ok(None);
    }
    let row: Option<(bool, bool)> = sqlx::query_as(
        "SELECT paused, paused_by_admin \
           FROM agent_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(Some(match row {
        Some((paused, paused_by_admin)) => AgentPauseState {
            paused,
            paused_by_admin,
        },
        None => AgentPauseState {
            paused: false,
            paused_by_admin: false,
        },
    }))
}

/// Returns `true` when `agent_profile.paused_by_admin` is currently `true`
/// for `agent_member_id` (read inside the caller's tenant transaction).
pub async fn is_agent_admin_paused_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let paused_by_admin: Option<bool> = sqlx::query_scalar(
        "SELECT paused_by_admin \
           FROM agent_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(paused_by_admin.unwrap_or(false))
}

/// Result of [`set_agent_paused_with_admin_flag_in_tx`]: the stored profile
/// plus whether `(paused, paused_by_admin)` actually changed on this call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentPauseMutation {
    pub profile: AgentProfile,
    pub changed: bool,
}

/// Flip `agent_profile.paused` and `agent_profile.paused_by_admin` atomically,
/// returning `changed = true` ONLY when `(paused, paused_by_admin)` actually
/// moved (#6651 · ADR-0229 D1-3 · R05 · R06).
///
/// * `paused_by_admin` may only be `true` when `paused == true` (mirrors the
///   `agent_profile_admin_pause_shape_ck` DB constraint).
/// * When `paused == true && !paused_by_admin` (an owner or non-admin-override
///   pause), an already-active `paused_by_admin = true` is **preserved** so an
///   owner cannot downgrade an admin stop by sending `paused: true` again.
pub async fn set_agent_paused_with_admin_flag_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    paused: bool,
    paused_by_admin: bool,
) -> Result<Option<AgentPauseMutation>, DbError> {
    let effective_admin = paused && paused_by_admin;
    let before: Option<(bool, bool)> = sqlx::query_as(
        "SELECT paused, paused_by_admin \
           FROM agent_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let (prev_paused, prev_admin) = before.unwrap_or((false, false));
    // Never downgrade an active admin pause when a non-admin-override pause arrives.
    let target_admin = if paused && !effective_admin && prev_admin {
        true
    } else {
        effective_admin
    };
    let changed = before.is_none() && (paused || target_admin)
        || (prev_paused != paused || prev_admin != target_admin);
    let admin_by = target_admin.then_some(actor_member_id);
    let sql = format!(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, paused, paused_by_admin, admin_paused_by, \
            admin_paused_at, version, updated_by, updated_at) \
         VALUES ($1, $2, $3, $4, $5, CASE WHEN $4 THEN now() ELSE NULL END, 1, $6, now()) \
         ON CONFLICT (agent_member_id) DO UPDATE \
            SET paused = EXCLUDED.paused, \
                paused_by_admin = CASE \
                  WHEN EXCLUDED.paused AND NOT EXCLUDED.paused_by_admin \
                       AND agent_profile.paused_by_admin \
                  THEN true \
                  ELSE EXCLUDED.paused_by_admin END, \
                admin_paused_by = CASE \
                  WHEN EXCLUDED.paused AND NOT EXCLUDED.paused_by_admin \
                       AND agent_profile.paused_by_admin \
                  THEN agent_profile.admin_paused_by \
                  WHEN EXCLUDED.paused_by_admin AND NOT agent_profile.paused_by_admin \
                  THEN EXCLUDED.admin_paused_by \
                  WHEN EXCLUDED.paused_by_admin AND agent_profile.paused_by_admin \
                  THEN agent_profile.admin_paused_by \
                  ELSE NULL END, \
                admin_paused_at = CASE \
                  WHEN EXCLUDED.paused AND NOT EXCLUDED.paused_by_admin \
                       AND agent_profile.paused_by_admin \
                  THEN agent_profile.admin_paused_at \
                  WHEN EXCLUDED.paused_by_admin AND NOT agent_profile.paused_by_admin \
                  THEN now() \
                  WHEN EXCLUDED.paused_by_admin AND agent_profile.paused_by_admin \
                  THEN agent_profile.admin_paused_at \
                  ELSE NULL END, \
                version = CASE \
                  WHEN agent_profile.paused IS DISTINCT FROM EXCLUDED.paused \
                    OR (EXCLUDED.paused_by_admin AND NOT agent_profile.paused_by_admin) \
                    OR (NOT EXCLUDED.paused AND agent_profile.paused_by_admin) \
                  THEN agent_profile.version + 1 ELSE agent_profile.version END, \
                updated_by = CASE \
                  WHEN agent_profile.paused IS DISTINCT FROM EXCLUDED.paused \
                    OR (EXCLUDED.paused_by_admin AND NOT agent_profile.paused_by_admin) \
                    OR (NOT EXCLUDED.paused AND agent_profile.paused_by_admin) \
                  THEN EXCLUDED.updated_by ELSE agent_profile.updated_by END, \
                updated_at = CASE \
                  WHEN agent_profile.paused IS DISTINCT FROM EXCLUDED.paused \
                    OR (EXCLUDED.paused_by_admin AND NOT agent_profile.paused_by_admin) \
                    OR (NOT EXCLUDED.paused AND agent_profile.paused_by_admin) \
                  THEN now() ELSE agent_profile.updated_at END \
            WHERE agent_profile.workspace_id = EXCLUDED.workspace_id \
         RETURNING {PROFILE_COLS}"
    );
    let row = sqlx::query(&sql)
        .bind(agent_member_id)
        .bind(workspace_id)
        .bind(paused)
        .bind(target_admin)
        .bind(admin_by)
        .bind(actor_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let profile = decode_profile(&row, workspace_id, agent_member_id).map_err(DbError::from)?;
    Ok(Some(AgentPauseMutation { profile, changed }))
}

/// Flip `agent_profile.paused` — Swift `AgentProfileRoutes.setPaused` (:270-325),
/// minus its audit row (the caller's).
///
/// Delegates to [`set_agent_paused_with_admin_flag_in_tx`] with
/// `paused_by_admin = false`.
pub async fn set_agent_paused_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    actor_member_id: Uuid,
    paused: bool,
) -> Result<Option<AgentProfile>, DbError> {
    Ok(set_agent_paused_with_admin_flag_in_tx(
        conn,
        workspace_id,
        agent_member_id,
        actor_member_id,
        paused,
        false,
    )
    .await?
    .map(|mutation| mutation.profile))
}

/// Read one agent's profile — Swift `AgentProfileRoutes.load` (:327-346).
pub async fn load_agent_profile_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentProfile>, DbError> {
    let sql = format!(
        "SELECT {PROFILE_COLS} FROM agent_profile \
          WHERE workspace_id = $1 AND agent_member_id = $2"
    );
    let row = sqlx::query(&sql)
        .bind(workspace_id)
        .bind(agent_member_id)
        .fetch_optional(&mut *conn)
        .await?;
    row.as_ref()
        .map(|row| decode_profile(row, workspace_id, agent_member_id))
        .transpose()
        .map_err(DbError::from)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// ADR-0004: a provider credential must not be able to enter a stored agent
    /// field, whatever the caller spells it. The normalization is what makes this
    /// a policy rather than a spelling test.
    #[test]
    fn every_spelling_of_a_credential_key_is_refused() {
        for key in [
            "api_key",
            "apiKey",
            "API-KEY",
            "openai_api_key",
            "clientSecret",
            "Authorization",
            "refresh_token",
        ] {
            let config = json!({ key: "x" });
            assert!(
                reject_credential_shaped_fields(&config, "config").is_err(),
                "{key} must be refused"
            );
        }
        // Nested and inside arrays too — a policy that only checks the top level
        // is a policy anyone can step around with one more object.
        assert!(reject_credential_shaped_fields(&json!({"a": {"password": 1}}), "config").is_err());
        assert!(
            reject_credential_shaped_fields(&json!({"a": [{"privateKey": 1}]}), "config").is_err()
        );
        assert!(reject_credential_shaped_fields(&json!({"temperature": 0.2}), "config").is_ok());
    }

    #[test]
    fn the_error_names_the_offending_path() {
        let error = reject_credential_shaped_fields(&json!({"a": {"apiKey": 1}}), "config")
            .expect_err("refused");
        assert_eq!(
            error.to_string(),
            "credential-shaped field is forbidden at config.a.apiKey"
        );
    }

    #[test]
    fn a_model_must_be_present_and_bounded() {
        assert_eq!(normalized_model("  hermes-agent ").unwrap(), "hermes-agent");
        assert!(normalized_model("   ").is_err());
        assert!(normalized_model(&"x".repeat(MODEL_MAX_CHARS + 1)).is_err());
    }

    #[test]
    fn a_blank_system_prompt_is_absent_rather_than_empty() {
        assert_eq!(normalized_system_prompt(None).unwrap(), None);
        assert_eq!(normalized_system_prompt(Some("   ")).unwrap(), None);
        assert_eq!(
            normalized_system_prompt(Some(" be terse "))
                .unwrap()
                .as_deref(),
            Some("be terse")
        );
        assert!(normalized_system_prompt(Some(&"x".repeat(SYSTEM_PROMPT_MAX_BYTES + 1))).is_err());
    }

    #[test]
    fn config_defaults_to_an_object_and_refuses_a_non_object() {
        assert_eq!(validated_config(None).unwrap(), json!({}));
        assert_eq!(validated_config(Some(&Value::Null)).unwrap(), json!({}));
        assert!(validated_config(Some(&json!([1, 2]))).is_err());
        assert_eq!(
            validated_config(Some(&json!({"max_output_tokens": 512}))).unwrap(),
            json!({"max_output_tokens": 512})
        );
    }

    /// v0 has exactly one trigger executor. A profile that turned `mention` off,
    /// or invented a third trigger, would be a promise no worker keeps.
    #[test]
    fn triggers_must_keep_mention_on_and_invent_nothing() {
        let ok = validate_agent_profile("", None, None, &[], None).expect("defaults");
        assert_eq!(ok.triggers, json!({"mention": true}));

        for bad in [
            json!({"mention": false}),
            json!({}),
            json!({"mention": true, "webhook": true}),
            json!("mention"),
        ] {
            assert!(
                validate_agent_profile("", None, None, &[], Some(&bad)).is_err(),
                "{bad} must be refused"
            );
        }
        assert!(validate_agent_profile(
            "",
            None,
            None,
            &[],
            Some(&json!({"mention": true, "schedule": {"cron": "0 9 * * *"}}))
        )
        .is_ok());
    }

    /// Writing a preference is explicit, so an unusable one is a visible 400 —
    /// the opposite of the run-time rule, and deliberately so (ADR-0134 D3).
    #[test]
    fn an_effort_pref_the_named_model_cannot_honour_is_a_400() {
        let error = validate_agent_profile("", Some("hermes-fast"), Some("max"), &[], None)
            .expect_err("unsupported");
        assert!(
            matches!(error, AgentSpecInvalid::EffortPrefUnsupported { .. }),
            "{error}"
        );
        assert!(validate_agent_profile("", None, Some("nope"), &[], None).is_err());
        // Without a modelPref only the canonical level set is checkable.
        let spec = validate_agent_profile("", None, Some("MAX"), &[], None).expect("known level");
        assert_eq!(spec.effort_pref.as_deref(), Some("max"));
    }

    #[test]
    fn enabled_tools_must_be_unique_non_empty_and_bounded() {
        assert!(
            validate_agent_profile("", None, None, &["read".into(), "read".into()], None).is_err()
        );
        assert!(validate_agent_profile("", None, None, &["  ".into()], None).is_err());
        let many: Vec<String> = (0..=ENABLED_TOOLS_MAX).map(|i| format!("t{i}")).collect();
        assert!(validate_agent_profile("", None, None, &many, None).is_err());
        let spec = validate_agent_profile("", None, None, &[" read ".into()], None).expect("valid");
        assert_eq!(spec.enabled_tools, vec!["read".to_string()]);
    }

    #[test]
    fn instructions_are_bounded_by_the_columns_own_check() {
        assert!(validate_agent_profile(
            &"x".repeat(INSTRUCTIONS_MAX_BYTES + 1),
            None,
            None,
            &[],
            None
        )
        .is_err());
    }
}
