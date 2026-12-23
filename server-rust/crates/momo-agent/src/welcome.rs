//! Welcome kickoff — resolve the default-channel agent and build the job
//! (ADR-0181, ADR-0185 D-C c2).
//!
//! Native jobs stay on the worker rail (the worker creates the opener run so a
//! missing provider can post `ProviderRequired` without consuming the opener
//! marker). Hosted jobs are a gateway job with the run created in-tx, the same
//! way mentions are (ADR-0185 R2): otherwise the row is undeliverable and the
//! opener key is stuck forever.
//!
//! The one extra write here is default-channel membership for the opener speaker
//! so `resolve_welcome_target_in_tx` can return `Some` in the same transaction
//! (D3: the opener speaks in `#general`). "`#general`" is found by its
//! `channel.is_default` mark, never by name (ADR-0224 D6): a renamed or
//! Hangul-named default channel is still the one the welcome speaks in, and with
//! several default channels the oldest one is chosen (the order the name lookup
//! used).

use momo_db::DbError;
use serde_json::{json, Map, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::classification::{
    parse_stored_classification, pending_guard_allows, AgentClassification,
    AgentClassificationStatus, PendingBlockedAction,
};
use crate::mention::{effective_system_prompt, max_output_tokens};
use crate::provisioning::ModelSource;
use crate::run::{RunTrigger, WelcomeKind};
use crate::subscription::INVOCATION_SCOPE_OWNER_ONLY;

/// ADR-0181 D8. Orchestrator reviews the copy.
pub const DEFAULT_WELCOME_PROMPT: &str = "무엇을 만들고 계세요? 하나 가져오시면 같이 시작해요";

/// ADR-0181 D5. Static agent-attributed copy when no provider is linked.
pub const PROVIDER_REQUIRED_BODY: &str = "AI 화면에서 연결하고 돌아오면 시작해요";

pub const WELCOME_JOB_CREATED_FROM: &str = "server.welcome.kickoff.v1";
pub const WELCOME_RUN_INPUT_SCHEMA: &str = "momo.agent_run.input.v0";
pub const WELCOME_AUDIT_QUEUED: &str = "agent.welcome.queued";
pub const WELCOME_AUDIT_PROVIDER_REQUIRED: &str = "agent.welcome.provider_required";
pub const WELCOME_AUDIT_SCHEMA: &str = "momo.agent.welcome.v1";

/// The agent + channel + prompt a first join should kick off, or `None` when
/// the workspace has no one who can speak (D3: silent, no system line).
#[derive(Debug, Clone)]
pub struct WelcomeTarget {
    pub agent_member_id: Uuid,
    pub channel_id: Uuid,
    pub prompt: String,
    pub model: String,
    /// `agent.model_source` (#3147).
    pub model_source: ModelSource,
    pub system_prompt: Option<String>,
    pub tool_schema: Value,
    pub config: Value,
    pub max_run_steps: i32,
    pub enabled_tools: Vec<String>,
    /// Any `hosted_agent_connection` row — worker/REST must not drain this agent.
    pub is_hosted: bool,
    pub hosted_active_connection_id: Option<Uuid>,
    pub hosted_channel_approved: bool,
}

fn upper(id: Uuid) -> String {
    id.to_string().to_uppercase()
}

fn stored_prompt(settings: &Value) -> String {
    settings
        .get("welcome_prompt")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or(DEFAULT_WELCOME_PROMPT)
        .to_string()
}

fn stored_welcome_agent(settings: &Value) -> Option<Uuid> {
    settings
        .get("welcome_agent_member_id")
        .and_then(Value::as_str)
        .and_then(|value| Uuid::parse_str(value).ok())
}

/// ADR-0181 D4 opener marker for one human in one workspace.
pub fn welcome_opener_idempotency_key(workspace_id: Uuid, member_id: Uuid) -> String {
    RunTrigger::Welcome {
        workspace_id,
        member_id,
        agent_member_id: Uuid::nil(),
        channel_id: Uuid::nil(),
        kind: WelcomeKind::Opener,
    }
    .idempotency_key()
}

/// Earliest-created active human with `workspace_membership.role = 'owner'`.
/// v1 kickoff target is that one person (ADR-0185 §8).
pub async fn resolve_welcome_owner_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    let owner: Option<Uuid> = sqlx::query_scalar(
        "SELECT m.id \
           FROM workspace_membership wm \
           JOIN member m ON m.id = wm.member_id AND m.workspace_id = wm.workspace_id \
          WHERE wm.workspace_id = $1 \
            AND wm.role = 'owner' \
            AND m.kind = 'human' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
          ORDER BY m.created_at ASC, m.id ASC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(owner)
}

/// Serialize first-activation / first-join against one opener key.
pub async fn lock_welcome_opener_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<(), DbError> {
    let key = welcome_opener_idempotency_key(workspace_id, member_id);
    sqlx::query("SELECT pg_advisory_xact_lock(hashtext($1::text))")
        .bind(&key)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// True when an opener is still in flight, or a run already posted the opener
/// message. A `provider_required` finish (different run key, done outbox row)
/// does not consume the opener marker.
pub async fn welcome_opener_already_queued_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    let key = welcome_opener_idempotency_key(workspace_id, member_id);
    let found: Option<i32> = sqlx::query_scalar(
        "SELECT 1 WHERE EXISTS ( \
            SELECT 1 FROM outbox \
             WHERE workspace_id = $1 \
               AND kind = 'agent_job' \
               AND payload->>'idempotency_key' = $2 \
               AND status IN ('pending', 'processing') \
         ) OR EXISTS ( \
            SELECT 1 FROM agent_run r \
             JOIN message m \
               ON m.workspace_id = r.workspace_id \
              AND m.run_id = r.id \
             WHERE r.workspace_id = $1 \
               AND r.idempotency_key = $2 \
               AND COALESCE(m.props->>'welcome_kind', '') = 'opener' \
         )",
    )
    .bind(workspace_id)
    .bind(&key)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(found.is_some())
}

/// The channel the welcome opener speaks in: the workspace's oldest live
/// default channel (`channel.is_default`, ADR-0224 D6), or no row when it has
/// none. One statement, spliced into each lookup below, so the speaker's seat
/// and the target cannot disagree on which channel it is.
macro_rules! welcome_channel_sql {
    () => {
        "SELECT id FROM channel \
          WHERE workspace_id = $1 \
            AND kind = 'public' \
            AND is_default \
            AND archived_at IS NULL \
          ORDER BY created_at ASC, id ASC \
          LIMIT 1"
    };
}

async fn welcome_channel_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
) -> Result<Option<Uuid>, DbError> {
    Ok(sqlx::query_scalar(welcome_channel_sql!())
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?)
}

/// Put the opener speaker in the welcome channel — the oldest default channel
/// (D3, ADR-0224 D6). Returns whether this write created or restored a
/// membership (for the native-create audit count). The check and the write name
/// the same channel, so with several default channels the answer is about the
/// one the opener will speak in.
pub async fn ensure_agent_in_general_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<bool, DbError> {
    let already: bool = sqlx::query_scalar(concat!(
        "SELECT EXISTS ( \
            SELECT 1 FROM membership ms \
            WHERE ms.workspace_id = $1 \
              AND ms.member_id = $2 \
              AND ms.left_at IS NULL \
              AND ms.channel_id = (",
        welcome_channel_sql!(),
        ") \
         )"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_one(&mut *conn)
    .await?;
    sqlx::query(concat!(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         SELECT $1, welcome.id, $2, 'member' \
           FROM (",
        welcome_channel_sql!(),
        ") welcome \
         ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL \
           WHERE membership.workspace_id = EXCLUDED.workspace_id"
    ))
    .bind(workspace_id)
    .bind(agent_member_id)
    .execute(&mut *conn)
    .await?;
    Ok(!already)
}

/// The welcome channel (the oldest default channel), plus the welcome agent
/// (settings override, else `prefer_agent_member_id`, else first deliverable
/// agent in that channel).
/// Hosted agents that cannot be delivered (gate closed, not active, or
/// `#general` unapproved) are skipped so they never consume the opener marker.
///
/// ADR-0193 D4 (#2815): an `owner_only` (subscription) agent speaks the opener
/// only to its own owner, and to nobody while the operator's kill switch is
/// off. A welcome is a turn run on the speaker's brain for `welcomed_member_id`,
/// so choosing someone else's subscription agent here would spend that
/// person's plan on a teammate — the exact sharing D4 refuses.
pub async fn resolve_welcome_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    hosted_delivery_enabled: bool,
    prefer_agent_member_id: Option<Uuid>,
    welcomed_member_id: Uuid,
    subscription_agents_enabled: bool,
    claude_subscription_agents_enabled: bool,
) -> Result<Option<WelcomeTarget>, DbError> {
    let settings: Value = sqlx::query_scalar("SELECT settings FROM workspace WHERE id = $1")
        .bind(workspace_id)
        .fetch_optional(&mut *conn)
        .await?
        .unwrap_or_else(|| json!({}));
    let Some(channel_id) = welcome_channel_in_tx(conn, workspace_id).await? else {
        return Ok(None);
    };
    let chosen_by_admin = stored_welcome_agent(&settings);
    let specified = chosen_by_admin.or(prefer_agent_member_id);
    let agent = load_welcome_agent_in_tx(
        conn,
        workspace_id,
        channel_id,
        specified,
        chosen_by_admin.is_some(),
        hosted_delivery_enabled,
        welcomed_member_id,
        subscription_agents_enabled,
        claude_subscription_agents_enabled,
    )
    .await?;
    let Some(agent) = agent else {
        return Ok(None);
    };
    Ok(Some(WelcomeTarget {
        agent_member_id: agent.member_id,
        channel_id,
        prompt: stored_prompt(&settings),
        model: agent.model,
        model_source: agent.model_source,
        system_prompt: agent.system_prompt,
        tool_schema: agent.tool_schema,
        config: agent.config,
        max_run_steps: agent.max_run_steps,
        enabled_tools: agent.enabled_tools,
        is_hosted: agent.is_hosted,
        hosted_active_connection_id: agent.hosted_active_connection_id,
        hosted_channel_approved: agent.hosted_channel_approved,
    }))
}

/// ADR-0200 증보 3 E5 (#4284): how recent a hosted agent's WORK signal (inbox read, claim,
/// run event) must be for the server to hand it a welcome run. `MOMO_WELCOME_HOSTED_SIGNAL_HOURS`
/// (24, clamped 1..=168). The same window decides the new-connection exception (`proved_at`).
pub const DEFAULT_WELCOME_HOSTED_SIGNAL_HOURS: i64 = 24;

/// Parse the env value: unset or not a number → the default; otherwise clamped.
pub fn parse_welcome_hosted_signal_hours(raw: Option<&str>) -> i64 {
    raw.and_then(|value| value.trim().parse::<i64>().ok())
        .unwrap_or(DEFAULT_WELCOME_HOSTED_SIGNAL_HOURS)
        .clamp(1, 168)
}

static WELCOME_HOSTED_SIGNAL_HOURS: std::sync::OnceLock<i64> = std::sync::OnceLock::new();

/// Server startup hook: the operator's value, clamped, fixed for the life of the process
/// (read once from server config — never per call). Returns the value now in force.
pub fn configure_welcome_hosted_signal_hours(raw: Option<&str>) -> i64 {
    let hours = parse_welcome_hosted_signal_hours(raw);
    *WELCOME_HOSTED_SIGNAL_HOURS.get_or_init(|| hours)
}

fn welcome_hosted_signal_hours() -> i64 {
    WELCOME_HOSTED_SIGNAL_HOURS
        .get()
        .copied()
        .unwrap_or(DEFAULT_WELCOME_HOSTED_SIGNAL_HOURS)
}

struct WelcomeAgent {
    member_id: Uuid,
    model: String,
    model_source: ModelSource,
    system_prompt: Option<String>,
    tool_schema: Value,
    config: Value,
    max_run_steps: i32,
    enabled_tools: Vec<String>,
    is_hosted: bool,
    /// A `hosted_agent_connection` row exists (not merely `owner_only`). Only these are
    /// held to the E5 signal rule.
    has_hosted_connection: bool,
    /// E5 (a): inbox read / claim / run event inside the signal window.
    hosted_recent_work_signal: bool,
    /// E5 (b), the new-connection exception: the connection was proved inside the same
    /// window, so ADR-0185 D-C c2's 「활성 전이 = 첫 환영」 still works.
    hosted_newly_active: bool,
    hosted_active_connection_id: Option<Uuid>,
    hosted_channel_approved: bool,
    is_owner_only: bool,
    classification: Option<AgentClassification>,
    classification_status: AgentClassificationStatus,
}

/// Returns `true` when this welcome candidate may take the opener turn.
///
/// An `owner_only` agent bills the owner's personal plan or key, so it stays
/// ineligible while its classification is `Pending` (or anything other than
/// `Classified` + `Personal`). Workspace-scoped team and native agents remain
/// eligible under their existing delivery gates.
fn welcome_agent_is_deliverable(agent: &WelcomeAgent, hosted_delivery_enabled: bool) -> bool {
    if agent.is_owner_only
        && !pending_guard_allows(
            agent.classification_status,
            agent.classification,
            PendingBlockedAction::PersonalBilledExecution,
        )
    {
        return false;
    }
    hosted_agent_is_deliverable(agent, hosted_delivery_enabled)
}

/// Can this welcome candidate be handed the opener? A hosted agent must be deliverable
/// (gate open, active connection, `#general` approved) AND — ADR-0200 증보 3 E5 — either
/// have done work lately or be a brand-new connection: the opener marker is written once
/// per person, so choosing a dead agent would burn that person's first welcome (the
/// 2026-10-23 incident: a hosted agent silent for days held a welcome run for 24 hours).
fn hosted_agent_is_deliverable(agent: &WelcomeAgent, hosted_delivery_enabled: bool) -> bool {
    if !agent.is_hosted {
        return true;
    }
    hosted_delivery_enabled
        && agent.hosted_active_connection_id.is_some()
        && agent.hosted_channel_approved
        && (!agent.has_hosted_connection
            || agent.hosted_recent_work_signal
            || agent.hosted_newly_active)
}

// Each argument is one independent gate fact; a struct would only rename them.
#[allow(clippy::too_many_arguments)]
async fn load_welcome_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    specified: Option<Uuid>,
    chosen_by_admin: bool,
    hosted_delivery_enabled: bool,
    welcomed_member_id: Uuid,
    subscription_agents_enabled: bool,
    claude_subscription_agents_enabled: bool,
) -> Result<Option<WelcomeAgent>, DbError> {
    // ADR-0162 증보 18 IV5 (#8079): an agent that came in by an invite never speaks the welcome on its
    // own — whoever used the invite first is in, and nobody has looked at them yet. An admin who
    // picked it in the workspace settings has.
    let rows = sqlx::query(
        "SELECT m.id, a.model, a.model_source, a.system_prompt, a.max_run_steps, a.tool_schema, a.config, \
                a.invocation_scope, a.classification, a.classification_status, \
                ap.instructions, ap.enabled_tools, ap.version AS profile_version, \
                EXISTS (SELECT 1 FROM agent_card_registration acr \
                         WHERE acr.workspace_id = m.workspace_id \
                           AND acr.agent_member_id = m.id \
                           AND acr.status = 'confirmed') AS is_external_runtime, \
                (EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                          WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id) \
                 OR a.invocation_scope = 'owner_only') \
                  AS is_hosted, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id) \
                  AS has_hosted_connection, \
                COALESCE((SELECT max(GREATEST(l.last_inbox_read_at, l.last_claim_at, \
                                              l.last_run_event_at)) \
                                  >= now() - make_interval(hours => $7::int) \
                            FROM hosted_agent_liveness l \
                           WHERE l.workspace_id = m.workspace_id \
                             AND l.agent_member_id = m.id), false) \
                  AS hosted_recent_work_signal, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                         WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                           AND hc.status = 'active' \
                           AND hc.proved_at >= now() - make_interval(hours => $7::int)) \
                  AS hosted_newly_active, \
                (SELECT hc.id FROM hosted_agent_connection hc \
                   JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                  WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                    AND hc.status = 'active' AND hc.proved_at IS NOT NULL \
                    AND t.kind = 'agent_bearer' \
                    AND t.credential_class IN ('hosted_active','hosted_oauth_access') \
                    AND t.revoked_at IS NULL \
                    AND (t.expires_at IS NULL OR t.expires_at > now()) \
                    AND t.hosted_connection_id = hc.id \
                    AND t.actor_member_id = hc.agent_member_id \
                    AND t.audience = '/v1/mcp/agent-port' \
                  ORDER BY hc.id LIMIT 1) AS hosted_active_connection_id, \
                EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                   JOIN token t ON t.workspace_id = hc.workspace_id \
                                AND t.id = hc.active_token_id \
                  WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                    AND hc.status = 'active' AND hc.proved_at IS NOT NULL \
                    AND t.kind = 'agent_bearer' \
                    AND t.credential_class IN ('hosted_active','hosted_oauth_access') \
                    AND t.revoked_at IS NULL \
                    AND (t.expires_at IS NULL OR t.expires_at > now()) \
                    AND t.hosted_connection_id = hc.id \
                    AND t.actor_member_id = hc.agent_member_id \
                    AND t.audience = '/v1/mcp/agent-port' \
                    AND $2 = ANY(hc.approved_channel_ids)) AS hosted_channel_approved \
           FROM member m \
           JOIN agent a ON a.member_id = m.id AND a.workspace_id = m.workspace_id \
           LEFT JOIN agent_profile ap \
             ON ap.workspace_id = m.workspace_id AND ap.agent_member_id = m.id \
          WHERE m.workspace_id = $1 \
            AND m.kind = 'agent' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL \
            AND COALESCE(ap.paused, false) = false \
            AND EXISTS ( \
                  SELECT 1 FROM membership ms \
                   WHERE ms.channel_id = $2 \
                     AND ms.member_id = m.id \
                     AND ms.left_at IS NULL \
                ) \
            AND ($3::uuid IS NULL OR m.id = $3) \
            AND ($8 OR NOT EXISTS (SELECT 1 FROM hosted_agent_connection hc \
                                    WHERE hc.workspace_id = m.workspace_id \
                                      AND hc.agent_member_id = m.id \
                                      AND hc.entry_path = 'invite')) \
            AND (a.invocation_scope <> 'owner_only' \
                 OR ($5 AND a.owner_human_id = $4 \
                     AND ($6 OR a.uses_owner_key \
                          OR COALESCE(a.subscription_harness, 'claude_code') <> 'claude_code'))) \
            AND (a.connector_owner_human_id IS NULL OR a.connector_owner_human_id = $4) \
          ORDER BY m.created_at ASC, m.id ASC",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(specified)
    .bind(welcomed_member_id)
    .bind(subscription_agents_enabled)
    .bind(claude_subscription_agents_enabled)
    .bind(welcome_hosted_signal_hours() as i32)
    .bind(chosen_by_admin)
    .fetch_all(&mut *conn)
    .await?;
    for row in rows {
        let profile_version: Option<i32> = row.try_get("profile_version")?;
        let instructions: Option<String> = row.try_get("instructions")?;
        let enabled_tools: Option<Value> = row.try_get("enabled_tools")?;
        let enabled_tools: Vec<String> = enabled_tools
            .as_ref()
            .and_then(Value::as_array)
            .map(|entries| {
                entries
                    .iter()
                    .filter_map(|entry| entry.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default();
        let base_system_prompt: Option<String> = row.try_get("system_prompt")?;
        let is_external_runtime: bool = row.try_get("is_external_runtime")?;
        let profile_instructions = profile_version.map(|_| instructions.unwrap_or_default());
        let invocation_scope: String = row.try_get("invocation_scope")?;
        let stored_classification: Option<String> = row.try_get("classification")?;
        let stored_classification_status: String = row.try_get("classification_status")?;
        let (classification, classification_status) = parse_stored_classification(
            stored_classification.as_deref(),
            &stored_classification_status,
        );
        let agent = WelcomeAgent {
            member_id: row.try_get("id")?,
            model: row.try_get("model")?,
            model_source: ModelSource::from_column(&row.try_get::<String, _>("model_source")?),
            system_prompt: effective_system_prompt(
                base_system_prompt.as_deref(),
                profile_instructions.as_deref(),
                !is_external_runtime,
            ),
            tool_schema: row.try_get("tool_schema")?,
            config: row.try_get("config")?,
            max_run_steps: row.try_get("max_run_steps")?,
            enabled_tools,
            is_hosted: row.try_get("is_hosted")?,
            has_hosted_connection: row.try_get("has_hosted_connection")?,
            hosted_recent_work_signal: row.try_get("hosted_recent_work_signal")?,
            hosted_newly_active: row.try_get("hosted_newly_active")?,
            hosted_active_connection_id: row.try_get("hosted_active_connection_id")?,
            hosted_channel_approved: row.try_get("hosted_channel_approved")?,
            is_owner_only: invocation_scope == INVOCATION_SCOPE_OWNER_ONLY,
            classification,
            classification_status,
        };
        if welcome_agent_is_deliverable(&agent, hosted_delivery_enabled) {
            return Ok(Some(agent));
        }
        if specified.is_some() {
            return Ok(None);
        }
    }
    Ok(None)
}

pub fn welcome_run_input(
    workspace_id: Uuid,
    member_id: Uuid,
    agent_member_id: Uuid,
    channel_id: Uuid,
    kind: WelcomeKind,
    prompt: &str,
    idempotency_key: &str,
) -> Value {
    json!({
        "schema": WELCOME_RUN_INPUT_SCHEMA,
        "surface": "welcome",
        "welcome_kind": kind.as_key(),
        "prompt": prompt,
        "idempotency_key": idempotency_key,
        "author_member_id": upper(member_id),
        "agent_member_id": upper(agent_member_id),
        "channel_id": upper(channel_id),
        "workspace_id": upper(workspace_id),
        "depth": 0,
    })
}

pub fn welcome_job_payload(
    workspace_id: Uuid,
    member_id: Uuid,
    target: &WelcomeTarget,
    kind: WelcomeKind,
    delivery: &str,
    created_at_ms: i64,
    run_id: Option<Uuid>,
) -> Value {
    let trigger = RunTrigger::Welcome {
        workspace_id,
        member_id,
        agent_member_id: target.agent_member_id,
        channel_id: target.channel_id,
        kind,
    };
    let mut payload = Map::new();
    payload.insert("workspace_id".into(), json!(upper(workspace_id)));
    payload.insert("channel_id".into(), json!(upper(target.channel_id)));
    payload.insert(
        "agent_member_id".into(),
        json!(upper(target.agent_member_id)),
    );
    payload.insert("author_member_id".into(), json!(upper(member_id)));
    payload.insert("model".into(), json!(target.model));
    payload.insert("model_source".into(), json!(target.model_source.as_str()));
    payload.insert("prompt".into(), json!(target.prompt));
    payload.insert("recent_messages".into(), json!([]));
    payload.insert("tools".into(), target.tool_schema.clone());
    if !target.enabled_tools.is_empty() {
        payload.insert("enabled_tools".into(), json!(target.enabled_tools.clone()));
    }
    payload.insert(
        "max_output_tokens".into(),
        json!(max_output_tokens(&target.config)),
    );
    payload.insert("max_steps".into(), json!(target.max_run_steps));
    payload.insert("step_count".into(), json!(0));
    payload.insert("depth".into(), json!(0));
    payload.insert("consecutive_auto".into(), json!(0));
    payload.insert("delivery".into(), json!(delivery));
    payload.insert("created_from".into(), json!(WELCOME_JOB_CREATED_FROM));
    payload.insert("welcome_kind".into(), json!(kind.as_key()));
    payload.insert("created_at_ms".into(), json!(created_at_ms));
    payload.insert("idempotency_key".into(), json!(trigger.idempotency_key()));
    if let Some(run_id) = run_id {
        payload.insert("run_id".into(), json!(upper(run_id)));
    }
    if let Some(system_prompt) = target
        .system_prompt
        .as_deref()
        .map(str::trim)
        .filter(|value| !value.is_empty())
    {
        payload.insert("system_prompt".into(), json!(system_prompt));
    }
    Value::Object(payload)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn hosted_candidate() -> WelcomeAgent {
        WelcomeAgent {
            member_id: Uuid::from_u128(9),
            model: "hosted-agent".into(),
            model_source: ModelSource::Agent,
            system_prompt: None,
            tool_schema: json!([]),
            config: json!({}),
            max_run_steps: 50,
            enabled_tools: vec![],
            is_hosted: true,
            has_hosted_connection: true,
            hosted_recent_work_signal: false,
            hosted_newly_active: false,
            hosted_active_connection_id: Some(Uuid::from_u128(77)),
            hosted_channel_approved: true,
            is_owner_only: false,
            classification: Some(AgentClassification::Team),
            classification_status: AgentClassificationStatus::Classified,
        }
    }

    #[test]
    fn owner_only_welcome_requires_classified_personal_while_team_and_native_stay_eligible() {
        let pending_owner_only = WelcomeAgent {
            hosted_newly_active: true,
            is_owner_only: true,
            classification: None,
            classification_status: AgentClassificationStatus::Pending,
            ..hosted_candidate()
        };
        assert!(
            !welcome_agent_is_deliverable(&pending_owner_only, true),
            "pending owner_only agent must not be eligible for welcome"
        );

        let team_classified_owner_only = WelcomeAgent {
            hosted_newly_active: true,
            is_owner_only: true,
            classification: Some(AgentClassification::Team),
            classification_status: AgentClassificationStatus::Classified,
            ..hosted_candidate()
        };
        assert!(
            !welcome_agent_is_deliverable(&team_classified_owner_only, true),
            "non-personal classification on owner_only must not be eligible for welcome"
        );

        let classified_personal_owner_only = WelcomeAgent {
            hosted_newly_active: true,
            is_owner_only: true,
            classification: Some(AgentClassification::Personal),
            classification_status: AgentClassificationStatus::Classified,
            ..hosted_candidate()
        };
        assert!(
            welcome_agent_is_deliverable(&classified_personal_owner_only, true),
            "classified personal owner_only agent must be eligible for welcome"
        );

        let pending_team_hosted = WelcomeAgent {
            hosted_newly_active: true,
            is_owner_only: false,
            classification: None,
            classification_status: AgentClassificationStatus::Pending,
            ..hosted_candidate()
        };
        assert!(
            welcome_agent_is_deliverable(&pending_team_hosted, true),
            "workspace-scoped hosted team agent keeps welcome eligibility"
        );

        let pending_native = WelcomeAgent {
            is_hosted: false,
            has_hosted_connection: false,
            is_owner_only: false,
            classification: None,
            classification_status: AgentClassificationStatus::Pending,
            ..hosted_candidate()
        };
        assert!(
            welcome_agent_is_deliverable(&pending_native, true),
            "workspace-scoped native agent keeps welcome eligibility"
        );
    }

    /// ADR-0200 증보 3 E5, acceptance 7. The 10-23 incident: no work signal for days and a
    /// connection activated long ago → no welcome. Each way back in is one fact.
    #[test]
    fn a_hosted_agent_is_welcomed_only_with_a_recent_work_signal_or_a_new_connection() {
        let silent = hosted_candidate();
        assert!(
            !hosted_agent_is_deliverable(&silent, true),
            "RED: a hosted agent silent for days must not be handed the opener"
        );
        let healthy = WelcomeAgent {
            hosted_recent_work_signal: true,
            ..hosted_candidate()
        };
        assert!(
            hosted_agent_is_deliverable(&healthy, true),
            "reads every 15 minutes"
        );
        let fresh = WelcomeAgent {
            hosted_newly_active: true,
            ..hosted_candidate()
        };
        assert!(
            hosted_agent_is_deliverable(&fresh, true),
            "RED: a just-activated connection (no signal yet) is the first welcome (D-C c2)"
        );
        // the old gates still apply on top
        let no_channel = WelcomeAgent {
            hosted_recent_work_signal: true,
            hosted_channel_approved: false,
            ..hosted_candidate()
        };
        assert!(!hosted_agent_is_deliverable(&no_channel, true));
        assert!(!hosted_agent_is_deliverable(&healthy, false));
        // an agent that is not hosted by a connection (native, or owner_only without one)
        // is not held to the signal rule
        let native = WelcomeAgent {
            is_hosted: false,
            has_hosted_connection: false,
            ..hosted_candidate()
        };
        assert!(hosted_agent_is_deliverable(&native, true));
    }

    /// Decision 3: the window is server config read once at startup, not a per-call env
    /// read. The first configure wins; a later env change cannot move it.
    #[test]
    fn the_configured_signal_window_is_fixed_at_startup_and_clamped() {
        assert_eq!(configure_welcome_hosted_signal_hours(Some("9999")), 168);
        assert_eq!(welcome_hosted_signal_hours(), 168);
        assert_eq!(configure_welcome_hosted_signal_hours(Some("2")), 168);
        assert_eq!(welcome_hosted_signal_hours(), 168);
    }

    #[test]
    fn the_signal_window_is_a_day_by_default_and_clamps_to_one_hour_to_a_week() {
        assert_eq!(parse_welcome_hosted_signal_hours(None), 24);
        assert_eq!(parse_welcome_hosted_signal_hours(Some("not a number")), 24);
        assert_eq!(parse_welcome_hosted_signal_hours(Some("0")), 1);
        assert_eq!(parse_welcome_hosted_signal_hours(Some("1")), 1);
        assert_eq!(parse_welcome_hosted_signal_hours(Some(" 72 ")), 72);
        assert_eq!(parse_welcome_hosted_signal_hours(Some("168")), 168);
        assert_eq!(parse_welcome_hosted_signal_hours(Some("9999")), 168);
    }

    #[test]
    fn default_copy_is_a_plain_korean_sentence() {
        assert!(DEFAULT_WELCOME_PROMPT.contains("무엇을 만들고 계세요"));
        assert!(!DEFAULT_WELCOME_PROMPT.contains('!'));
        assert!(PROVIDER_REQUIRED_BODY.contains("AI 화면에서"));
    }

    /// #2897 (brief §4.5): the welcome job is handed to a runtime, so it
    /// carries the turn and nothing about a person's runtime — not the hosted
    /// connection the target resolution read, not an owner, not a harness.
    #[test]
    fn a_welcome_payload_carries_only_allowlisted_keys() {
        const ALLOWED_KEYS: &[&str] = &[
            "workspace_id",
            "channel_id",
            "agent_member_id",
            "author_member_id",
            "model",
            "model_source",
            "prompt",
            "recent_messages",
            "tools",
            "enabled_tools",
            "max_output_tokens",
            "max_steps",
            "step_count",
            "depth",
            "consecutive_auto",
            "delivery",
            "created_from",
            "welcome_kind",
            "created_at_ms",
            "idempotency_key",
            "run_id",
            "system_prompt",
        ];
        let connection = Uuid::from_u128(77);
        let target = WelcomeTarget {
            agent_member_id: Uuid::from_u128(3),
            channel_id: Uuid::from_u128(4),
            prompt: "안녕".into(),
            model: "gpt-4".into(),
            model_source: ModelSource::Agent,
            system_prompt: Some("be kind".into()),
            tool_schema: json!([]),
            config: json!({}),
            max_run_steps: 12,
            enabled_tools: vec!["search".into()],
            is_hosted: true,
            hosted_active_connection_id: Some(connection),
            hosted_channel_approved: true,
        };
        let payload = welcome_job_payload(
            Uuid::from_u128(1),
            Uuid::from_u128(2),
            &target,
            WelcomeKind::Opener,
            "hosted",
            1,
            Some(Uuid::from_u128(5)),
        );
        let object = payload.as_object().expect("object");
        // Anti-vacuity: every optional key is present here.
        assert_eq!(
            object.len(),
            ALLOWED_KEYS.len(),
            "keys: {:?}",
            object.keys()
        );
        for key in object.keys() {
            assert!(
                ALLOWED_KEYS.contains(&key.as_str()),
                "`{key}` is not an allowed welcome job key"
            );
        }
        let wire = payload.to_string();
        for forbidden in [
            &connection.to_string(),
            &connection.to_string().to_uppercase(),
            "hosted_active_connection_id",
            "owner_only",
            "invocation_scope",
            "subscription_harness",
            "CLAUDE_CONFIG_DIR",
            "CODEX_HOME",
        ] {
            assert!(!wire.contains(forbidden), "`{forbidden}` in {wire}");
        }
    }

    #[test]
    fn stored_prompt_falls_back_to_the_canonical_copy() {
        assert_eq!(stored_prompt(&json!({})), DEFAULT_WELCOME_PROMPT);
        assert_eq!(
            stored_prompt(&json!({"welcome_prompt": "   "})),
            DEFAULT_WELCOME_PROMPT
        );
        assert_eq!(
            stored_prompt(&json!({"welcome_prompt": "직접 편집한 프롬프트"})),
            "직접 편집한 프롬프트"
        );
    }

    #[test]
    fn opener_key_is_per_workspace_member_and_ignores_agent() {
        let workspace = Uuid::from_u128(1);
        let member = Uuid::from_u128(2);
        let key = welcome_opener_idempotency_key(workspace, member);
        assert_eq!(
            key,
            RunTrigger::Welcome {
                workspace_id: workspace,
                member_id: member,
                agent_member_id: Uuid::from_u128(99),
                channel_id: Uuid::from_u128(7),
                kind: WelcomeKind::Opener,
            }
            .idempotency_key()
        );
        assert!(key.contains(":opener:v1"));
        assert_ne!(
            key,
            welcome_opener_idempotency_key(workspace, Uuid::from_u128(3))
        );
    }
}
