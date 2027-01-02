//! `workspace.settings` bag — operator GET/PATCH domain (#1800, #1770).
//!
//! The column already exists (`schema_v0.sql`). This module is the only writer
//! that goes through REST: top-level RFC 7396 merge, a closed allowlist, and
//! hard size caps. Semantics of a stored key stay with the helper that already
//! reads it (`momo_agent::allowed_agent_models`) or the identity projection
//! (`project_role_labels`). Merge is top-level only: nested objects such as
//! `role_labels` are replaced whole, not deep-merged.

use momo_db::DbError;
use serde_json::{json, Map, Value};
use sqlx::PgConnection;
use uuid::Uuid;

use crate::word_filter::{
    normalized_filter_words, BlockedWords, MAX_FILTER_WORDS, MAX_FILTER_WORD_CHARS,
    MESSAGE_WORD_FILTER_SETTING,
};

/// Writable top-level keys. `role_labels` is display-only — it never changes
/// `is_admin` / `can_*` / RLS / the role wire value.
pub const ALLOWED_SETTINGS_KEYS: &[&str] = &[
    "allowed_agent_models",
    "role_labels",
    "welcome_agent_member_id",
    "welcome_prompt",
    // ADR-0201 D8: the team-AI fast-path switch. A bool; the route that stores it
    // also provisions/pauses the member. The member id is server-written and is
    // deliberately NOT here.
    "team_ai_fast_path",
    // ADR-0201 증보 v2 H5: the helper's provider-side web search (absent = on).
    // `team_ai_alias_status` is server-written and deliberately NOT here.
    "team_ai_web_search",
    // ADR-0186 증보 v5 U-b-3 (#4704): the switch for cards an agent raises nobody asked for
    // (absent = on). A bool, written by an administrator through `PATCH …/settings` — and
    // deliberately **not** by an agent: `workspace.settings.update` takes two other keys
    // (`welcomePrompt`, `roleLabels`), so no proposal can flip the switch that bounds proposals.
    // `momo_agent::initiative::SETTING_AGENT_INITIATIVE` spells the same key for the reader.
    "agent_initiative",
    // ADR-0201 증보 v3 B3 (#4964): which role bundles of the team AI are on. An object of
    // booleans keyed by `TEAM_AI_ROLES_KEYS`; absent key or field = on. Written by an
    // administrator here, or by the admin-approved card `team_ai.roles.set` — and
    // deliberately **not** by an agent's `workspace.settings.update`, which names two other
    // keys (B13-I9). `momo_agent::team_ai_roles::SETTINGS_KEY` spells the same key for the reader.
    "team_ai_roles",
    // ADR-0201 증보 v3 B9 (#4944): the team AI's usage limits. Absent = **no limit** (BYOK: the
    // team pays, the team decides). An object of up to four limits — `dailyTokens` and
    // `dailySearches` (whole numbers >= 1), `monthlyUsd` (a number > 0), and (ADR-0201 증보 v4 P7,
    // #5369) `dailyDelegations` (a whole number in 1..=200: the day's delegations to the team's
    // Hermes — the one limit whose absence is NOT "no limit": it reads as the default 30, under the
    // operator's ceiling). Written by a workspace administrator here and nowhere else:
    // `workspace.settings.update` names two other keys, so a helper's card cannot raise the limit
    // that bounds the helper (B13-I9).
    "team_ai_limits",
    // ADR-0200 증보 8 L10 (#6067): the agent reaction switch, one of three words. The route stores
    // it only from a person's full app session ([`AGENT_REACTIONS_SETTING`]).
    "agent_reactions",
    // ADR-0218 증보 13 §19 Y3 (#6069): the switch that closes every agent's own expressions at once —
    // registrations without a card and unasked expression cards (absent = on). A boolean, stored only
    // from a person's full app session ([`AGENT_SELF_EXPRESSIONS_SETTING`]); an agent's
    // `workspace.settings.update` names two other keys.
    "agent_self_expressions",
    // ADR-0174 증보 2026-11-30 W1·W2 (#6647): workspace default appearance (`{theme?, accent?,
    // wallpaper?}` closed id set). Written only through `PATCH …/settings` by a human owner/admin;
    // an agent's `workspace.settings.update` names two other keys. Projected on `WorkspaceDto` as
    // `defaultAppearance` (omitted when absent).
    "default_appearance",
    // ADR-0231 D4 · D7, ADR-0229 D3 (#6648): the workspace-level "파일 묶음" switch.
    // Default is **off** (absent = false; only literal `true` opens the file-collections surface).
    // Written only by a workspace owner/admin from a person's full app session
    // ([`FILE_COLLECTIONS_SETTING`]); an agent's `workspace.settings.update` names two other keys.
    "file_collections",
    // ADR-0229 R87 · ADR-0162 증보 13 PX1 (#6760): may a non-guest member register an external
    // connection as their own? Default **off** (absent = false; only literal `true` opens it).
    // Written only by a workspace owner/admin from a person's full app session
    // ([`MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING`]); an agent's `workspace.settings.update`
    // names two other keys.
    "member_personal_hosted_connections",
    // ADR-0241 D8 (#8175): 금칙어예요. 없으면 비어 있는 것이에요. 소유자와 관리자가 앱의 온전한 세션에서만 고치고,
    // 에이전트의 `workspace.settings.update`는 다른 두 열쇠만 받아요.
    MESSAGE_WORD_FILTER_SETTING,
];

/// The workspace settings key of R87 (#6760): members may register their own external
/// connection. Fails closed through [`member_personal_hosted_connections_enabled`].
pub const MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING: &str = "member_personal_hosted_connections";

/// Whether R87 is **on**. Absent key, `false`, `null`, a non-boolean or a hidden workspace row
/// (`None`) all read `false`; only literal JSON `true` opens member registration.
pub fn member_personal_hosted_connections_enabled(settings: Option<&Value>) -> bool {
    settings
        .and_then(|bag| bag.get(MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING))
        .and_then(Value::as_bool)
        == Some(true)
}

/// The workspace settings key of the workspace default appearance (ADR-0174 증보 2026-11-30 W1·W2, #6647).
pub const DEFAULT_APPEARANCE_SETTING: &str = "default_appearance";

/// Closed fields inside `default_appearance`. All three are optional.
pub const DEFAULT_APPEARANCE_KEYS: [&str; 3] = ["theme", "accent", "wallpaper"];

/// Maximum length (in ASCII bytes / characters) of a `default_appearance` id value (ADR-0174 W1).
pub const MAX_DEFAULT_APPEARANCE_ID_BYTES: usize = 64;

/// The workspace settings key of the "파일 묶음" switch (ADR-0231 D4 · D7, ADR-0229 D3, #6648).
/// Default is **off** (fail-closed): absent, `false`, `null`, non-boolean, or missing workspace
/// row all read as `false` via [`file_collections_enabled`]. Written by a workspace owner/admin
/// through `PATCH …/settings` on a person's full app session only.
pub const FILE_COLLECTIONS_SETTING: &str = "file_collections";

/// Whether the workspace-level "파일 묶음" feature switch is **on** (ADR-0231 D4 · D7,
/// ADR-0229 D3, #6648). Fails closed: absent key, `false`, `null`, non-boolean, or `None`
/// (workspace hidden) all return `false`. Only literal JSON `true` returns `true`.
pub fn file_collections_enabled(settings: Option<&Value>) -> bool {
    settings
        .and_then(|bag| bag.get(FILE_COLLECTIONS_SETTING))
        .and_then(Value::as_bool)
        == Some(true)
}

/// The workspace settings key of the agent's own expressions switch (ADR-0218 증보 13 §19 Y3, #6069).
/// `momo_expressions::self_register::SWITCH_SETTING` spells the same key for the reader (absent = on, a
/// non-boolean = off). Written by an administrator through `PATCH …/settings` on a person's full app
/// session only.
pub const AGENT_SELF_EXPRESSIONS_SETTING: &str = "agent_self_expressions";

/// The workspace settings key of the agent reaction switch (ADR-0200 증보 8 L10, #6067): one of
/// [`AgentReactionsMode`]'s three words. Written by an administrator through `PATCH …/settings`
/// on a person's full app session only — an agent's `workspace.settings.update` names two other
/// keys, and no agent, developer, MCP or push token reaches this one (L10 「사람 세션의 저장 길로만」).
pub const AGENT_REACTIONS_SETTING: &str = "agent_reactions";

/// The agent reaction switch (ADR-0200 증보 8 L10). Ordered from narrowest to widest, so the
/// effective value of a workspace value and an agent value is their minimum.
///
/// | wire | 화면 | 서버 눈 · 체크 | 에이전트가 고르는 반응 도구 |
/// |---|---|---|---|
/// | `off` | 끔 | 달지 않는다 | 없음 |
/// | `status` | 상태 표시만 | 단다 | 없음 |
/// | `free` | 자유롭게 | 단다 | 실린다(ADR-0162 증보 8, #6068) |
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum AgentReactionsMode {
    Off,
    Status,
    Free,
}

impl AgentReactionsMode {
    /// What a workspace that never set the key gets (L10, owner 값 ② 2026-11-23).
    pub const DEFAULT: AgentReactionsMode = AgentReactionsMode::Status;

    pub fn as_wire(self) -> &'static str {
        match self {
            AgentReactionsMode::Off => "off",
            AgentReactionsMode::Status => "status",
            AgentReactionsMode::Free => "free",
        }
    }

    /// One of the three words exactly, or nothing.
    pub fn from_wire(raw: &str) -> Option<Self> {
        match raw {
            "off" => Some(AgentReactionsMode::Off),
            "status" => Some(AgentReactionsMode::Status),
            "free" => Some(AgentReactionsMode::Free),
            _ => None,
        }
    }

    /// The workspace value read from the settings bag: absent key = [`Self::DEFAULT`], anything
    /// that is not one of the three words (`true`, `""`, an unknown word) = **off** — the reading
    /// closes rather than opens. `None` (the workspace row is hidden from this transaction) is off.
    pub fn from_workspace_settings(settings: Option<&Value>) -> Self {
        let Some(bag) = settings else {
            return AgentReactionsMode::Off;
        };
        match bag.get(AGENT_REACTIONS_SETTING) {
            None => AgentReactionsMode::DEFAULT,
            Some(Value::String(word)) => {
                AgentReactionsMode::from_wire(word).unwrap_or(AgentReactionsMode::Off)
            }
            Some(_) => AgentReactionsMode::Off,
        }
    }

    /// The effective value: the narrower of the workspace value and the agent's own value
    /// (`None` = follow the workspace). An agent value wider than the workspace's is stored but
    /// never widens it (L10, LA5).
    pub fn effective(workspace: Self, agent: Option<Self>) -> Self {
        match agent {
            Some(agent) => workspace.min(agent),
            None => workspace,
        }
    }
}

/// The seven role bundles that can be switched (`chat_read` is not one: it is always on; `hermes`
/// is the seventh, ADR-0201 증보 v4 P10, #5369). A copy of
/// `momo_agent::team_ai_roles::SWITCHABLE_BUNDLES` — this crate cannot see `momo-agent` — held
/// equal by a drift test in `momo-workspace-actions`.
pub const TEAM_AI_ROLES_KEYS: [&str; 7] = [
    "workspace_admin",
    "invite_access",
    "long_research",
    "files",
    "memory",
    "code",
    "hermes",
];

/// The settings key of the role switches.
pub const TEAM_AI_ROLES_SETTING: &str = "team_ai_roles";

/// The settings key of the usage limits (ADR-0201 증보 v3 B9, #4944). The reader
/// (`momo_workspace_actions::team_ai_limits`) spells its fields from the constants below.
pub const TEAM_AI_LIMITS_SETTING: &str = "team_ai_limits";
/// Tokens (prompt + completion) the team AI may spend per UTC day. A whole number >= 1.
pub const TEAM_AI_LIMIT_DAILY_TOKENS: &str = "dailyTokens";
/// Provider-side web searches the team AI may make per UTC day. A whole number >= 1.
pub const TEAM_AI_LIMIT_DAILY_SEARCHES: &str = "dailySearches";
/// Dollars (public list price equivalent, read-time) per UTC calendar month. A number > 0.
pub const TEAM_AI_LIMIT_MONTHLY_USD: &str = "monthlyUsd";
/// Delegations to the team's Hermes the helper may make per UTC day (ADR-0201 증보 v4 P7, #5369). A
/// whole number in [`MIN_TEAM_AI_DAILY_DELEGATIONS`]..=[`MAX_TEAM_AI_DAILY_DELEGATIONS`]. **Absent is
/// not "no limit"**: a subscription is not the team's own money, so the reader answers
/// [`DEFAULT_TEAM_AI_DAILY_DELEGATIONS`] and the operator's ceiling can only lower it.
pub const TEAM_AI_LIMIT_DAILY_DELEGATIONS: &str = "dailyDelegations";
/// The smallest `dailyDelegations` — a `0` is not a limit here either (the bundle's switch and the
/// operator's ceiling are how delegation is turned off). **[추정]**
pub const MIN_TEAM_AI_DAILY_DELEGATIONS: i64 = 1;
/// The largest `dailyDelegations` a workspace may set, whatever the operator's ceiling says (the
/// subscription's own limit is unknown, so the hard stop is low). **[추정]**
pub const MAX_TEAM_AI_DAILY_DELEGATIONS: i64 = 200;
/// What a workspace that set no `dailyDelegations` gets. **[추정]**, measured two weeks after launch.
pub const DEFAULT_TEAM_AI_DAILY_DELEGATIONS: i64 = 30;
// The default a workspace gets must be a value the settings door itself would accept.
const _: () = assert!(
    MIN_TEAM_AI_DAILY_DELEGATIONS <= DEFAULT_TEAM_AI_DAILY_DELEGATIONS
        && DEFAULT_TEAM_AI_DAILY_DELEGATIONS <= MAX_TEAM_AI_DAILY_DELEGATIONS
);
/// The four fields, in the order the screen shows them.
pub const TEAM_AI_LIMIT_FIELDS: [&str; 4] = [
    TEAM_AI_LIMIT_DAILY_TOKENS,
    TEAM_AI_LIMIT_DAILY_SEARCHES,
    TEAM_AI_LIMIT_MONTHLY_USD,
    TEAM_AI_LIMIT_DAILY_DELEGATIONS,
];
/// A sanity ceiling on a count limit, so a typo does not store a number nobody can reach.
pub const MAX_TEAM_AI_LIMIT_COUNT: i64 = 1_000_000_000_000;
/// A sanity ceiling on `monthlyUsd` — the same one a shared agent's monthly fee has
/// (ADR-0147 증보 2026-10-30 D5).
pub const MAX_TEAM_AI_LIMIT_USD: f64 = 1_000_000.0;
/// The smallest dollar amount that is still a limit: one micro-dollar, the unit the ledger's
/// read-time cost is counted in. A positive number that rounds to zero would be "already over".
pub const MIN_TEAM_AI_LIMIT_USD: f64 = 0.000_001;

/// Human membership roles that may carry a display override. Agent labels are
/// a client `null` rule and are refused here.
pub const ROLE_LABEL_KEYS: &[&str] = &["owner", "admin", "member", "guest"];

/// UTF-8 byte cap for one role display string. 48 bytes covers Korean labels.
pub const MAX_ROLE_LABEL_BYTES: usize = 48;

/// Serialized PATCH body cap. Aligns with other JSON settings writes: far below
/// Axum's 2 MiB default so jsonb cannot be used as an unbounded dump.
pub const MAX_WORKSPACE_SETTINGS_JSON_BYTES: usize = 8_192;

/// Upper bound on `allowed_agent_models` entries.
pub const MAX_ALLOWED_AGENT_MODELS: usize = 32;

/// Upper bound on one model id, bytes not chars — model ids are ASCII.
pub const MAX_ALLOWED_AGENT_MODEL_BYTES: usize = 64;

/// ADR-0181 D8: welcome prompt character cap (proof ⑦ is 2001 chars → 400).
pub const MAX_WELCOME_PROMPT_CHARS: usize = 2000;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum WorkspaceSettingsInvalid {
    #[error("settings patch must be a JSON object")]
    NotAnObject,
    #[error("settings payload is too large")]
    PayloadTooLarge,
    #[error("unknown settings key: {0}")]
    UnknownKey(String),
    #[error("allowed_agent_models must be an array of strings")]
    AllowedAgentModelsShape,
    #[error("allowed_agent_models may hold at most {MAX_ALLOWED_AGENT_MODELS} entries")]
    AllowedAgentModelsCount,
    #[error("allowed_agent_models entry exceeds {MAX_ALLOWED_AGENT_MODEL_BYTES} bytes")]
    AllowedAgentModelsEntryLength,
    #[error("role_labels must be an object of role → non-empty string")]
    RoleLabelsShape,
    #[error("unknown role_labels key: {0}")]
    RoleLabelsUnknownRole(String),
    #[error("role_labels value exceeds {MAX_ROLE_LABEL_BYTES} bytes")]
    RoleLabelsEntryLength,
    #[error("welcome_agent_member_id must be a uuid")]
    WelcomeAgentMemberIdShape,
    #[error("team_ai_fast_path must be true or false")]
    TeamAiFastPathShape,
    #[error("team_ai_web_search must be true or false")]
    TeamAiWebSearchShape,
    #[error("agent_initiative must be true or false")]
    AgentInitiativeShape,
    #[error("agent_reactions must be one of off, status, free")]
    AgentReactionsShape,
    #[error("agent_self_expressions must be true or false")]
    AgentSelfExpressionsShape,
    #[error("file_collections must be true or false")]
    FileCollectionsShape,
    #[error("member_personal_hosted_connections must be true or false")]
    MemberPersonalHostedConnectionsShape,
    #[error("team_ai_roles must be an object of bundle → true or false")]
    TeamAiRolesShape,
    #[error("unknown team_ai_roles bundle: {0}")]
    TeamAiRolesUnknownBundle(String),
    #[error("team_ai_limits must be an object of dailyTokens, dailySearches, monthlyUsd and dailyDelegations")]
    TeamAiLimitsShape,
    #[error("unknown team_ai_limits field: {0}")]
    TeamAiLimitsUnknownField(String),
    #[error("team_ai_limits.{0} must be a whole number of at least 1 (no limit is the absence of the field, not 0)")]
    TeamAiLimitsCount(&'static str),
    #[error("team_ai_limits.dailyDelegations must be a whole number from 1 to 200 (the absence of the field means the default, not no limit)")]
    TeamAiLimitsDelegations,
    #[error("team_ai_limits.monthlyUsd must be a number above 0 and at most 1000000 (no limit is the absence of the field, not 0)")]
    TeamAiLimitsUsd,
    #[error("welcome_prompt must be a string")]
    WelcomePromptShape,
    #[error("welcome_prompt must be at most {MAX_WELCOME_PROMPT_CHARS} characters")]
    WelcomePromptLength,
    #[error("default_appearance must be an object of theme, accent, and wallpaper string ids")]
    DefaultAppearanceShape,
    #[error("unknown default_appearance field: {0}")]
    DefaultAppearanceUnknownField(String),
    #[error("default_appearance.{0} must be a closed lowercase id (at most {MAX_DEFAULT_APPEARANCE_ID_BYTES} chars)")]
    DefaultAppearanceValueInvalid(String),
    #[error("message_word_filter must be an array of strings")]
    MessageWordFilterShape,
    #[error("message_word_filter may hold at most {MAX_FILTER_WORDS} words")]
    MessageWordFilterCount,
    // 낱말은 문장에 적지 않고 따로 들고 가요([`Self::words`]).
    #[error("a message_word_filter word is longer than {MAX_FILTER_WORD_CHARS} characters")]
    MessageWordTooLong(BlockedWords),
    #[error("a message_word_filter word needs at least two letters besides spaces")]
    MessageWordTooShort(BlockedWords),
    #[error("a message_word_filter word is in the list twice")]
    MessageWordDuplicate(BlockedWords),
}

impl WorkspaceSettingsInvalid {
    pub fn is_payload_too_large(&self) -> bool {
        matches!(self, Self::PayloadTooLarge)
    }

    /// 앱이 까닭마다 다른 말을 하는 거절의 `error.code`예요 (ADR-0241 D11의 금칙어 줄).
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::MessageWordFilterCount => Some("message_word_too_many"),
            Self::MessageWordTooLong(_) => Some("message_word_too_long"),
            Self::MessageWordTooShort(_) => Some("message_word_too_short"),
            Self::MessageWordDuplicate(_) => Some("message_word_duplicate"),
            _ => None,
        }
    }

    /// 안 들어간 그 낱말이에요.
    pub fn words(&self) -> Option<&BlockedWords> {
        match self {
            Self::MessageWordTooLong(word)
            | Self::MessageWordTooShort(word)
            | Self::MessageWordDuplicate(word) => Some(word),
            _ => None,
        }
    }
}

/// RFC 7396-shaped top-level merge: named keys replace, omitted keys stay,
/// `null` deletes. Unknown keys are refused rather than stored.
pub fn merge_workspace_settings(
    existing: &Value,
    patch: &Value,
) -> Result<Value, WorkspaceSettingsInvalid> {
    let encoded = serde_json::to_vec(patch).unwrap_or_default();
    if encoded.len() > MAX_WORKSPACE_SETTINGS_JSON_BYTES {
        return Err(WorkspaceSettingsInvalid::PayloadTooLarge);
    }
    let Value::Object(patch_map) = patch else {
        return Err(WorkspaceSettingsInvalid::NotAnObject);
    };
    let mut current = match existing {
        Value::Object(map) => map.clone(),
        _ => Map::new(),
    };
    for (key, value) in patch_map {
        if !ALLOWED_SETTINGS_KEYS.contains(&key.as_str()) {
            return Err(WorkspaceSettingsInvalid::UnknownKey(key.clone()));
        }
        if value.is_null() {
            current.remove(key);
            continue;
        }
        if key == MESSAGE_WORD_FILTER_SETTING {
            // 목록을 통째로 바꿔요. 빈 목록은 없는 것과 같아서 열쇠를 남기지 않아요.
            let words = normalized_filter_words(value)?;
            if words.is_empty() {
                current.remove(key);
            } else {
                current.insert(key.clone(), json!(words));
            }
            continue;
        }
        validate_settings_value(key, value)?;
        if key == TEAM_AI_ROLES_SETTING {
            // The one key merged a level down (see [`merge_team_ai_roles`]).
            let merged = merge_team_ai_roles(current.get(key), value);
            current.insert(key.clone(), merged);
            continue;
        }
        if key == TEAM_AI_LIMITS_SETTING {
            // Merged a level down too, for the same reason and a worse failure: a patch that
            // names `dailyTokens` and replaced the object would silently DROP `monthlyUsd` — an
            // edit of one limit lifting another. A limit object with no field left is no limit,
            // so the key goes away rather than staying as an empty shell.
            let merged = merge_team_ai_limits(current.get(key), value);
            if merged.as_object().is_some_and(Map::is_empty) {
                current.remove(key);
            } else {
                current.insert(key.clone(), merged);
            }
            continue;
        }
        if key == DEFAULT_APPEARANCE_SETTING {
            // Whole-object replace, like `role_labels`. An empty object carries no default, so
            // drop the key rather than leaving an empty shell behind.
            if value.as_object().is_some_and(Map::is_empty) {
                current.remove(key);
            } else {
                current.insert(key.clone(), value.clone());
            }
            continue;
        }
        current.insert(key.clone(), value.clone());
    }
    Ok(Value::Object(current))
}

fn validate_settings_value(key: &str, value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    match key {
        "allowed_agent_models" => validate_allowed_agent_models(value),
        "role_labels" => validate_role_labels(value),
        "welcome_agent_member_id" => validate_welcome_agent_member_id(value),
        "welcome_prompt" => validate_welcome_prompt(value),
        "team_ai_fast_path" => {
            if value.is_boolean() {
                Ok(())
            } else {
                Err(WorkspaceSettingsInvalid::TeamAiFastPathShape)
            }
        }
        "team_ai_web_search" => {
            if value.is_boolean() {
                Ok(())
            } else {
                Err(WorkspaceSettingsInvalid::TeamAiWebSearchShape)
            }
        }
        // A literal boolean or nothing: the door reads anything else as *off* (it fails closed),
        // so a string `"false"` stored here would silently be a switch somebody meant to leave
        // on. Refuse it at the one place a person writes it.
        "agent_initiative" => {
            if value.is_boolean() {
                Ok(())
            } else {
                Err(WorkspaceSettingsInvalid::AgentInitiativeShape)
            }
        }
        TEAM_AI_ROLES_SETTING => validate_team_ai_roles(value),
        TEAM_AI_LIMITS_SETTING => validate_team_ai_limits(value),
        // One of the three words. The reader closes anything else to off, so a person who sent
        // `true` meaning "on" is told here instead of silently getting off.
        AGENT_REACTIONS_SETTING => match value.as_str().and_then(AgentReactionsMode::from_wire) {
            Some(_) => Ok(()),
            None => Err(WorkspaceSettingsInvalid::AgentReactionsShape),
        },
        // A literal boolean, like `agent_initiative`: the reader closes anything else.
        AGENT_SELF_EXPRESSIONS_SETTING => {
            if value.is_boolean() {
                Ok(())
            } else {
                Err(WorkspaceSettingsInvalid::AgentSelfExpressionsShape)
            }
        }
        DEFAULT_APPEARANCE_SETTING => validate_default_appearance(value),
        // ADR-0231 D4 · D7, ADR-0229 D3 (#6648): literal boolean only; reader fails closed to off.
        FILE_COLLECTIONS_SETTING => {
            if value.is_boolean() {
                Ok(())
            } else {
                Err(WorkspaceSettingsInvalid::FileCollectionsShape)
            }
        }
        // #6760 (R87): literal boolean only; the reader fails closed to off.
        MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING => {
            if value.is_boolean() {
                Ok(())
            } else {
                Err(WorkspaceSettingsInvalid::MemberPersonalHostedConnectionsShape)
            }
        }
        _ => Err(WorkspaceSettingsInvalid::UnknownKey(key.to_string())),
    }
}

/// `team_ai_limits` as PATCH sends it (B9-1): an object whose fields are among
/// [`TEAM_AI_LIMIT_FIELDS`]. A count is a JSON **integer** in `1..=`[`MAX_TEAM_AI_LIMIT_COUNT`]
/// (`1.5`, `"5"`, `true`, `0` and a negative are all 400); `monthlyUsd` is a number in
/// [`MIN_TEAM_AI_LIMIT_USD`]`..=`[`MAX_TEAM_AI_LIMIT_USD`]. A field may be `null` — that drops the
/// limit. `0` is never a limit: switching the helper off is `team_ai_fast_path`'s job (B9-3), and a
/// `0` stored here would read as "already over" on every call.
fn validate_team_ai_limits(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(fields) = value.as_object() else {
        return Err(WorkspaceSettingsInvalid::TeamAiLimitsShape);
    };
    for (field, limit) in fields {
        match field.as_str() {
            TEAM_AI_LIMIT_DAILY_TOKENS => validate_limit_count(TEAM_AI_LIMIT_DAILY_TOKENS, limit)?,
            TEAM_AI_LIMIT_DAILY_SEARCHES => {
                validate_limit_count(TEAM_AI_LIMIT_DAILY_SEARCHES, limit)?
            }
            TEAM_AI_LIMIT_MONTHLY_USD => {
                if !limit.is_null() && !valid_limit_usd(limit) {
                    return Err(WorkspaceSettingsInvalid::TeamAiLimitsUsd);
                }
            }
            TEAM_AI_LIMIT_DAILY_DELEGATIONS => {
                if !limit.is_null() && !valid_daily_delegations(limit) {
                    return Err(WorkspaceSettingsInvalid::TeamAiLimitsDelegations);
                }
            }
            other => {
                return Err(WorkspaceSettingsInvalid::TeamAiLimitsUnknownField(
                    other.to_string(),
                ))
            }
        }
    }
    Ok(())
}

fn validate_limit_count(
    field: &'static str,
    value: &Value,
) -> Result<(), WorkspaceSettingsInvalid> {
    if value.is_null() {
        return Ok(());
    }
    match value.as_i64() {
        Some(count) if (1..=MAX_TEAM_AI_LIMIT_COUNT).contains(&count) => Ok(()),
        _ => Err(WorkspaceSettingsInvalid::TeamAiLimitsCount(field)),
    }
}

/// A usable `dailyDelegations`: a JSON **integer** (`1.5`, `"5"`, `true` are not) in
/// [`MIN_TEAM_AI_DAILY_DELEGATIONS`]..=[`MAX_TEAM_AI_DAILY_DELEGATIONS`]. Shared with the reader so a
/// stored value this door would refuse reads as absent (the default), never as the number a hand edit left.
pub fn valid_daily_delegations(value: &Value) -> bool {
    value.as_i64().is_some_and(|count| {
        (MIN_TEAM_AI_DAILY_DELEGATIONS..=MAX_TEAM_AI_DAILY_DELEGATIONS).contains(&count)
    })
}

/// A usable `monthlyUsd`: a JSON number, finite, in range. Shared with the reader so a stored value
/// that this would refuse is read as absent rather than as some other limit.
pub fn valid_limit_usd(value: &Value) -> bool {
    value.as_f64().is_some_and(|usd| {
        usd.is_finite() && (MIN_TEAM_AI_LIMIT_USD..=MAX_TEAM_AI_LIMIT_USD).contains(&usd)
    })
}

/// `team_ai_limits` merged **a level down**: a named field replaces, an omitted field stays, a
/// `null` field is dropped. Only the three known fields are carried over from what is stored, so
/// nothing a hand edit left in the object survives the next save. The result holds numbers only.
fn merge_team_ai_limits(existing: Option<&Value>, patch: &Value) -> Value {
    let mut merged = Map::new();
    if let Some(Value::Object(stored)) = existing {
        for field in TEAM_AI_LIMIT_FIELDS {
            if let Some(value) = stored.get(field) {
                merged.insert(field.to_string(), value.clone());
            }
        }
    }
    if let Some(fields) = patch.as_object() {
        for (field, limit) in fields {
            if limit.is_null() {
                merged.remove(field);
            } else {
                merged.insert(field.clone(), limit.clone());
            }
        }
    }
    Value::Object(merged)
}

/// `team_ai_roles` as PATCH sends it: an object whose keys are among [`TEAM_AI_ROLES_KEYS`] and
/// whose values are a literal `true`/`false`, or `null` (drop that field = back to on).
/// `chat_read` is refused with every other unknown name: it is not a switch.
fn validate_team_ai_roles(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(fields) = value.as_object() else {
        return Err(WorkspaceSettingsInvalid::TeamAiRolesShape);
    };
    for (bundle, switch) in fields {
        if !TEAM_AI_ROLES_KEYS.contains(&bundle.as_str()) {
            return Err(WorkspaceSettingsInvalid::TeamAiRolesUnknownBundle(
                bundle.clone(),
            ));
        }
        if !(switch.is_boolean() || switch.is_null()) {
            return Err(WorkspaceSettingsInvalid::TeamAiRolesShape);
        }
    }
    Ok(())
}

/// The one key merged **a level down**. Every other nested value is replaced whole, but a patch
/// of `{"files": false}` that replaced the object would flip every bundle it did not name back
/// to *on* (an absent field reads as on) — an edit of one switch silently widening the others.
/// So a named field replaces, an omitted field stays, a `null` field is dropped. The result holds
/// booleans only; `existing` is read only if it is an object.
fn merge_team_ai_roles(existing: Option<&Value>, patch: &Value) -> Value {
    let mut merged = match existing {
        Some(Value::Object(fields)) => fields.clone(),
        _ => Map::new(),
    };
    if let Some(fields) = patch.as_object() {
        for (bundle, switch) in fields {
            if switch.is_null() {
                merged.remove(bundle);
            } else {
                merged.insert(bundle.clone(), switch.clone());
            }
        }
    }
    Value::Object(merged)
}

fn validate_allowed_agent_models(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(items) = value.as_array() else {
        return Err(WorkspaceSettingsInvalid::AllowedAgentModelsShape);
    };
    if items.len() > MAX_ALLOWED_AGENT_MODELS {
        return Err(WorkspaceSettingsInvalid::AllowedAgentModelsCount);
    }
    for item in items {
        let Some(model) = item.as_str() else {
            return Err(WorkspaceSettingsInvalid::AllowedAgentModelsShape);
        };
        if model.len() > MAX_ALLOWED_AGENT_MODEL_BYTES {
            return Err(WorkspaceSettingsInvalid::AllowedAgentModelsEntryLength);
        }
    }
    Ok(())
}

fn validate_role_labels(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(map) = value.as_object() else {
        return Err(WorkspaceSettingsInvalid::RoleLabelsShape);
    };
    for (key, label) in map {
        if !ROLE_LABEL_KEYS.contains(&key.as_str()) {
            return Err(WorkspaceSettingsInvalid::RoleLabelsUnknownRole(key.clone()));
        }
        let Some(text) = label.as_str() else {
            return Err(WorkspaceSettingsInvalid::RoleLabelsShape);
        };
        if text.trim().is_empty() {
            return Err(WorkspaceSettingsInvalid::RoleLabelsShape);
        }
        if text.len() > MAX_ROLE_LABEL_BYTES {
            return Err(WorkspaceSettingsInvalid::RoleLabelsEntryLength);
        }
    }
    Ok(())
}

fn validate_welcome_agent_member_id(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(text) = value.as_str() else {
        return Err(WorkspaceSettingsInvalid::WelcomeAgentMemberIdShape);
    };
    Uuid::parse_str(text)
        .map(|_| ())
        .map_err(|_| WorkspaceSettingsInvalid::WelcomeAgentMemberIdShape)
}

fn validate_welcome_prompt(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(text) = value.as_str() else {
        return Err(WorkspaceSettingsInvalid::WelcomePromptShape);
    };
    if text.chars().count() > MAX_WELCOME_PROMPT_CHARS {
        return Err(WorkspaceSettingsInvalid::WelcomePromptLength);
    }
    Ok(())
}

/// Member-readable projection of `settings.role_labels`. Missing or non-object
/// values become `{}`. The rest of the bag is never returned.
pub fn project_role_labels(settings: &Value) -> Value {
    match settings.get("role_labels") {
        Some(Value::Object(_)) => settings["role_labels"].clone(),
        _ => json!({}),
    }
}

/// Plain appearance id segment: lowercase ASCII letters, digits, and single internal hyphens.
fn is_valid_appearance_slug(raw: &str) -> bool {
    !raw.is_empty()
        && !raw.starts_with('-')
        && !raw.ends_with('-')
        && !raw.contains("--")
        && raw
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

/// Syntax check for one `default_appearance` field value (ADR-0174 증보 2026-11-30 W1).
///
/// The server checks syntax only (catalog membership is decided by the receiving client):
/// - At most [`MAX_DEFAULT_APPEARANCE_ID_BYTES`] (64) bytes/chars total.
/// - `theme`: plain id or `catalog:<id>` (`user:` and other prefixes are refused).
/// - `accent`: plain id (`#RRGGBB`, gradients, and prefixed values are refused).
/// - `wallpaper`: plain id except photo kinds (`image`, `photo`; objects, `attachment:`,
///   gradients, and URLs are refused).
pub fn is_valid_default_appearance_field(field: &str, raw: &str) -> bool {
    if raw.len() > MAX_DEFAULT_APPEARANCE_ID_BYTES {
        return false;
    }
    match field {
        "theme" => match raw.strip_prefix("catalog:") {
            Some(catalog_id) => is_valid_appearance_slug(catalog_id),
            None => is_valid_appearance_slug(raw),
        },
        "accent" => is_valid_appearance_slug(raw),
        "wallpaper" => !matches!(raw, "image" | "photo") && is_valid_appearance_slug(raw),
        _ => false,
    }
}

fn validate_default_appearance(value: &Value) -> Result<(), WorkspaceSettingsInvalid> {
    let Some(fields) = value.as_object() else {
        return Err(WorkspaceSettingsInvalid::DefaultAppearanceShape);
    };
    for (field, entry) in fields {
        if !DEFAULT_APPEARANCE_KEYS.contains(&field.as_str()) {
            return Err(WorkspaceSettingsInvalid::DefaultAppearanceUnknownField(
                field.clone(),
            ));
        }
        let Some(raw) = entry.as_str() else {
            return Err(WorkspaceSettingsInvalid::DefaultAppearanceShape);
        };
        if !is_valid_default_appearance_field(field, raw) {
            return Err(WorkspaceSettingsInvalid::DefaultAppearanceValueInvalid(
                field.clone(),
            ));
        }
    }
    Ok(())
}

/// Validate and project a raw `settings.default_appearance` object for member-readable responses
/// (`WorkspaceDto.defaultAppearance`). Only closed keys with syntactically valid string values
/// survive; absent, malformed, or empty objects yield `None` so the key is omitted on the wire.
pub fn project_default_appearance_value(value: &Value) -> Option<Value> {
    let map = value.as_object()?;
    let mut projected = Map::new();
    for field in DEFAULT_APPEARANCE_KEYS {
        if let Some(raw) = map.get(field).and_then(Value::as_str) {
            if is_valid_default_appearance_field(field, raw) {
                projected.insert(field.to_string(), Value::String(raw.to_string()));
            }
        }
    }
    if projected.is_empty() {
        None
    } else {
        Some(Value::Object(projected))
    }
}

/// Member-readable projection of `settings.default_appearance`. Missing, invalid, or empty values
/// yield `None` (key omitted from `WorkspaceDto`). The rest of the bag is never returned.
pub fn project_default_appearance(settings: &Value) -> Option<Value> {
    settings
        .get(DEFAULT_APPEARANCE_SETTING)
        .and_then(project_default_appearance_value)
}

/// Read the stored bag, or `None` when RLS hides the workspace row.
pub async fn read_workspace_settings(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Option<Value>, DbError> {
    let settings: Option<Value> =
        sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
            .bind(workspace_id)
            .fetch_optional(conn)
            .await?;
    Ok(settings)
}

/// PATCH-only read: take the row lock before the app merges.
///
/// Merge happens in-process, so an unlocked read lets two concurrent PATCHes
/// each merge against the same snapshot and the later commit wipes the
/// earlier one's keys.
pub async fn read_workspace_settings_for_update(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Option<Value>, DbError> {
    let settings: Option<Value> =
        sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1 FOR UPDATE")
            .bind(workspace_id)
            .fetch_optional(conn)
            .await?;
    Ok(settings)
}

/// Replace the stored bag. `updated_at` advances so a later rename token moves.
pub async fn write_workspace_settings(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    settings: &Value,
) -> Result<Option<Value>, DbError> {
    let settings: Option<Value> = sqlx::query_scalar(
        "UPDATE workspace SET settings = $2, updated_at = now() \
          WHERE id = $1 RETURNING settings",
    )
    .bind(workspace_id)
    .bind(settings)
    .fetch_optional(conn)
    .await?;
    Ok(settings)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn empty_patch_preserves_existing_keys() {
        let existing = json!({"role_labels": {"owner": "대표"}});
        let merged = merge_workspace_settings(&existing, &json!({})).expect("empty patch");
        assert_eq!(merged, existing);
    }

    #[test]
    fn patch_adds_allowed_key_without_dropping_others() {
        let existing = json!({"role_labels": {"owner": "대표"}});
        let merged = merge_workspace_settings(
            &existing,
            &json!({"allowed_agent_models": ["hermes-agent"]}),
        )
        .expect("merge");
        assert_eq!(merged["allowed_agent_models"], json!(["hermes-agent"]));
        assert_eq!(merged["role_labels"], json!({"owner": "대표"}));
    }

    #[test]
    fn null_deletes_only_the_named_key() {
        let existing = json!({
            "allowed_agent_models": ["hermes-agent"],
            "role_labels": {"owner": "대표"}
        });
        let merged =
            merge_workspace_settings(&existing, &json!({"allowed_agent_models": null})).unwrap();
        assert!(merged.get("allowed_agent_models").is_none());
        assert_eq!(merged["role_labels"], json!({"owner": "대표"}));
    }

    #[test]
    fn unknown_keys_are_refused() {
        assert!(matches!(
            merge_workspace_settings(&json!({}), &json!({"allowedAgentModels": ["x"]})),
            Err(WorkspaceSettingsInvalid::UnknownKey(_))
        ));
        assert!(matches!(
            merge_workspace_settings(&json!({}), &json!({"totally_unknown": true})),
            Err(WorkspaceSettingsInvalid::UnknownKey(_))
        ));
    }

    #[test]
    fn role_labels_are_accepted_and_replaced_whole() {
        let merged = merge_workspace_settings(
            &json!({"role_labels": {"owner": "대표", "admin": "관리자"}}),
            &json!({"role_labels": {"owner": "마스터"}}),
        )
        .unwrap();
        assert_eq!(merged["role_labels"], json!({"owner": "마스터"}));
        assert!(
            merged["role_labels"].get("admin").is_none(),
            "top-level merge replaces the object; omitted role keys drop"
        );
    }

    #[test]
    fn role_labels_null_deletes_the_key() {
        let existing = json!({
            "allowed_agent_models": ["hermes-agent"],
            "role_labels": {"owner": "대표"}
        });
        let merged = merge_workspace_settings(&existing, &json!({"role_labels": null})).unwrap();
        assert!(merged.get("role_labels").is_none());
        assert_eq!(merged["allowed_agent_models"], json!(["hermes-agent"]));
        assert_eq!(project_role_labels(&merged), json!({}));
    }

    #[test]
    fn role_labels_shape_violations_are_refused() {
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": []})),
            Err(WorkspaceSettingsInvalid::RoleLabelsShape)
        );
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": "owner"})),
            Err(WorkspaceSettingsInvalid::RoleLabelsShape)
        );
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": {"owner": ""}})),
            Err(WorkspaceSettingsInvalid::RoleLabelsShape)
        );
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": {"owner": "   "}})),
            Err(WorkspaceSettingsInvalid::RoleLabelsShape)
        );
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": {"owner": 1}})),
            Err(WorkspaceSettingsInvalid::RoleLabelsShape)
        );
        assert!(matches!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": {"hermes": "봇"}})),
            Err(WorkspaceSettingsInvalid::RoleLabelsUnknownRole(key)) if key == "hermes"
        ));
        let too_long = "가".repeat(17); // 51 UTF-8 bytes
        assert!(too_long.len() > MAX_ROLE_LABEL_BYTES);
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"role_labels": {"owner": too_long}})),
            Err(WorkspaceSettingsInvalid::RoleLabelsEntryLength)
        );
    }

    #[test]
    fn project_role_labels_is_the_one_key_or_empty() {
        assert_eq!(project_role_labels(&json!({})), json!({}));
        assert_eq!(
            project_role_labels(&json!({"allowed_agent_models": ["secret"]})),
            json!({})
        );
        assert_eq!(
            project_role_labels(&json!({"role_labels": {"owner": "대표"}})),
            json!({"owner": "대표"})
        );
        assert_eq!(
            project_role_labels(&json!({"role_labels": "not-an-object"})),
            json!({})
        );
    }

    #[test]
    fn allowed_agent_models_must_be_a_string_array() {
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"allowed_agent_models": "x"})),
            Err(WorkspaceSettingsInvalid::AllowedAgentModelsShape)
        );
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"allowed_agent_models": [1]})),
            Err(WorkspaceSettingsInvalid::AllowedAgentModelsShape)
        );
    }

    #[test]
    fn array_and_entry_caps_are_closed() {
        let too_many: Vec<String> = (0..=MAX_ALLOWED_AGENT_MODELS)
            .map(|i| format!("m{i}"))
            .collect();
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"allowed_agent_models": too_many})),
            Err(WorkspaceSettingsInvalid::AllowedAgentModelsCount)
        );
        let too_long = "m".repeat(MAX_ALLOWED_AGENT_MODEL_BYTES + 1);
        assert_eq!(
            merge_workspace_settings(&json!({}), &json!({"allowed_agent_models": [too_long]})),
            Err(WorkspaceSettingsInvalid::AllowedAgentModelsEntryLength)
        );
    }

    #[test]
    fn oversized_patch_is_payload_too_large() {
        let patch = json!({
            "allowed_agent_models": ["ok"],
            "pad": "x".repeat(MAX_WORKSPACE_SETTINGS_JSON_BYTES)
        });
        assert_eq!(
            merge_workspace_settings(&json!({}), &patch),
            Err(WorkspaceSettingsInvalid::PayloadTooLarge)
        );
    }

    #[test]
    fn empty_allowed_list_is_a_present_key() {
        let merged =
            merge_workspace_settings(&json!({}), &json!({"allowed_agent_models": []})).unwrap();
        assert_eq!(merged, json!({"allowed_agent_models": []}));
    }

    /// ADR-0241 D8 (#8175): 목록은 통째로 바뀌고, 비우면 열쇠도 없어요. 한글로 꽉 채운 100개도 한 번에 들어가요. 안 되는 까닭은
    /// 저마다 다른 이름이고, 낱말은 문장이 아니라 따로 실려요.
    #[test]
    fn the_word_filter_is_replaced_whole_and_says_why_it_cannot() {
        let set = |bag: &Value, words: Value| {
            merge_workspace_settings(bag, &json!({MESSAGE_WORD_FILTER_SETTING: words}))
        };
        let full: Vec<String> = (0..MAX_FILTER_WORDS as u32)
            .map(|n| char::from_u32(0xAC00 + n).expect("한글").to_string())
            .map(|letter| letter.repeat(MAX_FILTER_WORD_CHARS))
            .collect();
        let bag = set(&json!({"welcome_prompt": "안녕"}), json!(full)).expect("100개");
        assert_eq!(bag[MESSAGE_WORD_FILTER_SETTING], json!(full));
        let bag = set(&bag, json!(["  월급 도둑 "])).expect("바꾸기");
        assert_eq!(bag[MESSAGE_WORD_FILTER_SETTING], json!(["월급 도둑"]));
        for none in [json!([]), Value::Null] {
            let cleared = set(&bag, none).expect("비우기");
            assert_eq!(cleared, json!({"welcome_prompt": "안녕"}));
        }
        let long = "가".repeat(MAX_FILTER_WORD_CHARS + 1);
        let mut over = full;
        over.push("하나 더".into());
        for (words, code, word) in [
            (json!(over), Some("message_word_too_many"), None),
            (json!([long]), Some("message_word_too_long"), Some(&*long)),
            (
                json!(["가나", " 가 "]),
                Some("message_word_too_short"),
                Some("가"),
            ),
            (
                json!(["Spam", "ｓｐａｍ"]),
                Some("message_word_duplicate"),
                Some("ｓｐａｍ"),
            ),
            (json!("가나"), None, None),
            (json!([1]), None, None),
        ] {
            let refused = set(&bag, words).expect_err("거절");
            assert_eq!(refused.code(), code, "{refused}");
            let told = refused.words().map(|words| words.as_slice().join(","));
            assert_eq!(told.as_deref(), word, "{refused}");
            if let Some(word) = word {
                assert!(!refused.to_string().contains(word), "{refused}");
                assert!(!format!("{refused:?}").contains(word), "{refused}");
            }
        }
    }

    /// ADR-0186 증보 v5 U-b-3: the unasked-card switch is a writable boolean — a literal `true` or
    /// `false`, never a string or a number the door would have to read as *off* — and `null` takes
    /// the key out (absent = on).
    #[test]
    fn agent_initiative_is_a_writable_boolean_switch() {
        for on_or_off in [true, false] {
            let merged =
                merge_workspace_settings(&json!({}), &json!({"agent_initiative": on_or_off}))
                    .expect("a boolean is a switch");
            assert_eq!(merged["agent_initiative"], json!(on_or_off));
        }
        for not_a_switch in [
            json!("false"),
            json!("true"),
            json!(0),
            json!(1),
            json!([]),
            json!({}),
        ] {
            assert_eq!(
                merge_workspace_settings(&json!({}), &json!({"agent_initiative": not_a_switch})),
                Err(WorkspaceSettingsInvalid::AgentInitiativeShape),
                "{not_a_switch} is not a switch"
            );
        }
        let cleared = merge_workspace_settings(
            &json!({"agent_initiative": false, "role_labels": {"owner": "대표"}}),
            &json!({"agent_initiative": null}),
        )
        .unwrap();
        assert!(
            cleared.get("agent_initiative").is_none(),
            "null = back to on"
        );
        assert_eq!(cleared["role_labels"], json!({"owner": "대표"}));
    }

    /// ADR-0201 증보 v3 B3 (#4964): `team_ai_roles` is a writable object of booleans over the seven
    /// switchable bundles (`hermes` since ADR-0201 증보 v4, #5369). `chat_read`, an unknown bundle, a non-boolean and a non-object are 400.
    #[test]
    fn team_ai_roles_takes_only_booleans_for_the_seven_switchable_bundles() {
        assert!(ALLOWED_SETTINGS_KEYS.contains(&"team_ai_roles"));
        for bundle in TEAM_AI_ROLES_KEYS {
            for on in [true, false] {
                let merged =
                    merge_workspace_settings(&json!({}), &json!({"team_ai_roles": {bundle: on}}))
                        .unwrap_or_else(|error| panic!("{bundle}: {error}"));
                assert_eq!(merged["team_ai_roles"], json!({bundle: on}));
            }
        }
        for (patch, expected) in [
            (
                json!({"team_ai_roles": {"chat_read": false}}),
                WorkspaceSettingsInvalid::TeamAiRolesUnknownBundle("chat_read".into()),
            ),
            (
                json!({"team_ai_roles": {"chat_read": true}}),
                WorkspaceSettingsInvalid::TeamAiRolesUnknownBundle("chat_read".into()),
            ),
            (
                json!({"team_ai_roles": {"filez": true}}),
                WorkspaceSettingsInvalid::TeamAiRolesUnknownBundle("filez".into()),
            ),
            (
                json!({"team_ai_roles": {"files": "off"}}),
                WorkspaceSettingsInvalid::TeamAiRolesShape,
            ),
            (
                json!({"team_ai_roles": {"files": 0}}),
                WorkspaceSettingsInvalid::TeamAiRolesShape,
            ),
            (
                json!({"team_ai_roles": ["files"]}),
                WorkspaceSettingsInvalid::TeamAiRolesShape,
            ),
            (
                json!({"team_ai_roles": false}),
                WorkspaceSettingsInvalid::TeamAiRolesShape,
            ),
        ] {
            assert_eq!(
                merge_workspace_settings(&json!({}), &patch),
                Err(expected),
                "{patch}"
            );
        }
    }

    /// A patch that names one switch moves that switch and no other: the object is merged a level
    /// down, `null` drops a field (back to on), and `null` for the key drops the whole object.
    #[test]
    fn a_team_ai_roles_patch_moves_only_the_switches_it_names() {
        let existing = json!({
            "role_labels": {"owner": "대표"},
            "team_ai_roles": {"files": false, "invite_access": false}
        });
        let merged =
            merge_workspace_settings(&existing, &json!({"team_ai_roles": {"memory": false}}))
                .unwrap();
        assert_eq!(
            merged["team_ai_roles"],
            json!({"files": false, "invite_access": false, "memory": false}),
            "the switches the patch did not name stay as they were"
        );
        assert_eq!(merged["role_labels"], json!({"owner": "대표"}));

        let back_on = merge_workspace_settings(
            &merged,
            &json!({"team_ai_roles": {"files": true, "invite_access": null}}),
        )
        .unwrap();
        assert_eq!(
            back_on["team_ai_roles"],
            json!({"files": true, "memory": false}),
            "`true` replaces, `null` drops the field"
        );

        let cleared = merge_workspace_settings(&back_on, &json!({"team_ai_roles": null})).unwrap();
        assert!(cleared.get("team_ai_roles").is_none());
        assert_eq!(cleared["role_labels"], json!({"owner": "대표"}));

        // A stored value that is not an object is replaced, not merged into.
        let repaired = merge_workspace_settings(
            &json!({"team_ai_roles": "everything"}),
            &json!({"team_ai_roles": {"code": false}}),
        )
        .unwrap();
        assert_eq!(repaired["team_ai_roles"], json!({"code": false}));
    }

    /// ADR-0181 D8 / #1960: `welcome_prompt` is a writable settings key.
    #[test]
    fn welcome_prompt_is_an_allowed_key() {
        let copy = "무엇을 만들고 계세요? 하나 가져오시면 같이 시작해요";
        let merged = merge_workspace_settings(&json!({}), &json!({"welcome_prompt": copy}));
        assert!(merged.is_ok(), "{merged:?}");
        assert_eq!(merged.unwrap()["welcome_prompt"], json!(copy));
    }

    /// Proof ⑦: 2001 characters is 400, and it is a prompt-length error — not
    /// an unknown-key refusal that would also happen to be 400.
    #[test]
    fn welcome_prompt_rejects_2001_characters() {
        let too_long = "가".repeat(2001);
        let err = merge_workspace_settings(&json!({}), &json!({"welcome_prompt": too_long}))
            .expect_err("2001 chars must refuse");
        let msg = err.to_string();
        assert!(
            !msg.starts_with("unknown settings key"),
            "must be a prompt-length error, not an unknown-key error: {msg}"
        );
        assert!(
            msg.contains("2000"),
            "error must name the 2000-character cap: {msg}"
        );
    }

    /// ADR-0181 D3 / #1960: `welcome_agent_member_id` is a writable uuid key.
    #[test]
    fn welcome_agent_member_id_accepts_a_uuid_string() {
        let id = "00000000-0000-0000-0000-000000000001";
        let merged = merge_workspace_settings(&json!({}), &json!({"welcome_agent_member_id": id}));
        assert!(merged.is_ok(), "{merged:?}");
        assert_eq!(merged.unwrap()["welcome_agent_member_id"], json!(id));
    }

    /// ADR-0201 증보 v4 P7 (#5369): `dailyDelegations` is a whole number in 1..=200 and nothing else —
    /// `0` is not a limit (delegation is switched off by the bundle or the operator's ceiling),
    /// `201` is above the hard stop that holds whatever the operator's ceiling says, and a `null`
    /// drops the field (back to the default). The fourth field does not loosen the other three.
    #[test]
    fn daily_delegations_takes_a_whole_number_from_1_to_200_only() {
        for bad in [
            json!({"team_ai_limits": {"dailyDelegations": 0}}),
            json!({"team_ai_limits": {"dailyDelegations": -1}}),
            json!({"team_ai_limits": {"dailyDelegations": MAX_TEAM_AI_DAILY_DELEGATIONS + 1}}),
            json!({"team_ai_limits": {"dailyDelegations": 30.5}}),
            json!({"team_ai_limits": {"dailyDelegations": 30.0}}),
            json!({"team_ai_limits": {"dailyDelegations": "30"}}),
            json!({"team_ai_limits": {"dailyDelegations": true}}),
            json!({"team_ai_limits": {"dailyDelegations": [30]}}),
            // the neighbours' numbers do not carry over: a huge token count is fine, a huge delegation count is not
            json!({"team_ai_limits": {"dailyDelegations": MAX_TEAM_AI_LIMIT_COUNT}}),
        ] {
            assert_eq!(
                merge_workspace_settings(&json!({}), &bad).unwrap_err(),
                WorkspaceSettingsInvalid::TeamAiLimitsDelegations,
                "{bad}"
            );
        }
        for good in [
            MIN_TEAM_AI_DAILY_DELEGATIONS,
            30,
            MAX_TEAM_AI_DAILY_DELEGATIONS,
        ] {
            let merged = merge_workspace_settings(
                &json!({}),
                &json!({"team_ai_limits": {"dailyDelegations": good}}),
            )
            .unwrap_or_else(|error| panic!("{good}: {error}"));
            assert_eq!(merged["team_ai_limits"], json!({"dailyDelegations": good}));
        }
        // null drops the field and keeps the others
        let merged = merge_workspace_settings(
            &json!({"team_ai_limits": {"dailyTokens": 5, "dailyDelegations": 9}}),
            &json!({"team_ai_limits": {"dailyDelegations": null}}),
        )
        .unwrap();
        assert_eq!(merged["team_ai_limits"], json!({"dailyTokens": 5}));
        assert_eq!(TEAM_AI_LIMIT_FIELDS.len(), 4);
        assert!(valid_daily_delegations(&json!(200)) && !valid_daily_delegations(&json!(201)));
    }

    /// ADR-0201 증보 v3 B9-1 (#4944): `team_ai_limits` takes only the three fields, each a real
    /// limit. `0` and a negative are NOT limits (400), a count is a whole number, `monthlyUsd` is a
    /// number above zero, and an unknown field is refused by name.
    #[test]
    fn team_ai_limits_take_three_real_limits_and_nothing_else() {
        for bad in [
            json!({"team_ai_limits": {"dailyTokens": 0}}),
            json!({"team_ai_limits": {"dailyTokens": -5}}),
            json!({"team_ai_limits": {"dailyTokens": 1.5}}),
            json!({"team_ai_limits": {"dailyTokens": 1000.0}}),
            json!({"team_ai_limits": {"dailyTokens": "1000"}}),
            json!({"team_ai_limits": {"dailyTokens": true}}),
            json!({"team_ai_limits": {"dailyTokens": MAX_TEAM_AI_LIMIT_COUNT + 1}}),
            json!({"team_ai_limits": {"dailySearches": 0}}),
            json!({"team_ai_limits": {"dailySearches": -1}}),
            json!({"team_ai_limits": {"monthlyUsd": 0}}),
            json!({"team_ai_limits": {"monthlyUsd": 0.0}}),
            json!({"team_ai_limits": {"monthlyUsd": -0.5}}),
            json!({"team_ai_limits": {"monthlyUsd": "12"}}),
            json!({"team_ai_limits": {"monthlyUsd": 0.0000001}}),
            json!({"team_ai_limits": {"monthlyUsd": MAX_TEAM_AI_LIMIT_USD + 1.0}}),
            json!({"team_ai_limits": {"dailyToken": 5}}),
            json!({"team_ai_limits": {"daily_tokens": 5}}),
            json!({"team_ai_limits": {"weeklyTokens": 5}}),
            json!({"team_ai_limits": [5]}),
            json!({"team_ai_limits": 5}),
            json!({"team_ai_limits": true}),
        ] {
            let refused = merge_workspace_settings(&json!({}), &bad);
            assert!(
                matches!(
                    refused,
                    Err(WorkspaceSettingsInvalid::TeamAiLimitsShape
                        | WorkspaceSettingsInvalid::TeamAiLimitsUnknownField(_)
                        | WorkspaceSettingsInvalid::TeamAiLimitsCount(_)
                        | WorkspaceSettingsInvalid::TeamAiLimitsUsd)
                ),
                "{bad} must be a limits refusal: {refused:?}"
            );
        }
        assert!(matches!(
            merge_workspace_settings(&json!({}), &json!({"team_ai_limits": {"dailyToken": 5}})),
            Err(WorkspaceSettingsInvalid::TeamAiLimitsUnknownField(name)) if name == "dailyToken"
        ));
        let ok = merge_workspace_settings(
            &json!({}),
            &json!({"team_ai_limits": {"dailyTokens": 500000, "dailySearches": 1, "monthlyUsd": 12.5}}),
        )
        .unwrap();
        assert_eq!(
            ok["team_ai_limits"],
            json!({"dailyTokens": 500000, "dailySearches": 1, "monthlyUsd": 12.5})
        );
        assert!(
            merge_workspace_settings(&json!({}), &json!({"team_ai_limits": {"monthlyUsd": 3}}))
                .is_ok(),
            "a whole dollar amount is a number too"
        );
    }

    /// The limits merge **one level down**: a patch that names one limit never moves another (a
    /// whole-object replace would have lifted `monthlyUsd` the moment someone set `dailyTokens`),
    /// `null` drops a field, and an object left with no field is no limit — the key goes.
    #[test]
    fn team_ai_limits_merge_one_limit_at_a_time_and_empty_means_no_limit() {
        let first = merge_workspace_settings(
            &json!({"role_labels": {"owner": "대표"}}),
            &json!({"team_ai_limits": {"monthlyUsd": 20}}),
        )
        .unwrap();
        let second =
            merge_workspace_settings(&first, &json!({"team_ai_limits": {"dailyTokens": 100000}}))
                .unwrap();
        assert_eq!(
            second["team_ai_limits"],
            json!({"monthlyUsd": 20, "dailyTokens": 100000}),
            "naming dailyTokens must not drop monthlyUsd"
        );
        assert_eq!(second["role_labels"], json!({"owner": "대표"}));
        let replaced =
            merge_workspace_settings(&second, &json!({"team_ai_limits": {"dailyTokens": 7}}))
                .unwrap();
        assert_eq!(replaced["team_ai_limits"]["dailyTokens"], json!(7));
        let dropped =
            merge_workspace_settings(&replaced, &json!({"team_ai_limits": {"monthlyUsd": null}}))
                .unwrap();
        assert_eq!(dropped["team_ai_limits"], json!({"dailyTokens": 7}));
        let none_left =
            merge_workspace_settings(&dropped, &json!({"team_ai_limits": {"dailyTokens": null}}))
                .unwrap();
        assert!(
            none_left.get("team_ai_limits").is_none(),
            "no field left = no limit"
        );
        let whole_null =
            merge_workspace_settings(&second, &json!({"team_ai_limits": null})).unwrap();
        assert!(whole_null.get("team_ai_limits").is_none());
        let empty = merge_workspace_settings(&json!({}), &json!({"team_ai_limits": {}})).unwrap();
        assert!(empty.get("team_ai_limits").is_none(), "{{}} stores nothing");
        // Hand-edited leftovers are not carried into the next save.
        let cleaned = merge_workspace_settings(
            &json!({"team_ai_limits": {"dailyTokens": 5, "stray": 1}}),
            &json!({"team_ai_limits": {"dailySearches": 2}}),
        )
        .unwrap();
        assert_eq!(
            cleaned["team_ai_limits"],
            json!({"dailyTokens": 5, "dailySearches": 2})
        );
    }

    #[test]
    fn file_collections_switch_defaults_off_and_accepts_only_literal_boolean() {
        assert!(ALLOWED_SETTINGS_KEYS.contains(&FILE_COLLECTIONS_SETTING));
        // Fail closed when absent, false, null, missing workspace, or non-boolean.
        assert!(!file_collections_enabled(None));
        assert!(!file_collections_enabled(Some(&json!({}))));
        assert!(!file_collections_enabled(Some(
            &json!({"file_collections": false})
        )));
        assert!(!file_collections_enabled(Some(
            &json!({"file_collections": null})
        )));
        for non_bool in [json!("true"), json!(1), json!([]), json!({})] {
            assert!(
                !file_collections_enabled(Some(&json!({"file_collections": non_bool}))),
                "non-boolean {non_bool} must fail closed"
            );
            assert_eq!(
                merge_workspace_settings(&json!({}), &json!({"file_collections": non_bool})),
                Err(WorkspaceSettingsInvalid::FileCollectionsShape),
                "non-boolean {non_bool} must be refused on PATCH"
            );
        }
        // Positive control: literal true opens; false/null closes.
        let enabled = merge_workspace_settings(&json!({}), &json!({"file_collections": true}))
            .expect("true accepted");
        assert!(file_collections_enabled(Some(&enabled)));
        let disabled = merge_workspace_settings(&enabled, &json!({"file_collections": false}))
            .expect("false accepted");
        assert!(!file_collections_enabled(Some(&disabled)));
        let deleted = merge_workspace_settings(&enabled, &json!({"file_collections": null}))
            .expect("null deletes key");
        assert!(deleted.get(FILE_COLLECTIONS_SETTING).is_none());
        assert!(!file_collections_enabled(Some(&deleted)));
    }

    /// ADR-0174 증보 2026-11-30 W1·W2 (#6647): closed three-key object (`theme`, `accent`,
    /// `wallpaper`), syntax-only validation up to 64 chars, whole-object replace, and empty/null
    /// clears the key so member projection omits `defaultAppearance`.
    #[test]
    fn default_appearance_accepts_valid_ids_including_unknown_catalog_and_64_chars() {
        assert!(ALLOWED_SETTINGS_KEYS.contains(&DEFAULT_APPEARANCE_SETTING));

        // All three optional fields, including a catalog id not in the current catalog (syntax only).
        let merged = merge_workspace_settings(
            &json!({"role_labels": {"owner": "대표"}}),
            &json!({
                "default_appearance": {
                    "theme": "catalog:future-theme-2027",
                    "accent": "seongun",
                    "wallpaper": "saebyeok"
                }
            }),
        )
        .expect("syntax-valid unknown catalog id must pass");
        assert_eq!(
            merged["default_appearance"],
            json!({
                "theme": "catalog:future-theme-2027",
                "accent": "seongun",
                "wallpaper": "saebyeok"
            })
        );
        assert_eq!(merged["role_labels"], json!({"owner": "대표"}));

        // Whole-object replace with a single optional field drops omitted fields.
        let replaced = merge_workspace_settings(
            &merged,
            &json!({"default_appearance": {"theme": "dawnsky"}}),
        )
        .expect("single optional field");
        assert_eq!(replaced["default_appearance"], json!({"theme": "dawnsky"}));

        // Exact 64-char boundary passes (both plain id and `catalog:` prefixed id).
        let plain_64 = "a".repeat(64);
        let catalog_64 = format!("catalog:{}", "b".repeat(56));
        assert_eq!(plain_64.len(), 64);
        assert_eq!(catalog_64.len(), 64);
        let at_limit = merge_workspace_settings(
            &json!({}),
            &json!({
                "default_appearance": {
                    "theme": catalog_64,
                    "accent": plain_64,
                    "wallpaper": plain_64
                }
            }),
        )
        .expect("64-char ids must pass");
        assert_eq!(at_limit["default_appearance"]["theme"], json!(catalog_64));
        assert_eq!(at_limit["default_appearance"]["accent"], json!(plain_64));
        assert_eq!(at_limit["default_appearance"]["wallpaper"], json!(plain_64));

        // Plain 64-char theme id passes too.
        assert!(merge_workspace_settings(
            &json!({}),
            &json!({"default_appearance": {"theme": plain_64}})
        )
        .is_ok());

        // `null` and `{}` both clear the key.
        let cleared_null =
            merge_workspace_settings(&replaced, &json!({"default_appearance": null})).unwrap();
        assert!(cleared_null.get("default_appearance").is_none());
        assert_eq!(cleared_null["role_labels"], json!({"owner": "대표"}));
        let cleared_empty =
            merge_workspace_settings(&replaced, &json!({"default_appearance": {}})).unwrap();
        assert!(cleared_empty.get("default_appearance").is_none());
        assert_eq!(cleared_empty["role_labels"], json!({"owner": "대표"}));
    }

    /// ADR-0174 W Acceptance #2 · #3 · #11 (#6647): all eight out-of-vocabulary samples plus
    /// theme files and two-stop gradient values are rejected.
    #[test]
    fn default_appearance_refuses_closed_key_and_syntax_violations() {
        // 1) Color scheme (closed-key violation)
        assert_eq!(
            merge_workspace_settings(
                &json!({}),
                &json!({"default_appearance": {"scheme": "dark"}})
            ),
            Err(WorkspaceSettingsInvalid::DefaultAppearanceUnknownField(
                "scheme".into()
            ))
        );
        // 2) Font (closed-key violation)
        assert_eq!(
            merge_workspace_settings(
                &json!({}),
                &json!({"default_appearance": {"fontSans": "Inter"}})
            ),
            Err(WorkspaceSettingsInvalid::DefaultAppearanceUnknownField(
                "fontSans".into()
            ))
        );
        // 3) Unknown key (closed-key violation)
        assert_eq!(
            merge_workspace_settings(
                &json!({}),
                &json!({"default_appearance": {"theme": "dawnsky", "density": "compact"}})
            ),
            Err(WorkspaceSettingsInvalid::DefaultAppearanceUnknownField(
                "density".into()
            ))
        );
        // 4) `user:` reference
        assert_eq!(
            merge_workspace_settings(
                &json!({}),
                &json!({"default_appearance": {"theme": "user:custom-1"}})
            ),
            Err(WorkspaceSettingsInvalid::DefaultAppearanceValueInvalid(
                "theme".into()
            ))
        );
        // 5) `#RRGGBB` hex color
        assert_eq!(
            merge_workspace_settings(
                &json!({}),
                &json!({"default_appearance": {"accent": "#336699"}})
            ),
            Err(WorkspaceSettingsInvalid::DefaultAppearanceValueInvalid(
                "accent".into()
            ))
        );
        // 6) Photo kind (object form, string kind form, and attachment reference)
        for bad_photo in [
            json!({"default_appearance": {"wallpaper": {"kind": "image", "rev": 1}}}),
            json!({"default_appearance": {"wallpaper": {"kind": "photo", "file": "bg-1.jpg"}}}),
            json!({"default_appearance": {"wallpaper": "image"}}),
            json!({"default_appearance": {"wallpaper": "photo"}}),
            json!({"default_appearance": {"wallpaper": "attachment:00000000-0000-0000-0000-000000000001"}}),
        ] {
            assert!(
                merge_workspace_settings(&json!({}), &bad_photo).is_err(),
                "photo kind must be refused: {bad_photo}"
            );
        }
        // 7) URL shape
        for bad_url in [
            json!({"default_appearance": {"wallpaper": "https://example.com/bg.png"}}),
            json!({"default_appearance": {"theme": "data:text/css,body{}"}}),
        ] {
            assert!(
                merge_workspace_settings(&json!({}), &bad_url).is_err(),
                "URL must be refused: {bad_url}"
            );
        }
        // 8) 65-char id (plain and `catalog:` prefixed)
        let plain_65 = "a".repeat(65);
        let catalog_65 = format!("catalog:{}", "b".repeat(57));
        assert_eq!(catalog_65.len(), 65);
        for (field, bad_id) in [
            ("theme", plain_65.as_str()),
            ("theme", catalog_65.as_str()),
            ("accent", plain_65.as_str()),
            ("wallpaper", plain_65.as_str()),
        ] {
            assert_eq!(
                merge_workspace_settings(
                    &json!({}),
                    &json!({"default_appearance": {field: bad_id}})
                ),
                Err(WorkspaceSettingsInvalid::DefaultAppearanceValueInvalid(
                    field.into()
                )),
                "65-char id on {field} must be refused"
            );
        }
        // Theme file object (top-level or nested under `theme`)
        for theme_file in [
            json!({"default_appearance": {"v": 1, "name": "Team", "colors": {"surface": "#111111"}}}),
            json!({"default_appearance": {"theme": {"v": 1, "name": "Team", "colors": {"surface": "#111111"}}}}),
        ] {
            assert!(
                merge_workspace_settings(&json!({}), &theme_file).is_err(),
                "theme file must be refused: {theme_file}"
            );
        }
        // Two-stop gradient with direction (string form and object form)
        for gradient in [
            json!({"default_appearance": {"wallpaper": "linear:#112233:#445566:right"}}),
            json!({"default_appearance": {"wallpaper": "linear:#112233:#445566:down"}}),
            json!({"default_appearance": {"accent": "linear:#112233:#445566:right"}}),
            json!({"default_appearance": {"wallpaper": {"colors": ["#112233", "#445566"], "direction": "right"}}}),
        ] {
            assert!(
                merge_workspace_settings(&json!({}), &gradient).is_err(),
                "two-color gradient must be refused: {gradient}"
            );
        }
        // Additional syntax edges: non-object, empty string, uppercase, hyphen edges, bad prefix
        for bad_edge in [
            json!({"default_appearance": "dawnsky"}),
            json!({"default_appearance": ["dawnsky"]}),
            json!({"default_appearance": {"theme": ""}}),
            json!({"default_appearance": {"theme": "Dawnsky"}}),
            json!({"default_appearance": {"theme": "catalog:"}}),
            json!({"default_appearance": {"theme": "catalog:nord:extra"}}),
            json!({"default_appearance": {"theme": "-dawnsky"}}),
            json!({"default_appearance": {"theme": "dawnsky-"}}),
            json!({"default_appearance": {"theme": "dawn--sky"}}),
            json!({"default_appearance": {"accent": "catalog:seongun"}}),
            json!({"default_appearance": {"wallpaper": "catalog:saebyeok"}}),
            json!({"default_appearance": {"theme": null}}),
        ] {
            assert!(
                merge_workspace_settings(&json!({}), &bad_edge).is_err(),
                "invalid edge must be refused: {bad_edge}"
            );
        }
    }

    #[test]
    fn project_default_appearance_keeps_only_closed_valid_fields_and_omits_empty() {
        assert_eq!(project_default_appearance(&json!({})), None);
        assert_eq!(
            project_default_appearance(&json!({"allowed_agent_models": ["secret"]})),
            None
        );
        assert_eq!(
            project_default_appearance(&json!({"default_appearance": {}})),
            None
        );
        assert_eq!(
            project_default_appearance(&json!({"default_appearance": "bad"})),
            None
        );
        // Hand-edited unknown keys or invalid values are stripped on projection.
        assert_eq!(
            project_default_appearance(&json!({
                "allowed_agent_models": ["secret"],
                "default_appearance": {
                    "theme": "catalog:nord",
                    "accent": "#112233",
                    "scheme": "dark",
                    "wallpaper": "saebyeok"
                }
            })),
            Some(json!({"theme": "catalog:nord", "wallpaper": "saebyeok"}))
        );
        // If every stored field is invalid, projection returns None.
        assert_eq!(
            project_default_appearance(&json!({
                "default_appearance": {"theme": "user:local", "scheme": "dark"}
            })),
            None
        );
    }
    /// #6760 (R87): the member-registration switch is off unless literally `true`, and PATCH
    /// refuses anything but a boolean (negative and positive control).
    #[test]
    fn member_personal_hosted_connections_fails_closed_and_takes_only_a_boolean() {
        assert!(ALLOWED_SETTINGS_KEYS.contains(&MEMBER_PERSONAL_HOSTED_CONNECTIONS_SETTING));
        assert!(!member_personal_hosted_connections_enabled(None));
        for closed in [
            json!({}),
            json!({"member_personal_hosted_connections": false}),
            json!({"member_personal_hosted_connections": null}),
            json!({"member_personal_hosted_connections": "true"}),
            json!({"member_personal_hosted_connections": 1}),
        ] {
            assert!(
                !member_personal_hosted_connections_enabled(Some(&closed)),
                "{closed}"
            );
        }
        assert!(member_personal_hosted_connections_enabled(Some(
            &json!({"member_personal_hosted_connections": true})
        )));
        assert_eq!(
            merge_workspace_settings(
                &json!({}),
                &json!({"member_personal_hosted_connections": "on"})
            ),
            Err(WorkspaceSettingsInvalid::MemberPersonalHostedConnectionsShape)
        );
        assert!(merge_workspace_settings(
            &json!({}),
            &json!({"member_personal_hosted_connections": true})
        )
        .is_ok());
    }
}
