//! In-channel access request cards, approval/decline state machine, fallback
//! out-of-channel admin notifications, and execution-place-moved-outside
//! approver alerts (#7663 · 접2).
//!
//! Grounded in `docs/adr/0229-who-can-do-what.md` (Accepted 2026-12-03):
//! * R23: eligible non-guest human who can call the agent in this channel, or
//!   the agent executing an assigned run in this channel, raises one open card
//!   per `(agent, channel, requested_tier)`. A pending card never widens read
//!   scope. After a decline, the agent alone cannot re-propose the same
//!   `(agent, channel, requested_tier)` until a human explicitly requests it.
//! * R24: decided by this channel's admin or an in-channel workspace admin;
//!   falls back to an out-of-channel workspace admin ONLY when the channel has
//!   zero active in-channel approvers. An out-of-channel fallback decider
//!   never receives the channel name or any message body.
//! * Execution place change: if an agent with live channel read grants moves
//!   its execution place outside the oort server (`LocalMachine` or
//!   `ExternalConnection`), each live grant's approving admin receives one
//!   notification while `tier` and `approved_at` stay unchanged.
//! * D3 「처음 값은 꺼짐」: while `channel_access_layer_enabled` is off, new
//!   requests and approvals are refused while already-stored tiers stay intact.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use momo_wire::payload::BroadcastPayload;
use serde_json::{json, Value};
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::channel_read_grant::{ChannelReadGrantChannelKind, ChannelReadTier};
use crate::classification::{
    pending_guard_allows, resolve_execution_place, AgentExecutionPlace, PendingBlockedAction,
    RegistrationCallerRole,
};
use crate::mention::MentionCandidate;
use crate::teammate_call::TeammateRoute;

/// `message.props.source` of the in-channel access request card (R23 · R24).
pub const CHANNEL_ACCESS_REQUEST_CARD_SOURCE: &str = "server.channel_access_request.v1";

/// Audit action when an access request card is created (R23).
pub const AUDIT_CHANNEL_ACCESS_REQUEST_CREATED: &str = "channel.agent_access_request.created";
pub const AUDIT_CHANNEL_ACCESS_REQUEST_CREATED_SCHEMA: &str =
    "momo.channel.agent_access_request.v1";

/// Audit action when an authorized decider approves an access request card (R24).
pub const AUDIT_CHANNEL_ACCESS_REQUEST_APPROVED: &str = "channel.agent_access_request.approved";
/// Audit action when an authorized decider declines an access request card (R24).
pub const AUDIT_CHANNEL_ACCESS_REQUEST_DECLINED: &str = "channel.agent_access_request.declined";
pub const AUDIT_CHANNEL_ACCESS_REQUEST_DECISION_SCHEMA: &str =
    "momo.channel.agent_access_request_decision.v1";

/// Audit action when an agent with a live channel read grant moves its execution
/// place outside the server (ADR-0229 R24).
pub const AUDIT_CHANNEL_READ_GRANT_EXECUTION_MOVED_OUTSIDE: &str =
    "channel.agent_read_grant.execution_place_moved_outside";
pub const AUDIT_CHANNEL_READ_GRANT_EXECUTION_MOVED_OUTSIDE_SCHEMA: &str =
    "momo.channel.agent_read_grant.execution_place_moved_outside.v1";

/// Notification kind: a channel with zero in-channel approvers needs a workspace
/// admin fallback decision (zero channel name, zero message body).
pub const ACCESS_NOTIF_KIND_FALLBACK_DECISION: &str = "fallback_decision_needed";
/// Notification kind: an agent with a live channel read grant moved its execution
/// place outside the oort server (sent to the approving admin).
pub const ACCESS_NOTIF_KIND_EXECUTION_MOVED_OUTSIDE: &str = "execution_place_moved_outside";
/// Thin realtime event emitted on `user:read-state#<RECIPIENT>`.
/// Never carries channel names, channel IDs, or message bodies.
pub const CHANNEL_ACCESS_ADMIN_NOTIFIED_EVENT: &str = "channel.access_request.admin_notified";

/// Machine error codes for access request refusals.
pub const CODE_ACCESS_REQUEST_DECLINED_REQUIRES_HUMAN: &str =
    "access_request_declined_requires_human";
pub const CODE_ACCESS_REQUEST_ALREADY_DECIDED: &str = "access_request_already_decided";
pub const CODE_READ_TIER_ALREADY_SATISFIED: &str = "read_tier_already_satisfied";
pub const CODE_AGENT_NOT_IN_CHANNEL: &str = "agent_not_in_channel";
pub const CODE_AGENT_NOT_CALLABLE_IN_CHANNEL: &str = "agent_not_callable_in_channel";
pub const CODE_AGENT_RUN_REQUIRED: &str = "agent_run_required";

/// Closed requester kind stored in `agent_channel_access_request.requester_kind`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AccessRequestRequesterKind {
    Human,
    Agent,
}

impl AccessRequestRequesterKind {
    pub const ALL: [Self; 2] = [Self::Human, Self::Agent];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Human => "human",
            Self::Agent => "agent",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "human" => Some(Self::Human),
            "agent" => Some(Self::Agent),
            _ => None,
        }
    }
}

/// Closed status stored in `agent_channel_access_request.status`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AccessRequestStatus {
    Pending,
    Approved,
    Declined,
}

impl AccessRequestStatus {
    pub const ALL: [Self; 3] = [Self::Pending, Self::Approved, Self::Declined];

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Pending => "pending",
            Self::Approved => "approved",
            Self::Declined => "declined",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "pending" => Some(Self::Pending),
            "approved" => Some(Self::Approved),
            "declined" => Some(Self::Declined),
            _ => None,
        }
    }
}

/// R24 decider authority verdict for viewing or deciding a channel access request.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AccessRequestDecisionAuthority {
    /// Active channel admin or in-channel workspace admin.
    InChannelApprover,
    /// Out-of-channel workspace admin when the channel has zero active in-channel approvers.
    /// Responses and notifications MUST redact channel name, channel id, and message bodies.
    OutOfChannelFallback,
    /// Caller lacks authority (ordinary member, neighbor-channel admin, guest,
    /// non-admin owner, or out-of-channel workspace admin while an in-channel approver exists).
    Forbidden,
    /// Target is hidden (DM, or non-member of a private channel when fallback does not apply).
    NotFound,
}

/// Only wider tiers (`since_approved` ② and `history` ③) can be requested via
/// an access request card (`mention_thread` ① is already the default floor).
pub fn parse_requestable_read_tier(raw: &str) -> Option<ChannelReadTier> {
    match ChannelReadTier::parse(raw.trim())? {
        ChannelReadTier::MentionThread => None,
        tier @ (ChannelReadTier::SinceApproved | ChannelReadTier::History) => Some(tier),
    }
}

/// R24: Decide whether `actor` may view or decide a channel access request card.
///
/// * DMs are `NotFound`.
/// * Guests are always `Forbidden`, even with a stale channel admin role.
/// * Active members of this channel who hold either workspace admin (`owner`/`admin`)
///   or this channel's admin (`owner`/`admin`) role are `InChannelApprover`.
///   Ordinary members, non-admin owners, and admins of neighboring channels are `Forbidden`.
/// * Callers outside this channel are `OutOfChannelFallback` ONLY when they are a
///   workspace admin AND the channel has zero active in-channel approvers.
///   Otherwise private channels return `NotFound` (zero existence leak) and public
///   channels return `Forbidden`.
pub fn judge_access_request_decider(
    workspace_role: RegistrationCallerRole,
    channel_kind: ChannelReadGrantChannelKind,
    actor_channel_role: Option<RegistrationCallerRole>,
    channel_has_in_channel_approver: bool,
) -> AccessRequestDecisionAuthority {
    if channel_kind == ChannelReadGrantChannelKind::Dm {
        return AccessRequestDecisionAuthority::NotFound;
    }
    if workspace_role == RegistrationCallerRole::Guest {
        return AccessRequestDecisionAuthority::Forbidden;
    }
    if let Some(channel_role) = actor_channel_role {
        if workspace_role.is_admin() || channel_role.is_admin() {
            return AccessRequestDecisionAuthority::InChannelApprover;
        }
        return AccessRequestDecisionAuthority::Forbidden;
    }
    if workspace_role.is_admin() && !channel_has_in_channel_approver {
        return AccessRequestDecisionAuthority::OutOfChannelFallback;
    }
    match channel_kind {
        ChannelReadGrantChannelKind::Private => AccessRequestDecisionAuthority::NotFound,
        ChannelReadGrantChannelKind::Public => AccessRequestDecisionAuthority::Forbidden,
        ChannelReadGrantChannelKind::Dm => AccessRequestDecisionAuthority::NotFound,
    }
}

/// R23: After a request for `(agent, channel, requested_tier)` is declined,
/// the agent alone may not re-propose the same `(agent, channel, requested_tier)`
/// until a human explicitly requests it again.
///
/// Returns `true` when the caller is blocked by the post-decline cooldown.
pub const fn is_blocked_by_decline_cooldown(
    requester_kind: AccessRequestRequesterKind,
    latest_status: Option<AccessRequestStatus>,
) -> bool {
    matches!(
        (requester_kind, latest_status),
        (
            AccessRequestRequesterKind::Agent,
            Some(AccessRequestStatus::Declined)
        )
    )
}

/// R24: Notify approving admins ONLY when an agent moves its execution place
/// from inside the oort server (`SharedRunner` / `DedicatedRunner` / `SameServer`)
/// to outside the server (`LocalMachine` / `ExternalConnection`).
pub const fn should_notify_approver_on_execution_place_change(
    previous: AgentExecutionPlace,
    current: AgentExecutionPlace,
) -> bool {
    previous.is_inside_server() && current.is_outside_server()
}

/// R23: Judge whether an active non-guest human `caller_member_id` seated in
/// this channel is allowed to invoke `agent` in this channel (and therefore
/// allowed to explicitly request wider channel read access for `agent`).
///
/// Matches the mention/invocation gates in `agent_mentions.rs` so a member who
/// cannot call the agent in this channel is refused with zero side effects.
pub fn is_human_callable_agent_in_channel(
    agent: &MentionCandidate,
    caller_member_id: Uuid,
    teammate_route: Option<TeammateRoute>,
) -> bool {
    if !agent.is_channel_member || agent.paused {
        return false;
    }
    if let Some(connector) = agent.connector_owner.as_ref() {
        if connector.owner_member_id != caller_member_id {
            return false;
        }
    }
    if agent.personal_external.is_some() {
        match teammate_route {
            Some(TeammateRoute::Owner | TeammateRoute::Teammate | TeammateRoute::ConfirmFirst) => {}
            Some(TeammateRoute::Closed(_)) | None => return false,
        }
    }
    if let Some(scope) = agent.owner_only.as_ref() {
        if scope.owner_member_id != caller_member_id {
            return false;
        }
        if !pending_guard_allows(
            agent.classification_status,
            agent.classification,
            PendingBlockedAction::PersonalBilledExecution,
        ) {
            return false;
        }
    }
    let is_local_personal = agent
        .owner_only
        .as_ref()
        .is_some_and(|scope| scope.personal_agent);
    if agent.hosted_delivery_disabled
        && !is_local_personal
        && (agent.hosted_active_connection_id.is_none() || !agent.hosted_channel_approved)
    {
        return false;
    }
    true
}

pub(crate) fn sanitize_agent_label(agent_display_name: &str) -> String {
    let cleaned: String = agent_display_name
        .chars()
        .filter(|ch| !ch.is_control())
        .collect();
    let trimmed = cleaned.trim();
    if trimmed.is_empty() {
        "에이전트".to_string()
    } else {
        trimmed.chars().take(48).collect()
    }
}

/// Short summary line for an out-of-channel fallback workspace admin notification.
///
/// Structurally omits channel name, channel id, and message body (ADR-0229 R24).
pub fn fallback_decision_notice_line(agent_display_name: &str) -> String {
    let name = sanitize_agent_label(agent_display_name);
    format!("에이전트 「{name}」의 채널 접근 요청을 대신 결정해 주세요")
}

/// Short summary line for an approving admin when the agent moves its execution
/// place outside the server (ADR-0229 R24).
///
/// Structurally omits channel name, channel id, and message body.
pub fn execution_place_moved_outside_notice_line(agent_display_name: &str) -> String {
    let name = sanitize_agent_label(agent_display_name);
    format!("승인한 에이전트 「{name}」의 실행 자리가 서버 밖으로 바뀌었어요")
}

/// One persisted row of `agent_channel_access_request`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentChannelAccessRequest {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub requested_tier: ChannelReadTier,
    pub requester_kind: AccessRequestRequesterKind,
    pub requested_by_member_id: Uuid,
    pub run_id: Option<Uuid>,
    pub card_message_id: Option<Uuid>,
    pub status: AccessRequestStatus,
    pub decided_by_member_id: Option<Uuid>,
    pub decided_at: Option<DateTime<Utc>>,
    pub decided_at_ms: Option<i64>,
    pub approved_grant_id: Option<Uuid>,
    pub decided_as_fallback: bool,
    pub created_at: DateTime<Utc>,
    pub created_at_ms: i64,
}

/// Live six-field card facts for one `(channel_id, agent_member_id)` pair
/// (ADR-0229 R24: agent · owner · execution place · channel · tier · owner is channel member).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelAccessCardFacts {
    pub agent_member_id: Uuid,
    pub agent_display_name: String,
    pub agent_handle: String,
    pub owner_member_id: Option<Uuid>,
    pub owner_display_name: Option<String>,
    pub execution_place: AgentExecutionPlace,
    pub channel_id: Uuid,
    pub channel_name: String,
    pub owner_is_channel_member: bool,
}

/// One persisted row of `agent_channel_access_notification`.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ChannelAccessNotification {
    pub id: Uuid,
    pub workspace_id: Uuid,
    pub recipient_member_id: Uuid,
    pub kind: String,
    pub channel_id: Uuid,
    pub agent_member_id: Uuid,
    pub request_id: Option<Uuid>,
    pub grant_id: Option<Uuid>,
    pub requested_tier: Option<ChannelReadTier>,
    pub execution_place: Option<AgentExecutionPlace>,
    pub summary_line: String,
    pub created_at: DateTime<Utc>,
    pub created_at_ms: i64,
    pub read_at: Option<DateTime<Utc>>,
    pub read_at_ms: Option<i64>,
}

/// Thin realtime broadcast payload for `user:read-state#<RECIPIENT>`.
///
/// Structurally carries zero channel name, zero channel id, and zero message body.
pub fn channel_access_notification_realtime_payload(
    personal_channel: String,
    notice: &ChannelAccessNotification,
) -> Value {
    let data = json!({
        "event": CHANNEL_ACCESS_ADMIN_NOTIFIED_EVENT,
        "notificationId": notice.id,
        "kind": notice.kind,
        "agentMemberId": notice.agent_member_id,
        "requestId": notice.request_id,
        "grantId": notice.grant_id,
        "requestedTier": notice.requested_tier.map(ChannelReadTier::as_str),
        "executionPlace": notice.execution_place.map(AgentExecutionPlace::as_str),
        "summaryLine": notice.summary_line,
        "createdAtMs": notice.created_at_ms,
    });
    let envelope = BroadcastPayload {
        idempotency_key: Some(format!(
            "{personal_channel}:channel_access_admin_notice:{}",
            notice.id
        )),
        channel: personal_channel,
        data,
        version: None,
    };
    serde_json::to_value(envelope).expect("channel access admin notice broadcast serializes")
}

/// Build the `message.props` payload of the in-channel access request card.
///
/// Intentionally omits `owner_member_id` and `owner_display_name` from the
/// shared channel message so a guest sharing the channel only with the agent
/// never sees an out-of-channel owner's ID or display name in channel history
/// or realtime `message.new` frames (ADR-0229 아8 · 아9, #6521).
/// Authorized non-guest deciders load all six live card values via
/// `GET /v1/workspaces/{ws}/channel-access-requests/{request}` (ADR-0229 R24).
pub fn channel_access_request_card_props(
    request: &AgentChannelAccessRequest,
    facts: &ChannelAccessCardFacts,
) -> Value {
    json!({
        "source": CHANNEL_ACCESS_REQUEST_CARD_SOURCE,
        "access_request_id": request.id,
        "agent_member_id": facts.agent_member_id,
        "agent_display_name": facts.agent_display_name,
        "agent_handle": facts.agent_handle,
        "execution_place": facts.execution_place.as_str(),
        "channel_id": facts.channel_id,
        "channel_name": facts.channel_name,
        "requested_tier": request.requested_tier.as_str(),
        "owner_is_channel_member": facts.owner_is_channel_member,
        "requester_kind": request.requester_kind.as_str(),
        "requested_by_member_id": request.requested_by_member_id,
    })
}

// ---------------------------------------------------------------------------
// Tenant-scoped DB operations (RLS enforced, sqlx runtime queries)
// ---------------------------------------------------------------------------

fn decode_request_row(row: &sqlx::postgres::PgRow) -> Result<AgentChannelAccessRequest, DbError> {
    let tier_raw: String = row.try_get("requested_tier")?;
    let requested_tier = parse_requestable_read_tier(&tier_raw).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("invalid agent_channel_access_request.requested_tier '{tier_raw}'").into(),
        ))
    })?;
    let requester_kind_raw: String = row.try_get("requester_kind")?;
    let requester_kind =
        AccessRequestRequesterKind::parse(&requester_kind_raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!(
                    "invalid agent_channel_access_request.requester_kind '{requester_kind_raw}'"
                )
                .into(),
            ))
        })?;
    let status_raw: String = row.try_get("status")?;
    let status = AccessRequestStatus::parse(&status_raw).ok_or_else(|| {
        DbError::from(sqlx::Error::Decode(
            format!("invalid agent_channel_access_request.status '{status_raw}'").into(),
        ))
    })?;
    let decided_at: Option<DateTime<Utc>> = row.try_get("decided_at")?;
    let created_at: DateTime<Utc> = row.try_get("created_at")?;
    Ok(AgentChannelAccessRequest {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        requested_tier,
        requester_kind,
        requested_by_member_id: row.try_get("requested_by_member_id")?,
        run_id: row.try_get("run_id")?,
        card_message_id: row.try_get("card_message_id")?,
        status,
        decided_by_member_id: row.try_get("decided_by_member_id")?,
        decided_at_ms: decided_at.map(|ts| ts.timestamp_millis()),
        decided_at,
        approved_grant_id: row.try_get("approved_grant_id")?,
        decided_as_fallback: row.try_get("decided_as_fallback")?,
        created_at_ms: created_at.timestamp_millis(),
        created_at,
    })
}

fn parse_execution_place(raw: &str) -> Option<AgentExecutionPlace> {
    AgentExecutionPlace::ALL
        .into_iter()
        .find(|place| place.as_str() == raw)
}

pub(crate) fn decode_notification_row(
    row: &sqlx::postgres::PgRow,
) -> Result<ChannelAccessNotification, DbError> {
    let tier_raw: Option<String> = row.try_get("requested_tier")?;
    let requested_tier = match tier_raw.as_deref() {
        Some(raw) => Some(parse_requestable_read_tier(raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("invalid agent_channel_access_notification.requested_tier '{raw}'").into(),
            ))
        })?),
        None => None,
    };
    let place_raw: Option<String> = row.try_get("execution_place")?;
    let execution_place = match place_raw.as_deref() {
        Some(raw) => Some(parse_execution_place(raw).ok_or_else(|| {
            DbError::from(sqlx::Error::Decode(
                format!("invalid agent_channel_access_notification.execution_place '{raw}'").into(),
            ))
        })?),
        None => None,
    };
    let created_at: DateTime<Utc> = row.try_get("created_at")?;
    let read_at: Option<DateTime<Utc>> = row.try_get("read_at")?;
    Ok(ChannelAccessNotification {
        id: row.try_get("id")?,
        workspace_id: row.try_get("workspace_id")?,
        recipient_member_id: row.try_get("recipient_member_id")?,
        kind: row.try_get("kind")?,
        channel_id: row.try_get("channel_id")?,
        agent_member_id: row.try_get("agent_member_id")?,
        request_id: row.try_get("request_id")?,
        grant_id: row.try_get("grant_id")?,
        requested_tier,
        execution_place,
        summary_line: row.try_get("summary_line")?,
        created_at_ms: created_at.timestamp_millis(),
        created_at,
        read_at_ms: read_at.map(|ts| ts.timestamp_millis()),
        read_at,
    })
}

/// Resolve the current [`AgentExecutionPlace`] of an agent in `workspace_id`
/// using the exact same stored columns as `resolve_agent_axes` / `team_memory_grant`.
pub async fn load_agent_execution_place_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<AgentExecutionPlace>, DbError> {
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

    Ok(Some(resolve_execution_place(
        personal_agent,
        &execution_mode,
        &base_url,
        has_operator_env_pin,
        has_hosted_connection,
        is_card,
    )))
}

/// Load the six required card facts for `(channel_id, agent_member_id)` in `workspace_id`.
pub async fn load_channel_access_card_facts_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
) -> Result<Option<ChannelAccessCardFacts>, DbError> {
    let row = sqlx::query(
        "SELECT m.display_name AS agent_display_name, \
                m.handle AS agent_handle, \
                a.owner_human_id AS owner_member_id, \
                owner_m.display_name AS owner_display_name, \
                a.personal_agent, \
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
                ) AS is_card, \
                c.name AS channel_name, \
                ( \
                  a.owner_human_id IS NOT NULL \
                  AND EXISTS ( \
                    SELECT 1 FROM membership om \
                     WHERE om.workspace_id = c.workspace_id \
                       AND om.channel_id = c.id \
                       AND om.member_id = a.owner_human_id \
                       AND om.left_at IS NULL \
                  ) \
                ) AS owner_is_channel_member \
           FROM member m \
           JOIN agent a \
             ON a.workspace_id = m.workspace_id \
            AND a.member_id = m.id \
           JOIN channel c \
             ON c.workspace_id = m.workspace_id \
            AND c.id = $3 \
           LEFT JOIN member owner_m \
             ON owner_m.workspace_id = a.workspace_id \
            AND owner_m.id = a.owner_human_id \
          WHERE m.workspace_id = $1 \
            AND m.id = $2 \
            AND m.kind = 'agent'",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .bind(channel_id)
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
    let execution_place = resolve_execution_place(
        personal_agent,
        &execution_mode,
        &base_url,
        has_operator_env_pin,
        has_hosted_connection,
        is_card,
    );

    Ok(Some(ChannelAccessCardFacts {
        agent_member_id,
        agent_display_name: row.try_get("agent_display_name")?,
        agent_handle: row.try_get("agent_handle")?,
        owner_member_id: row.try_get("owner_member_id")?,
        owner_display_name: row.try_get("owner_display_name")?,
        execution_place,
        channel_id,
        channel_name: row.try_get("channel_name")?,
        owner_is_channel_member: row.try_get("owner_is_channel_member")?,
    }))
}

/// Serialize concurrent access-request creations for the same `(workspace, channel, agent, tier)`.
pub async fn lock_access_request_slot_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    requested_tier: ChannelReadTier,
) -> Result<(), DbError> {
    let key = format!(
        "access_req:{workspace_id}:{channel_id}:{agent_member_id}:{}",
        requested_tier.as_str()
    );
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 7663))")
        .bind(&key)
        .execute(&mut *conn)
        .await?;
    Ok(())
}

/// Find the most recent access request for `(workspace_id, channel_id, agent_member_id, requested_tier)`.
pub async fn find_latest_access_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    requested_tier: ChannelReadTier,
) -> Result<Option<AgentChannelAccessRequest>, DbError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, channel_id, agent_member_id, requested_tier, \
                requester_kind, requested_by_member_id, run_id, card_message_id, \
                status, decided_by_member_id, decided_at, approved_grant_id, \
                decided_as_fallback, created_at \
           FROM agent_channel_access_request \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND requested_tier = $4 \
          ORDER BY created_at DESC, id DESC \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(requested_tier.as_str())
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_request_row).transpose()
}

/// Find the currently open (`status = 'pending'`) request for `(workspace_id, channel_id, agent_member_id, requested_tier)`.
pub async fn find_pending_access_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    requested_tier: ChannelReadTier,
) -> Result<Option<AgentChannelAccessRequest>, DbError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, channel_id, agent_member_id, requested_tier, \
                requester_kind, requested_by_member_id, run_id, card_message_id, \
                status, decided_by_member_id, decided_at, approved_grant_id, \
                decided_as_fallback, created_at \
           FROM agent_channel_access_request \
          WHERE workspace_id = $1 \
            AND channel_id = $2 \
            AND agent_member_id = $3 \
            AND requested_tier = $4 \
            AND status = 'pending' \
          LIMIT 1",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(requested_tier.as_str())
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_request_row).transpose()
}

/// Insert a new pending `agent_channel_access_request` row.
#[allow(clippy::too_many_arguments)]
pub async fn insert_access_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    requested_tier: ChannelReadTier,
    requester_kind: AccessRequestRequesterKind,
    requested_by_member_id: Uuid,
    run_id: Option<Uuid>,
) -> Result<AgentChannelAccessRequest, DbError> {
    let row = sqlx::query(
        "INSERT INTO agent_channel_access_request \
           (workspace_id, channel_id, agent_member_id, requested_tier, \
            requester_kind, requested_by_member_id, run_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         RETURNING id, workspace_id, channel_id, agent_member_id, requested_tier, \
                   requester_kind, requested_by_member_id, run_id, card_message_id, \
                   status, decided_by_member_id, decided_at, approved_grant_id, \
                   decided_as_fallback, created_at",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(agent_member_id)
    .bind(requested_tier.as_str())
    .bind(requester_kind.as_str())
    .bind(requested_by_member_id)
    .bind(run_id)
    .fetch_one(&mut *conn)
    .await?;
    decode_request_row(&row)
}

/// Attach the posted in-channel card message ID once (immutable once set).
pub async fn attach_access_request_card_message_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request_id: Uuid,
    card_message_id: Uuid,
) -> Result<AgentChannelAccessRequest, DbError> {
    let row = sqlx::query(
        "UPDATE agent_channel_access_request \
            SET card_message_id = $3, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND card_message_id IS NULL \
         RETURNING id, workspace_id, channel_id, agent_member_id, requested_tier, \
                   requester_kind, requested_by_member_id, run_id, card_message_id, \
                   status, decided_by_member_id, decided_at, approved_grant_id, \
                   decided_as_fallback, created_at",
    )
    .bind(workspace_id)
    .bind(request_id)
    .bind(card_message_id)
    .fetch_one(&mut *conn)
    .await?;
    decode_request_row(&row)
}

/// Load (without locking) one `agent_channel_access_request` row by ID.
pub async fn load_access_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request_id: Uuid,
) -> Result<Option<AgentChannelAccessRequest>, DbError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, channel_id, agent_member_id, requested_tier, \
                requester_kind, requested_by_member_id, run_id, card_message_id, \
                status, decided_by_member_id, decided_at, approved_grant_id, \
                decided_as_fallback, created_at \
           FROM agent_channel_access_request \
          WHERE workspace_id = $1 \
            AND id = $2",
    )
    .bind(workspace_id)
    .bind(request_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_request_row).transpose()
}

/// Lock (`FOR UPDATE`) one `agent_channel_access_request` row by ID to serialize
/// concurrent approve/decline decisions.
pub async fn lock_access_request_for_update_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request_id: Uuid,
) -> Result<Option<AgentChannelAccessRequest>, DbError> {
    let row = sqlx::query(
        "SELECT id, workspace_id, channel_id, agent_member_id, requested_tier, \
                requester_kind, requested_by_member_id, run_id, card_message_id, \
                status, decided_by_member_id, decided_at, approved_grant_id, \
                decided_as_fallback, created_at \
           FROM agent_channel_access_request \
          WHERE workspace_id = $1 \
            AND id = $2 \
          FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(request_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_request_row).transpose()
}

/// Transition a locked `pending` access request to `approved` or `declined`.
/// Returns `Ok(None)` if the row was no longer `pending`.
#[allow(clippy::too_many_arguments)]
pub async fn settle_access_request_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    request_id: Uuid,
    status: AccessRequestStatus,
    decided_by_member_id: Uuid,
    decided_at: DateTime<Utc>,
    approved_grant_id: Option<Uuid>,
    decided_as_fallback: bool,
) -> Result<Option<AgentChannelAccessRequest>, DbError> {
    debug_assert_ne!(status, AccessRequestStatus::Pending);
    let row = sqlx::query(
        "UPDATE agent_channel_access_request \
            SET status = $3, \
                decided_by_member_id = $4, \
                decided_at = $5, \
                approved_grant_id = $6, \
                decided_as_fallback = $7, \
                updated_at = now() \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND status = 'pending' \
         RETURNING id, workspace_id, channel_id, agent_member_id, requested_tier, \
                   requester_kind, requested_by_member_id, run_id, card_message_id, \
                   status, decided_by_member_id, decided_at, approved_grant_id, \
                   decided_as_fallback, created_at",
    )
    .bind(workspace_id)
    .bind(request_id)
    .bind(status.as_str())
    .bind(decided_by_member_id)
    .bind(decided_at)
    .bind(approved_grant_id)
    .bind(decided_as_fallback)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref().map(decode_request_row).transpose()
}

/// Insert one fallback-decision notification per active human workspace admin
/// when a channel has zero active in-channel approvers (ADR-0229 R24).
///
/// The notification summary line and realtime payload carry ZERO channel name
/// and ZERO message body.
pub async fn notify_fallback_workspace_admins_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    channel_id: Uuid,
    agent_member_id: Uuid,
    agent_display_name: &str,
    request_id: Uuid,
    requested_tier: ChannelReadTier,
) -> Result<Vec<ChannelAccessNotification>, DbError> {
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

    let summary_line = fallback_decision_notice_line(agent_display_name);
    let dedup_key = format!("fallback:{request_id}");
    let mut inserted = Vec::new();
    for admin_id in admin_ids {
        let row = sqlx::query(
            "INSERT INTO agent_channel_access_notification \
               (workspace_id, recipient_member_id, kind, channel_id, agent_member_id, \
                request_id, grant_id, requested_tier, execution_place, dedup_key, summary_line) \
             VALUES ($1, $2, $3, $4, $5, $6, NULL, $7, NULL, $8, $9) \
             ON CONFLICT (workspace_id, recipient_member_id, kind, dedup_key) DO NOTHING \
             RETURNING id, workspace_id, recipient_member_id, kind, channel_id, \
                       agent_member_id, request_id, grant_id, requested_tier, \
                       execution_place, summary_line, created_at, read_at",
        )
        .bind(workspace_id)
        .bind(admin_id)
        .bind(ACCESS_NOTIF_KIND_FALLBACK_DECISION)
        .bind(channel_id)
        .bind(agent_member_id)
        .bind(request_id)
        .bind(requested_tier.as_str())
        .bind(&dedup_key)
        .bind(&summary_line)
        .fetch_optional(&mut *conn)
        .await?;
        if let Some(row) = row {
            inserted.push(decode_notification_row(&row)?);
        }
    }
    Ok(inserted)
}

/// Notify the approving admin of every live `agent_channel_read_grant` held by
/// `agent_member_id` when the agent's execution place moves from inside the
/// server to outside the server (ADR-0229 R24 · #7663).
///
/// **Invariant:** Never modifies `agent_channel_read_grant.tier` or
/// `agent_channel_read_grant.approved_at`. Each live grant's approving admin
/// (if still an active non-guest human in `workspace_id`) receives at most one
/// notification per `(grant_id, new_place, dedup_event_key)` plus one audit row.
pub async fn notify_approvers_on_execution_place_moved_outside_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    agent_member_id: Uuid,
    previous_place: AgentExecutionPlace,
    new_place: AgentExecutionPlace,
    dedup_event_key: &str,
) -> Result<Vec<ChannelAccessNotification>, DbError> {
    if !should_notify_approver_on_execution_place_change(previous_place, new_place) {
        return Ok(Vec::new());
    }

    let agent_name: Option<String> = sqlx::query_scalar(
        "SELECT display_name \
           FROM member \
          WHERE workspace_id = $1 \
            AND id = $2 \
            AND kind = 'agent' \
            AND deleted_at IS NULL",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(agent_display_name) = agent_name else {
        return Ok(Vec::new());
    };

    let grant_rows = sqlx::query(
        "SELECT g.id AS grant_id, \
                g.channel_id, \
                g.tier, \
                g.approved_by_member_id, \
                g.approved_at \
           FROM agent_channel_read_grant g \
           JOIN member approver \
             ON approver.workspace_id = g.workspace_id \
            AND approver.id = g.approved_by_member_id \
            AND approver.kind = 'human' \
            AND approver.status = 'active' \
            AND approver.deleted_at IS NULL \
           JOIN workspace_membership wm \
             ON wm.workspace_id = approver.workspace_id \
            AND wm.member_id = approver.id \
            AND wm.role <> 'guest' \
          WHERE g.workspace_id = $1 \
            AND g.agent_member_id = $2 \
            AND g.revoked_at IS NULL \
            AND g.approved_by_member_id IS NOT NULL \
          ORDER BY g.id",
    )
    .bind(workspace_id)
    .bind(agent_member_id)
    .fetch_all(&mut *conn)
    .await?;

    let summary_line = execution_place_moved_outside_notice_line(&agent_display_name);
    let mut inserted = Vec::new();
    for row in grant_rows {
        let grant_id: Uuid = row.try_get("grant_id")?;
        let channel_id: Uuid = row.try_get("channel_id")?;
        let tier: String = row.try_get("tier")?;
        let approver_id: Uuid = row.try_get("approved_by_member_id")?;
        let approved_at: DateTime<Utc> = row.try_get("approved_at")?;
        let dedup_key = format!(
            "exec_move:{grant_id}:{}:{dedup_event_key}",
            new_place.as_str()
        );

        let notif_row = sqlx::query(
            "INSERT INTO agent_channel_access_notification \
               (workspace_id, recipient_member_id, kind, channel_id, agent_member_id, \
                request_id, grant_id, requested_tier, execution_place, dedup_key, summary_line) \
             VALUES ($1, $2, $3, $4, $5, NULL, $6, NULL, $7, $8, $9) \
             ON CONFLICT (workspace_id, recipient_member_id, kind, dedup_key) DO NOTHING \
             RETURNING id, workspace_id, recipient_member_id, kind, channel_id, \
                       agent_member_id, request_id, grant_id, requested_tier, \
                       execution_place, summary_line, created_at, read_at",
        )
        .bind(workspace_id)
        .bind(approver_id)
        .bind(ACCESS_NOTIF_KIND_EXECUTION_MOVED_OUTSIDE)
        .bind(channel_id)
        .bind(agent_member_id)
        .bind(grant_id)
        .bind(new_place.as_str())
        .bind(&dedup_key)
        .bind(&summary_line)
        .fetch_optional(&mut *conn)
        .await?;

        if let Some(notif_row) = notif_row {
            let notice = decode_notification_row(&notif_row)?;
            momo_db::audit::write_audit(
                conn,
                &momo_db::audit::AuditEntry::new(
                    workspace_id,
                    AUDIT_CHANNEL_READ_GRANT_EXECUTION_MOVED_OUTSIDE,
                )
                .about(agent_member_id)
                .target("channel", channel_id)
                .with_schema(
                    AUDIT_CHANNEL_READ_GRANT_EXECUTION_MOVED_OUTSIDE_SCHEMA,
                    json!({
                        "grantId": grant_id,
                        "notificationId": notice.id,
                        "approverMemberId": approver_id,
                        "previousExecutionPlace": previous_place.as_str(),
                        "newExecutionPlace": new_place.as_str(),
                        "tier": tier,
                        "approvedAtMs": approved_at.timestamp_millis(),
                    }),
                ),
            )
            .await?;
            inserted.push(notice);
        }
    }

    Ok(inserted)
}

/// List distinct candidate `agent_member_id`s appearing in channel-access
/// notifications addressed to `recipient_member_id`, excluding
/// `fallback_decision_needed` rows when the viewer is not a workspace admin.
pub async fn list_channel_access_notification_agent_ids_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    recipient_member_id: Uuid,
    include_fallback: bool,
) -> Result<Vec<Uuid>, DbError> {
    sqlx::query_scalar(
        "SELECT DISTINCT agent_member_id \
           FROM agent_channel_access_notification \
          WHERE workspace_id = $1 \
            AND recipient_member_id = $2 \
            AND ($3 OR kind <> $4)",
    )
    .bind(workspace_id)
    .bind(recipient_member_id)
    .bind(include_fallback)
    .bind(ACCESS_NOTIF_KIND_FALLBACK_DECISION)
    .fetch_all(&mut *conn)
    .await
    .map_err(DbError::from)
}

/// List channel-access notifications belonging strictly to `recipient_member_id`,
/// filtered to `visible_agent_ids` and (when `include_fallback` is false)
/// excluding `fallback_decision_needed` before ordering and pagination.
pub async fn list_channel_access_notifications_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    recipient_member_id: Uuid,
    visible_agent_ids: &[Uuid],
    include_fallback: bool,
    limit: i64,
) -> Result<Vec<ChannelAccessNotification>, DbError> {
    if visible_agent_ids.is_empty() {
        return Ok(Vec::new());
    }
    let clamped = limit.clamp(1, 200);
    let rows = sqlx::query(
        "SELECT id, workspace_id, recipient_member_id, kind, channel_id, \
                agent_member_id, request_id, grant_id, requested_tier, \
                execution_place, summary_line, created_at, read_at \
           FROM agent_channel_access_notification \
          WHERE workspace_id = $1 \
            AND recipient_member_id = $2 \
            AND agent_member_id = ANY($3) \
            AND ($4 OR kind <> $5) \
          ORDER BY created_at DESC, id DESC \
          LIMIT $6",
    )
    .bind(workspace_id)
    .bind(recipient_member_id)
    .bind(visible_agent_ids)
    .bind(include_fallback)
    .bind(ACCESS_NOTIF_KIND_FALLBACK_DECISION)
    .bind(clamped)
    .fetch_all(&mut *conn)
    .await?;
    rows.iter().map(decode_notification_row).collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::classification::{AgentClassification, AgentClassificationStatus};
    use crate::provisioning::ModelSource;
    use crate::subscription::{ConnectorOwner, OwnerOnlyScope};
    use crate::teammate_call::{ClosedReason, PersonalExternal, TeammateCallValue};

    const OWNER: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0001);
    const TEAMMATE: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0002);
    const AGENT: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0003);
    const CONN: Uuid = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0004);

    fn base_candidate() -> MentionCandidate {
        MentionCandidate {
            member_id: AGENT,
            handle: "bot".to_string(),
            display_name: "Bot".to_string(),
            base_model: "gpt-4.1".to_string(),
            base_model_source: ModelSource::Agent,
            model_pref: None,
            effort_pref: None,
            system_prompt: None,
            tool_schema: json!({}),
            config: json!({}),
            max_run_steps: 20,
            enabled_tools: vec![],
            workspace_settings: json!({}),
            team_key_models: None,
            paused: false,
            hosted_delivery_disabled: false,
            hosted_active_connection_id: None,
            hosted_channel_approved: false,
            is_channel_member: true,
            owner_only: None,
            connector_owner: None,
            owner_member_id: Some(OWNER),
            owner_display_name: Some("Owner".to_string()),
            hosted_confirmed_by_owner: false,
            thread_reply_wake: true,
            aliases: vec![],
            classification: Some(AgentClassification::Team),
            classification_status: AgentClassificationStatus::Classified,
            personal_external: None,
            is_shared_runner_profile: false,
        }
    }

    #[test]
    fn parse_requestable_read_tier_only_accepts_widening_tiers() {
        assert_eq!(parse_requestable_read_tier("mention_thread"), None);
        assert_eq!(
            parse_requestable_read_tier("since_approved"),
            Some(ChannelReadTier::SinceApproved)
        );
        assert_eq!(
            parse_requestable_read_tier("history"),
            Some(ChannelReadTier::History)
        );
        assert_eq!(parse_requestable_read_tier("all"), None);
        assert_eq!(parse_requestable_read_tier(""), None);
    }

    #[test]
    fn decider_authority_enforces_in_channel_priority_and_out_of_channel_fallback() {
        use AccessRequestDecisionAuthority::*;
        use ChannelReadGrantChannelKind::*;
        use RegistrationCallerRole::*;

        // Positive 1: channel admin (member in workspace, admin/owner in channel).
        for ch_role in [Admin, Owner] {
            assert_eq!(
                judge_access_request_decider(Member, Public, Some(ch_role), true),
                InChannelApprover
            );
            assert_eq!(
                judge_access_request_decider(Member, Private, Some(ch_role), true),
                InChannelApprover
            );
        }

        // Positive 2: in-channel workspace admin.
        for ws_role in [Admin, Owner] {
            assert_eq!(
                judge_access_request_decider(ws_role, Public, Some(Member), true),
                InChannelApprover
            );
            assert_eq!(
                judge_access_request_decider(ws_role, Private, Some(Member), true),
                InChannelApprover
            );
        }

        // Out-of-channel workspace admin: refused when in-channel approver exists;
        // allowed as fallback ONLY when zero in-channel approvers exist.
        for ws_role in [Admin, Owner] {
            assert_eq!(
                judge_access_request_decider(ws_role, Public, None, true),
                Forbidden
            );
            assert_eq!(
                judge_access_request_decider(ws_role, Private, None, true),
                NotFound
            );
            assert_eq!(
                judge_access_request_decider(ws_role, Public, None, false),
                OutOfChannelFallback
            );
            assert_eq!(
                judge_access_request_decider(ws_role, Private, None, false),
                OutOfChannelFallback
            );
        }

        // Negative: ordinary member / neighbor-channel admin / non-admin owner.
        assert_eq!(
            judge_access_request_decider(Member, Public, Some(Member), true),
            Forbidden
        );
        assert_eq!(
            judge_access_request_decider(Member, Private, Some(Member), false),
            Forbidden
        );
        assert_eq!(
            judge_access_request_decider(Member, Public, None, false),
            Forbidden
        );
        assert_eq!(
            judge_access_request_decider(Member, Private, None, false),
            NotFound
        );

        // Negative: guest (even with stale channel admin role).
        assert_eq!(
            judge_access_request_decider(Guest, Public, Some(Admin), true),
            Forbidden
        );
        assert_eq!(
            judge_access_request_decider(Guest, Private, Some(Owner), true),
            Forbidden
        );

        // Negative: DM is always NotFound.
        assert_eq!(
            judge_access_request_decider(Owner, Dm, Some(Owner), true),
            NotFound
        );
    }

    #[test]
    fn decline_cooldown_blocks_agent_only_and_allows_human_re_request() {
        use AccessRequestRequesterKind::*;
        use AccessRequestStatus::*;

        assert!(is_blocked_by_decline_cooldown(Agent, Some(Declined)));
        assert!(!is_blocked_by_decline_cooldown(Human, Some(Declined)));
        assert!(!is_blocked_by_decline_cooldown(Agent, None));
        assert!(!is_blocked_by_decline_cooldown(Agent, Some(Approved)));
        assert!(!is_blocked_by_decline_cooldown(Agent, Some(Pending)));
    }

    #[test]
    fn execution_place_notification_fires_only_on_server_inside_to_outside_transition() {
        use AgentExecutionPlace::*;

        for prev in [SharedRunner, DedicatedRunner, SameServer] {
            for next in [LocalMachine, ExternalConnection] {
                assert!(
                    should_notify_approver_on_execution_place_change(prev, next),
                    "expected notify for {prev:?} -> {next:?}"
                );
            }
            for next in [SharedRunner, DedicatedRunner, SameServer] {
                assert!(
                    !should_notify_approver_on_execution_place_change(prev, next),
                    "expected no notify for inside -> inside {prev:?} -> {next:?}"
                );
            }
        }
        for prev in [LocalMachine, ExternalConnection] {
            for next in AgentExecutionPlace::ALL {
                assert!(
                    !should_notify_approver_on_execution_place_change(prev, next),
                    "expected no notify when already outside server: {prev:?} -> {next:?}"
                );
            }
        }
    }

    #[test]
    fn human_callability_refuses_unseated_paused_and_non_owner_personal_agents() {
        let team = base_candidate();
        assert!(is_human_callable_agent_in_channel(&team, TEAMMATE, None));

        let mut unseated = base_candidate();
        unseated.is_channel_member = false;
        assert!(!is_human_callable_agent_in_channel(
            &unseated, TEAMMATE, None
        ));

        let mut paused = base_candidate();
        paused.paused = true;
        assert!(!is_human_callable_agent_in_channel(&paused, TEAMMATE, None));

        let mut owner_only = base_candidate();
        owner_only.classification = Some(AgentClassification::Personal);
        owner_only.owner_only = Some(OwnerOnlyScope {
            owner_member_id: OWNER,
            owner_display_name: "Owner".to_string(),
            harness: crate::subscription::SubscriptionHarness::Codex,
            personal_agent: false,
            uses_owner_key: true,
            recently_seen: false,
            reconnectable: false,
        });
        assert!(is_human_callable_agent_in_channel(&owner_only, OWNER, None));
        assert!(!is_human_callable_agent_in_channel(
            &owner_only,
            TEAMMATE,
            None
        ));

        let mut connector = base_candidate();
        connector.connector_owner = Some(ConnectorOwner {
            owner_member_id: OWNER,
            owner_display_name: "Owner".to_string(),
            trial: None,
        });
        assert!(is_human_callable_agent_in_channel(&connector, OWNER, None));
        assert!(!is_human_callable_agent_in_channel(
            &connector, TEAMMATE, None
        ));

        let mut personal_ext = base_candidate();
        personal_ext.hosted_delivery_disabled = true;
        personal_ext.hosted_active_connection_id = Some(CONN);
        personal_ext.hosted_channel_approved = true;
        personal_ext.personal_external = Some(PersonalExternal {
            owner_member_id: OWNER,
            owner_display_name: "Owner".to_string(),
            owner_standing: true,
            channel_value: Some(TeammateCallValue::OwnerOnly),
        });
        assert!(is_human_callable_agent_in_channel(
            &personal_ext,
            OWNER,
            Some(TeammateRoute::Owner)
        ));
        assert!(!is_human_callable_agent_in_channel(
            &personal_ext,
            TEAMMATE,
            Some(TeammateRoute::Closed(ClosedReason::OwnerOnly))
        ));
        assert!(is_human_callable_agent_in_channel(
            &personal_ext,
            TEAMMATE,
            Some(TeammateRoute::Teammate)
        ));

        let mut hosted_unapproved = base_candidate();
        hosted_unapproved.hosted_delivery_disabled = true;
        hosted_unapproved.hosted_active_connection_id = Some(CONN);
        hosted_unapproved.hosted_channel_approved = false;
        assert!(!is_human_callable_agent_in_channel(
            &hosted_unapproved,
            TEAMMATE,
            None
        ));
    }

    #[test]
    fn notice_lines_strip_control_chars_and_never_contain_channel_or_body() {
        let fallback = fallback_decision_notice_line("  도우미\n\t봇  ");
        assert!(fallback.contains("도우미봇"));
        assert!(!fallback.contains('\n'));
        assert!(fallback.len() <= 512);

        let moved = execution_place_moved_outside_notice_line("   ");
        assert!(moved.contains("에이전트"));
        assert!(moved.len() <= 512);
    }

    #[test]
    fn card_props_omits_owner_identity_to_prevent_guest_leak() {
        let now = Utc::now();
        let ws = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0010);
        let ch = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0011);
        let req_id = Uuid::from_u128(0x7663_0000_0000_4000_8000_0000_0000_0012);
        let req = AgentChannelAccessRequest {
            id: req_id,
            workspace_id: ws,
            channel_id: ch,
            agent_member_id: AGENT,
            requested_tier: ChannelReadTier::History,
            requester_kind: AccessRequestRequesterKind::Human,
            requested_by_member_id: TEAMMATE,
            run_id: None,
            card_message_id: None,
            status: AccessRequestStatus::Pending,
            decided_by_member_id: None,
            decided_at: None,
            decided_at_ms: None,
            approved_grant_id: None,
            decided_as_fallback: false,
            created_at: now,
            created_at_ms: now.timestamp_millis(),
        };
        let facts = ChannelAccessCardFacts {
            agent_member_id: AGENT,
            agent_display_name: "Team Bot".to_string(),
            agent_handle: "teambot".to_string(),
            owner_member_id: Some(OWNER),
            owner_display_name: Some("Secret Out-Of-Channel Owner".to_string()),
            execution_place: AgentExecutionPlace::SharedRunner,
            channel_id: ch,
            channel_name: "guest-room".to_string(),
            owner_is_channel_member: false,
        };

        let props = channel_access_request_card_props(&req, &facts);
        assert_eq!(props["source"], json!(CHANNEL_ACCESS_REQUEST_CARD_SOURCE));
        assert_eq!(props["access_request_id"], json!(req_id));
        assert_eq!(props["owner_is_channel_member"], json!(false));
        assert!(props.get("owner_member_id").is_none());
        assert!(props.get("owner_display_name").is_none());
        let serialized = props.to_string();
        assert!(!serialized.contains(&OWNER.to_string()));
        assert!(!serialized.contains("Secret Out-Of-Channel Owner"));
    }
}
