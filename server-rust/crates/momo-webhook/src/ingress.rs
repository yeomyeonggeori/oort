//! Public-ingress lookups and the receipt ledger (#1265).
//!
//! These statements are the only database the inbound routes are allowed to
//! touch besides the shared message send path. There is **no** `INSERT INTO
//! message` here — a grep of this module (and the HTTP handler) must stay at 0.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::crypto;
use crate::raw_json::{RAW_JSON_MAX_DEPTH, RAW_JSON_MAX_KEY_CHARS};
use crate::signal_limits::AddressSignalLimits;
use crate::WebhookMode;

/// What a verified native, Slack-compatible, or raw-JSON installation needs to write.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct IngressTarget {
    pub installation_id: Uuid,
    pub channel_id: Uuid,
    pub author_member_id: Uuid,
    pub label: String,
    pub mode: WebhookMode,
    pub ingress_status: IngressStatus,
    pub automation_paused: bool,
    pub assigned_agent_id: Option<Uuid>,
    pub assignee_member_id: Option<Uuid>,
    pub signal_type: SignalType,
    pub signal_severity: SignalSeverity,
    pub group_key_path: Option<Vec<String>>,
    pub automation_stage: AutomationStage,
    pub max_runs_per_hour: i32,
    pub max_runs_per_day: i32,
    pub max_prs_per_day: i32,
    pub execution_site_confirmed_agent_id: Option<Uuid>,
    pub external_payload_confirmed: bool,
    pub unrestricted_tools_confirmed: bool,
    /// Native only. `None` on URL-token paths (`slack_compatible`, `raw_json`),
    /// where the URL token is the credential and there is no HMAC secret.
    pub secret_ref: Option<String>,
}

impl IngressTarget {
    /// Stored admin confirmations bound to the currently assigned agent (ADR-0235 D2 · #7761).
    pub fn execution_site_confirmation(&self) -> crate::signal_dispatch::ExecutionSiteConfirmation {
        crate::signal_dispatch::stored_execution_site_confirmation(
            self.assigned_agent_id,
            self.execution_site_confirmed_agent_id,
            self.external_payload_confirmed,
            self.unrestricted_tools_confirmed,
        )
    }

    /// Per-address run and PR limits loaded from `webhook_installation` (ADR-0235 D2 · D9 · #7786).
    pub fn signal_limits(&self) -> AddressSignalLimits {
        AddressSignalLimits {
            max_runs_per_hour: self.max_runs_per_hour,
            max_runs_per_day: self.max_runs_per_day,
            max_prs_per_day: self.max_prs_per_day,
        }
    }
}

/// A previously committed receipt. Duplicate deliveries return this instead of
/// sending a second message.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IngressReceipt {
    pub id: Uuid,
    pub message_id: Uuid,
    pub seq: i64,
}

/// Active native installation + currently valid key, or `None` when the
/// caller must see the same 404 as an unknown Slack token.
pub async fn load_native_ingress(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    key_id: Uuid,
) -> Result<Option<IngressTarget>, DbError> {
    load_native_ingress_at(conn, workspace_id, installation_id, key_id, None).await
}

/// [`load_native_ingress`] at `as_of` (or DB `now()` when `None`).
pub async fn load_native_ingress_at(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    key_id: Uuid,
    as_of: Option<DateTime<Utc>>,
) -> Result<Option<IngressTarget>, DbError> {
    let row = sqlx::query(
        "SELECT wi.channel_id, wi.author_member_id, wi.label, \
                wi.ingress_status, wi.automation_paused, \
                wi.assigned_agent_id, wi.assignee_member_id, wi.signal_type, wi.signal_severity, \
                wi.group_key_path, wi.automation_stage, \
                wi.max_runs_per_hour, wi.max_runs_per_day, wi.max_prs_per_day, \
                wi.execution_site_confirmed_agent_id, \
                (wi.external_payload_confirmed_at IS NOT NULL AND wi.external_payload_confirmed_by IS NOT NULL) AS external_payload_confirmed, \
                (wi.unrestricted_tools_confirmed_at IS NOT NULL AND wi.unrestricted_tools_confirmed_by IS NOT NULL) AS unrestricted_tools_confirmed, \
                wsk.secret_ref \
           FROM webhook_installation wi \
           JOIN webhook_secret_key wsk \
             ON wsk.workspace_id = wi.workspace_id \
            AND wsk.installation_id = wi.id \
          WHERE wi.id = $1 \
            AND wi.workspace_id = $2 \
            AND wi.mode = 'native' \
            AND wi.revoked_at IS NULL \
            AND wsk.id = $3 \
            AND wsk.mode = 'native' \
            AND wsk.revoked_at IS NULL \
            AND wsk.valid_from <= COALESCE($4, now()) \
            AND (wsk.valid_until IS NULL OR wsk.valid_until > COALESCE($4, now())) \
          FOR SHARE",
    )
    .bind(installation_id)
    .bind(workspace_id)
    .bind(key_id)
    .bind(as_of)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let ingress_status_raw: String = row.try_get("ingress_status")?;
    let signal_type_raw: String = row.try_get("signal_type")?;
    let signal_severity_raw: String = row.try_get("signal_severity")?;
    let automation_stage_raw: String = row.try_get("automation_stage")?;
    Ok(Some(IngressTarget {
        installation_id,
        channel_id: row.try_get("channel_id")?,
        author_member_id: row.try_get("author_member_id")?,
        label: row.try_get("label")?,
        mode: WebhookMode::Native,
        ingress_status: IngressStatus::parse(&ingress_status_raw).unwrap_or(IngressStatus::Revoked),
        automation_paused: row.try_get("automation_paused")?,
        assigned_agent_id: row.try_get("assigned_agent_id")?,
        assignee_member_id: row.try_get("assignee_member_id")?,
        signal_type: SignalType::parse(&signal_type_raw).unwrap_or(SignalType::Other),
        signal_severity: SignalSeverity::parse(&signal_severity_raw)
            .unwrap_or(SignalSeverity::Normal),
        group_key_path: row.try_get("group_key_path")?,
        automation_stage: AutomationStage::parse(&automation_stage_raw)
            .unwrap_or(AutomationStage::NotifyOnly),
        max_runs_per_hour: row.try_get("max_runs_per_hour")?,
        max_runs_per_day: row.try_get("max_runs_per_day")?,
        max_prs_per_day: row.try_get("max_prs_per_day")?,
        execution_site_confirmed_agent_id: row.try_get("execution_site_confirmed_agent_id")?,
        external_payload_confirmed: row.try_get("external_payload_confirmed")?,
        unrestricted_tools_confirmed: row.try_get("unrestricted_tools_confirmed")?,
        secret_ref: Some(row.try_get("secret_ref")?),
    }))
}

/// Active URL-token installation (`slack_compatible` or `raw_json`) whose stored
/// digest matches `token_hash`. Both URL-token dialects share `/hooks/{token}`
/// and the same 404 existence-hiding contract.
pub async fn load_url_token_ingress(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    token_hash: &str,
) -> Result<Option<IngressTarget>, DbError> {
    load_url_token_ingress_at(conn, workspace_id, token_hash, None).await
}

/// [`load_url_token_ingress`] at `as_of` (or DB `now()` when `None`).
pub async fn load_url_token_ingress_at(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    token_hash: &str,
    as_of: Option<DateTime<Utc>>,
) -> Result<Option<IngressTarget>, DbError> {
    let row = sqlx::query(
        "SELECT wi.id, wi.channel_id, wi.author_member_id, wi.label, wi.mode, \
                wi.ingress_status, wi.automation_paused, \
                wi.assigned_agent_id, wi.assignee_member_id, wi.signal_type, wi.signal_severity, \
                wi.group_key_path, wi.automation_stage, \
                wi.max_runs_per_hour, wi.max_runs_per_day, wi.max_prs_per_day, \
                wi.execution_site_confirmed_agent_id, \
                (wi.external_payload_confirmed_at IS NOT NULL AND wi.external_payload_confirmed_by IS NOT NULL) AS external_payload_confirmed, \
                (wi.unrestricted_tools_confirmed_at IS NOT NULL AND wi.unrestricted_tools_confirmed_by IS NOT NULL) AS unrestricted_tools_confirmed \
           FROM webhook_secret_key wsk \
           JOIN webhook_installation wi \
             ON wi.workspace_id = wsk.workspace_id \
            AND wi.id = wsk.installation_id \
          WHERE wsk.workspace_id = $1 \
            AND wsk.mode IN ('slack_compatible', 'raw_json') \
            AND wsk.token_hash = $2 \
            AND wsk.revoked_at IS NULL \
            AND wsk.valid_from <= COALESCE($3, now()) \
            AND (wsk.valid_until IS NULL OR wsk.valid_until > COALESCE($3, now())) \
            AND wi.mode = wsk.mode \
            AND wi.revoked_at IS NULL \
          FOR SHARE",
    )
    .bind(workspace_id)
    .bind(token_hash)
    .bind(as_of)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else {
        return Ok(None);
    };
    let mode_raw: String = row.try_get("mode")?;
    let Some(mode) = WebhookMode::parse(&mode_raw).filter(|m| m.is_url_token_mode()) else {
        return Ok(None);
    };
    let ingress_status_raw: String = row.try_get("ingress_status")?;
    let signal_type_raw: String = row.try_get("signal_type")?;
    let signal_severity_raw: String = row.try_get("signal_severity")?;
    let automation_stage_raw: String = row.try_get("automation_stage")?;
    Ok(Some(IngressTarget {
        installation_id: row.try_get("id")?,
        channel_id: row.try_get("channel_id")?,
        author_member_id: row.try_get("author_member_id")?,
        label: row.try_get("label")?,
        mode,
        ingress_status: IngressStatus::parse(&ingress_status_raw).unwrap_or(IngressStatus::Revoked),
        automation_paused: row.try_get("automation_paused")?,
        assigned_agent_id: row.try_get("assigned_agent_id")?,
        assignee_member_id: row.try_get("assignee_member_id")?,
        signal_type: SignalType::parse(&signal_type_raw).unwrap_or(SignalType::Other),
        signal_severity: SignalSeverity::parse(&signal_severity_raw)
            .unwrap_or(SignalSeverity::Normal),
        group_key_path: row.try_get("group_key_path")?,
        automation_stage: AutomationStage::parse(&automation_stage_raw)
            .unwrap_or(AutomationStage::NotifyOnly),
        max_runs_per_hour: row.try_get("max_runs_per_hour")?,
        max_runs_per_day: row.try_get("max_runs_per_day")?,
        max_prs_per_day: row.try_get("max_prs_per_day")?,
        execution_site_confirmed_agent_id: row.try_get("execution_site_confirmed_agent_id")?,
        external_payload_confirmed: row.try_get("external_payload_confirmed")?,
        unrestricted_tools_confirmed: row.try_get("unrestricted_tools_confirmed")?,
        secret_ref: None,
    }))
}

/// Active Slack-compatible installation whose stored digest matches `token_hash`.
pub async fn load_slack_ingress(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    token_hash: &str,
) -> Result<Option<IngressTarget>, DbError> {
    Ok(load_url_token_ingress(conn, workspace_id, token_hash)
        .await?
        .filter(|target| target.mode == WebhookMode::SlackCompatible))
}

/// Native replay lookup — `(workspace, installation, delivery_id)`.
pub async fn load_native_receipt(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    delivery_id: &str,
) -> Result<Option<IngressReceipt>, DbError> {
    let row = sqlx::query(
        "SELECT id, message_id, message_seq \
           FROM webhook_receipt \
          WHERE workspace_id = $1 \
            AND installation_id = $2 \
            AND mode = 'native' \
            AND delivery_id = $3",
    )
    .bind(workspace_id)
    .bind(installation_id)
    .bind(delivery_id)
    .fetch_optional(&mut *conn)
    .await?;
    decode_complete_receipt(row)
}

/// URL-token replay lookup (`slack_compatible` or `raw_json`) —
/// `(workspace, installation, mode, body hash, window)`.
pub async fn load_url_token_receipt(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    mode: WebhookMode,
    body_hash: &str,
    window_start: DateTime<Utc>,
) -> Result<Option<IngressReceipt>, DbError> {
    if !mode.is_url_token_mode() {
        return Ok(None);
    }
    let row = sqlx::query(
        "SELECT id, message_id, message_seq \
           FROM webhook_receipt \
          WHERE workspace_id = $1 \
            AND installation_id = $2 \
            AND mode = $3 \
            AND body_sha256 = $4 \
            AND dedupe_window_start = $5",
    )
    .bind(workspace_id)
    .bind(installation_id)
    .bind(mode.as_db_label())
    .bind(body_hash)
    .bind(window_start)
    .fetch_optional(&mut *conn)
    .await?;
    decode_complete_receipt(row)
}

/// Slack replay lookup — `(workspace, installation, body hash, window)`.
pub async fn load_slack_receipt(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    body_hash: &str,
    window_start: DateTime<Utc>,
) -> Result<Option<IngressReceipt>, DbError> {
    load_url_token_receipt(
        conn,
        workspace_id,
        installation_id,
        WebhookMode::SlackCompatible,
        body_hash,
        window_start,
    )
    .await
}

fn decode_complete_receipt(
    row: Option<sqlx::postgres::PgRow>,
) -> Result<Option<IngressReceipt>, DbError> {
    let Some(row) = row else {
        return Ok(None);
    };
    let message_id: Option<Uuid> = row.try_get("message_id")?;
    let seq: Option<i64> = row.try_get("message_seq")?;
    match (message_id, seq) {
        (Some(message_id), Some(seq)) => Ok(Some(IngressReceipt {
            id: row.try_get("id")?,
            message_id,
            seq,
        })),
        _ => Ok(None),
    }
}

/// Fields for one `webhook_receipt` insert.
pub struct NewReceipt<'a> {
    pub installation_id: Uuid,
    pub mode: WebhookMode,
    pub delivery_id: Option<&'a str>,
    pub body_hash: &'a str,
    pub dedupe_window_start: Option<DateTime<Utc>>,
    pub client_msg_id: Uuid,
}

/// Insert a receipt row. `None` means a concurrent insert won the unique index.
pub async fn insert_receipt(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    new: NewReceipt<'_>,
) -> Result<Option<Uuid>, DbError> {
    let id: Option<Uuid> = sqlx::query_scalar(
        "INSERT INTO webhook_receipt \
           (workspace_id, installation_id, mode, delivery_id, body_sha256, \
            dedupe_window_start, client_msg_id) \
         VALUES ($1, $2, $3, $4, $5, $6, $7) \
         ON CONFLICT DO NOTHING \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(new.installation_id)
    .bind(new.mode.as_db_label())
    .bind(new.delivery_id)
    .bind(new.body_hash)
    .bind(new.dedupe_window_start)
    .bind(new.client_msg_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(id)
}

/// Stamp the message the send path just created onto the receipt.
pub async fn attach_receipt_message(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    receipt_id: Uuid,
    message_id: Uuid,
    seq: i64,
) -> Result<(), DbError> {
    sqlx::query(
        "UPDATE webhook_receipt \
            SET message_id = $3, message_seq = $4 \
          WHERE id = $1 AND workspace_id = $2",
    )
    .bind(receipt_id)
    .bind(workspace_id)
    .bind(message_id)
    .bind(seq)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Server-only `message.props` key stamped on test signals (#7754, ADR-0115 증보 1 · ADR-0235 D10).
pub const WEBHOOK_TEST_PROPS_KEY: &str = "webhook_test";

/// Maximum rows returned by one receive-log read (newest first, ADR-0115 증보 1 · #7740).
pub const RECEIPT_LOG_LIMIT: i64 = 50;

/// Closed result codes stored in `webhook_ingress_log.outcome` (#7740 · #7754).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ReceiptOutcome {
    Accepted,
    Paused,
    BodyTooLarge,
    RateLimited,
    Duplicate,
    InvalidPayload,
    Test,
}

impl ReceiptOutcome {
    pub fn as_db_label(self) -> &'static str {
        match self {
            ReceiptOutcome::Accepted => "accepted",
            ReceiptOutcome::Paused => "paused",
            ReceiptOutcome::BodyTooLarge => "body_too_large",
            ReceiptOutcome::RateLimited => "rate_limited",
            ReceiptOutcome::Duplicate => "duplicate",
            ReceiptOutcome::InvalidPayload => "invalid_payload",
            ReceiptOutcome::Test => "test",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "accepted" => Some(ReceiptOutcome::Accepted),
            "paused" => Some(ReceiptOutcome::Paused),
            "body_too_large" => Some(ReceiptOutcome::BodyTooLarge),
            "rate_limited" => Some(ReceiptOutcome::RateLimited),
            "duplicate" => Some(ReceiptOutcome::Duplicate),
            "invalid_payload" => Some(ReceiptOutcome::InvalidPayload),
            "test" => Some(ReceiptOutcome::Test),
            _ => None,
        }
    }
}

/// Metadata-only insert payload for `webhook_ingress_log` (#7740).
/// Deliberately has no body, header, URL-token, or secret field.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct NewIngressLog {
    pub installation_id: Uuid,
    pub outcome: ReceiptOutcome,
    pub body_bytes: i32,
    pub redacted_count: i32,
    pub signal_id: Option<Uuid>,
}

/// One receive-log row (five fields only: time, outcome, size, redacted count, optional signal id).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct IngressLogRow {
    pub received_at: DateTime<Utc>,
    pub outcome: ReceiptOutcome,
    pub body_bytes: i32,
    pub redacted_count: i32,
    pub signal_id: Option<Uuid>,
}

/// Record one accepted or post-auth rejected ingress attempt in `webhook_ingress_log`.
pub async fn insert_ingress_log(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    entry: NewIngressLog,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO webhook_ingress_log \
           (workspace_id, installation_id, outcome, body_bytes, redacted_count, signal_id) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(workspace_id)
    .bind(entry.installation_id)
    .bind(entry.outcome.as_db_label())
    .bind(entry.body_bytes.max(0))
    .bind(entry.redacted_count.max(0))
    .bind(entry.signal_id)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// Read up to `limit` (clamped to `1..=50`) newest receive-log rows for one installation.
pub async fn list_ingress_logs(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    installation_id: Uuid,
    limit: i64,
) -> Result<Vec<IngressLogRow>, DbError> {
    let bounded = limit.clamp(1, RECEIPT_LOG_LIMIT);
    let rows = sqlx::query(
        "SELECT received_at, outcome, body_bytes, redacted_count, signal_id \
           FROM webhook_ingress_log \
          WHERE workspace_id = $1 \
            AND installation_id = $2 \
          ORDER BY received_at DESC, id DESC \
          LIMIT $3",
    )
    .bind(workspace_id)
    .bind(installation_id)
    .bind(bounded)
    .fetch_all(&mut *conn)
    .await?;
    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let raw_outcome: String = row.try_get("outcome")?;
        let outcome = ReceiptOutcome::parse(&raw_outcome).ok_or_else(|| {
            DbError::Sqlx(sqlx::Error::Decode(
                format!("unexpected webhook_ingress_log.outcome: {raw_outcome}").into(),
            ))
        })?;
        out.push(IngressLogRow {
            received_at: row.try_get("received_at")?,
            outcome,
            body_bytes: row.try_get("body_bytes")?,
            redacted_count: row.try_get("redacted_count")?,
            signal_id: row.try_get("signal_id")?,
        });
    }
    Ok(out)
}

/// Native HMAC secret for a stored reference, derived from the same master
/// the admin create/rotate path uses (`JWT_HMAC`).
pub fn native_hmac_secret(master_key: &str, secret_ref: &str) -> String {
    crypto::native_secret(master_key, secret_ref)
}

/// Receive state of an inbound address (`ingress_status`, ADR-0115 amendment 1,
/// ADR-0235 D2). `paused` can be turned back on; `revoked` cannot.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngressStatus {
    Active,
    Paused,
    Revoked,
}

impl IngressStatus {
    pub fn as_db_label(self) -> &'static str {
        match self {
            IngressStatus::Active => "active",
            IngressStatus::Paused => "paused",
            IngressStatus::Revoked => "revoked",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "active" => Some(IngressStatus::Active),
            "paused" => Some(IngressStatus::Paused),
            "revoked" => Some(IngressStatus::Revoked),
            _ => None,
        }
    }
}

/// Default signal category on an inbound address (ADR-0235 D1 · D2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalType {
    Feedback,
    Support,
    Alert,
    Other,
}

impl SignalType {
    pub fn as_db_label(self) -> &'static str {
        match self {
            SignalType::Feedback => "feedback",
            SignalType::Support => "support",
            SignalType::Alert => "alert",
            SignalType::Other => "other",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "feedback" => Some(SignalType::Feedback),
            "support" => Some(SignalType::Support),
            "alert" => Some(SignalType::Alert),
            "other" => Some(SignalType::Other),
            _ => None,
        }
    }
}

/// Default signal severity on an inbound address (ADR-0235 D1 · D2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SignalSeverity {
    Info,
    Normal,
    Urgent,
}

impl SignalSeverity {
    pub fn as_db_label(self) -> &'static str {
        match self {
            SignalSeverity::Info => "info",
            SignalSeverity::Normal => "normal",
            SignalSeverity::Urgent => "urgent",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "info" => Some(SignalSeverity::Info),
            "normal" => Some(SignalSeverity::Normal),
            "urgent" => Some(SignalSeverity::Urgent),
            _ => None,
        }
    }
}

/// How far an address may automate (ADR-0235 D2).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AutomationStage {
    NotifyOnly,
    OpenWork,
    PullRequest,
}

impl AutomationStage {
    pub fn as_db_label(self) -> &'static str {
        match self {
            AutomationStage::NotifyOnly => "notify_only",
            AutomationStage::OpenWork => "open_work",
            AutomationStage::PullRequest => "pull_request",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "notify_only" => Some(AutomationStage::NotifyOnly),
            "open_work" => Some(AutomationStage::OpenWork),
            "pull_request" => Some(AutomationStage::PullRequest),
            _ => None,
        }
    }

    pub fn rank(self) -> u8 {
        match self {
            AutomationStage::NotifyOnly => 0,
            AutomationStage::OpenWork => 1,
            AutomationStage::PullRequest => 2,
        }
    }
}

/// Default stage when omitted on save (ADR-0235 D2, #7729): no agent -> `notify_only`,
/// assigned agent -> `open_work` (PR stage requires a repository allowlist).
pub fn default_automation_stage(assigned_agent_id: Option<Uuid>) -> AutomationStage {
    if assigned_agent_id.is_some() {
        AutomationStage::OpenWork
    } else {
        AutomationStage::NotifyOnly
    }
}

/// Validate a signal group-key path using the exact bounds [`crate::raw_json::compute_signal_group_key`]
/// accepts (`1..=RAW_JSON_MAX_DEPTH` segments, each `1..=RAW_JSON_MAX_KEY_CHARS`, no control chars).
pub fn validated_group_key_path(raw: &[String]) -> Option<Vec<String>> {
    if raw.is_empty()
        || raw.len() > RAW_JSON_MAX_DEPTH
        || raw.iter().any(|k| {
            k.is_empty()
                || k.chars().count() > RAW_JSON_MAX_KEY_CHARS
                || k.chars().any(char::is_control)
        })
    {
        return None;
    }
    Some(raw.to_vec())
}

/// The address settings the receive gate reads, and nothing else. There is
/// deliberately no payload field: a delivery body never decides whether an
/// address receives or automates (ADR-0235 D1, invariant 1).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AddressGateState {
    pub ingress_status: IngressStatus,
    /// Automation stop (ADR-0235 D9): receiving and the channel post continue,
    /// only jobs stop. Independent from `ingress_status`.
    pub automation_paused: bool,
    pub assigned_agent_id: Option<Uuid>,
    pub automation_stage: AutomationStage,
}

/// What the receive path does with an authenticated delivery, from address
/// state alone. Runs after signature/token verification so an unauthenticated
/// caller never learns the state.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IngressGate {
    /// `paused` or `revoked`: 0 posts, 0 signals, 0 jobs.
    Reject,
    /// Accept and post; 0 job candidates.
    PostOnly,
    /// Accept and post, then run the remaining ADR-0235 D4 checks (channel,
    /// agent membership, assignee person, limits, switches). Not a permission
    /// to run anything by itself.
    NextChecks,
}

/// ADR-0235 D4 first cut: receive stop and automation stop are separate.
pub fn ingress_gate(state: &AddressGateState) -> IngressGate {
    let AddressGateState {
        ingress_status,
        automation_paused,
        assigned_agent_id,
        automation_stage,
    } = *state;
    match ingress_status {
        IngressStatus::Active => {}
        IngressStatus::Paused => return IngressGate::Reject,
        IngressStatus::Revoked => return IngressGate::Reject,
    }
    if automation_paused {
        return IngressGate::PostOnly;
    }
    if assigned_agent_id.is_none() {
        return IngressGate::PostOnly;
    }
    if automation_stage == AutomationStage::NotifyOnly {
        return IngressGate::PostOnly;
    }
    IngressGate::NextChecks
}

/// Receive gate with the server-owned test flag (#7754, ADR-0115 증보 1 · ADR-0235 D10).
/// Paused/revoked addresses still reject; active addresses collapse to `PostOnly` for tests.
pub fn ingress_gate_for_signal(state: &AddressGateState, is_test: bool) -> IngressGate {
    match ingress_gate(state) {
        IngressGate::Reject => IngressGate::Reject,
        _ if is_test => IngressGate::PostOnly,
        other => other,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const STATUSES: [IngressStatus; 3] = [
        IngressStatus::Active,
        IngressStatus::Paused,
        IngressStatus::Revoked,
    ];
    const STAGES: [AutomationStage; 3] = [
        AutomationStage::NotifyOnly,
        AutomationStage::OpenWork,
        AutomationStage::PullRequest,
    ];

    fn agent() -> Option<Uuid> {
        Some(Uuid::from_u128(0x7094))
    }

    fn gate(
        ingress_status: IngressStatus,
        automation_paused: bool,
        assigned_agent_id: Option<Uuid>,
        automation_stage: AutomationStage,
    ) -> IngressGate {
        // Exhaustive literal on purpose: adding an input field breaks this test.
        ingress_gate(&AddressGateState {
            ingress_status,
            automation_paused,
            assigned_agent_id,
            automation_stage,
        })
    }

    #[test]
    fn status_by_automation_table_of_six() {
        use IngressGate::{NextChecks, PostOnly, Reject};
        use IngressStatus::{Active, Paused, Revoked};
        let table = [
            (Active, false, NextChecks),
            (Active, true, PostOnly),
            (Paused, false, Reject),
            (Paused, true, Reject),
            (Revoked, false, Reject),
            (Revoked, true, Reject),
        ];
        for (status, paused, expected) in table {
            let got = gate(status, paused, agent(), AutomationStage::PullRequest);
            assert_eq!(got, expected, "{status:?} automation_paused={paused}");
        }
    }

    #[test]
    fn receive_stop_and_revoke_reject_whatever_else_is_set() {
        for status in [IngressStatus::Paused, IngressStatus::Revoked] {
            for paused in [false, true] {
                for assigned in [None, agent()] {
                    for stage in STAGES {
                        let got = gate(status, paused, assigned, stage);
                        assert_eq!(got, IngressGate::Reject, "{status:?} {paused} {stage:?}");
                    }
                }
            }
        }
    }

    #[test]
    fn active_address_without_agent_or_notify_only_posts_without_job() {
        for stage in STAGES {
            let got = gate(IngressStatus::Active, false, None, stage);
            assert_eq!(got, IngressGate::PostOnly, "no agent, {stage:?}");
        }
        let got = gate(
            IngressStatus::Active,
            false,
            agent(),
            AutomationStage::NotifyOnly,
        );
        assert_eq!(got, IngressGate::PostOnly);
        for stage in [AutomationStage::OpenWork, AutomationStage::PullRequest] {
            assert_eq!(
                gate(IngressStatus::Active, false, agent(), stage),
                IngressGate::NextChecks,
                "{stage:?}"
            );
        }
    }

    #[test]
    fn only_both_switches_on_reach_the_next_checks() {
        let mut next = 0;
        let mut rejected = 0;
        for status in STATUSES {
            for paused in [false, true] {
                for assigned in [None, agent()] {
                    for stage in STAGES {
                        match gate(status, paused, assigned, stage) {
                            IngressGate::NextChecks => next += 1,
                            IngressGate::Reject => rejected += 1,
                            IngressGate::PostOnly => {}
                        }
                    }
                }
            }
        }
        // 36 states: 24 reject (paused/revoked), 2 reach the next checks.
        assert_eq!((rejected, next), (24, 2));
    }

    #[test]
    fn the_gate_reads_address_state_only() {
        // A delivery body cannot be passed: the signature is pinned here.
        let pinned: fn(&AddressGateState) -> IngressGate = ingress_gate;
        let state = AddressGateState {
            ingress_status: IngressStatus::Active,
            automation_paused: true,
            assigned_agent_id: agent(),
            automation_stage: AutomationStage::PullRequest,
        };
        assert_eq!(pinned(&state), IngressGate::PostOnly);
    }

    #[test]
    fn signal_setting_parsers_defaults_and_group_key_path_bounds() {
        for (raw, expected) in [
            ("feedback", SignalType::Feedback),
            ("support", SignalType::Support),
            ("alert", SignalType::Alert),
            ("other", SignalType::Other),
        ] {
            assert_eq!(SignalType::parse(raw), Some(expected));
            assert_eq!(expected.as_db_label(), raw);
        }
        assert_eq!(SignalType::parse("bug"), None);

        for (raw, expected) in [
            ("info", SignalSeverity::Info),
            ("normal", SignalSeverity::Normal),
            ("urgent", SignalSeverity::Urgent),
        ] {
            assert_eq!(SignalSeverity::parse(raw), Some(expected));
            assert_eq!(expected.as_db_label(), raw);
        }
        assert_eq!(SignalSeverity::parse("critical"), None);

        for (raw, expected, rank) in [
            ("notify_only", AutomationStage::NotifyOnly, 0),
            ("open_work", AutomationStage::OpenWork, 1),
            ("pull_request", AutomationStage::PullRequest, 2),
        ] {
            assert_eq!(AutomationStage::parse(raw), Some(expected));
            assert_eq!(expected.as_db_label(), raw);
            assert_eq!(expected.rank(), rank);
        }
        assert_eq!(AutomationStage::parse("auto_merge"), None);
        assert_eq!(default_automation_stage(None), AutomationStage::NotifyOnly);
        assert_eq!(default_automation_stage(agent()), AutomationStage::OpenWork);

        assert_eq!(
            validated_group_key_path(&["ticket".into(), "id".into()]),
            Some(vec!["ticket".into(), "id".into()])
        );
        assert_eq!(validated_group_key_path(&[]), None);
        assert_eq!(validated_group_key_path(&[String::new()]), None);
        assert_eq!(validated_group_key_path(&["a\0b".into()]), None);
        assert_eq!(
            validated_group_key_path(&["x".repeat(RAW_JSON_MAX_KEY_CHARS + 1)]),
            None
        );
        assert_eq!(
            validated_group_key_path(&vec!["k".into(); RAW_JSON_MAX_DEPTH + 1]),
            None
        );
    }

    #[test]
    fn receipt_outcome_labels_and_limit_are_closed() {
        assert_eq!(RECEIPT_LOG_LIMIT, 50);
        for (raw, expected) in [
            ("accepted", ReceiptOutcome::Accepted),
            ("paused", ReceiptOutcome::Paused),
            ("body_too_large", ReceiptOutcome::BodyTooLarge),
            ("rate_limited", ReceiptOutcome::RateLimited),
            ("duplicate", ReceiptOutcome::Duplicate),
            ("invalid_payload", ReceiptOutcome::InvalidPayload),
            ("test", ReceiptOutcome::Test),
        ] {
            assert_eq!(ReceiptOutcome::parse(raw), Some(expected));
            assert_eq!(expected.as_db_label(), raw);
        }
        assert_eq!(ReceiptOutcome::parse("unauthorized"), None);
    }

    #[test]
    fn test_signal_gate_rejects_stopped_and_posts_only_even_on_pull_request() {
        let pr = AddressGateState {
            ingress_status: IngressStatus::Active,
            automation_paused: false,
            assigned_agent_id: agent(),
            automation_stage: AutomationStage::PullRequest,
        };
        assert_eq!(ingress_gate_for_signal(&pr, false), IngressGate::NextChecks);
        assert_eq!(ingress_gate_for_signal(&pr, true), IngressGate::PostOnly);
        for stopped in [IngressStatus::Paused, IngressStatus::Revoked] {
            let s = AddressGateState {
                ingress_status: stopped,
                ..pr
            };
            assert_eq!(ingress_gate_for_signal(&s, true), IngressGate::Reject);
        }
    }
}
