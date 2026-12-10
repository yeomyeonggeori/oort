//! #6648 (ADR-0231 D1 · D6 · D7 · ADR-0229 D3) — 파일 묶음 ① 격리 PostgreSQL 적합성 시험.
//!
//! | test | Acceptance | revert that makes it red |
//! |---|---|---|
//! | `channel_files_lists_existing_and_new_complete_newest_first_and_excludes_draft_failed_deleted` | #1 | `CHANNEL_FILE_SOURCE` 또는 `channel_file_where_sql`에서 `a.status = 'complete'`, `a.message_id IS NOT NULL`, `m.state <> 'deleted'` 조건 또는 `ORDER BY m.seq DESC`를 뺌 |
//! | `single_attachment_in_two_collections_keeps_one_original_and_rejects_duplicate_pair` | #2 | `file_collection_item_unique_pair` 유일 제약을 빼거나 중복 참조를 허용 |
//! | `two_workspaces_isolate_reads_writes_and_composite_fk_references_with_negative_control` | #3 | `FORCE ROW LEVEL SECURITY`, `ws_isolation`, 또는 `file_collection_item_attachment_fkey`에서 `workspace_id` 복합 키를 뺌 |
//! | `leaving_channel_erases_channel_names_and_counts_from_vault_search_and_channel_reads` | #4 | `COLLECTION_ITEM_AUTHORIZED_FROM` 또는 `load_channel_file_access_in_tx`에서 `ms.left_at IS NULL` 또는 `NOT EXISTS (any_fci)`를 뺌 |
//! | `private_non_member_below_floor_guest_and_agent_credential_see_zero_names_and_zero_counts` | #5 | 비공개 채널 멤버 확인, `ms.history_from_seq` 하한, `allow_empty_others`, 게스트 보관함 403, 또는 `require_human` / `FullPersonSession` 검사를 뺌 |
//! | `totals_and_pagination_count_readable_only_items_skipping_hidden_collections` | #6 | `visible_collection` 대신 원본 `file_collection` / `file_collection_item`을 세어 가려진 채널 몫을 총수에 더함 |
//! | `workspace_switch_defaults_off_blocks_all_three_reads_and_keeps_existing_attachment_and_message_reads_unchanged` | #7 | `file_collections_enabled` 기본값을 `true`로 바꾸거나 읽기 핸들러에서 스위치 검사를 뺌 |
//! | `new_tables_pass_rls_force_and_lockdown_with_zero_new_bypassrls_roles` | #8 | `ENABLE/FORCE ROW LEVEL SECURITY`, `file-collections-lockdown`을 빼거나 새 `BYPASSRLS` 역할을 추가함 |
//!
//! `#[ignore]` — 격리 PostgreSQL (`DATABASE_URL`)에 신규 `file_collections` migration과
//! `bootstrap_roles.sql`을 적용한 뒤 실행한다:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test file_collections_pg -- --ignored --test-threads=1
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
use momo_server::{build_app, AppState};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "file-collections-pg-signing-secret";
const TEST_PASSWORD: &str = "file-collections-pg-password";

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
    let slug = format!("fc-{hint}-{}", &id.simple().to_string()[..8]);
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

async fn seed_agent_with_bearer(su: &PgPool, workspace: Uuid, owner: Uuid) -> (Uuid, String) {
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
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let bearer = format!("momo_agent_v1.{workspace}.{secret}");
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:read', 'messages:write'], 'fc-agent-test')",
    )
    .bind(workspace)
    .bind(agent)
    .bind(&bearer)
    .execute(su)
    .await
    .expect("seed agent token");
    (agent, bearer)
}

async fn seed_channel(su: &PgPool, workspace: Uuid, kind: &str, name: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let (stored_name, dm_key) = if kind == "dm" {
        (None, Some(format!("dm-{}", id.simple())))
    } else {
        (Some(name), None)
    };
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, $3::channel_kind, $4, $5, $6)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(stored_name)
    .bind(dm_key)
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

async fn join_channel(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    member: Uuid,
    role: &str,
    history_from_seq: Option<i64>,
) {
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role, history_from_seq) \
         VALUES ($1, $2, $3, $4::membership_role, $5)",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .bind(role)
    .bind(history_from_seq)
    .execute(su)
    .await
    .expect("seed membership");
}

#[allow(clippy::too_many_arguments)]
async fn seed_message(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    author: Uuid,
    body: &str,
    root_id: Option<Uuid>,
    created_at: DateTime<Utc>,
    deleted: bool,
) -> (Uuid, i64) {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq",
    )
    .bind(workspace)
    .bind(channel)
    .fetch_one(su)
    .await
    .expect("bump channel_seq");
    let id = Uuid::new_v4();
    let state = if deleted { "deleted" } else { "sent" };
    let deleted_at = deleted.then_some(created_at);
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, root_id, state, created_at, deleted_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9::message_state, $10, $11)",
    )
    .bind(id)
    .bind(workspace)
    .bind(channel)
    .bind(seq)
    .bind(created_at.timestamp_millis())
    .bind(author)
    .bind(body)
    .bind(root_id)
    .bind(state)
    .bind(created_at)
    .bind(deleted_at)
    .execute(su)
    .await
    .expect("seed message");
    (id, seq)
}

#[allow(clippy::too_many_arguments)]
async fn seed_attachment(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    uploader: Uuid,
    message_id: Option<Uuid>,
    message_seq: Option<i64>,
    name: &str,
    mime: &str,
    size_bytes: i64,
    status: &str,
    created_at: DateTime<Utc>,
) -> Uuid {
    let id = Uuid::new_v4();
    let drive_file_id = format!("stub-{}", id.simple());
    sqlx::query(
        "INSERT INTO attachment \
           (id, workspace_id, channel_id, message_id, message_seq, uploader_member_id, \
            drive_file_id, name, mime, size_bytes, status, created_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)",
    )
    .bind(id)
    .bind(workspace)
    .bind(channel)
    .bind(message_id)
    .bind(message_seq)
    .bind(uploader)
    .bind(&drive_file_id)
    .bind(name)
    .bind(mime)
    .bind(size_bytes)
    .bind(status)
    .bind(created_at)
    .execute(su)
    .await
    .expect("seed attachment");
    id
}

async fn seed_collection(
    su: &PgPool,
    workspace: Uuid,
    scope: &str,
    channel: Option<Uuid>,
    name: &str,
    creator: Uuid,
    updated_at: DateTime<Utc>,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO file_collection \
           (id, workspace_id, scope, channel_id, name, kind, created_by_member_id, created_at, updated_at) \
         VALUES ($1, $2, $3, $4, $5, 'manual', $6, $7, $7)",
    )
    .bind(id)
    .bind(workspace)
    .bind(scope)
    .bind(channel)
    .bind(name)
    .bind(creator)
    .bind(updated_at)
    .execute(su)
    .await
    .expect("seed file_collection");
    id
}

async fn seed_collection_item(
    su: &PgPool,
    workspace: Uuid,
    collection_id: Uuid,
    attachment_id: Uuid,
    added_by: Uuid,
    added_at: DateTime<Utc>,
) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO file_collection_item \
           (id, workspace_id, collection_id, attachment_id, added_by_member_id, added_at) \
         VALUES ($1, $2, $3, $4, $5, $6)",
    )
    .bind(id)
    .bind(workspace)
    .bind(collection_id)
    .bind(attachment_id)
    .bind(added_by)
    .bind(added_at)
    .execute(su)
    .await
    .expect("seed file_collection_item");
    id
}

async fn spawn_server(app_pool: PgPool) -> String {
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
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
    assert_eq!(response.status(), StatusCode::OK, "login succeeds");
    let body: Value = response.json().await.expect("login json");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn send_json(
    http: &reqwest::Client,
    method: Method,
    url: &str,
    token: &str,
    payload: Option<Value>,
) -> (StatusCode, Value) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = payload {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("http request");
    let status = resp.status();
    let text = resp.text().await.expect("http body");
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, parsed)
}

async fn set_file_collections_switch(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    owner_token: &str,
    value: Value,
) -> (StatusCode, Value) {
    send_json(
        http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{workspace}/settings"),
        owner_token,
        Some(json!({ "file_collections": value })),
    )
    .await
}

// ---------------------------------------------------------------------------
// Acceptance #1 — channel file list (existing + new newest-first, excludes
// drafts, pending, failed, and deleted messages; filters & cursor pagination)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn channel_files_lists_existing_and_new_complete_newest_first_and_excludes_draft_failed_deleted(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "acc1").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let alice = seed_human(&su, ws, "member", "Alice").await;
    let ch = seed_channel(&su, ws, "public", "files-room", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;
    join_channel(&su, ws, ch, alice.id, "member", None).await;

    let owner_token = login(&http, &base, ws, &owner).await;
    let (sw_status, _) =
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(true)).await;
    assert_eq!(sw_status, StatusCode::OK);

    let t0 = Utc::now() - ChronoDuration::hours(3);
    let t1 = Utc::now() - ChronoDuration::hours(2);
    let t2 = Utc::now() - ChronoDuration::hours(1);

    // 1. Existing/legacy message (seq=1) where attachment.message_seq IS NULL (pre-backfill shape).
    let (m1, s1) = seed_message(&su, ws, ch, owner.id, "legacy post", None, t0, false).await;
    let att_legacy = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        Some(m1),
        None,
        "100%_legacy_report.pdf",
        "application/pdf",
        1024,
        "complete",
        t0,
    )
    .await;

    // 2. Thread reply (seq=2, root_id=m1) uploaded by Alice.
    let (m2, s2) = seed_message(&su, ws, ch, alice.id, "reply doc", Some(m1), t1, false).await;
    let att_reply = seed_attachment(
        &su,
        ws,
        ch,
        alice.id,
        Some(m2),
        Some(s2),
        "design-notes.txt",
        "text/plain",
        512,
        "complete",
        t1,
    )
    .await;

    // 3. Newest message (seq=3) carrying a completed image.
    let (m3, s3) = seed_message(&su, ws, ch, owner.id, "latest png", None, t2, false).await;
    let att_new = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        Some(m3),
        Some(s3),
        "hero-banner.png",
        "image/png",
        4096,
        "complete",
        t2,
    )
    .await;

    // Excluded items (must each contribute 0 rows and 0 to total):
    // - draft (complete, unbound)
    let _draft = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "unsent-draft.pdf",
        "application/pdf",
        100,
        "complete",
        t2,
    )
    .await;
    // - pending upload
    let _pending = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "uploading.pdf",
        "application/pdf",
        100,
        "pending",
        t2,
    )
    .await;
    // - failed upload
    let _failed = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "broken-upload.pdf",
        "application/pdf",
        100,
        "failed",
        t2,
    )
    .await;
    // - deleted message attachment
    let (m_del, s_del) = seed_message(&su, ws, ch, owner.id, "gone", None, t2, true).await;
    let _deleted = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        Some(m_del),
        Some(s_del),
        "deleted-msg-file.pdf",
        "application/pdf",
        100,
        "complete",
        t2,
    )
    .await;

    let url = format!("{base}/v1/workspaces/{ws}/channels/{ch}/files");
    let (status, body) = send_json(&http, Method::GET, &url, &owner_token, None).await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["total"], 3);
    assert_eq!(body["totalCapped"], false);
    assert!(body["nextCursor"].is_null());
    let items = body["items"].as_array().expect("items array");
    assert_eq!(items.len(), 3);
    assert_eq!(items[0]["attachment"]["id"], att_new.to_string());
    assert_eq!(items[0]["message"]["seq"], s3);
    assert_eq!(items[1]["attachment"]["id"], att_reply.to_string());
    assert_eq!(items[1]["message"]["seq"], s2);
    assert_eq!(items[1]["message"]["rootId"], m1.to_string());
    assert_eq!(items[2]["attachment"]["id"], att_legacy.to_string());
    assert_eq!(items[2]["message"]["seq"], s1);

    let serialized = body.to_string();
    for forbidden in [
        "unsent-draft.pdf",
        "uploading.pdf",
        "broken-upload.pdf",
        "deleted-msg-file.pdf",
    ] {
        assert!(
            !serialized.contains(forbidden),
            "excluded file `{forbidden}` leaked into channel file list"
        );
    }

    // Filters: kind, uploaderId, date window, literal LIKE escaping (`%` must not act as wildcard).
    let (st, img_body) = send_json(
        &http,
        Method::GET,
        &format!("{url}?kind=image"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(img_body["total"], 1);
    assert_eq!(
        img_body["items"][0]["attachment"]["id"],
        att_new.to_string()
    );

    let (st, alice_body) = send_json(
        &http,
        Method::GET,
        &format!("{url}?uploaderId={}", alice.id),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(alice_body["total"], 1);
    assert_eq!(
        alice_body["items"][0]["attachment"]["id"],
        att_reply.to_string()
    );

    let (st, literal_pct) = send_json(
        &http,
        Method::GET,
        &format!("{url}?q=100%25_legacy"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(literal_pct["total"], 1);
    assert_eq!(
        literal_pct["items"][0]["attachment"]["id"],
        att_legacy.to_string()
    );

    let (st, range_body) = send_json(
        &http,
        Method::GET,
        &format!(
            "{url}?fromMs={}&toMs={}",
            t1.timestamp_millis() - 1000,
            t1.timestamp_millis() + 1000
        ),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(range_body["total"], 1);
    assert_eq!(
        range_body["items"][0]["attachment"]["id"],
        att_reply.to_string()
    );

    // Keyset pagination + filter-change cursor rejection.
    let (st, p1) = send_json(
        &http,
        Method::GET,
        &format!("{url}?limit=2"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p1["items"].as_array().unwrap().len(), 2);
    let cursor = p1["nextCursor"].as_str().expect("nextCursor").to_string();

    let (st, p2) = send_json(
        &http,
        Method::GET,
        &format!("{url}?limit=2&cursor={cursor}"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(p2["items"].as_array().unwrap().len(), 1);
    assert_eq!(p2["items"][0]["attachment"]["id"], att_legacy.to_string());
    assert!(p2["nextCursor"].is_null());

    let (st, _) = send_json(
        &http,
        Method::GET,
        &format!("{url}?limit=2&kind=image&cursor={cursor}"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(
        st,
        StatusCode::BAD_REQUEST,
        "changed filter must reject cursor"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #2 — single original attachment referenced by two collections +
// duplicate (workspace_id, collection_id, attachment_id) rejected
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn single_attachment_in_two_collections_keeps_one_original_and_rejects_duplicate_pair() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "acc2").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch = seed_channel(&su, ws, "public", "shared-src", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;

    let owner_token = login(&http, &base, ws, &owner).await;
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(true))
            .await
            .0,
        StatusCode::OK
    );

    let now = Utc::now();
    let (msg_id, seq) =
        seed_message(&su, ws, ch, owner.id, "single origin", None, now, false).await;
    let att_id = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        Some(msg_id),
        Some(seq),
        "single-source.pdf",
        "application/pdf",
        2048,
        "complete",
        now,
    )
    .await;

    let col_ch = seed_collection(
        &su,
        ws,
        "channel",
        Some(ch),
        "Channel Bundle",
        owner.id,
        now,
    )
    .await;
    let col_ws = seed_collection(&su, ws, "workspace", None, "Vault Bundle", owner.id, now).await;

    seed_collection_item(&su, ws, col_ch, att_id, owner.id, now).await;
    seed_collection_item(&su, ws, col_ws, att_id, owner.id, now).await;

    let original_count: i64 = sqlx::query_scalar("SELECT count(*) FROM attachment WHERE id = $1")
        .bind(att_id)
        .fetch_one(&su)
        .await
        .expect("count attachment");
    let ref_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM file_collection_item WHERE attachment_id = $1")
            .bind(att_id)
            .fetch_one(&su)
            .await
            .expect("count collection items");
    assert_eq!(
        original_count, 1,
        "original attachment must stay single-copy"
    );
    assert_eq!(ref_count, 2, "two collections must hold two references");

    // Duplicate (workspace_id, collection_id, attachment_id) insert as momo_app -> 23505.
    let dup_err = with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_collection_item \
                   (workspace_id, collection_id, attachment_id, added_by_member_id) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(ws)
            .bind(col_ch)
            .bind(att_id)
            .bind(owner.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("duplicate attachment in same collection must fail unique constraint");
    let sqlstate = match &dup_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(db_err)) => {
            db_err.code().map(|c| c.to_string())
        }
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(sqlstate.as_deref(), Some("23505"));

    // Both read routes expose the same attachment id and original message reference.
    let (st1, ch_body) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/file-collections"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(
        ch_body["collections"][0]["items"][0]["attachment"]["id"],
        att_id.to_string()
    );
    assert_eq!(
        ch_body["collections"][0]["items"][0]["message"]["id"],
        msg_id.to_string()
    );

    let (st2, ws_body) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(
        ws_body["collections"][0]["items"][0]["attachment"]["id"],
        att_id.to_string()
    );
    assert_eq!(
        ws_body["collections"][0]["items"][0]["message"]["id"],
        msg_id.to_string()
    );
}

// ---------------------------------------------------------------------------
// Acceptance #3 — cross-workspace read / write / FK reference all fail,
// same-workspace succeeds, and dropping workspace_id from the composite FK
// makes cross-workspace referencing succeed (negative control)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn two_workspaces_isolate_reads_writes_and_composite_fk_references_with_negative_control() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "acc3-a").await;
    let ws_b = seed_workspace(&su, "acc3-b").await;
    let owner_a = seed_human(&su, ws_a, "owner", "Owner A").await;
    let owner_b = seed_human(&su, ws_b, "owner", "Owner B").await;
    let ch_a = seed_channel(&su, ws_a, "public", "chan-a", owner_a.id).await;
    let ch_b = seed_channel(&su, ws_b, "public", "chan-b", owner_b.id).await;
    join_channel(&su, ws_a, ch_a, owner_a.id, "owner", None).await;
    join_channel(&su, ws_b, ch_b, owner_b.id, "owner", None).await;

    let now = Utc::now();
    let (msg_a, seq_a) = seed_message(&su, ws_a, ch_a, owner_a.id, "msg A", None, now, false).await;
    let (msg_b, seq_b) = seed_message(&su, ws_b, ch_b, owner_b.id, "msg B", None, now, false).await;
    let att_a = seed_attachment(
        &su,
        ws_a,
        ch_a,
        owner_a.id,
        Some(msg_a),
        Some(seq_a),
        "a-secret.pdf",
        "application/pdf",
        1024,
        "complete",
        now,
    )
    .await;
    let att_b = seed_attachment(
        &su,
        ws_b,
        ch_b,
        owner_b.id,
        Some(msg_b),
        Some(seq_b),
        "b-file.pdf",
        "application/pdf",
        1024,
        "complete",
        now,
    )
    .await;

    let col_a = seed_collection(&su, ws_a, "workspace", None, "A Vault", owner_a.id, now).await;
    let item_a = seed_collection_item(&su, ws_a, col_a, att_a, owner_a.id, now).await;
    let col_b = seed_collection(&su, ws_b, "workspace", None, "B Vault", owner_b.id, now).await;

    // 1. Cross-workspace READ as momo_app under ws_b -> 0 rows.
    let (seen_cols, seen_items): (i64, i64) = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            let c: i64 = sqlx::query_scalar("SELECT count(*) FROM file_collection WHERE id = $1")
                .bind(col_a)
                .fetch_one(&mut *conn)
                .await?;
            let i: i64 =
                sqlx::query_scalar("SELECT count(*) FROM file_collection_item WHERE id = $1")
                    .bind(item_a)
                    .fetch_one(&mut *conn)
                    .await?;
            Ok((c, i))
        })
    })
    .await
    .expect("tenant read under ws_b");
    assert_eq!(
        (seen_cols, seen_items),
        (0, 0),
        "RLS must hide ws_a rows from ws_b"
    );

    // HTTP cross-workspace read -> 403.
    let token_b = login(&http, &base, ws_b, &owner_b).await;
    let (st_xws, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_a}/file-collections"),
        &token_b,
        None,
    )
    .await;
    assert_eq!(st_xws, StatusCode::FORBIDDEN);

    // 2. Cross-workspace WRITE as momo_app under ws_b -> RLS violation 42501.
    let write_col_err = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_collection (workspace_id, scope, name, created_by_member_id) \
                 VALUES ($1, 'workspace', 'Forged', $2)",
            )
            .bind(ws_a)
            .bind(owner_a.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("writing ws_a row inside ws_b tx must fail RLS");
    let write_code = match &write_col_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(e)) => e.code().map(|c| c.to_string()),
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(write_code.as_deref(), Some("42501"));

    // 3. Cross-workspace FK REFERENCE as momo_app under ws_b -> FK violation 23503.
    //    (ws_b collection pointing to ws_a attachment)
    let xfk_att_err = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_collection_item \
                   (workspace_id, collection_id, attachment_id, added_by_member_id) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(ws_b)
            .bind(col_b)
            .bind(att_a)
            .bind(owner_b.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("linking ws_b collection to ws_a attachment must fail composite FK");
    let xfk_att_code = match &xfk_att_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(e)) => e.code().map(|c| c.to_string()),
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(xfk_att_code.as_deref(), Some("23503"));

    //    (ws_b item pointing to ws_a collection)
    let xfk_col_err = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_collection_item \
                   (workspace_id, collection_id, attachment_id, added_by_member_id) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(ws_b)
            .bind(col_a)
            .bind(att_b)
            .bind(owner_b.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("linking ws_b item to ws_a collection must fail composite FK");
    let xfk_col_code = match &xfk_col_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(e)) => e.code().map(|c| c.to_string()),
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(xfk_col_code.as_deref(), Some("23503"));

    //    (ws_b channel collection pointing to ws_a channel)
    let xfk_ch_err = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_collection \
                   (workspace_id, scope, channel_id, name, created_by_member_id) \
                 VALUES ($1, 'channel', $2, 'CrossCh', $3)",
            )
            .bind(ws_b)
            .bind(ch_a)
            .bind(owner_b.id)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await
    .expect_err("linking ws_b collection to ws_a channel must fail composite FK");
    let xfk_ch_code = match &xfk_ch_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(e)) => e.code().map(|c| c.to_string()),
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(xfk_ch_code.as_deref(), Some("23503"));

    // 4. Positive control: same-workspace insert + read succeeds as momo_app under ws_b.
    let inserted_b: i64 = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_collection_item \
                   (workspace_id, collection_id, attachment_id, added_by_member_id) \
                 VALUES ($1, $2, $3, $4)",
            )
            .bind(ws_b)
            .bind(col_b)
            .bind(att_b)
            .bind(owner_b.id)
            .execute(&mut *conn)
            .await?;
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM file_collection_item WHERE collection_id = $1 AND attachment_id = $2",
            )
            .bind(col_b)
            .bind(att_b)
            .fetch_one(&mut *conn)
            .await?;
            Ok(count)
        })
    })
    .await
    .expect("same-workspace insert + read succeeds");
    assert_eq!(inserted_b, 1);

    // 5. Negative control for composite FK: in a scratch schema with identical FORCE RLS +
    //    ws_isolation policy, omitting workspace_id from the attachment FK lets ws_b link to
    //    ws_a's attachment (because PG executes FK checks as the table owner, bypassing RLS).
    //    This proves directly that the composite (workspace_id, attachment_id) FK is load-bearing.
    let scratch = format!("fc_fk_neg_{}", &Uuid::new_v4().simple().to_string()[..12]);
    let setup_scratch = async {
        sqlx::query(&format!("CREATE SCHEMA {scratch}"))
            .execute(&su)
            .await?;
        sqlx::query(&format!("GRANT USAGE ON SCHEMA {scratch} TO momo_app"))
            .execute(&su)
            .await?;
        sqlx::query(&format!(
            "CREATE TABLE {scratch}.weak_item ( \
               id UUID PRIMARY KEY DEFAULT gen_random_uuid(), \
               workspace_id UUID NOT NULL REFERENCES public.workspace (id) ON DELETE CASCADE, \
               collection_id UUID NOT NULL, \
               attachment_id UUID NOT NULL REFERENCES public.attachment (id) ON DELETE CASCADE, \
               FOREIGN KEY (workspace_id, collection_id) \
                 REFERENCES public.file_collection (workspace_id, id) ON DELETE CASCADE \
             )"
        ))
        .execute(&su)
        .await?;
        sqlx::query(&format!(
            "ALTER TABLE {scratch}.weak_item ENABLE ROW LEVEL SECURITY"
        ))
        .execute(&su)
        .await?;
        sqlx::query(&format!(
            "ALTER TABLE {scratch}.weak_item FORCE ROW LEVEL SECURITY"
        ))
        .execute(&su)
        .await?;
        sqlx::query(&format!(
            "CREATE POLICY ws_isolation ON {scratch}.weak_item \
               USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) \
               WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid)"
        ))
        .execute(&su)
        .await?;
        sqlx::query(&format!(
            "GRANT SELECT, INSERT ON TABLE {scratch}.weak_item TO momo_app"
        ))
        .execute(&su)
        .await?;
        Ok::<(), sqlx::Error>(())
    }
    .await;
    let scratch_clone = scratch.clone();
    let weak_result = if setup_scratch.is_ok() {
        Some(
            with_tenant_tx(&app, ws_b, move |conn| {
                Box::pin(async move {
                    sqlx::query(&format!(
                        "INSERT INTO {scratch_clone}.weak_item (workspace_id, collection_id, attachment_id) \
                         VALUES ($1, $2, $3)"
                    ))
                    .bind(ws_b)
                    .bind(col_b)
                    .bind(att_a)
                    .execute(&mut *conn)
                    .await?;
                    Ok(())
                })
            })
            .await,
        )
    } else {
        None
    };
    let _ = sqlx::query(&format!("DROP SCHEMA IF EXISTS {scratch} CASCADE"))
        .execute(&su)
        .await;
    setup_scratch.expect("scratch negative control setup");
    assert!(
        weak_result.expect("weak_result").is_ok(),
        "negative control: without workspace_id in the FK, cross-workspace attachment linking \
         bypasses RLS — proving the composite FK on public.file_collection_item is essential"
    );
}

// ---------------------------------------------------------------------------
// Acceptance #4 — leaving a channel removes its file names & counts from
// workspace vault, search, and channel endpoints (N -> 0, counts = 0)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn leaving_channel_erases_channel_names_and_counts_from_vault_search_and_channel_reads() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "acc4").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let alice = seed_human(&su, ws, "member", "Alice").await;

    let ch_alpha = seed_channel(&su, ws, "private", "alpha-room", owner.id).await;
    let ch_beta = seed_channel(&su, ws, "public", "beta-room", owner.id).await;
    join_channel(&su, ws, ch_alpha, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_alpha, alice.id, "member", None).await;
    join_channel(&su, ws, ch_beta, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_beta, alice.id, "member", None).await;

    let owner_token = login(&http, &base, ws, &owner).await;
    let alice_token = login(&http, &base, ws, &alice).await;
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(true))
            .await
            .0,
        StatusCode::OK
    );

    let t1 = Utc::now() - ChronoDuration::minutes(20);
    let t2 = Utc::now() - ChronoDuration::minutes(10);
    let (m_a1, s_a1) = seed_message(
        &su,
        ws,
        ch_alpha,
        owner.id,
        "alpha_canary_phrase roadmap file",
        None,
        t1,
        false,
    )
    .await;
    let att_a1 = seed_attachment(
        &su,
        ws,
        ch_alpha,
        owner.id,
        Some(m_a1),
        Some(s_a1),
        "alpha-secret-roadmap.pdf",
        "application/pdf",
        1024,
        "complete",
        t1,
    )
    .await;
    let (m_a2, s_a2) = seed_message(
        &su,
        ws,
        ch_alpha,
        owner.id,
        "alpha_canary_phrase budget file",
        None,
        t2,
        false,
    )
    .await;
    let att_a2 = seed_attachment(
        &su,
        ws,
        ch_alpha,
        owner.id,
        Some(m_a2),
        Some(s_a2),
        "alpha-secret-budget.pdf",
        "application/pdf",
        2048,
        "complete",
        t2,
    )
    .await;

    let (m_b1, s_b1) =
        seed_message(&su, ws, ch_beta, owner.id, "beta guide", None, t2, false).await;
    let att_b1 = seed_attachment(
        &su,
        ws,
        ch_beta,
        owner.id,
        Some(m_b1),
        Some(s_b1),
        "beta-public-guide.pdf",
        "application/pdf",
        512,
        "complete",
        t2,
    )
    .await;

    let col_alpha_only =
        seed_collection(&su, ws, "workspace", None, "Alpha Only Vault", alice.id, t2).await;
    seed_collection_item(&su, ws, col_alpha_only, att_a1, alice.id, t1).await;
    seed_collection_item(&su, ws, col_alpha_only, att_a2, alice.id, t2).await;

    let col_mixed = seed_collection(&su, ws, "workspace", None, "Mixed Vault", owner.id, t1).await;
    seed_collection_item(&su, ws, col_mixed, att_a1, owner.id, t1).await;
    seed_collection_item(&su, ws, col_mixed, att_b1, owner.id, t2).await;

    // Before leaving ch_alpha: Alice sees N > 0 in vault, vault search, message search, channel files.
    let vault_url = format!("{base}/v1/workspaces/{ws}/file-collections");
    let (st, before_vault) = send_json(&http, Method::GET, &vault_url, &alice_token, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(before_vault["totalCollections"], 2);
    assert_eq!(before_vault["totalItems"], 4);

    let (st, before_q) = send_json(
        &http,
        Method::GET,
        &format!("{vault_url}?q=alpha-secret"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(before_q["totalCollections"], 2);
    assert_eq!(before_q["totalItems"], 3);

    let (st, before_search) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/search/messages?q=alpha_canary_phrase"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert!(
        !before_search["hits"].as_array().unwrap().is_empty(),
        "before leaving, search finds alpha messages"
    );

    // Alice leaves ch_alpha via the real leave endpoint.
    let (st_leave, _) = send_json(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_alpha}/members/me"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st_leave, StatusCode::OK);

    // After leaving ch_alpha: alpha collection name, file names, and counts are ALL 0.
    let (st, after_vault) = send_json(&http, Method::GET, &vault_url, &alice_token, None).await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_vault["totalCollections"], 1);
    assert_eq!(after_vault["totalItems"], 1);
    let cols = after_vault["collections"].as_array().unwrap();
    assert_eq!(cols.len(), 1);
    assert_eq!(cols[0]["id"], col_mixed.to_string());
    assert_eq!(cols[0]["itemCount"], 1);
    assert_eq!(cols[0]["items"].as_array().unwrap().len(), 1);
    assert_eq!(cols[0]["items"][0]["attachment"]["id"], att_b1.to_string());
    let serialized = after_vault.to_string();
    assert!(!serialized.contains("Alpha Only Vault"));
    assert!(!serialized.contains("alpha-secret-roadmap.pdf"));
    assert!(!serialized.contains("alpha-secret-budget.pdf"));
    assert!(!serialized.contains("alpha-room"));

    let (st, after_q) = send_json(
        &http,
        Method::GET,
        &format!("{vault_url}?q=alpha-secret"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_q["collections"].as_array().unwrap().len(), 0);
    assert_eq!(after_q["totalCollections"], 0);
    assert_eq!(after_q["totalItems"], 0);

    let (st, after_ch_filter) = send_json(
        &http,
        Method::GET,
        &format!("{vault_url}?channelId={ch_alpha}"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_ch_filter["collections"].as_array().unwrap().len(), 0);
    assert_eq!(after_ch_filter["totalCollections"], 0);
    assert_eq!(after_ch_filter["totalItems"], 0);

    let (st, after_search) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/search/messages?q=alpha_canary_phrase"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(after_search["hits"].as_array().unwrap().len(), 0);

    let (st_f, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_alpha}/files"),
        &alice_token,
        None,
    )
    .await;
    let (st_c, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_alpha}/file-collections"),
        &alice_token,
        None,
    )
    .await;
    assert_eq!(st_f, StatusCode::NOT_FOUND);
    assert_eq!(st_c, StatusCode::NOT_FOUND);
}

// ---------------------------------------------------------------------------
// Acceptance #5 — private non-member, below-floor guest (and guest on vault),
// agent credential all see 0 names & 0 counts (+ DM / archived channel rules)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn private_non_member_below_floor_guest_and_agent_credential_see_zero_names_and_zero_counts()
{
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "acc5").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let insider = seed_human(&su, ws, "member", "Insider").await;
    let outsider = seed_human(&su, ws, "member", "Outsider").await;
    let guest = seed_human(&su, ws, "guest", "Guest").await;
    let (agent_id, agent_bearer) = seed_agent_with_bearer(&su, ws, owner.id).await;

    // Private channel where ONLY insider is a member (owner & outsider are NOT members).
    let ch_priv = seed_channel(&su, ws, "private", "secret-board", insider.id).await;
    join_channel(&su, ws, ch_priv, insider.id, "owner", None).await;

    // Public channel where guest joins with history_from_seq = 2 and agent is a member.
    let ch_pub = seed_channel(&su, ws, "public", "guest-room", owner.id).await;
    join_channel(&su, ws, ch_pub, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_pub, guest.id, "member", Some(2)).await;
    join_channel(&su, ws, ch_pub, agent_id, "member", None).await;

    // DM channel (ADR-0231 D2: file list allowed, channel collections 404).
    let ch_dm = seed_channel(&su, ws, "dm", "", owner.id).await;
    join_channel(&su, ws, ch_dm, owner.id, "member", None).await;
    join_channel(&su, ws, ch_dm, insider.id, "member", None).await;

    // Archived channel (ADR-0231 D2: remains readable to current members).
    let ch_arch = seed_channel(&su, ws, "public", "archived-room", owner.id).await;
    join_channel(&su, ws, ch_arch, owner.id, "owner", None).await;

    let owner_token = login(&http, &base, ws, &owner).await;
    let insider_token = login(&http, &base, ws, &insider).await;
    let outsider_token = login(&http, &base, ws, &outsider).await;
    let guest_token = login(&http, &base, ws, &guest).await;
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(true))
            .await
            .0,
        StatusCode::OK
    );

    let t1 = Utc::now() - ChronoDuration::minutes(30);
    let t2 = Utc::now() - ChronoDuration::minutes(10);

    // Seed private channel file + channel collection + workspace vault collection.
    let (m_priv, s_priv) =
        seed_message(&su, ws, ch_priv, insider.id, "top secret", None, t1, false).await;
    let att_priv = seed_attachment(
        &su,
        ws,
        ch_priv,
        insider.id,
        Some(m_priv),
        Some(s_priv),
        "board-acquisition-secret.pdf",
        "application/pdf",
        1024,
        "complete",
        t1,
    )
    .await;
    let col_priv_ch = seed_collection(
        &su,
        ws,
        "channel",
        Some(ch_priv),
        "Private Deal Docs",
        insider.id,
        t1,
    )
    .await;
    seed_collection_item(&su, ws, col_priv_ch, att_priv, insider.id, t1).await;
    let col_priv_ws = seed_collection(
        &su,
        ws,
        "workspace",
        None,
        "Board Vault Bundle",
        insider.id,
        t1,
    )
    .await;
    seed_collection_item(&su, ws, col_priv_ws, att_priv, insider.id, t1).await;

    // Seed ch_pub with seq=1 (below guest floor) and seq=2 (at guest floor), plus an empty
    // collection created by owner.
    let (m_g1, s_g1) =
        seed_message(&su, ws, ch_pub, owner.id, "before guest", None, t1, false).await;
    assert_eq!(s_g1, 1);
    let att_g1 = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(m_g1),
        Some(s_g1),
        "pre-join-confidential.pdf",
        "application/pdf",
        512,
        "complete",
        t1,
    )
    .await;
    let col_pre_join = seed_collection(
        &su,
        ws,
        "channel",
        Some(ch_pub),
        "Pre-Join Bundle",
        owner.id,
        t1,
    )
    .await;
    seed_collection_item(&su, ws, col_pre_join, att_g1, owner.id, t1).await;
    let _col_empty_owner = seed_collection(
        &su,
        ws,
        "channel",
        Some(ch_pub),
        "Pre-Join Empty Name",
        owner.id,
        t1,
    )
    .await;

    let (m_g2, s_g2) =
        seed_message(&su, ws, ch_pub, owner.id, "after guest", None, t2, false).await;
    assert_eq!(s_g2, 2);
    let att_g2 = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(m_g2),
        Some(s_g2),
        "post-join-visible.pdf",
        "application/pdf",
        768,
        "complete",
        t2,
    )
    .await;
    let col_post_join = seed_collection(
        &su,
        ws,
        "channel",
        Some(ch_pub),
        "Post-Join Bundle",
        owner.id,
        t2,
    )
    .await;
    seed_collection_item(&su, ws, col_post_join, att_g2, owner.id, t2).await;

    // Seed DM + archived channel files.
    let (m_dm, s_dm) = seed_message(&su, ws, ch_dm, owner.id, "dm file", None, t2, false).await;
    let _att_dm = seed_attachment(
        &su,
        ws,
        ch_dm,
        owner.id,
        Some(m_dm),
        Some(s_dm),
        "dm-receipt.pdf",
        "application/pdf",
        256,
        "complete",
        t2,
    )
    .await;
    let (m_arch, s_arch) =
        seed_message(&su, ws, ch_arch, owner.id, "archived file", None, t1, false).await;
    let _att_arch = seed_attachment(
        &su,
        ws,
        ch_arch,
        owner.id,
        Some(m_arch),
        Some(s_arch),
        "archived-spec.pdf",
        "application/pdf",
        256,
        "complete",
        t1,
    )
    .await;
    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(ch_arch)
        .execute(&su)
        .await
        .expect("archive channel");

    // --- Case A: Private channel non-member (both regular outsider AND workspace owner!) ---
    let unknown_ch = Uuid::new_v4();
    for (label, tok) in [("outsider", &outsider_token), ("owner", &owner_token)] {
        let (st_priv_f, body_priv_f) = send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels/{ch_priv}/files"),
            tok,
            None,
        )
        .await;
        let (st_unk_f, body_unk_f) = send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels/{unknown_ch}/files"),
            tok,
            None,
        )
        .await;
        assert_eq!(st_priv_f, StatusCode::NOT_FOUND, "{label} files 404");
        assert_eq!((st_priv_f, body_priv_f), (st_unk_f, body_unk_f));

        let (st_priv_c, body_priv_c) = send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels/{ch_priv}/file-collections"),
            tok,
            None,
        )
        .await;
        let (st_unk_c, body_unk_c) = send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/channels/{unknown_ch}/file-collections"),
            tok,
            None,
        )
        .await;
        assert_eq!(st_priv_c, StatusCode::NOT_FOUND, "{label} collections 404");
        assert_eq!((st_priv_c, body_priv_c), (st_unk_c, body_unk_c));

        let (st_v, body_v) = send_json(
            &http,
            Method::GET,
            &format!("{base}/v1/workspaces/{ws}/file-collections"),
            tok,
            None,
        )
        .await;
        assert_eq!(st_v, StatusCode::OK, "{label} vault 200 empty");
        assert_eq!(body_v["totalCollections"], 0);
        assert_eq!(body_v["totalItems"], 0);
        assert_eq!(body_v["collections"].as_array().unwrap().len(), 0);
        let s = body_v.to_string();
        assert!(!s.contains("Board Vault Bundle"));
        assert!(!s.contains("board-acquisition-secret.pdf"));
    }
    // Positive control: insider sees private channel files & vault collection.
    let (st_in, body_in) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections"),
        &insider_token,
        None,
    )
    .await;
    assert_eq!(st_in, StatusCode::OK);
    assert_eq!(body_in["totalCollections"], 1);
    assert_eq!(body_in["totalItems"], 1);

    // --- Case B: Guest read floor (history_from_seq = 2, then raised to 3) + vault 403 ---
    let (st_gf, body_gf) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_pub}/files"),
        &guest_token,
        None,
    )
    .await;
    assert_eq!(st_gf, StatusCode::OK);
    assert_eq!(body_gf["total"], 1);
    assert_eq!(body_gf["items"][0]["attachment"]["id"], att_g2.to_string());
    assert!(!body_gf.to_string().contains("pre-join-confidential.pdf"));

    let (st_gc, body_gc) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_pub}/file-collections"),
        &guest_token,
        None,
    )
    .await;
    assert_eq!(st_gc, StatusCode::OK);
    assert_eq!(body_gc["totalCollections"], 1);
    assert_eq!(body_gc["totalItems"], 1);
    assert_eq!(body_gc["collections"][0]["id"], col_post_join.to_string());
    let gc_text = body_gc.to_string();
    assert!(!gc_text.contains("Pre-Join Bundle"));
    assert!(!gc_text.contains("Pre-Join Empty Name"));
    assert!(!gc_text.contains("pre-join-confidential.pdf"));

    // Raise guest floor above all messages -> 0 names, 0 counts.
    sqlx::query(
        "UPDATE membership SET history_from_seq = 3 \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch_pub)
    .bind(guest.id)
    .execute(&su)
    .await
    .expect("raise guest floor");
    let (st_gf0, body_gf0) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_pub}/files"),
        &guest_token,
        None,
    )
    .await;
    assert_eq!(st_gf0, StatusCode::OK);
    assert_eq!(body_gf0["total"], 0);
    assert_eq!(body_gf0["items"].as_array().unwrap().len(), 0);

    let (st_gc0, body_gc0) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_pub}/file-collections"),
        &guest_token,
        None,
    )
    .await;
    assert_eq!(st_gc0, StatusCode::OK);
    assert_eq!(body_gc0["totalCollections"], 0);
    assert_eq!(body_gc0["totalItems"], 0);
    assert_eq!(body_gc0["collections"].as_array().unwrap().len(), 0);

    // Guest on workspace vault -> 403 (0 names, 0 counts).
    let (st_gv, body_gv) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections"),
        &guest_token,
        None,
    )
    .await;
    assert_eq!(st_gv, StatusCode::FORBIDDEN);
    assert!(body_gv.get("collections").is_none());

    // --- Case C: Agent credential on all three routes -> 403 (0 names, 0 counts) ---
    for path in [
        format!("/v1/workspaces/{ws}/channels/{ch_pub}/files"),
        format!("/v1/workspaces/{ws}/channels/{ch_pub}/file-collections"),
        format!("/v1/workspaces/{ws}/file-collections"),
    ] {
        let (st_ag, body_ag) = send_json(
            &http,
            Method::GET,
            &format!("{base}{path}"),
            &agent_bearer,
            None,
        )
        .await;
        assert_eq!(st_ag, StatusCode::FORBIDDEN, "agent refused on {path}");
        assert!(body_ag.get("items").is_none());
        assert!(body_ag.get("collections").is_none());
    }

    // --- DM and archived channel rules (ADR-0231 D2) ---
    let (st_dm_f, body_dm_f) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_dm}/files"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st_dm_f, StatusCode::OK);
    assert_eq!(body_dm_f["total"], 1);

    let (st_dm_c, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_dm}/file-collections"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st_dm_c, StatusCode::NOT_FOUND);

    let (st_arch_f, body_arch_f) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_arch}/files"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st_arch_f, StatusCode::OK);
    assert_eq!(body_arch_f["total"], 1);
}

// ---------------------------------------------------------------------------
// Acceptance #6 — totals count readable items only and pagination skips hidden
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn totals_and_pagination_count_readable_only_items_skipping_hidden_collections() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "acc6").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let viewer = seed_human(&su, ws, "member", "Viewer").await;

    let ch_pub = seed_channel(&su, ws, "public", "visible-room", owner.id).await;
    let ch_hid = seed_channel(&su, ws, "private", "hidden-room", owner.id).await;
    join_channel(&su, ws, ch_pub, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_pub, viewer.id, "member", None).await;
    join_channel(&su, ws, ch_hid, owner.id, "owner", None).await;

    let owner_token = login(&http, &base, ws, &owner).await;
    let viewer_token = login(&http, &base, ws, &viewer).await;
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(true))
            .await
            .0,
        StatusCode::OK
    );

    let t1 = Utc::now() - ChronoDuration::minutes(30);
    let t2 = Utc::now() - ChronoDuration::minutes(20);
    let t3 = Utc::now() - ChronoDuration::minutes(10);

    let (mp1, sp1) = seed_message(&su, ws, ch_pub, owner.id, "p1", None, t1, false).await;
    let ap1 = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(mp1),
        Some(sp1),
        "p1.pdf",
        "application/pdf",
        10,
        "complete",
        t1,
    )
    .await;
    let (mp2, sp2) = seed_message(&su, ws, ch_pub, owner.id, "p2", None, t2, false).await;
    let ap2 = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(mp2),
        Some(sp2),
        "p2.pdf",
        "application/pdf",
        10,
        "complete",
        t2,
    )
    .await;
    let (mp3, sp3) = seed_message(&su, ws, ch_pub, owner.id, "p3", None, t3, false).await;
    let ap3 = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(mp3),
        Some(sp3),
        "p3.pdf",
        "application/pdf",
        10,
        "complete",
        t3,
    )
    .await;
    let (mdel, sdel) = seed_message(&su, ws, ch_pub, owner.id, "del", None, t3, true).await;
    let adel = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(mdel),
        Some(sdel),
        "del.pdf",
        "application/pdf",
        10,
        "complete",
        t3,
    )
    .await;

    let (mh1, sh1) = seed_message(&su, ws, ch_hid, owner.id, "h1", None, t1, false).await;
    let ah1 = seed_attachment(
        &su,
        ws,
        ch_hid,
        owner.id,
        Some(mh1),
        Some(sh1),
        "h1.pdf",
        "application/pdf",
        10,
        "complete",
        t1,
    )
    .await;
    let (mh2, sh2) = seed_message(&su, ws, ch_hid, owner.id, "h2", None, t2, false).await;
    let ah2 = seed_attachment(
        &su,
        ws,
        ch_hid,
        owner.id,
        Some(mh2),
        Some(sh2),
        "h2.pdf",
        "application/pdf",
        10,
        "complete",
        t2,
    )
    .await;

    // Newest (T3): 1 visible + 2 hidden.
    let col_newest =
        seed_collection(&su, ws, "workspace", None, "Visible Newest", owner.id, t3).await;
    seed_collection_item(&su, ws, col_newest, ap3, owner.id, t3).await;
    seed_collection_item(&su, ws, col_newest, ah1, owner.id, t3).await;
    seed_collection_item(&su, ws, col_newest, ah2, owner.id, t3).await;

    // Middle (T2): 2 hidden only -> 0 readable, must be skipped completely.
    let col_hidden =
        seed_collection(&su, ws, "workspace", None, "Hidden Middle", owner.id, t2).await;
    seed_collection_item(&su, ws, col_hidden, ah1, owner.id, t2).await;
    seed_collection_item(&su, ws, col_hidden, ah2, owner.id, t2).await;

    // Oldest (T1): 2 visible + 1 deleted.
    let col_oldest =
        seed_collection(&su, ws, "workspace", None, "Visible Oldest", owner.id, t1).await;
    seed_collection_item(&su, ws, col_oldest, ap1, owner.id, t1).await;
    seed_collection_item(&su, ws, col_oldest, ap2, owner.id, t2).await;
    seed_collection_item(&su, ws, col_oldest, adel, owner.id, t3).await;

    let vault_url = format!("{base}/v1/workspaces/{ws}/file-collections");
    let (st1, p1) = send_json(
        &http,
        Method::GET,
        &format!("{vault_url}?limit=1"),
        &viewer_token,
        None,
    )
    .await;
    assert_eq!(st1, StatusCode::OK);
    assert_eq!(
        p1["totalCollections"], 2,
        "hidden middle collection must not be counted"
    );
    assert_eq!(
        p1["totalItems"], 3,
        "hidden & deleted items must not be counted"
    );
    assert_eq!(p1["collections"][0]["id"], col_newest.to_string());
    assert_eq!(p1["collections"][0]["itemCount"], 1);
    let cursor = p1["nextCursor"].as_str().expect("nextCursor").to_string();

    let (st2, p2) = send_json(
        &http,
        Method::GET,
        &format!("{vault_url}?limit=1&cursor={cursor}"),
        &viewer_token,
        None,
    )
    .await;
    assert_eq!(st2, StatusCode::OK);
    assert_eq!(p2["totalCollections"], 2);
    assert_eq!(p2["totalItems"], 3);
    assert_eq!(p2["collections"][0]["id"], col_oldest.to_string());
    assert_eq!(p2["collections"][0]["itemCount"], 2);
    assert!(p2["nextCursor"].is_null());
    assert!(!p1.to_string().contains("Hidden Middle"));
    assert!(!p2.to_string().contains("Hidden Middle"));
}

// ---------------------------------------------------------------------------
// Acceptance #7 — workspace switch defaults OFF, gates all three reads, and
// preserves existing attachment and message reads
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn workspace_switch_defaults_off_blocks_all_three_reads_and_keeps_existing_attachment_and_message_reads_unchanged(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let base = spawn_server(app).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "acc7").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let member = seed_human(&su, ws, "member", "Member").await;
    let ch = seed_channel(&su, ws, "public", "switch-room", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;
    join_channel(&su, ws, ch, member.id, "member", None).await;

    let now = Utc::now();
    let (m1, s1) = seed_message(&su, ws, ch, owner.id, "hello file", None, now, false).await;
    let _att = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        Some(m1),
        Some(s1),
        "photo.png",
        "image/png",
        1024,
        "complete",
        now,
    )
    .await;

    let owner_token = login(&http, &base, ws, &owner).await;
    let member_token = login(&http, &base, ws, &member).await;

    let three_paths = [
        format!("/v1/workspaces/{ws}/channels/{ch}/files"),
        format!("/v1/workspaces/{ws}/channels/{ch}/file-collections"),
        format!("/v1/workspaces/{ws}/file-collections"),
    ];

    // Default OFF: all 3 new read routes answer 404 file_collections_disabled.
    for path in &three_paths {
        let (st, body) = send_json(
            &http,
            Method::GET,
            &format!("{base}{path}"),
            &owner_token,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "default off on {path}");
        assert_eq!(body["error"]["code"], "file_collections_disabled");
    }

    // Existing message history and channel media list continue working unchanged.
    let (st_msg, msg_body) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st_msg, StatusCode::OK);
    assert_eq!(msg_body["messages"].as_array().unwrap().len(), 1);

    let (st_media, media_body) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/attachments?kind=media"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st_media, StatusCode::OK);
    assert_eq!(media_body["items"].as_array().unwrap().len(), 1);

    // Non-admin cannot toggle the switch; non-boolean values return 400.
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &member_token, json!(true))
            .await
            .0,
        StatusCode::FORBIDDEN
    );
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &owner_token, json!("true"))
            .await
            .0,
        StatusCode::BAD_REQUEST
    );

    // Owner enables switch -> all 3 routes open (200).
    let (st_on, bag_on) =
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(true)).await;
    assert_eq!(st_on, StatusCode::OK);
    assert_eq!(bag_on["file_collections"], json!(true));
    for path in &three_paths {
        let (st, _) = send_json(
            &http,
            Method::GET,
            &format!("{base}{path}"),
            &member_token,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::OK, "enabled on {path}");
    }

    // Owner disables switch -> all 3 routes close again, existing reads stay 200.
    assert_eq!(
        set_file_collections_switch(&http, &base, ws, &owner_token, json!(false))
            .await
            .0,
        StatusCode::OK
    );
    for path in &three_paths {
        let (st, body) = send_json(
            &http,
            Method::GET,
            &format!("{base}{path}"),
            &owner_token,
            None,
        )
        .await;
        assert_eq!(st, StatusCode::NOT_FOUND, "disabled again on {path}");
        assert_eq!(body["error"]["code"], "file_collections_disabled");
    }
    let (st_msg2, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"),
        &owner_token,
        None,
    )
    .await;
    assert_eq!(st_msg2, StatusCode::OK);
}

// ---------------------------------------------------------------------------
// Acceptance #8 — both new tables enforce FORCE RLS + ws_isolation +
// momo_app-only lockdown, with 0 new BYPASSRLS roles
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_collections migration + bootstrap_roles.sql"]
async fn new_tables_pass_rls_force_and_lockdown_with_zero_new_bypassrls_roles() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    for table in ["file_collection", "file_collection_item"] {
        let (rls, force): (bool, bool) = sqlx::query_as(
            "SELECT c.relrowsecurity, c.relforcerowsecurity \
               FROM pg_class c \
               JOIN pg_namespace n ON n.oid = c.relnamespace \
              WHERE n.nspname = 'public' AND c.relname = $1",
        )
        .bind(table)
        .fetch_one(&su)
        .await
        .unwrap_or_else(|e| panic!("table {table} must exist: {e}"));
        assert!(rls, "{table} must have ENABLE ROW LEVEL SECURITY");
        assert!(force, "{table} must have FORCE ROW LEVEL SECURITY");

        let (qual, with_check): (Option<String>, Option<String>) = sqlx::query_as(
            "SELECT qual, with_check FROM pg_policies \
              WHERE schemaname = 'public' AND tablename = $1 AND policyname = 'ws_isolation'",
        )
        .bind(table)
        .fetch_one(&su)
        .await
        .unwrap_or_else(|e| panic!("table {table} must have ws_isolation policy: {e}"));
        assert!(
            qual.as_deref()
                .is_some_and(|s| s.contains("app.workspace_id")),
            "{table}.ws_isolation USING must bind app.workspace_id: {qual:?}"
        );
        assert!(
            with_check
                .as_deref()
                .is_some_and(|s| s.contains("app.workspace_id")),
            "{table}.ws_isolation WITH CHECK must bind app.workspace_id: {with_check:?}"
        );
    }

    let priv_drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s:%s has=%s', r.rolname, c.relname, p.priv, \
                       has_table_privilege(r.rolname, c.oid, p.priv)) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ( \
             'momo_app', 'momo_relay', 'momo_worker', 'momo_notifier', \
             'momo_platform_admin', 'momo_helper_read', 'momo_memory')) AS r \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), \
                              ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p') \
            AND c.relname IN ('file_collection', 'file_collection_item') \
            AND has_table_privilege(r.rolname, c.oid, p.priv) \
                IS DISTINCT FROM (r.rolname = 'momo_app' AND p.priv IN ('SELECT', 'INSERT', 'UPDATE', 'DELETE')) \
          ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("privilege scan");
    assert!(priv_drift.is_empty(), "lockdown drift: {priv_drift:?}");

    let bypass_roles: Vec<String> = sqlx::query_scalar(
        "SELECT rolname FROM pg_roles WHERE rolbypassrls AND NOT rolsuper ORDER BY 1",
    )
    .fetch_all(&su)
    .await
    .expect("query BYPASSRLS roles");
    let allowed_existing = [
        "momo_notifier",
        "momo_platform_admin",
        "momo_relay",
        "momo_worker",
    ];
    let unexpected: Vec<&String> = bypass_roles
        .iter()
        .filter(|role| !allowed_existing.contains(&role.as_str()))
        .collect();
    assert!(
        unexpected.is_empty(),
        "0 new BYPASSRLS roles allowed; found unexpected: {unexpected:?}"
    );
    let app_bypass: bool = sqlx::query_scalar(
        "SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = 'momo_app'",
    )
    .fetch_one(&su)
    .await
    .expect("query momo_app");
    assert!(!app_bypass, "momo_app must stay NOSUPERUSER NOBYPASSRLS");
}
