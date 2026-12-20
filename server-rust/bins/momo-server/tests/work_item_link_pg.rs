//! #7265 (ADR-0222 데이터 계약 「링크」) — 업무 링크 표 · 붙이기 · 확인 · 떼기, real router on a `momo_app`
//! (NOBYPASSRLS) pool.
//!
//! | test | proves | revert that makes it red |
//! |---|---|---|
//! | `the_link_table_is_rls_forced_and_guards_kind_host_and_external_origin` | RLS FORCE + tenant isolation; another host refused by CHECK; `attached_by_kind` must match the member; `external` status refused without `app.github_ingress` (positive control with it); `deployed` never `external`; confirmer is a person and immutable; no DELETE for momo_app; a progress row cannot point at another item's link | drop `work_item_link_url_ck`, the external-origin leg of `work_item_link_guard`, `work_item_link_deployed_agent_ck`, the confirmer leg, `FORCE ROW LEVEL SECURITY`, or narrow `work_item_event_link_fk` to `(workspace_id, ref_link_id)` |
//! | `attach_confirm_detach_over_http_keeps_agent_links_out_of_the_signal` | other host 400 (0 rows); guest 403; non-doer agent 403; duplicate 409; an agent's link with a status moves no signal until a person confirms it, then does; agent bearer cannot confirm (0 changes); agent detaches only its own unconfirmed link; every change writes one progress row (origin by path) + one thin frame | make `COUNTS_FOR_SIGNAL` `true`, drop the doer check, drop the agent detach rule, or skip `record_link_event_in_tx` |
//!
//! `#[ignore]` — needs a real Postgres (superuser `DATABASE_URL`):
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:55265/momo \
//!   cargo test -p momo-server --test work_item_link_pg -- --ignored --test-threads=1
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

/// One statement as momo_app in workspace `ws` (and the GitHub ingress GUC when `ingress`); commits on Ok.
async fn try_app(app: &PgPool, ws: Uuid, ingress: bool, sql: &str) -> Result<u64, sqlx::Error> {
    let mut tx = app_tx(app, ws).await;
    if ingress {
        sqlx::query("SELECT set_config('app.github_ingress', 'on', true)")
            .execute(&mut *tx)
            .await?;
    }
    let done = sqlx::query(sql).execute(&mut *tx).await?;
    tx.commit().await?;
    Ok(done.rows_affected())
}

async fn link_count(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM work_item_link WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("count links")
}

async fn frame_count(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'work_item.event'",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count frames")
}

async fn changed_frame_count(su: &PgPool, ws: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'work_item.changed'",
    )
    .bind(ws)
    .fetch_one(su)
    .await
    .expect("count changed frames")
}

async fn link_events(su: &PgPool, ws: Uuid, item: Uuid) -> Vec<(String, String, Option<Uuid>)> {
    sqlx::query_as(
        "SELECT code, origin, ref_link_id FROM work_item_event \
          WHERE workspace_id = $1 AND work_item_id = $2 AND code LIKE 'link_%' ORDER BY seq",
    )
    .bind(ws)
    .bind(item)
    .fetch_all(su)
    .await
    .expect("link events")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL (superuser) with migrations"]
async fn the_link_table_is_rls_forced_and_guards_kind_host_and_external_origin() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let a = seed_workspace(&su, "wl-a").await;
    let b = seed_workspace(&su, "wl-b").await;
    let room = insert_channel(&su, a.id, "public", Some("links-a"), false, a.owner.id).await;
    join(&su, a.id, room, a.owner.id).await;
    let token = login(&http, &base, a.id, &a.owner).await;
    let (item, _) = create_work_item(&http, &base, a.id, &token, room, "링크 표").await;
    let (other_item, _) = create_work_item(&http, &base, a.id, &token, room, "다른 업무").await;
    let (ws, owner, agent, member) = (a.id, a.owner.id, a.agent_a, a.member.id);

    let human_link = Uuid::new_v4();
    let insert = |id: Uuid, url: &str, by_kind: &str, by: Uuid| {
        format!(
            "INSERT INTO work_item_link (workspace_id, id, work_item_id, system, kind, url, \
               attached_by_kind, attached_by_member_id) \
             VALUES ('{ws}', '{id}', '{item}', 'github', 'pr', '{url}', '{by_kind}', '{by}')"
        )
    };
    try_app(
        &app,
        ws,
        false,
        &insert(
            human_link,
            "https://github.com/acme/app/pull/1",
            "human",
            owner,
        ),
    )
    .await
    .expect("positive control: a person's github.com link");

    // Another host, a look-alike host, a port, an escape, a dot segment, a double slash: CHECK refuses
    // even with the Rust parser bypassed.
    for url in [
        "https://github.com.evil.test/acme/app/pull/2",
        "https://evil.test/acme/app/pull/2",
        "https://github.com:443/acme/app/pull/2",
        "http://github.com/acme/app/pull/2",
        "https://github.com/acme/app/tree/%2e%2e",
        "https://github.com/acme/../pull/2",
        "https://github.com/acme/app/tree/.",
        "https://github.com/acme/app//pull/2",
    ] {
        let refused = try_app(
            &app,
            ws,
            false,
            &insert(Uuid::new_v4(), url, "human", owner),
        )
        .await;
        assert!(refused.is_err(), "{url} must be refused");
    }
    // attached_by_kind must match the member: an agent cannot pass as a person.
    assert!(
        try_app(
            &app,
            ws,
            false,
            &insert(
                Uuid::new_v4(),
                "https://github.com/acme/app/pull/3",
                "human",
                agent
            )
        )
        .await
        .is_err(),
        "an agent cannot attach as 'human'"
    );

    // external status: refused without the ingress GUC, accepted with it (positive control).
    let set_external = format!(
        "UPDATE work_item_link SET state = 'merged', state_origin = 'external', state_at = now(), \
           state_event_id = 'delivery-7265' WHERE workspace_id = '{ws}' AND id = '{human_link}'"
    );
    assert!(
        try_app(&app, ws, false, &set_external).await.is_err(),
        "an unsigned path must not write an external status"
    );
    assert_eq!(
        try_app(&app, ws, true, &set_external)
            .await
            .expect("signed receiver"),
        1
    );
    // deployed is never external (D11), even on the signed path.
    let deployed_external = format!(
        "UPDATE work_item_link SET state = 'deployed', state_event_id = 'delivery-7265b' \
          WHERE workspace_id = '{ws}' AND id = '{human_link}'"
    );
    assert!(
        try_app(&app, ws, true, &deployed_external).await.is_err(),
        "deployed is agent only"
    );

    // Confirmer is a person, once.
    let confirm_by = |who: Uuid| {
        format!(
            "UPDATE work_item_link SET confirmed_by_member_id = '{who}', confirmed_at = now() \
              WHERE workspace_id = '{ws}' AND id = '{human_link}'"
        )
    };
    assert!(
        try_app(&app, ws, false, &confirm_by(agent)).await.is_err(),
        "agent confirmer refused"
    );
    assert_eq!(
        try_app(&app, ws, false, &confirm_by(owner))
            .await
            .expect("person confirms"),
        1
    );
    assert!(
        try_app(&app, ws, false, &confirm_by(member)).await.is_err(),
        "confirmation is immutable"
    );

    // No DELETE for momo_app (detaching is soft).
    let delete =
        format!("DELETE FROM work_item_link WHERE workspace_id = '{ws}' AND id = '{human_link}'");
    assert!(
        try_app(&app, ws, false, &delete).await.is_err(),
        "momo_app holds no DELETE"
    );

    // A progress row cannot point at another item's link.
    let wrong_item_event = format!(
        "INSERT INTO work_item_event (workspace_id, work_item_id, seq, kind, origin, actor_member_id, ref_link_id) \
         VALUES ('{ws}', '{other_item}', 1, 'action', 'server', '{owner}', '{human_link}')"
    );
    assert!(
        try_app(&app, ws, false, &wrong_item_event).await.is_err(),
        "cross-item ref_link_id"
    );
    // Positive control: the same row on the link's own item is accepted.
    let own_item_event = wrong_item_event.replace(&other_item.to_string(), &item.to_string());
    assert_eq!(
        try_app(&app, ws, false, &own_item_event)
            .await
            .expect("same-item ref_link_id"),
        1
    );

    // RLS FORCE: workspace B sees none of A's links; the superuser sees them.
    let seen_from_b: i64 = {
        let mut tx = app_tx(&app, b.id).await;
        sqlx::query_scalar("SELECT count(*) FROM work_item_link")
            .fetch_one(&mut *tx)
            .await
            .expect("count from b")
    };
    assert_eq!(seen_from_b, 0);
    assert_eq!(link_count(&su, ws).await, 1);
    let forced: (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class WHERE oid = 'public.work_item_link'::regclass",
    )
    .fetch_one(&su)
    .await
    .expect("pg_class");
    assert_eq!(forced, (true, true));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL (superuser) with migrations"]
async fn attach_confirm_detach_over_http_keeps_agent_links_out_of_the_signal() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = start_server(app.clone()).await;
    let http = reqwest::Client::new();
    let a = seed_workspace(&su, "wl-http").await;
    let room = insert_channel(&su, a.id, "public", Some("links-http"), false, a.owner.id).await;
    for m in [a.owner.id, a.member.id, a.guest.id, a.agent_a, a.agent_b] {
        join(&su, a.id, room, m).await;
    }
    let owner = login(&http, &base, a.id, &a.owner).await;
    let guest = login(&http, &base, a.id, &a.guest).await;
    let agent = bearer_for_agent(&su, a.id, a.agent_a, 'k').await;
    let other_agent = bearer_for_agent(&su, a.id, a.agent_b, 'q').await;
    let (item, number) = create_work_item(&http, &base, a.id, &owner, room, "PR 붙이기").await;
    let links = format!("{base}/v1/workspaces/{}/work-items/{number}/links", a.id);

    // Other host: 400, 0 rows.
    let (status, _) = call_json(
        &http,
        Method::POST,
        &links,
        &owner,
        Some(&json!({"url": "https://github.com.evil.test/acme/app/pull/9"})),
    )
    .await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(link_count(&su, a.id).await, 0);
    // Guest: 403.
    let (status, _) = call_json(
        &http,
        Method::POST,
        &links,
        &guest,
        Some(&json!({"url": "https://github.com/acme/app/pull/9"})),
    )
    .await;
    assert_eq!(status, StatusCode::FORBIDDEN);

    let frames_before = frame_count(&su, a.id).await;
    let changed_before = changed_frame_count(&su, a.id).await;
    let (status, body) = call_json(
        &http,
        Method::POST,
        &links,
        &owner,
        Some(&json!({"url": "https://github.com/acme/app/pull/9#discussion"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    assert_eq!(body["link"]["url"], "https://github.com/acme/app/pull/9");
    assert_eq!(body["link"]["attachedByKind"], "human");
    assert_eq!(body["link"]["countsForSignal"], true);
    let (status, _) = call_json(
        &http,
        Method::POST,
        &links,
        &owner,
        Some(&json!({"url": "https://github.com/acme/app/pull/9"})),
    )
    .await;
    assert_eq!(status, StatusCode::CONFLICT, "one live link per URL");

    // Not the doer: 403. Then the doer agent attaches with a reported status.
    let pr = json!({"url": "https://github.com/acme/app/pull/10", "state": "merged"});
    let (status, _) = call_json(&http, Method::POST, &links, &agent, Some(&pr)).await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "an agent that is not the doer"
    );
    sqlx::query("UPDATE work_item SET doer_member_id = $2 WHERE workspace_id = $1 AND id = $3")
        .bind(a.id)
        .bind(a.agent_a)
        .bind(item)
        .execute(&su)
        .await
        .expect("make agent_a the doer");
    let (status, body) = call_json(&http, Method::POST, &links, &agent, Some(&pr)).await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let agent_link = body["link"]["id"].as_str().unwrap().to_string();
    assert_eq!(body["link"]["attachedByKind"], "agent");
    assert_eq!(body["link"]["stateOrigin"], "agent");
    assert_eq!(body["link"]["countsForSignal"], false);

    // Before a person confirms: the agent's merged PR moves no signal.
    let (status, list) = call_json(&http, Method::GET, &links, &owner, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(list["links"].as_array().unwrap().len(), 2);
    assert!(
        list.get("signal").is_none(),
        "unconfirmed agent link must not move the signal: {list}"
    );

    // Agent bearer cannot confirm; the link stays unconfirmed.
    let confirm_url = format!("{links}/{agent_link}/confirm");
    let (status, _) = call_json(&http, Method::POST, &confirm_url, &agent, None).await;
    assert!(
        status == StatusCode::FORBIDDEN || status == StatusCode::UNAUTHORIZED,
        "{status}"
    );
    let confirmed: Option<Uuid> = sqlx::query_scalar(
        "SELECT confirmed_by_member_id FROM work_item_link WHERE workspace_id = $1 AND id = $2::uuid",
    )
    .bind(a.id)
    .bind(&agent_link)
    .fetch_one(&su)
    .await
    .expect("read confirmation");
    assert_eq!(confirmed, None);

    // A person confirms: now it counts and the signal is the agent-reported status.
    let (status, body) = call_json(&http, Method::POST, &confirm_url, &owner, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["link"]["countsForSignal"], true);
    // Re-confirming an already confirmed link is an early return: no new frame of either kind.
    let (events_mid, changed_mid) = (
        frame_count(&su, a.id).await,
        changed_frame_count(&su, a.id).await,
    );
    let (status, _) = call_json(&http, Method::POST, &confirm_url, &owner, None).await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(frame_count(&su, a.id).await, events_mid);
    assert_eq!(changed_frame_count(&su, a.id).await, changed_mid);
    let (_, list) = call_json(&http, Method::GET, &links, &owner, None).await;
    assert_eq!(list["signal"]["linkId"], agent_link.as_str());
    assert_eq!(list["signal"]["state"], "merged");
    assert_eq!(list["signal"]["stateOrigin"], "agent");

    // Detach rules: an agent cannot detach a person's or a confirmed link; it detaches its own
    // unconfirmed one; a person detaches any.
    let human_link = list["links"][0]["id"].as_str().unwrap().to_string();
    for id in [&human_link, &agent_link] {
        let (status, _) = call_json(
            &http,
            Method::DELETE,
            &format!("{links}/{id}"),
            &agent,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::FORBIDDEN, "agent detach {id}");
    }
    let (status, body) = call_json(
        &http,
        Method::POST,
        &links,
        &agent,
        Some(&json!({"url": "https://github.com/acme/app/issues/11"})),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "{body}");
    let own = body["link"]["id"].as_str().unwrap().to_string();
    let (status, _) = call_json(
        &http,
        Method::DELETE,
        &format!("{links}/{own}"),
        &other_agent,
        None,
    )
    .await;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "another agent is not the doer"
    );
    let (status, _) = call_json(
        &http,
        Method::DELETE,
        &format!("{links}/{own}"),
        &agent,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (status, _) = call_json(
        &http,
        Method::DELETE,
        &format!("{links}/{human_link}"),
        &owner,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::NO_CONTENT);
    let (_, list) = call_json(&http, Method::GET, &links, &owner, None).await;
    assert_eq!(list["links"].as_array().unwrap().len(), 1);

    // One progress row per change, origin from the path, each with its thin frame.
    let rows = link_events(&su, a.id, item).await;
    let summary: Vec<(&str, &str)> = rows
        .iter()
        .map(|(c, o, _)| (c.as_str(), o.as_str()))
        .collect();
    assert_eq!(
        summary,
        vec![
            ("link_attached", "server"),
            ("link_attached", "agent"),
            ("link_confirmed", "server"),
            ("link_attached", "agent"),
            ("link_detached", "agent"),
            ("link_detached", "server"),
        ]
    );
    assert!(rows.iter().all(|(_, _, link)| link.is_some()));
    assert_eq!(frame_count(&su, a.id).await - frames_before, 6);
    // attach x3 + confirm + detach x2 each emit one thin `work_item.changed` frame in the same tx.
    assert_eq!(changed_frame_count(&su, a.id).await - changed_before, 6);
    // The frame is thin: only the item id and number, never a URL or title.
    let fat: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'work_item.changed' \
            AND (SELECT array_agg(k ORDER BY k) FROM jsonb_object_keys(payload->'data'->'payload') k) \
                IS DISTINCT FROM ARRAY['work_item_id','work_item_number']",
    )
    .bind(a.id)
    .fetch_one(&su)
    .await
    .expect("count fat frames");
    assert_eq!(fat, 0, "work_item.changed carries only id and number");
    // The merged read hands the link rows back with their link id.
    let (status, events) = call_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{}/work-items/{number}/events", a.id),
        &owner,
        None,
    )
    .await;
    assert_eq!(status, StatusCode::OK, "{events}");
    let with_link = events["events"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|e| {
            e["refLinkId"].is_string() && e["code"].as_str().is_some_and(|c| c.starts_with("link_"))
        })
        .count();
    assert_eq!(with_link, 6, "{events}");
}
