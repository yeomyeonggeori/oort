//! #6066 (ADR-0222 원장-1) — work items on the real router against a `momo_app` (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_new_tables_are_rls_forced_and_hide_other_workspaces` | FORCE flag on both tables; under A's GUC, B's items and counter are invisible and a B row cannot be inserted | `FORCE ROW LEVEL SECURITY`; the `ws_isolation` policy |
//! | `the_database_keeps_assignee_and_on_behalf_of_human` | agent assignee refused on INSERT and UPDATE; agent on-behalf-of refused; a human requester's on-behalf-of is that requester; requester, on-behalf-of and home channel immutable (#6101: also on a row whose requester is not a person); a refused insert leaves no gap | each branch of `work_item_people_guard` |
//! | `a_child_run_carries_its_parents_work_item` | inherit / refuse a different item / no move with children / human on-behalf-of on `agent_run` | each branch of `agent_run_work_item_guard` |
//! | `an_agent_bearer_cannot_create_and_nothing_is_written` | every work-item route answers an agent bearer 403 at the route table; 0 rows, no counter | adding a work-item path to `required_agent_scope` |
//! | `the_server_names_the_requester_and_a_body_cannot` | a body naming a person column is 400 with nothing written; the stored person columns are the caller | `deny_unknown_fields` on `CreateWorkItemRequest`; binding a body value |
//! | `an_item_the_caller_cannot_see_answers_like_an_unknown_number` | hidden / unknown / other-workspace numbers: same status and bytes for read, close, reassign; list leaves it out | the membership join in `VISIBLE_ITEM` |
//! | `close_and_reassign_belong_to_the_assignee_and_admins` | assignee and admin 200, anyone else 403 with the row unmoved; one 400 for an ineligible assignee | `may_steer_in_tx`; the eligibility query |
//! | `a_member_who_left_and_an_archived_channel_hide_the_item` | the `left_at` and `archived_at` legs of `VISIBLE_ITEM`: same 404 as unknown for read/close/reassign, out of the list; and on create (#6101), the same legs of the home-channel check: the same 404 bytes as an unknown channel, no number spent | either leg of `VISIBLE_ITEM` or of the create's channel check |
//! | `the_list_pages_by_number` | `limit` + `cursor` + `nextCursor`, and an unknown query key is 400 | the `w.number < $3` bound; the `limit + 1` probe |
//! | `a_guest_neither_creates_nor_takes_a_work_item` | guest create 403 with nothing written; guest as new assignee = the agent's 400; reading unchanged | the guest check in `create_in_tx`; the `wm.role` join |
//! | `twenty_concurrent_creates_are_numbered_one_to_twenty` | 20 parallel creates → exactly 1..=20; another workspace starts at 1 | `work_item_assign_number` |
//! | `only_the_api_reads_creates_and_updates_work_items` (#6101) | on both tables `momo_app` holds exactly SELECT · INSERT · UPDATE, every other runtime role nothing; the everyday paths (create, list, reassign, close) still work as `momo_app` | the `work-item-lockdown` block (a role left in, DELETE handed back) |
//! | `the_work_item_lockdown_is_one_text_in_three_files` (#6101, no DB) | the migration's block and both role files' blocks are one text, after every ALL TABLES grant | an edit to one copy only |
//! | `a_demoted_assignee_and_a_caller_without_a_role_are_refused` (#6101) | an assignee demoted to guest neither closes nor hands on (403, row unmoved), an admin in the channel still hands it on; a caller with no workspace role cannot create (403, nothing written) | the guest arm of `may_steer_in_tx`; the allow-list shape of the create check |
//! | `a_developer_token_and_a_signed_host_are_refused_at_their_doors` (#6101) | a real developer token and a real signed host, each valid elsewhere, are refused creating and listing by their own door; nothing written | a work-item row in the developer-token table or the signed-path list |
//! | `editing_takes_four_fields_and_logs_each_change` (#7264) | PATCH: a person column or `state` beside a valid field is 400 with the row unmoved; 예정 ↔ 진행 중 by any non-guest who sees it, text fields by the assignee/creator/admin (else 403, guest 403); one `server` line per changed field (actor, code, no body); close clears the open status, a closed item is 409; the DB refuses an open status on a closed row and a `\r` in a description | `deny_unknown_fields` on `UpdateWorkItemRequest`; the text-field authority check; `open_status = NULL` in close; `work_item_open_status_ck` · `work_item_description_ck` |
//! | `every_change_puts_one_thin_frame_without_the_title` (#7264) | create, edit, reassign and close each put exactly one `work_item.changed` frame on the home room, payload keys exactly id + number, no title or description, distinct idempotency keys | the frame call at any of the four sites; a widened payload |
//! | `creating_spends_its_own_per_member_budget` (#6101, #7264) | create is budgeted per member (429 + Retry-After past the limit, nothing written), the list is not; the edit has its own key space with the same number | the `WorkItemCreate` / `WorkItemEdit` route layers |
//! | `a_person_moving_an_item_does_not_use_up_the_agents_room` (#7264 M1) | four edit lines on top of 399 agent-side lines leave the 400th agent-side line open | the `HUMAN_EDIT_CODES` split in the cap count |
//! | `filtered_rows_never_leak_through_the_cursor` (#7266) | `dot=working` one row a page: only the working items, every page full, counts agree; another query's cursor is 400 | moving a filter out of the SQL; the cursor fingerprint |
//! | `an_approval_the_viewer_cannot_see_lights_no_dot` (#7266) | a pending card in a channel the viewer is not in, or on a run in such a channel, lights no `approval`; the owner sees `approval`; `doer` does not see a hidden run | either membership join in `ACTIVITY`; the `rm` join in `BY_AGENT` |
//! | `an_unfinished_run_is_working_and_a_finished_one_is_not` (#7266) | queued · paused runs without a lease read `working`, succeeded · failed read `none` (ADR-0222 증보 H6) | the run status list in `ACTIVITY` |
//! | `counts_leave_out_items_the_viewer_cannot_see` (#7266) | an item in a channel the member is not in is in neither count; the owner counts it | `VISIBLE_ITEM` in the count query |
//! | `my_view_and_the_assignee_filter` (#7266) | mine = the caller's; assignee in mine is 400; done read apart; no done count for someone else's assignee; closer and close time only on the caller's own rows (an admin sees all) | `parse_list_query`; the `NOT $3` leg; `done_countable`; the closer redaction in `list_in_tx` |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`; the harness applies every
//! migration and `bootstrap_roles.sql`):
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:28660/momo \
//!   cargo test -p momo-server --test work_item_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::collections::BTreeSet;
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

const TEST_JWT_SECRET: &str = "work-item-pg-signing-secret";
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
// the database contract
// ---------------------------------------------------------------------------

/// Acceptance 1 — both new tables are RLS ENABLE + FORCE, and as the API role scoped to
/// workspace A, workspace B's work items and counter are invisible and cannot be written.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_new_tables_are_rls_forced_and_hide_other_workspaces() {
    let _guard = test_lock().await;
    let s = stage("rls").await;
    let b = seed(&s.su, "rls-b").await;
    let b_room = insert_channel(&s.su, b.id, "public", Some("b-작업"), false, b.owner.id).await;
    join(&s.su, b.id, b_room, b.owner.id).await;
    let b_jwt = login(&s.http, &s.base, b.id, &b.owner).await;
    for title in ["b-1", "b-2", "b-3"] {
        create_item(&s.http, &s.base, b.id, &b_jwt, b_room, title).await;
    }

    for table in ["work_item", "work_item_counter"] {
        let (enabled, forced): (bool, bool) = sqlx::query_as(
            "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = $1::regclass",
        )
        .bind(table)
        .fetch_one(&s.su)
        .await
        .expect("pg_class");
        assert!(
            enabled && forced,
            "{table}: rls enabled={enabled} forced={forced}"
        );
    }

    let mut tx = app_tx(&s.app, s.a.id).await;
    let seen: i64 = sqlx::query_scalar("SELECT count(*) FROM work_item WHERE workspace_id = $1")
        .bind(b.id)
        .fetch_one(&mut *tx)
        .await
        .expect("count");
    assert_eq!(
        seen, 0,
        "another workspace's items are invisible under A's scope"
    );
    let counters: i64 =
        sqlx::query_scalar("SELECT count(*) FROM work_item_counter WHERE workspace_id = $1")
            .bind(b.id)
            .fetch_one(&mut *tx)
            .await
            .expect("count counter");
    assert_eq!(counters, 0, "another workspace's counter is invisible");
    let refused = insert_raw(&mut tx, b.id, b_room, b.owner.id, b.owner.id, b.owner.id).await;
    let (code, message) = refused.expect_err("a cross-workspace insert is refused");
    assert_eq!(code, "42501", "{message}");
    tx.rollback().await.expect("rollback");
    assert_eq!(count_items(&s.su, b.id).await, 3);
}

/// Acceptance 2 — an agent as assignee is refused by the database on INSERT and on UPDATE, an
/// agent cannot be on-behalf-of, a human requester's on-behalf-of is that requester, and the
/// requester never changes. A refused insert does not move the counter.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_database_keeps_assignee_and_on_behalf_of_human() {
    let _guard = test_lock().await;
    let s = stage("people").await;
    let mut tx = app_tx(&s.app, s.a.id).await;
    let (owner, member, agent) = (s.a.owner.id, s.a.member.id, s.a.agent);

    assert_check_violation(
        insert_raw(&mut tx, s.a.id, s.room, agent, owner, owner).await,
        "assignee must be a human",
    );
    assert_check_violation(
        insert_raw(&mut tx, s.a.id, s.room, owner, agent, agent).await,
        "on-behalf-of must be a human",
    );
    assert_check_violation(
        insert_raw(&mut tx, s.a.id, s.room, owner, owner, member).await,
        "must equal a human requester",
    );
    let (id, number) = insert_raw(&mut tx, s.a.id, s.room, owner, owner, owner)
        .await
        .expect("a person assignee is accepted");
    assert_eq!(number, 1, "the refused inserts left no gap");

    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE work_item SET assignee_member_id = $2 WHERE id = $1",
            &[id, agent],
        )
        .await,
        "assignee must be a human",
    );
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE work_item SET requested_by_member_id = $2, on_behalf_of_member_id = $2 WHERE id = $1",
            &[id, member],
        )
        .await,
        "cannot change",
    );
    // #6101: the on-behalf-of person and the home channel are written once (ADR-0222 D2).
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE work_item SET on_behalf_of_member_id = $2 WHERE id = $1",
            &[id, agent],
        )
        .await,
        "cannot change",
    );
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE work_item SET home_channel_id = $2 WHERE id = $1",
            &[id, s.private_room],
        )
        .await,
        "cannot change",
    );
    // A row whose requester is not a person (ADR-0222 증보 E4) has no 「on-behalf-of = requester」
    // rule to hold its on-behalf-of in place, so only the immutable list does.
    let (by_agent, _) = insert_raw(&mut tx, s.a.id, s.room, owner, agent, owner)
        .await
        .expect("an agent requester with a person on-behalf-of is accepted");
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE work_item SET on_behalf_of_member_id = $2 WHERE id = $1",
            &[by_agent, member],
        )
        .await,
        "cannot change",
    );
    exec_probe(
        &mut tx,
        "UPDATE work_item SET assignee_member_id = $2 WHERE id = $1",
        &[id, member],
    )
    .await
    .expect("handing the item to another person is accepted");
    tx.commit().await.expect("commit");
    assert_eq!(counter(&s.su, s.a.id).await, Some(2));
}

/// A child run's work item is its parent's: left empty it inherits, a different one is refused,
/// and a run with children cannot move to another item. A run's on-behalf-of is a person.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_child_run_carries_its_parents_work_item() {
    let _guard = test_lock().await;
    let s = stage("runs").await;
    let x = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "x").await;
    let y = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "y").await;
    let x: Uuid = x["id"].as_str().unwrap().parse().unwrap();
    let y: Uuid = y["id"].as_str().unwrap().parse().unwrap();
    let mut tx = app_tx(&s.app, s.a.id).await;
    let insert_run =
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, parent_run_id, \
                      work_item_id, depth) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id";
    let parent: Uuid = sqlx::query_scalar(insert_run)
        .bind(s.a.id)
        .bind(s.a.agent)
        .bind(s.room)
        .bind(None::<Uuid>)
        .bind(Some(x))
        .bind(0)
        .fetch_one(&mut *tx)
        .await
        .expect("parent run");
    let child: Uuid = sqlx::query_scalar(insert_run)
        .bind(s.a.id)
        .bind(s.a.agent)
        .bind(s.room)
        .bind(Some(parent))
        .bind(None::<Uuid>)
        .bind(1)
        .fetch_one(&mut *tx)
        .await
        .expect("child run");
    let inherited: Option<Uuid> =
        sqlx::query_scalar("SELECT work_item_id FROM agent_run WHERE id = $1")
            .bind(child)
            .fetch_one(&mut *tx)
            .await
            .expect("child row");
    assert_eq!(
        inherited,
        Some(x),
        "an empty child inherits the parent's item"
    );

    sqlx::query("SAVEPOINT probe")
        .execute(&mut *tx)
        .await
        .unwrap();
    let outcome = sqlx::query(insert_run)
        .bind(s.a.id)
        .bind(s.a.agent)
        .bind(s.room)
        .bind(Some(parent))
        .bind(Some(y))
        .bind(1)
        .execute(&mut *tx)
        .await
        .map(|_| ());
    assert_check_violation(
        finish_probe(&mut tx, outcome).await,
        "must equal its parent",
    );
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE agent_run SET work_item_id = $2 WHERE id = $1",
            &[parent, y],
        )
        .await,
        "with child runs cannot change",
    );
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE agent_run SET on_behalf_of_member_id = $2 WHERE id = $1",
            &[parent, s.a.agent],
        )
        .await,
        "on-behalf-of must be a human",
    );
    assert_check_violation(
        exec_probe(
            &mut tx,
            "UPDATE agent_run SET requested_by_member_id = $2, on_behalf_of_member_id = $3 \
              WHERE id = $1",
            &[parent, s.a.owner.id, s.a.member.id],
        )
        .await,
        "must equal a human requester",
    );
    exec_probe(
        &mut tx,
        "UPDATE agent_run SET requested_by_member_id = $2, on_behalf_of_member_id = $2 WHERE id = $1",
        &[parent, s.a.owner.id],
    )
    .await
    .expect("a human requester on their own behalf is accepted");
    tx.rollback().await.expect("rollback");
}

// ---------------------------------------------------------------------------
// the routes
// ---------------------------------------------------------------------------

/// Acceptance 3 (agent half) — an agent bearer is refused at the route table for every work-item
/// route, and nothing is written: no item, no counter row.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_agent_bearer_cannot_create_and_nothing_is_written() {
    let _guard = test_lock().await;
    let s = stage("agent").await;
    let bearer = bearer_for_agent(&s.su, s.a.id, s.a.agent).await;
    let body = json!({"title": "에이전트가 연 작업", "homeChannelId": s.room});
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &items_url(&s.base, s.a.id),
        &bearer,
        Some(&body),
    )
    .await;
    assert_eq!(status, 403, "{answer}");
    assert_eq!(
        error_message(&answer),
        "agent bearer is not allowed for this route"
    );
    for (method, url) in [
        (Method::GET, items_url(&s.base, s.a.id)),
        (Method::GET, item_url(&s.base, s.a.id, 1)),
        (
            Method::POST,
            format!("{}/close", item_url(&s.base, s.a.id, 1)),
        ),
        (
            Method::PUT,
            format!("{}/assignee", item_url(&s.base, s.a.id, 1)),
        ),
        (Method::PATCH, item_url(&s.base, s.a.id, 1)),
    ] {
        let (status, answer) = call(&s.http, method.clone(), &url, &bearer, Some(&json!({}))).await;
        assert_eq!(status, 403, "{method} {url}: {answer}");
    }
    assert_eq!(count_items(&s.su, s.a.id).await, 0);
    assert_eq!(counter(&s.su, s.a.id).await, None);
}

/// Acceptance 3 (body half) — a create body cannot name the requester, the on-behalf-of, the
/// assignee or an actor (400, nothing written); what is stored is the caller in every person
/// column, whatever was attempted before.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_server_names_the_requester_and_a_body_cannot() {
    let _guard = test_lock().await;
    let s = stage("body").await;
    let someone_else = s.a.owner.id.to_string();
    for field in [
        "requestedByMemberId",
        "onBehalfOfMemberId",
        "assigneeMemberId",
        "createdByMemberId",
        "actorMemberId",
        "number",
    ] {
        let mut body = json!({"title": "릴리스 노트", "homeChannelId": s.room});
        body[field] = json!(someone_else);
        let (status, answer) = call(
            &s.http,
            Method::POST,
            &items_url(&s.base, s.a.id),
            &s.member_jwt,
            Some(&body),
        )
        .await;
        assert_eq!(status, 400, "{field}: {answer}");
    }
    assert_eq!(
        count_items(&s.su, s.a.id).await,
        0,
        "no refused body wrote a row"
    );
    assert_eq!(
        counter(&s.su, s.a.id).await,
        None,
        "no refused body moved the counter"
    );

    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "  릴리스 노트  ",
    )
    .await;
    let me = s.a.member.id.to_string();
    assert_eq!(item["number"], 1);
    assert_eq!(item["title"], "릴리스 노트");
    assert_eq!(item["state"], "open");
    for key in [
        "assigneeMemberId",
        "requestedByMemberId",
        "onBehalfOfMemberId",
        "createdByMemberId",
    ] {
        assert_eq!(item[key], me, "{key}");
    }
    assert!(item.get("doerMemberId").is_none(), "nobody is doing it yet");
    let stored: (Uuid, Uuid, Uuid) = sqlx::query_as(
        "SELECT requested_by_member_id, on_behalf_of_member_id, assignee_member_id \
           FROM work_item WHERE workspace_id = $1",
    )
    .bind(s.a.id)
    .fetch_one(&s.su)
    .await
    .expect("stored row");
    assert_eq!(stored, (s.a.member.id, s.a.member.id, s.a.member.id));

    // A channel the caller is not in is the same 404 as one that does not exist.
    let hidden = call_bytes(
        &s.http,
        Method::POST,
        &items_url(&s.base, s.a.id),
        &s.member_jwt,
        Some(&json!({"title": "x", "homeChannelId": s.private_room})),
    )
    .await;
    let unknown = call_bytes(
        &s.http,
        Method::POST,
        &items_url(&s.base, s.a.id),
        &s.member_jwt,
        Some(&json!({"title": "x", "homeChannelId": Uuid::new_v4()})),
    )
    .await;
    assert_eq!(hidden.0, 404, "{}", hidden.1);
    assert_eq!(hidden, unknown);
    assert_eq!(count_items(&s.su, s.a.id).await, 1);
}

/// Acceptance 4·5 — a number the caller cannot see, a number that does not exist, and a number
/// that exists only in another workspace give the same status and the same bytes, for reading,
/// closing and reassigning; the list leaves the hidden item out; another workspace's path is
/// refused by scope.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_item_the_caller_cannot_see_answers_like_an_unknown_number() {
    let _guard = test_lock().await;
    let s = stage("hidden").await;
    let b = seed(&s.su, "hidden-b").await;
    let b_room = insert_channel(&s.su, b.id, "public", Some("b-작업"), false, b.owner.id).await;
    join(&s.su, b.id, b_room, b.owner.id).await;
    let b_jwt = login(&s.http, &s.base, b.id, &b.owner).await;
    for title in ["b-1", "b-2", "b-3", "b-4", "b-5"] {
        create_item(&s.http, &s.base, b.id, &b_jwt, b_room, title).await;
    }

    let open = create_item(&s.http, &s.base, s.a.id, &s.owner_jwt, s.room, "공개 작업").await;
    let hidden = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.private_room,
        "비공개 작업",
    )
    .await;
    assert_eq!(
        (open["number"].as_i64(), hidden["number"].as_i64()),
        (Some(1), Some(2))
    );

    // #2 is hidden from the admin and the member, #999 does not exist, #5 exists only in B.
    for (who, jwt) in [("admin", &s.admin_jwt), ("member", &s.member_jwt)] {
        let mut answers = Vec::new();
        for number in [2, 999, 5] {
            let url = item_url(&s.base, s.a.id, number);
            answers.push((
                "GET",
                number,
                call_bytes(&s.http, Method::GET, &url, jwt, None).await,
            ));
            answers.push((
                "close",
                number,
                call_bytes(
                    &s.http,
                    Method::POST,
                    &format!("{url}/close"),
                    jwt,
                    Some(&json!({"state": "done"})),
                )
                .await,
            ));
            answers.push((
                "assignee",
                number,
                call_bytes(
                    &s.http,
                    Method::PUT,
                    &format!("{url}/assignee"),
                    jwt,
                    Some(&json!({"memberId": s.a.member.id})),
                )
                .await,
            ));
        }
        for verb in ["GET", "close", "assignee"] {
            let same: Vec<_> = answers.iter().filter(|(v, _, _)| *v == verb).collect();
            assert_eq!(same[0].2 .0, 404, "{who} {verb} #2: {}", same[0].2 .1);
            for other in &same[1..] {
                assert_eq!(
                    other.2, same[0].2,
                    "{who} {verb}: #{} must answer exactly like the hidden #2",
                    other.1
                );
            }
        }
        let (status, page) =
            call(&s.http, Method::GET, &items_url(&s.base, s.a.id), jwt, None).await;
        assert_eq!(status, 200);
        let numbers: Vec<i64> = page["workItems"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["number"].as_i64().unwrap())
            .collect();
        assert_eq!(numbers, vec![1], "{who} lists only what they can see");
        assert!(
            !page.to_string().contains("비공개 작업"),
            "{who}: no hidden title"
        );
    }
    let (status, page) = call(
        &s.http,
        Method::GET,
        &items_url(&s.base, s.a.id),
        &s.owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        page["workItems"].as_array().unwrap().len(),
        2,
        "the owner sits in both"
    );
    let (status, _) = call(
        &s.http,
        Method::GET,
        &item_url(&s.base, b.id, 1),
        &s.owner_jwt,
        None,
    )
    .await;
    assert_eq!(status, 403, "another workspace's path is refused by scope");
    let hidden_row: (String, Uuid) = sqlx::query_as(
        "SELECT state, assignee_member_id FROM work_item WHERE workspace_id = $1 AND number = 2",
    )
    .bind(s.a.id)
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(
        hidden_row,
        ("open".to_string(), s.a.owner.id),
        "no refused close or reassign touched the hidden item"
    );
}

/// Acceptance 6 — closing and reassigning: the assignee and an admin get 200, any other person
/// who can see the item gets 403 and the row does not move; the new assignee must be a person in
/// the item's channel.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn close_and_reassign_belong_to_the_assignee_and_admins() {
    let _guard = test_lock().await;
    let s = stage("steer").await;
    let first = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "온보딩 문서",
    )
    .await;
    let second = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "알림 점검").await;
    let url = item_url(&s.base, s.a.id, first["number"].as_i64().unwrap());
    let second_url = item_url(&s.base, s.a.id, second["number"].as_i64().unwrap());
    let snapshot = |number: i64| {
        let su = s.su.clone();
        let ws = s.a.id;
        async move {
            sqlx::query_as::<_, (String, Uuid)>(
                "SELECT state, assignee_member_id FROM work_item WHERE workspace_id = $1 AND number = $2",
            )
            .bind(ws)
            .bind(number)
            .fetch_one(&su)
            .await
            .unwrap()
        }
    };

    // Someone who can see it but is neither the assignee nor an admin: 403, nothing moves.
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &format!("{url}/close"),
        &s.other_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 403, "{answer}");
    let (status, answer) = call(
        &s.http,
        Method::PUT,
        &format!("{url}/assignee"),
        &s.other_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 403, "{answer}");
    assert_eq!(snapshot(1).await, ("open".to_string(), s.a.member.id));

    // An agent, an unknown id and a person outside the channel are one 400.
    let outsider = seed_human(&s.su, s.a.id, "member", "윤지아").await;
    let mut refusals = BTreeSet::new();
    for target in [s.a.agent, Uuid::new_v4(), outsider.id] {
        let (status, body) = call_bytes(
            &s.http,
            Method::PUT,
            &format!("{url}/assignee"),
            &s.member_jwt,
            Some(&json!({"memberId": target})),
        )
        .await;
        assert_eq!(status, 400, "{target}: {body}");
        refusals.insert(body);
    }
    assert_eq!(
        refusals.len(),
        1,
        "one answer for every ineligible assignee"
    );
    assert_eq!(snapshot(1).await, ("open".to_string(), s.a.member.id));

    // The admin hands #1 to the other person; the old assignee then may not close it.
    let (status, answer) = call(
        &s.http,
        Method::PUT,
        &format!("{url}/assignee"),
        &s.admin_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(
        answer["workItem"]["assigneeMemberId"],
        s.other.id.to_string()
    );
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &format!("{url}/close"),
        &s.member_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 403, "the former assignee: {answer}");

    // The new assignee closes it.
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &format!("{url}/close"),
        &s.other_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["workItem"]["state"], "done");
    assert_eq!(
        answer["workItem"]["closedByMemberId"],
        s.other.id.to_string()
    );
    let (status, _) = call(
        &s.http,
        Method::POST,
        &format!("{url}/close"),
        &s.other_jwt,
        Some(&json!({"state": "cancelled"})),
    )
    .await;
    assert_eq!(status, 409, "a closed item stays closed");

    // The assignee reassigns their own item; the owner (an admin) cancels another's.
    let (status, answer) = call(
        &s.http,
        Method::PUT,
        &format!("{second_url}/assignee"),
        &s.member_jwt,
        Some(&json!({"memberId": s.a.owner.id})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &format!("{second_url}/close"),
        &s.admin_jwt,
        Some(&json!({"state": "cancelled"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(snapshot(2).await, ("cancelled".to_string(), s.a.owner.id));

    // Every write left its audit row, and no audit row carries the title.
    let first_id: Uuid = first["id"].as_str().unwrap().parse().unwrap();
    let audits: Vec<(String, String)> = sqlx::query_as(
        "SELECT action, detail::text FROM audit_log \
          WHERE workspace_id = $1 AND target_type = 'work_item' AND target_id = $2 \
          ORDER BY created_at, id",
    )
    .bind(s.a.id)
    .bind(first_id)
    .fetch_all(&s.su)
    .await
    .expect("audit rows");
    let actions: Vec<&str> = audits.iter().map(|(action, _)| action.as_str()).collect();
    assert_eq!(
        actions,
        vec![
            "work_item.created",
            "work_item.assignee_changed",
            "work_item.closed"
        ],
        "one audit row per accepted write, none for the refused ones"
    );
    for (action, detail) in &audits {
        assert!(
            !detail.contains("온보딩 문서"),
            "{action} must not carry the title: {detail}"
        );
    }
}

/// Acceptance 5 (numbers) — twenty creates at once in one workspace are numbered 1..=20 exactly,
/// and another workspace starts its own count at 1.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn twenty_concurrent_creates_are_numbered_one_to_twenty() {
    let _guard = test_lock().await;
    let s = stage("burst").await;
    let mut tasks = Vec::new();
    for i in 0..20 {
        let http = s.http.clone();
        let url = items_url(&s.base, s.a.id);
        let jwt = if i % 2 == 0 {
            s.member_jwt.clone()
        } else {
            s.other_jwt.clone()
        };
        let room = s.room;
        tasks.push(tokio::spawn(async move {
            let (status, body) = call(
                &http,
                Method::POST,
                &url,
                &jwt,
                Some(&json!({"title": format!("동시 작업 {i}"), "homeChannelId": room})),
            )
            .await;
            assert_eq!(status, 201, "{body}");
            body["workItem"]["number"].as_i64().unwrap()
        }));
    }
    let mut numbers = Vec::new();
    for task in tasks {
        numbers.push(task.await.expect("create task"));
    }
    numbers.sort_unstable();
    assert_eq!(
        numbers,
        (1..=20).collect::<Vec<i64>>(),
        "no duplicate, no gap"
    );
    assert_eq!(counter(&s.su, s.a.id).await, Some(20));

    let b = seed(&s.su, "burst-b").await;
    let b_room = insert_channel(&s.su, b.id, "public", Some("b-작업"), false, b.owner.id).await;
    join(&s.su, b.id, b_room, b.owner.id).await;
    let b_jwt = login(&s.http, &s.base, b.id, &b.owner).await;
    let first = create_item(&s.http, &s.base, b.id, &b_jwt, b_room, "b-1").await;
    assert_eq!(first["number"], 1, "each workspace counts on its own");
}

/// The other legs of the visibility predicate: a member who left the home channel, and a home
/// channel that was archived, both make the item answer like an unknown number, for reading,
/// closing and reassigning, and drop it from the list. Nothing moves.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_member_who_left_and_an_archived_channel_hide_the_item() {
    let _guard = test_lock().await;
    let s = stage("legs").await;
    let item = create_item(&s.http, &s.base, s.a.id, &s.owner_jwt, s.room, "떠난 뒤").await;
    let number = item["number"].as_i64().unwrap();
    let (status, _) = call(
        &s.http,
        Method::GET,
        &item_url(&s.base, s.a.id, number),
        &s.member_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "seated, the member sees it");

    // Leg 1: the member leaves the home channel.
    sqlx::query("UPDATE membership SET left_at = now() WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3")
        .bind(s.a.id)
        .bind(s.room)
        .bind(s.a.member.id)
        .execute(&s.su)
        .await
        .expect("leave");
    assert_hidden_like_unknown(&s, &s.member_jwt, number, "left member").await;

    // Leg 2: the owner stays seated, but the home channel is archived.
    let archived = insert_channel(
        &s.su,
        s.a.id,
        "public",
        Some("보관-legs"),
        false,
        s.a.owner.id,
    )
    .await;
    join(&s.su, s.a.id, archived, s.a.owner.id).await;
    let kept = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        archived,
        "보관될 작업",
    )
    .await;
    let kept_number = kept["number"].as_i64().unwrap();
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(s.a.id)
        .bind(archived)
        .execute(&s.su)
        .await
        .expect("archive");
    assert_hidden_like_unknown(&s, &s.owner_jwt, kept_number, "archived channel").await;

    // #6101 — the same two legs on create: a home channel the caller left and an archived home
    // channel answer exactly like a channel id that does not exist, and no number is spent.
    let numbers_before = counter(&s.su, s.a.id).await;
    let body = |channel: Uuid| json!({"title": "떠난 뒤 만들기", "homeChannelId": channel});
    let items = items_url(&s.base, s.a.id);
    let unknown = call_bytes(
        &s.http,
        Method::POST,
        &items,
        &s.member_jwt,
        Some(&body(Uuid::new_v4())),
    )
    .await;
    assert_eq!(unknown.0, 404, "{}", unknown.1);
    let left = call_bytes(
        &s.http,
        Method::POST,
        &items,
        &s.member_jwt,
        Some(&body(s.room)),
    )
    .await;
    assert_eq!(
        left, unknown,
        "a channel the caller left is an unknown channel"
    );
    let archived_create = call_bytes(
        &s.http,
        Method::POST,
        &items,
        &s.owner_jwt,
        Some(&body(archived)),
    )
    .await;
    assert_eq!(
        archived_create, unknown,
        "an archived channel is an unknown channel"
    );
    assert_eq!(
        counter(&s.su, s.a.id).await,
        numbers_before,
        "a refused create spends no number"
    );

    let rows: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT state, assignee_member_id FROM work_item WHERE workspace_id = $1 ORDER BY number",
    )
    .bind(s.a.id)
    .fetch_all(&s.su)
    .await
    .unwrap();
    assert_eq!(
        rows,
        vec![
            ("open".to_string(), s.a.owner.id),
            ("open".to_string(), s.a.owner.id)
        ],
        "no refused close or reassign moved a row"
    );
}

async fn assert_hidden_like_unknown(s: &Stage, jwt: &str, number: i64, case: &str) {
    for (verb, method, suffix, body) in [
        ("GET", Method::GET, "", None),
        (
            "close",
            Method::POST,
            "/close",
            Some(json!({"state": "done"})),
        ),
        (
            "assignee",
            Method::PUT,
            "/assignee",
            Some(json!({"memberId": s.other.id})),
        ),
        (
            "edit",
            Method::PATCH,
            "",
            Some(json!({"openStatus": "in_progress"})),
        ),
    ] {
        let hidden = call_bytes(
            &s.http,
            method.clone(),
            &format!("{}{suffix}", item_url(&s.base, s.a.id, number)),
            jwt,
            body.as_ref(),
        )
        .await;
        let unknown = call_bytes(
            &s.http,
            method,
            &format!("{}{suffix}", item_url(&s.base, s.a.id, 999)),
            jwt,
            body.as_ref(),
        )
        .await;
        assert_eq!(hidden.0, 404, "{case} {verb}: {}", hidden.1);
        assert_eq!(
            hidden, unknown,
            "{case} {verb}: hidden must answer like unknown"
        );
    }
    let (status, page) = call(&s.http, Method::GET, &items_url(&s.base, s.a.id), jwt, None).await;
    assert_eq!(status, 200);
    assert!(
        page["workItems"]
            .as_array()
            .unwrap()
            .iter()
            .all(|item| item["number"].as_i64() != Some(number)),
        "{case}: the list leaves #{number} out: {page}"
    );
}

/// The list pages by number: three items, two per page, then the rest; the cursor is the last
/// number of the page, and the last page has no cursor. An unknown query key is a 400.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_list_pages_by_number() {
    let _guard = test_lock().await;
    let s = stage("pages").await;
    for title in ["첫째", "둘째", "셋째"] {
        create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, title).await;
    }
    let numbers = |page: &Value| -> Vec<i64> {
        page["workItems"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| item["number"].as_i64().unwrap())
            .collect()
    };
    let base = items_url(&s.base, s.a.id);
    let (status, first) = call(
        &s.http,
        Method::GET,
        &format!("{base}?limit=2"),
        &s.member_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(numbers(&first), vec![3, 2]);
    assert_eq!(first["nextCursor"], "2");
    let (status, second) = call(
        &s.http,
        Method::GET,
        &format!("{base}?limit=2&cursor=2"),
        &s.member_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{second}");
    assert_eq!(numbers(&second), vec![1]);
    assert!(
        second.get("nextCursor").is_none(),
        "the last page has no cursor: {second}"
    );
    let (status, _) = call(
        &s.http,
        Method::GET,
        &format!("{base}?sort=asc"),
        &s.member_jwt,
        None,
    )
    .await;
    assert_eq!(status, 400, "an unknown query key is refused");
}

/// Planner decision on #6066 r1 M3 — a workspace guest neither creates a work item (403, nothing
/// written, no counter) nor can be handed one (the same 400 as an agent); reading is unchanged.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_guest_neither_creates_nor_takes_a_work_item() {
    let _guard = test_lock().await;
    let s = stage("guest").await;
    let guest = seed_human(&s.su, s.a.id, "member", "한지우").await;
    join(&s.su, s.a.id, s.room, guest.id).await;
    let guest_jwt = login(&s.http, &s.base, s.a.id, &guest).await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.a.id)
    .bind(guest.id)
    .execute(&s.su)
    .await
    .expect("demote to guest");

    let (status, answer) = call(
        &s.http,
        Method::POST,
        &items_url(&s.base, s.a.id),
        &guest_jwt,
        Some(&json!({"title": "게스트 작업", "homeChannelId": s.room})),
    )
    .await;
    assert_eq!(status, 403, "{answer}");
    assert_eq!(
        error_message(&answer),
        "workspace guests cannot create work items"
    );
    assert_eq!(count_items(&s.su, s.a.id).await, 0);
    assert_eq!(counter(&s.su, s.a.id).await, None);

    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "넘기지 못할 작업",
    )
    .await;
    let url = format!(
        "{}/assignee",
        item_url(&s.base, s.a.id, item["number"].as_i64().unwrap())
    );
    let to_guest = call_bytes(
        &s.http,
        Method::PUT,
        &url,
        &s.member_jwt,
        Some(&json!({"memberId": guest.id})),
    )
    .await;
    let to_agent = call_bytes(
        &s.http,
        Method::PUT,
        &url,
        &s.member_jwt,
        Some(&json!({"memberId": s.a.agent})),
    )
    .await;
    assert_eq!(to_guest.0, 400, "{}", to_guest.1);
    assert_eq!(
        to_guest, to_agent,
        "a guest is refused like any ineligible assignee"
    );
    let assignee: Uuid =
        sqlx::query_scalar("SELECT assignee_member_id FROM work_item WHERE workspace_id = $1")
            .bind(s.a.id)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert_eq!(assignee, s.a.member.id);

    let (status, read) = call(
        &s.http,
        Method::GET,
        &item_url(&s.base, s.a.id, item["number"].as_i64().unwrap()),
        &guest_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "a seated guest still reads it: {read}");
}

// ---------------------------------------------------------------------------
// #6101 — the #6066 security review follow-ups
// ---------------------------------------------------------------------------

/// The `work-item-lockdown` block, measured on the database the harness built (every migration, then
/// `bootstrap_roles.sql`): on both tables `momo_app` holds exactly SELECT, INSERT and UPDATE and every
/// other runtime role holds nothing — the BYPASSRLS roles skip RLS, so their privileges are the
/// boundary. 「작업은 지우지 않는다」 is a database fact: a DELETE as the API role is refused. The
/// everyday paths (create, list, read, reassign, close) run as `momo_app` in every other test here.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn only_the_api_reads_creates_and_updates_work_items() {
    let _guard = test_lock().await;
    let s = stage("lockdown").await;
    let drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s:%s has=%s', r.rolname, t.tab, p.priv, \
                       has_table_privilege(r.rolname, 'public.' || t.tab, p.priv)) \
           FROM (VALUES ('momo_app'), ('momo_relay'), ('momo_worker'), ('momo_notifier'), \
                        ('momo_platform_admin'), ('momo_helper_read'), ('momo_memory')) AS r(rolname) \
           CROSS JOIN (VALUES ('work_item'), ('work_item_counter')) AS t(tab) \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), \
                              ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.rolname) \
            AND has_table_privilege(r.rolname, 'public.' || t.tab, p.priv) \
                IS DISTINCT FROM (r.rolname = 'momo_app' AND p.priv IN ('SELECT', 'INSERT', 'UPDATE')) \
          ORDER BY 1",
    )
    .fetch_all(&s.su)
    .await
    .expect("privilege scan");
    assert!(
        drift.is_empty(),
        "privilege drift on the work item tables: {drift:?}"
    );
    let measured: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_roles WHERE rolname IN ('momo_app', 'momo_relay', 'momo_worker', 'momo_notifier')",
    )
    .fetch_one(&s.su)
    .await
    .unwrap();
    assert_eq!(
        measured, 4,
        "the scan saw the API role and the three BYPASSRLS roles"
    );

    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.room,
        "지우지 않는 작업",
    )
    .await;
    let id = Uuid::parse_str(item["id"].as_str().unwrap()).unwrap();
    let mut tx = app_tx(&s.app, s.a.id).await;
    for (sql, bind) in [
        ("DELETE FROM work_item WHERE id = $1", id),
        (
            "DELETE FROM work_item_counter WHERE workspace_id = $1",
            s.a.id,
        ),
    ] {
        match exec_probe(&mut tx, sql, &[bind]).await {
            Err((code, _)) => assert_eq!(code, "42501", "{sql}: permission denied"),
            Ok(()) => panic!("{sql}: the API role deleted a row"),
        }
    }
    tx.rollback().await.unwrap();
    assert_eq!(count_items(&s.su, s.a.id).await, 1);
}

fn repo_file(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path:?}: {error}"))
}

/// The lockdown block is one text in the migration and both role files (the role files run on every
/// deploy, so a copy that drifts would hand a privilege back on the next one), and in each role file
/// it comes after every ALL TABLES grant it narrows.
#[test]
fn the_work_item_lockdown_is_one_text_in_three_files() {
    let block = |relative: &str| {
        let text = repo_file(relative);
        let begin = "-- BEGIN work-item-lockdown";
        let end = "-- END work-item-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        let from = text.find(begin).unwrap();
        let to = text.find(end).unwrap() + end.len();
        let copy = text[from..to].to_string();
        (from, text, copy)
    };
    let (_, _, canonical) = block("server/Migrations/197_work_item_lockdown.sql");
    assert!(canonical.contains("WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT', 'UPDATE']"));
    assert_eq!(canonical.matches("THEN ARRAY[").count(), 1, "one grantee");
    for relative in [
        "infra/rust/sql/bootstrap_roles.sql",
        "infra/rust/sql/bootstrap_runtime_roles.sql",
    ] {
        let (from, text, copy) = block(relative);
        assert_eq!(
            copy, canonical,
            "{relative} drifted from the migration's block"
        );
        let grant = text
            .rfind("ON ALL TABLES IN SCHEMA public")
            .expect("an ALL TABLES grant");
        assert!(
            grant < from,
            "{relative}: the lockdown comes after every ALL TABLES grant"
        );
    }
}

/// ADR-0222 증보 F1.1 — close and reassign belong to the assignee **while an active non-guest
/// member**, or a workspace owner/admin. An assignee demoted to guest is refused like any other
/// member (403, the row unmoved); an admin in the home channel still hands the item on (F1.2). And the
/// create check is an allow list: a caller with no workspace role is refused (403, nothing written).
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_demoted_assignee_and_a_caller_without_a_role_are_refused() {
    let _guard = test_lock().await;
    let s = stage("demoted").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "강등 뒤의 작업",
    )
    .await;
    let url = item_url(&s.base, s.a.id, item["number"].as_i64().unwrap());
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(s.a.id)
    .bind(s.a.member.id)
    .execute(&s.su)
    .await
    .expect("demote the assignee to guest");

    for (verb, method, suffix, body) in [
        ("close", Method::POST, "/close", json!({"state": "done"})),
        (
            "reassign",
            Method::PUT,
            "/assignee",
            json!({"memberId": s.other.id}),
        ),
    ] {
        let (status, answer) = call(
            &s.http,
            method,
            &format!("{url}{suffix}"),
            &s.member_jwt,
            Some(&body),
        )
        .await;
        assert_eq!(status, 403, "{verb}: {answer}");
        assert_eq!(
            error_message(&answer),
            "only the assignee or a workspace admin can do this",
            "{verb}"
        );
    }
    let row: (String, Uuid) =
        sqlx::query_as("SELECT state, assignee_member_id FROM work_item WHERE workspace_id = $1")
            .bind(s.a.id)
            .fetch_one(&s.su)
            .await
            .unwrap();
    assert_eq!(row, ("open".to_string(), s.a.member.id), "nothing moved");

    let (status, answer) = call(
        &s.http,
        Method::PUT,
        &format!("{url}/assignee"),
        &s.admin_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 200, "an admin in the channel hands it on: {answer}");
    assert_eq!(answer["workItem"]["assigneeMemberId"], json!(s.other.id));

    // A person with no workspace role row at all.
    let roleless = seed_human(&s.su, s.a.id, "member", "윤나래").await;
    join(&s.su, s.a.id, s.room, roleless.id).await;
    let roleless_jwt = login(&s.http, &s.base, s.a.id, &roleless).await;
    sqlx::query("DELETE FROM workspace_membership WHERE workspace_id = $1 AND member_id = $2")
        .bind(s.a.id)
        .bind(roleless.id)
        .execute(&s.su)
        .await
        .expect("drop the role row");
    let numbers_before = counter(&s.su, s.a.id).await;
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &items_url(&s.base, s.a.id),
        &roleless_jwt,
        Some(&json!({"title": "역할 없는 작업", "homeChannelId": s.room})),
    )
    .await;
    assert_eq!(status, 403, "{answer}");
    assert_eq!(
        error_message(&answer),
        "only workspace members can create work items"
    );
    assert_eq!(count_items(&s.su, s.a.id).await, 1);
    assert_eq!(counter(&s.su, s.a.id).await, numbers_before);
}

/// An owner's card with every developer scope except the two work scopes.
async fn developer_token(s: &Stage, owner: Uuid) -> String {
    use momo_auth::dev_token::{
        issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY,
    };
    let workspace = s.a.id;
    let card = NewDevCard {
        label: "work-item-doors".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES
            .iter()
            .filter(|scope| !scope.starts_with("dev:work:"))
            .map(|scope| scope.to_string())
            .collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    momo_db::with_tenant_tx(&s.app, workspace, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, workspace, owner, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("the issuing transaction")
    .expect("a card is issuable to an owner")
    .secret
}

/// A work host registered through the real route by an owner, and the key it signs with.
async fn register_work_host(s: &Stage) -> (Uuid, [u8; 32]) {
    use base64::Engine as _;
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let (status, body) = call(
        &s.http,
        Method::POST,
        &format!("{}/v1/workspaces/{}/work-hosts", s.base, s.a.id),
        &s.owner_jwt,
        Some(&json!({
            "scope": "workspace",
            "type": "workd",
            "displayName": "work-item doors host",
            "publicKey": base64::engine::general_purpose::STANDARD.encode(public),
            "capabilities": { "terminal_attach": false },
        })),
    )
    .await;
    assert_eq!(status, 201, "the host is registered: {body}");
    let id = Uuid::parse_str(body["workHost"]["id"].as_str().expect("workHost.id")).unwrap();
    (id, seed)
}

/// A signed (v2) request exactly as a work daemon sends one.
async fn signed(
    s: &Stage,
    seed: &[u8; 32],
    host: Uuid,
    method: Method,
    path: &str,
    body: &[u8],
) -> (u16, String) {
    let digest = momo_wire::signing::sha256_hex(body);
    let request_id = Uuid::new_v4();
    let sent_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    let payload = momo_wire::signing::request_payload(
        method.as_str(),
        path,
        s.a.id,
        host,
        sent_at_ms,
        &digest,
        request_id,
    );
    let signature = momo_wire::signing::sign_base64(seed, &payload).expect("sign");
    let mut request = s
        .http
        .request(method, format!("{}{path}", s.base))
        .header("Authorization", format!("MomoHost {host}"))
        .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
        .header("X-Momo-Work-Host-Signature", signature)
        .header("X-Momo-Work-Host-Request-ID", request_id.to_string());
    if !body.is_empty() {
        request = request
            .header("Content-Type", "application/json")
            .body(body.to_vec());
    }
    let response = request.send().await.expect("signed host request");
    let status = response.status().as_u16();
    (status, response.text().await.unwrap_or_default())
}

/// #6066 security review L12 — the first layer with real credentials on the real router. A token
/// without work scopes and a signed work host, each shown valid on a route its own door opens, are refused creating
/// and listing work items by **their own door's** message (never the handler's), and nothing is
/// written.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_developer_token_and_a_signed_host_are_refused_at_their_doors() {
    let _guard = test_lock().await;
    let s = stage("doors").await;
    let developer = developer_token(&s, s.a.owner.id).await;
    let (host, seed) = register_work_host(&s).await;
    let items_path = format!("/v1/workspaces/{}/work-items", s.a.id);
    let create_body =
        serde_json::to_vec(&json!({"title": "문 앞의 작업", "homeChannelId": s.room})).unwrap();

    // the controls: each credential is good where its door lets it in
    let (status, body) = call_raw(
        &s.http,
        Method::GET,
        &format!(
            "{}/v1/workspaces/{}/channels/{}/messages",
            s.base, s.a.id, s.room
        ),
        &developer,
    )
    .await;
    assert_eq!(status, 200, "the developer token is live: {body}");
    let (status, body) = signed(
        &s,
        &seed,
        host,
        Method::GET,
        &format!(
            "/v1/workspaces/{}/work-hosts/{host}/pending-controls",
            s.a.id
        ),
        b"",
    )
    .await;
    assert_eq!(status, 200, "the host's signature is good: {body}");

    let refusals = [
        (
            "developer token, create",
            call_bytes(
                &s.http,
                Method::POST,
                &items_url(&s.base, s.a.id),
                &developer,
                Some(&json!({"title": "문 앞의 작업", "homeChannelId": s.room})),
            )
            .await,
            403,
            "developer token does not carry the scope this route requires",
        ),
        (
            "developer token, list",
            call_bytes(
                &s.http,
                Method::GET,
                &items_url(&s.base, s.a.id),
                &developer,
                None,
            )
            .await,
            403,
            "developer token does not carry the scope this route requires",
        ),
        (
            "developer token, edit",
            call_bytes(
                &s.http,
                Method::PATCH,
                &item_url(&s.base, s.a.id, 1),
                &developer,
                Some(&json!({"openStatus": "in_progress"})),
            )
            .await,
            403,
            "developer token is not allowed for this route",
        ),
    ];
    for (name, (status, body), want_status, want) in refusals {
        assert_eq!(status.as_u16(), want_status, "{name}: {body}");
        assert!(
            body.contains(want),
            "{name} is refused by its own door: {body}"
        );
        assert!(
            !body.contains("work items require"),
            "{name}: not the handler: {body}"
        );
    }
    for (name, method, payload) in [
        ("signed host, create", Method::POST, create_body.as_slice()),
        ("signed host, list", Method::GET, b"".as_slice()),
    ] {
        let (status, body) = signed(&s, &seed, host, method, &items_path, payload).await;
        assert_eq!(status, 401, "{name}: {body}");
        assert!(
            body.contains("invalid work host request signature"),
            "{name} is refused by its own door: {body}"
        );
    }
    assert_eq!(count_items(&s.su, s.a.id).await, 0);
    assert_eq!(counter(&s.su, s.a.id).await, None);
}

/// Creating a work item has its own per-member budget. The gate sits after sign-in and before the
/// handler: a request the handler turns away (400) spends a unit, the refusal past the limit is a 429
/// with `Retry-After` and writes nothing (not even a number), another person has a budget of their
/// own, and the list on the same path is not budgeted.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn creating_spends_its_own_per_member_budget() {
    let _guard = test_lock().await;
    let s = stage("budget").await;
    let base = start_server(app_state(s.app.clone()).with_rate_limit(
        momo_server::config::RateLimitConfig {
            work_item_create_per_member_limit: 2,
            ..momo_server::config::RateLimitConfig::default()
        },
    ))
    .await;
    let items = items_url(&base, s.a.id);
    let (status, body) = call(
        &s.http,
        Method::POST,
        &items,
        &s.member_jwt,
        Some(&json!({"title": ""})),
    )
    .await;
    assert_eq!(status, 400, "{body}");
    create_item(
        &s.http,
        &base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "예산 안의 작업",
    )
    .await;
    let response = s
        .http
        .post(&items)
        .bearer_auth(&s.member_jwt)
        .json(&json!({"title": "예산 밖의 작업", "homeChannelId": s.room}))
        .send()
        .await
        .expect("third create");
    assert_eq!(response.status(), 429);
    assert!(
        response.headers().contains_key("retry-after"),
        "429 carries Retry-After"
    );
    assert_eq!(
        count_items(&s.su, s.a.id).await,
        1,
        "the refused create wrote nothing"
    );
    assert_eq!(counter(&s.su, s.a.id).await, Some(1), "and spent no number");
    for _ in 0..3 {
        let (status, body) = call(&s.http, Method::GET, &items, &s.member_jwt, None).await;
        assert_eq!(status, 200, "the list is not budgeted: {body}");
    }
    create_item(
        &s.http,
        &base,
        s.a.id,
        &s.other_jwt,
        s.room,
        "다른 사람의 작업",
    )
    .await;

    // #7264 M1: the edit has a budget of its own key space (the create budget is spent above).
    let url = item_url(&base, s.a.id, 1);
    for (i, title) in ["예산 안 고치기 1", "예산 안 고치기 2"]
        .into_iter()
        .enumerate()
    {
        let (status, body) = call(
            &s.http,
            Method::PATCH,
            &url,
            &s.member_jwt,
            Some(&json!({"title": title})),
        )
        .await;
        assert_eq!(status, 200, "edit {i}: {body}");
    }
    let response = s
        .http
        .patch(&url)
        .bearer_auth(&s.member_jwt)
        .json(&json!({"title": "예산 밖 고치기"}))
        .send()
        .await
        .expect("third edit");
    assert_eq!(response.status(), 429);
    assert!(
        response.headers().contains_key("retry-after"),
        "429 carries Retry-After"
    );
    assert_eq!(
        item_fields(&s.su, s.a.id, 1).await.0,
        "예산 안 고치기 2",
        "the refused edit wrote nothing"
    );
}

// ---------------------------------------------------------------------------
// #7264 (ADR-0222 증보 H5 · H7 · H10) — editing and the thin `work_item.changed` frame
// ---------------------------------------------------------------------------

async fn item_fields(
    su: &PgPool,
    ws: Uuid,
    number: i64,
) -> (String, Option<String>, Option<String>, String) {
    sqlx::query_as(
        "SELECT title, open_status, description, state FROM work_item WHERE workspace_id = $1 AND number = $2",
    )
    .bind(ws)
    .bind(number)
    .fetch_one(su)
    .await
    .unwrap()
}

/// The `work_item.changed` outbox payloads for one item, oldest first.
async fn changed_frames(su: &PgPool, ws: Uuid, item_id: &str) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT payload FROM outbox WHERE workspace_id = $1 \
            AND payload->'data'->>'type' = 'work_item.changed' \
            AND payload->'data'->'payload'->>'work_item_id' = $2 ORDER BY id",
    )
    .bind(ws)
    .bind(item_id)
    .fetch_all(su)
    .await
    .unwrap()
}

/// PATCH takes title, description, open status and due date only: a person column or `state` next to
/// a valid field is a 400 with the row unmoved (so it cannot close or reassign); 예정 ↔ 진행 중 is any
/// non-guest who sees the item, text fields the assignee / creator / admin; every changed field is
/// one `server` line naming the field and its actor, never the text; old open rows read 「예정」.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn editing_takes_four_fields_and_logs_each_change() {
    let _guard = test_lock().await;
    let s = stage("edit").await;
    let item = create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.member_jwt,
        s.room,
        "온보딩 문서",
    )
    .await;
    let number = item["number"].as_i64().unwrap();
    let url = item_url(&s.base, s.a.id, number);
    assert_eq!(
        item["openStatus"], "planned",
        "a new item reads 예정: {item}"
    );
    let before = item_fields(&s.su, s.a.id, number).await;

    // A forbidden field beside a valid one: 400, nothing written.
    for body in [
        json!({"title": "바뀐 제목", "assigneeMemberId": s.other.id}),
        json!({"title": "바뀐 제목", "state": "done"}),
        json!({"title": "바뀐 제목", "doerMemberId": s.a.agent}),
        json!({"title": "바뀐 제목", "requestedByMemberId": s.other.id}),
        json!({"title": "바뀐 제목", "createdVia": "dev"}),
        json!({"openStatus": "done"}),
        json!({"openStatus": "cancelled"}),
        json!({"dueDate": "2026-13-01"}),
        json!({"description": "줄\r바꿈"}),
        json!({}),
    ] {
        let (status, answer) = call(&s.http, Method::PATCH, &url, &s.member_jwt, Some(&body)).await;
        assert_eq!(status, 400, "{body}: {answer}");
    }
    assert_eq!(item_fields(&s.su, s.a.id, number).await, before);

    // A non-assignee member moves 예정 → 진행 중, but cannot touch the text fields.
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.other_jwt,
        Some(&json!({"openStatus": "in_progress"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["workItem"]["openStatus"], "in_progress");
    for body in [
        json!({"title": "남의 제목"}),
        json!({"description": "남의 설명"}),
        json!({"dueDate": "2026-12-31"}),
    ] {
        let (status, answer) = call(&s.http, Method::PATCH, &url, &s.other_jwt, Some(&body)).await;
        assert_eq!(status, 403, "{body}: {answer}");
    }
    // A guest who sees the item moves nothing.
    let guest = seed_human(&s.su, s.a.id, "guest", "손님").await;
    join(&s.su, s.a.id, s.room, guest.id).await;
    let guest_jwt = login(&s.http, &s.base, s.a.id, &guest).await;
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &guest_jwt,
        Some(&json!({"openStatus": "planned"})),
    )
    .await;
    assert_eq!(status, 403, "{answer}");

    // The assignee edits the text fields; the description keeps its line break.
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.member_jwt,
        Some(&json!({"title": "온보딩 문서 v2", "description": "첫 줄\n둘째 줄", "dueDate": "2026-12-31"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert_eq!(answer["workItem"]["title"], "온보딩 문서 v2");
    assert_eq!(answer["workItem"]["description"], "첫 줄\n둘째 줄");
    assert_eq!(answer["workItem"]["dueDate"], "2026-12-31");
    assert_eq!(
        answer["workItem"]["assigneeMemberId"],
        s.a.member.id.to_string()
    );
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.admin_jwt,
        Some(&json!({"description": null, "dueDate": null})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        answer["workItem"].get("description").is_none()
            && answer["workItem"].get("dueDate").is_none(),
        "{answer}"
    );

    // One server line per changed field: who and which field, no text.
    let lines: Vec<(String, String, Option<Uuid>, Option<String>)> = sqlx::query_as(
        "SELECT e.code, e.origin, e.actor_member_id, e.body FROM work_item_event e \
           JOIN work_item w ON w.workspace_id = e.workspace_id AND w.id = e.work_item_id \
          WHERE w.workspace_id = $1 AND w.number = $2 ORDER BY e.seq",
    )
    .bind(s.a.id)
    .bind(number)
    .fetch_all(&s.su)
    .await
    .unwrap();
    let other = Some(s.other.id);
    let member = Some(s.a.member.id);
    let admin = Some(s.a.admin.id);
    let want = [
        ("work_item_status_in_progress", other),
        ("work_item_title_changed", member),
        ("work_item_description_changed", member),
        ("work_item_due_date_changed", member),
        ("work_item_description_changed", admin),
        ("work_item_due_date_changed", admin),
    ];
    assert_eq!(lines.len(), want.len(), "{lines:?}");
    for ((code, origin, actor, body), (want_code, want_actor)) in lines.iter().zip(want) {
        assert_eq!(
            (code.as_str(), origin.as_str(), *actor, body.as_deref()),
            (want_code, "server", want_actor, None)
        );
    }

    // Closing clears the open status; a closed item is not edited.
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &format!("{url}/close"),
        &s.member_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(answer["workItem"].get("openStatus").is_none(), "{answer}");
    assert_eq!(item_fields(&s.su, s.a.id, number).await.1, None);
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.member_jwt,
        Some(&json!({"openStatus": "in_progress"})),
    )
    .await;
    assert_eq!(status, 409, "{answer}");
}

/// Create, edit, reassign and close each put exactly one `work_item.changed` frame on the home
/// channel's room: the id and the number only — never the title or the description.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn every_change_puts_one_thin_frame_without_the_title() {
    let _guard = test_lock().await;
    let s = stage("frame").await;
    let title = "비밀-제목-7264";
    let item = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, title).await;
    let id = item["id"].as_str().unwrap().to_string();
    let url = item_url(&s.base, s.a.id, item["number"].as_i64().unwrap());
    assert_eq!(changed_frames(&s.su, s.a.id, &id).await.len(), 1);
    let (status, _) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.member_jwt,
        Some(&json!({"description": "비밀-설명-7264"})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = call(
        &s.http,
        Method::PUT,
        &format!("{url}/assignee"),
        &s.member_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 200);
    let (status, _) = call(
        &s.http,
        Method::POST,
        &format!("{url}/close"),
        &s.other_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200);
    let frames = changed_frames(&s.su, s.a.id, &id).await;
    assert_eq!(frames.len(), 4, "{frames:?}");
    let room = format!(
        "ch:ws{}.{}",
        s.a.id.to_string().to_uppercase(),
        s.room.to_string().to_uppercase()
    );
    for frame in &frames {
        assert_eq!(frame["channel"], room.as_str(), "{frame}");
        let keys: BTreeSet<&str> = frame["data"]["payload"]
            .as_object()
            .unwrap()
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            BTreeSet::from(["work_item_id", "work_item_number"]),
            "{frame}"
        );
        let text = frame.to_string();
        assert!(
            !text.contains("비밀-제목") && !text.contains("비밀-설명"),
            "{frame}"
        );
    }
    let keys: BTreeSet<String> = frames
        .iter()
        .map(|f| f["idempotency_key"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(keys.len(), 4, "each change has its own idempotency key");
}

/// 「칸 · 읽기」 on its own: the database keeps the open status with the open state and the
/// description to its rule, whatever path writes (here the superuser, under every app check).
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn the_database_keeps_the_open_status_with_the_open_state() {
    let _guard = test_lock().await;
    let s = stage("fields").await;
    let closed = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "닫힐 것").await;
    let number = closed["number"].as_i64().unwrap();
    assert_eq!(
        closed["openStatus"], "planned",
        "an item with no stored status reads 예정"
    );
    let (status, answer) = call(
        &s.http,
        Method::POST,
        &format!("{}/close", item_url(&s.base, s.a.id, number)),
        &s.member_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    assert!(answer["workItem"].get("openStatus").is_none(), "{answer}");
    // The database keeps the open status with the open state and the description to its rule
    // (`number` is closed now, `open` is a second, open item).
    let open = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "둘째").await["number"]
        .as_i64()
        .unwrap();
    for (sql, target) in [
        ("UPDATE work_item SET open_status = 'in_progress' WHERE workspace_id = $1 AND number = $2", number),
        ("UPDATE work_item SET description = E'a\\rb' WHERE workspace_id = $1 AND number = $2", open),
        ("UPDATE work_item SET open_status = 'done' WHERE workspace_id = $1 AND number = $2", open),
        ("UPDATE work_item SET state = 'cancelled', closed_at = now(), closed_by_member_id = assignee_member_id, open_status = 'in_progress' WHERE workspace_id = $1 AND number = $2", open),
    ] {
        let err = sqlx::query(sql).bind(s.a.id).bind(target).execute(&s.su).await.expect_err(sql);
        let code = err.as_database_error().and_then(|e| e.code()).map(|c| c.to_string());
        assert_eq!(code.as_deref(), Some("23514"), "{sql}");
    }
    sqlx::query("UPDATE work_item SET open_status = 'in_progress', description = E'a\\nb' WHERE workspace_id = $1 AND number = $2")
        .bind(s.a.id)
        .bind(open)
        .execute(&s.su)
        .await
        .expect("an open item takes 진행 중 and a two-line description");
}

/// The creator who is no longer the assignee still edits the text (the third arm); the server lines
/// read back through the progress log with origin `server` and their actor; and when the log is full
/// the edit is a 409 that takes the field change and the frame back with it (the savepoint).
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn editing_reads_back_and_a_full_log_takes_the_change_back() {
    let _guard = test_lock().await;
    let s = stage("edit-cap").await;
    let item = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "원래 제목").await;
    let id = item["id"].as_str().unwrap().to_string();
    let number = item["number"].as_i64().unwrap();
    let url = item_url(&s.base, s.a.id, number);
    let (status, answer) = call(
        &s.http,
        Method::PUT,
        &format!("{url}/assignee"),
        &s.member_jwt,
        Some(&json!({"memberId": s.other.id})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.member_jwt,
        Some(&json!({"title": "등록한 사람이 고친 제목"})),
    )
    .await;
    assert_eq!(
        status, 200,
        "the creator edits after handing the item on: {answer}"
    );

    let (status, page) = call(
        &s.http,
        Method::GET,
        &format!("{url}/events"),
        &s.other_jwt,
        None,
    )
    .await;
    assert_eq!(status, 200, "{page}");
    let lines: Vec<&Value> = page["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| e["code"] == "work_item_title_changed")
        .collect();
    assert_eq!(lines.len(), 1, "{page}");
    assert_eq!(lines[0]["origin"], "server");
    assert_eq!(lines[0]["kind"], "action");
    assert_eq!(lines[0]["actorMemberId"], s.a.member.id.to_string());
    assert!(lines[0].get("body").is_none_or(Value::is_null), "{page}");

    sqlx::query(
        "INSERT INTO work_item_event (workspace_id, work_item_id, seq, kind, origin) \
         SELECT $1, $2, 1, 'action', 'server' FROM generate_series(1, 400)",
    )
    .bind(s.a.id)
    .bind(Uuid::parse_str(&id).unwrap())
    .execute(&s.su)
    .await
    .expect("fill the non-human part of the log");
    // #7264 M1: the agents' and server lines' share is full, and a person still edits.
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.other_jwt,
        Some(&json!({"title": "에이전트 몫이 찬 뒤"})),
    )
    .await;
    assert_eq!(status, 200, "{answer}");

    // Only a full log on the person's side too (500 in all, 100+ on the person's side) refuses the
    // edit, and the savepoint takes the field change and the frame back with it.
    sqlx::query(
        "INSERT INTO work_item_event (workspace_id, work_item_id, seq, kind, origin, actor_member_id, code) \
         SELECT $1, $2, 1, 'action', 'server', $3, 'work_item_status_planned' FROM generate_series(1, 100)",
    )
    .bind(s.a.id)
    .bind(Uuid::parse_str(&id).unwrap())
    .bind(s.other.id)
    .execute(&s.su)
    .await
    .expect("fill the person's side of the log");
    let frames_before = changed_frames(&s.su, s.a.id, &id).await.len();
    let (status, answer) = call(
        &s.http,
        Method::PATCH,
        &url,
        &s.other_jwt,
        Some(&json!({"title": "꽉 찬 기록 뒤"})),
    )
    .await;
    assert_eq!(status, 409, "{answer}");
    assert_eq!(
        item_fields(&s.su, s.a.id, number).await.0,
        "에이전트 몫이 찬 뒤"
    );
    assert_eq!(
        changed_frames(&s.su, s.a.id, &id).await.len(),
        frames_before
    );
}

/// #7264 M1: a person moving an item back and forth writes lines on the person's side of the cap, so
/// the agents' and server lines' share (400) is still open after it.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn a_person_moving_an_item_does_not_use_up_the_agents_room() {
    let _guard = test_lock().await;
    let s = stage("edit-room").await;
    let item = create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "왔다 갔다").await;
    let id = Uuid::parse_str(item["id"].as_str().unwrap()).unwrap();
    let url = item_url(&s.base, s.a.id, item["number"].as_i64().unwrap());
    sqlx::query(
        "INSERT INTO work_item_event (workspace_id, work_item_id, seq, kind, origin) \
         SELECT $1, $2, 1, 'action', 'server' FROM generate_series(1, 399)",
    )
    .bind(s.a.id)
    .bind(id)
    .execute(&s.su)
    .await
    .expect("399 agent-side lines");
    for status_value in ["in_progress", "planned", "in_progress", "planned"] {
        let (status, answer) = call(
            &s.http,
            Method::PATCH,
            &url,
            &s.other_jwt,
            Some(&json!({"openStatus": status_value})),
        )
        .await;
        assert_eq!(status, 200, "{answer}");
    }
    let mut tx = app_tx(&s.app, s.a.id).await;
    momo_server::routes::work_item_events::enforce_durable_event_cap_in_tx(
        &mut tx,
        s.a.id,
        id,
        momo_server::dto::EventOrigin::Server,
        false,
    )
    .await
    .expect("cap sql")
    .expect("the 400th agent-side line still fits after four edit lines");
    tx.rollback().await.unwrap();

    // Negative pair: a 400th agent-side line (a server line with no code) does fill the share.
    sqlx::query(
        "INSERT INTO work_item_event (workspace_id, work_item_id, seq, kind, origin) \
         VALUES ($1, $2, 1, 'action', 'server')",
    )
    .bind(s.a.id)
    .bind(id)
    .execute(&s.su)
    .await
    .expect("the 400th agent-side line");
    let mut tx = app_tx(&s.app, s.a.id).await;
    let refused = momo_server::routes::work_item_events::enforce_durable_event_cap_in_tx(
        &mut tx,
        s.a.id,
        id,
        momo_server::dto::EventOrigin::Server,
        false,
    )
    .await
    .expect("cap sql");
    assert!(
        refused.is_err(),
        "400 agent-side lines fill the agents' share"
    );
    tx.rollback().await.unwrap();
}

// ---------------------------------------------------------------------------
// #7266 — views, filters, dots and counts (ADR-0222 증보 2026-12-14 H6 · H9)
// ---------------------------------------------------------------------------

/// A run of the stage's agent bound to `item` in `channel` with the given `status`.
async fn bind_run(s: &Stage, item: Uuid, channel: Uuid, status: &str) -> Uuid {
    sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, work_item_id, status) \
         VALUES ($1, $2, $3, $4, $5::run_status) RETURNING id",
    )
    .bind(s.a.id)
    .bind(s.a.agent)
    .bind(channel)
    .bind(item)
    .bind(status)
    .fetch_one(&s.su)
    .await
    .expect("bound run")
}

async fn pending_approval(s: &Stage, run: Uuid, channel: Uuid) {
    sqlx::query(
        "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type) \
         VALUES ($1, $2, $3, $4, 'tool_call')",
    )
    .bind(s.a.id)
    .bind(run)
    .bind(channel)
    .bind(s.a.agent)
    .execute(&s.su)
    .await
    .expect("pending approval");
}

async fn list_page(s: &Stage, jwt: &str, query: &str) -> (u16, Value) {
    let url = format!("{}?{query}", items_url(&s.base, s.a.id));
    let (status, body) = call(&s.http, Method::GET, &url, jwt, None).await;
    (status.as_u16(), body)
}

fn rows(page: &Value) -> Vec<(i64, String)> {
    page["workItems"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| {
            (
                r["number"].as_i64().unwrap(),
                r["activity"].as_str().unwrap().to_string(),
            )
        })
        .collect()
}

/// Acceptance 2 — the dot filter is SQL inside the visible scope: walking `dot=working` one row a
/// page yields exactly the working items, every page full, the cursor never landing on a filtered
/// row; the counts agree; another query's cursor (and the bare number) is a 400.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn filtered_rows_never_leak_through_the_cursor() {
    let _guard = test_lock().await;
    let s = stage("filter-pages").await;
    for n in 1..=5 {
        let item = create_item(
            &s.http,
            &s.base,
            s.a.id,
            &s.member_jwt,
            s.room,
            &format!("일 {n}"),
        )
        .await;
        if n % 2 == 1 {
            bind_run(
                &s,
                item["id"].as_str().unwrap().parse().unwrap(),
                s.room,
                "running",
            )
            .await;
        }
    }
    let mut seen = Vec::new();
    let mut query = "dot=working&limit=1".to_string();
    loop {
        let (status, page) = list_page(&s, &s.member_jwt, &query).await;
        assert_eq!(status, 200, "{page}");
        let got = rows(&page);
        assert_eq!(got.len(), 1, "every page is full: {page}");
        assert_eq!(page["counts"]["open"], 3, "{page}");
        seen.extend(got);
        match page["nextCursor"].as_str() {
            Some(cursor) => query = format!("dot=working&limit=1&cursor={cursor}"),
            None => break,
        }
    }
    let working = |n: i64| (n, "working".to_string());
    assert_eq!(seen, vec![working(5), working(3), working(1)]);
    let (_, first) = list_page(&s, &s.member_jwt, "dot=working&limit=1").await;
    let cursor = first["nextCursor"].as_str().unwrap().to_string();
    for other in [
        format!("dot=approval&cursor={cursor}"),
        format!("cursor={cursor}"),
        "dot=working&cursor=5".into(),
    ] {
        let (status, body) = list_page(&s, &s.member_jwt, &other).await;
        assert_eq!(status, 400, "{other}: {body}");
    }
    let (_, none) = list_page(&s, &s.member_jwt, "dot=none").await;
    assert_eq!(
        rows(&none).iter().map(|r| r.0).collect::<Vec<_>>(),
        vec![4, 2]
    );
    let (_, agents) = list_page(&s, &s.member_jwt, "doer=agent").await;
    assert_eq!(
        rows(&agents).iter().map(|r| r.0).collect::<Vec<_>>(),
        vec![5, 3, 1]
    );
}

/// Acceptance 4 (H6 M4) — a pending card raised in a channel the viewer is not in, or on a run in
/// such a channel, lights no `approval` for that viewer, and the `approval` filter and count leave the
/// item out; the owner, who sits in that channel, sees `approval` (positive control). The visible
/// unfinished run under the hidden card still reads `working` (H6). The `doer` filter does not see the
/// hidden run either (review M2): the item whose only run is hidden is the people's for the member and
/// the agents' for the owner.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_approval_the_viewer_cannot_see_lights_no_dot() {
    let _guard = test_lock().await;
    let s = stage("hidden-card").await;
    let card_hidden =
        create_item(&s.http, &s.base, s.a.id, &s.owner_jwt, s.room, "카드 숨김").await;
    let run_hidden = create_item(&s.http, &s.base, s.a.id, &s.owner_jwt, s.room, "run 숨김").await;
    let id = |v: &Value| -> Uuid { v["id"].as_str().unwrap().parse().unwrap() };
    let run = bind_run(&s, id(&card_hidden), s.room, "running").await;
    pending_approval(&s, run, s.private_room).await;
    let run = bind_run(&s, id(&run_hidden), s.private_room, "running").await;
    pending_approval(&s, run, s.room).await;
    let (status, page) = list_page(&s, &s.member_jwt, "").await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(rows(&page), vec![(2, "none".into()), (1, "working".into())]);
    let (_, filtered) = list_page(&s, &s.member_jwt, "dot=approval").await;
    assert!(rows(&filtered).is_empty(), "{filtered}");
    assert_eq!(filtered["counts"]["open"], 0);
    let (_, owner) = list_page(&s, &s.owner_jwt, "").await;
    assert_eq!(
        rows(&owner),
        vec![(2, "approval".into()), (1, "approval".into())]
    );
    let numbers = |page: &Value| rows(page).iter().map(|r| r.0).collect::<Vec<_>>();
    let (_, agents) = list_page(&s, &s.member_jwt, "doer=agent").await;
    assert_eq!(
        numbers(&agents),
        vec![1],
        "a hidden run is no agent: {agents}"
    );
    assert_eq!(agents["counts"]["open"], 1);
    let (_, people) = list_page(&s, &s.member_jwt, "doer=person").await;
    assert_eq!(numbers(&people), vec![2], "{people}");
    let (_, owner_agents) = list_page(&s, &s.owner_jwt, "doer=agent").await;
    assert_eq!(numbers(&owner_agents), vec![2, 1], "{owner_agents}");
}

/// Review M4 (ADR-0222 증보 H6) — `working` is an unfinished run bound to the item, with or without a
/// job lease; a finished run lights nothing.
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn an_unfinished_run_is_working_and_a_finished_one_is_not() {
    let _guard = test_lock().await;
    let s = stage("unfinished").await;
    for (n, status) in [
        (1, "queued"),
        (2, "succeeded"),
        (3, "paused"),
        (4, "failed"),
    ] {
        let item = create_item(
            &s.http,
            &s.base,
            s.a.id,
            &s.member_jwt,
            s.room,
            &format!("일 {n}"),
        )
        .await;
        bind_run(
            &s,
            item["id"].as_str().unwrap().parse().unwrap(),
            s.room,
            status,
        )
        .await;
    }
    let (status, page) = list_page(&s, &s.member_jwt, "").await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(
        rows(&page),
        vec![
            (4, "none".into()),
            (3, "working".into()),
            (2, "none".into()),
            (1, "working".into())
        ]
    );
}

/// Review M3 — the counts read the same visibility as the rows: an item in a channel the member is
/// not in is counted for neither group; the owner, who sits there, counts it (positive control).
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn counts_leave_out_items_the_viewer_cannot_see() {
    let _guard = test_lock().await;
    let s = stage("hidden-counts").await;
    create_item(&s.http, &s.base, s.a.id, &s.owner_jwt, s.room, "보이는 일").await;
    create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.private_room,
        "숨은 일",
    )
    .await;
    create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.owner_jwt,
        s.private_room,
        "숨은 끝난 일",
    )
    .await;
    let (status, closed) = call(
        &s.http,
        Method::POST,
        &format!("{}/close", item_url(&s.base, s.a.id, 3)),
        &s.owner_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{closed}");
    let (_, member) = list_page(&s, &s.member_jwt, "").await;
    assert_eq!(member["counts"], json!({"open": 1, "done": 0}), "{member}");
    let (_, owner) = list_page(&s, &s.owner_jwt, "").await;
    assert_eq!(owner["counts"], json!({"open": 2, "done": 1}), "{owner}");
}

/// Acceptance 1 · 6 — 「내 작업」 is the caller's; the assignee filter is the team view's only (400
/// in mine); the done group is read apart; someone else's assignee hides the done count (H8).
#[tokio::test]
#[ignore = "needs a real Postgres"]
async fn my_view_and_the_assignee_filter() {
    let _guard = test_lock().await;
    let s = stage("views").await;
    create_item(&s.http, &s.base, s.a.id, &s.member_jwt, s.room, "내 것").await;
    create_item(&s.http, &s.base, s.a.id, &s.other_jwt, s.room, "남의 것").await;
    let (status, closed) = call(
        &s.http,
        Method::POST,
        &format!("{}/close", item_url(&s.base, s.a.id, 1)),
        &s.member_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{closed}");
    let (_, mine) = list_page(&s, &s.member_jwt, "view=mine").await;
    assert!(
        rows(&mine).is_empty(),
        "the closed one is in the done group: {mine}"
    );
    assert_eq!(mine["counts"], json!({"open": 0, "done": 1}));
    let (_, done) = list_page(&s, &s.member_jwt, "view=mine&group=done").await;
    assert_eq!(rows(&done).iter().map(|r| r.0).collect::<Vec<_>>(), vec![1]);
    let (status, _) = list_page(
        &s,
        &s.member_jwt,
        &format!("view=mine&assignee={}", s.other.id),
    )
    .await;
    assert_eq!(status, 400, "no assignee filter in my view");
    let (_, team) = list_page(
        &s,
        &s.member_jwt,
        &format!("view=team&assignee={}", s.other.id),
    )
    .await;
    assert_eq!(rows(&team).iter().map(|r| r.0).collect::<Vec<_>>(), vec![2]);
    assert_eq!(
        team["counts"],
        json!({"open": 1}),
        "no done count for someone else"
    );
    for bad in ["view=all", "dot=red", "due=overdue", "group=cancelled"] {
        let (status, body) = list_page(&s, &s.member_jwt, bad).await;
        assert_eq!(status, 400, "{bad}: {body}");
    }

    // Review M1 (H8): who closed someone else's item, and when, is not on the member's team done
    // row; it is on their own row, and an admin sees it on both.
    create_item(
        &s.http,
        &s.base,
        s.a.id,
        &s.other_jwt,
        s.room,
        "남이 끝낸 것",
    )
    .await;
    let (status, closed) = call(
        &s.http,
        Method::POST,
        &format!("{}/close", item_url(&s.base, s.a.id, 3)),
        &s.other_jwt,
        Some(&json!({"state": "done"})),
    )
    .await;
    assert_eq!(status, 200, "{closed}");
    let closer_keys = |page: &Value, number: i64| -> usize {
        let row = page["workItems"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["number"] == number)
            .unwrap_or_else(|| panic!("#{number} in {page}"));
        ["closedAtMs", "closedByMemberId"]
            .iter()
            .filter(|key| row.get(**key).is_some())
            .count()
    };
    let (_, team_done) = list_page(&s, &s.member_jwt, "view=team&group=done").await;
    assert_eq!(
        closer_keys(&team_done, 3),
        0,
        "someone else's row: {team_done}"
    );
    assert_eq!(closer_keys(&team_done, 1), 2, "my own row: {team_done}");
    let (_, admin_done) = list_page(&s, &s.admin_jwt, "view=team&group=done").await;
    assert_eq!(closer_keys(&admin_done, 3), 2, "an admin: {admin_done}");
    assert_eq!(closer_keys(&admin_done, 1), 2, "an admin: {admin_done}");
}
