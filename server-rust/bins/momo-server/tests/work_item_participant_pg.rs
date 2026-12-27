//! #7263 (ADR-0222 증보 2026-12-14 H2 · H10) — 함께하는 사람 · 에이전트 on the real router against a
//! `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_participant_table_is_rls_forced_and_only_people_add` | FORCE flag; another workspace's rows invisible and unwritable as `momo_app`; an agent as `added_by` is a check_violation; a row cannot be updated; `momo_app` holds SELECT · INSERT · DELETE only | `FORCE ROW LEVEL SECURITY`; the `added_by` branch of `work_item_participant_guard`; the lockdown block |
//! | `adding_an_agent_calls_it_once_and_the_run_carries_the_item` | one server-template call in the caller's name, one root run whose `work_item_id` is the item and whose requester is none, a `participant_added` server line naming that run; adding again writes nothing; a person's own mention of the same agent keeps its requester and no item (positive pair); `mem_serve_requester` is none for the call and the person for the mention | the `work_item` bind in `create_agent_run_in_tx`; the `server_template` leg of `on_behalf_of_for_new_run_in_tx`; the `sent_via` line in 245's `mem_serve_requester`; the participant primary key as the request key |
//! | `an_agent_that_takes_part_is_not_called_where_nothing_new_is_said` (ADR-0241 D6, #8175) | in a group conversation of two people one of whom blocked the other, the agent is added with its server line, and there is no call, run or job; before the block there is one of each | the `DmUnavailable` leg of `call_agent_in_tx` |
//! | `a_member_outside_the_channel_answers_like_an_unknown_member` | another channel's person, a guest, an agent not in the channel and an unknown id: the same status and bytes, nothing written | `eligible_target_kind_in_tx` |
//! | `only_a_non_guest_person_session_changes_participants` | an agent bearer and a guest caller are refused adding and removing, nothing written | the route table; `may_change_participants_in_tx` |
//! | `a_refused_add_leaves_no_participant_row` | a refusal after the first write (the durable cap) leaves no participant row and no call | the savepoint above the participant INSERT |
//! | `session_gate::the_handlers_refuse_anything_but_a_full_person_session` (no DB) | a human principal without the app session marker (developer token) and agent / work-host principals are 403 from the handler itself | `person_session` in each handler |
//! | `while_closed_an_agent_cannot_be_added_and_nothing_is_sent` (default build) | with `WORK_ITEM_AGENT_PARTICIPANTS_OPEN` off, an agent in the channel is the unknown-member 404 byte for byte; no row, call, run or line; a person is still added | the `then_some` gate in `eligible_target_kind_in_tx` |
//! | `removing_writes_a_server_line_and_a_second_remove_is_unknown` | 204, the row gone, one `participant_removed` line; again → 404 | the DELETE … RETURNING check |
//!
//! The agent path (`adding_an_agent_…`, `an_agent_that_takes_part_…`) is built only with `--features work-item-agent-participants`
//! (the gate is closed in every other build); run the file both ways.
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`; the harness applies every
//! migration and `bootstrap_roles.sql`):
//!
//! ```text
//! cargo test -p momo-server --test work_item_participant_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Mutex, OnceLock};

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_server::{build_app, AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "work-item-participant-pg-signing-secret";
const TEST_PASSWORD: &str = "work-item-pg-password";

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

async fn seed_agent(su: &PgPool, workspace: Uuid, owner: Uuid) -> Uuid {
    let agent = Uuid::new_v4();
    let handle = format!("ag-{}", &agent.simple().to_string()[..8]);
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $4)",
    )
    .bind(agent)
    .bind(workspace)
    .bind("달무리 도우미")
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
    .expect("seed agent membership");
    agent
}

async fn seed(su: &PgPool, hint: &str) -> Workspace {
    let id = Uuid::new_v4();
    let slug = format!("{hint}-{id}");
    let name = format!("달무리 스튜디오 {hint}");
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $3)")
        .bind(id)
        .bind(&slug)
        .bind(&name)
        .execute(su)
        .await
        .expect("seed workspace");
    let owner = seed_human(su, id, "owner", "이도현").await;
    let admin = seed_human(su, id, "admin", "박서연").await;
    let member = seed_human(su, id, "member", "최민수").await;
    let agent = seed_agent(su, id, owner.id).await;
    Workspace {
        id,
        slug,
        name,
        owner,
        admin,
        member,
        agent,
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
    body["accessToken"]
        .as_str()
        .expect("login returns an access token")
        .to_string()
}

async fn call(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, Value) {
    let mut request = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.expect("http call");
    let status = response.status();
    let body = response.json().await.unwrap_or(Value::Null);
    (status, body)
}

fn error_message(body: &Value) -> &str {
    body["error"]["message"].as_str().unwrap_or("<no message>")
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

async fn bearer_for_agent(su: &PgPool, workspace: Uuid, agent: Uuid) -> String {
    let token = format!(
        "momo_agent_v1.{}.{}",
        workspace.hyphenated(),
        "A".repeat(43)
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write','messages:read']::text[], 'work-item-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

/// 「달무리 스튜디오」 — owner 이도현, admin 박서연, member 최민수, agent 봇.
struct Workspace {
    id: Uuid,
    slug: String,
    name: String,
    owner: Human,
    admin: Human,
    member: Human,
    agent: Uuid,
}

fn app_state(pool: PgPool) -> AppState {
    AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
}

async fn start_server(state: AppState) -> String {
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

/// One HTTP call, the body kept as the bytes the server sent.
async fn call_raw(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
) -> (StatusCode, String) {
    let response = http
        .request(method, url)
        .bearer_auth(token)
        .send()
        .await
        .expect("http call");
    let status = response.status();
    let body = response.text().await.expect("body text");
    (status, body)
}

// ---------------------------------------------------------------------------
// #6066 helpers
// ---------------------------------------------------------------------------

fn items_url(base: &str, workspace: Uuid) -> String {
    format!("{base}/v1/workspaces/{workspace}/work-items")
}

fn item_url(base: &str, workspace: Uuid, number: impl std::fmt::Display) -> String {
    format!("{base}/v1/workspaces/{workspace}/work-items/{number}")
}

/// One HTTP call with an optional JSON body, the answer kept as the exact bytes.
async fn call_bytes(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    body: Option<&Value>,
) -> (StatusCode, String) {
    let mut request = http.request(method, url).bearer_auth(token);
    if let Some(body) = body {
        request = request.json(body);
    }
    let response = request.send().await.expect("http call");
    let status = response.status();
    (status, response.text().await.expect("body text"))
}

async fn create_item(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    token: &str,
    channel: Uuid,
    title: &str,
) -> Value {
    let (status, body) = call(
        http,
        Method::POST,
        &items_url(base, workspace),
        token,
        Some(&json!({"title": title, "homeChannelId": channel})),
    )
    .await;
    assert_eq!(status, 201, "create: {body}");
    body["workItem"].clone()
}

async fn count_items(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM work_item WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count work items")
}

async fn counter(su: &PgPool, workspace: Uuid) -> Option<i64> {
    sqlx::query_scalar("SELECT last_number FROM work_item_counter WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_optional(su)
        .await
        .expect("read counter")
}

/// A transaction as the non-bypass API role, scoped the way every route scopes it.
async fn app_tx(app: &PgPool, workspace: Uuid) -> sqlx::Transaction<'static, sqlx::Postgres> {
    let mut tx = app.begin().await.expect("begin as momo_app");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(workspace.to_string())
        .execute(&mut *tx)
        .await
        .expect("SET LOCAL app.workspace_id");
    tx
}

/// Insert a work item directly (as momo_app inside its tenant transaction), returning the
/// database error code and message on refusal.
async fn insert_raw(
    tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
    workspace: Uuid,
    channel: Uuid,
    assignee: Uuid,
    requested_by: Uuid,
    on_behalf_of: Uuid,
) -> Result<(Uuid, i64), (String, String)> {
    sqlx::query("SAVEPOINT probe")
        .execute(&mut **tx)
        .await
        .expect("savepoint");
    let outcome: Result<(Uuid, i64), sqlx::Error> = sqlx::query_as(
        "INSERT INTO work_item (workspace_id, number, home_channel_id, title, assignee_member_id, \
                                requested_by_member_id, on_behalf_of_member_id, created_by_member_id) \
         VALUES ($1, 0, $2, '디자인 시안 정리', $3, $4, $5, $4) RETURNING id, number",
    )
    .bind(workspace)
    .bind(channel)
    .bind(assignee)
    .bind(requested_by)
    .bind(on_behalf_of)
    .fetch_one(&mut **tx)
    .await;
    finish_probe(tx, outcome).await
}

async fn finish_probe<T>(
    tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
    outcome: Result<T, sqlx::Error>,
) -> Result<T, (String, String)> {
    match outcome {
        Ok(value) => {
            sqlx::query("RELEASE SAVEPOINT probe")
                .execute(&mut **tx)
                .await
                .expect("release");
            Ok(value)
        }
        Err(error) => {
            sqlx::query("ROLLBACK TO SAVEPOINT probe")
                .execute(&mut **tx)
                .await
                .expect("rollback to savepoint");
            let db = error.as_database_error().expect("a database refusal");
            Err((
                db.code().map(|c| c.to_string()).unwrap_or_default(),
                db.message().to_string(),
            ))
        }
    }
}

async fn exec_probe(
    tx: &mut sqlx::Transaction<'static, sqlx::Postgres>,
    sql: &str,
    binds: &[Uuid],
) -> Result<(), (String, String)> {
    sqlx::query("SAVEPOINT probe")
        .execute(&mut **tx)
        .await
        .expect("savepoint");
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    let outcome = query.execute(&mut **tx).await.map(|_| ());
    finish_probe(tx, outcome).await
}

fn assert_check_violation(outcome: Result<impl std::fmt::Debug, (String, String)>, needle: &str) {
    match outcome {
        Ok(value) => panic!("expected a check_violation naming {needle:?}, got {value:?}"),
        Err((code, message)) => {
            assert_eq!(code, "23514", "{message}");
            assert!(message.contains(needle), "{message} should name {needle:?}");
        }
    }
}

struct Stage {
    su: PgPool,
    app: PgPool,
    base: String,
    http: reqwest::Client,
    a: Workspace,
    /// 공개 채널 「작업」: owner·admin·member 가 앉아 있다.
    room: Uuid,
    /// 비공개 채널 「기획」: owner 만 앉아 있다.
    private_room: Uuid,
    /// 공개 채널 「작업」에 앉아 있는 두 번째 사람(담당자가 아닌 멤버).
    other: Human,
    owner_jwt: String,
    admin_jwt: String,
    member_jwt: String,
    other_jwt: String,
}

async fn stage(hint: &str) -> Stage {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let a = seed(&su, hint).await;
    let room = insert_channel(
        &su,
        a.id,
        "public",
        Some(&format!("작업-{hint}")),
        false,
        a.owner.id,
    )
    .await;
    let private_room = insert_channel(
        &su,
        a.id,
        "private",
        Some(&format!("기획-{hint}")),
        false,
        a.owner.id,
    )
    .await;
    let other = seed_human(&su, a.id, "member", "정하늘").await;
    for person in [a.owner.id, a.admin.id, a.member.id, other.id] {
        join(&su, a.id, room, person).await;
    }
    join(&su, a.id, room, a.agent).await;
    join(&su, a.id, private_room, a.owner.id).await;
    let base = start_server(app_state(app.clone())).await;
    let http = reqwest::Client::new();
    let owner_jwt = login(&http, &base, a.id, &a.owner).await;
    let admin_jwt = login(&http, &base, a.id, &a.admin).await;
    let member_jwt = login(&http, &base, a.id, &a.member).await;
    let other_jwt = login(&http, &base, a.id, &other).await;
    Stage {
        su,
        app,
        base,
        http,
        a,
        room,
        private_room,
        other,
        owner_jwt,
        admin_jwt,
        member_jwt,
        other_jwt,
    }
}

// ---------------------------------------------------------------------------
// #7263 helpers
// ---------------------------------------------------------------------------

fn participants_url(base: &str, workspace: Uuid, number: i64) -> String {
    format!("{base}/v1/workspaces/{workspace}/work-items/{number}/participants")
}

async fn count_participants(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM work_item_participant WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .expect("count participants")
}

async fn count_template_calls(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE workspace_id = $1 AND sent_via = 'server_template'",
    )
    .bind(workspace)
    .fetch_one(su)
    .await
    .expect("count template calls")
}

async fn server_lines(
    su: &PgPool,
    workspace: Uuid,
    code: &str,
) -> Vec<(Option<Uuid>, Option<Uuid>)> {
    sqlx::query_as(
        "SELECT run_id, actor_member_id FROM work_item_event \
          WHERE workspace_id = $1 AND origin = 'server' AND kind = 'action' AND code = $2 \
          ORDER BY seq",
    )
    .bind(workspace)
    .bind(code)
    .fetch_all(su)
    .await
    .expect("read server lines")
}

async fn seed_guest_in(su: &PgPool, workspace: Uuid, channel: Uuid) -> Human {
    let guest = seed_human(su, workspace, "guest", "손님").await;
    join(su, workspace, channel, guest.id).await;
    guest
}

// ---------------------------------------------------------------------------
// the database contract
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_participant_table_is_rls_forced_and_only_people_add() {
    let _guard = test_lock().await;
    let s = stage("wip-db").await;
    let b = seed(&s.su, "wip-db-b").await;
    let b_room = insert_channel(&s.su, b.id, "public", Some("작업-b"), false, b.owner.id).await;
    join(&s.su, b.id, b_room, b.owner.id).await;

    let forced: bool = sqlx::query_scalar(
        "SELECT relforcerowsecurity FROM pg_class WHERE oid = 'public.work_item_participant'::regclass",
    )
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert!(forced, "work_item_participant is RLS FORCE");

    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let item_id = Uuid::parse_str(item["id"].as_str().unwrap()).unwrap();

    // B's row, written by the superuser, is invisible under A's GUC and cannot be written there.
    let b_jwt = login(&s.http, &s.base, b.id, &b.owner).await;
    let b_item = create_item(&s.http, &s.base, b.id, &b_jwt, b_room, "b 업무").await;
    let b_item_id = Uuid::parse_str(b_item["id"].as_str().unwrap()).unwrap();
    sqlx::query(
        "INSERT INTO work_item_participant (workspace_id, work_item_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $3)",
    )
    .bind(b.id)
    .bind(b_item_id)
    .bind(b.owner.id)
    .execute(&s.su)
    .await
    .expect("seed B participant");

    let mut tx = app_tx(&s.app, s.a.id).await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item_participant")
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    assert_eq!(seen, 0, "B's participant is invisible under A's GUC");
    let cross = exec_probe(
        &mut tx,
        "INSERT INTO work_item_participant (workspace_id, work_item_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $3)",
        &[b.id, b_item_id, b.owner.id],
    )
    .await;
    assert!(cross.is_err(), "a B row cannot be written under A's GUC");

    // An agent never adds; a person does.
    let by_agent = exec_probe(
        &mut tx,
        "INSERT INTO work_item_participant (workspace_id, work_item_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $4)",
        &[s.a.id, item_id, s.a.member.id, s.a.agent],
    )
    .await;
    assert_check_violation(by_agent, "added_by must be a human");
    exec_probe(
        &mut tx,
        "INSERT INTO work_item_participant (workspace_id, work_item_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $4)",
        &[s.a.id, item_id, s.a.agent, s.a.member.id],
    )
    .await
    .expect("a person adds an agent");
    tx.rollback().await.unwrap();

    // A row never changes (the superuser skips privileges, not the trigger).
    let mut su_tx = s.su.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO work_item_participant (workspace_id, work_item_id, member_id, added_by_member_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(s.a.id)
    .bind(item_id)
    .bind(s.a.member.id)
    .bind(s.a.owner.id)
    .execute(&mut *su_tx)
    .await
    .unwrap();
    let update = sqlx::query(
        "UPDATE work_item_participant SET added_by_member_id = $3 \
          WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(s.a.id)
    .bind(item_id)
    .bind(s.a.admin.id)
    .execute(&mut *su_tx)
    .await;
    let error = update.expect_err("an update is refused");
    assert_eq!(
        error.as_database_error().and_then(|e| e.code()).as_deref(),
        Some("23001"),
        "{error}"
    );
    su_tx.rollback().await.unwrap();

    // The api alone reads, adds and removes; nobody updates.
    for (privilege, held) in [
        ("SELECT", true),
        ("INSERT", true),
        ("DELETE", true),
        ("UPDATE", false),
        ("TRUNCATE", false),
    ] {
        let has: bool = sqlx::query_scalar(
            "SELECT has_table_privilege('momo_app', 'public.work_item_participant', $1)",
        )
        .bind(privilege)
        .fetch_one(&s.su)
        .await
        .unwrap();
        assert_eq!(has, held, "momo_app {privilege}");
    }
    for role in ["momo_relay", "momo_worker", "momo_notifier"] {
        let any: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = $1) \
               AND has_table_privilege($1, 'public.work_item_participant', 'SELECT')",
        )
        .bind(role)
        .fetch_one(&s.su)
        .await
        .unwrap();
        assert!(!any, "{role} holds nothing on work_item_participant");
    }
}

#[test]
fn the_participant_lockdown_is_one_text_in_three_files() {
    fn block(text: &str) -> &str {
        let start = text
            .find("-- BEGIN work-item-participant-lockdown")
            .expect("block start");
        let end = text[start..]
            .find("-- END work-item-participant-lockdown")
            .expect("block end")
            + start;
        &text[start..end]
    }
    let migration = repo_file("server/Migrations/256_work_item_participant.sql");
    let roles = repo_file("infra/rust/sql/bootstrap_roles.sql");
    let runtime = repo_file("infra/rust/sql/bootstrap_runtime_roles.sql");
    assert_eq!(block(&migration), block(&roles));
    assert_eq!(block(&migration), block(&runtime));
}

fn repo_file(relative: &str) -> String {
    let path = PathBuf::from(concat!(env!("CARGO_MANIFEST_DIR"), "/../../..")).join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|e| panic!("read {}: {e}", path.display()))
}

// ---------------------------------------------------------------------------
// the routes
// ---------------------------------------------------------------------------

#[cfg(feature = "work-item-agent-participants")]
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn adding_an_agent_calls_it_once_and_the_run_carries_the_item() {
    let _guard = test_lock().await;
    let s = stage("wip-add").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let item_id = Uuid::parse_str(item["id"].as_str().unwrap()).unwrap();
    let url = participants_url(&s.base, s.a.id, number);

    let (status, body) = call(
        &s.http,
        Method::POST,
        &url,
        &s.member_jwt,
        Some(&json!({"memberId": s.a.agent})),
    )
    .await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(body["created"], json!(true));
    assert_eq!(body["participant"]["kind"], json!("agent"));
    assert_eq!(
        body["participant"]["addedByMemberId"],
        json!(s.a.member.id.to_string())
    );
    let run_id = Uuid::parse_str(body["runId"].as_str().expect("the call woke a run")).unwrap();

    // One server-template call, in the caller's name, in the home channel.
    let calls: Vec<(Uuid, Uuid, Uuid, Value)> = sqlx::query_as(
        "SELECT id, author_member_id, channel_id, props FROM message \
          WHERE workspace_id = $1 AND sent_via = 'server_template'",
    )
    .bind(s.a.id)
    .fetch_all(&s.su)
    .await
    .unwrap();
    assert_eq!(calls.len(), 1, "one call");
    let (call_id, author, channel, props) = calls[0].clone();
    assert_eq!(author, s.a.member.id);
    assert_eq!(channel, s.room);
    assert_eq!(props["workItemId"], json!(item_id.to_string()));
    assert!(
        !props.to_string().contains("디자인 시안 정리"),
        "the call carries no title"
    );

    // The root run it woke belongs to the item and has no requester (H2 · M3).
    let (agent, trigger, work_item, on_behalf_of): (
        Uuid,
        Option<Uuid>,
        Option<Uuid>,
        Option<Uuid>,
    ) = sqlx::query_as(
        "SELECT agent_member_id, trigger_message_id, work_item_id, on_behalf_of_member_id \
               FROM agent_run WHERE workspace_id = $1 AND id = $2",
    )
    .bind(s.a.id)
    .bind(run_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(agent, s.a.agent);
    assert_eq!(trigger, Some(call_id));
    assert_eq!(work_item, Some(item_id), "the run carries the item");
    assert_eq!(on_behalf_of, None, "a server template has no requester");
    let item_runs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND work_item_id = $2",
    )
    .bind(s.a.id)
    .bind(item_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(item_runs, 1, "관련 작업 has the run");

    // The server line names the run and the person.
    let added = server_lines(&s.su, s.a.id, "participant_added").await;
    assert_eq!(added, vec![(Some(run_id), Some(s.a.member.id))]);

    // The same add again writes and sends nothing.
    let (status, again) = call(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": s.a.agent})),
    )
    .await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(again["created"], json!(false));
    assert_eq!(count_template_calls(&s.su, s.a.id).await, 1);
    let agent_runs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(s.a.id)
    .bind(s.a.agent)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(agent_runs, 1, "one run for two adds");
    assert_eq!(
        server_lines(&s.su, s.a.id, "participant_added").await.len(),
        1
    );

    // GET lists it.
    let (status, listed) = call(&s.http, Method::GET, &url, &s.other_jwt, None).await;
    assert_eq!(status, 200, "{listed}");
    assert_eq!(listed["participants"].as_array().unwrap().len(), 1);

    // Positive pair: the same person mentioning the same agent in the same room keeps the
    // requester and no item.
    let (status, sent) = call(
        &s.http,
        Method::POST,
        &format!("{}/v1/workspaces/{}/channels/{}/messages", s.base, s.a.id, s.room),
        &s.member_jwt,
        Some(&json!({"clientMsgId": Uuid::new_v4(), "body": format!("<@{}> 이것도 봐 줘", s.a.agent)})),
    )
    .await;
    assert_eq!(status, 201, "{sent}");
    let mention_id = Uuid::parse_str(sent["id"].as_str().unwrap()).unwrap();
    let (m_item, m_obo): (Option<Uuid>, Option<Uuid>) = sqlx::query_as(
        "SELECT work_item_id, on_behalf_of_member_id FROM agent_run \
          WHERE workspace_id = $1 AND trigger_message_id = $2",
    )
    .bind(s.a.id)
    .bind(mention_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(m_item, None, "a person's own mention names no item");

    // The server's call is not the caller's to rewrite; their own message is.
    let (status, refused) = call(
        &s.http,
        Method::PATCH,
        &format!("{}/v1/workspaces/{}/messages/{}", s.base, s.a.id, call_id),
        &s.member_jwt,
        Some(&json!({"body": "제목을 바꿔 부르기"})),
    )
    .await;
    assert_eq!(status, 403, "{refused}");
    let still: String = sqlx::query_scalar("SELECT body FROM message WHERE id = $1")
        .bind(call_id)
        .fetch_one(&s.su)
        .await
        .unwrap();
    assert!(
        !still.contains("제목을 바꿔"),
        "the call's body is unchanged"
    );
    let (status, edited) = call(
        &s.http,
        Method::PATCH,
        &format!(
            "{}/v1/workspaces/{}/messages/{}",
            s.base, s.a.id, mention_id
        ),
        &s.member_jwt,
        Some(&json!({"body": "이것도 봐 줘(고침)"})),
    )
    .await;
    assert_eq!(
        status, 200,
        "a person's own message stays editable: {edited}"
    );
    assert_eq!(
        m_obo,
        Some(s.a.member.id),
        "a person's own mention keeps its requester"
    );

    // The memory-serving requester (migration 103's function, closed in 245) reads the same way:
    // none for the server's call, the person for their own mention.
    let mention_run: Uuid = sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id = $1 AND trigger_message_id = $2",
    )
    .bind(s.a.id)
    .bind(mention_id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    let mut tx = s.su.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(s.a.id.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let served_for_call: Option<Uuid> = sqlx::query_scalar("SELECT mem_serve_requester($1)")
        .bind(run_id)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let served_for_mention: Option<Uuid> = sqlx::query_scalar("SELECT mem_serve_requester($1)")
        .bind(mention_run)
        .fetch_one(&mut *tx)
        .await
        .unwrap();
    let suggest_for_call = momo_agent::suggestion_requester_in_tx(&mut tx, s.a.id, run_id)
        .await
        .unwrap();
    let suggest_for_mention = momo_agent::suggestion_requester_in_tx(&mut tx, s.a.id, mention_run)
        .await
        .unwrap();
    tx.rollback().await.unwrap();
    assert!(
        suggest_for_call.is_none(),
        "a card suggestion has no requester for the call"
    );
    assert_eq!(
        suggest_for_mention.map(|r| r.member_id),
        Some(s.a.member.id),
        "a card suggestion keeps a mention's requester"
    );
    assert_eq!(
        served_for_call, None,
        "memory serving has no requester for the call"
    );
    assert_eq!(
        served_for_mention,
        Some(s.a.member.id),
        "memory serving keeps a mention's requester"
    );

    // Adding a person writes a line and sends nothing.
    let (status, person) = call(
        &s.http,
        Method::POST,
        &url,
        &s.member_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 201, "{person}");
    assert_eq!(person["participant"]["kind"], json!("human"));
    assert_eq!(person["runId"], Value::Null);
    assert_eq!(count_template_calls(&s.su, s.a.id).await, 1);
    assert_eq!(
        server_lines(&s.su, s.a.id, "participant_added").await.len(),
        2
    );
}

/// ADR-0241 D6 (#8175): the agent takes part all the same, and nobody calls it in a conversation that takes nothing new.
#[cfg(feature = "work-item-agent-participants")]
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_agent_that_takes_part_is_not_called_where_nothing_new_is_said() {
    let _guard = test_lock().await;
    let s = stage("wip-shut").await;
    let (workspace, me, them, agent) = (s.a.id, s.a.member.id, s.other.id, s.a.agent);
    let room = insert_channel(&s.su, workspace, "dm", None, false, me).await;
    for who in [me, them, agent] {
        join(&s.su, workspace, room, who).await;
    }
    let asked = momo_messaging::send_message(
        &s.app,
        workspace,
        momo_messaging::NewMessage::text(room, me, "come in"),
    )
    .await
    .expect("somebody asks for the agent")
    .message
    .id;
    sqlx::raw_sql(&format!(
        "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                         required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         VALUES ('{workspace}', '{room}', '{agent}', '{me}', '{asked}', ARRAY['{them}']::uuid[], now() + interval '1 day', now(), 0)"
    ))
    .execute(&s.su)
    .await
    .expect("and it is let in");
    for shut in [false, true] {
        let item = create_item(&s.http, &s.base, workspace, &s.member_jwt, room, "정리").await;
        if shut {
            sqlx::raw_sql(&format!(
                "SELECT set_config('app.workspace_id', '{workspace}', true); \
                 INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ('{workspace}', '{them}', '{me}')"
            ))
            .execute(&s.su)
            .await
            .expect("one blocks the other");
        }
        let written = || async {
            sqlx::query_as::<_, (i64, i64, i64)>(
                "SELECT (SELECT count(*) FROM message WHERE workspace_id = $1), \
                        (SELECT count(*) FROM agent_run WHERE workspace_id = $1), \
                        (SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job')",
            )
            .bind(workspace)
            .fetch_one(&s.su)
            .await
            .unwrap()
        };
        let before = written().await;
        let (status, body) = call(
            &s.http,
            Method::POST,
            &participants_url(&s.base, workspace, item["number"].as_i64().unwrap()),
            &s.member_jwt,
            Some(&json!({"memberId": agent})),
        )
        .await;
        assert_eq!(status, 201, "shut: {shut}: {body}");
        assert_eq!(body["participant"]["kind"], json!("agent"));
        assert_eq!(body["runId"].is_null(), shut, "shut: {shut}: {body}");
        let (lines, runs, jobs) = before;
        let called = i64::from(!shut);
        assert_eq!(
            written().await,
            (lines + called, runs + called, jobs + called),
            "shut: {shut}"
        );
    }
    assert_eq!(count_participants(&s.su, workspace).await, 2);
    let lines = server_lines(&s.su, workspace, "participant_added").await;
    assert_eq!(lines.len(), 2);
    assert!(lines[0].0.is_some() && lines[1].0.is_none(), "{lines:?}");
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_member_outside_the_channel_answers_like_an_unknown_member() {
    let _guard = test_lock().await;
    let s = stage("wip-out").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let url = participants_url(&s.base, s.a.id, number);

    let elsewhere = seed_human(&s.su, s.a.id, "member", "다른 방").await;
    join(&s.su, s.a.id, s.private_room, elsewhere.id).await;
    let guest = seed_guest_in(&s.su, s.a.id, s.room).await;
    let outside_agent = seed_agent(&s.su, s.a.id, s.a.owner.id).await;
    join(&s.su, s.a.id, s.private_room, outside_agent).await;

    let (unknown_status, unknown_body) = call_bytes(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": Uuid::new_v4()})),
    )
    .await;
    assert_eq!(unknown_status, 404, "{unknown_body}");
    for (case, member) in [
        ("another channel's person", elsewhere.id),
        ("a guest in the channel", guest.id),
        ("an agent outside the channel", outside_agent),
    ] {
        let (status, body) = call_bytes(
            &s.http,
            Method::POST,
            &url,
            &s.owner_jwt,
            Some(&json!({"memberId": member})),
        )
        .await;
        assert_eq!(
            (status, body.as_str()),
            (unknown_status, unknown_body.as_str()),
            "{case}"
        );
    }
    assert_eq!(count_participants(&s.su, s.a.id).await, 0);
    assert_eq!(count_template_calls(&s.su, s.a.id).await, 0);
    assert!(server_lines(&s.su, s.a.id, "participant_added")
        .await
        .is_empty());
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn only_a_non_guest_person_session_changes_participants() {
    let _guard = test_lock().await;
    let s = stage("wip-who").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let url = participants_url(&s.base, s.a.id, number);
    let guest = seed_guest_in(&s.su, s.a.id, s.room).await;
    let guest_jwt = login(&s.http, &s.base, s.a.id, &guest).await;
    let agent_bearer = bearer_for_agent(&s.su, s.a.id, s.a.agent).await;

    for (case, token) in [
        ("agent bearer", agent_bearer.as_str()),
        ("guest", guest_jwt.as_str()),
    ] {
        let (status, body) = call(
            &s.http,
            Method::POST,
            &url,
            token,
            Some(&json!({"memberId": s.a.member.id})),
        )
        .await;
        assert_eq!(status, 403, "{case} add: {body}");
    }
    assert_eq!(count_participants(&s.su, s.a.id).await, 0);

    // A person adds; neither an agent bearer nor a guest removes.
    let (status, _) = call(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": s.a.member.id})),
    )
    .await;
    assert_eq!(status, 201);
    for (case, token) in [
        ("agent bearer", agent_bearer.as_str()),
        ("guest", guest_jwt.as_str()),
    ] {
        let (status, body) = call(
            &s.http,
            Method::DELETE,
            &format!("{url}/{}", s.a.member.id),
            token,
            None,
        )
        .await;
        assert_eq!(status, 403, "{case} remove: {body}");
    }
    assert_eq!(count_participants(&s.su, s.a.id).await, 1);
}

#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn removing_writes_a_server_line_and_a_second_remove_is_unknown() {
    let _guard = test_lock().await;
    let s = stage("wip-rm").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let url = participants_url(&s.base, s.a.id, number);
    let (status, _) = call(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 201);

    let (status, _) = call(
        &s.http,
        Method::DELETE,
        &format!("{url}/{}", s.other.id),
        &s.member_jwt,
        None,
    )
    .await;
    assert_eq!(status, 204);
    assert_eq!(count_participants(&s.su, s.a.id).await, 0);
    assert_eq!(
        server_lines(&s.su, s.a.id, "participant_removed").await,
        vec![(None, Some(s.a.member.id))]
    );
    let (status, body) = call(
        &s.http,
        Method::DELETE,
        &format!("{url}/{}", s.other.id),
        &s.member_jwt,
        None,
    )
    .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(
        server_lines(&s.su, s.a.id, "participant_removed")
            .await
            .len(),
        1
    );
}

// ---------------------------------------------------------------------------
// a refused add commits nothing; the handler's own session gate
// ---------------------------------------------------------------------------

/// A refusal after the first write (here the progress log's durable cap) rolls the participant row
/// back with it, so the retry is a real add, not `created: false`.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_refused_add_leaves_no_participant_row() {
    let _guard = test_lock().await;
    let s = stage("wip-cap").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let item_id = Uuid::parse_str(item["id"].as_str().unwrap()).unwrap();
    sqlx::query(
        "INSERT INTO work_item_event (workspace_id, work_item_id, seq, kind, origin) \
         SELECT $1, $2, 1, 'action', 'server' FROM generate_series(1, 400)",
    )
    .bind(s.a.id)
    .bind(item_id)
    .execute(&s.su)
    .await
    .expect("fill the non-human durable cap");
    let (status, body) = call(
        &s.http,
        Method::POST,
        &participants_url(&s.base, s.a.id, number),
        &s.owner_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(
        count_participants(&s.su, s.a.id).await,
        0,
        "no row left behind"
    );
    assert_eq!(
        count_template_calls(&s.su, s.a.id).await,
        0,
        "no call left behind"
    );
}

mod session_gate {
    use std::net::SocketAddr;
    use std::time::Duration;

    use axum::routing::{delete, get, post};
    use axum::{Extension, Router};
    use momo_auth::{Principal, PrincipalKind};
    use momo_server::auth::FullPersonSession;
    use momo_server::{routes, AppState};
    use reqwest::{Client, Method, StatusCode};
    use serde_json::json;
    use uuid::Uuid;

    const WORKSPACE: Uuid = Uuid::from_u128(0x7263_0000_0000_4000_8000_0000_0000_0001);
    const MEMBER: Uuid = Uuid::from_u128(0x7263_0000_0000_4000_8000_0000_0000_0003);

    fn dead_state() -> AppState {
        let pool = momo_db::sqlx::postgres::PgPoolOptions::new()
            .acquire_timeout(Duration::from_millis(250))
            .connect_lazy("postgres://unused:unused@127.0.0.1:1/unused")
            .expect("a lazy pool never dials");
        AppState::new(
            pool,
            "work-item-participant-gates-secret".to_string(),
            "ws://127.0.0.1:8000/connection/websocket".to_string(),
        )
    }

    async fn handlers_only(kind: PrincipalKind, app_session: bool) -> String {
        let principal = Principal {
            kind,
            member_id: MEMBER,
            workspace_id: WORKSPACE,
            token_id: None,
            scopes: vec!["messages:write".to_string()],
        };
        let app = Router::new()
            .route(
                "/v1/workspaces/{ws}/work-items/{number}/participants",
                get(routes::work_item_participants::list).post(routes::work_item_participants::add),
            )
            .route(
                "/v1/workspaces/{ws}/work-items/{number}/participants/{member}",
                delete(routes::work_item_participants::remove),
            )
            .route("/unused", post(|| async {}))
            .layer(Extension(principal));
        let app = if app_session {
            app.layer(Extension(FullPersonSession))
        } else {
            app
        }
        .with_state(dead_state());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind an ephemeral port");
        let address: SocketAddr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            let _ = axum::serve(listener, app).await;
        });
        format!("http://{address}/v1/workspaces/{WORKSPACE}/work-items/1/participants")
    }

    /// A human principal without the full app session marker (a developer token, a push token)
    /// and a non-human principal with it are both refused by the handler itself, before any
    /// connection (the pool here cannot dial).
    #[tokio::test]
    async fn the_handlers_refuse_anything_but_a_full_person_session() {
        let http = Client::new();
        for (kind, app_session) in [
            (PrincipalKind::Human, false),
            (PrincipalKind::Agent, true),
            (PrincipalKind::WorkHost, true),
        ] {
            let base = handlers_only(kind, app_session).await;
            for (method, url) in [
                (Method::GET, base.clone()),
                (Method::POST, base.clone()),
                (Method::DELETE, format!("{base}/{MEMBER}")),
            ] {
                let response = http
                    .request(method.clone(), &url)
                    .json(&json!({"memberId": MEMBER}))
                    .send()
                    .await
                    .expect("request");
                assert_eq!(
                    response.status(),
                    StatusCode::FORBIDDEN,
                    "{kind:?} session={app_session} {method} {url}"
                );
            }
        }
    }
}

/// While [`WORK_ITEM_AGENT_PARTICIPANTS_OPEN`] is off (every non-test build), an agent sitting in the
/// home channel is answered exactly like an unknown member, and nothing is written or sent: no
/// participant row, no server call, no run, no progress line.
#[cfg(not(feature = "work-item-agent-participants"))]
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn while_closed_an_agent_cannot_be_added_and_nothing_is_sent() {
    const { assert!(!momo_server::routes::work_item_participants::WORK_ITEM_AGENT_PARTICIPANTS_OPEN) };
    let _guard = test_lock().await;
    let s = stage("wip-closed").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "디자인 시안 정리",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let url = participants_url(&s.base, s.a.id, number);
    let (unknown_status, unknown_body) = call_bytes(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": Uuid::new_v4()})),
    )
    .await;
    assert_eq!(unknown_status, 404, "{unknown_body}");
    let (status, body) = call_bytes(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": s.a.agent})),
    )
    .await;
    assert_eq!(
        (status, body.as_str()),
        (unknown_status, unknown_body.as_str()),
        "an agent in the channel answers like an unknown member while closed"
    );
    assert_eq!(count_participants(&s.su, s.a.id).await, 0);
    assert_eq!(count_template_calls(&s.su, s.a.id).await, 0);
    let runs: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(s.a.id)
    .bind(s.a.agent)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(runs, 0, "no run while closed");
    assert!(server_lines(&s.su, s.a.id, "participant_added")
        .await
        .is_empty());

    // A person is still added while agents are closed.
    let (status, person) = call(
        &s.http,
        Method::POST,
        &url,
        &s.owner_jwt,
        Some(&json!({"memberId": s.a.member.id})),
    )
    .await;
    assert_eq!(status, 201, "{person}");
}
