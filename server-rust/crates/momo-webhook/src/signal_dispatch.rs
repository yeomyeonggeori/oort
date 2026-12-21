//! Signal dispatch — the receive path's order from a posted signal to a run (ADR-0235 D4, #7175).
//!
//! receive gate ([`ingress_gate`]) → address / agent lock → ceilings ([`signal_run_limit`] over
//! [`count_signal_runs`]) → the remaining eligibility checks → a run. Each step can only take the
//! job away. Under every ceiling is not a permission: any other closed check still makes 0 runs.
//!
//! Concurrent signals: deliveries to one address, or to two addresses that share an agent, are
//! serialized by transaction-scoped advisory locks taken **before** the count, always the address
//! first and the agent second (one order, so no deadlock). The receive transaction is READ
//! COMMITTED, so the count after the lock sees the run the previous holder committed.
//!
//! On [`SignalDispatch::CreateRun`] the caller makes the run in the same transaction (the locks are
//! held until it commits) with the signal message as `agent_run.trigger_message_id`: that row is
//! exactly what [`count_signal_runs`] counts.

use chrono::{DateTime, Duration, Utc};
use momo_db::DbError;
use serde_json::Value;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::ingress::{
    ingress_gate, ingress_gate_for_signal, AddressGateState, IngressGate, IngressTarget,
    SignalSeverity,
};
use crate::installations::{
    channel_accepts_installation_by, human_eligible_for_webhook_channel,
    load_installation_signal_limits,
};
use crate::signal_limits::{signal_run_limit_with, SignalLimitDecision, SignalLimitHit};
use crate::signal_run_counts::count_signal_runs;

/// Why an accepted delivery posts without a job — the ground the signal state keeps (ADR-0235
/// D5): an automation stop is `paused` (「자동 실행이 멈춰 있어요」); the other two are plain
/// notices that never wake anyone.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PostOnlyReason {
    AutomationPaused,
    NoAssignedAgent,
    NotifyOnly,
    TestSignal,
}

/// The reason behind [`IngressGate::PostOnly`], in the gate's own order; `None` for any other gate.
pub fn post_only_reason(state: &AddressGateState) -> Option<PostOnlyReason> {
    if ingress_gate(state) != IngressGate::PostOnly {
        return None;
    }
    Some(if state.automation_paused {
        PostOnlyReason::AutomationPaused
    } else if state.assigned_agent_id.is_none() {
        PostOnlyReason::NoAssignedAgent
    } else {
        PostOnlyReason::NotifyOnly
    })
}

/// The D4 checks this crate cannot read from the database yet. No `Default`: the caller states
/// every one, and a check it cannot answer is a closed check.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RemainingChecks {
    /// A valid assignee person (or the creating admin before acceptance) exists.
    pub assignee_person_valid: bool,
    /// The execution-site acknowledgement (D2) is recorded.
    pub execution_site_confirmed: bool,
    /// Workspace and installation automation switches are on.
    pub switches_on: bool,
    /// No job of the same `group_key` is still running (D4 grouping).
    pub group_idle: bool,
}

/// Co-hosted team Hermes placeholder URL (mirrors `momo-agent::classification::COHOSTED_HERMES_BASE_URL`).
pub const COHOSTED_HERMES_BASE_URL: &str = "https://cohosted-agent.invalid/v1";

/// Independent execution-site confirmations required for an assigned agent (ADR-0235 D2 · D7 · D8).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ExecutionSiteRequirements {
    /// True when the agent executes outside the oort server (signal payload leaves oort).
    pub payload_leaves_server: bool,
    /// True when oort cannot restrict the agent's tools per request.
    pub tools_not_restricted_per_request: bool,
}

/// Stored admin confirmations bound to an installation's assigned agent (ADR-0235 D2 · #7761).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct ExecutionSiteConfirmation {
    pub external_payload_confirmed: bool,
    pub unrestricted_tools_confirmed: bool,
}

/// Derive the two independent confirmation requirements from stored agent execution facts
/// (matching `momo_agent::classification::resolve_execution_place`).
pub fn execution_site_requirements_for_agent(
    personal_agent: bool,
    execution_mode: &str,
    base_url: &str,
    has_operator_env_pin: bool,
    has_hosted_connection: bool,
    is_card: bool,
) -> ExecutionSiteRequirements {
    if personal_agent
        || execution_mode == "member_host"
        || has_hosted_connection
        || execution_mode == "hosted_dial_in"
        || is_card
    {
        ExecutionSiteRequirements {
            payload_leaves_server: true,
            tools_not_restricted_per_request: true,
        }
    } else if has_operator_env_pin
        || base_url == COHOSTED_HERMES_BASE_URL
        || execution_mode == "dedicated_runner"
    {
        ExecutionSiteRequirements {
            payload_leaves_server: false,
            tools_not_restricted_per_request: true,
        }
    } else {
        ExecutionSiteRequirements {
            payload_leaves_server: false,
            tools_not_restricted_per_request: false,
        }
    }
}

/// Extract active confirmations only when bound to the currently assigned agent.
pub fn stored_execution_site_confirmation(
    assigned_agent_id: Option<Uuid>,
    confirmed_agent_id: Option<Uuid>,
    external_payload_confirmed: bool,
    unrestricted_tools_confirmed: bool,
) -> ExecutionSiteConfirmation {
    let matches_agent = assigned_agent_id.is_some() && assigned_agent_id == confirmed_agent_id;
    ExecutionSiteConfirmation {
        external_payload_confirmed: matches_agent && external_payload_confirmed,
        unrestricted_tools_confirmed: matches_agent && unrestricted_tools_confirmed,
    }
}

/// Pure check for `RemainingChecks.execution_site_confirmed` (ADR-0235 D2 · D4 · D8, #7761).
/// Deliberately takes no payload input: a delivery body can never substitute for admin confirmation.
pub fn execution_site_check_passed(
    required: ExecutionSiteRequirements,
    confirmed: ExecutionSiteConfirmation,
) -> bool {
    let external_ok = !required.payload_leaves_server || confirmed.external_payload_confirmed;
    let tools_ok =
        !required.tools_not_restricted_per_request || confirmed.unrestricted_tools_confirmed;
    external_ok && tools_ok
}

/// Load the assigned agent's execution-site confirmation requirements inside a tenant transaction.
pub async fn load_agent_execution_site_requirements_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<ExecutionSiteRequirements>, DbError> {
    let row = sqlx::query(
        "SELECT a.personal_agent, \
                COALESCE(a.config->>'execution_mode', '') AS execution_mode, \
                a.base_url, \
                EXISTS ( \
                  SELECT 1 FROM agent_provider_pin op_pin \
                   WHERE op_pin.workspace_id = a.workspace_id \
                     AND op_pin.agent_member_id = a.member_id \
                     AND op_pin.kind = 'operator_env' \
                ) AS has_operator_env_pin, \
                EXISTS ( \
                  SELECT 1 FROM hosted_agent_connection hc \
                   WHERE hc.workspace_id = a.workspace_id \
                     AND hc.agent_member_id = a.member_id \
                     AND hc.status NOT IN ('expired', 'disconnected') \
                ) AS has_hosted_connection, \
                EXISTS ( \
                  SELECT 1 FROM agent_card_registration acr \
                   WHERE acr.workspace_id = a.workspace_id \
                     AND acr.agent_member_id = a.member_id \
                     AND acr.status = 'confirmed' \
                ) AS is_card \
           FROM agent a \
           JOIN member m \
             ON m.workspace_id = a.workspace_id \
            AND m.id = a.member_id \
          WHERE a.workspace_id = $1 \
            AND a.member_id = $2 \
            AND m.kind = 'agent' \
            AND m.status = 'active' \
            AND m.deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let personal_agent: bool = row.try_get("personal_agent")?;
    let execution_mode: String = row.try_get("execution_mode")?;
    let base_url: String = row.try_get("base_url")?;
    let has_operator_env_pin: bool = row.try_get("has_operator_env_pin")?;
    let has_hosted_connection: bool = row.try_get("has_hosted_connection")?;
    let is_card: bool = row.try_get("is_card")?;
    Ok(Some(execution_site_requirements_for_agent(
        personal_agent,
        &execution_mode,
        &base_url,
        has_operator_env_pin,
        has_hosted_connection,
        is_card,
    )))
}

/// Evaluate whether `target`'s stored admin confirmations satisfy its assigned agent's
/// execution-site requirements (ADR-0235 D2 · D4 · D8, #7761). Fails closed when unassigned
/// or the agent row is inactive/missing.
pub async fn execution_site_confirmed_for_target_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    target: &IngressTarget,
) -> Result<bool, DbError> {
    let Some(agent_id) = target.assigned_agent_id else {
        return Ok(false);
    };
    let Some(required) =
        load_agent_execution_site_requirements_in_tx(conn, workspace_id, agent_id).await?
    else {
        return Ok(false);
    };
    Ok(execution_site_check_passed(
        required,
        target.execution_site_confirmation(),
    ))
}

/// The eligibility check that closed a job after the ceilings let it through.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalCheck {
    /// The bound channel is gone or archived.
    ChannelClosed,
    /// The assigned agent is not an active agent member of the channel.
    AgentNotInChannel,
    AssigneePerson,
    ExecutionSite,
    Switches,
    GroupRunning,
    /// ADR-0235 D4 · 불변식 8 (#7742): an agent-authored message never starts a signal run.
    LoopAgentAuthor,
    /// ADR-0235 D4 · 불변식 8 (#7742): an outbound event re-entering this installation posts only.
    LoopOutboundReentry,
}

/// Headers inspected to detect this installation's outbound events re-entering an inbound address.
#[derive(Debug, Clone, Copy, Default)]
pub struct OutboundReentryHeaders<'a> {
    pub delivery_id: Option<&'a str>,
    pub event_kind: Option<&'a str>,
    pub signature: Option<&'a str>,
    pub instance_id: Option<&'a str>,
    pub delivery_matches_workspace: bool,
}

/// Pure loop check (ADR-0235 D4 · 불변식 8, #7742): true when the request is an outbound event
/// emitted by this installation (v1 `oort.event.v1` or v0 `momo.event.v0` envelope / headers).
pub fn is_self_outbound_reentry(
    workspace_id: Uuid,
    address_id: Uuid,
    instance_id: Option<&str>,
    headers: &OutboundReentryHeaders<'_>,
    body_json: Option<&Value>,
) -> bool {
    let inst = instance_id.filter(|s| !s.is_empty());
    if let Some(obj) = body_json.and_then(Value::as_object) {
        let schema = obj.get("schema").and_then(Value::as_str);
        if matches!(schema, Some("oort.event.v1" | "momo.event.v0")) {
            let same_ws = obj
                .get("workspace_id")
                .and_then(Value::as_str)
                .and_then(|s| Uuid::parse_str(s).ok())
                == Some(workspace_id);
            let same_origin_addr = obj
                .get("origin")
                .and_then(Value::as_object)
                .filter(|o| o.get("kind").and_then(Value::as_str) == Some("webhook"))
                .and_then(|o| o.get("address_id").and_then(Value::as_str))
                .and_then(|s| Uuid::parse_str(s).ok())
                == Some(address_id);
            let same_inst = inst.is_some()
                && (obj.get("instance_id").and_then(Value::as_str) == inst
                    || obj
                        .get("origin")
                        .and_then(|o| o.get("instance_id"))
                        .and_then(Value::as_str)
                        == inst);
            if same_ws || same_origin_addr || same_inst {
                return true;
            }
        }
    }
    let has_outbound_headers = headers.delivery_id.is_some_and(|s| !s.is_empty())
        && headers.event_kind.is_some_and(|s| !s.is_empty())
        && headers.signature.is_some_and(|s| s.starts_with("v1="));
    if has_outbound_headers
        && (headers.delivery_matches_workspace || (inst.is_some() && headers.instance_id == inst))
    {
        return true;
    }
    false
}

pub async fn outbound_delivery_exists_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    delivery_id_header: &str,
) -> Result<bool, DbError> {
    let Ok(outbox_id) = delivery_id_header.trim().parse::<i64>() else {
        return Ok(false);
    };
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM event_subscription_delivery \
          WHERE workspace_id = $1 AND outbox_id = $2)",
    )
    .bind(workspace_id)
    .bind(outbox_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

pub async fn author_is_agent_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    member_id: Uuid,
) -> Result<bool, DbError> {
    // Dedicated webhook authors use `member.kind = 'agent'` with no `agent` row
    // (`installations.rs`), so only members backed by an `agent` row are AI agents.
    sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM member m \
           JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
          WHERE m.workspace_id = $1 AND m.id = $2 AND m.kind = 'agent')",
    )
    .bind(workspace_id)
    .bind(member_id)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// True when no non-terminal signal run for `(workspace_id, address_id, group_key)` is in flight.
/// Fails closed when `group_key` is empty or whitespace-only so a missing key never passes.
pub async fn is_signal_group_idle_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
    group_key: &str,
) -> Result<bool, DbError> {
    if group_key.trim().is_empty() {
        return Ok(false);
    }
    sqlx::query_scalar(
        "SELECT NOT EXISTS ( \
           SELECT 1 FROM agent_run r \
            WHERE r.workspace_id = $1 \
              AND r.status::text IN ('queued', 'running', 'awaiting_approval', 'paused') \
              AND r.input->'signal'->>'address_id' = $2 \
              AND r.input->'signal'->>'group_key' = $3 \
         )",
    )
    .bind(workspace_id)
    .bind(address_id.to_string())
    .bind(group_key)
    .fetch_one(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// Insert the initial `received` row in `signal_state` (idempotent per message).
pub async fn insert_signal_state_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO signal_state (workspace_id, signal_id, message_id, status) \
         VALUES ($1, $2, $3, 'received') \
         ON CONFLICT (workspace_id, message_id) DO NOTHING",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(message_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Insert or advance `signal_state.status` to `'paused'` when a ceiling holds a signal job (#7786).
pub async fn upsert_signal_state_paused_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    signal_id: Uuid,
    message_id: Uuid,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO signal_state (workspace_id, signal_id, message_id, status) \
         VALUES ($1, $2, $3, 'paused') \
         ON CONFLICT (workspace_id, message_id) \
         DO UPDATE SET status = 'paused', updated_at = now()",
    )
    .bind(workspace_id)
    .bind(signal_id)
    .bind(message_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Unclaimed `received` signals alert the assigned person strictly after 15 minutes (ADR-0235 D5 · #7947).
pub const SIGNAL_UNCLAIMED_NOTIFY_AFTER_SECS: i64 = 15 * 60;

/// Inputs for [`decide_signal_assignee_inbox`] (#7947).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalAssigneeNotifyInput<'a> {
    pub severity: SignalSeverity,
    pub status: &'a str,
    pub claimed: bool,
    pub received_at: DateTime<Utc>,
    pub now: DateTime<Utc>,
}

/// Why a signal qualifies for an assignee inbox notification (ADR-0235 D5 · D9).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalAssigneeNotifyReason {
    Failed,
    Paused,
    UnclaimedTimeout,
}

/// Pure eligibility gate before [`notify_signal_assignee_inbox_in_tx`] (ADR-0235 D5 · #7947).
pub fn decide_signal_assignee_inbox(
    input: SignalAssigneeNotifyInput<'_>,
) -> Option<SignalAssigneeNotifyReason> {
    if input.severity == SignalSeverity::Info {
        return None;
    }
    match input.status {
        "failed" => Some(SignalAssigneeNotifyReason::Failed),
        "paused" => Some(SignalAssigneeNotifyReason::Paused),
        "received"
            if !input.claimed
                && input.now.signed_duration_since(input.received_at)
                    > Duration::seconds(SIGNAL_UNCLAIMED_NOTIFY_AFTER_SECS) =>
        {
            Some(SignalAssigneeNotifyReason::UnclaimedTimeout)
        }
        _ => None,
    }
}

/// Single shared inbox notification path for signals needing the assigned person's attention
/// (`paused` / `failed` / 15m unclaimed — ADR-0235 D1 · D5 · D9, #7786, shared with `wh-SG2 ②`).
///
/// Inserts at most one `inbox_item` row directly for the installation's active eligible assignee
/// (firing `inbox_item_guard_insert_trg` and `inbox_item_publish_created_trg` in the same tx,
/// without mutating the immutable signal `message` or bumping `read_state.mention_count`, and
/// without alerting the rest of the channel). Signals whose address severity is `info` stay
/// silent (0 inbox items). Replays are idempotent via `ON CONFLICT (member_id, message_id) DO NOTHING`.
pub async fn notify_signal_assignee_inbox_in_tx(
    conn: &mut PgConnection,
    ws: Uuid,
    addr: Uuid,
    ch: Uuid,
    msg: Uuid,
    seq: i64,
) -> Result<Option<Uuid>, DbError> {
    let now = sqlx::query_scalar("SELECT clock_timestamp()")
        .fetch_one(&mut *conn)
        .await?;
    notify_signal_assignee_inbox_as_of_in_tx(conn, ws, addr, ch, msg, seq, now).await
}

/// Same as [`notify_signal_assignee_inbox_in_tx`] evaluated against `now` (#7947 · ADR-0235 D2 · D4 · D5 · D9).
#[allow(clippy::too_many_arguments)]
pub async fn notify_signal_assignee_inbox_as_of_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    address_id: Uuid,
    channel_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
    now: DateTime<Utc>,
) -> Result<Option<Uuid>, DbError> {
    let q = "SELECT wi.assignee_member_id, wi.signal_severity, ss.status, ss.agent_member_id, wr.received_at \
               FROM webhook_installation wi \
               JOIN webhook_receipt wr \
                 ON wr.workspace_id = wi.workspace_id AND wr.installation_id = wi.id AND wr.message_id = $4 \
               JOIN signal_state ss \
                 ON ss.workspace_id = wi.workspace_id AND ss.message_id = wr.message_id \
              WHERE wi.id = $1 AND wi.workspace_id = $2 AND wi.channel_id = $3 AND wi.revoked_at IS NULL";
    type Row = (Option<Uuid>, String, String, Option<Uuid>, DateTime<Utc>);
    let row: Option<Row> = sqlx::query_as(q)
        .bind(address_id)
        .bind(workspace_id)
        .bind(channel_id)
        .bind(message_id)
        .fetch_optional(&mut *conn)
        .await?;
    let Some((Some(assignee_id), sev_raw, status, claimed_agent, received_at)) = row else {
        return Ok(None);
    };
    let Some(severity) = SignalSeverity::parse(&sev_raw) else {
        return Ok(None);
    };
    let input = SignalAssigneeNotifyInput {
        severity,
        status: &status,
        claimed: claimed_agent.is_some() || status != "received",
        received_at,
        now,
    };
    if decide_signal_assignee_inbox(input).is_none()
        || !channel_accepts_installation_by(conn, workspace_id, channel_id, assignee_id).await?
        || !human_eligible_for_webhook_channel(conn, workspace_id, channel_id, assignee_id).await?
    {
        return Ok(None);
    }
    let inserted = sqlx::query(
        "INSERT INTO inbox_item \
           (workspace_id, member_id, kind, reasons, channel_id, message_id, seq, \
            actor_member_id, created_at, read_at) \
         SELECT m.workspace_id, \
                $4, \
                'mention', \
                ARRAY['mention']::text[], \
                m.channel_id, \
                m.id, \
                m.seq, \
                m.author_member_id, \
                m.created_at, \
                CASE WHEN EXISTS ( \
                       SELECT 1 FROM read_state rs \
                        WHERE rs.workspace_id = m.workspace_id \
                          AND rs.channel_id = m.channel_id \
                          AND rs.member_id = $4 \
                          AND rs.last_read_seq >= m.seq \
                     ) \
                     THEN GREATEST(now(), m.created_at) END \
           FROM message m \
           JOIN channel c \
             ON c.workspace_id = m.workspace_id \
            AND c.id = m.channel_id \
            AND c.archived_at IS NULL \
            AND c.kind IN ('public', 'private') \
           JOIN membership ms \
             ON ms.workspace_id = m.workspace_id \
            AND ms.channel_id = m.channel_id \
            AND ms.member_id = $4 \
            AND ms.left_at IS NULL \
            AND ms.role <> 'guest'::membership_role \
           JOIN member rcpt \
             ON rcpt.workspace_id = m.workspace_id \
            AND rcpt.id = $4 \
            AND rcpt.kind = 'human'::member_kind \
            AND rcpt.status = 'active'::member_status \
            AND rcpt.deleted_at IS NULL \
          WHERE m.id = $1 \
            AND m.workspace_id = $2 \
            AND m.channel_id = $3 \
            AND m.seq = $5 \
            AND m.type IN ('text'::message_type, 'artifact'::message_type) \
            AND m.deleted_at IS NULL \
            AND m.author_member_id <> $4 \
            AND EXISTS ( \
              SELECT 1 FROM signal_state ss \
               WHERE ss.workspace_id = m.workspace_id \
                 AND ss.message_id = m.id \
                 AND (ss.status IN ('paused', 'failed') \
                      OR (ss.status = 'received' AND ss.agent_member_id IS NULL)) \
            ) \
            AND EXISTS ( \
              SELECT 1 FROM webhook_receipt wr \
               WHERE wr.workspace_id = m.workspace_id \
                 AND wr.installation_id = $6 \
                 AND wr.message_id = m.id \
            ) \
         ON CONFLICT (member_id, message_id) DO NOTHING",
    )
    .bind(message_id)
    .bind(workspace_id)
    .bind(channel_id)
    .bind(assignee_id)
    .bind(message_seq)
    .bind(address_id)
    .execute(&mut *conn)
    .await?;
    if inserted.rows_affected() == 0 {
        return Ok(None);
    }
    Ok(Some(assignee_id))
}

/// Mark a held signal `paused` and enqueue one inbox item for the address's assigned human
/// through [`notify_signal_assignee_inbox_in_tx`] (#7786 · ADR-0235 D5 · D9).
pub async fn record_signal_paused_with_inbox_in_tx(
    conn: &mut PgConnection,
    at: SignalAddress,
    signal_id: Uuid,
    message_id: Uuid,
    message_seq: i64,
) -> Result<Option<Uuid>, DbError> {
    upsert_signal_state_paused_in_tx(conn, at.workspace_id, signal_id, message_id).await?;
    notify_signal_assignee_inbox_in_tx(
        conn,
        at.workspace_id,
        at.address_id,
        at.channel_id,
        message_id,
        message_seq,
    )
    .await
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalDispatch {
    /// `paused` / `revoked`: the caller must not have posted (check the gate before posting).
    Reject,
    PostOnly(PostOnlyReason),
    HoldJob(SignalLimitHit),
    Blocked(SignalCheck),
    /// Every check passed: make exactly one run for the signal message, in this transaction.
    CreateRun {
        agent_member_id: Uuid,
        max_steps: i32,
    },
}

/// Where a signal arrived.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct SignalAddress {
    pub workspace_id: Uuid,
    pub address_id: Uuid,
    pub channel_id: Uuid,
}

const AGENT_IN_CHANNEL: &str = "\
SELECT a.max_run_steps, \
       COALESCE( \
         a.member_id IS NOT NULL \
         AND a.invocation_scope <> 'owner_only' \
         AND NOT a.uses_owner_key \
         AND NOT a.personal_agent \
         AND a.connector_owner_human_id IS NULL \
         AND a.personal_external_owner_id IS NULL \
         AND EXISTS (SELECT 1 FROM membership ms \
                      WHERE ms.workspace_id = c.workspace_id AND ms.channel_id = c.id \
                        AND ms.member_id = m.id AND ms.left_at IS NULL) \
         AND (COALESCE(a.config->>'execution_mode', '') <> 'hosted_dial_in' \
              OR EXISTS ( \
                   SELECT 1 FROM hosted_agent_connection hc \
                     JOIN token t ON t.workspace_id = hc.workspace_id \
                                 AND t.id = hc.active_token_id \
                    WHERE hc.workspace_id = m.workspace_id AND hc.agent_member_id = m.id \
                      AND hc.status = 'active' AND hc.proved_at IS NOT NULL \
                      AND t.kind = 'agent_bearer' \
                      AND t.credential_class IN ('hosted_active', 'hosted_oauth_access') \
                      AND t.revoked_at IS NULL \
                      AND (t.expires_at IS NULL OR t.expires_at > now()) \
                      AND t.hosted_connection_id = hc.id \
                      AND t.actor_member_id = hc.agent_member_id \
                      AND t.audience = '/v1/mcp/agent-port' \
                      AND c.id = ANY(hc.approved_channel_ids))), \
         false) AS in_channel \
  FROM channel c \
  LEFT JOIN member m \
    ON m.workspace_id = c.workspace_id AND m.id = $3 \
   AND m.kind = 'agent' AND m.status = 'active' AND m.deleted_at IS NULL \
  LEFT JOIN agent a ON a.workspace_id = m.workspace_id AND a.member_id = m.id \
 WHERE c.workspace_id = $1 AND c.id = $2 AND c.archived_at IS NULL \
   AND NOT EXISTS ( \
         SELECT 1 FROM channel_file_policy cfp \
          WHERE cfp.workspace_id = c.workspace_id \
            AND cfp.channel_id = c.id \
            AND cfp.is_confidential)";

async fn lock(conn: &mut PgConnection, key: String) -> Result<(), DbError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(key)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Decide, inside the receive transaction, whether this signal makes a run.
pub async fn decide_signal_job_in_tx(
    conn: &mut PgConnection,
    at: SignalAddress,
    state: &AddressGateState,
    remaining: RemainingChecks,
) -> Result<SignalDispatch, DbError> {
    decide_signal_job_for_delivery_in_tx(conn, at, state, remaining, None, None, false).await
}

/// Full delivery decision including loop breakers and live per-address `group_key` idle check
/// evaluated under the address advisory lock (ADR-0235 D4 · 불변식 8, #7742).
pub async fn decide_signal_job_for_delivery_in_tx(
    conn: &mut PgConnection,
    at: SignalAddress,
    state: &AddressGateState,
    remaining: RemainingChecks,
    group_key: Option<&str>,
    author_member_id: Option<Uuid>,
    self_reentry: bool,
) -> Result<SignalDispatch, DbError> {
    decide_signal_job_for_signal_in_tx(
        conn,
        at,
        state,
        remaining,
        group_key,
        author_member_id,
        self_reentry,
        false,
    )
    .await
}

/// Same as [`decide_signal_job_for_delivery_in_tx`] with server-owned `is_test` (#7754).
#[allow(clippy::too_many_arguments)]
pub async fn decide_signal_job_for_signal_in_tx(
    conn: &mut PgConnection,
    at: SignalAddress,
    state: &AddressGateState,
    remaining: RemainingChecks,
    group_key: Option<&str>,
    author_member_id: Option<Uuid>,
    self_reentry: bool,
    is_test: bool,
) -> Result<SignalDispatch, DbError> {
    match ingress_gate_for_signal(state, is_test) {
        IngressGate::Reject => return Ok(SignalDispatch::Reject),
        IngressGate::PostOnly => {
            let reason = if is_test {
                PostOnlyReason::TestSignal
            } else {
                post_only_reason(state).unwrap_or(PostOnlyReason::NoAssignedAgent)
            };
            return Ok(SignalDispatch::PostOnly(reason));
        }
        IngressGate::NextChecks => {}
    }
    let Some(agent) = state.assigned_agent_id else {
        return Ok(SignalDispatch::PostOnly(PostOnlyReason::NoAssignedAgent));
    };
    let ws = at.workspace_id;
    if let Some(author) = author_member_id {
        if author_is_agent_in_tx(conn, ws, author).await? {
            return Ok(SignalDispatch::Blocked(SignalCheck::LoopAgentAuthor));
        }
    }
    if self_reentry {
        return Ok(SignalDispatch::Blocked(SignalCheck::LoopOutboundReentry));
    }
    lock(conn, format!("signal-address:{ws}:{}", at.address_id)).await?;
    lock(conn, format!("signal-agent:{ws}:{agent}")).await?;
    let Some(limits) = load_installation_signal_limits(conn, ws, at.address_id).await? else {
        return Ok(SignalDispatch::Reject);
    };
    let counts = count_signal_runs(conn, ws, at.address_id, agent).await?;
    if let SignalLimitDecision::HoldJob(hit) = signal_run_limit_with(counts, limits) {
        return Ok(SignalDispatch::HoldJob(hit));
    }
    let row = sqlx::query(AGENT_IN_CHANNEL)
        .bind(ws)
        .bind(at.channel_id)
        .bind(agent)
        .fetch_optional(&mut *conn)
        .await?;
    let Some(row) = row else {
        return Ok(SignalDispatch::Blocked(SignalCheck::ChannelClosed));
    };
    let max_steps: Option<i32> = row.try_get("max_run_steps")?;
    let in_channel: bool = row.try_get("in_channel")?;
    let Some(max_steps) = max_steps.filter(|_| in_channel) else {
        return Ok(SignalDispatch::Blocked(SignalCheck::AgentNotInChannel));
    };
    let live_group_idle = match group_key {
        Some(key) => is_signal_group_idle_in_tx(conn, ws, at.address_id, key).await?,
        None => true,
    };
    let RemainingChecks {
        assignee_person_valid,
        execution_site_confirmed,
        switches_on,
        group_idle,
    } = remaining;
    let closed = [
        (assignee_person_valid, SignalCheck::AssigneePerson),
        (execution_site_confirmed, SignalCheck::ExecutionSite),
        (switches_on, SignalCheck::Switches),
        (group_idle && live_group_idle, SignalCheck::GroupRunning),
    ]
    .into_iter()
    .find(|(open, _)| !open);
    if let Some((_, check)) = closed {
        return Ok(SignalDispatch::Blocked(check));
    }
    Ok(SignalDispatch::CreateRun {
        agent_member_id: agent,
        max_steps,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ingress::{AutomationStage, IngressStatus};

    /// The reason is `Some` exactly when the gate posts only, in all 36 states, and names the
    /// gate's first closing condition.
    #[test]
    fn every_post_only_state_carries_one_reason() {
        let agent = Some(Uuid::nil());
        let mut seen = [0usize; 3];
        for ingress_status in [
            IngressStatus::Active,
            IngressStatus::Paused,
            IngressStatus::Revoked,
        ] {
            for automation_paused in [false, true] {
                for assigned_agent_id in [None, agent] {
                    for automation_stage in [
                        AutomationStage::NotifyOnly,
                        AutomationStage::OpenWork,
                        AutomationStage::PullRequest,
                    ] {
                        let state = AddressGateState {
                            ingress_status,
                            automation_paused,
                            assigned_agent_id,
                            automation_stage,
                        };
                        let reason = post_only_reason(&state);
                        assert_eq!(
                            reason.is_some(),
                            ingress_gate(&state) == IngressGate::PostOnly,
                            "{state:?}"
                        );
                        match reason {
                            Some(PostOnlyReason::AutomationPaused) => {
                                assert!(automation_paused, "{state:?}");
                                seen[0] += 1;
                            }
                            Some(PostOnlyReason::NoAssignedAgent) => {
                                assert!(!automation_paused && assigned_agent_id.is_none());
                                seen[1] += 1;
                            }
                            Some(PostOnlyReason::NotifyOnly) => {
                                assert!(!automation_paused && assigned_agent_id.is_some());
                                assert_eq!(automation_stage, AutomationStage::NotifyOnly);
                                seen[2] += 1;
                            }
                            Some(PostOnlyReason::TestSignal) => {
                                panic!("address state alone is never TestSignal");
                            }
                            None => {}
                        }
                    }
                }
            }
        }
        // Active only: paused 6, then no agent 3 (of the 6 unpaused), then notify-only 1.
        assert_eq!(seen, [6, 3, 1]);
    }

    #[test]
    fn self_outbound_reentry_catches_v1_v0_and_headers_but_allows_external() {
        let ws = Uuid::from_u128(1);
        let other_ws = Uuid::from_u128(2);
        let addr = Uuid::from_u128(3);
        let none = OutboundReentryHeaders::default();
        let v1_same_ws = serde_json::json!({"schema": "oort.event.v1", "workspace_id": ws});
        let v1_origin = serde_json::json!({
            "schema": "oort.event.v1", "workspace_id": other_ws,
            "origin": {"kind": "webhook", "address_id": addr}
        });
        let v0_same_ws = serde_json::json!({"schema": "momo.event.v0", "workspace_id": ws});
        let v1_other = serde_json::json!({"schema": "oort.event.v1", "workspace_id": other_ws});
        let external = serde_json::json!({"ticket": {"id": "T-1"}, "text": "alert"});
        assert!(is_self_outbound_reentry(
            ws,
            addr,
            None,
            &none,
            Some(&v1_same_ws)
        ));
        assert!(is_self_outbound_reentry(
            ws,
            addr,
            None,
            &none,
            Some(&v1_origin)
        ));
        assert!(is_self_outbound_reentry(
            ws,
            addr,
            None,
            &none,
            Some(&v0_same_ws)
        ));
        assert!(!is_self_outbound_reentry(
            ws,
            addr,
            None,
            &none,
            Some(&v1_other)
        ));
        assert!(!is_self_outbound_reentry(
            ws,
            addr,
            None,
            &none,
            Some(&external)
        ));
        let hdr = OutboundReentryHeaders {
            delivery_id: Some("42"),
            event_kind: Some("message.created"),
            signature: Some("v1=abcd"),
            instance_id: Some("inst-1"),
            delivery_matches_workspace: true,
        };
        assert!(is_self_outbound_reentry(
            ws,
            addr,
            Some("inst-1"),
            &hdr,
            Some(&external)
        ));
        let foreign_hdr = OutboundReentryHeaders {
            delivery_matches_workspace: false,
            instance_id: Some("inst-2"),
            ..hdr
        };
        assert!(!is_self_outbound_reentry(
            ws,
            addr,
            Some("inst-1"),
            &foreign_hdr,
            Some(&external)
        ));
    }

    #[test]
    fn execution_site_check_enforces_both_conditions_independently() {
        let both_required = ExecutionSiteRequirements {
            payload_leaves_server: true,
            tools_not_restricted_per_request: true,
        };
        assert!(!execution_site_check_passed(
            both_required,
            ExecutionSiteConfirmation {
                external_payload_confirmed: false,
                unrestricted_tools_confirmed: false,
            }
        ));
        assert!(!execution_site_check_passed(
            both_required,
            ExecutionSiteConfirmation {
                external_payload_confirmed: true,
                unrestricted_tools_confirmed: false,
            }
        ));
        assert!(!execution_site_check_passed(
            both_required,
            ExecutionSiteConfirmation {
                external_payload_confirmed: false,
                unrestricted_tools_confirmed: true,
            }
        ));
        assert!(execution_site_check_passed(
            both_required,
            ExecutionSiteConfirmation {
                external_payload_confirmed: true,
                unrestricted_tools_confirmed: true,
            }
        ));

        let tools_only = ExecutionSiteRequirements {
            payload_leaves_server: false,
            tools_not_restricted_per_request: true,
        };
        assert!(!execution_site_check_passed(
            tools_only,
            ExecutionSiteConfirmation {
                external_payload_confirmed: true,
                unrestricted_tools_confirmed: false,
            }
        ));
        assert!(execution_site_check_passed(
            tools_only,
            ExecutionSiteConfirmation {
                external_payload_confirmed: false,
                unrestricted_tools_confirmed: true,
            }
        ));

        let neither = ExecutionSiteRequirements {
            payload_leaves_server: false,
            tools_not_restricted_per_request: false,
        };
        assert!(execution_site_check_passed(
            neither,
            ExecutionSiteConfirmation::default()
        ));

        assert_eq!(
            execution_site_requirements_for_agent(false, "hosted_dial_in", "", false, false, false),
            both_required
        );
        assert_eq!(
            execution_site_requirements_for_agent(
                false,
                "",
                COHOSTED_HERMES_BASE_URL,
                false,
                false,
                false
            ),
            tools_only
        );
        assert_eq!(
            execution_site_requirements_for_agent(
                false,
                "",
                "http://127.0.0.1:9/v1",
                false,
                false,
                false
            ),
            neither
        );

        let a = Uuid::from_u128(1);
        let b = Uuid::from_u128(2);
        assert_eq!(
            stored_execution_site_confirmation(Some(a), Some(b), true, true),
            ExecutionSiteConfirmation::default()
        );
        assert_eq!(
            stored_execution_site_confirmation(Some(a), Some(a), true, false),
            ExecutionSiteConfirmation {
                external_payload_confirmed: true,
                unrestricted_tools_confirmed: false,
            }
        );
    }

    #[test]
    fn decide_signal_assignee_inbox_enforces_fifteen_minute_boundary_claim_and_severity() {
        use SignalAssigneeNotifyReason as R;
        let t0 = DateTime::from_timestamp(1_700_000_000, 0).expect("t0");
        let run = |severity, status, claimed, s, ns| {
            let now = t0 + Duration::seconds(s) + Duration::nanoseconds(ns);
            decide_signal_assignee_inbox(SignalAssigneeNotifyInput {
                severity,
                status,
                claimed,
                received_at: t0,
                now,
            })
        };
        let others = "triaging work_opened working pr_opened awaiting_merge resolved dismissed handed_off unknown";
        for sev in [SignalSeverity::Normal, SignalSeverity::Urgent] {
            for (s, ns) in [(-1, 0), (0, 0), (899, 0), (899, 999_999_999), (900, 0)] {
                assert_eq!(run(sev, "received", false, s, ns), None);
            }
            for (s, ns) in [(900, 1), (901, 0)] {
                assert_eq!(
                    run(sev, "received", false, s, ns),
                    Some(R::UnclaimedTimeout)
                );
                assert_eq!(run(sev, "received", true, s, ns), None);
            }
            for c in [false, true] {
                assert_eq!(run(sev, "failed", c, 1, 0), Some(R::Failed));
                assert_eq!(run(sev, "paused", c, 1, 0), Some(R::Paused));
                for st in others.split_whitespace() {
                    assert_eq!(run(sev, st, c, 1800, 0), None, "{st}");
                }
            }
        }
        for (st, c, s) in [
            ("received", false, 1800),
            ("failed", false, 1),
            ("failed", true, 1800),
            ("paused", false, 1),
        ] {
            assert_eq!(run(SignalSeverity::Info, st, c, s, 0), None);
        }
    }
}
