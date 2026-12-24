//! Installation metrics (`GET /metrics`, ADR-0234 D3 · #6857).
//!
//! Prometheus text exposition from the **api process only**: worker numbers come from the
//! heartbeat table each worker writes (`public.worker_heartbeat`, ADR-0234 D2), never from a
//! port on the worker and never from a count across tenant tables.
//!
//! Security boundaries:
//! * Mounted only while `OORT_METRICS_ENABLED=true` **and** `OORT_STATUS_TOKEN` is set
//!   ([`crate::config::StatusSettings::metrics_mounted`]); otherwise the path answers the same
//!   404 as an unknown path.
//! * Opens only with exactly one `X-Oort-Status-Token` equal to the operator status token
//!   (constant-time). No token, a wrong token, or any `Authorization` header (a user session, a
//!   workspace admin session, a misplaced bearer) is a `401` that spends the same per-IP
//!   failed-attempt budget `GET /v1/status` uses — never a quiet unauthenticated answer.
//! * Label names are the closed nine of [`LabelName`]; every label value except `version` is a
//!   `&'static str` from a closed enum, so no workspace, channel, member or address id and no
//!   text a person typed can reach a label. `route_group` is derived from the matched route
//!   template, never the request path.
//! * Reads only `Connection::ping()`, `schema_migrations`, `public.worker_heartbeat`
//!   (`momo_app` `SELECT`), the in-process scheduler snapshot, the pool gauge and this
//!   process's own request counters. The archive health check is not called per scrape.

use std::fmt::Write as _;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use axum::extract::{ConnectInfo, MatchedPath, Request, State};
use axum::http::header::{AUTHORIZATION, CACHE_CONTROL, CONTENT_TYPE, VARY};
use axum::http::{Extensions, HeaderMap, HeaderValue, StatusCode};
use axum::middleware::Next;
use axum::response::{IntoResponse, Response};

use crate::config::constant_time_eq;
use crate::rate_limit::{client_ip, too_many_requests};
use crate::routes::status::{
    probe_installation_status, record_failed_token_attempt, ComponentStatus,
    DetailedStatusResponse, WorkerComponentStatus, STATUS_TOKEN_HEADER,
    STATUS_TOKEN_RATE_LIMIT_PREFIX,
};
use crate::AppState;

/// The one metrics path (not under `/v1`; every edge answers it 403).
pub const METRICS_PATH: &str = "/metrics";

/// Prometheus text exposition format 0.0.4.
pub const METRICS_CONTENT_TYPE: &str = "text/plain; version=0.0.4; charset=utf-8";

/// The closed set of label names a metric may carry (ADR-0234 D3). Nothing else is ever written
/// inside `{…}`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LabelName {
    Service,
    Kind,
    Format,
    Result,
    Reason,
    Stage,
    RouteGroup,
    StatusClass,
    Version,
}

impl LabelName {
    pub const ALL: [LabelName; 9] = [
        LabelName::Service,
        LabelName::Kind,
        LabelName::Format,
        LabelName::Result,
        LabelName::Reason,
        LabelName::Stage,
        LabelName::RouteGroup,
        LabelName::StatusClass,
        LabelName::Version,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            LabelName::Service => "service",
            LabelName::Kind => "kind",
            LabelName::Format => "format",
            LabelName::Result => "result",
            LabelName::Reason => "reason",
            LabelName::Stage => "stage",
            LabelName::RouteGroup => "route_group",
            LabelName::StatusClass => "status_class",
            LabelName::Version => "version",
        }
    }
}

/// Closed route groups for `oort_http_requests_total`. Chosen from the matched route template
/// (`/v1/workspaces/{ws}/…`), so an id in the request path never becomes a label value.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum RouteGroup {
    Health = 0,
    Status,
    Metrics,
    Auth,
    Me,
    Workspace,
    Channels,
    Messages,
    Files,
    Agents,
    Work,
    Hooks,
    Mcp,
    Realtime,
    OtherApi,
    Other,
    Unmatched,
}

impl RouteGroup {
    pub const ALL: [RouteGroup; 17] = [
        RouteGroup::Health,
        RouteGroup::Status,
        RouteGroup::Metrics,
        RouteGroup::Auth,
        RouteGroup::Me,
        RouteGroup::Workspace,
        RouteGroup::Channels,
        RouteGroup::Messages,
        RouteGroup::Files,
        RouteGroup::Agents,
        RouteGroup::Work,
        RouteGroup::Hooks,
        RouteGroup::Mcp,
        RouteGroup::Realtime,
        RouteGroup::OtherApi,
        RouteGroup::Other,
        RouteGroup::Unmatched,
    ];

    pub const fn as_str(self) -> &'static str {
        match self {
            RouteGroup::Health => "health",
            RouteGroup::Status => "status",
            RouteGroup::Metrics => "metrics",
            RouteGroup::Auth => "auth",
            RouteGroup::Me => "me",
            RouteGroup::Workspace => "workspace",
            RouteGroup::Channels => "channels",
            RouteGroup::Messages => "messages",
            RouteGroup::Files => "files",
            RouteGroup::Agents => "agents",
            RouteGroup::Work => "work",
            RouteGroup::Hooks => "hooks",
            RouteGroup::Mcp => "mcp",
            RouteGroup::Realtime => "realtime",
            RouteGroup::OtherApi => "other_api",
            RouteGroup::Other => "other",
            RouteGroup::Unmatched => "unmatched",
        }
    }

    /// Map a matched route **template** to its group. Unknown shapes fall into `other_api` /
    /// `other`; the answer is always one of [`Self::ALL`].
    pub fn from_template(template: &str) -> RouteGroup {
        match template {
            "/healthz" | "/health" => return RouteGroup::Health,
            "/v1/status" | "/v1/status/app-runs" => return RouteGroup::Status,
            METRICS_PATH => return RouteGroup::Metrics,
            _ => {}
        }
        if template.starts_with("/hooks/") {
            return RouteGroup::Hooks;
        }
        if template.starts_with("/v1/centrifugo/") {
            return RouteGroup::Realtime;
        }
        if template.starts_with("/v1/mcp") {
            return RouteGroup::Mcp;
        }
        if template.starts_with("/v1/auth/")
            || template.starts_with("/v1/oauth/")
            || template.starts_with("/.well-known/")
        {
            return RouteGroup::Auth;
        }
        if template.starts_with("/__momo_stub/") {
            return RouteGroup::Files;
        }
        if template == "/v1/me" || template.starts_with("/v1/me/") {
            return RouteGroup::Me;
        }
        if let Some(rest) = template.strip_prefix("/v1/workspaces/") {
            if rest.split('/').any(|segment| segment == "messages") {
                return RouteGroup::Messages;
            }
            let section = rest.split('/').nth(1).unwrap_or("");
            return match section {
                "channels" | "dms" => RouteGroup::Channels,
                "attachments" | "files" | "file-collections" | "uploads" => RouteGroup::Files,
                s if s.starts_with("agent") => RouteGroup::Agents,
                s if s.starts_with("work") => RouteGroup::Work,
                _ => RouteGroup::Workspace,
            };
        }
        if template.starts_with("/v1/") {
            return RouteGroup::OtherApi;
        }
        RouteGroup::Other
    }
}

/// Closed status classes (`1xx`…`5xx`); anything outside 100..=599 counts as `5xx`.
pub const STATUS_CLASSES: [&str; 5] = ["1xx", "2xx", "3xx", "4xx", "5xx"];

fn status_class_index(code: u16) -> usize {
    match code / 100 {
        1 => 0,
        2 => 1,
        3 => 2,
        4 => 3,
        _ => 4,
    }
}

/// This process's request counters: a fixed table of route group × status class. There is no
/// map keyed by request data, so the table cannot grow with traffic.
#[derive(Debug)]
pub struct HttpMetrics {
    counts: Vec<[AtomicU64; 5]>,
}

impl Default for HttpMetrics {
    fn default() -> Self {
        Self {
            counts: RouteGroup::ALL.iter().map(|_| Default::default()).collect(),
        }
    }
}

impl HttpMetrics {
    pub fn record(&self, group: RouteGroup, status: u16) {
        self.counts[group as usize][status_class_index(status)].fetch_add(1, Ordering::Relaxed);
    }

    /// Non-zero cells only, in a fixed order.
    pub fn snapshot(&self) -> Vec<(RouteGroup, &'static str, u64)> {
        let mut out = Vec::new();
        for group in RouteGroup::ALL {
            for (index, class) in STATUS_CLASSES.iter().enumerate() {
                let value = self.counts[group as usize][index].load(Ordering::Relaxed);
                if value > 0 {
                    out.push((group, *class, value));
                }
            }
        }
        out
    }
}

/// Router-wide middleware: count each answered request by its matched route template's group.
pub async fn count_http(
    State(http): State<Arc<HttpMetrics>>,
    request: Request,
    next: Next,
) -> Response {
    let group = request
        .extensions()
        .get::<MatchedPath>()
        .map_or(RouteGroup::Unmatched, |matched| {
            RouteGroup::from_template(matched.as_str())
        });
    let response = next.run(request).await;
    http.record(group, response.status().as_u16());
    response
}

/// Everything one scrape renders.
#[derive(Debug, Clone)]
pub struct MetricsSnapshot {
    pub detailed: DetailedStatusResponse,
    pub http: Vec<(RouteGroup, &'static str, u64)>,
    pub db_pool_in_use: u64,
}

/// Outbox feed each worker heartbeat describes (`kind` label values).
const OUTBOX_KIND_BROADCAST: &str = "broadcast";
const OUTBOX_KIND_WEBHOOK: &str = "webhook_delivery";
const OUTBOX_KIND_PUSH: &str = "push";
const OUTBOX_KIND_AGENT_JOB: &str = "agent_job";

fn up_value(status: ComponentStatus) -> Option<u8> {
    match status {
        ComponentStatus::Ok | ComponentStatus::Degraded => Some(1),
        ComponentStatus::Down => Some(0),
        // Switched off on this installation (or, for storage, not probed per scrape).
        ComponentStatus::Inactive => None,
    }
}

/// A worker whose heartbeat row exists and that the installation runs.
fn reported(component: &WorkerComponentStatus) -> bool {
    component.status != ComponentStatus::Inactive && component.last_seen_seconds.is_some()
}

fn escape_label_value(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '\\' => out.push_str("\\\\"),
            '"' => out.push_str("\\\""),
            '\n' => out.push_str("\\n"),
            other => out.push(other),
        }
    }
    out
}

fn family(out: &mut String, name: &str, kind: &str, help: &str) {
    let _ = writeln!(out, "# HELP {name} {help}");
    let _ = writeln!(out, "# TYPE {name} {kind}");
}

fn sample(
    out: &mut String,
    name: &str,
    labels: &[(LabelName, &str)],
    value: impl std::fmt::Display,
) {
    out.push_str(name);
    if !labels.is_empty() {
        out.push('{');
        for (index, (label, label_value)) in labels.iter().enumerate() {
            if index > 0 {
                out.push(',');
            }
            let _ = write!(
                out,
                "{}=\"{}\"",
                label.as_str(),
                escape_label_value(label_value)
            );
        }
        out.push('}');
    }
    let _ = writeln!(out, " {value}");
}

/// Render the first metric set of ADR-0234 D3 that this tree can back. Pure: the same snapshot
/// always renders the same text.
pub fn render_metrics(snapshot: &MetricsSnapshot) -> String {
    let components = &snapshot.detailed.components;
    let mut out = String::new();

    family(
        &mut out,
        "oort_service_up",
        "gauge",
        "1 when the component answers (ok or degraded), 0 when down. Components switched off are not listed.",
    );
    let services: [(&'static str, ComponentStatus); 6] = [
        ("database", components.database.status),
        ("relay", components.relay.status),
        ("webhook-sender", components.webhook_sender.status),
        ("notifier", components.notifier.status),
        ("agent-worker", components.agent_worker.status),
        ("scheduler", components.scheduler.status),
    ];
    for (service, status) in services {
        if let Some(value) = up_value(status) {
            sample(
                &mut out,
                "oort_service_up",
                &[(LabelName::Service, service)],
                value,
            );
        }
    }

    let feeds: [(&'static str, &WorkerComponentStatus); 4] = [
        (OUTBOX_KIND_BROADCAST, &components.relay),
        (OUTBOX_KIND_WEBHOOK, &components.webhook_sender),
        (OUTBOX_KIND_PUSH, &components.notifier),
        (OUTBOX_KIND_AGENT_JOB, &components.agent_worker),
    ];
    family(
        &mut out,
        "oort_outbox_pending",
        "gauge",
        "Rows waiting in each worker feed, as the worker last reported on its heartbeat.",
    );
    for (kind, component) in feeds {
        if reported(component) {
            sample(
                &mut out,
                "oort_outbox_pending",
                &[(LabelName::Kind, kind)],
                component.pending,
            );
        }
    }
    family(
        &mut out,
        "oort_outbox_oldest_pending_seconds",
        "gauge",
        "Age of the oldest waiting row in each worker feed, as the worker last reported.",
    );
    for (kind, component) in feeds {
        if reported(component) {
            sample(
                &mut out,
                "oort_outbox_oldest_pending_seconds",
                &[(LabelName::Kind, kind)],
                component.oldest_pending_seconds,
            );
        }
    }

    family(
        &mut out,
        "oort_agent_jobs_oldest_seconds",
        "gauge",
        "Age of the oldest waiting agent job, as the agent worker last reported.",
    );
    if reported(&components.agent_worker) {
        sample(
            &mut out,
            "oort_agent_jobs_oldest_seconds",
            &[],
            components.agent_worker.oldest_pending_seconds,
        );
    }

    family(
        &mut out,
        "oort_http_requests_total",
        "counter",
        "Requests this api process answered, by route group and status class, since it started.",
    );
    for (group, class, value) in &snapshot.http {
        sample(
            &mut out,
            "oort_http_requests_total",
            &[
                (LabelName::RouteGroup, group.as_str()),
                (LabelName::StatusClass, class),
            ],
            value,
        );
    }

    family(
        &mut out,
        "oort_db_pool_in_use",
        "gauge",
        "Database connections this api process holds in use right now.",
    );
    sample(
        &mut out,
        "oort_db_pool_in_use",
        &[],
        snapshot.db_pool_in_use,
    );

    family(
        &mut out,
        "oort_build_info",
        "gauge",
        "Always 1; the server version is the label.",
    );
    sample(
        &mut out,
        "oort_build_info",
        &[(LabelName::Version, snapshot.detailed.version.as_str())],
        1,
    );

    out
}

/// Gather one scrape's inputs. The archive is not probed (see module docs).
pub async fn collect_metrics(state: &AppState) -> MetricsSnapshot {
    let detailed = probe_installation_status(state, false).await;
    let size = u64::from(state.pool.size());
    let idle = u64::try_from(state.pool.num_idle()).unwrap_or(u64::MAX);
    MetricsSnapshot {
        detailed,
        http: state.http_metrics.snapshot(),
        db_pool_in_use: size.saturating_sub(idle),
    }
}

/// True only for exactly one non-empty `X-Oort-Status-Token` equal to the configured operator
/// status token, with no `Authorization` header at all (a user session never opens metrics).
pub fn operator_token_presented(state: &AppState, headers: &HeaderMap) -> bool {
    if headers.contains_key(AUTHORIZATION) {
        return false;
    }
    let presented: Vec<_> = headers.get_all(STATUS_TOKEN_HEADER).iter().collect();
    if presented.len() != 1 {
        return false;
    }
    match (
        presented[0].to_str().ok().filter(|value| !value.is_empty()),
        state.status.token.as_deref(),
    ) {
        (Some(given), Some(expected)) => constant_time_eq(given, expected),
        _ => false,
    }
}

/// Same `Vary` as `/v1/status` (the answer depends on the token and on any `Authorization`).
const METRICS_VARY: &str = "X-Oort-Status-Token, Authorization";

/// `GET /metrics` — Prometheus text for the installation operator.
pub async fn metrics(
    State(state): State<AppState>,
    headers: HeaderMap,
    extensions: Extensions,
) -> Response {
    // Defense in depth: the route is only mounted while metrics are switched on with a token.
    if !state.status.metrics_mounted() {
        return StatusCode::NOT_FOUND.into_response();
    }

    let peer = extensions
        .get::<ConnectInfo<SocketAddr>>()
        .map(|ConnectInfo(addr)| *addr);
    let ip = client_ip(&headers, peer);
    if let Some(ip_str) = ip.as_deref() {
        let limit = state.status.failed_token_per_ip_limit;
        let window = Duration::from_secs(state.rate_limit.config.window_seconds);
        if let Some(retry_after) = state.rate_limit.limiter.exhausted(
            &format!("{STATUS_TOKEN_RATE_LIMIT_PREFIX}:{ip_str}"),
            limit,
            window,
        ) {
            let mut response = too_many_requests(retry_after);
            let headers = response.headers_mut();
            headers.insert(CACHE_CONTROL, HeaderValue::from_static("no-store"));
            headers.insert(VARY, HeaderValue::from_static(METRICS_VARY));
            return response;
        }
    }

    if !operator_token_presented(&state, &headers) {
        return record_failed_token_attempt(
            &state,
            ip.as_deref(),
            "metrics need the operator status token in X-Oort-Status-Token",
        );
    }

    let snapshot = collect_metrics(&state).await;
    let body = render_metrics(&snapshot);
    (
        StatusCode::OK,
        [
            (CONTENT_TYPE, HeaderValue::from_static(METRICS_CONTENT_TYPE)),
            (CACHE_CONTROL, HeaderValue::from_static("no-store")),
            (VARY, HeaderValue::from_static(METRICS_VARY)),
        ],
        body,
    )
        .into_response()
}
