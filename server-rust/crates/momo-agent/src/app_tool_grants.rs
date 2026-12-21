//! The `tool_grants` evidence a mention job carries for the apps (plugins) its
//! agent may use on a person's behalf — ADR-0113 증보 2 E5 (#3945, C-S3).
//!
//! **Evidence and audit, not enforcement.** Enforcement belongs to the path
//! that runs the tool: workd intersects the signed bundle with this list
//! (#3957), Hermes is held by its static `tools.include` (#3948), a vendor's
//! hosted path gets a reference field only. What this module guarantees is
//! narrower and checkable: the list is built from the delegated user's *live*
//! rows and from nothing else, and a host that is handed no list loads no app
//! tool.
//!
//! * **Delegated user = the trigger's author.** An agent author, a deleted or
//!   suspended member and a guest-less/unknown id all yield zero rows because
//!   the query joins `member.kind = 'human'` and active.
//! * **Live rows only.** A grant counts while `plugin_grant.status = 'active'`,
//!   its install is `enabled` and not revoked, and the registry row is
//!   `official` and not revoked. Revoking a grant, uninstalling, disabling the
//!   install or revoking the registry row each drop the entry from the *next*
//!   job. A job already written is never rewritten ("이미 끝난 호출은 되돌리지
//!   않는다"): the list is a snapshot at enqueue time.
//! * **No credential.** An entry is exactly `{grantId, pluginId, scope,
//!   tools}`. No token, MCP URL, OAuth value or manifest text is read by the
//!   query, so none can be written.
//! * **Old server, old host.** The key is absent from a job an old server
//!   wrote; [`host_app_tools`] gives such a job zero app tools, which is the
//!   contract every host implements.

use crate::agent_app_list::{evaluate_agent_app_entry, AgentAppEvalInput, ExecutionPlaceStatus};
use crate::classification::{AgentClassification, AgentExecutionPlace};
use momo_db::DbError;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

/// The payload key. Shares its name with the oort worker's per-tool G6
/// projection (`{tool_name, approval_policy, …}`); the two shapes never meet
/// because an E5 entry has no `tool_name`, so the worker's decoder drops it and
/// its approval gate stays fail-closed (pinned by a test below).
pub const TOOL_GRANTS_KEY: &str = "tool_grants";

/// One consent: a member's active scope on an installed app, with the tool
/// names that scope projected.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppToolGrant {
    pub grant_id: Uuid,
    pub plugin_id: String,
    pub scope: String,
    pub tools: Vec<String>,
}

impl AppToolGrant {
    /// The wire object. `grantId` is upper-case like every other id on a
    /// mention job payload.
    pub fn to_json(&self) -> Value {
        json!({
            "grantId": self.grant_id.to_string().to_uppercase(),
            "pluginId": self.plugin_id,
            "scope": self.scope,
            "tools": self.tools,
        })
    }
}

/// The member's live app consents, grouped by grant. See the module docs for
/// what "live" means; this is the only place the list is built.
pub async fn load_app_tool_grants_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    delegated_member_id: Uuid,
) -> Result<Vec<AppToolGrant>, DbError> {
    let rows = sqlx::query(
        "SELECT pg.id AS grant_id, pg.plugin_id, pg.scope, \
                array_agg(pcp.tool_name ORDER BY pcp.tool_name) AS tools \
           FROM plugin_grant pg \
           JOIN member m \
             ON m.workspace_id = pg.workspace_id \
            AND m.id = pg.member_id \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
           JOIN workspace_plugin_install wpi \
             ON wpi.workspace_id = pg.workspace_id \
            AND wpi.plugin_id = pg.plugin_id \
            AND wpi.enabled \
            AND wpi.revoked_at IS NULL \
           JOIN plugin_registry pr \
             ON pr.plugin_id = pg.plugin_id \
            AND pr.official \
            AND pr.revoked_at IS NULL \
           JOIN plugin_capability_projection pcp \
             ON pcp.grant_id = pg.id \
            AND pcp.workspace_id = pg.workspace_id \
            AND pcp.member_id = pg.member_id \
            AND pcp.plugin_id = pg.plugin_id \
            AND pcp.scope = pg.scope \
          WHERE pg.workspace_id = $1 \
            AND pg.member_id = $2 \
            AND pg.status = 'active' \
            AND pg.revoked_at IS NULL \
          GROUP BY pg.id, pg.plugin_id, pg.scope \
          ORDER BY pg.plugin_id, pg.scope",
    )
    .bind(workspace_id)
    .bind(delegated_member_id)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(|row| {
            Ok(AppToolGrant {
                grant_id: row.try_get("grant_id").map_err(DbError::from)?,
                plugin_id: row.try_get("plugin_id").map_err(DbError::from)?,
                scope: row.try_get("scope").map_err(DbError::from)?,
                tools: row.try_get("tools").map_err(DbError::from)?,
            })
        })
        .collect()
}

/// Agent-scoped wrapper around [`load_app_tool_grants_in_tx`] (#7658 · ADR-0229 D1-8 · R18):
/// an archived team agent always receives zero app tool grants even while the
/// underlying `plugin_grant` rows remain preserved in the database.
pub async fn load_app_tool_grants_for_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    delegated_member_id: Uuid,
) -> Result<Vec<AppToolGrant>, DbError> {
    if crate::team_lifecycle::is_agent_archived_in_tx(conn, workspace_id, agent_member_id).await? {
        return Ok(Vec::new());
    }
    // #7756 (ADR-0229 D1-4 · ADR-0228 D1): while an agent promoted from personal
    // remains classified as `team`, retained personal apps are preserved only and
    // must yield zero reads for both the owner and teammates.
    if crate::promotion::blocks_personal_app_reads_while_team_in_tx(
        conn,
        workspace_id,
        agent_member_id,
    )
    .await?
    {
        return Ok(Vec::new());
    }
    // #7791 (ADR-0228 D2 · 로8): shared-runner personal profiles permit zero
    // personal app volume / connector access.
    if crate::shared_runner::is_shared_runner_profile_in_tx(conn, workspace_id, agent_member_id)
        .await?
    {
        return Ok(Vec::new());
    }
    load_app_tool_grants_in_tx(conn, workspace_id, delegated_member_id).await
}

/// Write the evidence onto a job payload. Called only for an agent that has
/// apps attached (`agent.connector_owner_human_id`): an ordinary agent's job
/// carries no key at all, so a person's consents are not copied into jobs that
/// can never use them. An empty list is still written — "evaluated, none" is
/// different from "an old server never looked".
pub fn attach_tool_grants(payload: &mut Value, grants: &[AppToolGrant]) {
    if let Some(object) = payload.as_object_mut() {
        object.insert(
            TOOL_GRANTS_KEY.to_string(),
            Value::Array(grants.iter().map(AppToolGrant::to_json).collect()),
        );
    }
    // ADR-0113 증보 2 E10 (#4054): a job whose granted apps include a personal one
    // (Gmail, Calendar, Drive) is told to answer the channel with a summary only.
    // It rides the same snapshot as the grants it follows from, so the two cannot
    // disagree — and it is an instruction to a self-reporting site, not enforcement.
    crate::app_notice::attach_app_result_policy(
        payload,
        crate::app_notice::app_result_policy(grants.iter().map(|grant| grant.plugin_id.as_str())),
    );
}

/// Decode a job's E5 list. Absent, `null`, a non-array, and entries missing a
/// field or of the wrong type all decode to nothing — a host must never
/// invent a grant from a malformed one.
pub fn granted_apps_from_payload(payload: &Value) -> Vec<(String, String, Vec<String>)> {
    payload
        .get(TOOL_GRANTS_KEY)
        .and_then(Value::as_array)
        .map(|entries| {
            entries
                .iter()
                .filter_map(|entry| {
                    let object = entry.as_object()?;
                    object.get("grantId")?.as_str()?;
                    let plugin = object.get("pluginId")?.as_str()?.to_string();
                    let scope = object.get("scope")?.as_str()?.to_string();
                    let tools = object
                        .get("tools")?
                        .as_array()?
                        .iter()
                        .filter_map(|tool| tool.as_str().map(str::to_string))
                        .collect();
                    Some((plugin, scope, tools))
                })
                .collect()
        })
        .unwrap_or_default()
}

/// The contract a host applies (ADR-0113 증보 2 E5): of the app tools in its
/// own signed bundle (`(pluginId, toolName)`), load only those the job's
/// `tool_grants` also names under the same app. The server can narrow the
/// bundle, never widen it, and a job with no `tool_grants` loads **zero**.
pub fn host_app_tools(bundle: &[(String, String)], payload: &Value) -> Vec<(String, String)> {
    let granted = granted_apps_from_payload(payload);
    bundle
        .iter()
        .filter(|(plugin, tool)| {
            granted.iter().any(|(granted_plugin, _scope, tools)| {
                granted_plugin == plugin && tools.iter().any(|name| name == tool)
            })
        })
        .cloned()
        .collect()
}

/// Operation kind for pre-call app grant comparison (#7840 · ADR-0113 증보 4 G1 · ADR-0211 D6).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppCallOperation {
    Read,
    Write,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelCostBearer {
    Owner,
    TeamCredit,
    BillingOrg(Uuid),
}
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModelKeyKind {
    PersonalDirect,
    PersonalAssigned,
    TeamCredit,
    Subscription,
}
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AppModelBinding {
    pub provider: String,
    pub endpoint: String,
    pub cost_bearer: ModelCostBearer,
    pub key_kind: ModelKeyKind,
    pub team_key_id: Option<Uuid>,
}
/// Grant snapshot carried on a job for pre-call verification (#7840 · 아14-1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CarriedAppGrant {
    pub workspace_id: Uuid,
    pub grant_number: u64,
    pub requester_id: Uuid,
    pub owner_member_id: Uuid,
    pub agent_id: Uuid,
    pub plugin_id: String,
    pub connection_id: Uuid,
    pub scope: String,
    pub readers: Vec<Uuid>,
    pub execution_place: AgentExecutionPlace,
    pub model: AppModelBinding,
}
/// Live state re-read immediately before invoking an app tool.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LiveAppCallState {
    pub workspace_active: bool,
    pub current_grant_number: Option<u64>,
    pub requester_id: Uuid,
    pub requester_active: bool,
    pub requester_is_guest: bool,
    pub agent_owner_id: Option<Uuid>,
    pub agent_classification: AgentClassification,
    pub agent_active: bool,
    pub agent_archived: bool,
    pub agent_in_channel: bool,
    pub is_direct_message: bool,
    pub channel_archived: bool,
    pub requester_can_read_channel: bool,
    pub readers: Vec<Uuid>,
    pub operation: AppCallOperation,
    pub model: AppModelBinding,
    pub app_entry: AgentAppEvalInput,
}
/// Closed refusal codes for [`verify_app_call_before_execution`] and
/// [`verify_app_result_before_delivery`]. Carries no body or tool result marker.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AppCallRefusal {
    LiveStateUnavailable,
    ReadOnlyRequired,
    CallerOrAgentIneligible,
    ReaderMismatch,
    WorkspaceNotInstalled,
    MemberNotConsented,
    AgentNotAllowed,
    ExecutionPlaceNotEnforced,
    ExecutionPlaceChanged,
    GrantNumberMismatch,
    ModelDestinationChanged,
    CostBearerChanged,
    KeyBindingChanged,
}

impl AppCallRefusal {
    /// Closed static refusal code; never includes tool result body or markers.
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::LiveStateUnavailable => "live_state_unavailable",
            Self::ReadOnlyRequired => "read_only_required",
            Self::CallerOrAgentIneligible => "caller_or_agent_ineligible",
            Self::ReaderMismatch => "reader_mismatch",
            Self::WorkspaceNotInstalled => "workspace_not_installed",
            Self::MemberNotConsented => "member_not_consented",
            Self::AgentNotAllowed => "agent_not_allowed",
            Self::ExecutionPlaceNotEnforced => "execution_place_not_enforced",
            Self::ExecutionPlaceChanged => "execution_place_changed",
            Self::GrantNumberMismatch => "grant_number_mismatch",
            Self::ModelDestinationChanged => "model_destination_changed",
            Self::CostBearerChanged => "cost_bearer_changed",
            Self::KeyBindingChanged => "key_binding_changed",
        }
    }
}

impl std::fmt::Display for AppCallRefusal {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(self.as_str())
    }
}

/// Safe refusal log record (subject, purpose, refusal code only — never body or tool markers).
pub fn app_call_refusal_log(c: &CarriedAppGrant, refusal: AppCallRefusal) -> Value {
    json!({
        "workspaceId": c.workspace_id,
        "requesterId": c.requester_id,
        "agentId": c.agent_id,
        "pluginId": c.plugin_id,
        "scope": c.scope,
        "grantNumber": c.grant_number,
        "refusal": refusal.as_str(),
    })
}

/// Compare a job-carried grant against live state re-read right before calling
/// an app tool (#7840 · ADR-0113 증보 4 G1 · 아14, ADR-0211 D6 · V-A2, ADR-0228).
pub fn verify_app_call_before_execution(
    c: &CarriedAppGrant,
    live: Option<&LiveAppCallState>,
) -> Result<(), AppCallRefusal> {
    use AppCallRefusal::*;
    use {AppCallOperation::Read, ExecutionPlaceStatus::ServerVault, ModelKeyKind as K};
    let l = live.ok_or(LiveStateUnavailable)?;
    let (own, ae, cm, lm) = (c.owner_member_id, &l.app_entry, &c.model, &l.model);
    let e = evaluate_agent_app_entry(ae);
    let caller_ok = (ae.workspace_id, ae.owner_member_id, ae.agent_id)
        == (c.workspace_id, own, c.agent_id)
        && (c.requester_id, l.requester_id, l.agent_owner_id) == (own, own, Some(own))
        && (l.workspace_active, l.requester_active, l.requester_is_guest) == (true, true, false)
        && (l.agent_active, l.agent_archived, l.agent_in_channel) == (true, false, true)
        && (!l.channel_archived, l.requester_can_read_channel) == (true, true)
        && l.agent_classification == AgentClassification::Personal;
    let al = e.agent_allowed
        && (&ae.plugin_id, ae.connection_id) == (&c.plugin_id, c.connection_id)
        && !c.scope.is_empty()
        && e.allowed_scopes.contains(&c.scope);
    let enf = e.execution_place_status == ServerVault && e.internally_executable;
    let gn = c.grant_number > 0 && l.current_grant_number == Some(c.grant_number);
    let dst = !(cm.provider.is_empty() || cm.endpoint.is_empty())
        && (&lm.provider, &lm.endpoint) == (&cm.provider, &cm.endpoint);
    let key = (lm.key_kind, lm.team_key_id) == (cm.key_kind, cm.team_key_id)
        && lm.key_kind != K::Subscription
        && (lm.key_kind != K::TeamCredit || lm.team_key_id.is_some());
    let dm = l.is_direct_message && c.readers == [own] && l.readers == [own];
    [
        (l.operation == Read, ReadOnlyRequired),
        (caller_ok, CallerOrAgentIneligible),
        (dm, ReaderMismatch),
        (e.workspace_installed, WorkspaceNotInstalled),
        (e.member_consented, MemberNotConsented),
        (al, AgentNotAllowed),
        (enf, ExecutionPlaceNotEnforced),
        (ae.place == c.execution_place, ExecutionPlaceChanged),
        (gn, GrantNumberMismatch),
        (dst, ModelDestinationChanged),
        (lm.cost_bearer == cm.cost_bearer, CostBearerChanged),
        (key, KeyBindingChanged),
    ]
    .into_iter()
    .find_map(|(ok, err)| (!ok).then_some(err))
    .map_or(Ok(()), Err)
}

/// Re-verify live state right before delivering an app tool result (#7871 · 아14-2a,
/// ADR-0211 증보 1, ADR-0228).
pub fn verify_app_result_before_delivery(
    c: &CarriedAppGrant,
    after: Option<&LiveAppCallState>,
) -> Result<(), AppCallRefusal> {
    verify_app_call_before_execution(c, after)
}

/// Gate delivery of an already-fetched app result behind [`verify_app_result_before_delivery`].
/// On refusal the result is dropped so neither its body nor any tool result marker escapes.
pub fn deliver_app_result_if_allowed<T>(
    c: &CarriedAppGrant,
    after: Option<&LiveAppCallState>,
    result: T,
) -> Result<T, AppCallRefusal> {
    match verify_app_result_before_delivery(c, after) {
        Ok(()) => Ok(result),
        Err(refusal) => {
            drop(result);
            Err(refusal)
        }
    }
}

/// Gate an app call closure behind pre-call verification and a post-read state
/// lookup that runs strictly after `invoke` completes (#7840 · #7871 · #7950):
/// pre-call refusal runs `invoke` and `load_after` 0 times; post-read refusal
/// drops the result and returns only the closed refusal code.
pub fn call_app_tool_if_allowed<T>(
    c: &CarriedAppGrant,
    before: Option<&LiveAppCallState>,
    invoke: impl FnOnce() -> T,
    load_after: impl FnOnce() -> Option<LiveAppCallState>,
) -> Result<T, AppCallRefusal> {
    verify_app_call_before_execution(c, before)?;
    let (result, after) = (invoke(), load_after());
    deliver_app_result_if_allowed(c, after.as_ref(), result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn grant(plugin: &str, scope: &str, tools: &[&str]) -> AppToolGrant {
        AppToolGrant {
            grant_id: Uuid::from_u128(0xabc),
            plugin_id: plugin.to_string(),
            scope: scope.to_string(),
            tools: tools.iter().map(|tool| (*tool).to_string()).collect(),
        }
    }

    fn bundle() -> Vec<(String, String)> {
        [
            ("github", "search_issues"),
            ("github", "create_issue"),
            ("drive", "read_file"),
        ]
        .iter()
        .map(|(plugin, tool)| ((*plugin).to_string(), (*tool).to_string()))
        .collect()
    }

    #[test]
    fn an_entry_is_exactly_the_four_documented_keys() {
        let value = grant("github", "github:read", &["search_issues"]).to_json();
        let mut keys: Vec<&str> = value
            .as_object()
            .expect("object")
            .keys()
            .map(String::as_str)
            .collect();
        keys.sort_unstable();
        assert_eq!(keys, ["grantId", "pluginId", "scope", "tools"]);
        assert_eq!(value["grantId"], "00000000-0000-0000-0000-000000000ABC");
    }

    /// #4054 — the 「요약만」 instruction follows the grants: a personal app grant
    /// carries it, a GitHub-only job does not, and the instruction is the fixed
    /// server sentence.
    #[test]
    fn a_personal_app_grant_adds_the_summary_only_instruction_to_the_job() {
        let mut personal = json!({"run": "x"});
        attach_tool_grants(
            &mut personal,
            &[
                grant("github", "github:read", &["search_issues"]),
                grant("gmail", "gmail:read", &["search"]),
            ],
        );
        assert_eq!(
            personal[crate::APP_RESULT_POLICY_KEY]["channel_reply"],
            json!("summary_only")
        );
        assert_eq!(
            personal[crate::APP_RESULT_POLICY_KEY]["plugin_ids"],
            json!(["gmail"])
        );
        assert_eq!(
            personal[crate::APP_RESULT_POLICY_KEY]["instruction"],
            json!(crate::SUMMARY_ONLY_INSTRUCTION)
        );

        let mut plain = json!({"run": "x"});
        attach_tool_grants(
            &mut plain,
            &[grant("github", "github:read", &["search_issues"])],
        );
        assert!(plain.get(crate::APP_RESULT_POLICY_KEY).is_none());
        let mut none = json!({"run": "x"});
        attach_tool_grants(&mut none, &[]);
        assert!(none.get(crate::APP_RESULT_POLICY_KEY).is_none());
    }

    #[test]
    fn a_job_without_tool_grants_loads_zero_app_tools() {
        // The old-server / old-host contract (수용 5). A bundle of three tools
        // yields none when the key is absent, null, or not an array.
        for payload in [
            json!({"run_id": "R"}),
            json!({"tool_grants": null}),
            json!({"tool_grants": "github"}),
            json!({"tool_grants": {"pluginId": "github"}}),
        ] {
            assert!(
                host_app_tools(&bundle(), &payload).is_empty(),
                "{payload} must load no app tool"
            );
        }
    }

    #[test]
    fn the_host_loads_the_intersection_and_the_server_cannot_widen_it() {
        let mut payload = json!({});
        attach_tool_grants(
            &mut payload,
            &[
                grant("github", "github:read", &["search_issues", "not_in_bundle"]),
                // Names a bundle tool of ANOTHER app: must not leak across apps.
                grant("slack", "slack:read", &["read_file"]),
            ],
        );
        assert_eq!(
            host_app_tools(&bundle(), &payload),
            vec![("github".to_string(), "search_issues".to_string())]
        );
    }

    #[test]
    fn an_empty_list_is_written_and_loads_nothing() {
        let mut payload = json!({});
        attach_tool_grants(&mut payload, &[]);
        assert_eq!(payload["tool_grants"], json!([]));
        assert!(host_app_tools(&bundle(), &payload).is_empty());
    }

    #[test]
    fn a_malformed_entry_grants_nothing() {
        let payload = json!({"tool_grants": [
            {"pluginId": "github", "scope": "github:read", "tools": ["search_issues"]},
            {"grantId": "G", "pluginId": "github", "scope": "github:read", "tools": "search_issues"},
            {"grantId": "G", "pluginId": 7, "scope": "github:read", "tools": ["search_issues"]},
            "github",
        ]});
        assert!(host_app_tools(&bundle(), &payload).is_empty());
    }

    #[test]
    fn the_worker_gate_ignores_an_app_entry_so_it_stays_fail_closed() {
        // The same key carries the oort worker's per-tool projection. An E5
        // entry has no `tool_name`: the decoder must drop it, so no tool is
        // ever exempted from approval by an app consent.
        let mut payload = json!({});
        attach_tool_grants(
            &mut payload,
            &[grant("github", "github:read", &["search_issues"])],
        );
        let decoded = crate::tool_grants_from_payload(&payload).expect("array decodes");
        assert!(decoded.is_empty(), "E5 entries are not G6 grants");
        assert_eq!(
            crate::tools::approval_reason("search_issues", Some(&decoded)),
            crate::tools::ApprovalReason::GrantMissingOrAmbiguous
        );
    }

    fn id(n: u128) -> Uuid {
        Uuid::from_u128(n)
    }
    fn base_pair() -> (CarriedAppGrant, LiveAppCallState) {
        use crate::agent_app_list::AppConnectionStatus::Connected;
        let (sc, pl) = (vec!["gmail:read".into()], AgentExecutionPlace::SharedRunner);
        let m = AppModelBinding {
            provider: "openai".into(),
            endpoint: "https://api.openai.com/v1".into(),
            cost_bearer: ModelCostBearer::Owner,
            key_kind: ModelKeyKind::PersonalAssigned,
            team_key_id: None,
        };
        let carried = CarriedAppGrant {
            workspace_id: id(1),
            grant_number: 1,
            requester_id: id(11),
            owner_member_id: id(11),
            agent_id: id(21),
            plugin_id: "com.momo.plugins.gmail".into(),
            connection_id: id(31),
            scope: "gmail:read".into(),
            readers: vec![id(11)],
            execution_place: pl,
            model: m.clone(),
        };
        let live = LiveAppCallState {
            workspace_active: true,
            current_grant_number: Some(1),
            requester_id: id(11),
            requester_active: true,
            requester_is_guest: false,
            agent_owner_id: Some(id(11)),
            agent_classification: AgentClassification::Personal,
            agent_active: true,
            agent_archived: false,
            agent_in_channel: true,
            is_direct_message: true,
            channel_archived: false,
            requester_can_read_channel: true,
            readers: vec![id(11)],
            operation: AppCallOperation::Read,
            model: m,
            app_entry: AgentAppEvalInput {
                workspace_id: id(1),
                owner_member_id: id(11),
                agent_id: id(21),
                plugin_id: "com.momo.plugins.gmail".into(),
                app_name: "Gmail".into(),
                install_workspace_id: Some(id(1)),
                place: pl,
                place_status: ExecutionPlaceStatus::ServerVault,
                runtime_own_credentials: false,
                consent_workspace_id: Some(id(1)),
                consent_member_id: id(11),
                connection_id: id(31),
                connected_by: "member-owner".into(),
                connected_account: Some("o***@example.test".into()),
                connection_status: Connected,
                consent_grant_active: true,
                consent_scopes: sc.clone(),
                grant_workspace_id: Some(id(1)),
                grant_owner_id: id(11),
                grant_agent_id: id(21),
                grant_connection_id: id(31),
                grant_scopes: sc,
            },
        };
        (carried, live)
    }
    fn deny_call(c: &CarriedAppGrant, l: Option<&LiveAppCallState>, want: AppCallRefusal) {
        let (mut n, mut a) = (0usize, 0usize);
        let out = call_app_tool_if_allowed(
            c,
            l,
            || n += 1,
            || {
                a += 1;
                l.cloned()
            },
        );
        assert!(out == Err(want) && n == 0 && a == 0);
    }
    fn d(f: impl FnOnce(&mut LiveAppCallState), want: AppCallRefusal) {
        let (c, mut l) = base_pair();
        f(&mut l);
        deny_call(&c, Some(&l), want);
    }

    #[test]
    fn owner_dm_read_passes_and_teammate_guest_archived_private_refuse() {
        use AgentClassification::Team;
        use AppCallRefusal::{CallerOrAgentIneligible as Inel, ReadOnlyRequired as Ro};
        let (c, l) = base_pair();
        let (mut n, mut a) = (0usize, 0usize);
        let ok = call_app_tool_if_allowed(
            &c,
            Some(&l),
            || n += 1,
            || {
                a += 1;
                Some(l.clone())
            },
        );
        assert!(ok.is_ok() && n == 1 && a == 1);
        d(|l| l.requester_id = id(12), Inel);
        d(|l| l.requester_is_guest = true, Inel);
        d(|l| l.channel_archived = true, Inel);
        d(|l| l.agent_archived = true, Inel);
        d(|l| l.requester_can_read_channel = false, Inel);
        d(|l| l.agent_in_channel = false, Inel);
        d(|l| l.agent_classification = Team, Inel);
        d(|l| l.operation = AppCallOperation::Write, Ro);
    }

    #[test]
    fn missing_condition_or_changed_principal_or_model_binding_refuses() {
        use AgentExecutionPlace::DedicatedRunner as Ded;
        use AppCallRefusal::{
            CallerOrAgentIneligible as Inel, ExecutionPlaceChanged as PlChg,
            ExecutionPlaceNotEnforced as Enf, MemberNotConsented as Cons,
            ModelDestinationChanged as Dst, WorkspaceNotInstalled as Inst, *,
        };
        use ModelKeyKind::{PersonalDirect as Pd, TeamCredit as Tk};
        use {ExecutionPlaceStatus as S, ModelCostBearer::TeamCredit as Tc};
        d(|l| l.app_entry.install_workspace_id = None, Inst);
        d(|l| l.app_entry.consent_grant_active = false, Cons);
        d(|l| l.app_entry.grant_workspace_id = None, AgentNotAllowed);
        d(|l| l.app_entry.place_status = S::ExternallyManaged, Enf);
        d(|l| l.app_entry.place_status = S::Unknown, Enf);
        d(|l| l.app_entry.owner_member_id = id(12), Inel);
        d(|l| l.agent_owner_id = Some(id(12)), Inel);
        d(|l| l.app_entry.agent_id = id(22), Inel);
        d(|l| l.readers = vec![id(11), id(12)], ReaderMismatch);
        d(|l| l.readers = vec![id(12)], ReaderMismatch);
        d(|l| l.is_direct_message = false, ReaderMismatch);
        d(|l| l.model.provider = "anthropic".into(), Dst);
        d(|l| l.model.endpoint = "https://alt.test/v1".into(), Dst);
        d(|l| l.model.cost_bearer = Tc, CostBearerChanged);
        d(|l| l.model.key_kind = Pd, KeyBindingChanged);
        d(|l| l.model.team_key_id = Some(id(501)), KeyBindingChanged);
        d(|l| l.app_entry.place = Ded, PlChg);
        let (mut ct, mut lt) = base_pair();
        let m = &mut ct.model;
        (m.cost_bearer, m.key_kind, m.team_key_id) = (Tc, Tk, Some(id(501)));
        lt.model = ct.model.clone();
        assert_eq!(verify_app_call_before_execution(&ct, Some(&lt)), Ok(()));
        lt.model.team_key_id = Some(id(502));
        deny_call(&ct, Some(&lt), KeyBindingChanged);
    }

    #[test]
    fn revoke_after_list_during_refresh_regrant_and_unreadable_live_refuse() {
        use {crate::agent_app_list::AppConnectionStatus::Disconnected, AppCallRefusal::*};
        let (old, l0) = base_pair();
        assert!(evaluate_agent_app_entry(&l0.app_entry).internally_executable);
        let (mut l, mut lr, mut re) = (l0.clone(), l0.clone(), l0);
        (l.app_entry.grant_workspace_id, l.current_grant_number) = (None, None);
        deny_call(&old, Some(&l), AgentNotAllowed);
        lr.app_entry.connection_status = Disconnected;
        (lr.app_entry.consent_grant_active, lr.current_grant_number) = (false, None);
        deny_call(&old, Some(&lr), MemberNotConsented);
        re.current_grant_number = Some(2);
        let (mut n, mut a) = (0usize, 0usize);
        let run = |g, n: &mut usize, a: &mut usize| {
            call_app_tool_if_allowed(
                g,
                Some(&re),
                || *n += 1,
                || {
                    *a += 1;
                    Some(re.clone())
                },
            )
        };
        assert!(
            [run(&old, &mut n, &mut a), run(&old, &mut n, &mut a)] == [Err(GrantNumberMismatch); 2]
        );
        let mut fresh = old.clone();
        fresh.grant_number = 2;
        assert!(n == 0 && a == 0 && run(&fresh, &mut n, &mut a).is_ok() && n == 1 && a == 1);
        let mut job = json!({});
        attach_tool_grants(&mut job, &[grant("gmail", "gmail:read", &["s"])]);
        assert!(!granted_apps_from_payload(&job).is_empty());
        deny_call(&old, None, LiveStateUnavailable);
    }

    #[derive(Debug, Clone, PartialEq, Eq)]
    struct MockAppReadResult {
        body: String,
        tool_result_marker: String,
    }

    const MOCK_BODY: &str = "private-inbox-body-4812";
    const MOCK_MARKER: &str = "app-tool-result-marker-4812";

    fn mock_read_result() -> MockAppReadResult {
        MockAppReadResult {
            body: MOCK_BODY.to_string(),
            tool_result_marker: MOCK_MARKER.to_string(),
        }
    }

    fn assert_redacted_refusal(c: &CarriedAppGrant, err: AppCallRefusal) {
        let debug = format!("{err:?}");
        let display = format!("{err}");
        let log = app_call_refusal_log(c, err).to_string();
        for text in [&debug, &display, &log] {
            assert!(!text.contains(MOCK_BODY), "body leaked into {text}");
            assert!(
                !text.contains(MOCK_MARKER),
                "tool result marker leaked into {text}"
            );
        }
    }

    fn assert_post_read_dropped(
        label: &str,
        c: &CarriedAppGrant,
        before: &LiveAppCallState,
        after: Option<&LiveAppCallState>,
        want: AppCallRefusal,
    ) {
        let (mut calls, mut loads) = (0usize, 0usize);
        let out = call_app_tool_if_allowed(
            c,
            Some(before),
            || {
                calls += 1;
                mock_read_result()
            },
            || {
                loads += 1;
                after.cloned()
            },
        );
        assert_eq!(
            (calls, loads),
            (1, 1),
            "{label}: read & post-lookup run once"
        );
        assert_eq!(out, Err(want), "{label}: expected refusal {want:?}");
        let delivered_len = out.as_ref().map_or(0, |r| r.body.len());
        assert_eq!(delivered_len, 0, "{label}: delivered body must be 0 chars");
        assert_redacted_refusal(c, out.unwrap_err());
    }

    #[test]
    fn post_read_same_conditions_deliver_one_and_reader_growth_drops_body() {
        let (c, before) = base_pair();
        let (mut calls, mut loads) = (0usize, 0usize);
        let ok = call_app_tool_if_allowed(
            &c,
            Some(&before),
            || {
                calls += 1;
                mock_read_result()
            },
            || {
                loads += 1;
                Some(before.clone())
            },
        );
        assert_eq!((calls, loads), (1, 1));
        assert_eq!(ok.expect("unchanged 1:1 read delivers"), mock_read_result());

        // Pre-call refusal runs invoke and load_after 0 times even when post-read state is valid.
        let mut bad_before = before.clone();
        bad_before.readers = vec![id(11), id(12)];
        let (mut pre_calls, mut pre_loads) = (0usize, 0usize);
        let pre_err = call_app_tool_if_allowed(
            &c,
            Some(&bad_before),
            || {
                pre_calls += 1;
                mock_read_result()
            },
            || {
                pre_loads += 1;
                Some(before.clone())
            },
        );
        assert_eq!((pre_calls, pre_loads), (0, 0));
        assert_eq!(pre_err, Err(AppCallRefusal::ReaderMismatch));
        assert_redacted_refusal(&c, pre_err.unwrap_err());

        // A reader added during the mock read drops the body even though invoke ran once.
        let mut added_reader = before.clone();
        added_reader.readers = vec![id(11), id(12)];
        assert_post_read_dropped(
            "reader added",
            &c,
            &before,
            Some(&added_reader),
            AppCallRefusal::ReaderMismatch,
        );

        // Turning the 1:1 DM into a non-DM during the read also drops the body.
        let mut non_dm = before.clone();
        non_dm.is_direct_message = false;
        assert_post_read_dropped(
            "dm widened",
            &c,
            &before,
            Some(&non_dm),
            AppCallRefusal::ReaderMismatch,
        );
    }

    #[test]
    fn post_read_revocation_regrant_role_archive_private_and_missing_drop_result() {
        use crate::agent_app_list::AppConnectionStatus::Disconnected;
        use AgentClassification::Team;
        use AppCallRefusal::*;
        type MutateLive = fn(&mut LiveAppCallState);

        let (c, before) = base_pair();
        let cases: &[(&str, MutateLive, AppCallRefusal)] = &[
            (
                "agent grant revoked",
                |l| {
                    l.app_entry.grant_workspace_id = None;
                    l.current_grant_number = None;
                },
                AgentNotAllowed,
            ),
            (
                "member consent revoked",
                |l| {
                    l.app_entry.consent_grant_active = false;
                    l.app_entry.connection_status = Disconnected;
                    l.current_grant_number = None;
                },
                MemberNotConsented,
            ),
            (
                "workspace uninstalled",
                |l| l.app_entry.install_workspace_id = None,
                WorkspaceNotInstalled,
            ),
            (
                "regrant number rotated",
                |l| l.current_grant_number = Some(2),
                GrantNumberMismatch,
            ),
            (
                "promoted to team",
                |l| l.agent_classification = Team,
                CallerOrAgentIneligible,
            ),
            (
                "converted to guest",
                |l| l.requester_is_guest = true,
                CallerOrAgentIneligible,
            ),
            (
                "agent archived",
                |l| l.agent_archived = true,
                CallerOrAgentIneligible,
            ),
            (
                "channel archived",
                |l| l.channel_archived = true,
                CallerOrAgentIneligible,
            ),
            (
                "private channel read lost",
                |l| l.requester_can_read_channel = false,
                CallerOrAgentIneligible,
            ),
            (
                "model destination changed",
                |l| l.model.endpoint = "https://alt.test/v1".into(),
                ModelDestinationChanged,
            ),
            (
                "cost bearer changed",
                |l| l.model.cost_bearer = ModelCostBearer::TeamCredit,
                CostBearerChanged,
            ),
            (
                "key kind changed",
                |l| l.model.key_kind = ModelKeyKind::PersonalDirect,
                KeyBindingChanged,
            ),
            (
                "execution place changed",
                |l| l.app_entry.place = AgentExecutionPlace::DedicatedRunner,
                ExecutionPlaceChanged,
            ),
        ];
        for (label, mutate, want) in cases {
            let mut after = before.clone();
            mutate(&mut after);
            assert_post_read_dropped(label, &c, &before, Some(&after), *want);
        }

        // Missing live state after the mock read drops the result.
        assert_post_read_dropped(
            "missing live state",
            &c,
            &before,
            None,
            LiveStateUnavailable,
        );

        // Replaying the same stale result twice exposes 0 bytes both times.
        let mut regranted = before.clone();
        regranted.current_grant_number = Some(2);
        let stale = mock_read_result();
        for _ in 0..2 {
            let res = deliver_app_result_if_allowed(&c, Some(&regranted), stale.clone());
            assert_eq!(res, Err(GrantNumberMismatch));
            assert_eq!(res.as_ref().map_or(0, |r| r.body.len()), 0);
            assert_redacted_refusal(&c, res.unwrap_err());
        }
        // Positive contrast: a fresh grant matching the rotated number delivers the result.
        let mut fresh = c.clone();
        fresh.grant_number = 2;
        assert_eq!(
            deliver_app_result_if_allowed(&fresh, Some(&regranted), mock_read_result()),
            Ok(mock_read_result())
        );
    }

    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    enum MockCallStep {
        PreAllow,
        Read,
        LoadAfter,
        Deliver,
    }

    #[derive(Debug)]
    struct TrackedReadResult {
        inner: MockAppReadResult,
        drops: std::rc::Rc<std::cell::Cell<usize>>,
    }
    impl Drop for TrackedReadResult {
        fn drop(&mut self) {
            self.drops.set(self.drops.get() + 1);
        }
    }

    fn run_traced_call(
        c: &CarriedAppGrant,
        store: &std::cell::RefCell<Option<LiveAppCallState>>,
        on_read: impl FnOnce(&mut Option<LiveAppCallState>),
    ) -> (
        Result<MockAppReadResult, AppCallRefusal>,
        Vec<MockCallStep>,
        usize,
    ) {
        use std::cell::{Cell, RefCell};
        use std::rc::Rc;
        let (trace, drops) = (RefCell::new(Vec::new()), Rc::new(Cell::new(0usize)));
        let before = store.borrow().clone();
        if verify_app_call_before_execution(c, before.as_ref()).is_ok() {
            trace.borrow_mut().push(MockCallStep::PreAllow);
        }
        let res = call_app_tool_if_allowed(
            c,
            before.as_ref(),
            || {
                trace.borrow_mut().push(MockCallStep::Read);
                on_read(&mut store.borrow_mut());
                TrackedReadResult {
                    inner: mock_read_result(),
                    drops: Rc::clone(&drops),
                }
            },
            || {
                trace.borrow_mut().push(MockCallStep::LoadAfter);
                store.borrow().clone()
            },
        );
        let drops_at_return = drops.get();
        let out = res.map(|t| {
            trace.borrow_mut().push(MockCallStep::Deliver);
            t.inner.clone()
        });
        (out, trace.into_inner(), drops_at_return)
    }

    /// #7950 (아14-2b) — positive order (`PreAllow -> Read -> LoadAfter -> Deliver`)
    /// and pre-existing disqualifications (0 reads, 0 post-lookups, 0 deliveries).
    #[test]
    fn post_read_call_order_and_pre_refusal_counts() {
        use std::cell::RefCell;
        use AppCallRefusal::{AgentNotAllowed as NoAg, CallerOrAgentIneligible as Inel};
        use MockCallStep::*;

        let (c, base) = base_pair();
        let full = [PreAllow, Read, LoadAfter, Deliver];

        // Positive order: PreAllow -> Read -> LoadAfter -> Deliver (1 result, 0 mutations).
        let store = RefCell::new(Some(base.clone()));
        let (ok, trace, drops) = run_traced_call(&c, &store, |_| {});
        assert_eq!((trace, drops, ok), (full.into(), 0, Ok(mock_read_result())));
        assert_eq!(*store.borrow(), Some(base.clone()));

        // Pre-existing disqualifications: 0 reads, 0 post-lookups, 0 deliveries across 2 tries.
        let pre = |f: fn(&mut LiveAppCallState), want: AppCallRefusal| {
            let mut l = base.clone();
            f(&mut l);
            let s = RefCell::new(Some(l));
            for _ in 0..2 {
                let (out, tr, dr) = run_traced_call(&c, &s, |_| {});
                assert_eq!((out.clone(), tr, dr), (Err(want), vec![], 0));
                assert_redacted_refusal(&c, out.unwrap_err());
            }
        };
        pre(
            |s| (s.app_entry.grant_workspace_id, s.current_grant_number) = (None, None),
            NoAg,
        );
        pre(|s| s.requester_is_guest = true, Inel);
        pre(|s| s.agent_archived = true, Inel);
        pre(|s| s.channel_archived = true, Inel);
        pre(|s| s.requester_can_read_channel = false, Inel);
    }

    /// #7950 (아14-2b) — mid-read races (reader growth, lookup failure, revoke+regrant,
    /// cost bearer change, qualification loss): pulling `load_after` ahead of `invoke`
    /// fails on the refused delivery outcome itself.
    #[test]
    fn mid_read_races_drop_result_and_reject_old_grant_after_regrant() {
        use std::cell::RefCell;
        use AppCallRefusal::{
            AgentNotAllowed as NoAg, CallerOrAgentIneligible as Inel, CostBearerChanged as Cost,
            GrantNumberMismatch as Gn, LiveStateUnavailable as Unavail, ReaderMismatch as Rd,
        };
        use {MockCallStep::*, ModelCostBearer::TeamCredit as Tc};

        let (c, base) = base_pair();
        let (full, dropped) = (
            [PreAllow, Read, LoadAfter, Deliver],
            [PreAllow, Read, LoadAfter],
        );

        let race_opt = |f: fn(&mut Option<LiveAppCallState>), want: AppCallRefusal| {
            let s = RefCell::new(Some(base.clone()));
            let (out, tr, dr) = run_traced_call(&c, &s, f);
            assert_eq!(out, Err(want));
            assert_eq!((tr, dr), (dropped.into(), 1));
            assert_eq!(
                out.as_ref()
                    .map_or((0, 0), |r| (r.body.len(), r.tool_result_marker.len())),
                (0, 0)
            );
            assert_redacted_refusal(&c, out.unwrap_err());
        };
        let race = |f: fn(&mut LiveAppCallState), want: AppCallRefusal| {
            let s = RefCell::new(Some(base.clone()));
            let (out, tr, dr) = run_traced_call(&c, &s, |o| f(o.as_mut().unwrap()));
            assert_eq!(out, Err(want));
            assert_eq!((tr, dr), (dropped.into(), 1));
            assert_redacted_refusal(&c, out.unwrap_err());
        };
        race_opt(|l| *l = None, Unavail);
        race(|l| l.readers.push(id(12)), Rd);
        race(|l| l.is_direct_message = false, Rd);
        race(|l| l.model.cost_bearer = Tc, Cost);
        race(
            |l| (l.app_entry.grant_workspace_id, l.current_grant_number) = (None, None),
            NoAg,
        );
        race(|l| l.requester_is_guest = true, Inel);
        race(|l| l.agent_archived = true, Inel);
        race(|l| l.channel_archived = true, Inel);
        race(|l| l.requester_can_read_channel = false, Inel);

        // Revoke+regrant during read: old grant #1 drops & cannot retry; fresh #2 delivers.
        let regrant = RefCell::new(Some(base.clone()));
        let (r1, t1, d1) = run_traced_call(&c, &regrant, |l| {
            let s = l.as_mut().unwrap();
            (s.app_entry.grant_workspace_id, s.current_grant_number) = (None, None);
            (s.app_entry.grant_workspace_id, s.current_grant_number) = (Some(id(1)), Some(2));
        });
        assert_eq!(r1, Err(Gn));
        assert_eq!((t1, d1), (dropped.into(), 1));
        assert_redacted_refusal(&c, r1.unwrap_err());
        let (r2, t2, d2) = run_traced_call(&c, &regrant, |_| {});
        assert_eq!((r2, t2, d2), (Err(Gn), vec![], 0));
        let mut fresh = c.clone();
        fresh.grant_number = 2;
        let (ok2, t3, d3) = run_traced_call(&fresh, &regrant, |_| {});
        assert_eq!((ok2, t3, d3), (Ok(mock_read_result()), full.into(), 0));
    }
}
