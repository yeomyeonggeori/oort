//! Installation alert probe (ADR-0234 D4 관측 경로 분리 · #7063): reads the worker heartbeats
//! (`momo_db::list_worker_heartbeats`) and the migration ledger with the sender's own role, so
//! it works while the api is down. Existing thresholds only, judged from the counters
//! (`queue_lagging` hides a failure code). A lost beat is abnormal only for the sender itself
//! (D4 「박동이 끊기거나」); a failed read is unknown, never normal; privileges stay as they are.

use std::collections::BTreeSet;
use std::path::Path;

use momo_db::{HeartbeatErrorCode, PgPool, WorkerHeartbeatRow as Row, WorkerService};
use momo_db::{DEFAULT_HEARTBEAT_STALE_SECS as STALE_SECS, DEFAULT_LAG_DEGRADED_SECS as LAG_SECS};

use crate::alert_gate::Observation;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum AlertKind {
    RelayLagging,
    WebhookSenderStalled,
    PushFailing,
    AgentWorkerStalled,
    MigrationMismatch,
}

pub const WORKER_KINDS: [(AlertKind, WorkerService); 4] = [
    (AlertKind::RelayLagging, WorkerService::Relay),
    (
        AlertKind::WebhookSenderStalled,
        WorkerService::WebhookSender,
    ),
    (AlertKind::PushFailing, WorkerService::Notifier),
    (AlertKind::AgentWorkerStalled, WorkerService::AgentWorker),
];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProbeFailure {
    /// SQLSTATE 42501 for the connected role: reported, never granted.
    PermissionDenied,
    Database,
    /// A non-sender worker's row is missing or older than the stale threshold.
    NoFreshBeat,
    /// The worker beat, but its own queue-stats query failed (`db_error`).
    WorkerStatsFailed,
    MigrationsDir,
}

/// `Ok(true)` abnormal, `Ok(false)` normal, `Err` unknown.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Probe {
    pub kind: AlertKind,
    pub reading: Result<bool, ProbeFailure>,
}

impl Probe {
    pub fn observation(&self) -> Observation {
        match self.reading {
            Ok(true) => Observation::Abnormal,
            Ok(false) => Observation::Normal,
            Err(_) => Observation::Unknown,
        }
    }
}

/// Judge one pass from what was read; [`observe`] only gathers the inputs.
pub fn judge(
    heartbeats: Result<&[Row], ProbeFailure>,
    expected_migrations: Result<i64, ProbeFailure>,
    applied_migrations: Result<i64, ProbeFailure>,
) -> Vec<Probe> {
    let none = BTreeSet::new();
    judge_with_disabled(heartbeats, expected_migrations, applied_migrations, &none)
}

/// Judge one pass excluding `OORT_STATUS_DISABLED_WORKERS` (ADR-0234 증보 #7068 · #7789).
pub fn judge_with_disabled(
    heartbeats: Result<&[Row], ProbeFailure>,
    expected_migrations: Result<i64, ProbeFailure>,
    applied_migrations: Result<i64, ProbeFailure>,
    disabled: &BTreeSet<WorkerService>,
) -> Vec<Probe> {
    let workers = WORKER_KINDS
        .iter()
        .filter(|&&(_, s)| !disabled.contains(&s))
        .map(|&(kind, service)| Probe {
            kind,
            reading: heartbeats.and_then(|rows| worker_reading(service, rows)),
        });
    let migrations = Probe {
        kind: AlertKind::MigrationMismatch,
        reading: expected_migrations.and_then(|expected| Ok(expected != applied_migrations?)),
    };
    workers.chain([migrations]).collect()
}

fn worker_reading(service: WorkerService, rows: &[Row]) -> Result<bool, ProbeFailure> {
    let fresh = rows.iter().find(|row| row.service == service);
    let Some(row) = fresh.filter(|row| row.last_seen_seconds <= STALE_SECS) else {
        return Ok(true);
    };
    if row.last_error_code == Some(HeartbeatErrorCode::DbError) {
        return Err(ProbeFailure::WorkerStatsFailed);
    }
    let lagging = row.pending_count > 0 && row.oldest_pending_seconds >= LAG_SECS;
    Ok(match service {
        WorkerService::Notifier => row.recent_failure_count > 0,
        _ => lagging,
    })
}

/// Count the `NNN_*.sql` files in `dir`: the set `momo-migrate` applies.
pub fn count_migration_files(dir: &Path) -> Result<i64, ProbeFailure> {
    let files = momo_db::migrate::discover_migrations(dir).unwrap_or_default();
    let count = i64::try_from(files.len()).unwrap_or(0);
    (count > 0)
        .then_some(count)
        .ok_or(ProbeFailure::MigrationsDir)
}

/// Read heartbeats and the migration ledger with the pool's own role, then [`judge`].
pub async fn observe(pool: &PgPool, expected: Result<i64, ProbeFailure>) -> Vec<Probe> {
    observe_with_disabled(pool, expected, &BTreeSet::new()).await
}

/// Read heartbeats and the migration ledger while excluding `disabled` workers.
pub async fn observe_with_disabled(
    pool: &PgPool,
    expected: Result<i64, ProbeFailure>,
    disabled: &BTreeSet<WorkerService>,
) -> Vec<Probe> {
    let hb = momo_db::list_worker_heartbeats(pool).await.map_err(failure);
    let ledger = momo_db::sqlx::query_scalar("SELECT count(*)::bigint FROM schema_migrations");
    let applied = ledger.fetch_one(pool).await.map_err(failure);
    judge_with_disabled(hb.as_deref().map_err(|&f| f), expected, applied, disabled)
}

fn failure(error: momo_db::sqlx::Error) -> ProbeFailure {
    match error.as_database_error().and_then(|db| db.code()) {
        Some(code) if code == "42501" => ProbeFailure::PermissionDenied,
        _ => ProbeFailure::Database,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ProbeFailure::*;

    type Readings = Vec<Result<bool, ProbeFailure>>;

    fn row(service: WorkerService, seen: i64, pending: i64, oldest: i64, fails: i64) -> Row {
        Row {
            service,
            status: momo_db::HeartbeatStatus::Ok,
            pending_count: pending,
            oldest_pending_seconds: oldest,
            recent_failure_count: fails,
            last_error_code: None,
            last_seen_seconds: seen,
            drain_progress_age_seconds: Some(1),
        }
    }

    /// Normal at the edges: beats 90 s old, queues 59 s old, retries on the time-judged feeds.
    fn healthy() -> Vec<Row> {
        let fails = |s| 2 * i64::from(s != WorkerService::Notifier);
        WORKER_KINDS
            .map(|(_, s)| row(s, 90, 3, 59, fails(s)))
            .to_vec()
    }

    fn readings(rows: &[Row], expected: i64, applied: i64) -> Readings {
        let probes = judge(Ok(rows), Ok(expected), Ok(applied));
        probes.iter().map(|p| p.reading).collect()
    }

    fn only(index: usize) -> Readings {
        (0..5).map(|i| Ok(i == index)).collect()
    }

    #[test]
    fn four_samples_each_raise_only_their_own_kind() {
        assert_eq!(readings(&healthy(), 7, 7), vec![Ok(false); 5]);
        let samples = [
            row(WorkerService::Relay, 10, 3, 60, 0),
            row(WorkerService::WebhookSender, 91, 0, 0, 0),
            row(WorkerService::Notifier, 10, 0, 0, 1),
            row(WorkerService::AgentWorker, 10, 1, 60, 0),
        ];
        for (index, sample) in samples.into_iter().enumerate() {
            let mut rows = healthy();
            rows[index] = sample;
            assert_eq!(readings(&rows, 7, 7), only(index), "sample {index}");
        }
    }

    #[test]
    fn missing_or_stale_beats_alert_all_enabled_workers_and_skip_disabled() {
        let mut stale = healthy();
        stale.iter_mut().for_each(|row| row.last_seen_seconds = 91);
        let want = vec![Ok(true), Ok(true), Ok(true), Ok(true), Ok(false)];
        assert_eq!(
            (readings(&stale, 7, 7), readings(&[], 7, 7)),
            (want.clone(), want)
        );
        let off = BTreeSet::from([WorkerService::Notifier]);
        let got = judge_with_disabled(Ok(&[]), Ok(7), Ok(7), &off);
        assert!(!got.iter().any(|p| p.kind == AlertKind::PushFailing));
        let rs: Readings = got.iter().map(|p| p.reading).collect();
        assert_eq!(rs, vec![Ok(true), Ok(true), Ok(true), Ok(false)]);
    }

    #[test]
    fn migration_mismatch_is_the_only_candidate_when_counts_differ() {
        assert_eq!(readings(&healthy(), 7, 6), only(4));
        assert_eq!(readings(&healthy(), 6, 7), only(4));
    }

    #[test]
    fn failed_reads_are_unknown_never_normal() {
        let probes = judge(Err(PermissionDenied), Ok(7), Err(Database));
        assert!(probes
            .iter()
            .all(|p| p.observation() == Observation::Unknown));
        assert_eq!(
            (probes[0].reading, probes[4].reading),
            (Err(PermissionDenied), Err(Database))
        );
        let no_dir = judge(Ok(&healthy()), Err(MigrationsDir), Ok(7));
        assert_eq!(no_dir[4].reading, Err(MigrationsDir));
        let mut rows = healthy();
        rows[3].last_error_code = Some(HeartbeatErrorCode::DbError);
        assert_eq!(readings(&rows, 7, 7)[3], Err(WorkerStatsFailed));
        let missing = Path::new("/nonexistent-7063");
        assert_eq!(count_migration_files(missing), Err(MigrationsDir));
    }
}
