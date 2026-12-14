//! #6857 (ADR-0234 D3) — DB-free gates for `GET /metrics` and `LOG_FORMAT=json`.
//!
//! | test | Acceptance | the change that turns it red |
//! |---|---|---|
//! | `metrics_mount_only_when_switched_on_with_a_token` | 지표를 꺼 둔 설치 · 404 | `metrics_mounted`가 토큰을 보지 않거나 라우터가 스위치 없이 `/metrics`를 붙임 |
//! | `metrics_open_only_with_the_operator_status_token` | 토큰 401 · 사용자 세션 거절 | `operator_token_presented`의 상수 시간 비교를 빼거나 `Authorization` 거절을 뺌 |
//! | `every_metric_label_name_is_one_of_the_closed_nine` | 딱지 닫힌 목록 | 딱지 이름에 아홉 밖의 이름(예: `workspace_id`)을 씀 |
//! | `route_groups_come_from_the_route_template_not_the_path` | 딱지에 id 0 | `route_group`을 요청 주소에서 만들거나 닫힌 목록 밖 값을 냄 |
//! | `every_edge_caddyfile_answers_metrics_with_an_explicit_403` | 엣지 네 벌 403 | 어느 엣지에서든 `handle /metrics*` 403 블록을 빼거나 SPA 뒤로 옮김 |
//! | `log_format_parses_text_json_and_falls_back_on_anything_else` | 읽을 수 없는 값 → 지금 꼴 | `parse_log_format`이 모르는 값을 json으로 받거나 알리지 않음 |
//! | `json_and_text_logs_hide_the_same_secret` | 두 꼴의 비밀 가리기 같음 | `StatusSettings`의 `Debug`가 토큰을 싣거나 JSON 꼴이 다른 길로 필드를 읽음 |
//!
//! Runs in plain `cargo test -p momo-server --test unit_suite -- metrics_json_log_gates`.

use std::collections::BTreeSet;
use std::io::Write;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::extract::{ConnectInfo, State};
use axum::http::header::{AUTHORIZATION, CONTENT_TYPE, VARY};
use axum::http::{Extensions, HeaderMap, HeaderValue, StatusCode};
use momo_db::{HeartbeatStatus, WorkerHeartbeatRow, WorkerService};
use momo_server::config::{
    AgentGatewaySettings, EphemeralSettings, RealtimeSettings, StatusSettings, WebhookSettings,
};
use momo_server::log_format::{json_fmt, parse_log_format, LogFormat, LogFormatChoice};
use momo_server::routes::metrics::{
    metrics, render_metrics, HttpMetrics, LabelName, MetricsSnapshot, RouteGroup,
    METRICS_CONTENT_TYPE, STATUS_CLASSES,
};
use momo_server::routes::status::{
    evaluate_installation_status, status, StatusProbeInputs, STATUS_TOKEN_HEADER,
};
use momo_server::scheduler::SchedulerHealthSnapshot;
use momo_server::{build_app, AppState};

const VALID_STATUS_TOKEN: &str = "mTk9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW2qM4rX";

fn dead_pool() -> momo_db::PgPool {
    momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(50))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials")
}

fn state_with(settings: StatusSettings) -> AppState {
    AppState::new(
        dead_pool(),
        "jwt-signing-secret-for-metrics-unit-tests-0123456789".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_status(settings)
}

fn metrics_settings(token: Option<&str>) -> StatusSettings {
    StatusSettings {
        metrics_enabled: true,
        token: token.map(str::to_string),
        failed_token_per_ip_limit: 3,
        version: "0.1.48-test".to_string(),
        ..StatusSettings::default()
    }
}

fn ext(octets: [u8; 4]) -> Extensions {
    let mut ext = Extensions::new();
    ext.insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::from(octets)),
        43210,
    )));
    ext
}

async fn body_text(response: axum::response::Response) -> (StatusCode, HeaderMap, String) {
    let status = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .expect("read body");
    (status, headers, String::from_utf8(bytes.to_vec()).expect("utf-8 body"))
}

fn row(service: WorkerService, pending: i64, oldest: i64) -> WorkerHeartbeatRow {
    WorkerHeartbeatRow {
        service,
        status: HeartbeatStatus::Ok,
        pending_count: pending,
        oldest_pending_seconds: oldest,
        recent_failure_count: 0,
        last_error_code: None,
        last_seen_seconds: 10,
        drain_progress_age_seconds: (service == WorkerService::Relay).then_some(1),
    }
}

fn inputs() -> StatusProbeInputs {
    StatusProbeInputs {
        db_reachable: true,
        migrations_applied: Some(230),
        heartbeats_loaded: true,
        heartbeats: vec![
            row(WorkerService::Relay, 2, 3),
            row(WorkerService::WebhookSender, 4, 5),
            row(WorkerService::Notifier, 6, 7),
            row(WorkerService::AgentWorker, 8, 9),
        ],
        scheduler_enabled: true,
        scheduler_blocked: false,
        scheduler_health: SchedulerHealthSnapshot {
            started: true,
            last_seen_seconds: Some(4),
            last_tick_failed: false,
            pending: 0,
            recent_failures: 0,
        },
        storage_backend: "local",
        storage_healthy: None,
        stale_after_seconds: 90,
        drain_stall_after_seconds: momo_db::DEFAULT_RELAY_DRAIN_STALL_SECS,
        disabled_workers: BTreeSet::new(),
        version: "0.1.48".to_string(),
        checked_at: "2026-12-14T09:00:00Z".to_string(),
    }
}

/// Every `name{labels} value` sample line → (name, [(label, value)]).
fn samples(body: &str) -> Vec<(String, Vec<(String, String)>)> {
    let mut out = Vec::new();
    for line in body.lines() {
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let (series, _value) = line.rsplit_once(' ').expect("sample has a value");
        let (name, labels) = match series.split_once('{') {
            None => (series.to_string(), Vec::new()),
            Some((name, rest)) => {
                let inner = rest.strip_suffix('}').expect("labels close with }");
                let mut labels = Vec::new();
                for pair in inner.split(",") {
                    let (key, value) = pair.split_once('=').expect("label is key=value");
                    let value = value
                        .strip_prefix('\"')
                        .and_then(|v| v.strip_suffix('\"'))
                        .expect("label value is quoted");
                    labels.push((key.to_string(), value.to_string()));
                }
                (name.to_string(), labels)
            }
        };
        out.push((name, labels));
    }
    out
}

#[tokio::test]
async fn metrics_mount_only_when_switched_on_with_a_token() {
    // Default: off.
    let default_settings = StatusSettings::default();
    assert!(!default_settings.metrics_enabled);
    assert!(!default_settings.metrics_mounted());

    // Switch on, no token: not mounted, and the boot is refused.
    let lookup_no_token = |name: &str| match name {
        "OORT_METRICS_ENABLED" => Some("true".to_string()),
        _ => None,
    };
    let no_token = StatusSettings::from_lookup(lookup_no_token);
    assert!(no_token.metrics_enabled);
    assert!(!no_token.metrics_mounted());
    let webhook = WebhookSettings::default();
    let boot = no_token.boot_error(
        "jwt-signing-secret-for-metrics-unit-tests-0123456789",
        &webhook,
        None,
        None,
        &RealtimeSettings::default(),
        &EphemeralSettings::default(),
        &AgentGatewaySettings::default(),
    );
    assert_eq!(boot, Some("OORT_METRICS_ENABLED=true needs OORT_STATUS_TOKEN"));

    // Token, switch off (only `/v1/status` wanted): metrics stay unmounted.
    let token_only = StatusSettings::from_lookup(|name: &str| match name {
        "OORT_STATUS_TOKEN" => Some(VALID_STATUS_TOKEN.to_string()),
        "OORT_METRICS_ENABLED" => Some("yes".to_string()),
        _ => None,
    });
    assert!(!token_only.metrics_enabled, "only an exact `true` opens metrics");
    assert!(!token_only.metrics_mounted());

    // Both: mounted.
    let both = StatusSettings::from_lookup(|name: &str| match name {
        "OORT_STATUS_TOKEN" => Some(VALID_STATUS_TOKEN.to_string()),
        "OORT_METRICS_ENABLED" => Some(" true ".to_string()),
        _ => None,
    });
    assert!(both.metrics_mounted());

    // The router agrees, and the handler itself refuses while unmounted (defense in depth).
    let off_router = format!("{:?}", build_app(state_with(token_only.clone())));
    assert!(!off_router.contains("\"/metrics\""), "metrics must not be mounted without the switch");
    assert!(off_router.contains("\"/healthz\""), "positive control: the router debug lists paths");
    let on_router = format!("{:?}", build_app(state_with(both.clone())));
    assert!(on_router.contains("\"/metrics\""), "switch + token must mount /metrics");

    let mut headers = HeaderMap::new();
    headers.insert(STATUS_TOKEN_HEADER, HeaderValue::from_static(VALID_STATUS_TOKEN));
    let response = metrics(State(state_with(token_only)), headers, ext([10, 0, 0, 1])).await;
    assert_eq!(response.status(), StatusCode::NOT_FOUND);
}

#[tokio::test]
async fn metrics_open_only_with_the_operator_status_token() {
    let state = state_with(metrics_settings(Some(VALID_STATUS_TOKEN)));

    // No token at all → 401 (never a quiet unauthenticated answer).
    let (status, _, body) =
        body_text(metrics(State(state.clone()), HeaderMap::new(), ext([10, 1, 0, 1])).await).await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    assert!(!body.contains("oort_"), "a refused scrape carries no metric: {body}");

    // Wrong token → 401.
    let mut wrong = HeaderMap::new();
    wrong.insert(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static("mTk9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW2qM4rY"),
    );
    let response = metrics(State(state.clone()), wrong, ext([10, 1, 0, 2])).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // The right value as `Authorization: Bearer` → 401: a session header never opens metrics.
    let mut bearer = HeaderMap::new();
    bearer.insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {VALID_STATUS_TOKEN}")).unwrap(),
    );
    let response = metrics(State(state.clone()), bearer, ext([10, 1, 0, 3])).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // A user session riding along with a valid operator token → still 401.
    let mut session_and_token = HeaderMap::new();
    session_and_token.insert(AUTHORIZATION, HeaderValue::from_static("Bearer eyJhbGciOiJIUzI1NiJ9.e30.x"));
    session_and_token.insert(STATUS_TOKEN_HEADER, HeaderValue::from_static(VALID_STATUS_TOKEN));
    let response = metrics(State(state.clone()), session_and_token, ext([10, 1, 0, 4])).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // Two token headers → 401.
    let mut doubled = HeaderMap::new();
    doubled.append(STATUS_TOKEN_HEADER, HeaderValue::from_static(VALID_STATUS_TOKEN));
    doubled.append(STATUS_TOKEN_HEADER, HeaderValue::from_static(VALID_STATUS_TOKEN));
    let response = metrics(State(state.clone()), doubled, ext([10, 1, 0, 5])).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // Positive control: the operator token opens it (the dead DB shows as down, not as an error).
    let mut good = HeaderMap::new();
    good.insert(STATUS_TOKEN_HEADER, HeaderValue::from_static(VALID_STATUS_TOKEN));
    let (status, headers, body) =
        body_text(metrics(State(state.clone()), good, ext([10, 1, 0, 6])).await).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(headers.get(CONTENT_TYPE).unwrap(), METRICS_CONTENT_TYPE);
    assert!(body.contains("oort_build_info{version=\"0.1.48-test\"} 1"), "{body}");
    assert!(body.contains("oort_service_up{service=\"database\"} 0"), "{body}");
    assert_eq!(headers.get(VARY).unwrap(), "X-Oort-Status-Token, Authorization");

    // Failed attempts spend the per-IP budget (limit 3): the 4th from one address is 429, and
    // then even the right token waits.
    let ip = [10, 1, 9, 9];
    for _ in 0..3 {
        let response = metrics(State(state.clone()), HeaderMap::new(), ext(ip)).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let response = metrics(State(state.clone()), HeaderMap::new(), ext(ip)).await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    let mut good = HeaderMap::new();
    good.insert(STATUS_TOKEN_HEADER, HeaderValue::from_static(VALID_STATUS_TOKEN));
    let response = metrics(State(state), good, ext(ip)).await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    assert_eq!(
        response.headers().get(VARY).unwrap(),
        "X-Oort-Status-Token, Authorization"
    );
}

fn status_settings_with_metrics() -> StatusSettings {
    StatusSettings {
        enabled: true,
        ..metrics_settings(Some(VALID_STATUS_TOKEN))
    }
}

fn wrong_status_token() -> HeaderMap {
    let mut wrong = HeaderMap::new();
    wrong.insert(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static("mTk9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW2qM4rY"),
    );
    wrong
}

#[tokio::test]
async fn metrics_and_status_share_one_failed_token_budget_per_ip() {
    // /metrics spends the whole budget (limit 3) → /v1/status with a token is 429 at once.
    let state = state_with(status_settings_with_metrics());
    let ip = [10, 2, 0, 1];
    for _ in 0..3 {
        let response = metrics(State(state.clone()), wrong_status_token(), ext(ip)).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let response = status(State(state.clone()), wrong_status_token(), ext(ip)).await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
    // Positive control: another address is not blocked.
    let response = status(State(state), wrong_status_token(), ext([10, 2, 0, 2])).await;
    assert_eq!(response.status(), StatusCode::UNAUTHORIZED);

    // The other way: /v1/status spends it → /metrics is 429 at once.
    let state = state_with(status_settings_with_metrics());
    let ip = [10, 2, 1, 1];
    for _ in 0..3 {
        let response = status(State(state.clone()), wrong_status_token(), ext(ip)).await;
        assert_eq!(response.status(), StatusCode::UNAUTHORIZED);
    }
    let response = metrics(State(state), wrong_status_token(), ext(ip)).await;
    assert_eq!(response.status(), StatusCode::TOO_MANY_REQUESTS);
}

#[test]
fn every_metric_label_name_is_one_of_the_closed_nine() {
    let http = HttpMetrics::default();
    http.record(
        RouteGroup::from_template("/v1/workspaces/{ws}/channels/{channel}/messages"),
        201,
    );
    http.record(RouteGroup::from_template("/v1/workspaces/{ws}/channels"), 404);
    http.record(RouteGroup::Unmatched, 404);
    let snapshot = MetricsSnapshot {
        detailed: evaluate_installation_status(inputs()),
        http: http.snapshot(),
        db_pool_in_use: 3,
    };
    let body = render_metrics(&snapshot);

    let allowed: BTreeSet<&str> = LabelName::ALL.iter().map(|label| label.as_str()).collect();
    assert_eq!(
        allowed,
        BTreeSet::from([
            "service",
            "kind",
            "format",
            "result",
            "reason",
            "stage",
            "route_group",
            "status_class",
            "version",
        ])
    );
    let groups: BTreeSet<&str> = RouteGroup::ALL.iter().map(|g| g.as_str()).collect();
    let services = BTreeSet::from([
        "database",
        "relay",
        "webhook-sender",
        "notifier",
        "agent-worker",
        "scheduler",
    ]);
    let kinds = BTreeSet::from(["broadcast", "webhook_delivery", "push", "agent_job"]);
    let classes: BTreeSet<&str> = STATUS_CLASSES.iter().copied().collect();

    let parsed = samples(&body);
    assert!(parsed.len() >= 15, "positive control: the body has samples\n{body}");
    for (name, labels) in &parsed {
        assert!(name.starts_with("oort_"), "{name}");
        for (label, value) in labels {
            assert!(allowed.contains(label.as_str()), "label `{label}` on {name} is outside the nine");
            let closed = match label.as_str() {
                "service" => services.contains(value.as_str()),
                "kind" => kinds.contains(value.as_str()),
                "route_group" => groups.contains(value.as_str()),
                "status_class" => classes.contains(value.as_str()),
                "version" => value == "0.1.48",
                _ => false,
            };
            assert!(closed, "label {label}=\"{value}\" on {name} is not a closed value");
        }
    }

    // The families this tree backs are there, with the numbers the heartbeat rows carried.
    for line in [
        "oort_service_up{service=\"relay\"} 1",
        "oort_service_up{service=\"scheduler\"} 1",
        "oort_outbox_pending{kind=\"broadcast\"} 2",
        "oort_outbox_pending{kind=\"agent_job\"} 8",
        "oort_outbox_oldest_pending_seconds{kind=\"webhook_delivery\"} 5",
        "oort_outbox_oldest_pending_seconds{kind=\"push\"} 7",
        "oort_agent_jobs_oldest_seconds 9",
        "oort_http_requests_total{route_group=\"messages\",status_class=\"2xx\"} 1",
        "oort_http_requests_total{route_group=\"channels\",status_class=\"4xx\"} 1",
        "oort_http_requests_total{route_group=\"unmatched\",status_class=\"4xx\"} 1",
        "oort_db_pool_in_use 3",
        "oort_build_info{version=\"0.1.48\"} 1",
    ] {
        assert!(body.lines().any(|l| l == line), "missing `{line}`\n{body}");
    }
    // Families not backed by this tree are not emitted (ADR-0234 D3 list, PR table).
    for later in [
        "oort_webhook_deliveries_total",
        "oort_webhook_subscriptions_disabled_total",
        "oort_signal_received_total",
        "oort_signal_runs_total",
        "oort_signal_paused",
        "oort_doorbell_rings_total",
        "oort_push_sent_total",
    ] {
        assert!(!body.contains(later), "{later} must wait for its feature");
    }
    // Storage is not probed per scrape, so it is not listed.
    assert!(!body.contains("service=\"storage\""), "{body}");
}

#[test]
fn route_groups_come_from_the_route_template_not_the_path() {
    let marker = "6857dead-beef-4bad-8bad-6857c0ffee00";
    for (template, want) in [
        ("/healthz", RouteGroup::Health),
        ("/health", RouteGroup::Health),
        ("/v1/status", RouteGroup::Status),
        ("/metrics", RouteGroup::Metrics),
        ("/v1/auth/login", RouteGroup::Auth),
        ("/v1/oauth/token", RouteGroup::Auth),
        ("/.well-known/oauth-authorization-server", RouteGroup::Auth),
        ("/v1/me", RouteGroup::Me),
        ("/v1/workspaces/{ws}/channels", RouteGroup::Channels),
        ("/v1/workspaces/{ws}/dms/{dm}", RouteGroup::Channels),
        ("/v1/workspaces/{ws}/channels/{channel}/messages", RouteGroup::Messages),
        ("/v1/workspaces/{ws}/attachments/{id}", RouteGroup::Files),
        ("/__momo_stub/drive/uploads/{token}", RouteGroup::Files),
        ("/v1/workspaces/{ws}/agents", RouteGroup::Agents),
        ("/v1/workspaces/{ws}/work-items", RouteGroup::Work),
        ("/v1/workspaces/{ws}/members", RouteGroup::Workspace),
        ("/hooks/{token}", RouteGroup::Hooks),
        ("/v1/mcp/agent-port", RouteGroup::Mcp),
        ("/v1/centrifugo/subscribe", RouteGroup::Realtime),
        ("/v1/join", RouteGroup::OtherApi),
        ("/something", RouteGroup::Other),
    ] {
        assert_eq!(RouteGroup::from_template(template), want, "{template}");
    }
    // Whatever text arrives, the group is one of the closed values and never carries it.
    let groups: Vec<RouteGroup> = RouteGroup::ALL.to_vec();
    for raw in [
        format!("/v1/workspaces/{marker}/channels/{marker}/messages"),
        format!("/v1/workspaces/{marker}/{marker}"),
        format!("/{marker}"),
    ] {
        let group = RouteGroup::from_template(&raw);
        assert!(groups.contains(&group));
        assert!(!group.as_str().contains(marker));
    }
}

#[test]
fn every_edge_caddyfile_answers_metrics_with_an_explicit_403() {
    let root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    // The edge set is named file by file (a directory read would make the whole infra/rust tree a
    // cargo-lane input, #4055); the railway edge dir is discovered, so a new file there is caught.
    let mut found = BTreeSet::from([
        "infra/rust/Caddyfile".to_string(),
        "infra/rust/Caddyfile.host-network".to_string(),
        "infra/rust/Caddyfile.local".to_string(),
    ]);
    for entry in std::fs::read_dir(root.join("infra/railway")).expect("read infra/railway") {
        let name = entry.expect("dir entry").file_name().to_string_lossy().to_string();
        if name.starts_with("Caddyfile") {
            found.insert(format!("infra/railway/{name}"));
        }
    }
    assert_eq!(
        found,
        BTreeSet::from([
            "infra/railway/Caddyfile.railway".to_string(),
            "infra/rust/Caddyfile".to_string(),
            "infra/rust/Caddyfile.host-network".to_string(),
            "infra/rust/Caddyfile.local".to_string(),
        ]),
        "edge Caddyfile set changed — give the new edge the /metrics 403 block and list it here"
    );
    let block = "\thandle /metrics* {\n\t\trespond 403\n\t}\n";
    for file in &found {
        let text = std::fs::read_to_string(root.join(file)).expect("read Caddyfile");
        assert_eq!(text.matches(block).count(), 1, "{file}: one exact /metrics 403 block");
        let at = text.find(block).unwrap();
        let spa = text.find("\thandle {\n").expect("SPA handle");
        assert!(at < spa, "{file}: the /metrics block sits before the SPA fallback");
        // No other directive line names /metrics (comments may).
        let other = text
            .lines()
            .filter(|line| !line.trim_start().starts_with('#'))
            .filter(|line| line.contains("/metrics"))
            .count();
        assert_eq!(other, 1, "{file}: only the 403 matcher names /metrics");
    }
}

#[test]
fn log_format_parses_text_json_and_falls_back_on_anything_else() {
    let text = LogFormatChoice {
        format: LogFormat::Text,
        unreadable: false,
    };
    let json = LogFormatChoice {
        format: LogFormat::Json,
        unreadable: false,
    };
    let fallback = LogFormatChoice {
        format: LogFormat::Text,
        unreadable: true,
    };
    assert_eq!(parse_log_format(None), text);
    assert_eq!(parse_log_format(Some("")), text);
    assert_eq!(parse_log_format(Some("  ")), text);
    assert_eq!(parse_log_format(Some("text")), text);
    assert_eq!(parse_log_format(Some(" TEXT ")), text);
    assert_eq!(parse_log_format(Some("json")), json);
    assert_eq!(parse_log_format(Some(" JSON\n")), json);
    for unreadable in ["yaml", "jsonl", "json,text", "1"] {
        assert_eq!(parse_log_format(Some(unreadable)), fallback, "{unreadable}");
    }
}

#[derive(Clone, Default)]
struct Buffer(Arc<Mutex<Vec<u8>>>);

impl Write for Buffer {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl Buffer {
    fn text(&self) -> String {
        String::from_utf8(self.0.lock().unwrap().clone()).expect("utf-8 log")
    }
}

const SECRET_MARKER: &str = "SECRETmk6857tokenQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW";
const VISIBLE_MARKER: &str = "VISIBLEmk6857plainfield";

fn emit_the_same_events() {
    let settings = StatusSettings {
        token: Some(SECRET_MARKER.to_string()),
        ..StatusSettings::default()
    };
    let span = tracing::info_span!("boot", settings = ?settings, plain = VISIBLE_MARKER);
    let _entered = span.enter();
    tracing::info!(settings = ?settings, plain = %VISIBLE_MARKER, count = 3_u64, "status settings");
}

#[test]
fn json_and_text_logs_hide_the_same_secret() {
    let json_buffer = Buffer::default();
    let writer = json_buffer.clone();
    // The same builder `main` uses for LOG_FORMAT=json.
    let json_subscriber = json_fmt().with_writer(move || writer.clone()).finish();
    tracing::subscriber::with_default(json_subscriber, emit_the_same_events);

    let text_buffer = Buffer::default();
    let writer = text_buffer.clone();
    let text_subscriber = tracing_subscriber::fmt()
        .with_writer(move || writer.clone())
        .with_ansi(false)
        .finish();
    tracing::subscriber::with_default(text_subscriber, emit_the_same_events);

    let json_log = json_buffer.text();
    let text_log = text_buffer.text();

    // No terminal escape codes inside the JSON (span fields come from the default field formatter).
    // serde_json writes an ESC byte as the six characters \u001b, so look for both.
    assert!(
        !json_log.contains('\u{1b}') && !json_log.contains("\\u001b"),
        "ANSI escape in JSON log: {json_log}"
    );
    // One JSON object per line.
    let lines: Vec<&str> = json_log.lines().collect();
    assert_eq!(lines.len(), 1, "{json_log}");
    let line: serde_json::Value = serde_json::from_str(lines[0]).expect("a JSON line");
    assert_eq!(line["level"], "INFO");
    assert_eq!(line["message"], "status settings");
    assert_eq!(line["fields"]["count"], 3);
    assert_eq!(line["spans"][0]["name"], "boot");
    assert!(line["timestamp"].as_str().is_some_and(|t| t.ends_with('Z')));

    // Positive control: a plain field reaches both logs (the capture works), in the event and span.
    assert_eq!(json_log.matches(VISIBLE_MARKER).count(), 2, "{json_log}");
    assert_eq!(text_log.matches(VISIBLE_MARKER).count(), 2, "{text_log}");
    // The secret reaches neither: both formats read the field through the same redacting Debug.
    assert_eq!(json_log.matches(SECRET_MARKER).count(), 0, "{json_log}");
    assert_eq!(text_log.matches(SECRET_MARKER).count(), 0, "{text_log}");
    assert!(json_log.contains("token_configured: true"), "{json_log}");
}
