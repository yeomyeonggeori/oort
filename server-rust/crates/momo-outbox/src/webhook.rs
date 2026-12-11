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
}
