//! Installation status endpoint (`GET /v1/status`, ADR-0234 D1 · D2 · #6713).
//!
//! Two strictly separated responses:
//! * **Unauthenticated** (no `X-Oort-Status-Token` and no `Authorization`): cached for
//!   `status.cache_ttl` (default 5s) and returns **exactly two keys**:
//!   `{"status":"ok"|"degraded"|"down","checked_at":"<RFC3339>"}`.
//! * **Operator status token** (`X-Oort-Status-Token` matching `OORT_STATUS_TOKEN` in constant
//!   time): returns overall status, server version, checked timestamp, and per-component aggregate
//!   counters (`database`, `relay`, `webhook-sender`, `notifier`, `agent-worker`, `scheduler`,
//!   `storage`) with zero tenant identifiers, URLs, keys, or raw error text.
//!
//! Security boundaries:
//! * Never reads any tenant table (`workspace`, `member`, `channel`, `message`, `token`, etc.)
//!   or any cross-tenant `SECURITY DEFINER` function — reads only `Connection::ping()`,
//!   `schema_migrations`, `public.worker_heartbeat` (`momo_app` `SELECT` only), the in-process
//!   `SchedulerHealth` snapshot, and `DriveArchive::health_check`.
//! * Rejects any `Authorization` header (human JWT sessions, workspace admin sessions, or misplaced
//!   Bearer tokens) with `401` + per-IP failure rate limiting.
//! * Rejects invalid/missing-config `X-Oort-Status-Token` with `401` (never silently downgrading to
//!   the public `200` summary) + per-IP failure rate limiting (`429` with `Retry-After`).
//! * Default-off behind `OORT_STATUS_ENABLED=true`: when off, the route is not mounted at all and
//!   answers the exact same `404` as an unknown path.

use std::collections::{BTreeMap, BTreeSet};
use std::future::Future;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, State};
use axum::http::header::{AUTHORIZATION, CACHE_CONTROL, VARY};
use axum::http::{Extensions, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::Json;
use chrono::{SecondsFormat, Utc};
use momo_db::sqlx::{self, Connection, Row};
use momo_db::{HeartbeatErrorCode, HeartbeatStatus, WorkerHeartbeatRow, WorkerService};
use momo_drive::DriveError;
use serde::{Deserialize, Serialize};
use tokio::sync::Mutex;

use crate::config::constant_time_eq;
use crate::error::ApiError;
use crate::rate_limit::{client_ip, too_many_requests};
use crate::scheduler::SchedulerHealthSnapshot;
use crate::AppState;

/// Dedicated operator status header — kept separate from `Authorization: Bearer <jwt>`
/// so user login sessions and static status tokens can never mix (ADR-0234 D1).
pub const STATUS_TOKEN_HEADER: &str = "x-oort-status-token";

/// Limiter key prefix for failed `GET /v1/status` and `GET /metrics` auth attempts per client
/// IP (one budget for both operator-token doors, #6857).
pub(crate) const STATUS_TOKEN_RATE_LIMIT_PREFIX: &str = "ip:status-token";

/// Overall installation health word (ADR-0234 D1 · O2).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum OverallStatus {
    Ok,
    Degraded,
    Down,
}

impl OverallStatus {
    pub const fn http_status(self) -> StatusCode {
        match self {
            OverallStatus::Ok | OverallStatus::Degraded => StatusCode::OK,
            OverallStatus::Down => StatusCode::SERVICE_UNAVAILABLE,
        }
    }
}

/// Component-level health word in operator-authenticated responses.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ComponentStatus {
    Ok,
    Degraded,
    Down,
    Inactive,
}

/// Closed set of machine-readable error codes emitted in detailed status responses.
/// Raw error strings, SQL errors, URLs, hostnames, and IDs can never be placed here.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum StatusErrorCode {
    DbError,
    UpstreamError,
    PublishFailed,
    DeliveryFailed,
    PushFailed,
    JobFailed,
    QueueLagging,
    HeartbeatStale,
    HeartbeatMissing,
    /// `relay` still beats but its drain loop has not finished an iteration for longer than
    /// [`momo_db::DEFAULT_RELAY_DRAIN_STALL_SECS`] (review M3 · #6713).
    DrainStalled,
    SchedulerBlocked,
    StorageUnavailable,
}

impl From<HeartbeatErrorCode> for StatusErrorCode {
    fn from(code: HeartbeatErrorCode) -> Self {
        match code {
            HeartbeatErrorCode::DbError => StatusErrorCode::DbError,
            HeartbeatErrorCode::UpstreamError => StatusErrorCode::UpstreamError,
            HeartbeatErrorCode::PublishFailed => StatusErrorCode::PublishFailed,
            HeartbeatErrorCode::DeliveryFailed => StatusErrorCode::DeliveryFailed,
            HeartbeatErrorCode::PushFailed => StatusErrorCode::PushFailed,
            HeartbeatErrorCode::JobFailed => StatusErrorCode::JobFailed,
            HeartbeatErrorCode::QueueLagging => StatusErrorCode::QueueLagging,
        }
    }
}

/// Unauthenticated `GET /v1/status` response — **exactly two JSON fields** (ADR-0234 D1 · H1).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PublicStatusResponse {
    pub status: OverallStatus,
    pub checked_at: String,
}

/// Database component status in the operator response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DatabaseComponentStatus {
    pub status: ComponentStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub migrations_applied: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<StatusErrorCode>,
}

/// Queue/heartbeat-backed component status (`relay`, `webhook-sender`, `notifier`,
/// `agent-worker`, `scheduler`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkerComponentStatus {
    pub status: ComponentStatus,
    pub pending: i64,
    pub oldest_pending_seconds: i64,
    pub recent_failures: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_seen_seconds: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<StatusErrorCode>,
}

/// File archive component status in the operator response.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct StorageComponentStatus {
    pub status: ComponentStatus,
    pub backend: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_error_code: Option<StatusErrorCode>,
}

/// Fixed component map in the operator response (ADR-0234 D1 · D2).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct InstallationStatusComponents {
    pub database: DatabaseComponentStatus,
    pub relay: WorkerComponentStatus,
    #[serde(rename = "webhook-sender")]
    pub webhook_sender: WorkerComponentStatus,
    pub notifier: WorkerComponentStatus,
    #[serde(rename = "agent-worker")]
    pub agent_worker: WorkerComponentStatus,
    pub scheduler: WorkerComponentStatus,
    pub storage: StorageComponentStatus,
}

/// Operator-authenticated `GET /v1/status` response (ADR-0234 D1 · H3).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct DetailedStatusResponse {
    pub status: OverallStatus,
    pub version: String,
    pub checked_at: String,
    pub components: InstallationStatusComponents,
}

/// Snapshot inputs fed to the pure evaluator [`evaluate_installation_status`].
#[derive(Debug, Clone)]
pub struct StatusProbeInputs {
    pub db_reachable: bool,
    pub migrations_applied: Option<i64>,
    pub heartbeats_loaded: bool,
    pub heartbeats: Vec<WorkerHeartbeatRow>,
    pub scheduler_enabled: bool,
    pub scheduler_blocked: bool,
    pub scheduler_health: SchedulerHealthSnapshot,
    pub storage_backend: &'static str,
    pub storage_healthy: Option<bool>,
    pub stale_after_seconds: i64,
    /// Drain-progress age (seconds) above which `relay` is judged stopped even with a fresh beat.
    pub drain_stall_after_seconds: i64,
    /// Workers the operator declared off (`OORT_STATUS_DISABLED_WORKERS`); never `relay`.
    pub disabled_workers: BTreeSet<WorkerService>,
    pub version: String,
    pub checked_at: String,
}

/// Single-flight in-memory cache for unauthenticated `GET /v1/status` answers (ADR-0234 D1 · P1).
#[derive(Debug, Default)]
pub struct StatusCache {
    entry: Mutex<Option<CachedPublicEntry>>,
    probe_count: AtomicU64,
}

#[derive(Debug, Clone)]
struct CachedPublicEntry {
    response: PublicStatusResponse,
    stored_at: Instant,
}

impl StatusCache {
    pub fn new() -> Self {
        Self::default()
    }

    /// Number of underlying probes executed since startup (observable in unit & PG tests).
    pub fn probe_count(&self) -> u64 {
        self.probe_count.load(Ordering::SeqCst)
    }

    /// Return the cached unauthenticated summary if fresh within `ttl`, otherwise run `probe` once
    /// under the single-flight lock and cache its result.
    pub async fn get_or_refresh<F, Fut>(&self, ttl: Duration, probe: F) -> PublicStatusResponse
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = PublicStatusResponse>,
    {
        self.get_or_refresh_at(ttl, Instant::now(), probe).await
    }

    /// [`Self::get_or_refresh`] with an injected clock so tests verify cache hit/expiry without sleeping.
    pub async fn get_or_refresh_at<F, Fut>(
        &self,
        ttl: Duration,
        now: Instant,
        probe: F,
    ) -> PublicStatusResponse
    where
        F: FnOnce() -> Fut,
        Fut: Future<Output = PublicStatusResponse>,
    {
        let mut guard = self.entry.lock().await;
        if !ttl.is_zero() {
            if let Some(cached) = guard.as_ref() {
                if now.saturating_duration_since(cached.stored_at) < ttl {
                    return cached.response.clone();
                }
            }
        }
        self.probe_count.fetch_add(1, Ordering::SeqCst);
        let fresh = probe().await;
        *guard = Some(CachedPublicEntry {
            response: fresh.clone(),
            stored_at: now,
        });
        fresh
    }
}

/// Pure health evaluator — turns DB/heartbeat/scheduler/storage observations into the exact
/// detailed response and overall status (ADR-0234 D1 · D2 · H4).
pub fn evaluate_installation_status(inputs: StatusProbeInputs) -> DetailedStatusResponse {
    let stale_after = inputs.stale_after_seconds.max(1);

    let database = if inputs.db_reachable {
        DatabaseComponentStatus {
            status: ComponentStatus::Ok,
            migrations_applied: inputs.migrations_applied,
            last_error_code: None,
        }
    } else {
        DatabaseComponentStatus {
            status: ComponentStatus::Down,
            migrations_applied: None,
            last_error_code: Some(StatusErrorCode::DbError),
        }
    };

    let by_service: BTreeMap<WorkerService, WorkerHeartbeatRow> = inputs
        .heartbeats
        .into_iter()
        .map(|row| (row.service, row))
        .collect();

    // Base stack always runs relay, webhook-sender, and agent-worker; notifier runs when the
    // push or huddle overlay is enabled, so it is tracked once it has reported a heartbeat row.
    // A worker the operator declared off is left out of the judgment entirely (review M2): its
    // old row or its missing row shows as `inactive` and never counts as an outage. `relay`
    // is the core message path and is always judged, including its drain progress (review M3).
    let heartbeats_readable = inputs.db_reachable && inputs.heartbeats_loaded;
    let drain_stall_after = inputs.drain_stall_after_seconds.max(1);
    let judge = |service: WorkerService, required_by_default: bool| {
        let row = by_service.get(&service).copied();
        if service != WorkerService::Relay && inputs.disabled_workers.contains(&service) {
            return evaluate_disabled_worker(row);
        }
        let drain_stall = (service == WorkerService::Relay).then_some(drain_stall_after);
        evaluate_worker(
            heartbeats_readable,
            row,
            required_by_default,
            stale_after,
            drain_stall,
        )
    };
    let relay = judge(WorkerService::Relay, true);
    let webhook_sender = judge(WorkerService::WebhookSender, true);
    let notifier = judge(WorkerService::Notifier, false);
    let agent_worker = judge(WorkerService::AgentWorker, true);

    let scheduler = evaluate_scheduler(
        inputs.db_reachable,
        inputs.scheduler_enabled,
        inputs.scheduler_blocked,
        inputs.scheduler_health,
        stale_after,
    );

    let storage = evaluate_storage(inputs.storage_backend, inputs.storage_healthy);

    let components = InstallationStatusComponents {
        database,
        relay,
        webhook_sender,
        notifier,
        agent_worker,
        scheduler,
        storage,
    };

    let overall = aggregate_overall_status(&components);

    DetailedStatusResponse {
        status: overall,
        version: inputs.version,
        checked_at: inputs.checked_at,
        components,
    }
}

/// A worker declared off: reported as `inactive` whatever its (possibly old) row says. The last
/// beat age is kept so the operator can see an old row exists; counters are not judged.
fn evaluate_disabled_worker(row: Option<WorkerHeartbeatRow>) -> WorkerComponentStatus {
    WorkerComponentStatus {
        status: ComponentStatus::Inactive,
        pending: 0,
        oldest_pending_seconds: 0,
        recent_failures: 0,
        last_seen_seconds: row.map(|row| row.last_seen_seconds.max(0)),
        last_error_code: None,
    }
}

/// True when a worker that must show drain progress has none newer than the threshold. A row
/// without a progress mark counts as stalled: every relay that writes a row also writes the mark.
fn drain_stalled(progress_age_seconds: Option<i64>, stall_after_seconds: Option<i64>) -> bool {
    match (stall_after_seconds, progress_age_seconds) {
        (None, _) => false,
        (Some(_), None) => true,
        (Some(threshold), Some(age)) => age.max(0) > threshold,
    }
}

fn evaluate_worker(
    heartbeats_readable: bool,
    row: Option<WorkerHeartbeatRow>,
    required_by_default: bool,
    stale_after_seconds: i64,
    drain_stall_after_seconds: Option<i64>,
) -> WorkerComponentStatus {
    if !heartbeats_readable {
        return WorkerComponentStatus {
            status: ComponentStatus::Down,
            pending: 0,
            oldest_pending_seconds: 0,
            recent_failures: 0,
            last_seen_seconds: None,
            last_error_code: Some(StatusErrorCode::DbError),
        };
    }

    let Some(row) = row else {
        if required_by_default {
            return WorkerComponentStatus {
                status: ComponentStatus::Down,
                pending: 0,
                oldest_pending_seconds: 0,
                recent_failures: 0,
                last_seen_seconds: None,
                last_error_code: Some(StatusErrorCode::HeartbeatMissing),
            };
        }
        return WorkerComponentStatus {
            status: ComponentStatus::Inactive,
            pending: 0,
            oldest_pending_seconds: 0,
            recent_failures: 0,
            last_seen_seconds: None,
            last_error_code: None,
        };
    };

    let last_seen = row.last_seen_seconds.max(0);
    let (status, error_code) = if last_seen > stale_after_seconds {
        (ComponentStatus::Down, Some(StatusErrorCode::HeartbeatStale))
    } else if drain_stalled(row.drain_progress_age_seconds, drain_stall_after_seconds) {
        (ComponentStatus::Down, Some(StatusErrorCode::DrainStalled))
    } else {
        match row.status {
            HeartbeatStatus::Ok => (ComponentStatus::Ok, row.last_error_code.map(Into::into)),
            HeartbeatStatus::Degraded => (
                ComponentStatus::Degraded,
                row.last_error_code.map(Into::into),
            ),
            HeartbeatStatus::Down => (
                ComponentStatus::Down,
                row.last_error_code
                    .map(Into::into)
                    .or(Some(StatusErrorCode::UpstreamError)),
            ),
        }
    };

    WorkerComponentStatus {
        status,
        pending: row.pending_count.max(0),
        oldest_pending_seconds: row.oldest_pending_seconds.max(0),
        recent_failures: row.recent_failure_count.max(0),
        last_seen_seconds: Some(last_seen),
        last_error_code: error_code,
    }
}

fn evaluate_scheduler(
    db_reachable: bool,
    enabled: bool,
    blocked: bool,
    health: SchedulerHealthSnapshot,
    stale_after_seconds: i64,
) -> WorkerComponentStatus {
    if !enabled {
        return WorkerComponentStatus {
            status: ComponentStatus::Inactive,
            pending: 0,
            oldest_pending_seconds: 0,
            recent_failures: 0,
            last_seen_seconds: None,
            last_error_code: None,
        };
    }
    if blocked {
        return WorkerComponentStatus {
            status: ComponentStatus::Down,
            pending: health.pending.max(0),
            oldest_pending_seconds: 0,
            recent_failures: health.recent_failures.max(0),
            last_seen_seconds: health.last_seen_seconds,
            last_error_code: Some(StatusErrorCode::SchedulerBlocked),
        };
    }
    if !db_reachable {
        return WorkerComponentStatus {
            status: ComponentStatus::Down,
            pending: 0,
            oldest_pending_seconds: 0,
            recent_failures: health.recent_failures.max(0),
            last_seen_seconds: health.last_seen_seconds,
            last_error_code: Some(StatusErrorCode::DbError),
        };
    }
    if health.started
        && health
            .last_seen_seconds
            .is_some_and(|s| s > stale_after_seconds)
    {
        return WorkerComponentStatus {
            status: ComponentStatus::Down,
            pending: health.pending.max(0),
            oldest_pending_seconds: 0,
            recent_failures: health.recent_failures.max(0),
            last_seen_seconds: health.last_seen_seconds,
            last_error_code: Some(StatusErrorCode::HeartbeatStale),
        };
    }
    let pending = health.pending.max(0);
    let failures = health.recent_failures.max(0);
    let (status, error_code) = if health.last_tick_failed {
        (ComponentStatus::Degraded, Some(StatusErrorCode::DbError))
    } else if pending > 0 {
        (
            ComponentStatus::Degraded,
            Some(StatusErrorCode::QueueLagging),
        )
    } else if failures > 0 {
        (ComponentStatus::Degraded, Some(StatusErrorCode::JobFailed))
    } else {
        (ComponentStatus::Ok, None)
    };

    WorkerComponentStatus {
        status,
        pending,
        oldest_pending_seconds: 0,
        recent_failures: failures,
        last_seen_seconds: health.last_seen_seconds,
        last_error_code: error_code,
    }
}

fn evaluate_storage(backend: &'static str, healthy: Option<bool>) -> StorageComponentStatus {
    match healthy {
        None => StorageComponentStatus {
            status: ComponentStatus::Inactive,
            backend: backend.to_string(),
            last_error_code: None,
        },
        Some(true) => StorageComponentStatus {
            status: ComponentStatus::Ok,
            backend: backend.to_string(),
            last_error_code: None,
        },
        Some(false) => StorageComponentStatus {
            status: ComponentStatus::Down,
            backend: backend.to_string(),
            last_error_code: Some(StatusErrorCode::StorageUnavailable),
        },
    }
}

/// Overall aggregation rule (ADR-0234 D1 · H4):
/// * Core messaging path (`database` or `relay`) is `Down` ⇒ overall `Down`.
/// * Any active component is `Degraded` or `Down` ⇒ overall `Degraded`.
/// * Otherwise ⇒ overall `Ok`.
fn aggregate_overall_status(components: &InstallationStatusComponents) -> OverallStatus {
    if components.database.status == ComponentStatus::Down
        || components.relay.status == ComponentStatus::Down
    {
        return OverallStatus::Down;
    }

    let any_issue = [
        components.database.status,
        components.relay.status,
        components.webhook_sender.status,
        components.notifier.status,
        components.agent_worker.status,
        components.scheduler.status,
        components.storage.status,
    ]
    .into_iter()
    .any(|status| matches!(status, ComponentStatus::Degraded | ComponentStatus::Down));

    if any_issue {
        OverallStatus::Degraded
    } else {
        OverallStatus::Ok
    }
}

fn now_rfc3339() -> String {
    Utc::now().to_rfc3339_opts(SecondsFormat::Secs, true)
}

fn status_headers() -> HeaderMap {
    let mut headers = HeaderMap::new();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        VARY,
        HeaderValue::from_static("X-Oort-Status-Token, Authorization"),
    );
    headers
}

/// Run the live installation probe against Postgres, `public.worker_heartbeat`,
/// in-process scheduler health, and `DriveArchive::health_check`.
///
/// `include_storage` is false for `GET /metrics` (#6857): a scrape every few seconds must not
/// call the archive's health check, so storage then reads as not probed (`inactive`).
pub(crate) async fn probe_installation_status(
    state: &AppState,
    include_storage: bool,
) -> DetailedStatusResponse {
    let checked_at = now_rfc3339();
    let scheduler_enabled = state.scheduler.enabled;
    let scheduler_blocked = state.scheduler_blocked.load(Ordering::SeqCst);
    let scheduler_health = state.scheduler_health.snapshot();

    let storage_backend = state.drive.backend_kind();
    let storage_healthy = if !include_storage || storage_backend == "unavailable" {
        None
    } else {
        match state.drive.health_check().await {
            Ok(()) => Some(true),
            Err(DriveError::Unavailable) => None,
            Err(_) => Some(false),
        }
    };

    let (db_reachable, migrations_applied, heartbeats_loaded, heartbeats) =
        match state.pool.acquire().await {
            Err(_) => (false, None, false, Vec::new()),
            Ok(mut conn) => match conn.ping().await {
                Err(_) => (false, None, false, Vec::new()),
                Ok(()) => {
                    let migrations =
                        sqlx::query("SELECT count(*)::bigint AS applied FROM schema_migrations")
                            .fetch_one(&mut *conn)
                            .await
                            .ok()
                            .and_then(|row| row.try_get::<i64, _>("applied").ok());
                    drop(conn);

                    let (loaded, rows) = match momo_db::list_worker_heartbeats(&state.pool).await {
                        Ok(rows) => (true, rows),
                        Err(_) => (false, Vec::new()),
                    };
                    (true, migrations, loaded, rows)
                }
            },
        };

    evaluate_installation_status(StatusProbeInputs {
        db_reachable,
        migrations_applied,
        heartbeats_loaded,
        heartbeats,
        scheduler_enabled,
        scheduler_blocked,
        scheduler_health,
        storage_backend,
        storage_healthy,
        stale_after_seconds: state.status.stale_after_seconds,
        drain_stall_after_seconds: momo_db::DEFAULT_RELAY_DRAIN_STALL_SECS,
        disabled_workers: state.status.disabled_workers.clone(),
        version: state.status.version.clone(),
        checked_at,
    })
}

pub(crate) fn with_status_headers(mut response: Response) -> Response {
    let headers = response.headers_mut();
    headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
    headers.insert(
        VARY,
        HeaderValue::from_static("X-Oort-Status-Token, Authorization"),
    );
    response
}

pub(crate) fn record_failed_token_attempt(
    state: &AppState,
    ip: Option<&str>,
    message: &'static str,
) -> Response {
    let limit = state.status.failed_token_per_ip_limit;
    let window = Duration::from_secs(state.rate_limit.config.window_seconds);
    if let (Some(ip), true) = (ip, limit > 0) {
        let key = format!("{STATUS_TOKEN_RATE_LIMIT_PREFIX}:{ip}");
        let verdict = state.rate_limit.limiter.check(&key, limit, window);
        if !verdict.allowed {
            if verdict.should_log {
                tracing::warn!(
                    ip = %ip,
                    limit,
                    window_seconds = state.rate_limit.config.window_seconds,
                    "rate limit exceeded (per-ip, status token)"
                );
            }
            return with_status_headers(too_many_requests(verdict.retry_after_seconds));
        }
    }
    with_status_headers(ApiError::new(StatusCode::UNAUTHORIZED, message).into_response())
}

/// `GET /v1/status` — installation status (public one-line summary or operator detailed view).
pub async fn status(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
) -> Response {
    // Defense in depth: the route is only mounted while `state.status.enabled` is true.
    if !state.status.enabled {
        return StatusCode::NOT_FOUND.into_response();
    }

    let peer = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| *addr);
    let ip = client_ip(&headers, peer);

    // Reject any `Authorization` header (human/admin JWT sessions or misplaced Bearer tokens)
    // so user login sessions can never unlock detailed status or silently fall back to public 200.
    if headers.contains_key(AUTHORIZATION) {
        if let Some(ip_str) = ip.as_deref() {
            let limit = state.status.failed_token_per_ip_limit;
            let window = Duration::from_secs(state.rate_limit.config.window_seconds);
            if let Some(retry_after) = state.rate_limit.limiter.exhausted(
                &format!("{STATUS_TOKEN_RATE_LIMIT_PREFIX}:{ip_str}"),
                limit,
                window,
            ) {
                return with_status_headers(too_many_requests(retry_after));
            }
        }
        return record_failed_token_attempt(
            &state,
            ip.as_deref(),
            "use X-Oort-Status-Token for detailed status",
        );
    }

    let token_headers: Vec<_> = headers.get_all(STATUS_TOKEN_HEADER).iter().collect();
    if !token_headers.is_empty() {
        let limit = state.status.failed_token_per_ip_limit;
        let window = Duration::from_secs(state.rate_limit.config.window_seconds);
        if let Some(ip_str) = ip.as_deref() {
            if let Some(retry_after) = state.rate_limit.limiter.exhausted(
                &format!("{STATUS_TOKEN_RATE_LIMIT_PREFIX}:{ip_str}"),
                limit,
                window,
            ) {
                return with_status_headers(too_many_requests(retry_after));
            }
        }

        let valid = if token_headers.len() == 1 {
            match (
                token_headers[0].to_str().ok().filter(|v| !v.is_empty()),
                state.status.token.as_deref(),
            ) {
                (Some(presented), Some(expected)) => constant_time_eq(presented, expected),
                _ => false,
            }
        } else {
            false
        };

        if !valid {
            return record_failed_token_attempt(&state, ip.as_deref(), "invalid status token");
        }

        let detailed = probe_installation_status(&state, true).await;
        let http_status = detailed.status.http_status();
        return (http_status, status_headers(), Json(detailed)).into_response();
    }

    // Unauthenticated path: 2-field summary served through the short in-memory cache.
    let public = state
        .status_cache
        .get_or_refresh(state.status.cache_ttl, || async {
            let detailed = probe_installation_status(&state, true).await;
            PublicStatusResponse {
                status: detailed.status,
                checked_at: detailed.checked_at,
            }
        })
        .await;
    let http_status = public.status.http_status();
    (http_status, status_headers(), Json(public)).into_response()
}
