//! The operator's half of outbound delivery (#6746): which failures switch a
//! subscription off, signing-secret rotation with an overlap, the per-delivery
//! log a person reads, and the test `ping`.
//!
//! ## Three properties this module keeps by construction
//!
//! 1. **The delivery log carries no message text.** [`DeliveryAttempt`] has no
//!    field that could hold a body or a URL, and the table it writes has no
//!    column for one either — the same "no parameter to put it in" discipline as
//!    migration 063's `record_event_subscription_delivery`. A log that an admin
//!    reads must not become a second copy of a conversation.
//! 2. **A rotated secret is still answered once.** Rotation stores a new
//!    derivation *reference*; the secret is computed from the master key by the
//!    route for its one response and by the sender to sign, and is stored
//!    nowhere. The previous reference is kept only until the overlap ends, and
//!    [`load_previous_secret_ref`] stops returning it the moment Postgres's clock
//!    passes that point.
//! 3. **The failure rule is a pure function.** [`failure_decision`] is the whole
//!    policy (which failure counts, which one switches off at once); the SQL in
//!    [`register_failure`] only applies it.

use chrono::{DateTime, Utc};
use momo_db::DbError;
use sqlx::{PgConnection, Row};
use uuid::Uuid;

use crate::crypto::delivery_signature;
use crate::subscriptions::RegisteredFailure;

/// Event kind of the test delivery. It is never written by a trigger and never
/// fanned out: only `momo_outbox`'s single-subscription enqueue carries it.
pub const PING_EVENT_KIND: &str = "ping";
/// Rows the delivery log answers per request (newest first).
pub const DELIVERY_LOG_LIMIT: i64 = 50;
/// Test deliveries one subscription may be asked for per minute. Counted in
/// Postgres under the subscription's row lock, so every api replica shares it.
pub const TEST_SENDS_PER_MINUTE: i64 = 5;
/// Re-deliveries one subscription may have queued or retrying at once
/// (#6746 security review r1 M3). Counted from `outbox` under the
/// subscription's row lock, so every api replica shares it.
pub const REDELIVERIES_IN_FLIGHT_MAX: i64 = 5;
/// Re-deliveries one subscription may be asked for per minute (#6746 r1 M3).
/// Same counting as [`TEST_SENDS_PER_MINUTE`]: in Postgres, under the
/// subscription's row lock.
pub const REDELIVERIES_PER_MINUTE: i64 = 10;
/// `Retry-After` (seconds) on a re-delivery refused by either limit.
pub const REDELIVERY_RETRY_AFTER_SECONDS: u64 = 60;
/// Default consecutive failures (of any counted class) before the subscription
/// is switched off under [`DisableRule::ConsecutiveFailures`].
pub const DEFAULT_DISABLE_AFTER_FAILURES: i32 = 10;

/// `disabled_reason` when the destination is gone: an oort destination
/// answered 410, or Slack/Discord said the webhook no longer exists (#6751).
/// One word with [`crate::DISABLED_REASON_DESTINATION_GONE`], by construction.
pub const DISABLED_REASON_GONE: &str = crate::subscriptions::DISABLED_REASON_DESTINATION_GONE;
/// `disabled_reason` when counted failures reached the threshold.
pub const DISABLED_REASON_CONSECUTIVE: &str = "consecutive_failures";
/// `disabled_reason` of the legacy rule (5xx only). Kept verbatim: deployed
/// clients render it.
pub const DISABLED_REASON_LEGACY_5XX: &str = "server_5xx_threshold";

/// What kind of failure one attempt was. Derived by the sender from the
/// transport's answer; stored in the delivery log as a closed word.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureClass {
    /// HTTP 410 — the destination says it is gone for good.
    Gone,
    /// Any other 3xx/4xx answer (redirects are not followed).
    ClientError,
    /// HTTP 408, or no answer within the send budget.
    Timeout,
    /// The request failed before any answer (connect, TLS, reset).
    Connect,
    /// HTTP 5xx.
    ServerError,
    /// The address policy refused the destination at send time (it now
    /// resolves to a private address), or the stored URL no longer parses.
    Refused,
    /// HTTP 429 — the destination is asking us to slow down, not broken.
    RateLimited,
    /// Slack or Discord said the webhook itself no longer exists (#6751: Slack
    /// `404`/`410`/`no_service` family, Discord `404`). Stored as `gone` like
    /// [`FailureClass::Gone`]; kept apart only because it switches off under
    /// both rules — the legacy rule already did so before #6746.
    ProviderGone,
    /// Slack or Discord answered a refusal that is not "gone" (#6751: Slack
    /// `403 action_prohibited` · `400 invalid_payload`, Discord `401`/`403`).
    /// That delivery ends without a retry and the subscription stays on under
    /// both rules — #6751's landed contract. Stored as `client_error`.
    ProviderRejected,
}

impl FailureClass {
    pub fn as_str(self) -> &'static str {
        match self {
            FailureClass::Gone => "gone",
            FailureClass::ClientError => "client_error",
            FailureClass::Timeout => "timeout",
            FailureClass::Connect => "connect",
            FailureClass::ServerError => "server_error",
            FailureClass::Refused => "refused",
            FailureClass::RateLimited => "rate_limited",
            FailureClass::ProviderGone => "gone",
            FailureClass::ProviderRejected => "client_error",
        }
    }
}

/// Which failures switch a subscription off.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisableRule {
    /// #6746: 410 switches off at once; every other failure except 429 and a
    /// Slack/Discord refusal (#6751, [`FailureClass::ProviderRejected`]) counts,
    /// and the count reaching the threshold switches off. One success resets.
    ConsecutiveFailures,
    /// The rule before #6746: only 5xx counts. Kept selectable so the change can
    /// be rolled back by configuration.
    LegacyServer5xx,
}

impl DisableRule {
    pub fn parse(raw: &str) -> Option<DisableRule> {
        match raw.trim() {
            "consecutive_failures" => Some(DisableRule::ConsecutiveFailures),
            "legacy_5xx" => Some(DisableRule::LegacyServer5xx),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            DisableRule::ConsecutiveFailures => "consecutive_failures",
            DisableRule::LegacyServer5xx => "legacy_5xx",
        }
    }
}

/// What one failed attempt does to the subscription's ledger.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum FailureDecision {
    /// Leave the ledger alone.
    Ignore,
    /// Add one to the consecutive count (switching off at the threshold).
    Count,
    /// Switch the subscription off now.
    DisableNow,
}

/// The whole failure policy, as a table.
pub fn failure_decision(rule: DisableRule, class: FailureClass) -> FailureDecision {
    match rule {
        DisableRule::ConsecutiveFailures => match class {
            FailureClass::Gone => FailureDecision::DisableNow,
            FailureClass::ProviderGone => FailureDecision::DisableNow,
            FailureClass::RateLimited => FailureDecision::Ignore,
            FailureClass::ProviderRejected => FailureDecision::Ignore,
            FailureClass::ClientError
            | FailureClass::Timeout
            | FailureClass::Connect
            | FailureClass::ServerError
            | FailureClass::Refused => FailureDecision::Count,
        },
        DisableRule::LegacyServer5xx => match class {
            FailureClass::ServerError => FailureDecision::Count,
            FailureClass::ProviderGone => FailureDecision::DisableNow,
            _ => FailureDecision::Ignore,
        },
    }
}

/// Count one failed attempt against the subscription and switch it off when
/// the rule says so, writing an `event_subscription.auto_disabled` audit row
/// that names the reason.
///
/// Takes `FOR UPDATE` on the subscription row, like the 5xx-only ledger it
/// generalises, and is meant to run inside the caller's settlement transaction
/// so "switched off" and "this row was failed" commit as one fact. With
/// [`FailureDecision::Ignore`] nothing is written and the current count is
/// reported.
///
/// This is the only writer of `event_subscription.auto_disabled` for delivery
/// failures: the 5xx threshold, the consecutive-failure threshold and a gone
/// destination (an oort 410, or Slack's/Discord's gone answer — #6751) all
/// switch off here, so one failed attempt writes at most one such line.
/// `provider_code` is Slack's or Discord's own word for a gone endpoint.
///
/// A gone destination is not one more failure in a row (#6951): switching off
/// for it leaves `delivery_failure_count` (and the audit line's
/// `failure_count`) at the count the earlier failures left — the same as the
/// gone path before the ledgers were merged. Only [`FailureDecision::Count`]
/// adds one.
#[allow(clippy::too_many_arguments)]
pub async fn register_failure(
    conn: &mut PgConnection,
    subscription_id: Uuid,
    class: FailureClass,
    http_status: Option<i32>,
    provider_code: Option<&str>,
    outbox_id: i64,
    rule: DisableRule,
    disable_after: i32,
) -> Result<RegisteredFailure, DbError> {
    let current = sqlx::query(
        "SELECT workspace_id, format, url_masked, delivery_failure_count, enabled \
           FROM event_subscription WHERE id = $1 FOR UPDATE",
    )
    .bind(subscription_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(current) = current else {
        return Ok(RegisteredFailure::Missing);
    };
    let workspace_id: Uuid = current.try_get("workspace_id").map_err(DbError::from)?;
    let format: String = current.try_get("format").map_err(DbError::from)?;
    // The masked destination (host + last four, #6751) — set only for the
    // sealed formats; an oort subscription has none, so its line names no
    // destination at all.
    let url_masked: Option<String> = current.try_get("url_masked").map_err(DbError::from)?;
    let failure_count: i32 = current
        .try_get("delivery_failure_count")
        .map_err(DbError::from)?;
    let enabled: bool = current.try_get("enabled").map_err(DbError::from)?;
    if !enabled {
        return Ok(RegisteredFailure::Disabled);
    }

    let decision = failure_decision(rule, class);
    if decision == FailureDecision::Ignore {
        return Ok(RegisteredFailure::Counted { failure_count });
    }
    let next = match decision {
        FailureDecision::DisableNow => failure_count,
        _ => failure_count.saturating_add(1),
    };
    let reason = match (decision, rule) {
        (FailureDecision::DisableNow, _) => Some(DISABLED_REASON_GONE),
        (_, _) if next >= disable_after.max(1) => Some(match rule {
            DisableRule::ConsecutiveFailures => DISABLED_REASON_CONSECUTIVE,
            DisableRule::LegacyServer5xx => DISABLED_REASON_LEGACY_5XX,
        }),
        _ => None,
    };

    if let Some(reason) = reason {
        sqlx::query(
            "UPDATE event_subscription \
                SET enabled = false, \
                    delivery_failure_count = $2, \
                    disabled_at = clock_timestamp(), \
                    disabled_reason = $3, \
                    updated_at = clock_timestamp() \
              WHERE id = $1",
        )
        .bind(subscription_id)
        .bind(next)
        .bind(reason)
        .execute(&mut *conn)
        .await?;
        // No actor: oort, not a person, turned the destination off. The detail
        // names why — never the URL and never a body; a sealed destination
        // appears only as its masked form.
        let mut detail = serde_json::json!({
            "failure_count": next,
            "last_status": http_status,
            "outbox_id": outbox_id,
            "reason": reason,
            "failure_class": class.as_str(),
            "format": format,
        });
        if let Some(code) = provider_code {
            detail["provider_code"] = serde_json::Value::String(code.to_string());
        }
        if let Some(masked) = url_masked {
            detail["url_masked"] = serde_json::Value::String(masked);
        }
        let entry =
            momo_db::audit::AuditEntry::new(workspace_id, "event_subscription.auto_disabled")
                .target("event_subscription", subscription_id)
                .with_schema("momo.event_subscription.auto_disabled.v1", detail);
        momo_db::audit::write_audit(conn, &entry).await?;
        return Ok(RegisteredFailure::AutoDisabled {
            failure_count: next,
            reason,
        });
    }

    sqlx::query(
        "UPDATE event_subscription \
            SET delivery_failure_count = $2, updated_at = clock_timestamp() \
          WHERE id = $1",
    )
    .bind(subscription_id)
    .bind(next)
    .execute(&mut *conn)
    .await?;
    Ok(RegisteredFailure::Counted {
        failure_count: next,
    })
}

// ---------------------------------------------------------------------------
// signing-secret rotation
// ---------------------------------------------------------------------------

/// The `X-Momo-Signature` value for a body: one `v1=<hex>` per secret, current
/// first, joined by `,`. With one secret this is exactly the pre-#6746 header
/// (`v1=<hex>`), so a subscription outside an overlap sees no change at all.
pub fn signature_header(secrets: &[&str], timestamp: &str, body: &[u8]) -> String {
    secrets
        .iter()
        .map(|secret| format!("v1={}", delivery_signature(secret, timestamp, body)))
        .collect::<Vec<_>>()
        .join(",")
}

/// Result of a rotation: the subscription id and when the previous secret's
/// overlap ends (`None` when the caller asked for no overlap).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RotatedSubscription {
    pub id: Uuid,
    pub previous_secret_expires_at: Option<DateTime<Utc>>,
}

/// Replace the subscription's derivation reference with `new_secret_ref`,
/// keeping the old one as `previous_secret_ref` for `overlap_seconds` (0 = cut
/// the old one off now). A rotation inside an earlier overlap drops the older
/// reference: at most two secrets ever sign one request. `None` = no such
/// subscription in this workspace.
pub async fn rotate_subscription_secret(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    new_secret_ref: &str,
    overlap_seconds: i64,
    actor_member_id: Uuid,
) -> Result<Option<RotatedSubscription>, DbError> {
    let row = sqlx::query(
        "UPDATE event_subscription \
            SET previous_secret_ref = CASE WHEN $4 > 0 THEN secret_ref END, \
                previous_secret_expires_at = CASE WHEN $4 > 0 \
                  THEN clock_timestamp() + make_interval(secs => $4) END, \
                secret_ref = $3, \
                updated_by = $5, \
                updated_at = clock_timestamp() \
          WHERE workspace_id = $1 AND id = $2 \
        RETURNING id, previous_secret_expires_at",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(new_secret_ref)
    .bind(overlap_seconds.max(0) as f64)
    .bind(actor_member_id)
    .fetch_optional(&mut *conn)
    .await?;
    let Some(row) = row else { return Ok(None) };
    Ok(Some(RotatedSubscription {
        id: row.try_get("id").map_err(DbError::from)?,
        previous_secret_expires_at: row
            .try_get("previous_secret_expires_at")
            .map_err(DbError::from)?,
    }))
}

/// The previous derivation reference, **only while its overlap is open** by
/// Postgres's clock. The sender signs with it as a second signature; after the
/// overlap this is `None` and the old signature stops being sent.
pub async fn load_previous_secret_ref(
    conn: &mut PgConnection,
    subscription_id: Uuid,
) -> Result<Option<String>, DbError> {
    let value: Option<Option<String>> = sqlx::query_scalar(
        "SELECT previous_secret_ref FROM event_subscription \
          WHERE id = $1 \
            AND previous_secret_ref IS NOT NULL \
            AND previous_secret_expires_at > now()",
    )
    .bind(subscription_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(value.flatten())
}

// ---------------------------------------------------------------------------
// the delivery log
// ---------------------------------------------------------------------------

/// Where one delivery stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DeliveryOutcome {
    /// Queued, not yet attempted.
    Pending,
    Delivered,
    /// Failed this attempt; queued again with a backoff.
    Retrying,
    Failed,
    /// Settled without sending (subscription gone or off).
    Skipped,
}

impl DeliveryOutcome {
    pub fn as_str(self) -> &'static str {
        match self {
            DeliveryOutcome::Pending => "pending",
            DeliveryOutcome::Delivered => "delivered",
            DeliveryOutcome::Retrying => "retrying",
            DeliveryOutcome::Failed => "failed",
            DeliveryOutcome::Skipped => "skipped",
        }
    }

    fn finished(self) -> bool {
        matches!(
            self,
            DeliveryOutcome::Delivered | DeliveryOutcome::Failed | DeliveryOutcome::Skipped
        )
    }
}

/// One line of the delivery log. **No body, no URL, no secret** — there is no
/// field for any of them (module header, property 1).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryAttempt<'a> {
    /// The delivery id (`outbox.id`, sent as `X-Momo-Delivery`).
    pub outbox_id: i64,
    pub workspace_id: Uuid,
    pub subscription_id: Uuid,
    pub event_kind: &'a str,
    pub event_id: Option<Uuid>,
    pub redelivery_of: Option<i64>,
    pub is_test: bool,
    pub outcome: DeliveryOutcome,
    pub attempts: i32,
    pub http_status: Option<i32>,
    pub duration_ms: Option<i32>,
    pub failure_class: Option<FailureClass>,
}

/// Write (or advance) one delivery's log line. A line never moves backwards:
/// an update with fewer attempts than the stored one is ignored, so a late
/// writer that lost its lease cannot overwrite a newer attempt's result.
pub async fn record_delivery_attempt(
    conn: &mut PgConnection,
    attempt: &DeliveryAttempt<'_>,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO event_subscription_delivery \
           (outbox_id, workspace_id, subscription_id, event_kind, event_id, \
            redelivery_of, is_test, outcome, attempts, http_status, duration_ms, \
            failure_class, last_attempt_at, finished_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, \
                 CASE WHEN $9 > 0 THEN clock_timestamp() END, \
                 CASE WHEN $13 THEN clock_timestamp() END) \
         ON CONFLICT (outbox_id) DO UPDATE \
            SET outcome = EXCLUDED.outcome, \
                attempts = EXCLUDED.attempts, \
                http_status = EXCLUDED.http_status, \
                duration_ms = EXCLUDED.duration_ms, \
                failure_class = EXCLUDED.failure_class, \
                last_attempt_at = EXCLUDED.last_attempt_at, \
                finished_at = EXCLUDED.finished_at \
          WHERE event_subscription_delivery.attempts <= EXCLUDED.attempts \
            AND event_subscription_delivery.workspace_id = EXCLUDED.workspace_id \
            AND event_subscription_delivery.subscription_id = EXCLUDED.subscription_id",
    )
    .bind(attempt.outbox_id)
    .bind(attempt.workspace_id)
    .bind(attempt.subscription_id)
    .bind(attempt.event_kind)
    .bind(attempt.event_id)
    .bind(attempt.redelivery_of)
    .bind(attempt.is_test)
    .bind(attempt.outcome.as_str())
    .bind(attempt.attempts)
    .bind(attempt.http_status)
    .bind(attempt.duration_ms)
    .bind(attempt.failure_class.map(FailureClass::as_str))
    .bind(attempt.outcome.finished())
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// The api's half of a log line: the `pending` line written in the same
/// transaction that queues a test ping or a re-delivery. **No body, no URL, no
/// secret** — the same fields as [`DeliveryAttempt`] minus the result.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PendingDelivery<'a> {
    pub outbox_id: i64,
    pub workspace_id: Uuid,
    pub subscription_id: Uuid,
    pub event_kind: &'a str,
    pub event_id: Option<Uuid>,
    pub redelivery_of: Option<i64>,
    pub is_test: bool,
}

/// Write the `pending` log line of a delivery the api just queued. A plain
/// `INSERT` on purpose (#6746 r1 M1): the api role holds only SELECT and
/// INSERT on the log table, and `ON CONFLICT DO UPDATE` would need UPDATE as
/// well. The outbox row was created in this same transaction, so its id has no
/// line yet; only the sender advances a line ([`record_delivery_attempt`]).
pub async fn insert_pending_delivery(
    conn: &mut PgConnection,
    line: &PendingDelivery<'_>,
) -> Result<(), DbError> {
    sqlx::query(
        "INSERT INTO event_subscription_delivery \
           (outbox_id, workspace_id, subscription_id, event_kind, event_id, \
            redelivery_of, is_test, outcome, attempts) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0)",
    )
    .bind(line.outbox_id)
    .bind(line.workspace_id)
    .bind(line.subscription_id)
    .bind(line.event_kind)
    .bind(line.event_id)
    .bind(line.redelivery_of)
    .bind(line.is_test)
    .execute(&mut *conn)
    .await?;
    Ok(())
}

/// One delivery-log line as the management route returns it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeliveryLogRow {
    pub delivery_id: i64,
    pub subscription_id: Uuid,
    pub event_kind: String,
    pub event_id: Option<Uuid>,
    pub redelivery_of: Option<i64>,
    pub is_test: bool,
    pub outcome: String,
    pub attempts: i32,
    pub http_status: Option<i32>,
    pub duration_ms: Option<i32>,
    pub failure_class: Option<String>,
    pub created_at: DateTime<Utc>,
    pub last_attempt_at: Option<DateTime<Utc>>,
    pub finished_at: Option<DateTime<Utc>>,
}

/// The column list every log read returns, spelled once. Every column of the
/// table is metadata; this list is still explicit so a column added later is a
/// decision, not an accident.
const LOG_PROJECTION: &str = "outbox_id, subscription_id, event_kind, event_id, \
     redelivery_of, is_test, outcome, attempts, http_status, duration_ms, \
     failure_class, created_at, last_attempt_at, finished_at";

fn decode_log(row: &sqlx::postgres::PgRow) -> Result<DeliveryLogRow, sqlx::Error> {
    Ok(DeliveryLogRow {
        delivery_id: row.try_get("outbox_id")?,
        subscription_id: row.try_get("subscription_id")?,
        event_kind: row.try_get("event_kind")?,
        event_id: row.try_get("event_id")?,
        redelivery_of: row.try_get("redelivery_of")?,
        is_test: row.try_get("is_test")?,
        outcome: row.try_get("outcome")?,
        attempts: row.try_get("attempts")?,
        http_status: row.try_get("http_status")?,
        duration_ms: row.try_get("duration_ms")?,
        failure_class: row.try_get("failure_class")?,
        created_at: row.try_get("created_at")?,
        last_attempt_at: row.try_get("last_attempt_at")?,
        finished_at: row.try_get("finished_at")?,
    })
}

/// The newest `limit` log lines of one subscription (capped at
/// [`DELIVERY_LOG_LIMIT`]).
pub async fn list_deliveries(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    limit: i64,
) -> Result<Vec<DeliveryLogRow>, DbError> {
    let rows = sqlx::query(&format!(
        "SELECT {LOG_PROJECTION} FROM event_subscription_delivery \
          WHERE workspace_id = $1 AND subscription_id = $2 \
          ORDER BY created_at DESC, outbox_id DESC \
          LIMIT $3"
    ))
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(limit.clamp(1, DELIVERY_LOG_LIMIT))
    .fetch_all(&mut *conn)
    .await?;
    rows.iter()
        .map(decode_log)
        .collect::<Result<_, _>>()
        .map_err(DbError::from)
}

/// One log line, for the test-send route's wait.
pub async fn load_delivery(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    delivery_id: i64,
) -> Result<Option<DeliveryLogRow>, DbError> {
    let row = sqlx::query(&format!(
        "SELECT {LOG_PROJECTION} FROM event_subscription_delivery \
          WHERE workspace_id = $1 AND subscription_id = $2 AND outbox_id = $3"
    ))
    .bind(workspace_id)
    .bind(subscription_id)
    .bind(delivery_id)
    .fetch_optional(&mut *conn)
    .await?;
    row.as_ref()
        .map(decode_log)
        .transpose()
        .map_err(DbError::from)
}

/// Does this subscription exist in this workspace? (A read; no lock.)
pub async fn subscription_exists(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
) -> Result<bool, DbError> {
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM event_subscription \
          WHERE workspace_id = $1 AND id = $2)",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found)
}

/// Lock the subscription row for an operator action and report whether it is
/// enabled. `None` = no such subscription in this workspace. Serialises the
/// test-send budget check per subscription.
pub async fn lock_subscription_for_operation(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
) -> Result<Option<bool>, DbError> {
    let enabled: Option<bool> = sqlx::query_scalar(
        "SELECT enabled FROM event_subscription \
          WHERE workspace_id = $1 AND id = $2 FOR UPDATE",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .fetch_optional(&mut *conn)
    .await?;
    Ok(enabled)
}

/// Test deliveries asked for this subscription in the last 60 seconds.
pub async fn recent_test_sends(
    conn: &mut PgConnection,
    subscription_id: Uuid,
) -> Result<i64, DbError> {
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*)::bigint FROM event_subscription_delivery \
          WHERE subscription_id = $1 AND is_test \
            AND created_at > now() - interval '60 seconds'",
    )
    .bind(subscription_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(count)
}

/// Is a re-delivery of `original` already queued or retrying? A second request
/// for the same failed delivery is then refused instead of queued twice.
pub async fn redelivery_in_flight(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    original: i64,
) -> Result<bool, DbError> {
    let found: bool = sqlx::query_scalar(
        "SELECT EXISTS (SELECT 1 FROM event_subscription_delivery \
          WHERE workspace_id = $1 AND redelivery_of = $2 \
            AND outcome IN ('pending', 'retrying'))",
    )
    .bind(workspace_id)
    .bind(original)
    .fetch_one(&mut *conn)
    .await?;
    Ok(found)
}

/// Which re-delivery limit refused a request (#6746 r1 M3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RedeliveryLimit {
    /// [`REDELIVERIES_IN_FLIGHT_MAX`] re-deliveries are already queued or
    /// retrying for this subscription.
    InFlight,
    /// [`REDELIVERIES_PER_MINUTE`] re-deliveries were asked for this
    /// subscription in the last minute.
    PerMinute,
}

/// May one more re-delivery be queued for a subscription that has
/// `in_flight` re-deliveries queued or retrying and `last_minute` asked for
/// in the last 60 seconds? Pure: the route counts (under the subscription's
/// row lock) and this decides.
pub fn redelivery_budget(in_flight: i64, last_minute: i64) -> Result<(), RedeliveryLimit> {
    if in_flight >= REDELIVERIES_IN_FLIGHT_MAX {
        return Err(RedeliveryLimit::InFlight);
    }
    if last_minute >= REDELIVERIES_PER_MINUTE {
        return Err(RedeliveryLimit::PerMinute);
    }
    Ok(())
}

/// Delete finished log lines older than `retention_seconds`, at most `limit`
/// per call. A pending or retrying line has no `finished_at` and is never
/// touched.
pub async fn purge_delivery_log(
    conn: &mut PgConnection,
    retention_seconds: i64,
    limit: i64,
) -> Result<u64, DbError> {
    let result = sqlx::query(
        "DELETE FROM event_subscription_delivery d \
          USING ( \
            SELECT outbox_id FROM event_subscription_delivery \
             WHERE finished_at IS NOT NULL \
               AND finished_at < now() - make_interval(secs => $1) \
             ORDER BY outbox_id \
             LIMIT $2 \
          ) doomed \
          WHERE d.outbox_id = doomed.outbox_id",
    )
    .bind(retention_seconds.max(0) as f64)
    .bind(limit.max(1))
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected())
}

/// The test event: the v0 envelope with kind `ping` and **empty** data. It names
/// no channel, message or member, so a ping can carry nothing from a
/// conversation.
pub fn ping_event(
    workspace_id: Uuid,
    event_id: Uuid,
    occurred_at: DateTime<Utc>,
) -> serde_json::Value {
    serde_json::json!({
        "schema": "momo.event.v0",
        "id": event_id,
        "kind": PING_EVENT_KIND,
        "workspace_id": workspace_id,
        "occurred_at": occurred_at.to_rfc3339(),
        "data": {},
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// #6746 r1 M3: the two re-delivery limits, each at its edge, and neither
    /// one standing in for the other.
    #[test]
    fn redelivery_budget_refuses_at_each_limit_and_names_which() {
        assert_eq!(REDELIVERIES_IN_FLIGHT_MAX, 5);
        assert_eq!(REDELIVERIES_PER_MINUTE, 10);
        assert_eq!(redelivery_budget(0, 0), Ok(()));
        assert_eq!(
            redelivery_budget(REDELIVERIES_IN_FLIGHT_MAX - 1, REDELIVERIES_PER_MINUTE - 1),
            Ok(())
        );
        assert_eq!(
            redelivery_budget(REDELIVERIES_IN_FLIGHT_MAX, 0),
            Err(RedeliveryLimit::InFlight)
        );
        assert_eq!(
            redelivery_budget(0, REDELIVERIES_PER_MINUTE),
            Err(RedeliveryLimit::PerMinute)
        );
        assert_eq!(
            redelivery_budget(REDELIVERIES_IN_FLIGHT_MAX + 3, REDELIVERIES_PER_MINUTE + 3),
            Err(RedeliveryLimit::InFlight)
        );
    }

    /// The api's insert is a plain INSERT: the api role has no UPDATE on the
    /// log table (#6746 r1 M1), and `ON CONFLICT DO UPDATE` needs it.
    #[test]
    fn the_api_insert_needs_no_update_privilege() {
        let source = include_str!("deliveries.rs");
        let start = source
            .find("pub async fn insert_pending_delivery(")
            .expect("insert_pending_delivery");
        let body = &source[start..];
        let body = &body[..body.find("\n}\n").expect("end of fn")];
        assert!(body.contains("INSERT INTO event_subscription_delivery"));
        assert!(!body.contains("ON CONFLICT"), "{body}");
        assert!(!body.contains("UPDATE"), "{body}");
    }

    /// Each class against each rule. Flipping any one cell of the table (410 to
    /// "count", 429 to "count", a 4xx to "ignore", the legacy rule widening past
    /// 5xx) is RED here.
    #[test]
    fn the_failure_table_is_exact() {
        use FailureClass::*;
        use FailureDecision::*;
        let new_rule = DisableRule::ConsecutiveFailures;
        let expected = [
            (Gone, DisableNow),
            (ClientError, Count),
            (Timeout, Count),
            (Connect, Count),
            (ServerError, Count),
            (Refused, Count),
            (RateLimited, Ignore),
            (ProviderGone, DisableNow),
            (ProviderRejected, Ignore),
        ];
        for (class, decision) in expected {
            assert_eq!(failure_decision(new_rule, class), decision, "{class:?}");
        }
        let legacy = DisableRule::LegacyServer5xx;
        for class in [
            Gone,
            ClientError,
            Timeout,
            Connect,
            Refused,
            RateLimited,
            ProviderRejected,
        ] {
            assert_eq!(failure_decision(legacy, class), Ignore, "{class:?}");
        }
        assert_eq!(failure_decision(legacy, ServerError), Count);
        // #6751: a Slack/Discord endpoint that is gone switches off under
        // the legacy rule too, and is logged with the same word as a 410.
        assert_eq!(failure_decision(legacy, ProviderGone), DisableNow);
        assert_eq!(ProviderGone.as_str(), Gone.as_str());
        // #6751: a Slack/Discord refusal ends that delivery and never switches
        // off, under either rule; it is logged with the same word as a 4xx.
        assert_eq!(ProviderRejected.as_str(), ClientError.as_str());
    }

    #[test]
    fn the_rule_parses_only_its_two_words() {
        assert_eq!(
            DisableRule::parse("consecutive_failures"),
            Some(DisableRule::ConsecutiveFailures)
        );
        assert_eq!(
            DisableRule::parse("legacy_5xx"),
            Some(DisableRule::LegacyServer5xx)
        );
        assert_eq!(DisableRule::parse("off"), None);
    }

    /// With one secret the header is the pre-#6746 header byte for byte; during
    /// an overlap the previous secret's signature follows the current one.
    #[test]
    fn one_secret_is_todays_header_and_two_carry_both() {
        let body = br#"{"kind":"ping"}"#;
        let one = signature_header(&["new"], "1700000000", body);
        assert_eq!(
            one,
            format!("v1={}", delivery_signature("new", "1700000000", body))
        );
        let two = signature_header(&["new", "old"], "1700000000", body);
        let parts: Vec<&str> = two.split(',').collect();
        assert_eq!(parts.len(), 2);
        assert_eq!(parts[0], one);
        assert_eq!(
            parts[1],
            format!("v1={}", delivery_signature("old", "1700000000", body))
        );
    }

    /// The ping names nothing from a conversation.
    #[test]
    fn the_ping_carries_no_conversation() {
        let event = ping_event(Uuid::from_u128(1), Uuid::from_u128(2), Utc::now());
        assert_eq!(event["kind"], PING_EVENT_KIND);
        assert_eq!(event["data"], serde_json::json!({}));
    }

    /// The log has no column that could carry a body, a URL or a secret, and its
    /// write takes no such argument.
    #[test]
    fn the_log_names_no_body_url_or_secret() {
        for forbidden in ["body", "url", "secret", "payload", "props"] {
            assert!(
                !LOG_PROJECTION.contains(forbidden),
                "delivery log projection must not select {forbidden}"
            );
        }
        let source = include_str!("deliveries.rs");
        let start = source
            .find("pub struct DeliveryAttempt<'a> {")
            .expect("struct");
        let end = start + source[start..].find('}').expect("struct end");
        let fields = &source[start..end];
        for forbidden in ["body", "url", "secret", "payload", "props"] {
            assert!(
                !fields.contains(&format!("pub {forbidden}")),
                "DeliveryAttempt must not grow a {forbidden} field"
            );
        }
    }
}
