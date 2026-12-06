//! #6499 (ADR-0222 증보 2026-12-02 F1 · ADR-0229 R61 · R62 · R71) — 담당자가 공간을 떠난 열린
//! 일감의 인계 ① (인계 대기 · 홈 채널 관리자 알림 · 무관리자 채널 안내 · 다시 맡기기 · 보류 질문).
//!
//! | test | Acceptance | revert that makes it red |
//! |---|---|---|
//! | `handoff_lockdown_blocks_match_across_both_role_files` (no DB) | RLS·역할 잠금 동기화 | `bootstrap_roles.sql` 또는 `bootstrap_runtime_roles.sql`의 `work-item-handoff-lockdown` 블록을 한쪽만 고침 |
//! | `openapi_spec_declares_work_item_handoff_routes_and_schemas` (no DB) | OpenAPI 가산 | `docs/api/openapi.yaml`에서 새 경로·스키마·409를 뺌 |
//! | `departure_creates_handoffs_only_for_open_items_across_two_channels_and_skips_closed` | #1 | `record_departure_handoffs_in_tx`의 `state = 'open'` 또는 퇴장·내보내기 호출을 뺌 |
//! | `duplicate_departure_and_concurrent_reassignment_preserve_max_one_pending_and_max_one_notification` | #2 | `work_item FOR UPDATE`, `ON CONFLICT DO NOTHING`, 또는 유니크 제약을 뺌 |
//! | `two_channel_admins_only_receive_own_channel_notifications_and_outside_admin_gets_zero` | #3 (변조 핀) | `is_eligible_handoff_recipient`의 `if !candidate.in_home_channel { return false; }`를 지움 |
//! | `channel_without_eligible_manager_posts_one_title_free_notice_and_completes_departure` | #4 | 무관리자 채널 안내 한 줄 분기를 지우거나 본문/props에 제목을 넣음 |
//! | `manual_reassignment_r71_rules_and_refusals_with_zero_auto_assign` | #5 | `may_reassign_work_item`의 R71 분기·`close`의 기존 `may_steer_in_tx`·담당자 자격 검사를 깸 |
//! | `losing_home_channel_membership_before_reassignment_hides_title_and_refuses_write` | #6 | `VISIBLE_ITEM` 또는 알림 읽기의 `membership.left_at IS NULL` 조인을 뺌 |
//! | `held_question_sends_zero_before_handoff_and_once_to_new_assignee_with_fresh_deadline` | #7 | `submit_work_item_question_in_tx`의 보류 분기, `resolve_handoff_and_release_questions_in_tx`, 또는 `clock_timestamp()` 기한 계산을 뺌 |
//! | `channel_leave_suspend_and_guest_demotion_create_zero_handoffs` | #8 | `leave_channel`/`suspend`/`change_workspace_role`에서 인계를 잘못 시작함 |
//! | `switch_off_dispatches_zero_preserves_existing_and_reenable_dedupes_by_departure_id` | #9 | `AppState::new` 기본 꺼짐, `!notifications_enabled` 조기 반환, 또는 `departure_id` 중복 제거를 뺌 |
//! | `two_workspaces_isolate_handoffs_notifications_and_rls_force` | #10 | `FORCE ROW LEVEL SECURITY`, `ws_isolation`, 또는 `work-item-handoff-lockdown`을 뺌 |
//!
//! `#[ignore]` — 격리 PostgreSQL (`DATABASE_URL`)에 신규 `work_item_handoff` migration과
//! `bootstrap_roles.sql`을 적용한 뒤 실행한다:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test work_item_handoff_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::{with_tenant_tx, PgPool};
use momo_server::routes::work_item_handoffs::{
    record_departure_handoffs_in_tx, submit_work_item_question_in_tx, DepartureKind,
    NewWorkItemQuestion, WorkItemQuestionSubmission, DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
    HANDOFF_NOTICE_PROPS_KIND, HANDOFF_NO_ADMIN_CHANNEL_NOTICE, WORK_ITEM_HANDOFF_NOTIFIED_EVENT,
};
use momo_server::{build_app, AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "work-item-handoff-pg-signing-secret";
const TEST_PASSWORD: &str = "work-item-handoff-pg-password";

// ---------------------------------------------------------------------------
// No-DB contract & lockdown invariants (run in default `cargo test`)
// ---------------------------------------------------------------------------

#[test]
fn handoff_lockdown_blocks_match_across_both_role_files() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let begin = "-- BEGIN work-item-handoff-lockdown";
    let end = "-- END work-item-handoff-lockdown";

    let extract = |relative: &str| -> String {
        let text = std::fs::read_to_string(repo_root.join(relative))
            .unwrap_or_else(|e| panic!("read {relative}: {e}"));
        let start = text
            .find(begin)
            .unwrap_or_else(|| panic!("{relative} is missing `{begin}`"));
        let stop = text[start..]
            .find(end)
            .map(|offset| start + offset + end.len())
            .unwrap_or_else(|| panic!("{relative} is missing `{end}`"));
        if let Some(last_all_tables) = text.rfind("ON ALL TABLES IN SCHEMA public") {
            assert!(
                start > last_all_tables,
                "{relative}: work-item-handoff-lockdown must come after every ALL TABLES grant"
            );
        }
        text[start..stop].to_string()
    };

    let dev = extract("infra/rust/sql/bootstrap_roles.sql");
    let prod = extract("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(
        dev, prod,
        "work-item-handoff-lockdown must be byte-for-byte identical in bootstrap_roles.sql and bootstrap_runtime_roles.sql"
    );
    for table in [
        "work_item_handoff",
        "work_item_handoff_notification",
        "work_item_held_question",
    ] {
        assert!(dev.contains(table), "lockdown block must name {table}");
    }
}

#[test]
fn openapi_spec_declares_work_item_handoff_routes_and_schemas() {
    let repo_root = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../.."));
    let spec = std::fs::read_to_string(repo_root.join("docs/api/openapi.yaml"))
        .expect("read docs/api/openapi.yaml");
    for needle in [
        "/v1/workspaces/{workspaceId}/work-item-handoffs:",
        "operationId: listWorkItemHandoffs",
        "/v1/workspaces/{workspaceId}/work-item-handoffs/notifications:",
        "operationId: listWorkItemHandoffNotifications",
        "WorkItemPendingHandoff:",
        "WorkItemHandoffItem:",
        "WorkItemHandoffListResponse:",
        "WorkItemHandoffNotificationItem:",
        "WorkItemHandoffNotificationListResponse:",
    ] {
        assert!(spec.contains(needle), "openapi.yaml is missing `{needle}`");
    }
}

// ---------------------------------------------------------------------------
// Isolated PostgreSQL harness (`#[ignore]`)
// ---------------------------------------------------------------------------

async fn test_lock() -> tokio::sync::MutexGuard<'static, ()> {
    static LOCK: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    LOCK.get_or_init(|| tokio::sync::Mutex::new(()))
        .lock()
        .await
}

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn momo_app_password() -> String {
    std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".to_string())
}

async fn superuser_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(8)
        .connect(&database_url())
        .await
        .expect("connect to conformance DB as superuser")
}

async fn momo_app_pool() -> PgPool {
    let options: PgConnectOptions = database_url()
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    PgPoolOptions::new()
        .max_connections(12)
        .connect_with(options.username("momo_app").password(&momo_app_password()))
        .await
        .expect("connect as momo_app (run bootstrap_roles.sql first)")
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
        .expect("apply all migrations");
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

#[derive(Clone)]
struct Human {
    id: Uuid,
    email: String,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("handoff-{hint}-{}", &id.simple().to_string()[..8]);
    let name = format!("Workspace {hint}");
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(&name)
        .execute(su)
        .await
        .expect("seed workspace");
    id
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, label: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("u{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(label)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
         VALUES ($1, $2, $3, true, momo_password_hash($4))",
    )
    .bind(id)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("seed workspace_membership");
    Human { id, email }
}

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag{}", &agent.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', 'Helper Agent', $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace_membership");
    agent
}

async fn seed_channel(su: &PgPool, workspace: Uuid, kind: &str, name: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(creator)
    .execute(su)
    .await
    .expect("seed channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn join_with_role(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid, role: &str) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, $4::membership_role)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("seed membership");
}

async fn spawn_server(app_pool: PgPool, handoff_notifications_enabled: bool) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_work_item_handoff_notifications_enabled(handoff_notifications_enabled);
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{addr}")
}

async fn login(http: &reqwest::Client, base: &str, workspace: Uuid, human: &Human) -> String {
    let response = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": human.email,
            "password": TEST_PASSWORD,
            "workspace": workspace.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200, "login succeeds");
    let body: Value = response.json().await.expect("login json");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn call(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(body);
    }
    let resp = req.send().await.expect("http call");
    let status = resp.status();
    let json = resp.json().await.unwrap_or(Value::Null);
    (status, json)
}

async fn call_bytes(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, String) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(body);
    }
    let resp = req.send().await.expect("http call");
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    (status, text)
}

async fn create_item(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    token: &str,
    channel: Uuid,
    title: &str,
) -> (Uuid, i64) {
    let (status, body) = call(
        http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items"),
        token,
        Some(&json!({ "title": title, "homeChannelId": channel })),
    )
    .await;
    assert_eq!(status, 201, "create work item: {body}");
    let id = Uuid::parse_str(body["workItem"]["id"].as_str().expect("id")).expect("uuid");
    let number = body["workItem"]["number"].as_i64().expect("number");
    (id, number)
}

// ---------------------------------------------------------------------------
// Acceptance #1: open items across two channels get 2 pending handoffs, closed gets 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn departure_creates_handoffs_only_for_open_items_across_two_channels_and_skips_closed() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a1").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let kicked = seed_human(&su, ws, "member", "Kicked").await;
    let colleague = seed_human(&su, ws, "member", "Colleague").await;

    let ch_a = seed_channel(&su, ws, "private", "channel-a", owner.id).await;
    let ch_b = seed_channel(&su, ws, "private", "channel-b", owner.id).await;
    for ch in [ch_a, ch_b] {
        join_with_role(&su, ws, ch, owner.id, "owner").await;
        join_with_role(&su, ws, ch, leaver.id, "member").await;
        join_with_role(&su, ws, ch, kicked.id, "member").await;
        join_with_role(&su, ws, ch, colleague.id, "member").await;
    }

    let owner_jwt = login(&http, &base, ws, &owner).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let kicked_jwt = login(&http, &base, ws, &kicked).await;

    // Leaver holds two open items (in different home channels) and one closed item.
    let (open_a, _) = create_item(&http, &base, ws, &leaver_jwt, ch_a, "Open Item A").await;
    let (open_b, _) = create_item(&http, &base, ws, &leaver_jwt, ch_b, "Open Item B").await;
    let (closed_a, closed_num) =
        create_item(&http, &base, ws, &leaver_jwt, ch_a, "Closed Item A").await;
    let (status, _) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items/{closed_num}/close"),
        &leaver_jwt,
        Some(&json!({ "state": "done" })),
    )
    .await;
    assert_eq!(status, 200);

    // Self-leave from workspace.
    let (status, body) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "self-leave succeeds: {body}");

    let handoff_items: Vec<(Uuid, String, String)> = sqlx::query_as(
        "SELECT work_item_id, status, departure_kind \
           FROM work_item_handoff \
          WHERE workspace_id = $1 AND departed_member_id = $2 \
          ORDER BY work_item_id",
    )
    .bind(ws)
    .bind(leaver.id)
    .fetch_all(&su)
    .await
    .expect("query handoffs");
    assert_eq!(
        handoff_items.len(),
        2,
        "exactly two open items get pending handoffs"
    );
    assert!(handoff_items
        .iter()
        .any(|(id, st, k)| *id == open_a && st == "pending" && k == "workspace_left"));
    assert!(handoff_items
        .iter()
        .any(|(id, st, k)| *id == open_b && st == "pending" && k == "workspace_left"));
    assert!(
        !handoff_items.iter().any(|(id, _, _)| *id == closed_a),
        "closed item gets 0 handoffs"
    );

    // Workspace removal (kick) skips already-reassigned and cancelled items, creates for open only.
    let (kick_open, _) = create_item(&http, &base, ws, &kicked_jwt, ch_a, "Kick Open").await;
    let (kick_reassigned, kick_reassigned_num) =
        create_item(&http, &base, ws, &kicked_jwt, ch_a, "Kick Reassigned").await;
    let (kick_cancelled, kick_cancelled_num) =
        create_item(&http, &base, ws, &kicked_jwt, ch_b, "Kick Cancelled").await;
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{kick_reassigned_num}/assignee"),
        &kicked_jwt,
        Some(&json!({ "memberId": colleague.id })),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items/{kick_cancelled_num}/close"),
        &kicked_jwt,
        Some(&json!({ "state": "cancelled" })),
    )
    .await;
    assert_eq!(status, 200);

    let (status, body) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/{}", kicked.id),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "member remove succeeds: {body}");

    let kick_handoffs: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT work_item_id, departure_kind \
           FROM work_item_handoff \
          WHERE workspace_id = $1 AND departed_member_id = $2",
    )
    .bind(ws)
    .bind(kicked.id)
    .fetch_all(&su)
    .await
    .expect("query kick handoffs");
    assert_eq!(
        kick_handoffs,
        vec![(kick_open, "workspace_removed".to_string())]
    );
    assert!(!kick_handoffs
        .iter()
        .any(|(id, _)| *id == kick_reassigned || *id == kick_cancelled));
}

// ---------------------------------------------------------------------------
// Acceptance #2: duplicate departure + concurrent reassignment => max 1 pending, max 1 notif
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn duplicate_departure_and_concurrent_reassignment_preserve_max_one_pending_and_max_one_notification(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a2").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let next_person = seed_human(&su, ws, "member", "Next Assignee").await;

    let ch = seed_channel(&su, ws, "private", "channel-race", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "member").await;
    join_with_role(&su, ws, ch, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, next_person.id, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let (item_id, item_num) = create_item(&http, &base, ws, &leaver_jwt, ch, "Race Item").await;

    // First leave through HTTP.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    let departure_id: Uuid = sqlx::query_scalar(
        "SELECT departure_id FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .expect("departure_id");

    // Race two duplicate departure re-runs against a live reassignment.
    let pool1 = app_pool.clone();
    let pool2 = app_pool.clone();
    let http_race = http.clone();
    let url_race = format!("{base}/v1/workspaces/{ws}/work-items/{item_num}/assignee");
    let jwt_race = ch_admin_jwt.clone();
    let next_id = next_person.id;

    let (r1, r2, r3) = tokio::join!(
        async move {
            with_tenant_tx(&pool1, ws, move |conn| {
                Box::pin(async move {
                    record_departure_handoffs_in_tx(
                        conn,
                        ws,
                        leaver.id,
                        departure_id,
                        DepartureKind::WorkspaceLeft,
                        true,
                    )
                    .await
                })
            })
            .await
            .expect("retry 1")
        },
        async move {
            with_tenant_tx(&pool2, ws, move |conn| {
                Box::pin(async move {
                    record_departure_handoffs_in_tx(
                        conn,
                        ws,
                        leaver.id,
                        departure_id,
                        DepartureKind::WorkspaceLeft,
                        true,
                    )
                    .await
                })
            })
            .await
            .expect("retry 2")
        },
        async move {
            call(
                &http_race,
                Method::PUT,
                &url_race,
                &jwt_race,
                Some(&json!({ "memberId": next_id })),
            )
            .await
        }
    );

    assert_eq!(r1.handoffs_created, 0);
    assert_eq!(r2.handoffs_created, 0);
    assert_eq!(r3.0, 200, "reassignment wins cleanly: {:?}", r3.1);

    let pending_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff \
          WHERE workspace_id = $1 AND work_item_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        pending_count, 0,
        "pending handoff closed after reassignment"
    );

    let total_handoffs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        total_handoffs, 1,
        "at most 1 handoff row per departure/item"
    );

    // Each eligible recipient (owner in channel + ch_admin) received at most 1 notification row and 1 outbox frame.
    let notif_counts: Vec<(Uuid, i64)> = sqlx::query_as(
        "SELECT recipient_member_id, count(*) \
           FROM work_item_handoff_notification \
          WHERE workspace_id = $1 AND departure_id = $2 AND work_item_id = $3 \
          GROUP BY recipient_member_id",
    )
    .bind(ws)
    .bind(departure_id)
    .bind(item_id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(notif_counts.len(), 2);
    for (rcpt, count) in notif_counts {
        assert_eq!(
            count, 1,
            "recipient {rcpt} must receive at most 1 notification"
        );
    }

    let outbox_frames: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 \
            AND kind = 'broadcast' \
            AND payload->'data'->>'type' = $2 \
            AND payload->'data'->'payload'->>'work_item_id' = $3",
    )
    .bind(ws)
    .bind(WORK_ITEM_HANDOFF_NOTIFIED_EVENT)
    .bind(item_id.to_string())
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        outbox_frames, 2,
        "exactly 1 realtime frame per eligible recipient"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #3: two channel admins only see their own channel; outside admin gets 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn two_channel_admins_only_receive_own_channel_notifications_and_outside_admin_gets_zero() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a3").await;
    // Workspace owner sits OUTSIDE both Channel A and Channel B.
    let outside_ws_admin = seed_human(&su, ws, "owner", "Outside Workspace Owner").await;
    let admin_a = seed_human(&su, ws, "member", "Channel A Admin").await;
    let admin_b = seed_human(&su, ws, "member", "Channel B Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;

    let ch_a = seed_channel(&su, ws, "private", "secret-alpha", admin_a.id).await;
    let ch_b = seed_channel(&su, ws, "private", "secret-beta", admin_b.id).await;
    join_with_role(&su, ws, ch_a, admin_a.id, "admin").await;
    join_with_role(&su, ws, ch_a, leaver.id, "member").await;
    join_with_role(&su, ws, ch_b, admin_b.id, "admin").await;
    join_with_role(&su, ws, ch_b, leaver.id, "member").await;

    let outside_jwt = login(&http, &base, ws, &outside_ws_admin).await;
    let admin_a_jwt = login(&http, &base, ws, &admin_a).await;
    let admin_b_jwt = login(&http, &base, ws, &admin_b).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;

    let title_a = "Confidential Alpha Release";
    let title_b = "Confidential Beta Roadmap";
    create_item(&http, &base, ws, &leaver_jwt, ch_a, title_a).await;
    create_item(&http, &base, ws, &leaver_jwt, ch_b, title_b).await;

    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Channel A admin gets ONLY Channel A notification; zero Channel B title exposure.
    let (status, raw_a) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &admin_a_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let json_a: Value = serde_json::from_str(&raw_a).unwrap();
    assert_eq!(json_a["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(
        json_a["notifications"][0]["homeChannelId"],
        ch_a.to_string()
    );
    assert!(raw_a.contains(title_a));
    assert!(
        !raw_a.contains(title_b),
        "Channel A admin must see 0 bytes of Channel B title"
    );

    // Channel B admin gets ONLY Channel B notification; zero Channel A title exposure.
    let (status, raw_b) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &admin_b_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let json_b: Value = serde_json::from_str(&raw_b).unwrap();
    assert_eq!(json_b["notifications"].as_array().unwrap().len(), 1);
    assert_eq!(
        json_b["notifications"][0]["homeChannelId"],
        ch_b.to_string()
    );
    assert!(raw_b.contains(title_b));
    assert!(
        !raw_b.contains(title_a),
        "Channel B admin must see 0 bytes of Channel A title"
    );

    // Outside workspace admin gets 0 DB notifications, 0 API notifications, 0 title exposure.
    let outside_db_notifs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff_notification \
          WHERE workspace_id = $1 AND recipient_member_id = $2",
    )
    .bind(ws)
    .bind(outside_ws_admin.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        outside_db_notifs, 0,
        "workspace admin outside home channel must receive 0 notifications"
    );

    let (status, raw_out) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &outside_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        serde_json::from_str::<Value>(&raw_out).unwrap()["notifications"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert!(!raw_out.contains(title_a) && !raw_out.contains(title_b));

    // Outbox broadcast frames carry 0 chars of title or channel name.
    let frames: Vec<String> = sqlx::query_scalar(
        "SELECT payload::text FROM outbox \
          WHERE workspace_id = $1 AND payload->'data'->>'type' = $2",
    )
    .bind(ws)
    .bind(WORK_ITEM_HANDOFF_NOTIFIED_EVENT)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(frames.len(), 2);
    for frame in frames {
        assert!(!frame.contains(title_a), "outbox must not leak title_a");
        assert!(!frame.contains(title_b), "outbox must not leak title_b");
        assert!(
            !frame.contains("secret-alpha"),
            "outbox must not leak channel name"
        );
        assert!(
            !frame.contains("secret-beta"),
            "outbox must not leak channel name"
        );
    }
}

// ---------------------------------------------------------------------------
// Acceptance #4: channel with no eligible manager => 1 title-free notice line, departure completes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn channel_without_eligible_manager_posts_one_title_free_notice_and_completes_departure() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a4").await;
    let outside_owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let plain_member = seed_human(&su, ws, "member", "Plain Member").await;

    // Home channel contains only the departing member and a plain member (0 eligible managers).
    let ch = seed_channel(&su, ws, "private", "managerless-room", leaver.id).await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, plain_member.id, "member").await;
    let _ = outside_owner;

    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let secret_title_1 = "Secret Managerless Title One";
    let secret_title_2 = "Secret Managerless Title Two";
    create_item(&http, &base, ws, &leaver_jwt, ch, secret_title_1).await;
    create_item(&http, &base, ws, &leaver_jwt, ch, secret_title_2).await;

    let (status, body) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(
        status, 200,
        "departure completes without any manager recipient: {body}"
    );

    let notifs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff_notification WHERE workspace_id = $1",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        notifs, 0,
        "0 individual notifications when channel has no eligible manager"
    );

    let notices: Vec<(String, String)> = sqlx::query_as(
        "SELECT COALESCE(body, ''), props::text \
           FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(HANDOFF_NOTICE_PROPS_KIND)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        notices.len(),
        1,
        "exactly one fallback system line in the channel"
    );
    assert_eq!(notices[0].0, HANDOFF_NO_ADMIN_CHANNEL_NOTICE);
    assert!(!notices[0].0.contains(secret_title_1) && !notices[0].0.contains(secret_title_2));
    assert!(!notices[0].1.contains(secret_title_1) && !notices[0].1.contains(secret_title_2));

    let pending: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND status = 'pending'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(pending, 2, "both pending handoffs are preserved");
}

// ---------------------------------------------------------------------------
// Acceptance #5: R71 channel admin reassignment + all refusals + zero auto-assign/close
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn manual_reassignment_r71_rules_and_refusals_with_zero_auto_assign() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a5").await;
    let outside_owner = seed_human(&su, ws, "owner", "Outside Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let peer = seed_human(&su, ws, "member", "Active Peer").await;
    let guest = seed_human(&su, ws, "guest", "Workspace Guest").await;
    let outsider = seed_human(&su, ws, "member", "Channel Outsider").await;
    let agent = seed_agent(&su, ws, outside_owner.id).await;

    // Channel A has NO workspace admin — only channel admin, leaver, peer, guest, and agent.
    let ch_a = seed_channel(&su, ws, "private", "team-a", ch_admin.id).await;
    let ch_b = seed_channel(&su, ws, "private", "team-b", outside_owner.id).await;
    join_with_role(&su, ws, ch_a, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch_a, leaver.id, "member").await;
    join_with_role(&su, ws, ch_a, peer.id, "member").await;
    join_with_role(&su, ws, ch_a, guest.id, "member").await;
    join_with_role(&su, ws, ch_a, agent, "member").await;

    // Channel B: ch_admin is NOT in Channel B; leaver also has an open item there.
    join_with_role(&su, ws, ch_b, outside_owner.id, "owner").await;
    join_with_role(&su, ws, ch_b, leaver.id, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let peer_jwt = login(&http, &base, ws, &peer).await;

    let (handoff_item_id, handoff_num) =
        create_item(&http, &base, ws, &leaver_jwt, ch_a, "Pending Handoff Item").await;
    let (_, other_channel_num) =
        create_item(&http, &base, ws, &leaver_jwt, ch_b, "Other Channel Item").await;
    let (_, peer_non_handoff_num) =
        create_item(&http, &base, ws, &peer_jwt, ch_a, "Peer Active Item").await;

    // Leaver departs workspace.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Before a person acts: 0 auto-assignment, 0 auto-close.
    let (state, assignee): (String, Uuid) = sqlx::query_as(
        "SELECT state, assignee_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(handoff_item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        state, "open",
        "item must remain open before manual reassignment"
    );
    assert_eq!(
        assignee, leaver.id,
        "0 auto-assignment before a human chooses"
    );

    // Refusal 1: other channel's item -> 404.
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{other_channel_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(status, 404, "other channel item refused");

    // Refusal 2: another person's open item that is NOT in pending handoff -> 403.
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{peer_non_handoff_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": ch_admin.id })),
    )
    .await;
    assert_eq!(
        status, 403,
        "non-handoff peer item refused for channel admin (R61)"
    );

    // Refusal 3: close (done and cancelled) by channel admin on pending handoff item -> 403.
    for target_state in ["done", "cancelled"] {
        let (status, _) = call(
            &http,
            Method::POST,
            &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/close"),
            &ch_admin_jwt,
            Some(&json!({ "state": target_state })),
        )
        .await;
        assert_eq!(
            status, 403,
            "channel admin close ({target_state}) must stay refused (R61/R71)"
        );
    }

    // Refusal 4 & 5: agent, guest, and outsider as new assignee -> 400.
    for bad_target in [agent, guest.id, outsider.id] {
        let (status, _) = call(
            &http,
            Method::PUT,
            &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/assignee"),
            &ch_admin_jwt,
            Some(&json!({ "memberId": bad_target })),
        )
        .await;
        assert_eq!(status, 400, "ineligible target {bad_target} refused");
    }

    // Positive control (R71): channel admin (with no workspace admin in channel) reassigns to peer.
    let (status, body) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        status, 200,
        "R71 channel admin reassignment succeeds: {body}"
    );
    assert_eq!(body["workItem"]["assigneeMemberId"], peer.id.to_string());
    assert!(body["workItem"].get("pendingHandoff").is_none());

    // After reassignment closes the handoff, channel admin can no longer reassign the item.
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{handoff_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": ch_admin.id })),
    )
    .await;
    assert_eq!(
        status, 403,
        "once handoff is closed, channel admin loses R71 authority"
    );

    // R62 check: receiving a handoff notification alone never grants reassignment authority
    // if the recipient is later demoted from channel admin to plain member.
    let leaver2 = seed_human(&su, ws, "member", "Leaver Two").await;
    let demoted_admin = seed_human(&su, ws, "member", "Demoted Channel Admin").await;
    join_with_role(&su, ws, ch_a, leaver2.id, "member").await;
    join_with_role(&su, ws, ch_a, demoted_admin.id, "admin").await;
    let leaver2_jwt = login(&http, &base, ws, &leaver2).await;
    let demoted_admin_jwt = login(&http, &base, ws, &demoted_admin).await;
    let (_, num2) = create_item(
        &http,
        &base,
        ws,
        &leaver2_jwt,
        ch_a,
        "Demoted Admin Check Item",
    )
    .await;
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver2_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    // Demote demoted_admin to plain member in ch_a after they received the notification.
    sqlx::query(
        "UPDATE membership SET role = 'member' \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch_a)
    .bind(demoted_admin.id)
    .execute(&su)
    .await
    .unwrap();
    let (status, notif_body) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &demoted_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let notif_rows = notif_body["notifications"].as_array().unwrap();
    let matching = notif_rows
        .iter()
        .find(|n| n["workItemNumber"] == num2)
        .expect("notification still visible while still a channel member");
    assert_eq!(
        matching["canReassign"], false,
        "R62: notification alone does not grant authority"
    );
    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{num2}/assignee"),
        &demoted_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        status, 403,
        "R62: demoted channel admin cannot reassign despite prior notification"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #6: losing home-channel membership before reassignment hides title & blocks write
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn losing_home_channel_membership_before_reassignment_hides_title_and_refuses_write() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a6").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let peer = seed_human(&su, ws, "member", "Peer").await;

    let ch = seed_channel(&su, ws, "private", "revoke-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, peer.id, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let secret_title = "Private Membership Loss Title";
    let (item_id, item_num) = create_item(&http, &base, ws, &leaver_jwt, ch, secret_title).await;

    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Before losing membership: channel admin sees the notification and title.
    let (status, before_raw) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        &ch_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert!(before_raw.contains(secret_title));

    // Channel admin leaves the home channel right before attempting reassignment.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me"),
        &ch_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Reading notifications, handoffs, and the item itself exposes 0 bytes of title.
    for path in [
        format!("{base}/v1/workspaces/{ws}/work-item-handoffs/notifications"),
        format!("{base}/v1/workspaces/{ws}/work-item-handoffs"),
    ] {
        let (status, raw) = call_bytes(&http, Method::GET, &path, &ch_admin_jwt, None).await;
        assert_eq!(status, 200);
        assert!(
            !raw.contains(secret_title),
            "{path} must not leak title after channel leave"
        );
    }
    let (status, get_raw) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_num}"),
        &ch_admin_jwt,
        None,
    )
    .await;
    assert_eq!(status, 404);
    assert!(!get_raw.contains(secret_title));

    let (status, _) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": peer.id })),
    )
    .await;
    assert_eq!(
        status, 404,
        "reassignment refused after losing channel membership"
    );

    let assignee: Uuid = sqlx::query_scalar(
        "SELECT assignee_member_id FROM work_item WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(assignee, leaver.id, "assignee unchanged");
}

// ---------------------------------------------------------------------------
// Acceptance #7: held question sends 0 before handoff, 1 to new assignee with deadline from send
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn held_question_sends_zero_before_handoff_and_once_to_new_assignee_with_fresh_deadline() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a7").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let leaver = seed_human(&su, ws, "member", "Leaver").await;
    let next_assignee = seed_human(&su, ws, "member", "Next Assignee").await;
    let agent = seed_agent(&su, ws, owner.id).await;

    let ch = seed_channel(&su, ws, "private", "question-room", owner.id).await;
    join_with_role(&su, ws, ch, ch_admin.id, "admin").await;
    join_with_role(&su, ws, ch, leaver.id, "member").await;
    join_with_role(&su, ws, ch, next_assignee.id, "member").await;
    join_with_role(&su, ws, ch, agent, "member").await;

    let ch_admin_jwt = login(&http, &base, ws, &ch_admin).await;
    let leaver_jwt = login(&http, &base, ws, &leaver).await;
    let next_jwt = login(&http, &base, ws, &next_assignee).await;
    let (item_id, item_num) = create_item(&http, &base, ws, &leaver_jwt, ch, "Question Item").await;

    // Seed a linked agent run on the work item.
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, work_item_id, status) \
         VALUES ($1, $2, $3, $4, $5, 'running')",
    )
    .bind(run_id)
    .bind(ws)
    .bind(agent)
    .bind(ch)
    .bind(item_id)
    .execute(&su)
    .await
    .expect("seed run");

    // Leaver leaves workspace -> pending handoff created.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/members/me"),
        &leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Submit a new E6 question card while handoff is pending: MUST be held (0 sent).
    let held = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            submit_work_item_question_in_tx(
                conn,
                ws,
                NewWorkItemQuestion {
                    work_item_id: item_id,
                    run_id,
                    requested_by: agent,
                    question_text: "배포 일정을 오늘로 잡을까요?".to_string(),
                    extra_payload: json!({ "options": ["오늘", "내일"] }),
                    response_ttl_seconds: DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
                    idempotency_key: "q-deploy-schedule-1".to_string(),
                },
            )
            .await
        })
    })
    .await
    .expect("submit question tx")
    .expect("submit question ok");

    let held_id = match held {
        WorkItemQuestionSubmission::Held {
            held_question_id,
            deduped,
            ..
        } => {
            assert!(!deduped);
            held_question_id
        }
        other => panic!("expected Held while handoff pending, got {other:?}"),
    };

    // Before handoff completes: 0 approval rows, 0 approval_request messages.
    let approvals_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1 AND run_id = $2")
            .bind(ws)
            .bind(run_id)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(approvals_before, 0, "0 question cards sent before handoff");

    // Record held created_at and let 2 seconds elapse so we can prove expires_at is counted from
    // send time (`sent_at`), not from when the question was held (`created_at`, which is immutable).
    let held_created_at: DateTime<Utc> = sqlx::query_scalar(
        "SELECT created_at FROM work_item_held_question WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(held_id)
    .fetch_one(&su)
    .await
    .unwrap();
    tokio::time::sleep(std::time::Duration::from_secs(2)).await;

    // Reassign to next_assignee -> closes handoff and sends held question exactly once.
    let (status, body) = call(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{ws}/work-items/{item_num}/assignee"),
        &ch_admin_jwt,
        Some(&json!({ "memberId": next_assignee.id })),
    )
    .await;
    assert_eq!(status, 200, "reassignment releases held question: {body}");

    let approvals_after: Vec<(Uuid, String, Value, DateTime<Utc>)> = sqlx::query_as(
        "SELECT id, action_type, payload, expires_at \
           FROM approval \
          WHERE workspace_id = $1 AND run_id = $2",
    )
    .bind(ws)
    .bind(run_id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(
        approvals_after.len(),
        1,
        "exactly 1 question card sent after handoff"
    );
    let (approval_id, action_type, payload, expires_at) = &approvals_after[0];
    assert_eq!(action_type, "question");
    assert_eq!(
        momo_agent::pinned_target_member(payload),
        Some(next_assignee.id),
        "question card is addressed to the new assignee"
    );

    let (q_status, q_sent_at, q_expires_at): (String, DateTime<Utc>, DateTime<Utc>) =
        sqlx::query_as(
            "SELECT status, sent_at, expires_at \
               FROM work_item_held_question \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(held_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(q_status, "sent");
    assert_eq!(q_expires_at, *expires_at);
    assert!(
        q_sent_at >= held_created_at + ChronoDuration::milliseconds(1500),
        "sent_at must be strictly later than held created_at"
    );
    // Deadline starts at send time, not at held creation time.
    let from_send = (q_expires_at - q_sent_at).num_seconds();
    assert!(
        (from_send - i64::from(DEFAULT_QUESTION_RESPONSE_TTL_SECONDS)).abs() <= 1,
        "expires_at must be sent_at + ttl, got {from_send}s"
    );
    assert!(
        q_expires_at
            >= held_created_at
                + ChronoDuration::seconds(i64::from(DEFAULT_QUESTION_RESPONSE_TTL_SECONDS))
                + ChronoDuration::milliseconds(1500),
        "expires_at must not be counted from held created_at"
    );

    // Another member (even channel admin) cannot approve or reject the new assignee's question
    // card; the designated new assignee can.
    for approve in [true, false] {
        let (status, _) = call(
            &http,
            Method::POST,
            &format!("{base}/v1/workspaces/{ws}/approvals/{approval_id}/decision"),
            &ch_admin_jwt,
            Some(&json!({
                "approvalId": approval_id,
                "approve": approve,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await;
        assert_eq!(
            status, 403,
            "non-recipient cannot answer the question card (approve={approve})"
        );
    }

    let (status, body) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/approvals/{approval_id}/decision"),
        &next_jwt,
        Some(&json!({
            "approvalId": approval_id,
            "approve": true,
            "clientDecisionId": Uuid::new_v4(),
        })),
    )
    .await;
    assert_eq!(
        status, 200,
        "designated new assignee can answer the question card: {body}"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #8: channel leave, suspend, guest demotion => 0 handoffs
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn channel_leave_suspend_and_guest_demotion_create_zero_handoffs() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool, true).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a8").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch_leaver = seed_human(&su, ws, "member", "Channel Leaver").await;
    let suspended = seed_human(&su, ws, "member", "Suspended").await;
    let demoted = seed_human(&su, ws, "member", "Demoted").await;

    let ch = seed_channel(&su, ws, "private", "non-trigger-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, ch_leaver.id, "member").await;
    join_with_role(&su, ws, ch, suspended.id, "member").await;
    join_with_role(&su, ws, ch, demoted.id, "member").await;

    let owner_jwt = login(&http, &base, ws, &owner).await;
    let ch_leaver_jwt = login(&http, &base, ws, &ch_leaver).await;
    let suspended_jwt = login(&http, &base, ws, &suspended).await;
    let demoted_jwt = login(&http, &base, ws, &demoted).await;

    create_item(&http, &base, ws, &ch_leaver_jwt, ch, "Channel Leave Item").await;
    create_item(&http, &base, ws, &suspended_jwt, ch, "Suspend Item").await;
    create_item(&http, &base, ws, &demoted_jwt, ch, "Guest Demotion Item").await;

    // 1. Channel leave only.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me"),
        &ch_leaver_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // 2. Suspend.
    let (status, _) = call(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/members/{}/suspend", suspended.id),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // 3. Demote to guest.
    let (status, _) = call(
        &http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{ws}/members/{}/role", demoted.id),
        &owner_jwt,
        Some(&json!({ "role": "guest" })),
    )
    .await;
    assert_eq!(status, 200);

    let handoffs: i64 =
        sqlx::query_scalar("SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(
        handoffs, 0,
        "channel leave, suspend, and guest demotion must create 0 handoffs"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #9: switch off dispatches 0, preserves prior handoffs, re-enable dedupes by departure_id
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn switch_off_dispatches_zero_preserves_existing_and_reenable_dedupes_by_departure_id() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;

    let base_on = spawn_server(app_pool.clone(), true).await;
    let base_off = spawn_server(app_pool.clone(), false).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "a9").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let leaver_before_off = seed_human(&su, ws, "member", "Leaver On").await;
    let leaver_while_off = seed_human(&su, ws, "member", "Leaver Off").await;

    let ch = seed_channel(&su, ws, "private", "switch-room", owner.id).await;
    join_with_role(&su, ws, ch, owner.id, "owner").await;
    join_with_role(&su, ws, ch, leaver_before_off.id, "member").await;
    join_with_role(&su, ws, ch, leaver_while_off.id, "member").await;

    let owner_jwt_off = login(&http, &base_off, ws, &owner).await;
    let leaver_on_jwt = login(&http, &base_on, ws, &leaver_before_off).await;
    let leaver_off_jwt = login(&http, &base_off, ws, &leaver_while_off).await;

    let (item_on, _) =
        create_item(&http, &base_on, ws, &leaver_on_jwt, ch, "Item Before Off").await;
    let (item_off, _) =
        create_item(&http, &base_off, ws, &leaver_off_jwt, ch, "Item While Off").await;

    // 1. Switch ON: leaver_before_off leaves -> 1 handoff, 1 notification.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base_on}/v1/workspaces/{ws}/members/me"),
        &leaver_on_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    let departure_id_on: Uuid = sqlx::query_scalar(
        "SELECT departure_id FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_on)
    .fetch_one(&su)
    .await
    .unwrap();

    // 2. Switch OFF: leaver_while_off leaves -> 0 new handoffs, 0 new notifications.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base_off}/v1/workspaces/{ws}/members/me"),
        &leaver_off_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    let off_handoffs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_handoff WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws)
    .bind(item_off)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(off_handoffs, 0, "switch off must dispatch 0 new handoffs");

    // Pre-existing handoff remains readable while switch is OFF.
    let (status, body) = call(
        &http,
        Method::GET,
        &format!("{base_off}/v1/workspaces/{ws}/work-item-handoffs"),
        &owner_jwt_off,
        None,
    )
    .await;
    assert_eq!(status, 200);
    let rows = body["handoffs"].as_array().unwrap();
    assert_eq!(rows.len(), 1);
    assert_eq!(rows[0]["workItemId"], item_on.to_string());

    // 3. Re-enable switch and replay the same departure_id -> 0 duplicate handoffs or notifications.
    let replay = with_tenant_tx(&app_pool, ws, move |conn| {
        Box::pin(async move {
            record_departure_handoffs_in_tx(
                conn,
                ws,
                leaver_before_off.id,
                departure_id_on,
                DepartureKind::WorkspaceLeft,
                true,
            )
            .await
        })
    })
    .await
    .expect("replay tx");
    assert_eq!(replay.handoffs_created, 0);
    assert_eq!(replay.notifications_created, 0);
    assert_eq!(replay.fallback_notices_posted, 0);
}

// ---------------------------------------------------------------------------
// Acceptance #10: two workspaces isolate handoffs, notifications, and RLS FORCE
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires isolated Postgres with work_item_handoff migration and bootstrap_roles.sql"]
async fn two_workspaces_isolate_handoffs_notifications_and_rls_force() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app_pool = momo_app_pool().await;
    let base = spawn_server(app_pool.clone(), true).await;
    let http = reqwest::Client::new();

    // Verify RLS ENABLE + FORCE on all three new tables.
    for table in [
        "work_item_handoff",
        "work_item_handoff_notification",
        "work_item_held_question",
    ] {
        let (rls, force): (bool, bool) = sqlx::query_as(
            "SELECT relrowsecurity, relforcerowsecurity \
               FROM pg_class \
              WHERE relnamespace = 'public'::regnamespace AND relname = $1",
        )
        .bind(table)
        .fetch_one(&su)
        .await
        .unwrap_or_else(|e| panic!("pg_class {table}: {e}"));
        assert!(rls && force, "{table} must have RLS ENABLE and FORCE");
    }

    let ws_a = seed_workspace(&su, "a10-a").await;
    let ws_b = seed_workspace(&su, "a10-b").await;

    let owner_a = seed_human(&su, ws_a, "owner", "Owner A").await;
    let leaver_a = seed_human(&su, ws_a, "member", "Leaver A").await;
    let owner_b = seed_human(&su, ws_b, "owner", "Owner B").await;

    let ch_a = seed_channel(&su, ws_a, "private", "ws-a-room", owner_a.id).await;
    let ch_b = seed_channel(&su, ws_b, "private", "ws-b-room", owner_b.id).await;
    join_with_role(&su, ws_a, ch_a, owner_a.id, "owner").await;
    join_with_role(&su, ws_a, ch_a, leaver_a.id, "member").await;
    join_with_role(&su, ws_b, ch_b, owner_b.id, "owner").await;

    let leaver_a_jwt = login(&http, &base, ws_a, &leaver_a).await;
    let owner_b_jwt = login(&http, &base, ws_b, &owner_b).await;

    create_item(&http, &base, ws_a, &leaver_a_jwt, ch_a, "Workspace A Item").await;

    // Departure in Workspace A.
    let (status, _) = call(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws_a}/members/me"),
        &leaver_a_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);

    // Workspace B sees 0 handoffs and 0 notifications in both DB (under RLS) and HTTP.
    let (b_handoffs_rls, b_notifs_rls): (i64, i64) = with_tenant_tx(&app_pool, ws_b, |conn| {
        Box::pin(async move {
            let h: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_handoff")
                .fetch_one(&mut *conn)
                .await?;
            let n: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_handoff_notification")
                .fetch_one(&mut *conn)
                .await?;
            Ok((h, n))
        })
    })
    .await
    .expect("tenant tx B");
    assert_eq!(
        b_handoffs_rls, 0,
        "Workspace A departure leaves 0 handoffs in Workspace B"
    );
    assert_eq!(
        b_notifs_rls, 0,
        "Workspace A departure leaves 0 notifications in Workspace B"
    );

    let (status, body_b) = call(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_b}/work-item-handoffs"),
        &owner_b_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(body_b["handoffs"].as_array().unwrap().len(), 0);

    // Role privilege lockdown check: momo_app holds SELECT/INSERT/UPDATE only (no DELETE),
    // and BYPASSRLS roles hold nothing on all three tables.
    for table in [
        "work_item_handoff",
        "work_item_handoff_notification",
        "work_item_held_question",
    ] {
        for (role, expected_read_write) in [
            ("momo_app", true),
            ("momo_relay", false),
            ("momo_worker", false),
            ("momo_notifier", false),
        ] {
            let role_exists: bool =
                sqlx::query_scalar("SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1)")
                    .bind(role)
                    .fetch_one(&su)
                    .await
                    .unwrap();
            if !role_exists {
                continue;
            }
            for priv_name in ["SELECT", "INSERT", "UPDATE"] {
                let held: bool = sqlx::query_scalar("SELECT has_table_privilege($1, $2, $3)")
                    .bind(role)
                    .bind(format!("public.{table}"))
                    .bind(priv_name)
                    .fetch_one(&su)
                    .await
                    .unwrap();
                assert_eq!(held, expected_read_write, "{role} {priv_name} on {table}");
            }
            let can_delete: bool =
                sqlx::query_scalar("SELECT has_table_privilege($1, $2, 'DELETE')")
                    .bind(role)
                    .bind(format!("public.{table}"))
                    .fetch_one(&su)
                    .await
                    .unwrap();
            assert!(!can_delete, "{role} must never hold DELETE on {table}");
        }
    }

    // Cross-tenant INSERT under Workspace B's GUC targeting Workspace A fails via RLS FORCE.
    let a_item_id: Uuid =
        sqlx::query_scalar("SELECT id FROM work_item WHERE workspace_id = $1 LIMIT 1")
            .bind(ws_a)
            .fetch_one(&su)
            .await
            .unwrap();
    let cross_insert = with_tenant_tx(&app_pool, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO work_item_handoff \
                   (workspace_id, work_item_id, home_channel_id, departed_member_id, \
                    departure_id, departure_kind) \
                 VALUES ($1, $2, $3, $4, $5, 'workspace_left')",
            )
            .bind(ws_a)
            .bind(a_item_id)
            .bind(ch_a)
            .bind(leaver_a.id)
            .bind(Uuid::new_v4())
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    assert!(
        cross_insert.is_err(),
        "RLS FORCE must refuse inserting a Workspace A handoff under Workspace B's GUC"
    );
}
