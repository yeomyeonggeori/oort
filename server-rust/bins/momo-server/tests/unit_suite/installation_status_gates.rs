//! #6713 (ADR-0234 D1 · D2 · H1~H5 · H8) — DB-free gate, evaluator, cache, boot-validation,
//! lockdown-parity, compose-isolation, and OpenAPI contract tests for `GET /v1/status`.
//!
//! Runs in plain `cargo test -p momo-server --test unit_suite -- installation_status_gates`
//! without PostgreSQL or sockets.

use std::collections::BTreeSet;
use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use axum::extract::{ConnectInfo, State};
use axum::http::header::{AUTHORIZATION, CACHE_CONTROL, RETRY_AFTER, VARY};
use axum::http::{Extensions, HeaderMap, HeaderValue, StatusCode};
use momo_db::{HeartbeatErrorCode, HeartbeatStatus, WorkerHeartbeatRow, WorkerService};
use momo_server::config::{
    AgentGatewaySettings, EphemeralSettings, RealtimeSettings, StatusSettings, WebhookSettings,
};
use momo_server::routes::status::{
    evaluate_installation_status, status, ComponentStatus, OverallStatus, PublicStatusResponse,
    StatusCache, StatusErrorCode, StatusProbeInputs, STATUS_TOKEN_HEADER,
};
use momo_server::scheduler::SchedulerHealthSnapshot;
use momo_server::{build_app, AppState};
use serde_json::Value;

const VALID_STATUS_TOKEN: &str = "sTk9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW2qM4rX";

fn dead_pool() -> momo_db::PgPool {
    momo_db::sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(50))
        .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
        .expect("a lazy pool never dials")
}

fn state_with_status(settings: StatusSettings) -> AppState {
    AppState::new(
        dead_pool(),
        "jwt-signing-secret-for-status-unit-tests-0123456789".to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_status(settings)
}

fn enabled_settings(token: Option<&str>) -> StatusSettings {
    StatusSettings {
        enabled: true,
        token: token.map(str::to_string),
        cache_ttl: Duration::from_secs(5),
        stale_after_seconds: 90,
        failed_token_per_ip_limit: 3,
        version: "0.1.48-test".to_string(),
        ..StatusSettings::default()
    }
}

fn extensions_with_ip(octets: [u8; 4]) -> Extensions {
    let mut ext = Extensions::new();
    ext.insert(ConnectInfo(SocketAddr::new(
        IpAddr::V4(Ipv4Addr::from(octets)),
        43210,
    )));
    ext
}

async fn response_json(response: axum::response::Response) -> (StatusCode, HeaderMap, Value) {
    let status_code = response.status();
    let headers = response.headers().clone();
    let bytes = axum::body::to_bytes(response.into_body(), 1024 * 1024)
        .await
        .expect("read body bytes");
    let body: Value = serde_json::from_slice(&bytes).expect("valid json body");
    (status_code, headers, body)
}

fn fresh_row(service: WorkerService, last_seen_seconds: i64) -> WorkerHeartbeatRow {
    WorkerHeartbeatRow {
        service,
        status: HeartbeatStatus::Ok,
        pending_count: 0,
        oldest_pending_seconds: 0,
        recent_failure_count: 0,
        last_error_code: None,
        last_seen_seconds,
        // Only relay reports drain progress; a healthy relay finished an iteration just now.
        drain_progress_age_seconds: (service == WorkerService::Relay).then_some(1),
    }
}

fn healthy_inputs() -> StatusProbeInputs {
    StatusProbeInputs {
        db_reachable: true,
        migrations_applied: Some(215),
        heartbeats_loaded: true,
        heartbeats: vec![
            fresh_row(WorkerService::Relay, 12),
            fresh_row(WorkerService::WebhookSender, 15),
            fresh_row(WorkerService::Notifier, 18),
            fresh_row(WorkerService::AgentWorker, 20),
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
        storage_healthy: Some(true),
        stale_after_seconds: 90,
        drain_stall_after_seconds: momo_db::DEFAULT_RELAY_DRAIN_STALL_SECS,
        disabled_workers: BTreeSet::new(),
        version: "0.1.48".to_string(),
        checked_at: "2026-12-10T09:00:00Z".to_string(),
    }
}

/// Acceptance #9 · #10 / ADR-0234 H8: switch defaults off (`404`, route absent from router),
/// opens only when `OORT_STATUS_ENABLED=true`, and `/healthz` + `/health` remain mounted either way.
#[tokio::test]
async fn switch_defaults_off_and_router_mounts_status_only_when_enabled() {
    let default_state = state_with_status(StatusSettings::default());
    assert!(!default_state.status.enabled);

    let off_router = build_app(default_state.clone());
    let off_debug = format!("{off_router:?}");
    assert!(
        !off_debug.contains("\"/v1/status\""),
        "default-off router must not mount /v1/status"
    );
    assert!(
        off_debug.contains("\"/healthz\"") && off_debug.contains("\"/health\""),
        "existing /healthz and /health must stay mounted when status is off"
    );

    // Handler-level defense in depth: even calling handler directly with a valid token returns 404.
    let off_with_token = StatusSettings {
        token: Some(VALID_STATUS_TOKEN.to_string()),
        ..StatusSettings::default()
    };
    let mut headers = HeaderMap::new();
    headers.insert(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static(VALID_STATUS_TOKEN),
    );
    let direct = status(
        State(state_with_status(off_with_token)),
        headers,
        extensions_with_ip([198, 51, 100, 1]),
    )
    .await;
    assert_eq!(direct.status(), StatusCode::NOT_FOUND);

    // Positive control: enabling mounts `/v1/status` while keeping `/healthz` and `/health`.
    let on_router = build_app(state_with_status(enabled_settings(Some(
        VALID_STATUS_TOKEN,
    ))));
    let on_debug = format!("{on_router:?}");
    assert!(
        on_debug.contains("\"/v1/status\""),
        "enabled router must mount /v1/status"
    );
    assert!(
        on_debug.contains("\"/healthz\"") && on_debug.contains("\"/health\""),
        "existing /healthz and /health must stay mounted when status is on"
    );
}

/// Acceptance #6 / ADR-0234 H2: boot validation rejects <32 bytes, >256 bytes, whitespace/control,
/// weak/placeholder values, low-entropy repeats, and reuse of every root secret / master key.
#[test]
fn status_token_boot_validation_rejects_short_weak_and_reused_keys() {
    // Switch parsing: only exact `true` (after trim) opens it.
    for off in [
        None,
        Some(""),
        Some("false"),
        Some("1"),
        Some("True"),
        Some("yes"),
    ] {
        let parsed = StatusSettings::from_lookup(|k| {
            if k == "OORT_STATUS_ENABLED" {
                off.map(str::to_string)
            } else {
                None
            }
        });
        assert!(!parsed.enabled, "OORT_STATUS_ENABLED={off:?} must stay off");
    }
    for on in ["true", " true ", "true\n"] {
        let parsed = StatusSettings::from_lookup(|k| {
            if k == "OORT_STATUS_ENABLED" {
                Some(on.to_string())
            } else {
                None
            }
        });
        assert!(parsed.enabled, "OORT_STATUS_ENABLED={on:?} must enable");
    }

    let jwt = "jwt-secret-distinct-value-0123456789abcdef";
    let webhook = WebhookSettings {
        ingress_master_key: "ingress-master-key-distinct-0123456789abcd".to_string(),
        outbound_master_key: "outbound-master-key-distinct-0123456789abc".to_string(),
        ..WebhookSettings::default()
    };
    let provider_key = "provider-link-master-key-0123456789abcdef";
    let github_key = "github-app-master-key-0123456789abcdef012";
    let realtime = RealtimeSettings {
        cent_token_hmac: Some("cent-token-hmac-distinct-0123456789abcdef".to_string()),
        cent_proxy_secret: Some("cent-proxy-secret-distinct-0123456789abcd".to_string()),
        ..RealtimeSettings::default()
    };
    let ephemeral = EphemeralSettings {
        cent_api_url: None,
        cent_api_key: Some("cent-api-key-distinct-value-0123456789abcd".to_string()),
        ..EphemeralSettings::default()
    };
    let agent_gateway = AgentGatewaySettings {
        secret: "agent-gateway-secret-distinct-0123456789ab".to_string(),
        ..AgentGatewaySettings::default()
    };

    let check = |token: Option<&str>| {
        let settings = StatusSettings {
            enabled: true,
            token: token.map(str::to_string),
            ..StatusSettings::default()
        };
        settings.boot_error(
            jwt,
            &webhook,
            Some(provider_key),
            Some(github_key),
            &realtime,
            &ephemeral,
            &agent_gateway,
        )
    };

    // Absent token is permitted (detailed view stays 401; public one-line works).
    assert_eq!(check(None), None);

    // Positive control: strong independent 42-byte token passes.
    assert_eq!(check(Some(VALID_STATUS_TOKEN)), None);

    // 31 bytes (just under floor) → rejected.
    assert_eq!(
        check(Some("1234567890abcdefghijklmnopqrstu")),
        Some("OORT_STATUS_TOKEN must be at least 32 bytes")
    );
    // 257 bytes → rejected.
    let too_long: String = (0..257).map(|i| (b'a' + (i % 26) as u8) as char).collect();
    assert_eq!(
        check(Some(&too_long)),
        Some("OORT_STATUS_TOKEN must be at most 256 bytes")
    );
    // Whitespace / newline → rejected.
    assert!(check(Some(&format!("{VALID_STATUS_TOKEN} "))).is_some());
    assert!(check(Some(&format!("{VALID_STATUS_TOKEN}\n"))).is_some());
    // Weak / placeholder strings (>=32 bytes) → rejected.
    assert_eq!(
        check(Some("change-me-status-token-0123456789abcdef")),
        Some("OORT_STATUS_TOKEN must not use a weak or placeholder value")
    );
    assert_eq!(
        check(Some("placeholder-status-token-0123456789abcd")),
        Some("OORT_STATUS_TOKEN must not use a weak or placeholder value")
    );
    // Low entropy repetition (>=32 bytes) → rejected.
    assert_eq!(
        check(Some(&"a".repeat(48))),
        Some("OORT_STATUS_TOKEN has insufficient entropy (too few distinct characters)")
    );
    assert_eq!(
        check(Some(&"ab12".repeat(12))),
        Some("OORT_STATUS_TOKEN has insufficient entropy (too few distinct characters)")
    );

    // Key reuse against EVERY root secret / master key → rejected.
    for (reused, expected_msg) in [
        (jwt, "OORT_STATUS_TOKEN must not reuse JWT_HMAC"),
        (
            webhook.outbound_master_key.as_str(),
            "OORT_STATUS_TOKEN must not reuse OUTBOUND_WEBHOOK_MASTER_KEY",
        ),
        (
            webhook.ingress_master_key.as_str(),
            "OORT_STATUS_TOKEN must not reuse WEBHOOK_INGRESS_MASTER_KEY",
        ),
        (
            provider_key,
            "OORT_STATUS_TOKEN must not reuse PROVIDER_LINK_MASTER_KEY",
        ),
        (
            github_key,
            "OORT_STATUS_TOKEN must not reuse GITHUB_APP_MASTER_KEY",
        ),
        (
            realtime.cent_token_hmac.as_deref().unwrap(),
            "OORT_STATUS_TOKEN must not reuse CENT_TOKEN_HMAC",
        ),
        (
            realtime.cent_proxy_secret.as_deref().unwrap(),
            "OORT_STATUS_TOKEN must not reuse CENT_PROXY_SECRET",
        ),
        (
            ephemeral.cent_api_key.as_deref().unwrap(),
            "OORT_STATUS_TOKEN must not reuse CENT_API_KEY",
        ),
        (
            agent_gateway.secret.as_str(),
            "OORT_STATUS_TOKEN must not reuse MOMO_AGENT_GATEWAY_SECRET",
        ),
    ] {
        assert_eq!(
            check(Some(reused)),
            Some(expected_msg),
            "reused secret must fail boot: {expected_msg}"
        );
    }

    // Debug formatting redacts the raw token.
    let debug = format!("{:?}", enabled_settings(Some(VALID_STATUS_TOKEN)));
    assert!(!debug.contains(VALID_STATUS_TOKEN));
    assert!(debug.contains("token_configured: true"));
}

/// Acceptance #2 · #11 / ADR-0234 H1: unauthenticated response has EXACTLY two keys
/// (`status`, `checked_at`), no version, no component names, no numbers.
#[tokio::test]
async fn public_status_response_has_exact_two_keys_and_no_extra_fields() {
    for variant in [
        (OverallStatus::Ok, "ok"),
        (OverallStatus::Degraded, "degraded"),
        (OverallStatus::Down, "down"),
    ] {
        let dto = PublicStatusResponse {
            status: variant.0,
            checked_at: "2026-12-10T09:00:00Z".to_string(),
        };
        let value = serde_json::to_value(&dto).expect("serialize public status");
        let obj = value.as_object().expect("json object");
        let keys: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            BTreeSet::from(["checked_at", "status"]),
            "public response must contain exactly status and checked_at"
        );
        assert_eq!(obj["status"], variant.1);
    }

    // Live handler check (no token, dead pool ⇒ 503 down, exact two keys).
    let state = state_with_status(enabled_settings(Some(VALID_STATUS_TOKEN)));
    let response = status(
        State(state),
        HeaderMap::new(),
        extensions_with_ip([198, 51, 100, 2]),
    )
    .await;
    let (code, headers, body) = response_json(response).await;
    assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(headers.get(CACHE_CONTROL).unwrap(), "no-store");
    assert!(headers
        .get(VARY)
        .unwrap()
        .to_str()
        .unwrap()
        .contains("X-Oort-Status-Token"));

    let obj = body.as_object().expect("public status is JSON object");
    let keys: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
    assert_eq!(
        keys,
        BTreeSet::from(["checked_at", "status"]),
        "handler public response must carry exact two keys, got {keys:?}"
    );
    assert_eq!(obj["status"], "down");
    let checked_at = obj["checked_at"].as_str().expect("checked_at string");
    chrono::DateTime::parse_from_rfc3339(checked_at).expect("checked_at is RFC3339");
}

/// Acceptance #6 · #11 / ADR-0234 H2: wrong status token, duplicate headers, unset server token,
/// and `Authorization: Bearer <admin-jwt>` all return 401 (never public 200) and trigger per-IP
/// 429 rate limiting, while the valid status token succeeds from a fresh IP.
#[tokio::test]
async fn invalid_token_and_authorization_header_return_401_and_rate_limit_per_ip() {
    let state = state_with_status(enabled_settings(Some(VALID_STATUS_TOKEN)));

    // 1. Authorization: Bearer <user/admin jwt> is refused (401), never detailed, never public 200.
    let mut auth_headers = HeaderMap::new();
    auth_headers.insert(
        AUTHORIZATION,
        HeaderValue::from_static("Bearer eyJhbGciOiJIUzI1NiJ9.eyJyb2xlIjoiYWRtaW4ifQ.sig"),
    );
    let (code, _, body) = response_json(
        status(
            State(state.clone()),
            auth_headers,
            extensions_with_ip([203, 0, 113, 1]),
        )
        .await,
    )
    .await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);
    assert!(body.get("components").is_none());

    // 2. Mixed valid X-Oort-Status-Token + Authorization header is ALSO refused (401).
    let mut mixed_headers = HeaderMap::new();
    mixed_headers.insert(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static(VALID_STATUS_TOKEN),
    );
    mixed_headers.insert(AUTHORIZATION, HeaderValue::from_static("Bearer some-jwt"));
    let (code, _, _) = response_json(
        status(
            State(state.clone()),
            mixed_headers,
            extensions_with_ip([203, 0, 113, 2]),
        )
        .await,
    )
    .await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);

    // 3. Duplicate X-Oort-Status-Token headers (even with valid value) → 401.
    let mut dup_headers = HeaderMap::new();
    dup_headers.append(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static(VALID_STATUS_TOKEN),
    );
    dup_headers.append(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static(VALID_STATUS_TOKEN),
    );
    let (code, _, _) = response_json(
        status(
            State(state.clone()),
            dup_headers,
            extensions_with_ip([203, 0, 113, 3]),
        )
        .await,
    )
    .await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);

    // 4. Server with OORT_STATUS_TOKEN unset rejects any presented X-Oort-Status-Token with 401.
    let no_token_state = state_with_status(enabled_settings(None));
    let mut presented = HeaderMap::new();
    presented.insert(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static(VALID_STATUS_TOKEN),
    );
    let (code, _, _) = response_json(
        status(
            State(no_token_state),
            presented,
            extensions_with_ip([203, 0, 113, 4]),
        )
        .await,
    )
    .await;
    assert_eq!(code, StatusCode::UNAUTHORIZED);

    // 5. Per-IP rate limit on wrong tokens (limit = 3 in test config):
    //    attempts 1..=3 get 401, attempt 4 gets 429 with Retry-After, and even a valid token from
    //    the exhausted IP is turned away with 429 before comparing, while another IP succeeds!
    let attacker_ip = [203, 0, 113, 50];
    for attempt in 1..=3 {
        let mut bad = HeaderMap::new();
        bad.insert(
            STATUS_TOKEN_HEADER,
            HeaderValue::from_static("wrong-token-value-0000000000000000000000"),
        );
        let (code, err_headers, body) =
            response_json(status(State(state.clone()), bad, extensions_with_ip(attacker_ip)).await)
                .await;
        assert_eq!(
            code,
            StatusCode::UNAUTHORIZED,
            "attempt {attempt} must be 401 (never silent public 200)"
        );
        assert_eq!(
            err_headers.get(CACHE_CONTROL).and_then(|v| v.to_str().ok()),
            Some("no-store"),
            "401 response must carry Cache-Control: no-store"
        );
        assert_eq!(
            err_headers.get(VARY).and_then(|v| v.to_str().ok()),
            Some("X-Oort-Status-Token, Authorization"),
            "401 response must carry Vary: X-Oort-Status-Token, Authorization"
        );
        assert!(body.get("components").is_none());
    }

    // Attempt 4 from same IP (even with valid token!) → 429 + Retry-After.
    let mut valid_from_blocked = HeaderMap::new();
    valid_from_blocked.insert(
        STATUS_TOKEN_HEADER,
        HeaderValue::from_static(VALID_STATUS_TOKEN),
    );
    let (code, headers, _) = response_json(
        status(
            State(state.clone()),
            valid_from_blocked.clone(),
            extensions_with_ip(attacker_ip),
        )
        .await,
    )
    .await;
    assert_eq!(code, StatusCode::TOO_MANY_REQUESTS);
    assert!(
        headers.contains_key(RETRY_AFTER),
        "429 must include Retry-After header"
    );
    assert_eq!(
        headers.get(CACHE_CONTROL).and_then(|v| v.to_str().ok()),
        Some("no-store"),
        "429 response must carry Cache-Control: no-store"
    );

    // Positive control: valid token from a different IP succeeds (detailed shape, with dead DB = 503).
    let (code, _, body) = response_json(
        status(
            State(state),
            valid_from_blocked,
            extensions_with_ip([203, 0, 113, 51]),
        )
        .await,
    )
    .await;
    assert_eq!(code, StatusCode::SERVICE_UNAVAILABLE);
    assert_eq!(body["version"], "0.1.48-test");
    assert!(body["components"].is_object());
}

/// Acceptance #5 · #11 / ADR-0234 H4: 90s heartbeat staleness boundary and core vs auxiliary
/// overall status aggregation (`relay`/`database` ⇒ `down`, others ⇒ `degraded`, all fresh ⇒ `ok`).
#[test]
fn heartbeat_staleness_boundary_and_overall_aggregation_match_adr_0234() {
    // All workers at exact 90s boundary ⇒ still OK.
    let mut at_90 = healthy_inputs();
    for row in &mut at_90.heartbeats {
        row.last_seen_seconds = 90;
    }
    let res_90 = evaluate_installation_status(at_90);
    assert_eq!(res_90.status, OverallStatus::Ok);
    assert_eq!(res_90.status.http_status(), StatusCode::OK);
    assert_eq!(res_90.components.relay.status, ComponentStatus::Ok);
    assert_eq!(res_90.components.webhook_sender.status, ComponentStatus::Ok);

    // Relay at 91s ⇒ relay down, overall DOWN (503).
    let mut relay_stale = healthy_inputs();
    relay_stale.heartbeats[0].last_seen_seconds = 91;
    let res_relay = evaluate_installation_status(relay_stale);
    assert_eq!(res_relay.components.relay.status, ComponentStatus::Down);
    assert_eq!(
        res_relay.components.relay.last_error_code,
        Some(StatusErrorCode::HeartbeatStale)
    );
    assert_eq!(res_relay.status, OverallStatus::Down);
    assert_eq!(
        res_relay.status.http_status(),
        StatusCode::SERVICE_UNAVAILABLE
    );

    // Relay missing ⇒ relay down, overall DOWN.
    let mut relay_missing = healthy_inputs();
    relay_missing
        .heartbeats
        .retain(|row| row.service != WorkerService::Relay);
    let res_missing = evaluate_installation_status(relay_missing);
    assert_eq!(res_missing.components.relay.status, ComponentStatus::Down);
    assert_eq!(
        res_missing.components.relay.last_error_code,
        Some(StatusErrorCode::HeartbeatMissing)
    );
    assert_eq!(res_missing.status, OverallStatus::Down);

    // Database down ⇒ overall DOWN.
    let mut db_down = healthy_inputs();
    db_down.db_reachable = false;
    let res_db = evaluate_installation_status(db_down);
    assert_eq!(res_db.components.database.status, ComponentStatus::Down);
    assert_eq!(res_db.status, OverallStatus::Down);

    // Webhook-sender at 91s ⇒ webhook-sender down, overall DEGRADED (200, messaging still works).
    let mut sender_stale = healthy_inputs();
    sender_stale.heartbeats[1].last_seen_seconds = 91;
    let res_sender = evaluate_installation_status(sender_stale);
    assert_eq!(
        res_sender.components.webhook_sender.status,
        ComponentStatus::Down
    );
    assert_eq!(
        res_sender.components.webhook_sender.last_error_code,
        Some(StatusErrorCode::HeartbeatStale)
    );
    assert_eq!(res_sender.status, OverallStatus::Degraded);
    assert_eq!(res_sender.status.http_status(), StatusCode::OK);

    // Notifier at 91s ⇒ notifier down, overall DEGRADED.
    let mut notifier_stale = healthy_inputs();
    notifier_stale.heartbeats[2].last_seen_seconds = 91;
    let res_notifier = evaluate_installation_status(notifier_stale);
    assert_eq!(
        res_notifier.components.notifier.status,
        ComponentStatus::Down
    );
    assert_eq!(res_notifier.status, OverallStatus::Degraded);

    // Agent-worker at 91s ⇒ agent-worker down, overall DEGRADED.
    let mut worker_stale = healthy_inputs();
    worker_stale.heartbeats[3].last_seen_seconds = 91;
    let res_worker = evaluate_installation_status(worker_stale);
    assert_eq!(
        res_worker.components.agent_worker.status,
        ComponentStatus::Down
    );
    assert_eq!(res_worker.status, OverallStatus::Degraded);

    // Notifier absent (base stack without push/huddle overlay) ⇒ inactive, overall still OK.
    let mut no_notifier = healthy_inputs();
    no_notifier
        .heartbeats
        .retain(|row| row.service != WorkerService::Notifier);
    let res_no_notifier = evaluate_installation_status(no_notifier);
    assert_eq!(
        res_no_notifier.components.notifier.status,
        ComponentStatus::Inactive
    );
    assert_eq!(res_no_notifier.status, OverallStatus::Ok);

    // Relay alive but lagging (Degraded) ⇒ overall DEGRADED (not Down).
    let mut relay_lag = healthy_inputs();
    relay_lag.heartbeats[0].status = HeartbeatStatus::Degraded;
    relay_lag.heartbeats[0].pending_count = 42;
    relay_lag.heartbeats[0].oldest_pending_seconds = 75;
    relay_lag.heartbeats[0].last_error_code = Some(HeartbeatErrorCode::QueueLagging);
    let res_lag = evaluate_installation_status(relay_lag);
    assert_eq!(res_lag.components.relay.status, ComponentStatus::Degraded);
    assert_eq!(res_lag.components.relay.pending, 42);
    assert_eq!(res_lag.components.relay.oldest_pending_seconds, 75);
    assert_eq!(res_lag.status, OverallStatus::Degraded);

    // Scheduler blocked or configured storage failing ⇒ overall DEGRADED.
    let mut sched_blocked = healthy_inputs();
    sched_blocked.scheduler_blocked = true;
    assert_eq!(
        evaluate_installation_status(sched_blocked).status,
        OverallStatus::Degraded
    );

    let mut storage_fail = healthy_inputs();
    storage_fail.storage_healthy = Some(false);
    let res_storage = evaluate_installation_status(storage_fail);
    assert_eq!(res_storage.components.storage.status, ComponentStatus::Down);
    assert_eq!(
        res_storage.components.storage.last_error_code,
        Some(StatusErrorCode::StorageUnavailable)
    );
    assert_eq!(res_storage.status, OverallStatus::Degraded);

    // Unconfigured storage ⇒ inactive, overall OK.
    let mut storage_off = healthy_inputs();
    storage_off.storage_backend = "unavailable";
    storage_off.storage_healthy = None;
    let res_storage_off = evaluate_installation_status(storage_off);
    assert_eq!(
        res_storage_off.components.storage.status,
        ComponentStatus::Inactive
    );
    assert_eq!(res_storage_off.status, OverallStatus::Ok);
}

/// Review M3 (#6713) / ADR-0234 D1 `down`: relay beats from a task beside its drain loop, so a
/// fresh beat with drain progress older than the stall threshold must still mean relay stopped
/// (`down`, overall `down` 503). At the threshold it is still fine; a relay row without any
/// progress mark is judged stopped; other workers are never judged on drain progress.
#[test]
fn relay_with_fresh_beat_but_stale_drain_progress_is_down() {
    let threshold = momo_db::DEFAULT_RELAY_DRAIN_STALL_SECS;
    assert_eq!(threshold, 300);

    let mut at_threshold = healthy_inputs();
    at_threshold.heartbeats[0].last_seen_seconds = 5;
    at_threshold.heartbeats[0].drain_progress_age_seconds = Some(threshold);
    let res_ok = evaluate_installation_status(at_threshold);
    assert_eq!(res_ok.components.relay.status, ComponentStatus::Ok);
    assert_eq!(res_ok.status, OverallStatus::Ok);

    let mut stalled = healthy_inputs();
    stalled.heartbeats[0].last_seen_seconds = 5;
    stalled.heartbeats[0].drain_progress_age_seconds = Some(threshold + 1);
    let res = evaluate_installation_status(stalled);
    assert_eq!(res.components.relay.status, ComponentStatus::Down);
    assert_eq!(
        res.components.relay.last_error_code,
        Some(StatusErrorCode::DrainStalled)
    );
    assert_eq!(res.components.relay.last_seen_seconds, Some(5));
    assert_eq!(res.status, OverallStatus::Down);
    assert_eq!(res.status.http_status(), StatusCode::SERVICE_UNAVAILABLE);

    // A queue that also lags does not soften the verdict to `degraded`.
    let mut stalled_lagging = healthy_inputs();
    stalled_lagging.heartbeats[0].status = HeartbeatStatus::Degraded;
    stalled_lagging.heartbeats[0].last_error_code = Some(HeartbeatErrorCode::QueueLagging);
    stalled_lagging.heartbeats[0].drain_progress_age_seconds = Some(threshold * 4);
    assert_eq!(
        evaluate_installation_status(stalled_lagging).status,
        OverallStatus::Down
    );

    let mut no_mark = healthy_inputs();
    no_mark.heartbeats[0].drain_progress_age_seconds = None;
    let res_no_mark = evaluate_installation_status(no_mark);
    assert_eq!(res_no_mark.components.relay.status, ComponentStatus::Down);
    assert_eq!(
        res_no_mark.components.relay.last_error_code,
        Some(StatusErrorCode::DrainStalled)
    );

    // Drain progress is a relay-only judgment.
    let mut sender_old_mark = healthy_inputs();
    sender_old_mark.heartbeats[1].drain_progress_age_seconds = Some(threshold * 10);
    assert_eq!(
        evaluate_installation_status(sender_old_mark).status,
        OverallStatus::Ok
    );

    let openapi = std::fs::read_to_string(
        PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."))
            .join("docs/api/openapi.yaml"),
    )
    .expect("read docs/api/openapi.yaml");
    assert!(
        openapi.contains("        - drain_stalled\n"),
        "openapi StatusErrorCode must list drain_stalled"
    );
}

/// Review M2 (#6713): a worker the operator declared off (`OORT_STATUS_DISABLED_WORKERS`) is left
/// out of the judgment. Its old row, however stale or failing, shows as `inactive` and the whole
/// installation stays `ok`; a declared-off worker with no row is not `heartbeat_missing` either.
/// `relay` can never be declared off, and an unknown name refuses boot.
#[test]
fn workers_declared_off_are_left_out_even_with_old_heartbeat_rows() {
    // Control: an old notifier row that is NOT declared off still degrades the installation.
    let mut stale_notifier = healthy_inputs();
    stale_notifier.heartbeats[2].last_seen_seconds = 86_400;
    assert_eq!(
        evaluate_installation_status(stale_notifier).status,
        OverallStatus::Degraded
    );

    let mut declared_off = healthy_inputs();
    declared_off.heartbeats[2].last_seen_seconds = 86_400;
    declared_off.heartbeats[2].status = HeartbeatStatus::Down;
    declared_off.heartbeats[2].last_error_code = Some(HeartbeatErrorCode::PushFailed);
    declared_off.heartbeats[2].recent_failure_count = 7;
    declared_off
        .heartbeats
        .retain(|row| row.service != WorkerService::AgentWorker);
    declared_off.disabled_workers =
        BTreeSet::from([WorkerService::Notifier, WorkerService::AgentWorker]);
    let res = evaluate_installation_status(declared_off);
    assert_eq!(res.components.notifier.status, ComponentStatus::Inactive);
    assert_eq!(res.components.notifier.last_error_code, None);
    assert_eq!(res.components.notifier.recent_failures, 0);
    assert_eq!(res.components.notifier.last_seen_seconds, Some(86_400));
    assert_eq!(
        res.components.agent_worker.status,
        ComponentStatus::Inactive
    );
    assert_eq!(res.components.agent_worker.last_error_code, None);
    assert_eq!(res.components.agent_worker.last_seen_seconds, None);
    assert_eq!(res.status, OverallStatus::Ok);
    assert_eq!(res.status.http_status(), StatusCode::OK);

    // Relay is judged even if a list somehow names it.
    let mut relay_listed = healthy_inputs();
    relay_listed.heartbeats[0].last_seen_seconds = 91;
    relay_listed.disabled_workers = BTreeSet::from([WorkerService::Relay]);
    assert_eq!(
        evaluate_installation_status(relay_listed).status,
        OverallStatus::Down
    );

    // Config parse: closed names only, never relay; a bad list refuses boot.
    let from = |raw: Option<&str>| {
        StatusSettings::from_lookup(|name| match name {
            "OORT_STATUS_DISABLED_WORKERS" => raw.map(str::to_string),
            _ => None,
        })
    };
    let parsed = from(Some(" notifier , agent-worker,, "));
    assert_eq!(
        parsed.disabled_workers,
        BTreeSet::from([WorkerService::Notifier, WorkerService::AgentWorker])
    );
    assert_eq!(parsed.disabled_workers_error, None);
    assert!(from(None).disabled_workers.is_empty());
    assert!(from(Some("")).disabled_workers.is_empty());

    let webhook = WebhookSettings::default();
    let realtime = RealtimeSettings::default();
    let ephemeral = EphemeralSettings::default();
    let agent_gateway = AgentGatewaySettings::default();
    for bad in ["relay", "notifier,relay", "push", "Notifier"] {
        let settings = from(Some(bad));
        assert!(
            settings.disabled_workers_error.is_some(),
            "{bad} must not parse"
        );
        assert!(
            settings
                .boot_error(
                    "jwt-signing-secret-for-status-unit-tests-0123456789",
                    &webhook,
                    None,
                    None,
                    &realtime,
                    &ephemeral,
                    &agent_gateway,
                )
                .is_some(),
            "{bad} must refuse boot"
        );
    }
}

/// Acceptance #8: public unauthenticated response is cached for `cache_ttl` (default 5s) so
/// rapid polling executes only one probe until TTL expires.
#[tokio::test]
async fn public_status_cache_absorbs_rapid_polls_and_refreshes_after_ttl() {
    let cache = StatusCache::new();
    let t0 = Instant::now();
    let ttl = Duration::from_secs(5);

    for offset_secs in 0..5 {
        let resp = cache
            .get_or_refresh_at(ttl, t0 + Duration::from_secs(offset_secs), || async move {
                PublicStatusResponse {
                    status: OverallStatus::Ok,
                    checked_at: format!("2026-12-10T09:00:0{offset_secs}Z"),
                }
            })
            .await;
        assert_eq!(resp.checked_at, "2026-12-10T09:00:00Z");
    }
    assert_eq!(
        cache.probe_count(),
        1,
        "all polls within the 5s TTL must reuse the cached entry"
    );

    // At exactly TTL (5s), the cache expires and probes once more.
    let refreshed = cache
        .get_or_refresh_at(ttl, t0 + Duration::from_secs(5), || async {
            PublicStatusResponse {
                status: OverallStatus::Degraded,
                checked_at: "2026-12-10T09:00:05Z".to_string(),
            }
        })
        .await;
    assert_eq!(cache.probe_count(), 2);
    assert_eq!(refreshed.status, OverallStatus::Degraded);
    assert_eq!(refreshed.checked_at, "2026-12-10T09:00:05Z");

    // End-to-end handler cache proof: 5 consecutive unauthenticated calls trigger only 1 probe.
    let state = state_with_status(enabled_settings(Some(VALID_STATUS_TOKEN)));
    for _ in 0..5 {
        let _ = status(
            State(state.clone()),
            HeaderMap::new(),
            extensions_with_ip([198, 51, 100, 9]),
        )
        .await;
    }
    assert_eq!(
        state.status_cache.probe_count(),
        1,
        "5 rapid unauthenticated GET /v1/status calls must execute only 1 DB probe"
    );
}

/// Acceptance #3 · #4 · #11 / ADR-0234 H3: detailed response exposes only closed aggregate fields
/// and `routes/status.rs` never queries tenant tables.
#[test]
fn detailed_status_schema_and_source_never_leak_tenant_or_secret_fields() {
    let detailed = evaluate_installation_status(healthy_inputs());
    let json_text = serde_json::to_string(&detailed).expect("serialize detailed");
    let value: Value = serde_json::from_str(&json_text).expect("parse detailed");

    let top_keys: BTreeSet<&str> = value
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        top_keys,
        BTreeSet::from(["checked_at", "components", "status", "version"])
    );

    let comp_keys: BTreeSet<&str> = value["components"]
        .as_object()
        .unwrap()
        .keys()
        .map(String::as_str)
        .collect();
    assert_eq!(
        comp_keys,
        BTreeSet::from([
            "agent-worker",
            "database",
            "notifier",
            "relay",
            "scheduler",
            "storage",
            "webhook-sender",
        ])
    );

    for forbidden in [
        "workspace_id",
        "workspace_name",
        "workspace_count",
        "workspaces",
        "member_count",
        "members",
        "channel_name",
        "channels",
        "url",
        "secret",
        "token",
        "last_error\"",
        "error_message",
    ] {
        assert!(
            !json_text.contains(forbidden),
            "detailed status JSON must never contain `{forbidden}`"
        );
    }

    // Static guard: routes/status.rs must never touch tenant tables directly.
    let status_src = include_str!("../../src/routes/status.rs").to_ascii_lowercase();
    for forbidden_sql in [
        "from workspace",
        "from member",
        "from channel",
        "from message",
        "from event_subscription",
        "from webhook_installation",
        "from token",
        "from audit_log",
    ] {
        assert!(
            !status_src.contains(forbidden_sql),
            "routes/status.rs must never query tenant table (`{forbidden_sql}`)"
        );
    }
}

/// Acceptance #7 / ADR-0234 H5: `worker-heartbeat-lockdown` is byte-for-byte identical in both
/// bootstrap SQL files, appears after ALL TABLES & DEFAULT PRIVILEGES, grants `momo_notifier`
/// without DELETE, and `OORT_STATUS_TOKEN` reaches `api` only in `docker-compose.rust.yml`.
#[test]
fn worker_heartbeat_lockdown_and_compose_and_openapi_contracts_match() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN worker-heartbeat-lockdown";
    let end = "-- END worker-heartbeat-lockdown";

    let extract = |relative: &str| -> String {
        let text = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        assert_eq!(
            text.matches(begin).count(),
            1,
            "{relative}: expected exactly one `{begin}`"
        );
        assert_eq!(
            text.matches(end).count(),
            1,
            "{relative}: expected exactly one `{end}`"
        );
        let start = text.find(begin).unwrap();
        let stop = text[start..].find(end).unwrap() + start + end.len();
        if let Some(last_all_tables) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(
                start > last_all_tables,
                "{relative}: worker-heartbeat-lockdown must appear after every ALL TABLES grant"
            );
        }
        if let Some(last_default_priv) = text.rfind("ALTER DEFAULT PRIVILEGES") {
            assert!(
                start > last_default_priv,
                "{relative}: worker-heartbeat-lockdown must appear after ALTER DEFAULT PRIVILEGES"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "worker-heartbeat-lockdown must be byte-for-byte identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for needle in [
        "public.worker_heartbeat",
        "FROM PUBLIC",
        "momo_app",
        "momo_relay",
        "momo_worker",
        "momo_notifier",
        "momo_platform_admin",
        "momo_helper_read",
        "momo_memory",
        "WHEN 'momo_app' THEN ARRAY['SELECT']",
        "WHEN 'momo_relay' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']",
        "WHEN 'momo_worker' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']",
        "WHEN 'momo_notifier' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']",
    ] {
        assert!(
            dev.contains(needle),
            "lockdown block must contain `{needle}`"
        );
    }

    // bootstrap_runtime_roles.sql also declares the table-scoped momo_notifier grant (no DELETE).
    let prod_full =
        std::fs::read_to_string(repo_root.join("infra/rust/sql/bootstrap_runtime_roles.sql"))
            .expect("read bootstrap_runtime_roles.sql");
    assert!(
        prod_full.contains("GRANT SELECT, INSERT, UPDATE ON TABLE worker_heartbeat TO momo_notifier;"),
        "bootstrap_runtime_roles.sql must grant SELECT, INSERT, UPDATE ON TABLE worker_heartbeat TO momo_notifier"
    );

    // Note: `infra/rust/docker-compose.rust.yml` status-token isolation (api-only)
    // is verified in `scripts/tests/test_compose_env_template_gate.sh` so Rust tests
    // stay inside the PR-CI rust lane input filter (`pr_ci_rust_external_inputs.py`).

    // OpenAPI spec declares /v1/status and both response schemas.
    let openapi = std::fs::read_to_string(repo_root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");
    for needle in [
        "  /v1/status:",
        "    PublicStatusResponse:",
        "    DetailedStatusResponse:",
        "X-Oort-Status-Token",
    ] {
        assert!(openapi.contains(needle), "openapi.yaml missing `{needle}`");
    }
}
