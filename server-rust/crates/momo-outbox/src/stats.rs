//! Aggregate outbox queue depth, oldest pending age, and recent failure counts
//! for worker heartbeats (ADR-0234 D2 · #6713).
//!
//! Lives in `momo-outbox` so invariant #3 ("one crate owns all `outbox` SQL")
//! remains intact. Every query returns three aggregate `bigint` numbers only —
//! never tenant IDs, bodies, or error text.

use sqlx::PgPool;

use crate::agent_job::WORKER_JOB_METHODS;

/// Aggregate queue counters for one worker feed (zero tenant identifiers or text).
///
/// Every number comes from rows still **waiting** (`status = 'pending'`) only, so each query
/// stays on the `outbox_pending_idx` partial index (`(kind, available_at, id) WHERE status =
/// 'pending'`) and never walks finished (`done` / `failed`) history, which holds a day of frames
/// and every agent's job there ever was ([`crate::forget`]). `recent_failures` therefore counts
/// waiting rows that already failed at least once and are backing off for a retry (`attempts > 0`);
/// rows that gave up for good (`failed`) are finished and not counted here.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct OutboxQueueStats {
    pub pending: i64,
    pub oldest_pending_seconds: i64,
    pub recent_failures: i64,
}

/// Per-statement time limit (milliseconds) for every queue-stats query. Set with
/// `set_config('statement_timeout', …, true)` inside the query's own transaction so the limit
/// never leaks onto the pooled connection. A heartbeat whose stats query hits it reports
/// `degraded` (`db_error`) instead of piling slow scans onto the database.
pub const QUEUE_STATS_STATEMENT_TIMEOUT_MS: u64 = 2_000;

/// `momo-relay` feed (`kind = 'broadcast'`), waiting rows only.
pub const BROADCAST_QUEUE_STATS_SQL: &str = "SELECT COUNT(*)::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at)))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER (WHERE attempts > 0)::bigint \
       FROM outbox \
      WHERE kind = 'broadcast' \
        AND status = 'pending'";

/// `momo-webhook-sender` feed (`kind = 'webhook_delivery'`), waiting rows only.
pub const WEBHOOK_QUEUE_STATS_SQL: &str = "SELECT COUNT(*)::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at)))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER (WHERE attempts > 0)::bigint \
       FROM outbox \
      WHERE kind = 'webhook_delivery' \
        AND status = 'pending'";

/// `momo-notifier` feed (`kind IN ('push_candidate', 'push_system')`), waiting rows only.
/// Deferred `push_candidate` rows (`available_at > now()`, e.g. phone delay) are excluded so
/// intentional notification delays do not register as backlog.
pub const PUSH_QUEUE_STATS_SQL: &str = "SELECT COUNT(*)::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM ( \
                now() - MIN( \
                  CASE WHEN kind = 'push_candidate' THEN GREATEST(created_at, available_at) \
                       ELSE created_at END \
                ) \
              ))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER (WHERE attempts > 0)::bigint \
       FROM outbox \
      WHERE kind IN ('push_candidate', 'push_system') \
        AND status = 'pending' \
        AND (kind = 'push_system' OR available_at <= now())";

/// `momo-agent-worker` feed (`kind = 'agent_job'` and worker methods only), waiting rows only.
pub const AGENT_JOB_QUEUE_STATS_SQL: &str = "SELECT COUNT(*)::bigint, \
            COALESCE( \
              GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - MIN(created_at)))))::bigint, \
              0 \
            ), \
            COUNT(*) FILTER (WHERE attempts > 0)::bigint \
       FROM outbox \
      WHERE kind = 'agent_job' \
        AND status = 'pending' \
        AND method = ANY($1)";

/// Every queue-stats statement with its label (the PG plan test walks this list).
pub const QUEUE_STATS_QUERIES: [(&str, &str); 4] = [
    ("broadcast", BROADCAST_QUEUE_STATS_SQL),
    ("webhook", WEBHOOK_QUEUE_STATS_SQL),
    ("push", PUSH_QUEUE_STATS_SQL),
    ("agent_job", AGENT_JOB_QUEUE_STATS_SQL),
];

/// The worker job methods bound to [`AGENT_JOB_QUEUE_STATS_SQL`]'s `$1`.
pub fn agent_job_stats_methods() -> Vec<String> {
    WORKER_JOB_METHODS.map(str::to_string).to_vec()
}

fn statement_timeout_setting() -> String {
    format!("{QUEUE_STATS_STATEMENT_TIMEOUT_MS}ms")
}

async fn run_stats_query(
    pool: &PgPool,
    sql: &'static str,
    methods: Option<Vec<String>>,
) -> Result<OutboxQueueStats, sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('statement_timeout', $1, true)")
        .bind(statement_timeout_setting())
        .execute(&mut *tx)
        .await?;
    let query = sqlx::query_as::<_, (i64, i64, i64)>(sql);
    let query = match methods {
        Some(methods) => query.bind(methods),
        None => query,
    };
    let (pending, oldest, failures) = query.fetch_one(&mut *tx).await?;
    tx.commit().await?;

    Ok(OutboxQueueStats {
        pending: pending.max(0),
        oldest_pending_seconds: oldest.max(0),
        recent_failures: failures.max(0),
    })
}

/// Queue stats for `momo-relay` (`kind = 'broadcast'`).
pub async fn query_broadcast_queue_stats(pool: &PgPool) -> Result<OutboxQueueStats, sqlx::Error> {
    run_stats_query(pool, BROADCAST_QUEUE_STATS_SQL, None).await
}

/// Queue stats for `momo-webhook-sender` (`kind = 'webhook_delivery'`).
pub async fn query_webhook_queue_stats(pool: &PgPool) -> Result<OutboxQueueStats, sqlx::Error> {
    run_stats_query(pool, WEBHOOK_QUEUE_STATS_SQL, None).await
}

/// Queue stats for `momo-notifier` (`kind IN ('push_candidate', 'push_system')`).
pub async fn query_push_queue_stats(pool: &PgPool) -> Result<OutboxQueueStats, sqlx::Error> {
    run_stats_query(pool, PUSH_QUEUE_STATS_SQL, None).await
}

/// Queue stats for `momo-agent-worker` (`kind = 'agent_job'` and worker methods only).
pub async fn query_agent_job_queue_stats(pool: &PgPool) -> Result<OutboxQueueStats, sqlx::Error> {
    run_stats_query(
        pool,
        AGENT_JOB_QUEUE_STATS_SQL,
        Some(agent_job_stats_methods()),
    )
    .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stats_queries_are_disjoint_by_kind_and_never_project_tenant_or_error_text() {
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
            .contains("and method = any($1)"));

        for (label, sql) in QUEUE_STATS_QUERIES {
            let lower = sql.to_ascii_lowercase();
            for forbidden in ["payload", "last_error", "workspace_id", "partition_key"] {
                assert!(
                    !lower.contains(forbidden),
                    "{label} stats SQL must not reference `{forbidden}`"
                );
            }
        }
    }

    /// Review M1 (#6713): the stats SQL reads waiting rows only, through the condition the
    /// `outbox_pending_idx` partial index is built on. Finished rows (`done` / `failed`) and
    /// their `processed_at` are never touched. The live plan check is the PG test
    /// `queue_stats_queries_use_the_pending_partial_index`.
    #[test]
    fn stats_queries_read_only_waiting_rows_on_the_pending_index_condition() {
        for (label, sql) in QUEUE_STATS_QUERIES {
            let lower = sql.to_ascii_lowercase();
            assert!(
                lower.contains("and status = 'pending'"),
                "{label} stats SQL must filter `status = 'pending'` in WHERE"
            );
            for forbidden in [
                "'failed'",
                "'done'",
                "'processing'",
                "processed_at",
                "filter (where status",
            ] {
                assert!(
                    !lower.contains(forbidden),
                    "{label} stats SQL must not read finished rows (`{forbidden}`)"
                );
            }
        }
    }

    #[test]
    fn statement_timeout_is_a_bounded_named_limit() {
        assert!((100..=10_000).contains(&QUEUE_STATS_STATEMENT_TIMEOUT_MS));
        assert_eq!(statement_timeout_setting(), "2000ms");
        assert_eq!(
            agent_job_stats_methods(),
            WORKER_JOB_METHODS.map(str::to_string).to_vec()
        );
    }
}
