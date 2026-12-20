//! The `webhook_delivery` consumer's outbox SQL (#1222 / T13).
//!
//! The fifth feed on the `outbox` table, and — like the other four — it lives in
//! this crate because this crate owns every `outbox` statement in the workspace
//! (invariant #3). Its `WHERE` clause is disjoint from all of them by `kind`, so
//! the relay's broadcast drain, the gateway's lease, the agent worker's job and
//! the notifier's push candidates are all untouched by its arrival.
//!
//! ## Why this is a separate consumer and not the relay
//!
//! `crates/momo-outbox/src/relay.rs:82` and `bins/momo-relay/src/lib.rs:23` both
//! say the relay is **broadcast only** and that `webhook_delivery` must not be
//! drained there. That is not a filing preference — the relay is the workspace's
//! *only Centrifugo writer* (invariant #2), and the property that makes the
//! claim credible is that its dependency graph contains one HTTP destination.
//! Teaching it to POST an operator-supplied URL would replace "the relay talks
//! to Centrifugo" with "the relay talks to whatever a row says", and every
//! reader of that invariant would have to re-derive it from the code. So the
//! webhook sender is its own binary with its own credential and its own claim,
//! and the two loops meet only through disjoint `kind` predicates.
//!
//! ## Settlement is a transaction, and the audit is deliberately outside it
//!
//! A 5xx from a subscriber moves two rows: the outbox row (retry or fail) and
//! the subscription's failure ledger (count, possibly disable). Those must
//! commit together or a subscription can be disabled for a delivery that was
//! then retried anyway. The **egress audit** is the opposite case and is written
//! separately by the caller (`momo_webhook::record_delivery_audit`): the bytes
//! have already left, so a queue-side rollback must not erase the record of it.

use chrono::{DateTime, Utc};
use sqlx::{PgConnection, PgPool};
use uuid::Uuid;

/// Default duration a claimed `webhook_delivery` row may remain in `processing`
/// before another sender (or a restarted sender) reclaims it back to `pending`
/// (#6691).
///
/// Comfortably longer than a full default batch (`16` rows × `5 s` request
/// timeout = `80 s`) plus DB settlement overhead, and shorter than `oort
/// doctor`'s 300 s stale threshold so a crashed sender's rows recover well
/// before the stack check turns red.
pub const DEFAULT_WEBHOOK_LEASE_SECONDS: i64 = 120;

/// Minimum lease/reclaim window in seconds. Required by
/// `outbox_gateway_lease_shape_ck` (`lease_expires_at > lease_acquired_at`).
pub const MIN_WEBHOOK_LEASE_SECONDS: i64 = 1;

/// Maximum lease/reclaim window in seconds (1 hour). Bounds caller/env values
/// against negative `u64 -> i64` wrap or extreme Postgres intervals.
pub const MAX_WEBHOOK_LEASE_SECONDS: i64 = 3_600;

/// Clamp a caller-supplied lease/stale duration into
/// `[MIN_WEBHOOK_LEASE_SECONDS, MAX_WEBHOOK_LEASE_SECONDS]` so
/// `lease_expires_at` is always strictly greater than `lease_acquired_at`.
pub fn clamp_webhook_lease_seconds(seconds: i64) -> i64 {
    seconds.clamp(MIN_WEBHOOK_LEASE_SECONDS, MAX_WEBHOOK_LEASE_SECONDS)
}

/// A claimed `webhook_delivery` row, flipped to `processing` with a lease.
///
/// `lease_owner` fences every settlement write (`mark_done_in_tx`,
/// `mark_failed_in_tx`, `requeue_in_tx`): if this process stalled past
/// `lease_expires_at` and another sender reclaimed the row, the late settlement
/// affects zero rows instead of clobbering the active sender's work.
#[derive(Debug, Clone)]
pub struct ClaimedWebhookDelivery {
    pub id: i64,
    pub kind: String,
    pub attempts: i32,
    pub payload: String,
    pub created_at: DateTime<Utc>,
    pub workspace_id: Uuid,
    pub lease_owner: Uuid,
}

/// Claim up to `batch_size` pending **`webhook_delivery`** rows, flip them to
/// `processing`, and record a `lease_seconds` lease in one statement,
/// `FOR UPDATE SKIP LOCKED`.
///
/// The mirror of [`crate::relay::claim_broadcast_batch`], narrowed to the other
/// kind. `partition_key` is the subscription id (migration 033 sets it), so two
/// senders can work different subscriptions concurrently while the row lock and
/// live lease keep either from taking the same delivery twice.
pub async fn claim_webhook_delivery_batch(
    pool: &PgPool,
    batch_size: i64,
    lease_seconds: i64,
) -> Result<Vec<ClaimedWebhookDelivery>, sqlx::Error> {
    let lease_seconds = clamp_webhook_lease_seconds(lease_seconds);
    #[allow(clippy::type_complexity)]
    let rows = sqlx::query_as::<_, (i64, String, i32, String, DateTime<Utc>, Uuid, Uuid)>(
        "WITH claimed AS ( \
             SELECT id FROM outbox \
              WHERE kind = 'webhook_delivery' \
                AND status = 'pending' \
                AND available_at <= now() \
              ORDER BY id \
              FOR UPDATE SKIP LOCKED \
              LIMIT $1 \
         ), updated AS ( \
             UPDATE outbox o \
                SET status = 'processing', \
                    attempts = o.attempts + 1, \
                    lease_owner = uuidv7(), \
                    lease_acquired_at = now(), \
                    lease_expires_at = now() + make_interval(secs => $2) \
               FROM claimed c \
              WHERE o.id = c.id \
              RETURNING o.id, o.kind::text, o.attempts, o.payload::text, \
                        o.created_at, o.workspace_id, o.lease_owner \
         ) \
         SELECT id, kind, attempts, payload, created_at, workspace_id, lease_owner \
           FROM updated \
          ORDER BY id",
    )
    .bind(batch_size)
    .bind(lease_seconds as f64)
    .fetch_all(pool)
    .await?
    .into_iter()
    .map(
        |(id, kind, attempts, payload, created_at, workspace_id, lease_owner)| {
            ClaimedWebhookDelivery {
                id,
                kind,
                attempts,
                payload,
                created_at,
                workspace_id,
                lease_owner,
            }
        },
    )
    .collect();
    Ok(rows)
}

/// Return `webhook_delivery` rows stuck in `processing` past their lease (or,
/// for rows stranded before lease recording, past `stale_after_seconds`) back
/// to `pending` so they are claimed again (#6691).
///
/// Mirrors [`crate::push::reclaim_stuck_push_candidates`], bounded by time so
/// an active sender's in-flight delivery is never reclaimed concurrently while
/// another sender starts up or sweeps. `attempts` is left untouched so the next
/// claim increments it deterministically under the existing retry/backoff rules.
///
/// Scoped strictly to `kind = 'webhook_delivery'` — broadcast, push, and agent
/// job consumers own their own recovery and are never touched here.
pub async fn reclaim_stuck_webhook_deliveries(
    pool: &PgPool,
    stale_after_seconds: i64,
) -> Result<u64, sqlx::Error> {
    let stale_after_seconds = clamp_webhook_lease_seconds(stale_after_seconds);
    let result = sqlx::query(
        "WITH stale AS ( \
             SELECT id FROM outbox \
              WHERE kind = 'webhook_delivery' \
                AND status = 'processing' \
                AND ( \
                      (lease_expires_at IS NOT NULL AND lease_expires_at <= now()) \
                      OR ( \
                        lease_expires_at IS NULL \
                        AND available_at <= now() - make_interval(secs => $1) \
                      ) \
                    ) \
              ORDER BY id \
              FOR UPDATE SKIP LOCKED \
         ) \
         UPDATE outbox o \
            SET status = 'pending', \
                available_at = now(), \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
           FROM stale s \
          WHERE o.id = s.id",
    )
    .bind(stale_after_seconds as f64)
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

// ---------------------------------------------------------------------------
// Transaction-scoped settlement
//
// The pool-level twins in `relay` settle a row on their own. These take a
// connection so the caller can settle the outbox row and the subscription's
// failure ledger in ONE transaction — see the module header.
// ---------------------------------------------------------------------------

/// `status='done'` inside the caller's transaction, fenced by `lease_owner`.
/// `reason` is a non-error terminal note (`"subscription missing"`,
/// `"subscription disabled"`). Returns `false` if the row was already reclaimed.
pub async fn mark_done_in_tx(
    conn: &mut PgConnection,
    id: i64,
    lease_owner: Uuid,
    reason: Option<&str>,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE outbox \
            SET status = 'done', \
                processed_at = now(), \
                last_error = $3, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
          WHERE id = $1 \
            AND kind = 'webhook_delivery' \
            AND status = 'processing' \
            AND lease_owner = $2",
    )
    .bind(id)
    .bind(lease_owner)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// `status='failed'` inside the caller's transaction, fenced by `lease_owner`.
/// The row is kept for postmortem, never deleted. Returns `false` if the row
/// was already reclaimed.
pub async fn mark_failed_in_tx(
    conn: &mut PgConnection,
    id: i64,
    lease_owner: Uuid,
    reason: &str,
) -> Result<bool, sqlx::Error> {
    let result = sqlx::query(
        "UPDATE outbox \
            SET status = 'failed', \
                processed_at = now(), \
                last_error = $3, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
          WHERE id = $1 \
            AND kind = 'webhook_delivery' \
            AND status = 'processing' \
            AND lease_owner = $2",
    )
    .bind(id)
    .bind(lease_owner)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Back to `pending` with a backoff, inside the caller's transaction, fenced by
/// `lease_owner`. `attempts` is untouched — the claim already incremented it,
/// which is what makes retry counting deterministic. The delay is clamped to
/// `[1, 3600]` seconds. Returns `false` if the row was already reclaimed.
pub async fn requeue_in_tx(
    conn: &mut PgConnection,
    id: i64,
    lease_owner: Uuid,
    backoff_seconds: i64,
    reason: &str,
) -> Result<bool, sqlx::Error> {
    let clamped = backoff_seconds.clamp(1, 3_600) as i32;
    let result = sqlx::query(
        "UPDATE outbox \
            SET status = 'pending', \
                available_at = now() + ($3::int * interval '1 second'), \
                last_error = $4, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
          WHERE id = $1 \
            AND kind = 'webhook_delivery' \
            AND status = 'processing' \
            AND lease_owner = $2",
    )
    .bind(id)
    .bind(lease_owner)
    .bind(clamped)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Defer a claimed row before any HTTP attempt because its subscription is
/// currently paced or cooling down from an earlier `429`/`X-RateLimit-*` signal.
/// Rolls back the claim's `attempts` increment so pacing never burns retries.
/// Fenced by `lease_owner` like every other settlement: a row another sender
/// has reclaimed is left alone. Returns `false` if the row was already reclaimed.
pub async fn defer_for_rate_limit_in_tx(
    conn: &mut PgConnection,
    id: i64,
    lease_owner: Uuid,
    delay_seconds: i64,
    reason: &str,
) -> Result<bool, sqlx::Error> {
    let clamped = delay_seconds.clamp(1, 3_600) as i32;
    let result = sqlx::query(
        "UPDATE outbox \
            SET status = 'pending', \
                attempts = GREATEST(attempts - 1, 0), \
                available_at = now() + ($3::int * interval '1 second'), \
                last_error = $4, \
                lease_owner = NULL, \
                lease_acquired_at = NULL, \
                lease_expires_at = NULL \
          WHERE id = $1 \
            AND kind = 'webhook_delivery' \
            AND status = 'processing' \
            AND lease_owner = $2",
    )
    .bind(id)
    .bind(lease_owner)
    .bind(clamped)
    .bind(reason)
    .execute(&mut *conn)
    .await?;
    Ok(result.rows_affected() == 1)
}

// ---------------------------------------------------------------------------
// #6746 — lease renewal before a send, operator-driven enqueue, retention
// ---------------------------------------------------------------------------

/// How long a finished (`done` / `failed`) `webhook_delivery` row is kept
/// before [`purge_finished_webhook_deliveries`] removes it (7 days, #6746). A
/// failed delivery can be re-queued by an admin only inside this window.
pub const DEFAULT_WEBHOOK_RETENTION_SECONDS: i64 = 7 * 24 * 60 * 60;

/// Push this row's lease out to at least `now() + seconds` — but only while the
/// caller still holds a live lease on it (#6746).
///
/// Called immediately before a send. `false` means the lease already expired
/// (or another sender took the row over), and the caller must **not** send:
/// that is the case in which a reclaimed row would leave twice. Because the
/// check and the extension are one fenced `UPDATE`, a send that starts after a
/// `true` is always inside a lease that outlives the bounded send time.
pub async fn renew_webhook_lease(
    pool: &PgPool,
    id: i64,
    lease_owner: Uuid,
    seconds: i64,
) -> Result<bool, sqlx::Error> {
    let seconds = clamp_webhook_lease_seconds(seconds);
    let result = sqlx::query(
        "UPDATE outbox \
            SET lease_expires_at = GREATEST(lease_expires_at, now() + make_interval(secs => $3)) \
          WHERE id = $1 \
            AND kind = 'webhook_delivery' \
            AND status = 'processing' \
            AND lease_owner = $2 \
            AND lease_expires_at > now()",
    )
    .bind(id)
    .bind(lease_owner)
    .bind(seconds as f64)
    .execute(pool)
    .await?;
    Ok(result.rows_affected() == 1)
}

/// Operator switch for `message.created` outbound event subscriptions (#7720, ADR-0233).
/// Default off; only exact lowercase `"true"` enables enqueue, subscription selection, and send.
pub const MESSAGE_CREATED_ENABLED_ENV: &str = "MOMO_EVENT_SUBSCRIPTION_MESSAGE_CREATED_ENABLED";

/// Pure parser for [`MESSAGE_CREATED_ENABLED_ENV`]: exact `"true"` (after trim) = on; else off.
pub fn message_created_enabled_from_value(value: Option<&str>) -> bool {
    value.map(str::trim) == Some("true")
}

/// Read [`MESSAGE_CREATED_ENABLED_ENV`] from the process environment (default off).
pub fn message_created_enabled_from_env() -> bool {
    message_created_enabled_from_value(std::env::var(MESSAGE_CREATED_ENABLED_ENV).ok().as_deref())
}

/// Enqueue one id-only `message.created` `webhook_delivery` outbox row per enabled v1 `oort`
/// subscription in the message-write transaction (#7720, ADR-0233 D2 · D3 · D4).
///
/// Never places `message.body` in `outbox`: the sender fetches `body` only for subscriptions with
/// `include_body = true` after re-checking `event_subscription_delivery_eligible`.
pub async fn enqueue_message_created_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    message_id: Uuid,
    channel_id: Uuid,
    seq: i64,
    occurred_at: DateTime<Utc>,
    enabled: bool,
) -> Result<u64, sqlx::Error> {
    if !enabled {
        return Ok(0);
    }
    let channel_scope_enabled = std::env::var("MOMO_EVENT_SUBSCRIPTION_CHANNEL_SCOPE_ENABLED")
        .ok()
        .as_deref()
        .map(str::trim)
        == Some("true");
    let subscription_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM event_subscription \
          WHERE workspace_id = $1 AND enabled AND envelope_version = 'v1' AND format = 'oort' \
            AND 'message.created' = ANY(event_kinds) \
            AND (scope = 'workspace' OR $3 OR pg_catalog.current_setting('app.event_subscription_channel_scope_enabled', true) = 'true') \
            AND public.event_subscription_scope_allows(workspace_id, id, $2) \
          ORDER BY id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(channel_scope_enabled)
    .fetch_all(&mut *conn)
    .await?;
    if subscription_ids.is_empty() {
        return Ok(0);
    }
    let eligible: bool = sqlx::query_scalar(
        "SELECT public.event_subscription_delivery_eligible($1, 'message.created', $2, $3, $2)",
    )
    .bind(workspace_id)
    .bind(message_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !eligible {
        return Ok(0);
    }
    let occurrence_id = Uuid::new_v4();
    let event = serde_json::json!({
        "schema": "momo.event.v0",
        "id": message_id,
        "kind": "message.created",
        "workspace_id": workspace_id,
        "occurred_at": occurred_at.to_rfc3339(),
        "data": { "message_id": message_id, "channel_id": channel_id, "seq": seq },
    });
    let rows: Vec<(serde_json::Value, Option<Uuid>)> = subscription_ids
        .into_iter()
        .map(|subscription_id| {
            (
                serde_json::json!({
                    "schema": "momo.webhook_delivery.v1",
                    "subscription_id": subscription_id,
                    "occurrence_id": occurrence_id,
                    "event": &event,
                }),
                Some(subscription_id),
            )
        })
        .collect();
    crate::emit::emit_outbox_batch(
        &mut *conn,
        workspace_id,
        crate::emit::OutboxKind::WebhookDelivery,
        "post",
        &rows,
    )
    .await
}

/// Operator switch for `approval.resolved` and `subscription.disabled` outbound
/// event subscriptions (#7734, ADR-0233 D2 · D7). Default off; exact `"true"` only.
pub const LIFECYCLE_EVENTS_ENABLED_ENV: &str = "MOMO_EVENT_SUBSCRIPTION_LIFECYCLE_EVENTS_ENABLED";

/// Pure parser for [`LIFECYCLE_EVENTS_ENABLED_ENV`]: exact `"true"` (after trim) = on; else off.
pub fn lifecycle_events_enabled_from_value(value: Option<&str>) -> bool {
    value.map(str::trim) == Some("true")
}

/// Read [`LIFECYCLE_EVENTS_ENABLED_ENV`] from the process environment (default off).
pub fn lifecycle_events_enabled_from_env() -> bool {
    lifecycle_events_enabled_from_value(std::env::var(LIFECYCLE_EVENTS_ENABLED_ENV).ok().as_deref())
}

/// Enqueue one `approval.resolved` `webhook_delivery` outbox row per enabled v1 `oort`
/// subscription in the approval-resolution transaction (#7734, ADR-0233 D2 · D3).
///
/// Carries only the closed outcome (`approved` | `rejected` | `expired` | `cancelled`),
/// never request message text or free-text reasons. Enforces channel eligibility and
/// per-approval idempotency inside the same transaction.
pub async fn enqueue_approval_resolved_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    approval_id: Uuid,
    channel_id: Uuid,
    result: &str,
    occurred_at: DateTime<Utc>,
    enabled: bool,
) -> Result<u64, sqlx::Error> {
    if !enabled || !matches!(result, "approved" | "rejected" | "expired" | "cancelled") {
        return Ok(0);
    }
    let channel_scope_enabled = std::env::var("MOMO_EVENT_SUBSCRIPTION_CHANNEL_SCOPE_ENABLED")
        .ok()
        .as_deref()
        .map(str::trim)
        == Some("true");
    let subscription_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM event_subscription \
          WHERE workspace_id = $1 AND enabled AND envelope_version = 'v1' AND format = 'oort' \
            AND 'approval.resolved' = ANY(event_kinds) \
            AND (scope = 'workspace' OR $3 OR pg_catalog.current_setting('app.event_subscription_channel_scope_enabled', true) = 'true') \
            AND public.event_subscription_scope_allows(workspace_id, id, $2) \
          ORDER BY id",
    )
    .bind(workspace_id)
    .bind(channel_id)
    .bind(channel_scope_enabled)
    .fetch_all(&mut *conn)
    .await?;
    if subscription_ids.is_empty() {
        return Ok(0);
    }
    let eligible: bool = sqlx::query_scalar(
        "SELECT public.event_subscription_delivery_eligible($1, 'approval.resolved', $2, $3, NULL)",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .bind(channel_id)
    .fetch_one(&mut *conn)
    .await?;
    if !eligible {
        return Ok(0);
    }
    let already_enqueued: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM outbox \
            WHERE workspace_id = $1 AND kind = 'webhook_delivery' \
              AND payload->'event'->>'kind' = 'approval.resolved' \
              AND payload->'event'->>'id' = $2::text \
         )",
    )
    .bind(workspace_id)
    .bind(approval_id)
    .fetch_one(&mut *conn)
    .await?;
    if already_enqueued {
        return Ok(0);
    }
    let occurrence_id = Uuid::new_v4();
    let event = serde_json::json!({
        "schema": "momo.event.v0",
        "id": approval_id,
        "kind": "approval.resolved",
        "workspace_id": workspace_id,
        "occurred_at": occurred_at.to_rfc3339(),
        "data": { "approval_id": approval_id, "channel_id": channel_id, "result": result },
    });
    let rows: Vec<(serde_json::Value, Option<Uuid>)> = subscription_ids
        .into_iter()
        .map(|subscription_id| {
            (
                serde_json::json!({
                    "schema": "momo.webhook_delivery.v1",
                    "subscription_id": subscription_id,
                    "occurrence_id": occurrence_id,
                    "event": &event,
                }),
                Some(subscription_id),
            )
        })
        .collect();
    crate::emit::emit_outbox_batch(
        &mut *conn,
        workspace_id,
        crate::emit::OutboxKind::WebhookDelivery,
        "post",
        &rows,
    )
    .await
}

/// Enqueue one `subscription.disabled` `webhook_delivery` outbox row per OTHER enabled v1 `oort`
/// workspace subscription in the auto-disable transaction (#7734, ADR-0233 D2 · D7).
///
/// Never addresses `disabled_subscription_id` itself and never carries URLs or signing secrets.
pub async fn enqueue_subscription_disabled_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    disabled_subscription_id: Uuid,
    reason: &str,
    occurred_at: DateTime<Utc>,
    enabled: bool,
) -> Result<u64, sqlx::Error> {
    if !enabled {
        return Ok(0);
    }
    let subscription_ids: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM event_subscription \
          WHERE workspace_id = $1 AND enabled AND envelope_version = 'v1' AND format = 'oort' \
            AND scope = 'workspace' \
            AND id <> $2 \
            AND 'subscription.disabled' = ANY(event_kinds) \
          ORDER BY id",
    )
    .bind(workspace_id)
    .bind(disabled_subscription_id)
    .fetch_all(&mut *conn)
    .await?;
    if subscription_ids.is_empty() {
        return Ok(0);
    }
    let occurrence_id = Uuid::new_v4();
    let event = serde_json::json!({
        "schema": "momo.event.v0",
        "id": disabled_subscription_id,
        "kind": "subscription.disabled",
        "workspace_id": workspace_id,
        "occurred_at": occurred_at.to_rfc3339(),
        "data": { "subscription_id": disabled_subscription_id, "reason": reason },
    });
    let rows: Vec<(serde_json::Value, Option<Uuid>)> = subscription_ids
        .into_iter()
        .map(|subscription_id| {
            (
                serde_json::json!({
                    "schema": "momo.webhook_delivery.v1",
                    "subscription_id": subscription_id,
                    "occurrence_id": occurrence_id,
                    "event": &event,
                }),
                Some(subscription_id),
            )
        })
        .collect();
    crate::emit::emit_outbox_batch(
        &mut *conn,
        workspace_id,
        crate::emit::OutboxKind::WebhookDelivery,
        "post",
        &rows,
    )
    .await
}

/// Enqueue ONE `webhook_delivery` row addressed to exactly one subscription
/// (#6746): a test `ping` or an admin's re-delivery.
///
/// Unlike migration 033's `enqueue_event_subscription_delivery`, which fans an
/// event out to every interested subscription, this names the subscription in
/// the envelope and in `partition_key` — there is no spelling of this call that
/// reaches a second subscriber. `event` is stored verbatim; for a re-delivery
/// it is the failed row's event, so the event id is unchanged while the
/// delivery id (the new row id) is new. Returns the new delivery id.
pub async fn enqueue_single_webhook_delivery_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
    event: &serde_json::Value,
    redelivery_of: Option<&FailedWebhookDelivery>,
    test: bool,
) -> Result<i64, sqlx::Error> {
    let mut envelope = serde_json::json!({
        "schema": "momo.webhook_delivery.v1",
        "subscription_id": subscription_id,
        "event": event,
    });
    if let Some(original) = redelivery_of {
        envelope["redelivery_of"] = serde_json::json!(original.id);
        envelope["occurrence_id"] = serde_json::json!(original.occurrence_id);
    }
    if test {
        envelope["test"] = serde_json::json!(true);
    }
    sqlx::query_scalar(
        "INSERT INTO outbox (workspace_id, kind, method, payload, partition_key) \
         VALUES ($1, 'webhook_delivery', 'post', $2, $3) \
         RETURNING id",
    )
    .bind(workspace_id)
    .bind(envelope)
    .bind(subscription_id)
    .fetch_one(&mut *conn)
    .await
}

/// Re-deliveries of one subscription, as the re-delivery limits count them
/// (#6746 security review r1 M3).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct RedeliveryLoad {
    /// Re-delivery rows still `pending` (queued or waiting to retry) or
    /// `processing`.
    pub in_flight: i64,
    /// Re-delivery rows created in the last 60 seconds, whatever their status.
    pub last_minute: i64,
}

/// Count this subscription's re-deliveries (#6746 r1 M3). Read from `outbox`,
/// the queue itself, not from the delivery log: the sender writes the log
/// best-effort outside its settlement, so a log line can stay `pending` after
/// its row finished, and counting those would close re-delivery for good. Call
/// it under the subscription's row lock (the route holds it), so two replicas
/// cannot both see room for the last slot.
pub async fn count_redeliveries_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    subscription_id: Uuid,
) -> Result<RedeliveryLoad, sqlx::Error> {
    let (in_flight, last_minute): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE status IN ('pending', 'processing'))::bigint, \
                count(*) FILTER (WHERE created_at > now() - interval '60 seconds')::bigint \
           FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'webhook_delivery' \
            AND partition_key = $2 \
            AND payload ? 'redelivery_of' \
            AND (status IN ('pending', 'processing') \
                 OR created_at > now() - interval '60 seconds')",
    )
    .bind(workspace_id)
    .bind(subscription_id)
    .fetch_one(&mut *conn)
    .await?;
    Ok(RedeliveryLoad {
        in_flight,
        last_minute,
    })
}

/// A failed `webhook_delivery` row still inside the retention window, as an
/// admin re-delivery needs it (#6746). Only the envelope's routing fields and
/// the verbatim event are returned; the caller re-enqueues the event without
/// reading into it.
#[derive(Debug, Clone)]
pub struct FailedWebhookDelivery {
    pub id: i64,
    pub subscription_id: Uuid,
    pub event: serde_json::Value,
    pub occurrence_id: Option<Uuid>,
    pub test: bool,
}

/// Load one **failed** `webhook_delivery` row of this workspace, processed
/// no longer than `retention_seconds` ago. Anything else — pending, in flight,
/// delivered, outside the window, another workspace's, another kind — is
/// `None`, so the route can answer one 404 for all of them.
pub async fn load_failed_webhook_delivery_in_tx(
    conn: &mut PgConnection,
    workspace_id: Uuid,
    id: i64,
    retention_seconds: i64,
) -> Result<Option<FailedWebhookDelivery>, sqlx::Error> {
    let row = sqlx::query_as::<_, (i64, serde_json::Value)>(
        "SELECT id, payload FROM outbox \
          WHERE id = $1 \
            AND workspace_id = $2 \
            AND kind = 'webhook_delivery' \
            AND status = 'failed' \
            AND processed_at IS NOT NULL \
            AND processed_at >= now() - make_interval(secs => $3)",
    )
    .bind(id)
    .bind(workspace_id)
    .bind(retention_seconds.max(0) as f64)
    .fetch_optional(&mut *conn)
    .await?;
    let Some((id, payload)) = row else {
        return Ok(None);
    };
    let Some(subscription_id) = payload
        .get("subscription_id")
        .and_then(serde_json::Value::as_str)
        .and_then(|raw| Uuid::parse_str(raw).ok())
    else {
        return Ok(None);
    };
    let Some(event) = payload.get("event").cloned() else {
        return Ok(None);
    };
    let test = payload
        .get("test")
        .and_then(serde_json::Value::as_bool)
        .unwrap_or(false);
    Ok(Some(FailedWebhookDelivery {
        id,
        subscription_id,
        occurrence_id: payload["occurrence_id"]
            .as_str()
            .and_then(|id| Uuid::parse_str(id).ok()),
        event,
        test,
    }))
}

/// Delete finished `webhook_delivery` rows older than `retention_seconds`,
/// at most `limit` per call (#6746).
///
/// **Only `done` and `failed`.** A `pending` row is a delivery that has not
/// happened yet and a `processing` row is one in flight; deleting either would
/// lose a delivery, so neither status is named here. Scoped to
/// `kind = 'webhook_delivery'` like every other statement in this module.
pub async fn purge_finished_webhook_deliveries(
    pool: &PgPool,
    retention_seconds: i64,
    limit: i64,
) -> Result<u64, sqlx::Error> {
    let result = sqlx::query(
        "WITH doomed AS ( \
             SELECT id FROM outbox \
              WHERE kind = 'webhook_delivery' \
                AND status IN ('done', 'failed') \
                AND processed_at IS NOT NULL \
                AND processed_at < now() - make_interval(secs => $1) \
              ORDER BY id \
              LIMIT $2 \
              FOR UPDATE SKIP LOCKED \
         ) \
         DELETE FROM outbox o \
          USING doomed d \
          WHERE o.id = d.id",
    )
    .bind(retention_seconds.max(0) as f64)
    .bind(limit.max(1))
    .execute(pool)
    .await?;
    Ok(result.rows_affected())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The two claims must never overlap, or the relay would publish a webhook
    /// payload to Centrifugo and the sender would POST a broadcast frame to a
    /// subscriber. The predicate is the whole guarantee, so it is asserted as
    /// text rather than left to a runtime that needs a database.
    #[test]
    fn the_two_claims_are_disjoint_by_kind() {
        let webhook = include_str!("webhook.rs");
        let relay = include_str!("relay.rs");
        assert!(webhook.contains("kind = 'webhook_delivery'"));
        assert!(relay.contains("kind = 'broadcast'"));
        // Spelled in two pieces so this assertion does not match itself.
        let widened = concat!("kind IN", " (");
        assert!(
            !webhook.contains(widened),
            "the sender must claim exactly one kind; a widened predicate would \
             let it drain the relay's feed"
        );
    }

    #[test]
    fn webhook_lease_seconds_clamps_to_safe_bounds() {
        assert_eq!(clamp_webhook_lease_seconds(0), MIN_WEBHOOK_LEASE_SECONDS);
        assert_eq!(clamp_webhook_lease_seconds(-10), MIN_WEBHOOK_LEASE_SECONDS);
        assert_eq!(
            clamp_webhook_lease_seconds(MAX_WEBHOOK_LEASE_SECONDS + 100),
            MAX_WEBHOOK_LEASE_SECONDS
        );
        assert_eq!(
            clamp_webhook_lease_seconds(DEFAULT_WEBHOOK_LEASE_SECONDS),
            120
        );
    }

    #[test]
    fn default_webhook_lease_covers_default_batch_timeout() {
        // Default claim batch (16) × default request timeout (5 s) = 80 s.
        const {
            assert!(DEFAULT_WEBHOOK_LEASE_SECONDS > 16 * 5);
            assert!(DEFAULT_WEBHOOK_LEASE_SECONDS <= MAX_WEBHOOK_LEASE_SECONDS);
        }
    }

    /// #6746: retention must never name a status that is still a delivery to
    /// make. Spelled from the function's own SQL so a widened status list (or a
    /// dropped status filter) is RED here, before any database exists.
    #[test]
    fn purge_names_only_finished_statuses() {
        let webhook = include_str!("webhook.rs");
        let start = webhook
            .find("pub async fn purge_finished_webhook_deliveries(")
            .expect("purge fn");
        let body = &webhook[start..];
        let end = body.find("Ok(result.rows_affected())").expect("purge end");
        let sql = &body[..end];
        assert!(sql.contains(concat!("status IN ('done',", " 'failed')")));
        assert!(!sql.contains(concat!("'pend", "ing'")));
        assert!(!sql.contains(concat!("'process", "ing'")));
        assert!(sql.contains(concat!("kind = 'webhook", "_delivery'")));
    }

    #[test]
    fn reclaim_sql_checks_expired_lease_timestamp() {
        let webhook = include_str!("webhook.rs");
        // Spelled in two pieces so this assertion does not match itself.
        let predicate = concat!(
            "(lease_expires_at IS NOT NULL",
            " AND lease_expires_at <= now())"
        );
        assert!(
            webhook.contains(predicate),
            "reclaim_stuck_webhook_deliveries must reclaim rows whose lease_expires_at has passed"
        );
    }

    #[test]
    fn message_created_switch_defaults_off_and_accepts_only_lowercase_true() {
        assert!(message_created_enabled_from_value(Some("true")));
        assert!(message_created_enabled_from_value(Some(" true ")));
        for off in [None, Some(""), Some("false"), Some("1"), Some("TRUE")] {
            assert!(!message_created_enabled_from_value(off), "{off:?}");
        }
    }

    #[test]
    fn lifecycle_events_switch_defaults_off_and_accepts_only_lowercase_true() {
        assert!(lifecycle_events_enabled_from_value(Some("true")));
        assert!(lifecycle_events_enabled_from_value(Some(" true ")));
        for off in [None, Some(""), Some("false"), Some("1"), Some("TRUE")] {
            assert!(!lifecycle_events_enabled_from_value(off), "{off:?}");
        }
    }
}
