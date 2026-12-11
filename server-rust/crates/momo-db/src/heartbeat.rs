//! Installation-wide worker heartbeat table (`worker_heartbeat`, ADR-0234 D2 · #6713).
//!
//! Every background worker (`relay`, `webhook-sender`, `notifier`, `agent-worker`)
//! upserts a single row keyed by its closed service name with its latest beat
//! timestamp and aggregate queue/failure counts.
//!
//! Security boundary:
//! * No workspace, channel, member, URL, secret, or raw error text column exists.
//! * `service`, `status`, and `last_error_code` are closed Rust enums mirrored by
//!   PostgreSQL `CHECK` constraints.
//! * `momo_relay`, `momo_worker`, and `momo_notifier` hold `SELECT, INSERT, UPDATE`
//!   only (no `DELETE` / `TRUNCATE`); `momo_app` holds `SELECT` only.

use std::time::Duration;

use sqlx::{PgPool, Row};

/// Default worker heartbeat cadence (seconds). One third of the 90s stale threshold.
pub const DEFAULT_HEARTBEAT_INTERVAL_SECS: u64 = 30;

/// Default staleness threshold (seconds, ADR-0234 D2 · H4). A worker whose last beat
/// is strictly older than this threshold (`last_seen_seconds > 90`) is treated as `down`.
pub const DEFAULT_HEARTBEAT_STALE_SECS: i64 = 90;

/// Drain-progress threshold (seconds) for `relay`. The relay beats from a task beside its drain
/// loop, so a fresh beat alone does not prove messages move. Each beat also carries how long ago
/// the drain loop last finished one iteration; when that is strictly older than this threshold the
/// relay is judged stopped (`down`) even though its beat is fresh (review M3 · #6713).
pub const DEFAULT_RELAY_DRAIN_STALL_SECS: i64 = 300;

/// Default queue age threshold (seconds) above which a live worker reports `degraded`.
pub const DEFAULT_LAG_DEGRADED_SECS: i64 = 60;

/// Closed set of background worker names persisted in `public.worker_heartbeat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub enum WorkerService {
    Relay,
    WebhookSender,
    Notifier,
    AgentWorker,
}

impl WorkerService {
    pub const ALL: [WorkerService; 4] = [
        WorkerService::Relay,
        WorkerService::WebhookSender,
        WorkerService::Notifier,
        WorkerService::AgentWorker,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            WorkerService::Relay => "relay",
            WorkerService::WebhookSender => "webhook-sender",
            WorkerService::Notifier => "notifier",
            WorkerService::AgentWorker => "agent-worker",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "relay" => Some(WorkerService::Relay),
            "webhook-sender" => Some(WorkerService::WebhookSender),
            "notifier" => Some(WorkerService::Notifier),
            "agent-worker" => Some(WorkerService::AgentWorker),
            _ => None,
        }
    }
}

/// Closed status word recorded by a worker on its heartbeat row.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeartbeatStatus {
    Ok,
    Degraded,
    Down,
}

impl HeartbeatStatus {
    pub const fn as_str(self) -> &'static str {
        match self {
            HeartbeatStatus::Ok => "ok",
            HeartbeatStatus::Degraded => "degraded",
            HeartbeatStatus::Down => "down",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "ok" => Some(HeartbeatStatus::Ok),
            "degraded" => Some(HeartbeatStatus::Degraded),
            "down" => Some(HeartbeatStatus::Down),
            _ => None,
        }
    }
}

/// Closed error-category code recorded on `worker_heartbeat.last_error_code`.
/// Raw exception text, URLs, hostnames, and tenant identifiers are never stored.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HeartbeatErrorCode {
    DbError,
    UpstreamError,
    PublishFailed,
    DeliveryFailed,
    PushFailed,
    JobFailed,
    QueueLagging,
}

impl HeartbeatErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            HeartbeatErrorCode::DbError => "db_error",
            HeartbeatErrorCode::UpstreamError => "upstream_error",
            HeartbeatErrorCode::PublishFailed => "publish_failed",
            HeartbeatErrorCode::DeliveryFailed => "delivery_failed",
            HeartbeatErrorCode::PushFailed => "push_failed",
            HeartbeatErrorCode::JobFailed => "job_failed",
            HeartbeatErrorCode::QueueLagging => "queue_lagging",
        }
    }

    pub fn parse(raw: &str) -> Option<Self> {
        match raw {
            "db_error" => Some(HeartbeatErrorCode::DbError),
            "upstream_error" => Some(HeartbeatErrorCode::UpstreamError),
            "publish_failed" => Some(HeartbeatErrorCode::PublishFailed),
            "delivery_failed" => Some(HeartbeatErrorCode::DeliveryFailed),
            "push_failed" => Some(HeartbeatErrorCode::PushFailed),
            "job_failed" => Some(HeartbeatErrorCode::JobFailed),
            "queue_lagging" => Some(HeartbeatErrorCode::QueueLagging),
            _ => None,
        }
    }
}

/// Payload one worker writes to its single row in `public.worker_heartbeat`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkerHeartbeatUpdate {
    pub service: WorkerService,
    pub status: HeartbeatStatus,
    pub pending_count: i64,
    pub oldest_pending_seconds: i64,
    pub recent_failure_count: i64,
    pub last_error_code: Option<HeartbeatErrorCode>,
    /// Whole seconds since the worker's drain loop last finished one iteration, measured on the
    /// worker's monotonic clock at beat time. Only `relay` reports it; `None` for the others.
    /// Stored as `now() - age` so the reader judges it with the database clock.
    pub drain_progress_age_seconds: Option<i64>,
}

impl WorkerHeartbeatUpdate {
    /// Build a heartbeat update from aggregate queue counters using closed status/code rules.
    pub fn from_queue_stats(
        service: WorkerService,
        pending_count: i64,
        oldest_pending_seconds: i64,
        recent_failure_count: i64,
        lag_degraded_seconds: i64,
        failure_code: HeartbeatErrorCode,
    ) -> Self {
        let pending = pending_count.max(0);
        let oldest = oldest_pending_seconds.max(0);
        let failures = recent_failure_count.max(0);
        let lag_threshold = lag_degraded_seconds.max(1);

        let (status, last_error_code) = if pending > 0 && oldest >= lag_threshold {
            (
                HeartbeatStatus::Degraded,
                Some(HeartbeatErrorCode::QueueLagging),
            )
        } else if failures > 0 {
            (HeartbeatStatus::Degraded, Some(failure_code))
        } else {
            (HeartbeatStatus::Ok, None)
        };

        Self {
            service,
            status,
            pending_count: pending,
            oldest_pending_seconds: oldest,
            recent_failure_count: failures,
            last_error_code,
            drain_progress_age_seconds: None,
        }
    }

    /// Attach the drain-progress age (seconds since the last finished drain iteration).
    pub fn with_drain_progress_age(mut self, age_seconds: i64) -> Self {
        self.drain_progress_age_seconds = Some(age_seconds.max(0));
        self
    }

    /// Build a degraded heartbeat when the worker is alive but its queue stats query failed.
    pub fn stats_error(service: WorkerService) -> Self {
        Self {
            service,
            status: HeartbeatStatus::Degraded,
            pending_count: 0,
            oldest_pending_seconds: 0,
            recent_failure_count: 0,
            last_error_code: Some(HeartbeatErrorCode::DbError),
            drain_progress_age_seconds: None,
        }
    }
}

/// In-process drain-progress marker shared by a drain loop and its heartbeat task.
///
/// The drain loop calls [`DrainProgress::mark`] after every finished iteration; the heartbeat task
/// reads [`DrainProgress::age_seconds`] and sends it with the beat. A drain loop that hangs or
/// keeps failing stops marking, so the age grows while the beat stays fresh.
#[derive(Debug)]
pub struct DrainProgress {
    last: std::sync::Mutex<std::time::Instant>,
}

impl Default for DrainProgress {
    fn default() -> Self {
        Self::new()
    }
}

impl DrainProgress {
    /// Start the clock now (a loop that never finishes an iteration still ages from here).
    pub fn new() -> Self {
        Self {
            last: std::sync::Mutex::new(std::time::Instant::now()),
        }
    }

    /// Record that one drain iteration just finished.
    pub fn mark(&self) {
        self.mark_at(std::time::Instant::now());
    }

    /// [`Self::mark`] with an injected clock (tests).
    pub fn mark_at(&self, at: std::time::Instant) {
        let mut last = self
            .last
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if at > *last {
            *last = at;
        }
    }

    /// Whole seconds since the last finished iteration.
    pub fn age_seconds(&self) -> i64 {
        self.age_seconds_at(std::time::Instant::now())
    }

    /// [`Self::age_seconds`] with an injected clock (tests).
    pub fn age_seconds_at(&self, now: std::time::Instant) -> i64 {
        let last = *self
            .last
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        i64::try_from(now.saturating_duration_since(last).as_secs()).unwrap_or(i64::MAX)
    }
}

/// Row read back by `momo-server` (`momo_app`, `SELECT` only).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WorkerHeartbeatRow {
    pub service: WorkerService,
    pub status: HeartbeatStatus,
    pub pending_count: i64,
    pub oldest_pending_seconds: i64,
    pub recent_failure_count: i64,
    pub last_error_code: Option<HeartbeatErrorCode>,
    /// Elapsed whole seconds since `last_seen_at`, computed by PostgreSQL `now()`.
    pub last_seen_seconds: i64,
    /// Elapsed whole seconds since `last_drain_progress_at` (database clock); `None` when the
    /// worker does not report drain progress.
    pub drain_progress_age_seconds: Option<i64>,
}

/// Default worker heartbeat interval as a [`Duration`].
pub const fn default_heartbeat_interval() -> Duration {
    Duration::from_secs(DEFAULT_HEARTBEAT_INTERVAL_SECS)
}

/// Upsert one worker's heartbeat row. Requires `SELECT, INSERT, UPDATE` on
/// `public.worker_heartbeat` (never `DELETE` or `TRUNCATE`).
pub async fn upsert_worker_heartbeat(
    pool: &PgPool,
    update: &WorkerHeartbeatUpdate,
) -> Result<(), sqlx::Error> {
    sqlx::query(
        "INSERT INTO public.worker_heartbeat \
           (service, last_seen_at, status, pending_count, oldest_pending_seconds, \
            recent_failure_count, last_error_code, last_drain_progress_at, updated_at) \
         VALUES ($1, now(), $2, $3, $4, $5, $6, now() - ($7::bigint * interval '1 second'), now()) \
         ON CONFLICT (service) DO UPDATE \
           SET last_seen_at = now(), \
               status = EXCLUDED.status, \
               pending_count = EXCLUDED.pending_count, \
               oldest_pending_seconds = EXCLUDED.oldest_pending_seconds, \
               recent_failure_count = EXCLUDED.recent_failure_count, \
               last_error_code = EXCLUDED.last_error_code, \
               last_drain_progress_at = EXCLUDED.last_drain_progress_at, \
               updated_at = now()",
    )
    .bind(update.service.as_str())
    .bind(update.status.as_str())
    .bind(update.pending_count.max(0))
    .bind(update.oldest_pending_seconds.max(0))
    .bind(update.recent_failure_count.max(0))
    .bind(update.last_error_code.map(HeartbeatErrorCode::as_str))
    .bind(update.drain_progress_age_seconds.map(|age| age.max(0)))
    .execute(pool)
    .await?;
    Ok(())
}

/// Read all recorded worker heartbeats (used by `momo-server` under `momo_app` `SELECT`).
pub async fn list_worker_heartbeats(pool: &PgPool) -> Result<Vec<WorkerHeartbeatRow>, sqlx::Error> {
    let rows = sqlx::query(
        "SELECT service, \
                status, \
                pending_count, \
                oldest_pending_seconds, \
                recent_failure_count, \
                last_error_code, \
                GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - last_seen_at))))::bigint AS last_seen_seconds, \
                CASE WHEN last_drain_progress_at IS NULL THEN NULL \
                     ELSE GREATEST(0, FLOOR(EXTRACT(EPOCH FROM (now() - last_drain_progress_at))))::bigint \
                END AS drain_progress_age_seconds \
           FROM public.worker_heartbeat \
          ORDER BY service",
    )
    .fetch_all(pool)
    .await?;

    let mut out = Vec::with_capacity(rows.len());
    for row in rows {
        let service_raw: String = row.try_get("service")?;
        let Some(service) = WorkerService::parse(&service_raw) else {
            continue;
        };
        let status_raw: String = row.try_get("status")?;
        let status = HeartbeatStatus::parse(&status_raw).unwrap_or(HeartbeatStatus::Down);
        let pending_count: i64 = row.try_get::<i64, _>("pending_count")?.max(0);
        let oldest_pending_seconds: i64 = row.try_get::<i64, _>("oldest_pending_seconds")?.max(0);
        let recent_failure_count: i64 = row.try_get::<i64, _>("recent_failure_count")?.max(0);
        let error_code_raw: Option<String> = row.try_get("last_error_code")?;
        let last_error_code = error_code_raw
            .as_deref()
            .and_then(HeartbeatErrorCode::parse);
        let last_seen_seconds: i64 = row.try_get::<i64, _>("last_seen_seconds")?.max(0);
        let drain_progress_age_seconds: Option<i64> = row
            .try_get::<Option<i64>, _>("drain_progress_age_seconds")?
            .map(|age| age.max(0));

        out.push(WorkerHeartbeatRow {
            service,
            status,
            pending_count,
            oldest_pending_seconds,
            recent_failure_count,
            last_error_code,
            last_seen_seconds,
            drain_progress_age_seconds,
        });
    }
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn closed_enums_round_trip_and_reject_unknown_values() {
        for service in WorkerService::ALL {
            assert_eq!(WorkerService::parse(service.as_str()), Some(service));
        }
        assert_eq!(WorkerService::parse("unknown"), None);
        assert_eq!(WorkerService::parse("workspace-123"), None);

        for status in [
            HeartbeatStatus::Ok,
            HeartbeatStatus::Degraded,
            HeartbeatStatus::Down,
        ] {
            assert_eq!(HeartbeatStatus::parse(status.as_str()), Some(status));
        }
        assert_eq!(HeartbeatStatus::parse("healthy"), None);

        for code in [
            HeartbeatErrorCode::DbError,
            HeartbeatErrorCode::UpstreamError,
            HeartbeatErrorCode::PublishFailed,
            HeartbeatErrorCode::DeliveryFailed,
            HeartbeatErrorCode::PushFailed,
            HeartbeatErrorCode::JobFailed,
            HeartbeatErrorCode::QueueLagging,
        ] {
            assert_eq!(HeartbeatErrorCode::parse(code.as_str()), Some(code));
        }
        assert_eq!(
            HeartbeatErrorCode::parse("sqlx: connection refused at https://secret.invalid"),
            None
        );
    }

    #[test]
    fn queue_stats_classify_ok_lagging_and_recent_failures_and_clamp_negatives() {
        let healthy = WorkerHeartbeatUpdate::from_queue_stats(
            WorkerService::Relay,
            -5,
            -10,
            -2,
            60,
            HeartbeatErrorCode::PublishFailed,
        );
        assert_eq!(healthy.status, HeartbeatStatus::Ok);
        assert_eq!(healthy.pending_count, 0);
        assert_eq!(healthy.oldest_pending_seconds, 0);
        assert_eq!(healthy.recent_failure_count, 0);
        assert_eq!(healthy.last_error_code, None);

        let lagging = WorkerHeartbeatUpdate::from_queue_stats(
            WorkerService::Relay,
            3,
            60,
            0,
            60,
            HeartbeatErrorCode::PublishFailed,
        );
        assert_eq!(lagging.status, HeartbeatStatus::Degraded);
        assert_eq!(
            lagging.last_error_code,
            Some(HeartbeatErrorCode::QueueLagging)
        );

        let failing = WorkerHeartbeatUpdate::from_queue_stats(
            WorkerService::WebhookSender,
            0,
            0,
            2,
            60,
            HeartbeatErrorCode::DeliveryFailed,
        );
        assert_eq!(failing.status, HeartbeatStatus::Degraded);
        assert_eq!(
            failing.last_error_code,
            Some(HeartbeatErrorCode::DeliveryFailed)
        );
    }

    #[test]
    fn drain_progress_ages_until_marked_and_never_moves_backwards() {
        let progress = DrainProgress::new();
        let start = std::time::Instant::now();
        progress.mark_at(start);
        let later = start + std::time::Duration::from_secs(301);
        assert_eq!(progress.age_seconds_at(later), 301);
        // An older mark never rewinds the marker.
        progress.mark_at(start);
        assert_eq!(progress.age_seconds_at(later), 301);
        progress.mark_at(later);
        assert_eq!(progress.age_seconds_at(later), 0);

        let update = WorkerHeartbeatUpdate::from_queue_stats(
            WorkerService::Relay,
            0,
            0,
            0,
            60,
            HeartbeatErrorCode::PublishFailed,
        );
        assert_eq!(update.drain_progress_age_seconds, None);
        assert_eq!(
            update
                .with_drain_progress_age(-4)
                .drain_progress_age_seconds,
            Some(0)
        );
    }

    #[test]
    fn heartbeat_sql_never_deletes_truncates_or_touches_tenant_tables() {
        let src = include_str!("heartbeat.rs");
        let prod = src.split("#[cfg(test)]").next().unwrap_or(src);
        let lower = prod.to_ascii_lowercase();
        assert!(
            lower.contains("insert into public.worker_heartbeat"),
            "must upsert into public.worker_heartbeat"
        );
        assert!(
            lower.contains("on conflict (service) do update"),
            "must upsert by closed service PK"
        );
        for forbidden in [
            "delete from",
            "truncate ",
            "workspace_id",
            "channel_id",
            "member_id",
            "from workspace",
            "from member",
            "from channel",
            "from message",
        ] {
            assert!(
                !lower.contains(forbidden),
                "heartbeat.rs must not reference `{forbidden}`"
            );
        }
    }
}
