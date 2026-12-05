//! #6070 (ADR-0222 원장-2) — work item progress log, D3 run-ledger merge, thin realtime frame,
//! and R1 retry line on the real router against a `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_work_item_event_tables_are_rls_forced_and_check_origin` | Acceptance #1: RLS FORCE + tenant isolation; empty/blank/unknown/NULL `origin` refused (0 rows); D3 CHECKs (`prompt`, `thought`, `elicitation`/`response`/`error`, `external`); immutability on UPDATE; 200-row rolling trim keeps non-intermediate/non-agent rows; role lockdown | drop `work_item_event_origin_ck`, `FORCE ROW LEVEL SECURITY`, `work_item_event_02_guard`, or `work_item_event_trim` |
//! | `an_agent_bearer_cannot_write_server_external_or_human_origin` | Acceptance #2: authorized agent bearer attempting `origin` = `server`/`external`/`human` (3 tries) + `kind=prompt` + `actorMemberId` are all refused (0 forged rows); same agent writes valid `agent` row (doer and live lease holder positive controls); unauthorized agent in room is 403, outside room is 404; `GET .../events` is 403 | drop `deny_unknown_fields`, drop `prompt` check, or drop doer/lease check |
//! | `merged_read_returns_n_plus_m_events_in_chronological_order_across_pages` | Acceptance #3 & #5: N `work_item_event` + M non-`plan` `agent_run_event` rows (including same-microsecond ties across page boundaries) read as N + M chronological rows across `limit=1,2,3,50` with 0 missing / 0 duplicate; every value has closed `origin`; `plan` lands in `subworkPlans` (`origin=agent`); cursor hides raw seq and refuses other work item; hidden-room approval redacted | break tuple pagination `(created_at, source_rank, source_id, source_seq)`, omit D3 mapping arm, or drop approval redaction |
//! | `an_invisible_work_item_refuses_events_like_an_unknown_number` | Acceptance #4: hidden item (for member and non-member admin), left channel, archived channel, unknown `#999` and workspace B's number all answer identical 404 bytes for `GET` and `POST .../events` as 원장 1 `GET /work-items/999`; dev token (403) and signed host (401) refused at their doors | drop `VISIBLE_ITEM` leg |
//! | `writing_a_work_item_event_emits_a_thin_realtime_frame_in_the_same_tx` | thin `work_item.event` outbox broadcast on home channel carries ids/kind/origin/is_intermediate only (0 body text, 0 payload seq); rapid intermediate burst rate-limited to 1 frame per 2 s | drop `emit_work_item_event_frame_in_tx` or 2 s rate limit |
//! | `retry_lines_record_server_verified_changes_and_r1_counts` | R1 `record_subwork_retry_in_tx`: `origin=server`, server-verified `changed` (`agent`/`harness` only, never `model`), `reportedModel.origin=agent`, waitable transient exclusion (`counted=false`), auto cap 3, orchestrator cap 6, human reset, v1 non-blocking | count waitable reason, put `model` into `changed`, or skip human reset |
//! | `ref_message_respects_dm_leave_floor_and_deletion` | ADR-0177 D17: `refMessageId` on `POST .../events` refuses below-floor and deleted messages with the exact same 400 bytes as an unknown id; `GET .../events` clears `refMessageId` for below-floor and deleted messages while keeping visible refs for the counterpart and post-leave messages | drop `LEFT JOIN message` or `deleted_at IS NULL` in `work_item_events.rs` |
//!
//! `#[ignore]` — needs a real Postgres with the #6070 migration applied (superuser `DATABASE_URL`):
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:28670/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test work_item_event_pg -- --ignored --test-threads=1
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
use momo_db::PgPool;
use momo_server::routes::work_item_events::{
    record_subwork_retry_in_tx, RecordSubworkRetryInput, RetryTrigger,
};
use momo_server::{build_app, AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "work-item-event-pg-signing-secret";
const TEST_PASSWORD: &str = "work-item-event-pg-password";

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
        .max_connections(8)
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

struct Human {
    id: Uuid,
    email: String,
}

async fn seed_human(su: &PgPool, workspace: Uuid, role: &str, display_name: &str) -> Human {
    let id = Uuid::new_v4();
    let email = format!("{id}@example.test");
    let handle = format!("h{}", &id.simple().to_string()[..10]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(id)
    .bind(workspace)
    .bind(display_name)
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

async fn seed_agent(
    su: &PgPool,
    workspace: Uuid,
    owner: Uuid,
    subscription_harness: Option<&str>,
) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind("작업 도우미")
    .bind(&handle)
    .execute(su)
    .await
    .expect("seed agent member");
    let invocation_scope = if subscription_harness.is_some() {
        "owner_only"
    } else {
        "workspace"
    };
    sqlx::query(
        "INSERT INTO agent \
           (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
            owner_human_id, invocation_scope, subscription_harness) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 4, 50, $3, $4, $5)",
    )
    .bind(agent)
    .bind(workspace)
    .bind(owner)
    .bind(invocation_scope)
    .bind(subscription_harness)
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
    .expect("seed agent membership");
    agent
}

async fn insert_channel(
    su: &PgPool,
    workspace: Uuid,
    kind: &str,
    name: Option<&str>,
    archived: bool,
    creator: Uuid,
) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = if kind == "dm" {
        Some(format!("k-{id}"))
    } else {
        None
    };
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by, archived_at) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6, CASE WHEN $7 THEN now() ELSE NULL END)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(dm_key)
    .bind(creator)
    .bind(archived)
    .execute(su)
    .await
    .expect("insert channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed channel_seq");
    id
}

async fn join(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
         VALUES ($1, $2, $3, 'member'::membership_role)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("seed membership");
}

async fn bearer_for_agent(su: &PgPool, workspace: Uuid, agent: Uuid, suffix: char) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}",
        workspace.hyphenated(),
        std::iter::repeat_n(suffix, 43).collect::<String>()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['agent:runs:callback','messages:write','messages:read']::text[], 'work-item-event-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

struct Workspace {
    id: Uuid,
    owner: Human,
    admin: Human,
    member: Human,
    guest: Human,
    agent_a: Uuid,
    agent_b: Uuid,
    agent_c: Uuid,
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Workspace {
    let id = Uuid::new_v4();
    let slug = format!("{hint}-{id}");
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(format!("원장 시험 공간 {hint}"))
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_human(su, id, "owner", "소유자 가").await;
    let admin = seed_human(su, id, "admin", "관리자 나").await;
    let member = seed_human(su, id, "member", "멤버 다").await;
    let guest = seed_human(su, id, "guest", "게스트 라").await;
    let agent_a = seed_agent(su, id, owner.id, Some("claude_code")).await;
    let agent_b = seed_agent(su, id, owner.id, Some("codex")).await;
    let agent_c = seed_agent(su, id, owner.id, None).await;
    Workspace {
        id,
        owner,
        admin,
        member,
        guest,
        agent_a,
        agent_b,
        agent_c,
    }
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
    assert_eq!(response.status(), 200, "seeded human logs in");
    let body: Value = response.json().await.expect("login body");
    body["accessToken"].as_str().unwrap().to_string()
}

async fn start_server(app_pool: PgPool) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

async fn call_json(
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
) -> (StatusCode, Vec<u8>) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        req = req.json(body);
    }
    let resp = req.send().await.expect("http call");
    let status = resp.status();
    let bytes = resp.bytes().await.expect("bytes").to_vec();
    (status, bytes)
}

async fn app_tx(pool: &PgPool, workspace: Uuid) -> sqlx::Transaction<'_, sqlx::Postgres> {
    let mut tx = pool.begin().await.expect("begin momo_app tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(workspace.to_string())
        .execute(&mut *tx)
        .await
        .expect("set app.workspace_id");
    tx
}

async fn create_work_item(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    token: &str,
    home_channel: Uuid,
    title: &str,
) -> (Uuid, i64) {
    let (status, body) = call_json(
        http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-items"),
        token,
        Some(&json!({"title": title, "homeChannelId": home_channel})),
    )
    .await;
    assert_eq!(status, 201, "create work item: {body}");
    let id = Uuid::parse_str(body["workItem"]["id"].as_str().unwrap()).unwrap();
    let number = body["workItem"]["number"].as_i64().unwrap();
    (id, number)
}

#[allow(clippy::too_many_arguments)]
async fn seed_run(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    work_item: Uuid,
    parent_run: Option<Uuid>,
    status: &str,
    error_code: Option<&str>,
) -> Uuid {
    let id = Uuid::new_v4();
    let error = error_code.map(|c| json!({ "code": c }));
    sqlx::query(
        "INSERT INTO agent_run \
           (id, workspace_id, agent_member_id, channel_id, parent_run_id, status, work_item_id, error) \
         VALUES ($1, $2, $3, $4, $5, $6::run_status, $7, $8)",
    )
    .bind(id)
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .bind(parent_run)
    .bind(status)
    .bind(work_item)
    .bind(error)
    .execute(su)
    .await
    .expect("seed agent_run");
    id
}

async fn seed_live_lease(
    su: &PgPool,
    ws: Uuid,
    channel: Uuid,
    agent: Uuid,
    run_id: Uuid,
    live: bool,
) {
    // Matches the gateway claim shape (`momo-outbox/src/gateway.rs`: status='pending',
    // method='gateway', lease_owner=uuidv7()) and `outbox_gateway_lease_shape_ck`
    // (`008_gateway_job_lease.sql`: `lease_expires_at > lease_acquired_at` for both live and
    // expired leases — a lapsed lease has its entire window in the past).
    sqlx::query(
        "INSERT INTO outbox \
           (workspace_id, kind, status, method, payload, partition_key, \
            lease_owner, lease_acquired_at, lease_expires_at) \
         VALUES ($1, 'agent_job', 'pending', 'gateway', $2, $3, \
                 uuidv7(), \
                 CASE WHEN $4 THEN now() ELSE now() - interval '20 minutes' END, \
                 CASE WHEN $4 THEN now() + interval '10 minutes' ELSE now() - interval '10 minutes' END)",
    )
    .bind(ws)
    .bind(json!({
        "agent_member_id": agent.to_string(),
        "run_id": run_id.to_string(),
        "channel_id": channel.to_string(),
    }))
    .bind(agent)
    .bind(live)
    .execute(su)
    .await
    .expect("seed agent_job lease");
}

async fn pg_err_code(res: Result<sqlx::postgres::PgQueryResult, sqlx::Error>) -> Option<String> {
    match res {
        Ok(_) => None,
        Err(sqlx::Error::Database(db)) => db.code().map(|c| c.into_owned()),
        Err(other) => panic!("unexpected non-database error: {other}"),
    }
}

/// Acceptance #1: RLS FORCE + tenant isolation, empty/blank/NULL/unknown `origin` refused by DB
/// CHECK / NOT NULL (0 rows), D3 CHECKs and triggers, immutability on UPDATE, 200-row rolling
/// trim for agent+intermediate only, and role lockdown.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn the_work_item_event_tables_are_rls_forced_and_check_origin() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();

    let a = seed_workspace(&su, "ev-rls-a").await;
    let b = seed_workspace(&su, "ev-rls-b").await;
    let room_a = insert_channel(&su, a.id, "public", Some("work-a"), false, a.owner.id).await;
    let room_b = insert_channel(&su, b.id, "public", Some("work-b"), false, b.owner.id).await;
    join(&su, a.id, room_a, a.owner.id).await;
    join(&su, b.id, room_b, b.owner.id).await;
    let jwt_a = login(&http, &base, a.id, &a.owner).await;
    let jwt_b = login(&http, &base, b.id, &b.owner).await;
    let (item_a, _) = create_work_item(&http, &base, a.id, &jwt_a, room_a, "A 작업").await;
    let (item_b, _) = create_work_item(&http, &base, b.id, &jwt_b, room_b, "B 작업").await;

    // 1. RLS ENABLE + FORCE on both new tables.
    for table in ["work_item_event", "work_item_event_counter"] {
        let (enabled, forced): (bool, bool) = sqlx::query_as(
            "SELECT relrowsecurity, relforcerowsecurity FROM pg_class \
              WHERE relnamespace = 'public'::regnamespace AND relname = $1",
        )
        .bind(table)
        .fetch_one(&su)
        .await
        .expect("pg_class");
        assert!(enabled && forced, "{table} must have RLS ENABLE + FORCE");
    }

    // 2. Empty / blank / unknown / NULL origin refused by CHECK / NOT NULL (0 rows).
    for (label, origin, expected_code) in [
        ("empty", Some(""), "23514"),
        ("spaces", Some("   "), "23514"),
        ("unknown", Some("bot"), "23514"),
        ("null", None, "23502"),
    ] {
        let mut tx = app_tx(&app, a.id).await;
        let res = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id) \
             VALUES ($1, $2, 1, 'action', $3, false, $4)",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(origin)
        .bind(a.owner.id)
        .execute(&mut *tx)
        .await;
        assert_eq!(
            pg_err_code(res).await.as_deref(),
            Some(expected_code),
            "origin={label} must be refused with {expected_code}"
        );
        tx.rollback().await.unwrap();
    }

    // 3. D3 CHECKs & triggers: prompt/thought/non-intermediate/external/human-actor.
    // prompt with agent origin -> 23514
    {
        let mut tx = app_tx(&app, a.id).await;
        let res = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
             VALUES ($1, $2, 1, 'prompt', 'agent', false, $3, '위조')",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(a.agent_a)
        .execute(&mut *tx)
        .await;
        assert_eq!(pg_err_code(res).await.as_deref(), Some("23514"));
        tx.rollback().await.unwrap();
    }
    // origin='human' with agent actor -> 23514 (trigger)
    {
        let mut tx = app_tx(&app, a.id).await;
        let res = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
             VALUES ($1, $2, 1, 'action', 'human', false, $3, '위조')",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(a.agent_a)
        .execute(&mut *tx)
        .await;
        assert_eq!(pg_err_code(res).await.as_deref(), Some("23514"));
        tx.rollback().await.unwrap();
    }
    // thought with non-null body -> 23514
    {
        let mut tx = app_tx(&app, a.id).await;
        let res = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
             VALUES ($1, $2, 1, 'thought', 'agent', true, $3, '생각 저장 금지')",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(a.agent_a)
        .execute(&mut *tx)
        .await;
        assert_eq!(pg_err_code(res).await.as_deref(), Some("23514"));
        tx.rollback().await.unwrap();
    }
    // external without ref_link_id -> 23514
    {
        let mut tx = app_tx(&app, a.id).await;
        let res = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate) \
             VALUES ($1, $2, 1, 'action', 'external', false)",
        )
        .bind(a.id)
        .bind(item_a)
        .execute(&mut *tx)
        .await;
        assert_eq!(pg_err_code(res).await.as_deref(), Some("23514"));
        tx.rollback().await.unwrap();
    }
    // elicitation/response/error with is_intermediate=true -> 23514
    for kind in ["elicitation", "response", "error"] {
        let mut tx = app_tx(&app, a.id).await;
        let res = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id) \
             VALUES ($1, $2, 1, $3, 'agent', true, $4)",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(kind)
        .bind(a.agent_a)
        .execute(&mut *tx)
        .await;
        assert_eq!(
            pg_err_code(res).await.as_deref(),
            Some("23514"),
            "{kind} intermediate=true"
        );
        tx.rollback().await.unwrap();
    }

    let empty_origin_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_event WHERE workspace_id = $1 AND (origin IS NULL OR btrim(origin) = '')",
    )
    .bind(a.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(empty_origin_rows, 0);

    // 4. Tenant isolation: insert into B, read/insert under A's GUC fails.
    {
        let mut tx_b = app_tx(&app, b.id).await;
        sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
             VALUES ($1, $2, 1, 'prompt', 'human', false, $3, 'B 비밀')",
        )
        .bind(b.id)
        .bind(item_b)
        .bind(b.owner.id)
        .execute(&mut *tx_b)
        .await
        .expect("insert into B");
        tx_b.commit().await.unwrap();
    }
    {
        let mut tx_a = app_tx(&app, a.id).await;
        let seen_b: i64 =
            sqlx::query_scalar("SELECT count(*) FROM work_item_event WHERE work_item_id = $1")
                .bind(item_b)
                .fetch_one(&mut *tx_a)
                .await
                .unwrap();
        assert_eq!(seen_b, 0, "A's GUC cannot see B's work_item_event");
        let cross_insert = sqlx::query(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
             VALUES ($1, $2, 1, 'prompt', 'human', false, $3, '침범')",
        )
        .bind(b.id)
        .bind(item_b)
        .bind(b.owner.id)
        .execute(&mut *tx_a)
        .await;
        assert_eq!(pg_err_code(cross_insert).await.as_deref(), Some("42501"));
        tx_a.rollback().await.unwrap();
    }

    // 5. Immutability on UPDATE + DELETE guard + 200-row rolling trim for agent+intermediate only.
    {
        let mut tx = app_tx(&app, a.id).await;
        let durable_seq: i64 = sqlx::query_scalar(
            "INSERT INTO work_item_event \
               (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
             VALUES ($1, $2, 1, 'prompt', 'human', false, $3, '보존되는 줄') RETURNING seq",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(a.owner.id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
        tx.commit().await.unwrap();

        // UPDATE refused (no UPDATE privilege on momo_app = 42501; even superuser hits trigger 23001).
        let upd_su = sqlx::query(
            "UPDATE work_item_event SET body = '변조' WHERE workspace_id = $1 AND work_item_id = $2 AND seq = $3",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(durable_seq)
        .execute(&su)
        .await;
        assert_eq!(pg_err_code(upd_su).await.as_deref(), Some("23001"));

        // Direct DELETE of non-(agent+intermediate) row refused by trigger.
        let mut tx_del = app_tx(&app, a.id).await;
        let del_durable = sqlx::query(
            "DELETE FROM work_item_event WHERE workspace_id = $1 AND work_item_id = $2 AND seq = $3",
        )
        .bind(a.id)
        .bind(item_a)
        .bind(durable_seq)
        .execute(&mut *tx_del)
        .await;
        assert_eq!(pg_err_code(del_durable).await.as_deref(), Some("23001"));
        tx_del.rollback().await.unwrap();

        // Insert 205 agent+intermediate rows and trim -> keeps newest 200 + preserves durable row.
        let mut tx_roll = app_tx(&app, a.id).await;
        for i in 0..205 {
            sqlx::query(
                "INSERT INTO work_item_event \
                   (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body) \
                 VALUES ($1, $2, 1, 'action', 'agent', true, $3, $4)",
            )
            .bind(a.id)
            .bind(item_a)
            .bind(a.agent_a)
            .bind(format!("step-{i}"))
            .execute(&mut *tx_roll)
            .await
            .unwrap();
        }
        let deleted: i32 = sqlx::query_scalar("SELECT work_item_event_trim($1, $2)")
            .bind(a.id)
            .bind(item_a)
            .fetch_one(&mut *tx_roll)
            .await
            .unwrap();
        assert_eq!(deleted, 5);
        tx_roll.commit().await.unwrap();

        let (durable_left, intermediate_left): (i64, i64) = sqlx::query_as(
            "SELECT \
               count(*) FILTER (WHERE origin = 'human' AND NOT is_intermediate), \
               count(*) FILTER (WHERE origin = 'agent' AND is_intermediate) \
             FROM work_item_event WHERE workspace_id = $1 AND work_item_id = $2",
        )
        .bind(a.id)
        .bind(item_a)
        .fetch_one(&su)
        .await
        .unwrap();
        assert_eq!(durable_left, 1);
        assert_eq!(intermediate_left, 200);
    }

    // 6. Role lockdown (`work-item-event-lockdown`): only `momo_app` holds table privileges
    //    (SELECT/INSERT/DELETE on `work_item_event`, SELECT/INSERT/UPDATE on `work_item_event_counter`);
    //    every other runtime role holds none, and `momo_app` UPDATE on `work_item_event` is 42501.
    {
        let drift: Vec<String> = sqlx::query_scalar(
            "SELECT format('%s:%s:%s has=%s', r.rolname, t.tab, p.priv, \
                           has_table_privilege(r.rolname, 'public.' || t.tab, p.priv)) \
               FROM (VALUES ('momo_app'), ('momo_relay'), ('momo_worker'), ('momo_notifier'), \
                            ('momo_platform_admin'), ('momo_helper_read'), ('momo_memory')) AS r(rolname) \
               CROSS JOIN (VALUES ('work_item_event'), ('work_item_event_counter')) AS t(tab) \
               CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), \
                                  ('REFERENCES'), ('TRIGGER')) AS p(priv) \
              WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.rolname) \
                AND has_table_privilege(r.rolname, 'public.' || t.tab, p.priv) IS DISTINCT FROM ( \
                    r.rolname = 'momo_app' AND ( \
                        (t.tab = 'work_item_event' AND p.priv IN ('SELECT', 'INSERT', 'DELETE')) \
                        OR (t.tab = 'work_item_event_counter' AND p.priv IN ('SELECT', 'INSERT', 'UPDATE')) \
                    ) \
                ) \
              ORDER BY 1",
        )
        .fetch_all(&su)
        .await
        .expect("privilege scan");
        assert!(
            drift.is_empty(),
            "privilege drift on work_item_event tables: {drift:?}"
        );
        let mut tx_upd = app_tx(&app, a.id).await;
        let upd_app = sqlx::query(
            "UPDATE work_item_event SET body = '앱변조' WHERE workspace_id = $1 AND work_item_id = $2",
        )
        .bind(a.id)
        .bind(item_a)
        .execute(&mut *tx_upd)
        .await;
        assert_eq!(
            pg_err_code(upd_app).await.as_deref(),
            Some("42501"),
            "momo_app must not hold UPDATE privilege on work_item_event"
        );
        tx_upd.rollback().await.unwrap();
    }
}

/// Acceptance #2: an authorized agent bearer (even when set as doer) cannot write `server`,
/// `external`, or `human` origin rows (all 3 attempts refused, 0 rows); valid `agent` rows work
/// for both doer and live-lease holder; unauthorized agent in room is 403, outside room is 404;
/// `GET .../events` is 403.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn an_agent_bearer_cannot_write_server_external_or_human_origin() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ev-agent").await;
    let room = insert_channel(&su, ws.id, "public", Some("work"), false, ws.owner.id).await;
    join(&su, ws.id, room, ws.owner.id).await;
    join(&su, ws.id, room, ws.agent_a).await;
    join(&su, ws.id, room, ws.agent_b).await;
    // agent_c is NOT in `room` (negative visibility control).

    let owner_jwt = login(&http, &base, ws.id, &ws.owner).await;
    let (item_id, number) =
        create_work_item(&http, &base, ws.id, &owner_jwt, room, "에이전트 출처 시험").await;

    // Make agent_a the work item's doer so it IS authorized to write agent-origin rows.
    sqlx::query("UPDATE work_item SET doer_member_id = $2 WHERE workspace_id = $1 AND id = $3")
        .bind(ws.id)
        .bind(ws.agent_a)
        .bind(item_id)
        .execute(&su)
        .await
        .unwrap();

    let bearer_a = bearer_for_agent(&su, ws.id, ws.agent_a, 'A').await;
    let bearer_b = bearer_for_agent(&su, ws.id, ws.agent_b, 'B').await;
    let bearer_c = bearer_for_agent(&su, ws.id, ws.agent_c, 'C').await;
    let events_url = format!("{base}/v1/workspaces/{}/work-items/{number}/events", ws.id);

    // 1. Acceptance #2: 3 attempts for server / external / human origins -> ALL 3 refused, 0 rows!
    for forged in ["server", "external", "human"] {
        let (status, body) = call_json(
            &http,
            Method::POST,
            &events_url,
            &bearer_a,
            Some(&json!({
                "kind": "action",
                "origin": forged,
                "body": "위조 출처"
            })),
        )
        .await;
        assert_eq!(status, 400, "forged origin={forged}: {body}");
    }
    // Also refuse kind=prompt (403) and actorMemberId spoofing (400).
    let (status, body) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_a,
        Some(&json!({"kind": "prompt", "body": "사람 말 위조"})),
    )
    .await;
    assert_eq!(status, 403, "agent prompt: {body}");

    let (status, body) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_a,
        Some(&json!({"kind": "action", "actorMemberId": ws.owner.id, "body": "행위자 위조"})),
    )
    .await;
    assert_eq!(status, 400, "agent actorMemberId: {body}");

    let non_agent_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_event \
          WHERE workspace_id = $1 AND work_item_id = $2 AND origin IN ('server', 'external', 'human')",
    )
    .bind(ws.id)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(non_agent_rows, 0, "0 forged non-agent rows");

    // 2. Positive control (doer): valid agent action & thought succeed with origin='agent'.
    let (status, created) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_a,
        Some(&json!({"kind": "action", "isIntermediate": true, "body": "코드 분석 중"})),
    )
    .await;
    assert_eq!(status, 201, "doer agent action: {created}");
    assert_eq!(created["event"]["origin"].as_str(), Some("agent"));
    assert_eq!(
        created["event"]["actorMemberId"].as_str(),
        Some(ws.agent_a.to_string().as_str())
    );

    let (status, thought) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_a,
        Some(&json!({"kind": "thought"})),
    )
    .await;
    assert_eq!(status, 201, "doer agent thought: {thought}");
    assert_eq!(thought["event"]["origin"].as_str(), Some("agent"));
    assert_eq!(thought["event"]["isIntermediate"].as_bool(), Some(true));
    assert!(thought["event"].get("body").is_none());

    // 3. agent_b in home channel with NO doer / NO live lease -> 403; expired lease -> 403.
    let (status, body) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_b,
        Some(&json!({"kind": "action", "body": "권한 없음"})),
    )
    .await;
    assert_eq!(status, 403, "non-doer without lease: {body}");

    let run_b = seed_run(&su, ws.id, room, ws.agent_b, item_id, None, "running", None).await;
    seed_live_lease(&su, ws.id, room, ws.agent_b, run_b, false).await;
    let (status, body) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_b,
        Some(&json!({"kind": "action", "runId": run_b, "body": "만료 lease"})),
    )
    .await;
    assert_eq!(status, 403, "expired lease must be 403: {body}");

    // Positive control (live lease holder): granting live lease lets agent_b write origin='agent'.
    seed_live_lease(&su, ws.id, room, ws.agent_b, run_b, true).await;
    let (status, leased) = call_json(
        &http,
        Method::POST,
        &events_url,
        &bearer_b,
        Some(&json!({"kind": "action", "runId": run_b, "body": "활성 lease 보고"})),
    )
    .await;
    assert_eq!(status, 201, "live lease holder: {leased}");
    assert_eq!(leased["event"]["origin"].as_str(), Some("agent"));

    // 4. agent_c outside home channel -> exact same 404 bytes as unknown number.
    let (st_hidden, bytes_hidden) = call_bytes(
        &http,
        Method::POST,
        &events_url,
        &bearer_c,
        Some(&json!({"kind": "action", "body": "숨김 채널"})),
    )
    .await;
    let (st_unknown, bytes_unknown) = call_bytes(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{}/work-items/9999/events", ws.id),
        &bearer_c,
        Some(&json!({"kind": "action", "body": "없는 번호"})),
    )
    .await;
    assert_eq!(st_hidden, 404);
    assert_eq!(st_unknown, 404);
    assert_eq!(bytes_hidden, bytes_unknown);

    // 5. GET .../events is closed to agent bearer at the route table (403).
    let (status, body) = call_json(&http, Method::GET, &events_url, &bearer_a, None).await;
    assert_eq!(status, 403, "agent GET events: {body}");
}

/// Acceptance #3 & #5: N `work_item_event` rows + M non-`plan` `agent_run_event` rows (including
/// same-microsecond ties across page boundaries) read chronologically as exact N + M rows across
/// `limit = 1, 2, 3, 50` (0 missing, 0 duplicate), every row has a valid closed `origin`, `plan`
/// appears only in `subworkPlans` (`origin = agent`), cursor hides raw seq and refuses other work
/// items, and hidden-channel approvals are redacted.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn merged_read_returns_n_plus_m_events_in_chronological_order_across_pages() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ev-merge").await;
    let room = insert_channel(&su, ws.id, "public", Some("merge-room"), false, ws.owner.id).await;
    let secret_room = insert_channel(
        &su,
        ws.id,
        "private",
        Some("secret-room"),
        false,
        ws.owner.id,
    )
    .await;
    join(&su, ws.id, room, ws.owner.id).await;
    join(&su, ws.id, room, ws.member.id).await;
    join(&su, ws.id, room, ws.agent_a).await;
    join(&su, ws.id, secret_room, ws.owner.id).await;
    // Note: ws.member is NOT in secret_room.

    let owner_jwt = login(&http, &base, ws.id, &ws.owner).await;
    let member_jwt = login(&http, &base, ws.id, &ws.member).await;
    let (item_1, num_1) =
        create_work_item(&http, &base, ws.id, &owner_jwt, room, "합쳐 읽기 1").await;
    let (_item_2, num_2) =
        create_work_item(&http, &base, ws.id, &owner_jwt, room, "합쳐 읽기 2").await;

    let run_1 = seed_run(&su, ws.id, room, ws.agent_a, item_1, None, "running", None).await;
    let run_2 = seed_run(
        &su,
        ws.id,
        room,
        ws.agent_a,
        item_1,
        Some(run_1),
        "succeeded",
        None,
    )
    .await;

    // Seed an approval in secret_room (hidden from ws.member) to verify #5007 redaction.
    let hidden_approval = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO approval \
           (id, workspace_id, run_id, channel_id, requested_by, action_type, status, decided_by) \
         VALUES ($1, $2, $3, $4, $5, 'channel.create', 'approved', $6)",
    )
    .bind(hidden_approval)
    .bind(ws.id)
    .bind(run_1)
    .bind(secret_room)
    .bind(ws.agent_a)
    .bind(ws.owner.id)
    .execute(&su)
    .await
    .unwrap();

    // Base timestamp with exact microsecond ties across BOTH tables.
    let t0 = DateTime::<Utc>::from_timestamp(1_730_000_000, 100_000_000).unwrap();
    let t1 = t0 + ChronoDuration::seconds(1);
    let t2 = t0 + ChronoDuration::seconds(2);
    let t3 = t0 + ChronoDuration::seconds(3);
    let t4 = t0 + ChronoDuration::seconds(4);

    // Insert N = 4 work_item_event rows (two sharing exact t1 with run events!).
    let insert_wie = |kind: &'static str,
                      origin: &'static str,
                      intermediate: bool,
                      actor: Uuid,
                      body: Option<&'static str>,
                      at: DateTime<Utc>| {
        let su = su.clone();
        let ws_id = ws.id;
        async move {
            sqlx::query(
                "INSERT INTO work_item_event \
                   (workspace_id, work_item_id, seq, kind, origin, is_intermediate, actor_member_id, body, created_at) \
                 VALUES ($1, $2, 1, $3, $4, $5, $6, $7, $8)",
            )
            .bind(ws_id)
            .bind(item_1)
            .bind(kind)
            .bind(origin)
            .bind(intermediate)
            .bind(actor)
            .bind(body)
            .bind(at)
            .execute(&su)
            .await
            .unwrap();
        }
    };
    insert_wie(
        "prompt",
        "human",
        false,
        ws.owner.id,
        Some("시작해 주세요"),
        t0,
    )
    .await;
    insert_wie("thought", "agent", true, ws.agent_a, None, t1).await;
    insert_wie("action", "agent", true, ws.agent_a, Some("파일 확인"), t1).await;
    insert_wie(
        "response",
        "agent",
        false,
        ws.agent_a,
        Some("정리 완료"),
        t4,
    )
    .await;
    const N: usize = 4;

    // Insert M = 7 non-plan agent_run_event rows + 1 `plan` row (which must NOT count in M).
    // Include exact same-microsecond ties at t1 and t2!
    let mut raw_run_seqs: Vec<i64> = Vec::new();
    let seq_q: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, created_at) \
         VALUES ($1, $2, 'queued', $3) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(t1)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_q);

    let seq_st: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, stage, actor_member_id, created_at) \
         VALUES ($1, $2, 'stage', '테스트 실행', $3, $4) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(ws.agent_a)
    .bind(t1)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_st);

    let seq_tc: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, code, actor_member_id, tool, duration_ms, created_at) \
         VALUES ($1, $2, 'tool_call', 'ok', $3, 'oort_conversation_read', 42, $4) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(ws.agent_a)
    .bind(t2)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_tc);

    let seq_req: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, approval_id, actor_member_id, created_at) \
         VALUES ($1, $2, 'approval_requested', $3, $4, $5) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(hidden_approval)
    .bind(ws.agent_a)
    .bind(t2)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_req);

    let seq_dec: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, code, approval_id, actor_member_id, created_at) \
         VALUES ($1, $2, 'approval_decided', 'approved', $3, $4, $5) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(hidden_approval)
    .bind(ws.owner.id)
    .bind(t3)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_dec);

    let seq_ok: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, created_at) \
         VALUES ($1, $2, 'succeeded', $3) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_2)
    .bind(t3)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_ok);

    let seq_err: i64 = sqlx::query_scalar(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, code, created_at) \
         VALUES ($1, $2, 'failed', 'tool_failed', $3) RETURNING seq",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(t3)
    .fetch_one(&su)
    .await
    .unwrap();
    raw_run_seqs.push(seq_err);
    const M: usize = 7;

    // Also insert a `plan` row (must land in `subworkPlans` with origin='agent', NOT in `events`).
    sqlx::query(
        "INSERT INTO agent_run_event (workspace_id, run_id, kind, actor_member_id, plan, created_at) \
         VALUES ($1, $2, 'plan', $3, $4, $5)",
    )
    .bind(ws.id)
    .bind(run_1)
    .bind(ws.agent_a)
    .bind(json!([{"text": "1단계 점검", "status": "completed"}, {"text": "2단계 검증", "status": "in_progress"}]))
    .bind(t2)
    .execute(&su)
    .await
    .unwrap();

    // Helper: drain all pages at a given `limit` and verify cursor properties.
    let drain_all = |token: String, limit: usize| {
        let http = http.clone();
        let base = base.clone();
        let ws_id = ws.id;
        let raw_seqs = raw_run_seqs.clone();
        async move {
            let mut all = Vec::new();
            let mut cursor: Option<String> = None;
            let mut first_cursor: Option<String> = None;
            let mut plans_seen = Vec::new();
            for _ in 0..30 {
                let url = match &cursor {
                    Some(c) => format!(
                        "{base}/v1/workspaces/{ws_id}/work-items/{num_1}/events?limit={limit}&cursor={c}"
                    ),
                    None => format!(
                        "{base}/v1/workspaces/{ws_id}/work-items/{num_1}/events?limit={limit}"
                    ),
                };
                let (status, body) = call_json(&http, Method::GET, &url, &token, None).await;
                assert_eq!(status, 200, "limit={limit}: {body}");
                let page = body["events"].as_array().unwrap();
                assert!(page.len() <= limit);
                all.extend(page.iter().cloned());
                plans_seen = body["subworkPlans"].as_array().unwrap().clone();
                match body.get("nextCursor").and_then(Value::as_str) {
                    Some(next) => {
                        for seq in &raw_seqs {
                            let s = seq.to_string();
                            if s.len() >= 4 {
                                assert!(
                                    !next.contains(&s),
                                    "sealed cursor must not leak raw agent_run_event.seq"
                                );
                            }
                        }
                        if first_cursor.is_none() {
                            first_cursor = Some(next.to_string());
                        }
                        cursor = Some(next.to_string());
                    }
                    None => break,
                }
            }
            (all, plans_seen, first_cursor)
        }
    };

    let (full_50, plans, _) = drain_all(owner_jwt.clone(), 50).await;
    assert_eq!(full_50.len(), N + M, "merged read must return N + M rows");
    assert_eq!(plans.len(), 1, "plan is returned on subworkPlans");
    assert_eq!(plans[0]["origin"].as_str(), Some("agent"));
    assert_eq!(plans[0]["steps"].as_array().unwrap().len(), 2);

    // Every page size (1, 2, 3) across same-microsecond ties yields the exact same N + M rows.
    let mut cursor_from_item_1 = None;
    for lim in [1usize, 2, 3] {
        let (paged, _, first_c) = drain_all(owner_jwt.clone(), lim).await;
        assert_eq!(
            paged, full_50,
            "limit={lim} must match full_50 with 0 missing and 0 duplicate"
        );
        if cursor_from_item_1.is_none() {
            cursor_from_item_1 = first_c;
        }
    }

    // Reusing item #1's cursor on item #2 is 400 (cursor bound to work_item_id).
    let (status, _) = call_json(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{}/work-items/{num_2}/events?cursor={}",
            ws.id,
            cursor_from_item_1.unwrap()
        ),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 400, "cursor from another work item must be 400");

    // Chronological order + every row carries a closed non-empty `origin` + D3 checks.
    let mut prev_ms = 0i64;
    for ev in &full_50 {
        let ms = ev["createdAtMs"].as_i64().unwrap();
        assert!(ms >= prev_ms, "must be chronological: {ms} < {prev_ms}");
        prev_ms = ms;
        let origin = ev["origin"].as_str().expect("every row has origin");
        assert!(
            matches!(origin, "server" | "agent" | "human" | "external"),
            "unexpected origin: {origin}"
        );
        if ev["source"].as_str() == Some("agent_run") {
            assert!(
                ev.get("seq").is_none(),
                "agent_run row must never expose raw seq"
            );
        }
        if ev["runEventKind"].as_str() == Some("succeeded") {
            assert_eq!(ev["kind"].as_str(), Some("response"));
            assert_eq!(ev["origin"].as_str(), Some("server"));
            assert_eq!(ev["resultOrigin"].as_str(), Some("agent"));
        }
    }

    // Approval redaction for ws.member (who is NOT in secret_room): approval_decided loses
    // refApprovalId/actorMemberId/code and maps to `action` (owner in secret_room sees `prompt`).
    let owner_dec = full_50
        .iter()
        .find(|e| e["runEventKind"].as_str() == Some("approval_decided"))
        .unwrap();
    assert_eq!(owner_dec["kind"].as_str(), Some("prompt"));
    assert_eq!(
        owner_dec["refApprovalId"].as_str(),
        Some(hidden_approval.to_string().as_str())
    );

    let (member_all, _, _) = drain_all(member_jwt, 50).await;
    assert_eq!(member_all.len(), N + M);
    let member_dec = member_all
        .iter()
        .find(|e| e["runEventKind"].as_str() == Some("approval_decided"))
        .unwrap();
    assert_eq!(member_dec["kind"].as_str(), Some("action"));
    assert!(member_dec.get("refApprovalId").is_none());
    assert!(member_dec.get("actorMemberId").is_none());
    assert!(member_dec.get("code").is_none());
}

/// Acceptance #4: an invisible work item (hidden channel, non-member admin, left member, archived
/// channel, unknown number, other workspace's number) refuses GET and POST `/events` with the
/// exact same 404 status and body bytes as 원장 1 `GET /work-items/999`.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn an_invisible_work_item_refuses_events_like_an_unknown_number() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();

    let a = seed_workspace(&su, "ev-vis-a").await;
    let b = seed_workspace(&su, "ev-vis-b").await;
    let hidden_ch = insert_channel(&su, a.id, "private", Some("secret"), false, a.owner.id).await;
    let left_ch = insert_channel(&su, a.id, "public", Some("left-ch"), false, a.owner.id).await;
    let arch_ch = insert_channel(&su, a.id, "public", Some("arch-ch"), false, a.owner.id).await;
    let b_ch = insert_channel(&su, b.id, "public", Some("b-ch"), false, b.owner.id).await;

    join(&su, a.id, hidden_ch, a.owner.id).await;
    join(&su, a.id, left_ch, a.owner.id).await;
    join(&su, a.id, left_ch, a.member.id).await;
    join(&su, a.id, arch_ch, a.owner.id).await;
    join(&su, a.id, arch_ch, a.member.id).await;
    join(&su, b.id, b_ch, b.owner.id).await;

    let owner_a_jwt = login(&http, &base, a.id, &a.owner).await;
    let admin_a_jwt = login(&http, &base, a.id, &a.admin).await;
    let member_a_jwt = login(&http, &base, a.id, &a.member).await;
    let owner_b_jwt = login(&http, &base, b.id, &b.owner).await;

    let (_, num_hidden) =
        create_work_item(&http, &base, a.id, &owner_a_jwt, hidden_ch, "숨김 작업").await;
    let (_, num_left) =
        create_work_item(&http, &base, a.id, &owner_a_jwt, left_ch, "떠난 방 작업").await;
    let (_, num_arch) =
        create_work_item(&http, &base, a.id, &owner_a_jwt, arch_ch, "보관 방 작업").await;
    let (_, num_b) =
        create_work_item(&http, &base, b.id, &owner_b_jwt, b_ch, "다른 공간 작업").await;

    // Member leaves `left_ch`; `arch_ch` is archived.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(a.id)
    .bind(left_ch)
    .bind(a.member.id)
    .execute(&su)
    .await
    .unwrap();
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(a.id)
        .bind(arch_ch)
        .execute(&su)
        .await
        .unwrap();

    // Baseline 404 bytes from 원장 1 (`GET /work-items/999`).
    let (base_st, base_bytes) = call_bytes(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{}/work-items/999", a.id),
        &member_a_jwt,
        None,
    )
    .await;
    assert_eq!(base_st, 404);

    let prompt_body = json!({"kind": "prompt", "body": "읽기 권한 없는 쓰기"});
    for (label, token, number) in [
        ("hidden_member", &member_a_jwt, num_hidden),
        ("hidden_admin", &admin_a_jwt, num_hidden),
        ("left_member", &member_a_jwt, num_left),
        ("archived_member", &member_a_jwt, num_arch),
        ("unknown", &member_a_jwt, 999),
        ("other_ws_number", &member_a_jwt, num_b + 500),
    ] {
        let url = format!("{base}/v1/workspaces/{}/work-items/{number}/events", a.id);
        let (st_get, bytes_get) = call_bytes(&http, Method::GET, &url, token, None).await;
        assert_eq!(st_get, 404, "{label} GET");
        assert_eq!(bytes_get, base_bytes, "{label} GET bytes match 원장 1 404");

        let (st_post, bytes_post) =
            call_bytes(&http, Method::POST, &url, token, Some(&prompt_body)).await;
        assert_eq!(st_post, 404, "{label} POST");
        assert_eq!(
            bytes_post, base_bytes,
            "{label} POST bytes match 원장 1 404"
        );
    }

    // Guest in a visible room can GET events (read-only) but cannot POST events (403).
    let open_ch = insert_channel(&su, a.id, "public", Some("open-ch"), false, a.owner.id).await;
    join(&su, a.id, open_ch, a.owner.id).await;
    join(&su, a.id, open_ch, a.guest.id).await;
    let (_, num_open) =
        create_work_item(&http, &base, a.id, &owner_a_jwt, open_ch, "열린 방 작업").await;
    let guest_jwt = login(&http, &base, a.id, &a.guest).await;
    let open_url = format!("{base}/v1/workspaces/{}/work-items/{num_open}/events", a.id);
    let (st_get, _) = call_json(&http, Method::GET, &open_url, &guest_jwt, None).await;
    assert_eq!(st_get, 200, "guest in home channel may read events");
    let (st_post, _) = call_json(
        &http,
        Method::POST,
        &open_url,
        &guest_jwt,
        Some(&prompt_body),
    )
    .await;
    assert_eq!(st_post, 403, "guest cannot write work item events");
}

/// Thin realtime frame: writing a `work_item_event` puts one thin `work_item.event` broadcast row
/// on `outbox` in the same transaction (no body text, no payload seq); rapid intermediate agent
/// writes within 2 s emit only 1 frame.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn writing_a_work_item_event_emits_a_thin_realtime_frame_in_the_same_tx() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ev-frame").await;
    let room = insert_channel(&su, ws.id, "public", Some("frame-ch"), false, ws.owner.id).await;
    join(&su, ws.id, room, ws.owner.id).await;
    join(&su, ws.id, room, ws.agent_a).await;

    let owner_jwt = login(&http, &base, ws.id, &ws.owner).await;
    let (item_id, number) =
        create_work_item(&http, &base, ws.id, &owner_jwt, room, "실시간 프레임 시험").await;
    sqlx::query("UPDATE work_item SET doer_member_id = $2 WHERE workspace_id = $1 AND id = $3")
        .bind(ws.id)
        .bind(ws.agent_a)
        .bind(item_id)
        .execute(&su)
        .await
        .unwrap();
    let bearer_a = bearer_for_agent(&su, ws.id, ws.agent_a, 'F').await;
    let url = format!("{base}/v1/workspaces/{}/work-items/{number}/events", ws.id);

    // 1. Human prompt -> 1 thin broadcast frame with no secret body text.
    let secret_body = "비밀-카나리아-본문-6070";
    let (st, _) = call_json(
        &http,
        Method::POST,
        &url,
        &owner_jwt,
        Some(&json!({"kind": "prompt", "body": secret_body})),
    )
    .await;
    assert_eq!(st, 201);

    let frames: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'work_item.event' \
          ORDER BY id ASC",
    )
    .bind(ws.id)
    .fetch_all(&su)
    .await
    .unwrap();
    assert_eq!(frames.len(), 1);
    let raw_str = frames[0].to_string();
    assert!(
        !raw_str.contains(secret_body),
        "thin frame must never carry body text"
    );
    let payload = frames[0]["data"]["payload"].as_object().unwrap();
    assert_eq!(payload["kind"].as_str(), Some("prompt"));
    assert_eq!(payload["origin"].as_str(), Some("human"));
    assert_eq!(payload["is_intermediate"].as_bool(), Some(false));
    assert!(!payload.contains_key("seq"));
    assert!(!payload.contains_key("body"));

    // 2. Burst of 3 intermediate agent rows within 2 s -> 3 rows stored, only 1 new frame emitted.
    for i in 0..3 {
        let (st, _) = call_json(
            &http,
            Method::POST,
            &url,
            &bearer_a,
            Some(&json!({"kind": "action", "isIntermediate": true, "body": format!("중간-{i}")})),
        )
        .await;
        assert_eq!(st, 201);
    }
    let frame_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'work_item.event'",
    )
    .bind(ws.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(
        frame_count, 2,
        "1 prompt frame + 1 rate-limited intermediate frame"
    );
    let row_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM work_item_event WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(ws.id)
    .bind(item_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(row_count, 4);
}

/// R1 retry line: server-written `action` (`origin=server`, `code=subwork_retried`), server-verified
/// `changed` (`agent`/`harness` only, never `model`), `reportedModel.origin=agent`, waitable
/// transient exclusions (`counted=false`), auto cap 3, orchestrator cap 6, human reset, and
/// merged-read visibility.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn retry_lines_record_server_verified_changes_and_r1_counts() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ev-r1").await;
    let room = insert_channel(&su, ws.id, "public", Some("r1-ch"), false, ws.owner.id).await;
    join(&su, ws.id, room, ws.owner.id).await;
    join(&su, ws.id, room, ws.agent_a).await;
    join(&su, ws.id, room, ws.agent_b).await;

    let owner_jwt = login(&http, &base, ws.id, &ws.owner).await;
    let (item_id, number) =
        create_work_item(&http, &base, ws.id, &owner_jwt, room, "다시 시키기 시험").await;

    let r0 = seed_run(
        &su,
        ws.id,
        room,
        ws.agent_a,
        item_id,
        None,
        "failed",
        Some("tool_failed"),
    )
    .await;
    let r1 = seed_run(
        &su,
        ws.id,
        room,
        ws.agent_a,
        item_id,
        None,
        "failed",
        Some("rate_limited"),
    )
    .await;
    let r2 = seed_run(
        &su,
        ws.id,
        room,
        ws.agent_a,
        item_id,
        None,
        "failed",
        Some("tool_failed"),
    )
    .await;
    let r3 = seed_run(
        &su,
        ws.id,
        room,
        ws.agent_a,
        item_id,
        None,
        "failed",
        Some("tool_failed"),
    )
    .await;
    let r4 = seed_run(
        &su,
        ws.id,
        room,
        ws.agent_b,
        item_id,
        None,
        "failed",
        Some("tool_failed"),
    )
    .await;
    let r5 = seed_run(&su, ws.id, room, ws.agent_b, item_id, None, "queued", None).await;

    // 1. Auto retry #1 (counted=true, attempt=1, limitExceeded=false)
    let e1 = {
        let mut tx = app_tx(&app, ws.id).await;
        let ev = record_subwork_retry_in_tx(
            &mut tx,
            RecordSubworkRetryInput {
                workspace_id: ws.id,
                work_item_id: item_id,
                previous_run_id: r0,
                new_run_id: r1,
                trigger: RetryTrigger::Auto,
                actor_member_id: None,
                reported_model: None,
            },
        )
        .await
        .unwrap()
        .unwrap();
        tx.commit().await.unwrap();
        ev
    };
    assert_eq!(e1.origin.as_str(), "server");
    assert_eq!(e1.kind.as_str(), "action");
    assert!(!e1.is_intermediate);
    let retry1 = e1.retry.as_ref().unwrap();
    assert!(retry1.counted);
    assert_eq!(retry1.attempt, 1);
    assert!(retry1.changed.is_empty());

    // 2. Auto retry after waitable `rate_limited` -> counted=false, attempt stays 1!
    let e2 = {
        let mut tx = app_tx(&app, ws.id).await;
        let ev = record_subwork_retry_in_tx(
            &mut tx,
            RecordSubworkRetryInput {
                workspace_id: ws.id,
                work_item_id: item_id,
                previous_run_id: r1,
                new_run_id: r2,
                trigger: RetryTrigger::Auto,
                actor_member_id: None,
                reported_model: None,
            },
        )
        .await
        .unwrap()
        .unwrap();
        tx.commit().await.unwrap();
        ev
    };
    let retry2 = e2.retry.as_ref().unwrap();
    assert!(!retry2.counted);
    assert_eq!(retry2.attempt, 1);
    assert_eq!(retry2.transient_reason.as_deref(), Some("rate_limited"));

    // 3. Orchestrator retry switching agent_a(claude_code) -> agent_b(codex) + reportedModel.
    let e3 = {
        let mut tx = app_tx(&app, ws.id).await;
        let ev = record_subwork_retry_in_tx(
            &mut tx,
            RecordSubworkRetryInput {
                workspace_id: ws.id,
                work_item_id: item_id,
                previous_run_id: r3,
                new_run_id: r4,
                trigger: RetryTrigger::Orchestrator,
                actor_member_id: Some(ws.agent_a),
                reported_model: Some("gpt-5.4".into()),
            },
        )
        .await
        .unwrap()
        .unwrap();
        tx.commit().await.unwrap();
        ev
    };
    let retry3 = e3.retry.as_ref().unwrap();
    assert_eq!(
        retry3.changed,
        vec!["agent".to_string(), "harness".to_string()]
    );
    assert_eq!(retry3.attempt, 1);
    assert_eq!(retry3.cap, Some(6));
    assert_eq!(
        retry3.reported_model.as_ref().map(|m| m.origin.as_str()),
        Some("agent")
    );

    // 4. Human retry resets the counters (`countReset = true`).
    let e4 = {
        let mut tx = app_tx(&app, ws.id).await;
        let ev = record_subwork_retry_in_tx(
            &mut tx,
            RecordSubworkRetryInput {
                workspace_id: ws.id,
                work_item_id: item_id,
                previous_run_id: r4,
                new_run_id: r5,
                trigger: RetryTrigger::Human,
                actor_member_id: Some(ws.owner.id),
                reported_model: None,
            },
        )
        .await
        .unwrap()
        .unwrap();
        tx.commit().await.unwrap();
        ev
    };
    let retry4 = e4.retry.as_ref().unwrap();
    assert!(retry4.count_reset);
    assert!(!retry4.counted);

    // Merged read surfaces all 4 server-origin retry events with valid origins.
    let (st, body) = call_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{}/work-items/{number}/events", ws.id),
        &owner_jwt,
        None,
    )
    .await;
    assert_eq!(st, 200);
    let retry_events: Vec<&Value> = body["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["code"].as_str() == Some("subwork_retried"))
        .collect();
    assert_eq!(retry_events.len(), 4);
    for ev in retry_events {
        assert_eq!(ev["origin"].as_str(), Some("server"));
        assert_eq!(ev["kind"].as_str(), Some("action"));
        assert_eq!(ev["isIntermediate"].as_bool(), Some(false));
    }
}

/// ADR-0177 D17: `work_item_event.ref_message_id` holds a message id only, never content.
/// Both the write check (`POST .../events`) and the merged read (`GET .../events`) pass through
/// `message` under the caller's tenant transaction (`momo_app`, `app.requester_member_id` bound),
/// so a message below a 1:1 DM leave floor or a soft-deleted message cannot be referenced or
/// surfaced back to a viewer who may not read it.
#[tokio::test]
#[ignore = "needs a real Postgres with the #6070 migration applied"]
async fn ref_message_respects_dm_leave_floor_and_deletion() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "ref-msg-floor").await;
    let owner_jwt = login(&http, &base, ws.id, &ws.owner).await;
    let member_jwt = login(&http, &base, ws.id, &ws.member).await;

    let dm = insert_channel(&su, ws.id, "dm", None, false, ws.owner.id).await;
    join(&su, ws.id, dm, ws.owner.id).await;
    join(&su, ws.id, dm, ws.member.id).await;

    let (_item_id, number) = create_work_item(&http, &base, ws.id, &owner_jwt, dm, "DM 작업").await;
    let events_url = format!("{base}/v1/workspaces/{}/work-items/{number}/events", ws.id);
    let messages_url = format!("{base}/v1/workspaces/{}/channels/{dm}/messages", ws.id);

    // 1. Send an initial message in the 1:1 DM and reference it from a progress event.
    let (st_send, msg_old) = call_json(
        &http,
        Method::POST,
        &messages_url,
        &member_jwt,
        Some(&json!({ "clientMsgId": Uuid::new_v4(), "body": "이전 메시지" })),
    )
    .await;
    assert_eq!(st_send, 201, "send initial DM message: {msg_old}");
    let m_old_id = msg_old["id"].as_str().expect("message id").to_string();
    let m_old_seq = msg_old["seq"].as_i64().expect("message seq");

    let (st_ev1, ev1) = call_json(
        &http,
        Method::POST,
        &events_url,
        &member_jwt,
        Some(&json!({
            "kind": "prompt",
            "body": "이전 글 참조 1",
            "refMessageId": m_old_id,
        })),
    )
    .await;
    assert_eq!(st_ev1, 201, "append event with visible refMessageId: {ev1}");
    assert_eq!(
        ev1["event"]["refMessageId"].as_str(),
        Some(m_old_id.as_str())
    );

    // Positive control before leaving: owner reads `refMessageId`.
    let (st_pre, pre_body) = call_json(&http, Method::GET, &events_url, &owner_jwt, None).await;
    assert_eq!(st_pre, 200);
    assert_eq!(
        pre_body["events"][0]["refMessageId"].as_str(),
        Some(m_old_id.as_str()),
        "positive control: owner sees refMessageId before leaving"
    );

    // 2. Owner leaves the 1:1 DM (raises history_from_seq past m_old_seq; membership stays active).
    let (st_leave, leave_body) = call_json(
        &http,
        Method::PUT,
        &format!("{base}/v1/workspaces/{}/channels/{dm}/dm-leave", ws.id),
        &owner_jwt,
        Some(&json!({ "seenSeq": m_old_seq })),
    )
    .await;
    assert_eq!(st_leave, 204, "dm-leave: {leave_body}");

    // 3. Write path: referencing a below-floor message matches an unknown UUID byte-for-byte.
    let (st_unknown, bytes_unknown) = call_bytes(
        &http,
        Method::POST,
        &events_url,
        &owner_jwt,
        Some(&json!({
            "kind": "prompt",
            "body": "없는 글 참조",
            "refMessageId": Uuid::new_v4(),
        })),
    )
    .await;
    assert_eq!(st_unknown, 400);

    let (st_below, bytes_below) = call_bytes(
        &http,
        Method::POST,
        &events_url,
        &owner_jwt,
        Some(&json!({
            "kind": "prompt",
            "body": "하한 아래 글 참조",
            "refMessageId": m_old_id,
        })),
    )
    .await;
    assert_eq!(st_below, st_unknown);
    assert_eq!(
        bytes_below, bytes_unknown,
        "below-floor refMessageId must answer the exact same 400 bytes as an unknown id"
    );

    // Positive control: the counterpart who did not leave can still reference m_old.
    let (st_ev2, ev2) = call_json(
        &http,
        Method::POST,
        &events_url,
        &member_jwt,
        Some(&json!({
            "kind": "prompt",
            "body": "이전 글 참조 2",
            "refMessageId": m_old_id,
        })),
    )
    .await;
    assert_eq!(st_ev2, 201, "counterpart still references m_old: {ev2}");

    // 4. Merged read path: below-floor refMessageId is cleared for the leaver, kept for counterpart.
    let (st_leaver_list, leaver_list) =
        call_json(&http, Method::GET, &events_url, &owner_jwt, None).await;
    assert_eq!(st_leaver_list, 200);
    let leaver_events = leaver_list["events"].as_array().unwrap();
    assert_eq!(leaver_events.len(), 2);
    for ev in leaver_events {
        assert!(
            ev.get("refMessageId").is_none(),
            "below-floor refMessageId must be cleared for the leaver: {ev}"
        );
    }

    let (st_other_list, other_list) =
        call_json(&http, Method::GET, &events_url, &member_jwt, None).await;
    assert_eq!(st_other_list, 200);
    let other_events = other_list["events"].as_array().unwrap();
    assert_eq!(other_events.len(), 2);
    for ev in other_events {
        assert_eq!(
            ev["refMessageId"].as_str(),
            Some(m_old_id.as_str()),
            "counterpart still sees refMessageId: {ev}"
        );
    }

    // 5. Post-leave message above the floor is accepted on write and returned on merged read.
    let (st_send2, msg_new) = call_json(
        &http,
        Method::POST,
        &messages_url,
        &member_jwt,
        Some(&json!({ "clientMsgId": Uuid::new_v4(), "body": "나간 뒤 새 메시지" })),
    )
    .await;
    assert_eq!(st_send2, 201, "send post-leave DM message: {msg_new}");
    let m_new_id = msg_new["id"].as_str().expect("new message id").to_string();

    let (st_ev3, ev3) = call_json(
        &http,
        Method::POST,
        &events_url,
        &owner_jwt,
        Some(&json!({
            "kind": "prompt",
            "body": "새 글 참조",
            "refMessageId": m_new_id,
        })),
    )
    .await;
    assert_eq!(
        st_ev3, 201,
        "leaver can reference above-floor message: {ev3}"
    );
    assert_eq!(
        ev3["event"]["refMessageId"].as_str(),
        Some(m_new_id.as_str())
    );

    let (st_after, after_list) = call_json(&http, Method::GET, &events_url, &owner_jwt, None).await;
    assert_eq!(st_after, 200);
    let after_events = after_list["events"].as_array().unwrap();
    assert_eq!(after_events.len(), 3);
    assert!(after_events[0].get("refMessageId").is_none());
    assert!(after_events[1].get("refMessageId").is_none());
    assert_eq!(
        after_events[2]["refMessageId"].as_str(),
        Some(m_new_id.as_str())
    );

    // 6. Soft-deleting m_new refuses new references with the same 400 and clears it on read.
    let (st_del_msg, del_msg_body) = call_json(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{}/messages/{m_new_id}", ws.id),
        &member_jwt,
        None,
    )
    .await;
    assert_eq!(st_del_msg, 200, "delete message: {del_msg_body}");

    let (st_ref_del, bytes_ref_del) = call_bytes(
        &http,
        Method::POST,
        &events_url,
        &member_jwt,
        Some(&json!({
            "kind": "prompt",
            "body": "삭제된 글 참조",
            "refMessageId": m_new_id,
        })),
    )
    .await;
    assert_eq!(st_ref_del, st_unknown);
    assert_eq!(
        bytes_ref_del, bytes_unknown,
        "deleted refMessageId must answer the exact same 400 bytes as an unknown id"
    );

    for jwt in [&owner_jwt, &member_jwt] {
        let (st, list) = call_json(&http, Method::GET, &events_url, jwt, None).await;
        assert_eq!(st, 200);
        let events = list["events"].as_array().unwrap();
        assert_eq!(events.len(), 3);
        assert!(
            events[2].get("refMessageId").is_none(),
            "deleted message refMessageId must be cleared on merged read: {}",
            events[2]
        );
    }
}
