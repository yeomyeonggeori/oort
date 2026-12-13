//! #6713 (ADR-0234 D1 · D2 · H1~H5 · H8) — 설치 상태 주소 및 워커 심장 박동 표 격리 PostgreSQL 적합성 시험.
//!
//! | test | Acceptance / ADR | revert that makes it red |
//! |---|---|---|
//! | `unauthenticated_status_returns_exact_two_fields_is_cached_and_healthz_is_unchanged` | #2 · #8 · #9 · #11 / H1 | 공개 답에 판 번호·구성 요소·숫자를 싣거나 5초 캐시를 빼거나 `/healthz` 답을 바꿈 |
//! | `operator_token_returns_detailed_counters_with_zero_tenant_secret_or_raw_error_leaks` | #1 · #3 · #4 · #11 / H3 | 토큰 답에 워크스페이스/채널/멤버/주소/시크릿/오류 원문을 싣거나 워커 박동 표에서 읽지 않음 |
//! | `stale_worker_heartbeat_transitions_component_down_and_updates_overall_status` | #5 · #11 / H4 | 90초 만료 분기(`last_seen > stale_after_seconds`)나 핵심(`relay`→`down`)·보조(`webhook-sender`→`degraded`) 집계를 뺌 |
//! | `status_token_is_read_only_isolated_from_user_jwt_rate_limited_and_switch_off_returns_404` | #6 · #10 · #11 / H2 · H8 | 틀린 토큰을 공개 200으로 내리거나 관리자 JWT로 자세한 답을 열거나 상태 토큰으로 일반 API가 열리거나 스위치 꺼짐 가드를 뺌 |
//! | `worker_heartbeat_table_role_lockdown_enforces_least_privilege_and_zero_new_bypassrls_roles` | #7 / H5 | `worker-heartbeat-lockdown`을 빼거나 `momo_app`에 쓰기 또는 워커에 `DELETE`/`TRUNCATE` 또는 새 `BYPASSRLS` 역할을 줌 |
//! | `queue_stats_queries_use_the_pending_partial_index` | 보안 검수 M1 | 통계 SQL에서 `status = 'pending'` 조건을 빼거나 끝난 줄(`failed` · `processed_at`)을 다시 셈(부분 인덱스를 못 타 표 전체 훑기) |
//! | `metrics_need_the_operator_token_and_carry_no_tenant_marker_after_tenant_requests` | #6857 / H2 · H3 · H6 · H8 | `/metrics` 토큰 검사를 빼거나 사용자 세션 · bearer로 열리게 하거나 딱지에 요청 주소 · id를 싣거나 스위치 꺼짐 가드를 뺌 |
//! | `relay_drain_mark_round_trips_on_the_db_clock_and_a_stale_mark_answers_down` | 보안 검수 M3 / H4 | 박동 줄에 드레인 표지를 싣지 않거나 api가 드레인 진행 판정을 뺌(박동만 새것이면 `ok`로 남음) |
//!
//! `#[ignore]` — 격리 PostgreSQL 18 (`DATABASE_URL`)에 신규 `worker_heartbeat` migration과
//! `bootstrap_roles.sql`을 적용한 뒤 실행한다:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test installation_status_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::{
    upsert_worker_heartbeat, HeartbeatStatus, PgPool, WorkerHeartbeatUpdate, WorkerService,
};
use momo_server::config::StatusSettings;
use momo_server::routes::status::{StatusCache, STATUS_TOKEN_HEADER};
use momo_server::{build_app, AppState};
use reqwest::StatusCode;
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "installation-status-pg-jwt-signing-secret-012345";
const TEST_STATUS_TOKEN: &str = "oortStatTok9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uW";
const TEST_PASSWORD: &str = "installation-status-pg-pw";

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn role_password(env_name: &str, default_pw: &str) -> String {
    std::env::var(env_name).unwrap_or_else(|_| default_pw.to_string())
}

async fn superuser_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(6)
        .connect(&database_url())
        .await
        .expect("connect to conformance DB as superuser")
}

async fn role_pool(role: &str, password: &str) -> PgPool {
    let options: PgConnectOptions = database_url()
        .parse()
        .expect("DATABASE_URL parses as postgres connect string");
    PgPoolOptions::new()
        .max_connections(6)
        .connect_with(options.username(role).password(password))
        .await
        .unwrap_or_else(|e| panic!("connect as {role} (run bootstrap_roles.sql first): {e}"))
}

fn resolve_psql() -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("psql");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for candidate in [
        "/opt/homebrew/opt/libpq/bin/psql",
        "/usr/local/opt/libpq/bin/psql",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    panic!("psql client not found on PATH or Homebrew libpq locations");
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().expect("schema lock");
    if *ready {
        return;
    }
    run_migrations(&database_url(), &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations (place worker_heartbeat migration first)");
    let path = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ));
    let status = Command::new(resolve_psql())
        .arg(database_url())
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(path)
        .status()
        .expect("spawn psql for bootstrap_roles.sql");
    assert!(status.success(), "bootstrap_roles.sql failed to apply");
    *ready = true;
}

async fn spawn_server(app_pool: PgPool, settings: StatusSettings) -> (String, Arc<StatusCache>) {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_status(settings);
    let cache = Arc::clone(&state.status_cache);
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    (format!("http://{addr}"), cache)
}

async fn seed_all_four_fresh_heartbeats(
    relay_pool: &PgPool,
    worker_pool: &PgPool,
    notifier_pool: &PgPool,
) {
    for (pool, service) in [
        (relay_pool, WorkerService::Relay),
        (relay_pool, WorkerService::WebhookSender),
        (notifier_pool, WorkerService::Notifier),
        (worker_pool, WorkerService::AgentWorker),
    ] {
        upsert_worker_heartbeat(
            pool,
            &WorkerHeartbeatUpdate {
                service,
                status: HeartbeatStatus::Ok,
                pending_count: 0,
                oldest_pending_seconds: 0,
                recent_failure_count: 0,
                last_error_code: None,
                // A live relay always reports a fresh drain mark (review M3).
                drain_progress_age_seconds: (service == WorkerService::Relay).then_some(0),
            },
        )
        .await
        .unwrap_or_else(|e| panic!("upsert heartbeat for {}: {e}", service.as_str()));
    }
}

/// Acceptance #2 · #8 · #9 · #11 / ADR-0234 H1:
/// Unauthenticated `GET /v1/status` returns exact 2 fields (`status`, `checked_at`), hits the 5s
/// memory cache on repeated calls, and existing `/healthz` · `/health` keep their exact shape.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn unauthenticated_status_returns_exact_two_fields_is_cached_and_healthz_is_unchanged() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;

    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;

    let (base, cache) = spawn_server(
        app_pool,
        StatusSettings {
            enabled: true,
            token: Some(TEST_STATUS_TOKEN.to_string()),
            cache_ttl: Duration::from_secs(5),
            stale_after_seconds: 90,
            failed_token_per_ip_limit: 5,
            version: "0.1.48-pg".to_string(),
            ..StatusSettings::default()
        },
    )
    .await;

    let http = reqwest::Client::new();

    // Five rapid unauthenticated polls must execute only one DB probe and return exact two keys.
    let mut first_checked_at = None;
    for _ in 0..5 {
        let resp = http
            .get(format!("{base}/v1/status"))
            .send()
            .await
            .expect("GET /v1/status");
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = resp.json().await.expect("public status json");
        let obj = body.as_object().expect("json object");
        let keys: BTreeSet<&str> = obj.keys().map(String::as_str).collect();
        assert_eq!(
            keys,
            BTreeSet::from(["checked_at", "status"]),
            "unauthenticated response must have exactly two keys, got {keys:?}"
        );
        assert_eq!(obj["status"], "ok");
        let checked_at = obj["checked_at"]
            .as_str()
            .expect("checked_at string")
            .to_string();
        chrono::DateTime::parse_from_rfc3339(&checked_at).expect("RFC3339 checked_at");
        if let Some(prev) = &first_checked_at {
            assert_eq!(
                prev, &checked_at,
                "cached response must reuse checked_at within TTL"
            );
        } else {
            first_checked_at = Some(checked_at);
        }
    }
    assert_eq!(
        cache.probe_count(),
        1,
        "rapid unauthenticated GET /v1/status calls must hit the 5s cache (1 probe total)"
    );

    // Existing /healthz and /health remain completely unchanged.
    for path in ["/healthz", "/health"] {
        let resp = http
            .get(format!("{base}{path}"))
            .send()
            .await
            .expect("GET health");
        assert_eq!(resp.status(), StatusCode::OK);
        let body: Value = resp.json().await.expect("health json");
        assert_eq!(body["status"], "ok");
        assert_eq!(body["service"], "momo-server");
        assert_eq!(body["database"], "ok");
        assert!(body["schema"]["applied"].as_i64().unwrap_or(0) > 0);
        assert!(!body["schema"]["head"].as_str().unwrap_or("").is_empty());
    }
}

/// Acceptance #1 · #3 · #4 · #11 / ADR-0234 H3:
/// Seed real workspace/channel/member/webhook URL/secret/raw-error canary markers in Postgres and
/// verify that operator-token `GET /v1/status` returns aggregate worker counts & version with ZERO
/// canary leaks anywhere in the response body.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn operator_token_returns_detailed_counters_with_zero_tenant_secret_or_raw_error_leaks() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let su = superuser_pool().await;
    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;

    // Seed canary tenant rows + webhook destination URL + failed outbox raw error text.
    let ws = Uuid::new_v4();
    let canary_ws_slug = format!("canary-ws-{}", &ws.simple().to_string()[..8]);
    let canary_ws_name = "CANARY_SECRET_WORKSPACE_NAME_6713";
    let canary_channel_name = "canary-secret-channel-6713";
    let canary_member_name = "CANARY_MEMBER_DISPLAY_6713";
    let canary_member_email = format!(
        "canary-email-{}@secret.invalid",
        &ws.simple().to_string()[..8]
    );
    let canary_webhook_url = "https://canary-hook.secret.invalid/private-path-6713";
    let canary_raw_error = "CANARY_RAW_UPSTREAM_EXCEPTION_STACK_6713_SECRET_KEY";

    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(&canary_ws_slug)
        .bind(canary_ws_name)
        .execute(&su)
        .await
        .expect("seed canary workspace");
    let member_id = Uuid::new_v4();
    let handle = format!("c{}", &member_id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(member_id)
    .bind(ws)
    .bind(canary_member_name)
    .bind(&handle)
    .execute(&su)
    .await
    .expect("seed canary member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(member_id)
    .bind(ws)
    .bind(&canary_member_email)
    .bind(TEST_PASSWORD)
    .execute(&su)
    .await
    .expect("seed canary human");
    let channel_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'private', $3, $4)",
    )
    .bind(channel_id)
    .bind(ws)
    .bind(canary_channel_name)
    .bind(member_id)
    .execute(&su)
    .await
    .expect("seed canary channel");
    sqlx::query(
        "INSERT INTO event_subscription \
           (workspace_id, url, secret_ref, event_kinds, created_by, updated_by) \
         VALUES ($1, $2, $3, ARRAY['mention']::text[], $4, $4)",
    )
    .bind(ws)
    .bind(canary_webhook_url)
    .bind("AbCdEfGhIjKlMnOpQrStUvWxYz0123456789_-AbCdE")
    .bind(member_id)
    .execute(&su)
    .await
    .expect("seed canary event_subscription");
    sqlx::query(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, last_error, processed_at) \
         VALUES ($1, 'webhook_delivery', 'failed', 'publish', $2, $3, now())",
    )
    .bind(ws)
    .bind(json!({"canary": canary_raw_error}))
    .bind(canary_raw_error)
    .execute(&su)
    .await
    .expect("seed failed canary outbox row");
    // A waiting row that already failed once and is backing off for a retry: the stats count it
    // as a recent failure (finished `failed` rows are never scanned, review M1). Retrying canary
    // rows left by an earlier run on the same test DB are settled first so their age cannot turn
    // the verdict into `queue_lagging`.
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'webhook_delivery' AND status = 'pending' AND payload ? 'canary'",
    )
    .execute(&su)
    .await
    .expect("settle retrying canary rows from an earlier run");
    sqlx::query(
        "INSERT INTO outbox (workspace_id, kind, status, method, payload, attempts, last_error, available_at) \
         VALUES ($1, 'webhook_delivery', 'pending', 'publish', $2, 1, $3, now() + interval '1 hour')",
    )
    .bind(ws)
    .bind(json!({"canary": canary_raw_error}))
    .bind(canary_raw_error)
    .execute(&su)
    .await
    .expect("seed retrying canary outbox row");

    // Upsert fresh worker heartbeats using the real worker queue stats helper.
    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;
    let wh_stats = momo_outbox::query_webhook_queue_stats(&relay_pool)
        .await
        .expect("query webhook queue stats");
    assert!(
        wh_stats.recent_failures >= 1,
        "retrying webhook outbox row counted as a recent failure"
    );
    upsert_worker_heartbeat(
        &relay_pool,
        &WorkerHeartbeatUpdate::from_queue_stats(
            WorkerService::WebhookSender,
            wh_stats.pending,
            wh_stats.oldest_pending_seconds,
            wh_stats.recent_failures,
            60,
            momo_db::HeartbeatErrorCode::DeliveryFailed,
        ),
    )
    .await
    .expect("upsert webhook-sender heartbeat");

    let (base, _) = spawn_server(
        app_pool,
        StatusSettings {
            enabled: true,
            token: Some(TEST_STATUS_TOKEN.to_string()),
            cache_ttl: Duration::from_secs(5),
            stale_after_seconds: 90,
            failed_token_per_ip_limit: 5,
            version: "0.1.48-pg".to_string(),
            ..StatusSettings::default()
        },
    )
    .await;

    let http = reqwest::Client::new();
    let resp = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("GET /v1/status with token");
    assert_eq!(resp.status(), StatusCode::OK);
    let raw_text = resp.text().await.expect("detailed status text");

    // Canary leak check (H3): zero workspace/channel/member/URL/secret/raw-error strings!
    for canary in [
        ws.to_string().as_str(),
        canary_ws_slug.as_str(),
        canary_ws_name,
        canary_channel_name,
        canary_member_name,
        canary_member_email.as_str(),
        canary_webhook_url,
        canary_raw_error,
        TEST_STATUS_TOKEN,
        TEST_JWT_SECRET,
    ] {
        assert!(
            !raw_text.contains(canary),
            "detailed status leaked canary marker `{canary}` in body: {raw_text}"
        );
    }

    let body: Value = serde_json::from_str(&raw_text).expect("parse detailed json");
    assert_eq!(body["version"], "0.1.48-pg");
    assert_eq!(body["status"], "degraded");
    assert_eq!(body["components"]["database"]["status"], "ok");
    assert_eq!(body["components"]["relay"]["status"], "ok");
    assert_eq!(body["components"]["webhook-sender"]["status"], "degraded");
    assert!(
        body["components"]["webhook-sender"]["recent_failures"]
            .as_i64()
            .unwrap_or(0)
            >= 1
    );
    assert_eq!(
        body["components"]["webhook-sender"]["last_error_code"],
        "delivery_failed"
    );
    assert!(body["components"]["relay"]["last_seen_seconds"]
        .as_i64()
        .is_some());
    assert!(body["components"]["agent-worker"]["last_seen_seconds"]
        .as_i64()
        .is_some());
}

/// Acceptance #5 · #11 / ADR-0234 H4:
/// All workers <=90s ⇒ `ok`; `webhook-sender` aged to 91s ⇒ `degraded` (`200`);
/// `relay` aged to 91s ⇒ `down` (`503`); refreshed back ⇒ `ok` (`200`).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn stale_worker_heartbeat_transitions_component_down_and_updates_overall_status() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let su = superuser_pool().await;
    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;

    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;

    let (base, _) = spawn_server(
        app_pool,
        StatusSettings {
            enabled: true,
            token: Some(TEST_STATUS_TOKEN.to_string()),
            cache_ttl: Duration::ZERO,
            stale_after_seconds: 90,
            failed_token_per_ip_limit: 5,
            version: "0.1.48-pg".to_string(),
            ..StatusSettings::default()
        },
    )
    .await;

    let http = reqwest::Client::new();

    // 1. All fresh ⇒ ok (200).
    let resp = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("status ok");
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = resp.json().await.expect("json");
    assert_eq!(body["status"], "ok");
    assert_eq!(body["components"]["relay"]["status"], "ok");
    assert_eq!(body["components"]["webhook-sender"]["status"], "ok");

    // 2. Age webhook-sender to 91s ⇒ component down, overall degraded (200).
    sqlx::query(
        "UPDATE public.worker_heartbeat \
            SET last_seen_at = now() - interval '91 seconds' \
          WHERE service = 'webhook-sender'",
    )
    .execute(&su)
    .await
    .expect("age webhook-sender");

    let resp = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("status degraded");
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = resp.json().await.expect("json");
    assert_eq!(body["status"], "degraded");
    assert_eq!(body["components"]["webhook-sender"]["status"], "down");
    assert_eq!(
        body["components"]["webhook-sender"]["last_error_code"],
        "heartbeat_stale"
    );
    assert!(
        body["components"]["webhook-sender"]["last_seen_seconds"]
            .as_i64()
            .unwrap_or(0)
            >= 91
    );

    // Public unauthenticated summary also reports degraded.
    let pub_resp = http
        .get(format!("{base}/v1/status"))
        .send()
        .await
        .expect("public degraded");
    assert_eq!(pub_resp.status(), StatusCode::OK);
    let pub_body: Value = pub_resp.json().await.expect("public json");
    assert_eq!(pub_body["status"], "degraded");

    // 3. Age relay to 91s ⇒ relay down, overall DOWN (503).
    sqlx::query(
        "UPDATE public.worker_heartbeat \
            SET last_seen_at = now() - interval '91 seconds' \
          WHERE service = 'relay'",
    )
    .execute(&su)
    .await
    .expect("age relay");

    let resp = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("status down");
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value = resp.json().await.expect("json");
    assert_eq!(body["status"], "down");
    assert_eq!(body["components"]["relay"]["status"], "down");
    assert_eq!(
        body["components"]["relay"]["last_error_code"],
        "heartbeat_stale"
    );

    // 4. Refresh all heartbeats ⇒ back to ok (200).
    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;
    let resp = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("status recovered");
    assert_eq!(resp.status(), StatusCode::OK);
    let body: Value = resp.json().await.expect("json");
    assert_eq!(body["status"], "ok");
}

/// Acceptance #6 · #10 · #11 / ADR-0234 H2 · H8:
/// - Real workspace admin JWT cannot open detailed `/v1/status` (`401`).
/// - Valid `OORT_STATUS_TOKEN` cannot open workspace REST routes (`401`) whether sent via
///   `X-Oort-Status-Token` or `Authorization: Bearer`.
/// - Wrong status token gets `401` and hits per-IP `429` with `Retry-After`.
/// - When `OORT_STATUS_ENABLED=false`, `/v1/status` returns `404`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn status_token_is_read_only_isolated_from_user_jwt_rate_limited_and_switch_off_returns_404()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let su = superuser_pool().await;
    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;
    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;

    // Seed workspace + workspace admin and obtain a real login JWT.
    let ws = Uuid::new_v4();
    let slug = format!("st-auth-{}", &ws.simple().to_string()[..8]);
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, 'Status Auth WS')")
        .bind(ws)
        .bind(&slug)
        .execute(&su)
        .await
        .expect("seed workspace");
    let admin_id = Uuid::new_v4();
    let email = format!("admin-{}@example.test", &admin_id.simple().to_string()[..8]);
    let handle = format!("adm{}", &admin_id.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', 'Admin User', $3)",
    )
    .bind(admin_id)
    .bind(ws)
    .bind(&handle)
    .execute(&su)
    .await
    .expect("seed admin member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(admin_id)
    .bind(ws)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(&su)
    .await
    .expect("seed admin human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(ws)
    .bind(admin_id)
    .execute(&su)
    .await
    .expect("seed admin role");

    let (base, _) = spawn_server(
        app_pool.clone(),
        StatusSettings {
            enabled: true,
            token: Some(TEST_STATUS_TOKEN.to_string()),
            cache_ttl: Duration::ZERO,
            stale_after_seconds: 90,
            failed_token_per_ip_limit: 3,
            version: "0.1.48-pg".to_string(),
            ..StatusSettings::default()
        },
    )
    .await;

    let http = reqwest::Client::new();

    // Positive control: admin logs in and reads workspace channels with their JWT (200).
    let login_resp = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": email,
            "password": TEST_PASSWORD,
            "workspace": ws.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(login_resp.status(), StatusCode::OK);
    let login_json: Value = login_resp.json().await.expect("login json");
    let admin_jwt = login_json["accessToken"].as_str().expect("accessToken");

    let ws_ok = http
        .get(format!("{base}/v1/workspaces/{ws}/channels"))
        .header("Authorization", format!("Bearer {admin_jwt}"))
        .send()
        .await
        .expect("admin reads channels");
    assert_eq!(ws_ok.status(), StatusCode::OK);

    // Negative control 1: admin JWT cannot open detailed /v1/status (401, no components).
    let jwt_on_status = http
        .get(format!("{base}/v1/status"))
        .header("X-Forwarded-For", "198.51.100.21")
        .header("Authorization", format!("Bearer {admin_jwt}"))
        .send()
        .await
        .expect("admin JWT on /v1/status");
    assert_eq!(jwt_on_status.status(), StatusCode::UNAUTHORIZED);
    let jwt_body: Value = jwt_on_status.json().await.expect("401 json");
    assert!(jwt_body.get("components").is_none());

    // Negative control 2: valid OORT_STATUS_TOKEN cannot open workspace REST routes (401).
    for (hdr, val) in [
        (STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN.to_string()),
        ("Authorization", format!("Bearer {TEST_STATUS_TOKEN}")),
    ] {
        let refused_get = http
            .get(format!("{base}/v1/workspaces/{ws}/channels"))
            .header(hdr, &val)
            .send()
            .await
            .expect("status token on GET channels");
        assert_eq!(
            refused_get.status(),
            StatusCode::UNAUTHORIZED,
            "status token via {hdr} must not open workspace GET routes"
        );
        let refused_post = http
            .post(format!("{base}/v1/workspaces/{ws}/channels"))
            .header(hdr, &val)
            .json(&json!({"name": "forbidden-channel", "kind": "public"}))
            .send()
            .await
            .expect("status token on POST channels");
        assert_eq!(
            refused_post.status(),
            StatusCode::UNAUTHORIZED,
            "status token via {hdr} must not open workspace write routes"
        );
    }

    // Negative control 3: wrong token returns 401 and hits per-IP 429 after 3 tries.
    for _ in 0..3 {
        let r = http
            .get(format!("{base}/v1/status"))
            .header("X-Forwarded-For", "198.51.100.99")
            .header(
                STATUS_TOKEN_HEADER,
                "wrong-status-token-0000000000000000000000",
            )
            .send()
            .await
            .expect("wrong token");
        assert_eq!(r.status(), StatusCode::UNAUTHORIZED);
    }
    let limited = http
        .get(format!("{base}/v1/status"))
        .header("X-Forwarded-For", "198.51.100.99")
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("rate-limited IP");
    assert_eq!(limited.status(), StatusCode::TOO_MANY_REQUESTS);
    assert!(limited.headers().contains_key("retry-after"));

    // Positive control: switch off server returns 404 even with valid status token.
    let (off_base, _) = spawn_server(
        app_pool,
        StatusSettings {
            enabled: false,
            token: Some(TEST_STATUS_TOKEN.to_string()),
            ..StatusSettings::default()
        },
    )
    .await;
    let off_resp = http
        .get(format!("{off_base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("GET /v1/status when off");
    assert_eq!(off_resp.status(), StatusCode::NOT_FOUND);
}

/// Acceptance #7 / ADR-0234 H5:
/// Real PostgreSQL runtime role boundary check on `public.worker_heartbeat`:
/// - `momo_app`: `SELECT` succeeds; `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE` are refused.
/// - `momo_relay`, `momo_worker`, `momo_notifier`: `SELECT`/`INSERT`/`UPDATE` succeed; `DELETE`/`TRUNCATE` are refused.
/// - Zero new `BYPASSRLS` roles exist beyond the existing baseline set.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn worker_heartbeat_table_role_lockdown_enforces_least_privilege_and_zero_new_bypassrls_roles(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let su = superuser_pool().await;
    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;

    // 1. Workers can upsert (SELECT/INSERT/UPDATE) and are refused DELETE and TRUNCATE.
    for (name, pool, service) in [
        ("momo_relay", &relay_pool, WorkerService::Relay),
        ("momo_worker", &worker_pool, WorkerService::AgentWorker),
        ("momo_notifier", &notifier_pool, WorkerService::Notifier),
    ] {
        upsert_worker_heartbeat(
            pool,
            &WorkerHeartbeatUpdate {
                service,
                status: HeartbeatStatus::Ok,
                pending_count: 1,
                oldest_pending_seconds: 2,
                recent_failure_count: 0,
                last_error_code: None,
                drain_progress_age_seconds: (service == WorkerService::Relay).then_some(0),
            },
        )
        .await
        .unwrap_or_else(|e| panic!("{name} must be able to upsert worker_heartbeat: {e}"));

        let del = sqlx::query("DELETE FROM public.worker_heartbeat WHERE service = $1")
            .bind(service.as_str())
            .execute(pool)
            .await;
        assert!(
            del.is_err(),
            "{name} must be refused DELETE on worker_heartbeat"
        );

        let trunc = sqlx::query("TRUNCATE TABLE public.worker_heartbeat")
            .execute(pool)
            .await;
        assert!(
            trunc.is_err(),
            "{name} must be refused TRUNCATE on worker_heartbeat"
        );
    }

    // 2. momo_app can SELECT and is refused INSERT, UPDATE, DELETE, TRUNCATE.
    let rows = momo_db::list_worker_heartbeats(&app_pool)
        .await
        .expect("momo_app must SELECT public.worker_heartbeat");
    assert!(!rows.is_empty());

    let app_insert = upsert_worker_heartbeat(
        &app_pool,
        &WorkerHeartbeatUpdate {
            service: WorkerService::Relay,
            status: HeartbeatStatus::Ok,
            pending_count: 0,
            oldest_pending_seconds: 0,
            recent_failure_count: 0,
            last_error_code: None,
            drain_progress_age_seconds: Some(0),
        },
    )
    .await;
    assert!(
        app_insert.is_err(),
        "momo_app must be refused INSERT/UPDATE on worker_heartbeat"
    );

    let app_update =
        sqlx::query("UPDATE public.worker_heartbeat SET status = 'down' WHERE service = 'relay'")
            .execute(&app_pool)
            .await;
    assert!(
        app_update.is_err(),
        "momo_app must be refused UPDATE on worker_heartbeat"
    );

    let app_delete = sqlx::query("DELETE FROM public.worker_heartbeat WHERE service = 'relay'")
        .execute(&app_pool)
        .await;
    assert!(
        app_delete.is_err(),
        "momo_app must be refused DELETE on worker_heartbeat"
    );

    let app_trunc = sqlx::query("TRUNCATE TABLE public.worker_heartbeat")
        .execute(&app_pool)
        .await;
    assert!(
        app_trunc.is_err(),
        "momo_app must be refused TRUNCATE on worker_heartbeat"
    );

    // 3. No unexpected BYPASSRLS non-superuser role was introduced.
    let bypass_roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper ORDER BY rolname",
    )
    .fetch_all(&su)
    .await
    .expect("list BYPASSRLS roles");
    let expected_allowed: BTreeSet<&str> = BTreeSet::from([
        "momo_notifier",
        "momo_platform_admin",
        "momo_relay",
        "momo_worker",
    ]);
    for role in &bypass_roles {
        assert!(
            expected_allowed.contains(role.as_str()),
            "unexpected BYPASSRLS role found: {role} (all={bypass_roles:?})"
        );
    }

    // 4. scheduled_message remains sealed from BYPASSRLS worker roles.
    for (name, pool) in [
        ("momo_relay", &relay_pool),
        ("momo_worker", &worker_pool),
        ("momo_notifier", &notifier_pool),
    ] {
        let sched = sqlx::query("SELECT 1 FROM public.scheduled_message LIMIT 1")
            .fetch_optional(pool)
            .await;
        assert!(
            sched.is_err(),
            "{name} must remain blocked from reading scheduled_message"
        );
    }
}

/// Collect every plan node that scans `outbox` (node type) and every index name in the plan.
fn collect_outbox_scans(node: &Value, scans: &mut Vec<String>, indexes: &mut Vec<String>) {
    match node {
        Value::Object(map) => {
            if map.get("Relation Name").and_then(Value::as_str) == Some("outbox") {
                if let Some(kind) = map.get("Node Type").and_then(Value::as_str) {
                    scans.push(kind.to_string());
                }
            }
            if let Some(index) = map.get("Index Name").and_then(Value::as_str) {
                indexes.push(index.to_string());
            }
            for child in map.values() {
                collect_outbox_scans(child, scans, indexes);
            }
        }
        Value::Array(items) => {
            for item in items {
                collect_outbox_scans(item, scans, indexes);
            }
        }
        _ => {}
    }
}

/// Review M1 (#6713): every heartbeat queue-stats statement reads waiting rows through the
/// `status = 'pending'` partial indexes and never walks finished outbox history. Sequential scans
/// are switched off for the plan so a tiny test table cannot hide a missing index condition: a
/// statement that cannot use a pending partial index shows a `Seq Scan` (or another index) and
/// fails. The real statements exported from `momo-outbox` are planned, never copies. The four
/// stats helpers also run for real (each sets its own statement time limit inside its transaction).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn queue_stats_queries_use_the_pending_partial_index() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    // Every index on outbox whose partial predicate is the waiting-row condition, read from the
    // catalog rather than named here, so a new pending partial index is accepted too.
    let pending_partial_indexes: BTreeSet<String> = sqlx::query_scalar::<_, String>(
        "SELECT indexname FROM pg_indexes \
          WHERE schemaname = 'public' AND tablename = 'outbox' \
            AND indexdef LIKE '%WHERE%' \
            AND indexdef LIKE '%status = ''pending''%'",
    )
    .fetch_all(&su)
    .await
    .expect("list pending partial indexes on outbox")
    .into_iter()
    .collect();
    assert!(
        pending_partial_indexes.contains("outbox_pending_idx"),
        "outbox_pending_idx must exist: {pending_partial_indexes:?}"
    );
    let mut tx = su.begin().await.expect("begin plan tx");
    sqlx::query("SET LOCAL enable_seqscan = off")
        .execute(&mut *tx)
        .await
        .expect("disable seq scans for the plan check");
    for (label, sql) in momo_outbox::QUEUE_STATS_QUERIES {
        let explain = format!("EXPLAIN (FORMAT JSON) {sql}");
        let query = sqlx::query_scalar::<_, Value>(&explain);
        let query = if sql.contains("$1") {
            query.bind(momo_outbox::agent_job_stats_methods())
        } else {
            query
        };
        let plan = query
            .fetch_one(&mut *tx)
            .await
            .unwrap_or_else(|e| panic!("EXPLAIN {label} stats query: {e}"));
        let mut scans = Vec::new();
        let mut indexes = Vec::new();
        collect_outbox_scans(&plan, &mut scans, &mut indexes);
        assert!(
            !scans.is_empty() || !indexes.is_empty(),
            "{label}: plan must read outbox: {plan}"
        );
        assert!(
            !scans.iter().any(|kind| kind == "Seq Scan"),
            "{label}: stats query must not walk the whole outbox table: {plan}"
        );
        assert!(
            !indexes.is_empty()
                && indexes
                    .iter()
                    .all(|index| pending_partial_indexes.contains(index.as_str())),
            "{label}: stats query must read through a status = 'pending' partial index, got {indexes:?}: {plan}"
        );
    }
    tx.rollback().await.expect("rollback plan tx");

    momo_outbox::query_broadcast_queue_stats(&su)
        .await
        .expect("broadcast stats run under their statement time limit");
    momo_outbox::query_webhook_queue_stats(&su)
        .await
        .expect("webhook stats run under their statement time limit");
    momo_outbox::query_push_queue_stats(&su)
        .await
        .expect("push stats run under their statement time limit");
    momo_outbox::query_agent_job_queue_stats(&su)
        .await
        .expect("agent job stats run under their statement time limit");
    let leaked: String = sqlx::query_scalar("SHOW statement_timeout")
        .fetch_one(&su)
        .await
        .expect("read statement_timeout");
    assert_ne!(
        leaked,
        format!("{}ms", momo_outbox::QUEUE_STATS_STATEMENT_TIMEOUT_MS),
        "the stats time limit must stay inside its own transaction"
    );
}

/// Review M3 (#6713): the relay drain mark is stored on the database clock (`now() - age`) and
/// read back as an age; the api answers `down` (503) when relay beats fresh but its drain mark is
/// older than `DEFAULT_RELAY_DRAIN_STALL_SECS`, and `ok` again once the mark is fresh.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn relay_drain_mark_round_trips_on_the_db_clock_and_a_stale_mark_answers_down() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;
    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;

    let stalled_age = momo_db::DEFAULT_RELAY_DRAIN_STALL_SECS + 60;
    upsert_worker_heartbeat(
        &relay_pool,
        &WorkerHeartbeatUpdate::from_queue_stats(
            WorkerService::Relay,
            0,
            0,
            0,
            60,
            momo_db::HeartbeatErrorCode::PublishFailed,
        )
        .with_drain_progress_age(stalled_age),
    )
    .await
    .expect("relay upserts a fresh beat with an old drain mark");

    let rows = momo_db::list_worker_heartbeats(&app_pool)
        .await
        .expect("momo_app reads heartbeats");
    let relay = rows
        .iter()
        .find(|row| row.service == WorkerService::Relay)
        .expect("relay row");
    assert!(relay.last_seen_seconds <= 5, "beat is fresh: {relay:?}");
    let age = relay
        .drain_progress_age_seconds
        .expect("relay drain mark read back");
    assert!(
        (stalled_age..=stalled_age + 5).contains(&age),
        "drain mark age read on the DB clock: {age}"
    );
    let sender = rows
        .iter()
        .find(|row| row.service == WorkerService::WebhookSender)
        .expect("webhook-sender row");
    assert_eq!(sender.drain_progress_age_seconds, None);

    let (base, _cache) = spawn_server(
        app_pool,
        StatusSettings {
            enabled: true,
            token: Some(TEST_STATUS_TOKEN.to_string()),
            cache_ttl: Duration::ZERO,
            stale_after_seconds: 90,
            failed_token_per_ip_limit: 5,
            version: "0.1.48-pg".to_string(),
            ..StatusSettings::default()
        },
    )
    .await;
    let http = reqwest::Client::new();

    let resp = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("GET detailed status");
    assert_eq!(resp.status(), StatusCode::SERVICE_UNAVAILABLE);
    let body: Value = resp.json().await.expect("detailed json");
    assert_eq!(body["status"], "down");
    assert_eq!(body["components"]["relay"]["status"], "down");
    assert_eq!(
        body["components"]["relay"]["last_error_code"],
        "drain_stalled"
    );

    let public = http
        .get(format!("{base}/v1/status"))
        .send()
        .await
        .expect("GET public status");
    assert_eq!(public.status(), StatusCode::SERVICE_UNAVAILABLE);

    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;
    let recovered = http
        .get(format!("{base}/v1/status"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .expect("GET detailed status after recovery");
    assert_eq!(recovered.status(), StatusCode::OK);
    let body: Value = recovered.json().await.expect("detailed json");
    assert_eq!(body["components"]["relay"]["status"], "ok");
}

/// #6857 (ADR-0234 D3 · H6): `GET /metrics` opens only with the operator status token (no token,
/// a bearer header, or a user session → 401; switch off → 404), reads worker numbers from the
/// heartbeat table, and after requests that carried a canary workspace's ids through the server
/// the whole body holds none of them — while the request counter proves those requests were
/// counted (so the zero is not vacuous). Every label name is one of the closed nine.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pgvector/pg18 DB"]
async fn metrics_need_the_operator_token_and_carry_no_tenant_marker_after_tenant_requests() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();

    let su = superuser_pool().await;
    let app_pool = role_pool(
        "momo_app",
        &role_password("MOMO_APP_PASSWORD", "momo_app_dev_pw"),
    )
    .await;
    let relay_pool = role_pool(
        "momo_relay",
        &role_password("RELAY_POSTGRES_PASSWORD", "momo_relay_dev_pw"),
    )
    .await;
    let worker_pool = role_pool(
        "momo_worker",
        &role_password("WORKER_POSTGRES_PASSWORD", "momo_worker_dev_pw"),
    )
    .await;
    let notifier_pool = role_pool(
        "momo_notifier",
        &role_password("NOTIFIER_POSTGRES_PASSWORD", "momo_notifier_dev_pw"),
    )
    .await;

    let ws = Uuid::new_v4();
    let channel_id = Uuid::new_v4();
    let canary_ws_name = "CANARY_METRICS_WORKSPACE_6857";
    let canary_slug = format!("canary-metrics-{}", &ws.simple().to_string()[..8]);
    let canary_query = "CANARY_METRICS_TYPED_TEXT_6857";
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(&canary_slug)
        .bind(canary_ws_name)
        .execute(&su)
        .await
        .expect("seed canary workspace");
    // A real owner of the canary workspace, so a handled 2xx request and a real session JWT exist.
    let owner_id = Uuid::new_v4();
    let owner_email = format!(
        "metrics-owner-{}@example.test",
        &owner_id.simple().to_string()[..8]
    );
    let owner_handle = format!("mo{}", &owner_id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', 'CANARY_METRICS_OWNER_6857', $3)",
    )
    .bind(owner_id)
    .bind(ws)
    .bind(&owner_handle)
    .execute(&su)
    .await
    .expect("seed canary owner member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(owner_id)
    .bind(ws)
    .bind(&owner_email)
    .bind(TEST_PASSWORD)
    .execute(&su)
    .await
    .expect("seed canary owner human");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(ws)
    .bind(owner_id)
    .execute(&su)
    .await
    .expect("seed canary owner role");
    seed_all_four_fresh_heartbeats(&relay_pool, &worker_pool, &notifier_pool).await;

    let settings = StatusSettings {
        enabled: true,
        metrics_enabled: true,
        token: Some(TEST_STATUS_TOKEN.to_string()),
        failed_token_per_ip_limit: 50,
        version: "0.1.48-metrics-pg".to_string(),
        ..StatusSettings::default()
    };
    let (base, _cache) = spawn_server(app_pool.clone(), settings).await;
    let client = reqwest::Client::new();

    // Requests that carry the canary ids and typed text through tenant routes (no session → 401).
    for path in [
        format!("/v1/workspaces/{ws}/channels"),
        format!("/v1/workspaces/{ws}/channels/{channel_id}/messages?q={canary_query}"),
        format!("/v1/workspaces/{canary_slug}/members"),
    ] {
        let response = client
            .get(format!("{base}{path}"))
            .send()
            .await
            .expect("tenant request");
        assert!(
            response.status().is_client_error(),
            "{path}: {}",
            response.status()
        );
    }

    // A real session: log in, then one handled 2xx read inside the canary workspace.
    let login = client
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": owner_email,
            "password": TEST_PASSWORD,
            "workspace": ws.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(login.status(), StatusCode::OK);
    let login_json: Value = login.json().await.expect("login json");
    let session_jwt = login_json["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string();
    let read = client
        .get(format!(
            "{base}/v1/workspaces/{ws}/channels?q={canary_query}"
        ))
        .bearer_auth(&session_jwt)
        .send()
        .await
        .expect("session read");
    assert_eq!(
        read.status(),
        StatusCode::OK,
        "positive control: the session works"
    );

    // The real session never opens metrics, alone or riding along with the operator token.
    let session_only = client
        .get(format!("{base}/metrics"))
        .bearer_auth(&session_jwt)
        .send()
        .await
        .unwrap();
    assert_eq!(session_only.status(), StatusCode::UNAUTHORIZED);
    let real_session_and_token = client
        .get(format!("{base}/metrics"))
        .bearer_auth(&session_jwt)
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(real_session_and_token.status(), StatusCode::UNAUTHORIZED);

    // Refusals: no token, the token as a bearer, a user-session-shaped bearer, a wrong token.
    let no_token = client.get(format!("{base}/metrics")).send().await.unwrap();
    assert_eq!(no_token.status(), StatusCode::UNAUTHORIZED);
    let as_bearer = client
        .get(format!("{base}/metrics"))
        .bearer_auth(TEST_STATUS_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(as_bearer.status(), StatusCode::UNAUTHORIZED);
    let session_and_token = client
        .get(format!("{base}/metrics"))
        .bearer_auth("eyJhbGciOiJIUzI1NiJ9.e30.not-a-real-session")
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(session_and_token.status(), StatusCode::UNAUTHORIZED);
    let wrong = client
        .get(format!("{base}/metrics"))
        .header(
            STATUS_TOKEN_HEADER,
            "oortStatTok9xP2mQ7wL4vR8nB3cF6hJ1kD5zY0aE9uX",
        )
        .send()
        .await
        .unwrap();
    assert_eq!(wrong.status(), StatusCode::UNAUTHORIZED);
    for refused in [
        session_only,
        real_session_and_token,
        no_token,
        as_bearer,
        session_and_token,
        wrong,
    ] {
        let text = refused.text().await.unwrap();
        assert!(
            !text.contains("oort_"),
            "a refused scrape carries no metric: {text}"
        );
    }

    // The operator token opens it.
    let response = client
        .get(format!("{base}/metrics"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), StatusCode::OK);
    assert!(response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.starts_with("text/plain; version=0.0.4")));
    let body = response.text().await.unwrap();

    // Positive controls: worker numbers from the heartbeat table, and the tenant requests counted.
    for line in [
        "oort_service_up{service=\"database\"} 1",
        "oort_service_up{service=\"relay\"} 1",
        "oort_service_up{service=\"webhook-sender\"} 1",
        "oort_outbox_pending{kind=\"broadcast\"} 0",
        "oort_build_info{version=\"0.1.48-metrics-pg\"} 1",
    ] {
        assert!(body.lines().any(|l| l == line), "missing `{line}`\n{body}");
    }
    let counted = |group: &str| {
        body.lines()
            .filter(|l| {
                l.starts_with(&format!(
                    "oort_http_requests_total{{route_group=\"{group}\",status_class=\"4xx\"}} "
                ))
            })
            .filter_map(|l| l.rsplit(' ').next()?.parse::<u64>().ok())
            .sum::<u64>()
    };
    assert!(
        counted("channels") >= 1,
        "channel request not counted\n{body}"
    );
    assert!(
        body.lines().any(|l| l.starts_with(
            "oort_http_requests_total{route_group=\"channels\",status_class=\"2xx\"} "
        )),
        "the handled session read is counted\n{body}"
    );
    assert!(
        counted("messages") >= 1,
        "message request not counted\n{body}"
    );
    assert!(
        counted("workspace") >= 1,
        "member request not counted\n{body}"
    );

    // The canary ids and typed text appear nowhere in the body.
    for marker in [
        ws.to_string(),
        ws.simple().to_string(),
        channel_id.to_string(),
        canary_slug.clone(),
        canary_ws_name.to_string(),
        canary_query.to_string(),
        TEST_STATUS_TOKEN.to_string(),
        owner_id.to_string(),
        owner_email.clone(),
        owner_handle.clone(),
        "CANARY_METRICS_OWNER_6857".to_string(),
        session_jwt.clone(),
    ] {
        assert_eq!(
            body.matches(marker.as_str()).count(),
            0,
            "`{marker}` leaked\n{body}"
        );
    }

    // Every label name is one of the closed nine.
    let allowed = [
        "service",
        "kind",
        "format",
        "result",
        "reason",
        "stage",
        "route_group",
        "status_class",
        "version",
    ];
    for line in body
        .lines()
        .filter(|l| !l.starts_with('#') && l.contains('{'))
    {
        let inner = &line[line.find('{').unwrap() + 1..line.rfind('}').unwrap()];
        for pair in inner.split(",") {
            let name = pair.split('=').next().unwrap();
            assert!(
                allowed.contains(&name),
                "label `{name}` outside the nine: {line}"
            );
        }
    }

    // Switch off (token still set) → the same 404 as an unknown path.
    let off = StatusSettings {
        enabled: true,
        token: Some(TEST_STATUS_TOKEN.to_string()),
        ..StatusSettings::default()
    };
    let (off_base, _) = spawn_server(app_pool, off).await;
    let off_response = client
        .get(format!("{off_base}/metrics"))
        .header(STATUS_TOKEN_HEADER, TEST_STATUS_TOKEN)
        .send()
        .await
        .unwrap();
    assert_eq!(off_response.status(), StatusCode::NOT_FOUND);

    sqlx::query("DELETE FROM workspace WHERE id = $1")
        .bind(ws)
        .execute(&su)
        .await
        .ok();
}
