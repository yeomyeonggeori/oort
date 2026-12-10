//! Aggregate outbox queue depth, oldest pending age, and recent failure counts
//! for worker heartbeats (ADR-0234 D2 · #6713).
//!
//! Lives in `momo-outbox` so invariant #3 ("one crate owns all `outbox` SQL")
//! remains intact. Every query returns three aggregate `bigint` numbers only —
//! never tenant IDs, bodies, or error text.

use sqlx::PgPool;

use crate::agent_job::WORKER_JOB_METHODS;

/// Aggregate queue counters for one worker feed (zero tenant identifiers or text).
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OutboxQueueStats {
    pub pending: i64,
    pub oldest_pending_seconds: i64,
    pub recent_failures: i64,
}

const BROADCAST_QUEUE_STATS_SQL: &str =
    "SELECT COUNT(*) FILTER (WHERE status = 'pending')::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'pending')))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER ( \
              WHERE status = 'failed' \
                AND processed_at >= now() - ($1::int * interval '1 second') \
            )::bigint \
       FROM outbox \
      WHERE kind = 'broadcast'";

const WEBHOOK_QUEUE_STATS_SQL: &str =
    "SELECT COUNT(*) FILTER (WHERE status = 'pending')::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'pending')))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER ( \
              WHERE status = 'failed' \
                AND processed_at >= now() - ($1::int * interval '1 second') \
            )::bigint \
       FROM outbox \
      WHERE kind = 'webhook_delivery'";

const PUSH_QUEUE_STATS_SQL: &str = "SELECT COUNT(*) FILTER ( \
              WHERE status = 'pending' \
                AND (kind = 'push_system' OR available_at <= now()) \
            )::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ( \
                now() - MIN( \
                  CASE WHEN kind = 'push_candidate' THEN GREATEST(created_at, available_at) \
                       ELSE created_at END \
                ) FILTER ( \
                  WHERE status = 'pending' \
                    AND (kind = 'push_system' OR available_at <= now()) \
                ) \
              ))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER ( \
              WHERE status = 'failed' \
                AND processed_at >= now() - ($1::int * interval '1 second') \
            )::bigint \
       FROM outbox \
      WHERE kind IN ('push_candidate', 'push_system')";

const AGENT_JOB_QUEUE_STATS_SQL: &str =
    "SELECT COUNT(*) FILTER (WHERE status = 'pending')::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at) FILTER (WHERE status = 'pending')))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER ( \
              WHERE status = 'failed' \
                AND processed_at >= now() - ($1::int * interval '1 second') \
            )::bigint \
       FROM outbox \
      WHERE kind = 'agent_job' \
        AND method = ANY($2)";

fn clamp_window_secs(window_secs: i64) -> i32 {
    window_secs.clamp(1, 86_400) as i32
}

/// Queue stats for `momo-relay` (`kind = 'broadcast'`).
pub async fn query_broadcast_queue_stats(
    pool: &PgPool,
    failure_window_secs: i64,
) -> Result<OutboxQueueStats, sqlx::Error> {
    let (pending, oldest, failures): (i64, i64, i64) = sqlx::query_as(BROADCAST_QUEUE_STATS_SQL)
        .bind(clamp_window_secs(failure_window_secs))
        .fetch_one(pool)
        .await?;

    Ok(OutboxQueueStats {
        pending: pending.max(0),
        oldest_pending_seconds: oldest.max(0),
        recent_failures: failures.max(0),
    })
}

/// Queue stats for `momo-webhook-sender` (`kind = 'webhook_delivery'`).
pub async fn query_webhook_queue_stats(
    pool: &PgPool,
    failure_window_secs: i64,
) -> Result<OutboxQueueStats, sqlx::Error> {
    let (pending, oldest, failures): (i64, i64, i64) = sqlx::query_as(WEBHOOK_QUEUE_STATS_SQL)
        .bind(clamp_window_secs(failure_window_secs))
        .fetch_one(pool)
        .await?;

    Ok(OutboxQueueStats {
        pending: pending.max(0),
        oldest_pending_seconds: oldest.max(0),
        recent_failures: failures.max(0),
    })
}

/// Queue stats for `momo-notifier` (`kind IN ('push_candidate', 'push_system')`).
/// Deferred `push_candidate` rows (`available_at > now()`, e.g. phone delay) are
/// excluded so intentional notification delays do not register as backlog.
pub async fn query_push_queue_stats(
    pool: &PgPool,
    failure_window_secs: i64,
) -> Result<OutboxQueueStats, sqlx::Error> {
    let (pending, oldest, failures): (i64, i64, i64) = sqlx::query_as(PUSH_QUEUE_STATS_SQL)
        .bind(clamp_window_secs(failure_window_secs))
        .fetch_one(pool)
        .await?;

    Ok(OutboxQueueStats {
        pending: pending.max(0),
        oldest_pending_seconds: oldest.max(0),
        recent_failures: failures.max(0),
    })
}

/// Queue stats for `momo-agent-worker` (`kind = 'agent_job'` and worker methods only).
pub async fn query_agent_job_queue_stats(
    pool: &PgPool,
    failure_window_secs: i64,
) -> Result<OutboxQueueStats, sqlx::Error> {
    let (pending, oldest, failures): (i64, i64, i64) = sqlx::query_as(AGENT_JOB_QUEUE_STATS_SQL)
        .bind(clamp_window_secs(failure_window_secs))
        .bind(&WORKER_JOB_METHODS[..])
        .fetch_one(pool)
        .await?;

    Ok(OutboxQueueStats {
        pending: pending.max(0),
        oldest_pending_seconds: oldest.max(0),
        recent_failures: failures.max(0),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_queries_are_disjoint_by_kind_and_never_project_tenant_or_error_text() {
        let queries = [
            ("broadcast", BROADCAST_QUEUE_STATS_SQL),
            ("webhook", WEBHOOK_QUEUE_STATS_SQL),
            ("push", PUSH_QUEUE_STATS_SQL),
            ("agent_job", AGENT_JOB_QUEUE_STATS_SQL),
        ];
        assert!(BROADCAST_QUEUE_STATS_SQL
            .to_ascii_lowercase()
            .contains("where kind = 'broadcast'"));
        assert!(WEBHOOK_QUEUE_STATS_SQL
            .to_ascii_lowercase()
            .contains("where kind = 'webhook_delivery'"));
        assert!(PUSH_QUEUE_STATS_SQL
            .to_ascii_lowercase()
            .contains("where kind in ('push_candidate', 'push_system')"));
        assert!(AGENT_JOB_QUEUE_STATS_SQL
            .to_ascii_lowercase()
            .contains("where kind = 'agent_job'"));
        assert!(AGENT_JOB_QUEUE_STATS_SQL
            .to_ascii_lowercase()
            .contains("and method = any($2)"));

        for (label, sql) in queries {
            let lower = sql.to_ascii_lowercase();
            for forbidden in ["payload", "last_error", "workspace_id", "partition_key"] {
                assert!(
                    !lower.contains(forbidden),
                    "{label} stats SQL must not reference `{forbidden}`"
                );
            }
        }
    }

    #[test]
    fn window_seconds_is_clamped_to_safe_bounds() {
        assert_eq!(clamp_window_secs(-10), 1);
        assert_eq!(clamp_window_secs(0), 1);
        assert_eq!(clamp_window_secs(900), 900);
        assert_eq!(clamp_window_secs(999_999), 86_400);
    }
}
