//! #6702 (ADR-0231 D1 · D7 · 증보 #6249 1절 · 파일 1) — 파일 묶음 ② 격리 PostgreSQL 적합성 시험.
//!
//! | test | Acceptance | revert that makes it red |
//! |---|---|---|
//! | `two_workspaces_isolate_vault_originals_events_and_composite_fks_with_negative_control` | #1 · #15 | `FORCE RLS`, `ws_isolation`의 `NULLIF(..., '')::uuid`, 또는 `file_vault_original`/`file_collection_event` 복합 FK의 `workspace_id`를 뺌 |
//! | `anchor_channel_readers_and_live_join_leave_without_relogin` | #2 · #3 | `VAULT_ORIGINAL_AUTHORIZED_FROM`/`COLLECTION_ITEM_AUTHORIZED_FROM`에서 기준 채널 멤버(`ms.left_at IS NULL`) 또는 `ms.role <> 'guest'` / `viewer_wm.role <> 'guest'`를 뺌 |
//! | `same_original_in_two_collections_survives_collection_delete_as_one_copy` | #4 | `file_vault_original_attachment_uniq` 또는 단일 원본 참조 계약을 깨뜨림 |
//! | `published_original_survives_uploader_departure_and_reclaim_while_draft_is_reclaimed` | #5 | `NO_OTHER_HOLD_SQL`에서 `file_vault_original` 보유 제외 조건을 빼거나 `VAULT_ORIGINAL_AUTHORIZED_FROM`의 `pub`을 INNER JOIN으로 바꿈 |
//! | `delete_authority_primary_three_succeed_non_authorized_three_refused_zero_changes` | #6 · #8 | `judge_vault_original_delete`의 1차 삭제자 셋/거절 셋 분기 또는 `delete_vault_original_in_tx`의 참조 닫기·`file_collection_event` 기록을 뺌 |
//! | `outside_workspace_admin_fallback_delete_only_when_all_three_primary_deleters_absent_and_redacts_names` | #7 · #8 | `any_primary_deleter_exists` 검사 또는 `WorkspaceAdminFallback`의 파일명·채널명 가림을 뺌 |
//! | `publish_rejects_archived_dm_group_dm_and_non_member_channels_and_accepts_closed_sources` | #9 | `publish_vault_original_in_tx`에서 보관/DM/그룹DM/비멤버 검사 또는 `file_vault_original_source_ck` CHECK를 뺌 |
//! | `totals_and_next_cursor_count_readable_originals_only` | #10 | `list_vault_originals_in_tx` / `visible_collection`의 권한 필터 전에 총수나 `nextCursor`를 계산함 |
//! | `agent_developer_and_signed_work_host_credentials_are_refused_on_read_and_delete` | #11 | 에이전트/개발자/서명 호스트 테이블에 `/file-vault/originals*`를 열거나 `require_human`/`FullPersonSession` 검사를 뺌 |
//! | `workspace_switch_off_closes_vault_routes_while_preserving_existing_attachment_reads_and_reclaim` | #12 | `file_collections_enabled` 스위치 검사 또는 `load_readable_attachment_in_tx`의 `file_vault_original` 제외 조건을 뺌 |
//! | `new_vault_tables_pass_rls_force_lockdown_and_zero_new_bypassrls_roles` | #13 | `ENABLE/FORCE RLS`, `file-vault-originals-lockdown`을 빼거나 새 `BYPASSRLS` 역할을 추가함 |
//! | `hidden_item_add_and_remove_never_advance_revision_or_updated_at_for_non_readers` | #16 | `add_file_collection_item_in_tx`/`remove_file_collection_item_in_tx`가 `file_collection.revision`/`updated_at`을 직접 올리거나 `visible_item_events` 권한 필터를 뺌 |
//! | `collection_item_writes_enforce_channel_membership_and_read_floor` | #17 | `load_authorized_item_source_for_write_in_tx`에서 채널 멤버, DM 차단, 또는 `ms.history_from_seq` 하한 검사를 뺌 |
//! | `confidential_anchor_channel_blocks_vault_reads_and_range_preserves_original_and_delete` | #7827 AC-1 · AC-2 · AC-3 | `VAULT_ORIGINAL_ANCHOR_POLICY_OPEN` 또는 `load_readable_vault_original_attachment_in_tx`의 `content_policy` 검사를 뺌 |
//! | `publish_vault_original_rejects_confidential_and_serializes_concurrent_races` | #7828 AC-1 · AC-2 · AC-3 | `publish_vault_original_in_tx`의 `publish_policy` 기밀 검사 또는 `channel`/`membership`/`channel_file_policy` 잠금을 뺌 |
//!
//! `#[ignore]` — 격리 PostgreSQL (`DATABASE_URL`)에 신규 `file_vault_originals` migration과
//! `bootstrap_roles.sql`을 적용한 뒤 실행한다:
//!
//! ```text
//! DATABASE_URL=postgres://postgres:momo_dev@127.0.0.1:<port>/momo_test \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!   --test file_vault_originals_pg -- --ignored --test-threads=1
//! ```

#![allow(dead_code)]

use std::net::SocketAddr;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use axum::body::Bytes;
use base64::Engine as _;
use chrono::{DateTime, Duration as ChronoDuration, Utc};
use futures::StreamExt;
use momo_auth::dev_token::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY};
use momo_db::sqlx::{self, Row};
use momo_db::tenant::REQUEST_HUMAN_MEMBER;
use momo_db::{with_tenant_tx, PgPool};
use momo_drive::{DriveArchive, DriveContent, DriveError, DriveFile, DriveUploadSession};
use momo_messaging::attachment_reclaim::{sweep_workspace, AttachmentDeleter, UNBOUND_TTL};
use momo_messaging::avatar_reclaim::{DriveDelete, DriveDeleteFuture};
use momo_messaging::{
    add_file_collection_item_in_tx, list_vault_originals_in_tx,
    load_readable_vault_original_attachment_in_tx, load_readable_vault_original_in_tx,
    publish_vault_original_in_tx, remove_file_collection_item_in_tx, FileCollectionItemWriteError,
    VaultFileOriginalFilters, VaultFileSource, VaultOriginalPublishError,
};
use momo_server::{build_app, AppState};
use momo_settings::terminate_workspace_membership_in_tx;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_app_pool_with_max, superuser_pool, test_lock,
};
use reqwest::{Method, StatusCode};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "file-vault-originals-pg-signing-secret";
const TEST_PASSWORD: &str = "file-vault-originals-pg-password";
const FIXTURE_BYTES: &[u8] = b"oort-vault-original-bytes-v1";

// ---------------------------------------------------------------------------
// Recording in-memory DriveArchive + AttachmentDeleter mocks
// ---------------------------------------------------------------------------

#[derive(Debug, Default)]
struct CountingArchive {
    calls: Arc<AtomicUsize>,
}

#[async_trait]
impl DriveArchive for CountingArchive {
    async fn create_resumable_upload(
        &self,
        _channel_id: Uuid,
        _name: &str,
        _mime: &str,
        _size_bytes: i64,
    ) -> Result<DriveUploadSession, DriveError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(DriveError::Unavailable)
    }

    async fn file_metadata(&self, _file_id: &str) -> Result<DriveFile, DriveError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Err(DriveError::Unavailable)
    }

    async fn file_content(
        &self,
        _file_id: &str,
        _max_bytes: i64,
    ) -> Result<DriveContent, DriveError> {
        self.calls.fetch_add(1, Ordering::SeqCst);
        Ok(DriveContent {
            mime: "application/pdf".to_string(),
            size_bytes: FIXTURE_BYTES.len() as i64,
            body: futures::stream::once(async { Ok(Bytes::from_static(FIXTURE_BYTES)) }).boxed(),
        })
    }
}

#[derive(Debug, Default)]
struct RecordingDeleter {
    deleted_ids: Mutex<Vec<String>>,
}

impl RecordingDeleter {
    fn calls(&self) -> Vec<String> {
        self.deleted_ids.lock().expect("deleter lock").clone()
    }
}

impl AttachmentDeleter for RecordingDeleter {
    fn delete<'a>(&'a self, drive_file_id: &'a str) -> DriveDeleteFuture<'a> {
        let id = drive_file_id.to_string();
        Box::pin(async move {
            self.deleted_ids.lock().expect("deleter lock").push(id);
            DriveDelete::Deleted
        })
    }
}

// ---------------------------------------------------------------------------
// Harness & seed helpers
// ---------------------------------------------------------------------------

#[derive(Clone)]
struct Human {
    id: Uuid,
    email: String,
}

async fn spawn_server(app_pool: PgPool) -> (String, Arc<AtomicUsize>) {
    let archive = Arc::new(CountingArchive::default());
    let calls = Arc::clone(&archive.calls);
    let state = AppState::new(
        app_pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_drive(archive);
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let addr: SocketAddr = listener.local_addr().expect("local addr");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    (format!("http://{addr}"), calls)
}

async fn seed_workspace(su: &PgPool, hint: &str) -> Uuid {
    let id = Uuid::new_v4();
    let slug = format!("fvo-{hint}-{}", &id.simple().to_string()[..8]);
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
                 ARRAY['messages:read', 'messages:write'], 'fvo-agent-test')",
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

async fn seed_group_dm(su: &PgPool, workspace: Uuid, name: &str, creator: Uuid) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = format!("group:{id}");
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, created_by) \
         VALUES ($1, $2, 'dm'::channel_kind, $3, $4, $5)",
    )
    .bind(id)
    .bind(workspace)
    .bind(name)
    .bind(&dm_key)
    .bind(creator)
    .execute(su)
    .await
    .expect("seed group dm channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("seed group dm channel_seq");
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
         VALUES ($1, $2, $3, $4::membership_role, $5) \
         ON CONFLICT (channel_id, member_id) \
         DO UPDATE SET role = EXCLUDED.role, left_at = NULL, history_from_seq = EXCLUDED.history_from_seq",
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

async fn leave_channel_sql(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL",
    )
    .bind(workspace)
    .bind(channel)
    .bind(member)
    .execute(su)
    .await
    .expect("mark channel left");
}

async fn seed_message(
    su: &PgPool,
    workspace: Uuid,
    channel: Uuid,
    author: Uuid,
    body: &str,
    created_at: DateTime<Utc>,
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
    sqlx::query(
        "INSERT INTO message \
           (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, body, state, created_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'sent'::message_state, $8)",
    )
    .bind(id)
    .bind(workspace)
    .bind(channel)
    .bind(seq)
    .bind(created_at.timestamp_millis())
    .bind(author)
    .bind(body)
    .bind(created_at)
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
) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let drive_file_id = format!("fvo-stub-{}", id.simple());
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
    (id, drive_file_id)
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

async fn publish_original(
    app: &PgPool,
    workspace: Uuid,
    publisher: Uuid,
    attachment_id: Uuid,
    anchor_channel: Uuid,
    source: VaultFileSource,
) -> Result<momo_messaging::PublishedVaultOriginal, VaultOriginalPublishError> {
    with_tenant_tx(app, workspace, move |conn| {
        Box::pin(async move {
            publish_vault_original_in_tx(
                conn,
                workspace,
                publisher,
                attachment_id,
                anchor_channel,
                source,
                None,
            )
            .await
        })
    })
    .await
    .expect("publish tx db ok")
}

async fn add_item(
    app: &PgPool,
    workspace: Uuid,
    actor: Uuid,
    collection_id: Uuid,
    attachment_id: Uuid,
) -> Result<Uuid, FileCollectionItemWriteError> {
    REQUEST_HUMAN_MEMBER
        .scope(actor, async {
            with_tenant_tx(app, workspace, move |conn| {
                Box::pin(async move {
                    add_file_collection_item_in_tx(
                        conn,
                        workspace,
                        actor,
                        collection_id,
                        attachment_id,
                        None,
                    )
                    .await
                })
            })
            .await
        })
        .await
        .expect("add item tx db ok")
}

async fn remove_item(
    app: &PgPool,
    workspace: Uuid,
    actor: Uuid,
    collection_id: Uuid,
    attachment_id: Uuid,
) -> Result<(), FileCollectionItemWriteError> {
    REQUEST_HUMAN_MEMBER
        .scope(actor, async {
            with_tenant_tx(app, workspace, move |conn| {
                Box::pin(async move {
                    remove_file_collection_item_in_tx(
                        conn,
                        workspace,
                        actor,
                        collection_id,
                        attachment_id,
                    )
                    .await
                })
            })
            .await
        })
        .await
        .expect("remove item tx db ok")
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
) -> (StatusCode, Value, String) {
    let mut req = http.request(method, url).bearer_auth(token);
    if let Some(body) = payload {
        req = req.json(&body);
    }
    let resp = req.send().await.expect("http request");
    let status = resp.status();
    let text = resp.text().await.expect("http body");
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, parsed, text)
}

async fn set_file_collections_switch(
    http: &reqwest::Client,
    base: &str,
    workspace: Uuid,
    owner_token: &str,
    enabled: bool,
) {
    let (status, body, _) = send_json(
        http,
        Method::PATCH,
        &format!("{base}/v1/workspaces/{workspace}/settings"),
        owner_token,
        Some(json!({ "file_collections": enabled })),
    )
    .await;
    assert_eq!(
        status,
        StatusCode::OK,
        "PATCH /settings file_collections={enabled} must succeed: {body}"
    );
}

async fn mint_developer_token(app: &PgPool, ws: Uuid, owner: Uuid) -> String {
    let card = NewDevCard {
        label: "fvo-pg-dev".to_string(),
        tool: DevTool::Cli,
        scopes: DEV_SCOPES.iter().map(|s| s.to_string()).collect(),
        channel_ids: None,
        expires_in_days: 30,
    };
    with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            issue_dev_card_in_tx(conn, ws, owner, &card, FIXED_POLICY)
                .await
                .map_err(momo_db::DbError::from)
        })
    })
    .await
    .expect("dev token tx")
    .expect("dev token issued")
    .secret
}

async fn register_work_host(
    http: &reqwest::Client,
    base: &str,
    ws: Uuid,
    owner_token: &str,
) -> (Uuid, [u8; 32]) {
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let (status, body, _) = send_json(
        http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/work-hosts"),
        owner_token,
        Some(json!({
            "scope": "workspace",
            "type": "workd",
            "displayName": "fvo-pg-host",
            "publicKey": base64::engine::general_purpose::STANDARD.encode(public),
            "capabilities": { "terminal_attach": false },
        })),
    )
    .await;
    assert_eq!(status, StatusCode::CREATED, "register work host: {body}");
    let id = Uuid::parse_str(body["workHost"]["id"].as_str().expect("workHost.id")).unwrap();
    (id, seed)
}

async fn signed_host_request(
    http: &reqwest::Client,
    base: &str,
    method: Method,
    seed: &[u8; 32],
    ws: Uuid,
    host: Uuid,
    path: &str,
) -> (StatusCode, Value) {
    let digest = momo_wire::signing::sha256_hex(b"");
    let request_id = Uuid::new_v4();
    let sent_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .expect("clock")
        .as_millis() as i64;
    let payload = momo_wire::signing::request_payload(
        method.as_str(),
        path,
        ws,
        host,
        sent_at_ms,
        &digest,
        request_id,
    );
    let signature = momo_wire::signing::sign_base64(seed, &payload).expect("sign");
    let resp = http
        .request(method, format!("{base}{path}"))
        .header("Authorization", format!("MomoHost {host}"))
        .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
        .header("X-Momo-Work-Host-Signature", signature)
        .header("X-Momo-Work-Host-Request-ID", request_id.to_string())
        .send()
        .await
        .expect("signed host request");
    let status = resp.status();
    let text = resp.text().await.unwrap_or_default();
    let parsed: Value = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
    (status, parsed)
}

// ---------------------------------------------------------------------------
// AC-1 & AC-15: Tenant isolation (read/write/composite FK + negative control)
// and unset/empty app.workspace_id GUC returning 0 rows (not error)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn two_workspaces_isolate_vault_originals_events_and_composite_fks_with_negative_control() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws_a = seed_workspace(&su, "iso-a").await;
    let ws_b = seed_workspace(&su, "iso-b").await;
    let owner_a = seed_human(&su, ws_a, "owner", "Owner A").await;
    let owner_b = seed_human(&su, ws_b, "owner", "Owner B").await;
    let ch_a = seed_channel(&su, ws_a, "public", "alpha", owner_a.id).await;
    let ch_b = seed_channel(&su, ws_b, "public", "beta", owner_b.id).await;
    join_channel(&su, ws_a, ch_a, owner_a.id, "owner", None).await;
    join_channel(&su, ws_b, ch_b, owner_b.id, "owner", None).await;

    let tok_a = login(&http, &base, ws_a, &owner_a).await;
    let tok_b = login(&http, &base, ws_b, &owner_b).await;
    set_file_collections_switch(&http, &base, ws_a, &tok_a, true).await;
    set_file_collections_switch(&http, &base, ws_b, &tok_b, true).await;

    let now = Utc::now();
    let (att_a, _) = seed_attachment(
        &su,
        ws_a,
        ch_a,
        owner_a.id,
        None,
        None,
        "ws-a-vault.pdf",
        "application/pdf",
        512,
        "complete",
        now,
    )
    .await;
    let (att_b, _) = seed_attachment(
        &su,
        ws_b,
        ch_b,
        owner_b.id,
        None,
        None,
        "ws-b-vault.pdf",
        "application/pdf",
        512,
        "complete",
        now,
    )
    .await;
    let col_a = seed_collection(&su, ws_a, "workspace", None, "Col A", owner_a.id, now).await;

    let orig_a = publish_original(
        &app,
        ws_a,
        owner_a.id,
        att_a,
        ch_a,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("same-workspace publish succeeds");
    add_item(&app, ws_a, owner_a.id, col_a, att_a)
        .await
        .expect("same-workspace item add succeeds");

    // --- AC-15: Unset (fresh backend, NULL) and empty-string ('') app.workspace_id must return 0 rows (not error) ---
    let tables = [
        "file_vault_original",
        "file_collection_event",
        "file_collection",
        "file_collection_item",
    ];
    {
        let fresh_app = momo_app_pool_with_max(1).await;
        let mut conn = fresh_app.acquire().await.expect("acquire fresh momo_app");
        let mut tx = sqlx::Connection::begin(&mut *conn).await.expect("begin");
        let current_unset: Option<String> =
            sqlx::query_scalar("SELECT current_setting('app.workspace_id', true)")
                .fetch_one(&mut *tx)
                .await
                .expect("read unset guc");
        assert!(
            current_unset.is_none(),
            "fresh backend must start with unset app.workspace_id, got {current_unset:?}"
        );
        for table in tables {
            let cnt: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
                .fetch_one(&mut *tx)
                .await
                .unwrap_or_else(|e| panic!("unset GUC SELECT on {table} must not error: {e}"));
            assert_eq!(cnt, 0, "unset GUC must see 0 rows on {table}");
        }
        sqlx::query("SELECT set_config('app.workspace_id', '', true)")
            .execute(&mut *tx)
            .await
            .expect("empty guc");
        let current_empty: Option<String> =
            sqlx::query_scalar("SELECT current_setting('app.workspace_id', true)")
                .fetch_one(&mut *tx)
                .await
                .expect("read empty guc");
        assert_eq!(current_empty.as_deref(), Some(""));
        for table in tables {
            let cnt: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
                .fetch_one(&mut *tx)
                .await
                .unwrap_or_else(|e| panic!("empty GUC SELECT on {table} must not error: {e}"));
            assert_eq!(cnt, 0, "empty GUC must see 0 rows on {table}");
        }
        let insert_empty_err = sqlx::query(
            "INSERT INTO file_vault_original \
               (workspace_id, attachment_id, source, anchor_channel_id, published_by_member_id) \
             VALUES ($1, $2, 'direct_upload', $3, $4)",
        )
        .bind(ws_a)
        .bind(att_a)
        .bind(ch_a)
        .bind(owner_a.id)
        .execute(&mut *tx)
        .await
        .expect_err("empty GUC INSERT must be rejected by RLS");
        assert_eq!(
            insert_empty_err
                .as_database_error()
                .and_then(|e| e.code())
                .as_deref(),
            Some("42501"),
            "empty GUC INSERT fails with RLS 42501"
        );
        tx.rollback().await.expect("rollback");
    }

    // Positive control: binding ws_a GUC sees >= 1 row on all four tables.
    with_tenant_tx(&app, ws_a, move |conn| {
        Box::pin(async move {
            for table in tables {
                let cnt: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table}"))
                    .fetch_one(&mut *conn)
                    .await?;
                assert!(
                    cnt >= 1,
                    "ws_a GUC positive control must see rows in {table}"
                );
            }
            Ok::<_, momo_db::DbError>(())
        })
    })
    .await
    .expect("ws_a positive control");

    // --- AC-1: Cross-workspace read fails (0 rows / 404), write fails (42501), cross-ws FK fails (23503) ---
    let orig_a_id = orig_a.id;
    with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            let fvo_cnt: i64 =
                sqlx::query_scalar("SELECT count(*) FROM file_vault_original WHERE id = $1")
                    .bind(orig_a_id)
                    .fetch_one(&mut *conn)
                    .await?;
            assert_eq!(fvo_cnt, 0, "ws_b must read 0 rows of ws_a's original");

            let ev_cnt: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM file_collection_event WHERE vault_original_id = $1",
            )
            .bind(orig_a_id)
            .fetch_one(&mut *conn)
            .await?;
            assert_eq!(ev_cnt, 0, "ws_b must read 0 rows of ws_a's event");
            Ok::<_, momo_db::DbError>(())
        })
    })
    .await
    .expect("ws_b read isolation");

    let rls_write_err = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_vault_original \
                   (workspace_id, attachment_id, source, anchor_channel_id, published_by_member_id) \
                 VALUES ($1, $2, 'direct_upload', $3, $4)",
            )
            .bind(ws_a)
            .bind(att_b)
            .bind(ch_a)
            .bind(owner_a.id)
            .execute(&mut *conn)
            .await?;
            Ok::<_, momo_db::DbError>(())
        })
    })
    .await
    .expect_err("ws_b tx inserting ws_a row must fail RLS WITH CHECK");
    let rls_write_code = match &rls_write_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(e)) => e.code().map(|c| c.to_string()),
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(rls_write_code.as_deref(), Some("42501"));

    // Cross-workspace FK rejected under momo_app (even though workspace_id = ws_b passes RLS WITH CHECK).
    let app_fk_att_err = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO file_vault_original \
                   (workspace_id, attachment_id, source, anchor_channel_id, published_by_member_id) \
                 VALUES ($1, $2, 'direct_upload', $3, $4)",
            )
            .bind(ws_b)
            .bind(att_a)
            .bind(ch_b)
            .bind(owner_b.id)
            .execute(&mut *conn)
            .await?;
            Ok::<_, momo_db::DbError>(())
        })
    })
    .await
    .expect_err("momo_app ws_b tx linking ws_a attachment must fail composite FK");
    let app_fk_att_code = match &app_fk_att_err {
        momo_db::DbError::Sqlx(sqlx::Error::Database(e)) => e.code().map(|c| c.to_string()),
        other => panic!("expected DB error, got {other:?}"),
    };
    assert_eq!(app_fk_att_code.as_deref(), Some("23503"));

    // HTTP cross-workspace checks.
    let (st_list_b, body_list_b, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_b}/file-vault/originals"),
        &tok_b,
        None,
    )
    .await;
    assert_eq!(st_list_b, StatusCode::OK);
    assert_eq!(body_list_b["total"], 0);
    assert_eq!(body_list_b["items"].as_array().unwrap().len(), 0);

    let (st_get_cross, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws_b}/file-vault/originals/{orig_a_id}"),
        &tok_b,
        None,
    )
    .await;
    assert_eq!(st_get_cross, StatusCode::NOT_FOUND);

    let (st_del_cross, _, _) = send_json(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws_b}/file-vault/originals/{orig_a_id}"),
        &tok_b,
        None,
    )
    .await;
    assert_eq!(st_del_cross, StatusCode::NOT_FOUND);

    // Cross-workspace composite FK rejections (even under superuser bypassing RLS!).
    let fk_att_err = sqlx::query(
        "INSERT INTO file_vault_original \
           (workspace_id, attachment_id, source, anchor_channel_id, published_by_member_id) \
         VALUES ($1, $2, 'direct_upload', $3, $4)",
    )
    .bind(ws_b)
    .bind(att_a)
    .bind(ch_b)
    .bind(owner_b.id)
    .execute(&su)
    .await
    .expect_err("cross-ws attachment FK must fail");
    assert_eq!(
        fk_att_err
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23503"),
        "composite FK rejects cross-workspace attachment"
    );

    let fk_ch_err = sqlx::query(
        "INSERT INTO file_vault_original \
           (workspace_id, attachment_id, source, anchor_channel_id, published_by_member_id) \
         VALUES ($1, $2, 'direct_upload', $3, $4)",
    )
    .bind(ws_b)
    .bind(att_b)
    .bind(ch_a)
    .bind(owner_b.id)
    .execute(&su)
    .await
    .expect_err("cross-ws anchor_channel FK must fail");
    assert_eq!(
        fk_ch_err
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23503")
    );

    let fk_ev_err = sqlx::query(
        "INSERT INTO file_collection_event \
           (workspace_id, event_kind, collection_id, attachment_id, vault_original_id, version_no, actor_member_id) \
         VALUES ($1, 'original_deleted', NULL, $2, $3, 1, $4)",
    )
    .bind(ws_b)
    .bind(att_b)
    .bind(orig_a_id)
    .bind(owner_b.id)
    .execute(&su)
    .await
    .expect_err("cross-ws event vault_original FK must fail");
    assert_eq!(
        fk_ev_err
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23503")
    );

    // Negative control proving composite workspace_id in the FK is essential even with identical
    // FORCE RLS + ws_isolation: a scratch table referencing attachment(id) alone admits a
    // cross-workspace link from momo_app inside ws_b (because PG evaluates FK checks as table owner).
    let scratch = format!("fvo_fk_neg_{}", &Uuid::new_v4().simple().to_string()[..8]);
    sqlx::raw_sql(&format!(
        "CREATE SCHEMA {scratch}; \
         GRANT USAGE ON SCHEMA {scratch} TO momo_app; \
         CREATE TABLE {scratch}.weak_vault_original ( \
           workspace_id uuid NOT NULL REFERENCES public.workspace(id) ON DELETE CASCADE, \
           attachment_id uuid NOT NULL REFERENCES public.attachment(id) \
         ); \
         ALTER TABLE {scratch}.weak_vault_original ENABLE ROW LEVEL SECURITY; \
         ALTER TABLE {scratch}.weak_vault_original FORCE ROW LEVEL SECURITY; \
         CREATE POLICY ws_isolation ON {scratch}.weak_vault_original \
           USING (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid) \
           WITH CHECK (workspace_id = NULLIF(current_setting('app.workspace_id', true), '')::uuid); \
         GRANT SELECT, INSERT ON TABLE {scratch}.weak_vault_original TO momo_app;"
    ))
    .execute(&su)
    .await
    .expect("create scratch schema");
    let scratch_clone = scratch.clone();
    let weak_res = with_tenant_tx(&app, ws_b, move |conn| {
        Box::pin(async move {
            sqlx::query(&format!(
                "INSERT INTO {scratch_clone}.weak_vault_original (workspace_id, attachment_id) \
                 VALUES ($1, $2)"
            ))
            .bind(ws_b)
            .bind(att_a)
            .execute(&mut *conn)
            .await?;
            Ok::<_, momo_db::DbError>(())
        })
    })
    .await;
    sqlx::raw_sql(&format!("DROP SCHEMA IF EXISTS {scratch} CASCADE"))
        .execute(&su)
        .await
        .expect("drop scratch schema");
    assert!(
        weak_res.is_ok(),
        "without workspace_id in the FK, momo_app in ws_b can link ws_a's attachment despite FORCE RLS (negative control): {weak_res:?}"
    );
}

// ---------------------------------------------------------------------------
// AC-2 & AC-3: Anchor channel audience (member vs guest / left-channel /
// left-workspace / outside-admin) + live join/leave/demote without re-login
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn anchor_channel_readers_and_live_join_leave_without_relogin() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "readers").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let reader = seed_human(&su, ws, "member", "Anchor Reader").await;
    let ws_guest = seed_human(&su, ws, "guest", "Workspace Guest").await;
    let ch_guest = seed_human(&su, ws, "member", "Channel Guest").await;
    let leaver_ch = seed_human(&su, ws, "member", "Channel Leaver").await;
    let leaver_ws = seed_human(&su, ws, "member", "Workspace Leaver").await;
    let late_joiner = seed_human(&su, ws, "member", "Late Joiner").await;
    let outside_admin = seed_human(&su, ws, "admin", "Outside Admin").await;

    let ch = seed_channel(&su, ws, "private", "anchor-team", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;
    join_channel(&su, ws, ch, reader.id, "member", None).await;
    join_channel(&su, ws, ch, ws_guest.id, "guest", None).await;
    join_channel(&su, ws, ch, ch_guest.id, "guest", None).await;
    join_channel(&su, ws, ch, leaver_ch.id, "member", None).await;
    join_channel(&su, ws, ch, leaver_ws.id, "member", None).await;

    let tok_owner = login(&http, &base, ws, &owner).await;
    let tok_reader = login(&http, &base, ws, &reader).await;
    let tok_ws_guest = login(&http, &base, ws, &ws_guest).await;
    let tok_ch_guest = login(&http, &base, ws, &ch_guest).await;
    let tok_leaver_ch = login(&http, &base, ws, &leaver_ch).await;
    let tok_leaver_ws = login(&http, &base, ws, &leaver_ws).await;
    let tok_late = login(&http, &base, ws, &late_joiner).await;
    let tok_outside_admin = login(&http, &base, ws, &outside_admin).await;
    set_file_collections_switch(&http, &base, ws, &tok_owner, true).await;

    let now = Utc::now();
    let (att, _) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "anchor-roadmap-v1.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let orig = publish_original(&app, ws, owner.id, att, ch, VaultFileSource::DirectUpload)
        .await
        .expect("publish original");
    let col = seed_collection(&su, ws, "workspace", None, "Team Vault", owner.id, now).await;
    add_item(&app, ws, owner.id, col, att)
        .await
        .expect("add original to workspace collection");

    // --- Positive: active non-guest member of anchor channel sees list 1, total 1, metadata 200, content 200, vault collection 1 ---
    let (st, body, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_reader,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["total"], 1);
    assert_eq!(body["items"].as_array().unwrap().len(), 1);
    assert_eq!(body["items"][0]["id"], orig.id.to_string());
    assert_eq!(body["items"][0]["source"], "direct_upload");
    assert_eq!(body["items"][0]["versionNo"], 1);

    let (st_get, body_get, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        &tok_reader,
        None,
    )
    .await;
    assert_eq!(st_get, StatusCode::OK);
    assert_eq!(body_get["attachment"]["name"], "anchor-roadmap-v1.pdf");

    let content_resp = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig.id
        ))
        .bearer_auth(&tok_reader)
        .send()
        .await
        .expect("content request");
    assert_eq!(content_resp.status(), StatusCode::OK);
    assert_eq!(
        content_resp.bytes().await.expect("bytes").as_ref(),
        FIXTURE_BYTES
    );

    let (st_col, body_col, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections"),
        &tok_reader,
        None,
    )
    .await;
    assert_eq!(st_col, StatusCode::OK);
    assert_eq!(body_col["totalCollections"], 1);
    assert_eq!(body_col["totalItems"], 1);
    assert!(body_col["collections"][0]["items"][0]
        .get("message")
        .is_none());
    assert_eq!(
        body_col["collections"][0]["items"][0]["vaultOriginal"]["id"],
        orig.id.to_string()
    );

    // --- Negative 1: Workspace guest & Channel guest get 0 items / 0 counts / refused ---
    for path in [
        format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig.id
        ),
        format!("{base}/v1/workspaces/{ws}/file-collections"),
    ] {
        let (st_g, _, text_g) = send_json(&http, Method::GET, &path, &tok_ws_guest, None).await;
        assert_eq!(
            st_g,
            StatusCode::FORBIDDEN,
            "workspace guest blocked on {path}"
        );
        assert!(!text_g.contains("anchor-roadmap-v1.pdf"));
    }

    let (st_cg_list, body_cg_list, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_ch_guest,
        None,
    )
    .await;
    assert_eq!(st_cg_list, StatusCode::OK);
    assert_eq!(body_cg_list["total"], 0);
    assert!(body_cg_list["items"].as_array().unwrap().is_empty());
    let (st_cg_get, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        &tok_ch_guest,
        None,
    )
    .await;
    assert_eq!(st_cg_get, StatusCode::NOT_FOUND);
    let (st_cg_content, _, _) = send_json(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig.id
        ),
        &tok_ch_guest,
        None,
    )
    .await;
    assert_eq!(st_cg_content, StatusCode::NOT_FOUND);

    // Outside workspace admin cannot read anchor channel original either.
    let (st_oa_list, body_oa_list, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_outside_admin,
        None,
    )
    .await;
    assert_eq!(st_oa_list, StatusCode::OK);
    assert_eq!(body_oa_list["total"], 0);
    let (st_oa_get, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        &tok_outside_admin,
        None,
    )
    .await;
    assert_eq!(st_oa_get, StatusCode::NOT_FOUND);

    // --- Negative 2 & AC-3: Leave channel without re-login -> immediately 0 items / 404 ---
    let (st_before_leave, body_before_leave, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_leaver_ch,
        None,
    )
    .await;
    assert_eq!(st_before_leave, StatusCode::OK);
    assert_eq!(body_before_leave["total"], 1);

    let (st_leave, _, _) = send_json(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/members/me"),
        &tok_leaver_ch,
        None,
    )
    .await;
    assert_eq!(st_leave, StatusCode::OK, "leaver_ch leaves anchor channel");

    // Reusing the exact same token without re-login:
    let (st_after_leave, body_after_leave, text_after_leave) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_leaver_ch,
        None,
    )
    .await;
    assert_eq!(st_after_leave, StatusCode::OK);
    assert_eq!(body_after_leave["total"], 0);
    assert!(body_after_leave["items"].as_array().unwrap().is_empty());
    assert!(!text_after_leave.contains("anchor-roadmap-v1.pdf"));

    let (st_after_get, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        &tok_leaver_ch,
        None,
    )
    .await;
    assert_eq!(st_after_get, StatusCode::NOT_FOUND);
    let (st_after_content, _, _) = send_json(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig.id
        ),
        &tok_leaver_ch,
        None,
    )
    .await;
    assert_eq!(st_after_content, StatusCode::NOT_FOUND);
    let (st_after_col, body_after_col, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections"),
        &tok_leaver_ch,
        None,
    )
    .await;
    assert_eq!(st_after_col, StatusCode::OK);
    assert_eq!(body_after_col["totalCollections"], 0);
    assert_eq!(body_after_col["totalItems"], 0);

    // --- Negative 3: Leave workspace -> immediately blocked (403/401) and DB read returns 0 ---
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { terminate_workspace_membership_in_tx(conn, ws, leaver_ws.id).await })
    })
    .await
    .expect("terminate workspace membership");

    for path in [
        format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig.id
        ),
    ] {
        let (st_lw, _, text_lw) = send_json(&http, Method::GET, &path, &tok_leaver_ws, None).await;
        assert!(
            matches!(st_lw, StatusCode::UNAUTHORIZED | StatusCode::FORBIDDEN),
            "left-workspace member refused on {path}: got {st_lw}"
        );
        assert!(!text_lw.contains("anchor-roadmap-v1.pdf"));
    }

    // Direct SQL-layer verification that all three negatives (guest, left-channel, left-workspace)
    // yield 0 rows, 0 count, and None even without the route's pre-check.
    for (label, member_id) in [
        ("workspace_guest", ws_guest.id),
        ("channel_guest", ch_guest.id),
        ("left_channel", leaver_ch.id),
        ("left_workspace", leaver_ws.id),
    ] {
        let orig_id = orig.id;
        with_tenant_tx(&app, ws, move |conn| {
            Box::pin(async move {
                let page = list_vault_originals_in_tx(
                    conn,
                    ws,
                    member_id,
                    &VaultFileOriginalFilters::default(),
                    None,
                    50,
                )
                .await?;
                assert_eq!(page.total, 0, "DB list total must be 0 for {label}");
                assert!(
                    page.items.is_empty(),
                    "DB list items must be empty for {label}"
                );
                let view = load_readable_vault_original_in_tx(conn, ws, member_id, orig_id).await?;
                assert!(view.is_none(), "DB metadata read must be None for {label}");
                let att =
                    load_readable_vault_original_attachment_in_tx(conn, ws, member_id, orig_id)
                        .await?;
                assert!(att.is_none(), "DB content read must be None for {label}");
                Ok::<_, momo_db::DbError>(())
            })
        })
        .await
        .expect("DB negative reader verification");
    }

    // --- AC-3: Late joiner sees 0 before join, then 1 after join WITHOUT re-login ---
    let (st_pre, body_pre, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_late,
        None,
    )
    .await;
    assert_eq!(st_pre, StatusCode::OK);
    assert_eq!(body_pre["total"], 0);

    join_channel(&su, ws, ch, late_joiner.id, "member", None).await;

    // Exact same token, no re-login: visible in both /file-vault/originals and /file-collections.
    let (st_post, body_post, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_late,
        None,
    )
    .await;
    assert_eq!(st_post, StatusCode::OK);
    assert_eq!(body_post["total"], 1);
    assert_eq!(body_post["items"][0]["id"], orig.id.to_string());

    let (st_post_col, body_post_col, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections"),
        &tok_late,
        None,
    )
    .await;
    assert_eq!(st_post_col, StatusCode::OK);
    assert_eq!(body_post_col["totalCollections"], 1);
    assert_eq!(body_post_col["totalItems"], 1);

    // Demoting late_joiner to guest closes access on the very next read without re-login:
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest'::membership_role \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(late_joiner.id)
    .execute(&su)
    .await
    .expect("demote to guest");
    let (st_demoted, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_late,
        None,
    )
    .await;
    assert_eq!(st_demoted, StatusCode::FORBIDDEN);
}

// ---------------------------------------------------------------------------
// AC-4: Same original in 2 collections = 1 original, 2 refs; deleting 1
// collection keeps 1 original intact
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn same_original_in_two_collections_survives_collection_delete_as_one_copy() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "two-cols").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch = seed_channel(&su, ws, "public", "shared", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;
    let tok = login(&http, &base, ws, &owner).await;
    set_file_collections_switch(&http, &base, ws, &tok, true).await;

    let now = Utc::now();
    let (att, _) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "single-copy.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let orig = publish_original(&app, ws, owner.id, att, ch, VaultFileSource::ZipExtract)
        .await
        .expect("publish original");

    let col1 = seed_collection(&su, ws, "workspace", None, "Pack One", owner.id, now).await;
    let col2 = seed_collection(&su, ws, "workspace", None, "Pack Two", owner.id, now).await;

    add_item(&app, ws, owner.id, col1, att)
        .await
        .expect("add to col1");
    add_item(&app, ws, owner.id, col2, att)
        .await
        .expect("add to col2");
    assert_eq!(
        add_item(&app, ws, owner.id, col1, att).await,
        Err(FileCollectionItemWriteError::DuplicateItem),
        "duplicate pair refused"
    );

    let orig_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_vault_original WHERE workspace_id = $1 AND attachment_id = $2",
    )
    .bind(ws)
    .bind(att)
    .fetch_one(&su)
    .await
    .unwrap();
    let att_cnt: i64 =
        sqlx::query_scalar("SELECT count(*) FROM attachment WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(att)
            .fetch_one(&su)
            .await
            .unwrap();
    let ref_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_item WHERE workspace_id = $1 AND attachment_id = $2",
    )
    .bind(ws)
    .bind(att)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(orig_cnt, 1);
    assert_eq!(att_cnt, 1);
    assert_eq!(ref_cnt, 2);

    // Delete collection 1; original and attachment remain 1 copy, reference count becomes 1.
    sqlx::query("DELETE FROM file_collection WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(col1)
        .execute(&su)
        .await
        .expect("delete col1");

    let orig_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_vault_original WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL",
    )
    .bind(ws)
    .bind(orig.id)
    .fetch_one(&su)
    .await
    .unwrap();
    let att_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM attachment WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(att)
            .fetch_one(&su)
            .await
            .unwrap();
    let ref_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_item WHERE workspace_id = $1 AND attachment_id = $2",
    )
    .bind(ws)
    .bind(att)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(orig_after, 1);
    assert_eq!(att_after, 1);
    assert_eq!(ref_after, 1);

    let content_resp = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig.id
        ))
        .bearer_auth(&tok)
        .send()
        .await
        .expect("content after collection delete");
    assert_eq!(content_resp.status(), StatusCode::OK);
    assert_eq!(
        content_resp.bytes().await.expect("bytes").as_ref(),
        FIXTURE_BYTES
    );
}

// ---------------------------------------------------------------------------
// AC-5: Published original survives uploader leaving workspace AND temporary
// attachment reclaim sweep; unpublished draft is reclaimed (positive control)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn published_original_survives_uploader_departure_and_reclaim_while_draft_is_reclaimed() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "reclaim").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let uploader = seed_human(&su, ws, "member", "Departing Uploader").await;
    let ch = seed_channel(&su, ws, "public", "docs", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;
    join_channel(&su, ws, ch, uploader.id, "member", None).await;

    let tok_owner = login(&http, &base, ws, &owner).await;
    set_file_collections_switch(&http, &base, ws, &tok_owner, true).await;

    let old = Utc::now() - ChronoDuration::days(45);
    let (att_pub, drive_pub) = seed_attachment(
        &su,
        ws,
        ch,
        uploader.id,
        None,
        None,
        "durable-vault.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        old,
    )
    .await;
    let (att_draft, drive_draft) = seed_attachment(
        &su,
        ws,
        ch,
        uploader.id,
        None,
        None,
        "stale-temp-draft.pdf",
        "application/pdf",
        512,
        "complete",
        old,
    )
    .await;

    let orig = publish_original(
        &app,
        ws,
        uploader.id,
        att_pub,
        ch,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("publish original");

    // Uploader leaves the workspace completely.
    with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move { terminate_workspace_membership_in_tx(conn, ws, uploader.id).await })
    })
    .await
    .expect("uploader leaves workspace");

    // Run temporary attachment reclaim sweep as momo_app.
    let recorder = Arc::new(RecordingDeleter::default());
    let deleter: Arc<dyn AttachmentDeleter> = recorder.clone();
    let mut consecutive_failures = 0u32;
    let sweep = sweep_workspace(
        &app,
        ws,
        UNBOUND_TTL,
        50,
        &deleter,
        &mut consecutive_failures,
    )
    .await
    .expect("reclaim sweep");
    assert_eq!(
        sweep.counts.reclaimed, 1,
        "only the unpublished draft is reclaimed"
    );
    assert_eq!(sweep.db_errors, 0);

    let deleted_drive_ids = recorder.calls();
    assert_eq!(deleted_drive_ids, vec![drive_draft]);
    assert!(!deleted_drive_ids.contains(&drive_pub));

    let pub_att_cnt: i64 =
        sqlx::query_scalar("SELECT count(*) FROM attachment WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(att_pub)
            .fetch_one(&su)
            .await
            .unwrap();
    let pub_orig_cnt: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_vault_original WHERE workspace_id = $1 AND id = $2 AND deleted_at IS NULL",
    )
    .bind(ws)
    .bind(orig.id)
    .fetch_one(&su)
    .await
    .unwrap();
    let draft_att_cnt: i64 =
        sqlx::query_scalar("SELECT count(*) FROM attachment WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(att_draft)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(pub_att_cnt, 1, "published original attachment survives");
    assert_eq!(pub_orig_cnt, 1, "published vault original row survives");
    assert_eq!(
        draft_att_cnt, 0,
        "unpublished draft is reclaimed (positive control)"
    );

    // Remaining anchor-channel member still reads the original and sees publishedByActive == false.
    let (st, body, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        &tok_owner,
        None,
    )
    .await;
    assert_eq!(st, StatusCode::OK);
    assert_eq!(body["publishedByActive"], false);
    assert_eq!(body["attachment"]["name"], "durable-vault.pdf");
}

// ---------------------------------------------------------------------------
// AC-6 & AC-8: Primary delete authority (3 succeed, 3 refused with 0 changes)
// + post-delete open refs=0, list/count=0, 1 change-log row (actor, time, ver)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn delete_authority_primary_three_succeed_non_authorized_three_refused_zero_changes() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "del-primary").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let uploader = seed_human(&su, ws, "member", "Uploader").await;
    let anchor_ch_admin = seed_human(&su, ws, "member", "Anchor Ch Admin").await;
    let inside_ws_admin = seed_human(&su, ws, "admin", "Inside WS Admin").await;
    let other_ch_admin_out = seed_human(&su, ws, "member", "Other Ch Admin Out").await;
    let other_ch_admin_in = seed_human(&su, ws, "member", "Other Ch Admin In").await;
    let ordinary_member = seed_human(&su, ws, "member", "Ordinary Member").await;
    let guest = seed_human(&su, ws, "guest", "Workspace Guest").await;

    let ch_anchor = seed_channel(&su, ws, "private", "anchor-room", owner.id).await;
    let ch_other = seed_channel(&su, ws, "public", "other-room", owner.id).await;
    join_channel(&su, ws, ch_anchor, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_anchor, uploader.id, "member", None).await;
    join_channel(&su, ws, ch_anchor, anchor_ch_admin.id, "admin", None).await;
    join_channel(&su, ws, ch_anchor, inside_ws_admin.id, "member", None).await;
    join_channel(&su, ws, ch_anchor, other_ch_admin_in.id, "member", None).await;
    join_channel(&su, ws, ch_anchor, ordinary_member.id, "member", None).await;
    join_channel(&su, ws, ch_anchor, guest.id, "guest", None).await;
    join_channel(&su, ws, ch_other, other_ch_admin_out.id, "admin", None).await;
    join_channel(&su, ws, ch_other, other_ch_admin_in.id, "admin", None).await;

    let tok_owner = login(&http, &base, ws, &owner).await;
    let tok_uploader = login(&http, &base, ws, &uploader).await;
    let tok_ch_admin = login(&http, &base, ws, &anchor_ch_admin).await;
    let tok_ws_admin = login(&http, &base, ws, &inside_ws_admin).await;
    let tok_other_out = login(&http, &base, ws, &other_ch_admin_out).await;
    let tok_other_in = login(&http, &base, ws, &other_ch_admin_in).await;
    let tok_ordinary = login(&http, &base, ws, &ordinary_member).await;
    let tok_guest = login(&http, &base, ws, &guest).await;
    set_file_collections_switch(&http, &base, ws, &tok_owner, true).await;

    let now = Utc::now();
    let (att1, _) = seed_attachment(
        &su,
        ws,
        ch_anchor,
        uploader.id,
        None,
        None,
        "del-by-uploader.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let (att2, _) = seed_attachment(
        &su,
        ws,
        ch_anchor,
        uploader.id,
        None,
        None,
        "del-by-ch-admin.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let (att3, _) = seed_attachment(
        &su,
        ws,
        ch_anchor,
        uploader.id,
        None,
        None,
        "del-by-ws-admin.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;

    let orig1 = publish_original(
        &app,
        ws,
        uploader.id,
        att1,
        ch_anchor,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("orig1");
    let orig2 = publish_original(
        &app,
        ws,
        uploader.id,
        att2,
        ch_anchor,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("orig2");
    let orig3 = publish_original(
        &app,
        ws,
        uploader.id,
        att3,
        ch_anchor,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("orig3");

    let col1 = seed_collection(&su, ws, "workspace", None, "Ref Pack 1", owner.id, now).await;
    let col2 = seed_collection(&su, ws, "workspace", None, "Ref Pack 2", owner.id, now).await;
    add_item(&app, ws, owner.id, col1, att1)
        .await
        .expect("ref1");
    add_item(&app, ws, owner.id, col2, att1)
        .await
        .expect("ref2");

    // --- Negative three (all refused, 0 storage changes) ---
    for (label, tok, want_status, want_code) in [
        (
            "other_channel_admin_outside",
            &tok_other_out,
            StatusCode::NOT_FOUND,
            "vault_original_not_found",
        ),
        (
            "other_channel_admin_inside_as_member",
            &tok_other_in,
            StatusCode::FORBIDDEN,
            "vault_original_delete_forbidden",
        ),
        (
            "ordinary_member",
            &tok_ordinary,
            StatusCode::FORBIDDEN,
            "vault_original_delete_forbidden",
        ),
        (
            "guest",
            &tok_guest,
            StatusCode::FORBIDDEN,
            "vault_original_delete_forbidden",
        ),
    ] {
        let (st_chk, body_chk, _) = send_json(
            &http,
            Method::GET,
            &format!(
                "{base}/v1/workspaces/{ws}/file-vault/originals/{}/deletion-check",
                orig1.id
            ),
            tok,
            None,
        )
        .await;
        assert_eq!(
            st_chk, want_status,
            "{label} deletion-check status: {body_chk}"
        );
        assert_eq!(
            body_chk["error"]["code"], want_code,
            "{label} deletion-check code"
        );

        let (st_del, body_del, _) = send_json(
            &http,
            Method::DELETE,
            &format!(
                "{base}/v1/workspaces/{ws}/file-vault/originals/{}",
                orig1.id
            ),
            tok,
            None,
        )
        .await;
        assert_eq!(st_del, want_status, "{label} delete status: {body_del}");
        assert_eq!(body_del["error"]["code"], want_code, "{label} delete code");
    }

    // Verify 0 storage changes after all negative attempts.
    let still_active: bool = sqlx::query_scalar(
        "SELECT deleted_at IS NULL FROM file_vault_original WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(orig1.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(still_active);
    let refs_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_item WHERE workspace_id = $1 AND attachment_id = $2",
    )
    .bind(ws)
    .bind(att1)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(refs_before, 2);
    let del_events_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_event \
          WHERE workspace_id = $1 AND event_kind = 'original_deleted'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(del_events_before, 0);

    // --- Positive 1: Uploader deletes orig1 + AC-8 verification ---
    let (st_chk1, body_chk1, _) = send_json(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/deletion-check",
            orig1.id
        ),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_chk1, StatusCode::OK);
    assert_eq!(body_chk1["mode"], "primary");
    assert_eq!(body_chk1["openReferenceCount"], 2);
    assert_eq!(body_chk1["fileName"], "del-by-uploader.pdf");

    let (st_del1, body_del1, _) = send_json(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}",
            orig1.id
        ),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_del1, StatusCode::OK);
    assert_eq!(body_del1["mode"], "primary");
    assert_eq!(body_del1["versionNo"], 1);
    assert_eq!(body_del1["closedReferenceCount"], 2);

    // AC-8: open refs = 0, list rows & counts = 0, content = 404, old draft path = 404, change log = 1 row.
    let refs_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_item WHERE workspace_id = $1 AND attachment_id = $2",
    )
    .bind(ws)
    .bind(att1)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(refs_after, 0, "all open references closed");

    let (st_search_orig, body_search_orig, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals?q=del-by-uploader"),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_search_orig, StatusCode::OK);
    assert_eq!(body_search_orig["total"], 0);
    assert!(body_search_orig["items"].as_array().unwrap().is_empty());

    let (st_col_after, body_col_after, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-collections?q=del-by-uploader"),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_col_after, StatusCode::OK);
    assert_eq!(body_col_after["totalCollections"], 0);
    assert_eq!(body_col_after["totalItems"], 0);

    let (st_old_att, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_anchor}/attachments/{att1}/content"),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(
        st_old_att,
        StatusCode::NOT_FOUND,
        "deleted vault original must never leak via the legacy uploader draft content route"
    );

    // Direct metadata/content/re-delete on deleted original -> 404, and attempting to bind the
    // deleted vault attachment to a new chat message is refused with 409 (no resurrection).
    let (st_gone_get, _, _) = send_json(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}",
            orig1.id
        ),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_gone_get, StatusCode::NOT_FOUND);
    let (st_gone_content, _, _) = send_json(
        &http,
        Method::GET,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
            orig1.id
        ),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_gone_content, StatusCode::NOT_FOUND);
    let (st_del_again, _, _) = send_json(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}",
            orig1.id
        ),
        &tok_uploader,
        None,
    )
    .await;
    assert_eq!(st_del_again, StatusCode::NOT_FOUND);

    let (st_resurrect, body_resurrect, _) = send_json(
        &http,
        Method::POST,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch_anchor}/messages"),
        &tok_uploader,
        Some(json!({
            "clientMsgId": Uuid::new_v4().to_string(),
            "body": "attempt resurrect",
            "attachmentIds": [att1.to_string()],
        })),
    )
    .await;
    assert_eq!(
        st_resurrect,
        StatusCode::CONFLICT,
        "deleted vault original must not be attachable to a new chat message: {body_resurrect}"
    );

    let ev_row = sqlx::query(
        "SELECT actor_member_id, version_no, created_at, closed_collection_ids, detail::text AS detail_txt \
           FROM file_collection_event \
          WHERE workspace_id = $1 AND event_kind = 'original_deleted' AND vault_original_id = $2",
    )
    .bind(ws)
    .bind(orig1.id)
    .fetch_one(&su)
    .await
    .expect("exact 1 original_deleted event row");
    assert_eq!(
        ev_row.try_get::<Uuid, _>("actor_member_id").unwrap(),
        uploader.id
    );
    assert_eq!(ev_row.try_get::<i32, _>("version_no").unwrap(), 1);
    let closed_cols: Vec<Uuid> = ev_row.try_get("closed_collection_ids").unwrap();
    assert_eq!(closed_cols.len(), 2);
    let detail_txt: String = ev_row.try_get("detail_txt").unwrap();
    assert!(!detail_txt.contains("del-by-uploader.pdf"));

    // --- Positive 2: Anchor channel admin deletes orig2 ---
    let (st_del2, body_del2, _) = send_json(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}",
            orig2.id
        ),
        &tok_ch_admin,
        None,
    )
    .await;
    assert_eq!(st_del2, StatusCode::OK);
    assert_eq!(body_del2["mode"], "primary");

    // --- Positive 3: Workspace admin inside anchor channel deletes orig3 ---
    let (st_del3, body_del3, _) = send_json(
        &http,
        Method::DELETE,
        &format!(
            "{base}/v1/workspaces/{ws}/file-vault/originals/{}",
            orig3.id
        ),
        &tok_ws_admin,
        None,
    )
    .await;
    assert_eq!(st_del3, StatusCode::OK);
    assert_eq!(body_del3["mode"], "primary");

    let total_del_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM file_collection_event \
          WHERE workspace_id = $1 AND event_kind = 'original_deleted'",
    )
    .bind(ws)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(total_del_events, 3);
}

// ---------------------------------------------------------------------------
// AC-7 & AC-8: Outside workspace admin fallback succeeds ONLY when all 3
// primary deleters are absent, and carries 0 file names / channel names
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn outside_workspace_admin_fallback_delete_only_when_all_three_primary_deleters_absent_and_redacts_names(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    const CANARY_FILE: &str = "secret-board-minutes-canary-6702.pdf";
    const CANARY_CHANNEL: &str = "secret-exec-canary-chan";

    let ws = seed_workspace(&su, "fallback").await;
    let outside_ws_admin = seed_human(&su, ws, "owner", "Outside WS Owner").await;
    let uploader = seed_human(&su, ws, "member", "Uploader").await;
    let ch_admin = seed_human(&su, ws, "member", "Channel Admin").await;
    let inside_ws_admin = seed_human(&su, ws, "admin", "Inside WS Admin").await;
    let ordinary = seed_human(&su, ws, "member", "Ordinary Member").await;

    let ch = seed_channel(&su, ws, "private", CANARY_CHANNEL, uploader.id).await;
    join_channel(&su, ws, ch, uploader.id, "member", None).await;
    join_channel(&su, ws, ch, ch_admin.id, "admin", None).await;
    join_channel(&su, ws, ch, inside_ws_admin.id, "member", None).await;
    join_channel(&su, ws, ch, ordinary.id, "member", None).await;

    let tok_outside = login(&http, &base, ws, &outside_ws_admin).await;
    let tok_ordinary = login(&http, &base, ws, &ordinary).await;
    set_file_collections_switch(&http, &base, ws, &tok_outside, true).await;

    let now = Utc::now();
    let (att, _) = seed_attachment(
        &su,
        ws,
        ch,
        uploader.id,
        None,
        None,
        CANARY_FILE,
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let orig = publish_original(
        &app,
        ws,
        uploader.id,
        att,
        ch,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("publish original");
    let col1 = seed_collection(
        &su,
        ws,
        "workspace",
        None,
        "Fallback Col 1",
        uploader.id,
        now,
    )
    .await;
    let col2 = seed_collection(
        &su,
        ws,
        "workspace",
        None,
        "Fallback Col 2",
        uploader.id,
        now,
    )
    .await;
    add_item(&app, ws, uploader.id, col1, att)
        .await
        .expect("add col1");
    add_item(&app, ws, uploader.id, col2, att)
        .await
        .expect("add col2");

    let check_url = format!(
        "{base}/v1/workspaces/{ws}/file-vault/originals/{}/deletion-check",
        orig.id
    );
    let del_url = format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id);

    // Helper: assert outside workspace admin is refused while any primary deleter remains.
    let assert_refused = |label: &'static str| {
        let http = http.clone();
        let tok_outside = tok_outside.clone();
        let check_url = check_url.clone();
        let del_url = del_url.clone();
        async move {
            let (st_c, body_c, raw_c) =
                send_json(&http, Method::GET, &check_url, &tok_outside, None).await;
            assert_eq!(st_c, StatusCode::FORBIDDEN, "{label} check: {body_c}");
            assert_eq!(
                body_c["error"]["code"],
                "vault_original_delete_primary_present"
            );
            assert!(!raw_c.contains(CANARY_FILE));
            assert!(!raw_c.contains(CANARY_CHANNEL));

            let (st_d, body_d, raw_d) =
                send_json(&http, Method::DELETE, &del_url, &tok_outside, None).await;
            assert_eq!(st_d, StatusCode::FORBIDDEN, "{label} delete: {body_d}");
            assert_eq!(
                body_d["error"]["code"],
                "vault_original_delete_primary_present"
            );
            assert!(!raw_d.contains(CANARY_FILE));
            assert!(!raw_d.contains(CANARY_CHANNEL));
        }
    };

    // Case 1: All three primary deleters present -> refused.
    assert_refused("all_three_present").await;

    // Case 2: Only uploader present -> refused.
    leave_channel_sql(&su, ws, ch, ch_admin.id).await;
    leave_channel_sql(&su, ws, ch, inside_ws_admin.id).await;
    assert_refused("only_uploader_present").await;

    // Case 3: Only anchor channel admin present -> refused.
    leave_channel_sql(&su, ws, ch, uploader.id).await;
    join_channel(&su, ws, ch, ch_admin.id, "admin", None).await;
    assert_refused("only_ch_admin_present").await;

    // Case 4: Only inside workspace admin present -> refused.
    leave_channel_sql(&su, ws, ch, ch_admin.id).await;
    join_channel(&su, ws, ch, inside_ws_admin.id, "member", None).await;
    assert_refused("only_inside_ws_admin_present").await;

    // Case 5: ALL THREE primary deleters absent (only ordinary member remains) -> fallback succeeds!
    leave_channel_sql(&su, ws, ch, inside_ws_admin.id).await;

    // Outside workspace admin STILL cannot read metadata or bytes.
    let (st_read, _, raw_read) = send_json(&http, Method::GET, &del_url, &tok_outside, None).await;
    assert_eq!(st_read, StatusCode::NOT_FOUND);
    assert!(!raw_read.contains(CANARY_FILE));

    let (st_chk, body_chk, raw_chk) =
        send_json(&http, Method::GET, &check_url, &tok_outside, None).await;
    assert_eq!(
        st_chk,
        StatusCode::OK,
        "fallback deletion-check: {body_chk}"
    );
    assert_eq!(body_chk["canDelete"], true);
    assert_eq!(body_chk["mode"], "workspace_admin_fallback");
    assert_eq!(body_chk["openReferenceCount"], 2);
    assert!(
        body_chk.get("fileName").is_none(),
        "fallback omits fileName"
    );
    assert!(
        body_chk.get("anchorChannelId").is_none(),
        "fallback omits anchorChannelId"
    );
    assert!(
        body_chk.get("anchorChannelName").is_none(),
        "fallback omits anchorChannelName"
    );
    assert!(
        !raw_chk.contains(CANARY_FILE),
        "0 occurrences of file name in check"
    );
    assert!(
        !raw_chk.contains(CANARY_CHANNEL),
        "0 occurrences of channel name in check"
    );

    let (st_del, body_del, raw_del) =
        send_json(&http, Method::DELETE, &del_url, &tok_outside, None).await;
    assert_eq!(st_del, StatusCode::OK, "fallback delete: {body_del}");
    assert_eq!(body_del["mode"], "workspace_admin_fallback");
    assert_eq!(body_del["versionNo"], 1);
    assert_eq!(body_del["closedReferenceCount"], 2);
    assert!(
        !raw_del.contains(CANARY_FILE),
        "0 occurrences of file name in delete response"
    );
    assert!(
        !raw_del.contains(CANARY_CHANNEL),
        "0 occurrences of channel name in delete response"
    );

    // Ordinary member now sees 0 originals and 0 open references; 1 change-log row recorded.
    let (st_ord, body_ord, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok_ordinary,
        None,
    )
    .await;
    assert_eq!(st_ord, StatusCode::OK);
    assert_eq!(body_ord["total"], 0);

    let via_fallback: bool = sqlx::query_scalar(
        "SELECT deleted_via_fallback FROM file_vault_original WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(orig.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(via_fallback);

    let ev_detail: String = sqlx::query_scalar(
        "SELECT detail::text FROM file_collection_event \
          WHERE workspace_id = $1 AND event_kind = 'original_deleted' AND vault_original_id = $2",
    )
    .bind(ws)
    .bind(orig.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(!ev_detail.contains(CANARY_FILE));
    assert!(!ev_detail.contains(CANARY_CHANNEL));
}

// ---------------------------------------------------------------------------
// AC-9: Publish rejects archived channel, DM, group DM, non-member channel,
// and unknown source word; accepts all 3 closed sources on regular channel
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn publish_rejects_archived_dm_group_dm_and_non_member_channels_and_accepts_closed_sources() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws = seed_workspace(&su, "publish-rules").await;
    let publisher = seed_human(&su, ws, "member", "Publisher").await;
    let peer1 = seed_human(&su, ws, "member", "Peer 1").await;
    let peer2 = seed_human(&su, ws, "member", "Peer 2").await;

    let ch_regular = seed_channel(&su, ws, "public", "general", publisher.id).await;
    let ch_archived = seed_channel(&su, ws, "public", "old-room", publisher.id).await;
    let ch_dm = seed_channel(&su, ws, "dm", "", publisher.id).await;
    let ch_group_dm = seed_group_dm(&su, ws, "trio", publisher.id).await;
    let ch_non_member = seed_channel(&su, ws, "private", "unjoined", peer1.id).await;

    join_channel(&su, ws, ch_regular, publisher.id, "member", None).await;
    join_channel(&su, ws, ch_archived, publisher.id, "member", None).await;
    join_channel(&su, ws, ch_dm, publisher.id, "member", None).await;
    join_channel(&su, ws, ch_dm, peer1.id, "member", None).await;
    join_channel(&su, ws, ch_group_dm, publisher.id, "member", None).await;
    join_channel(&su, ws, ch_group_dm, peer1.id, "member", None).await;
    join_channel(&su, ws, ch_group_dm, peer2.id, "member", None).await;
    join_channel(&su, ws, ch_non_member, peer1.id, "owner", None).await;

    sqlx::query("UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(ws)
        .bind(ch_archived)
        .execute(&su)
        .await
        .expect("archive channel");

    let now = Utc::now();
    let (att_arch, _) = seed_attachment(
        &su,
        ws,
        ch_archived,
        publisher.id,
        None,
        None,
        "arch.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let (att_dm, _) = seed_attachment(
        &su,
        ws,
        ch_dm,
        publisher.id,
        None,
        None,
        "dm.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let (att_gdm, _) = seed_attachment(
        &su,
        ws,
        ch_group_dm,
        publisher.id,
        None,
        None,
        "gdm.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let (att_nm, _) = seed_attachment(
        &su,
        ws,
        ch_non_member,
        publisher.id,
        None,
        None,
        "nm.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;

    assert_eq!(
        publish_original(
            &app,
            ws,
            publisher.id,
            att_arch,
            ch_archived,
            VaultFileSource::DirectUpload
        )
        .await,
        Err(VaultOriginalPublishError::AnchorChannelArchived),
        "archived channel rejected"
    );
    assert_eq!(
        publish_original(
            &app,
            ws,
            publisher.id,
            att_dm,
            ch_dm,
            VaultFileSource::DirectUpload
        )
        .await,
        Err(VaultOriginalPublishError::AnchorChannelNotRegular),
        "1:1 DM rejected"
    );
    assert_eq!(
        publish_original(
            &app,
            ws,
            publisher.id,
            att_gdm,
            ch_group_dm,
            VaultFileSource::DirectUpload
        )
        .await,
        Err(VaultOriginalPublishError::AnchorChannelNotRegular),
        "group DM rejected"
    );
    assert_eq!(
        publish_original(
            &app,
            ws,
            publisher.id,
            att_nm,
            ch_non_member,
            VaultFileSource::DirectUpload
        )
        .await,
        Err(VaultOriginalPublishError::NotAnchorChannelMember),
        "non-member channel rejected"
    );

    // Guest in a regular channel is also refused as publisher.
    let guest_pub = seed_human(&su, ws, "guest", "Guest Publisher").await;
    join_channel(&su, ws, ch_regular, guest_pub.id, "guest", None).await;
    let (att_guest, _) = seed_attachment(
        &su,
        ws,
        ch_regular,
        guest_pub.id,
        None,
        None,
        "guest.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    assert_eq!(
        publish_original(
            &app,
            ws,
            guest_pub.id,
            att_guest,
            ch_regular,
            VaultFileSource::DirectUpload
        )
        .await,
        Err(VaultOriginalPublishError::PublisherNotEligible),
        "guest cannot publish vault original"
    );

    let cnt_after_rejects: i64 =
        sqlx::query_scalar("SELECT count(*) FROM file_vault_original WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(cnt_after_rejects, 0);

    // Closed source CHECK constraint at DB layer rejects unknown source words.
    let (att_bad_src, _) = seed_attachment(
        &su,
        ws,
        ch_regular,
        publisher.id,
        None,
        None,
        "badsrc.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let src_err = sqlx::query(
        "INSERT INTO file_vault_original \
           (workspace_id, attachment_id, source, anchor_channel_id, published_by_member_id) \
         VALUES ($1, $2, 'dropbox_copy', $3, $4)",
    )
    .bind(ws)
    .bind(att_bad_src)
    .bind(ch_regular)
    .bind(publisher.id)
    .execute(&su)
    .await
    .expect_err("invalid source must fail CHECK");
    assert_eq!(
        src_err
            .as_database_error()
            .and_then(|e| e.code())
            .as_deref(),
        Some("23514")
    );

    // Positive controls: all 3 closed sources succeed on regular non-archived joined channel.
    for (idx, src) in [
        VaultFileSource::DirectUpload,
        VaultFileSource::ZipExtract,
        VaultFileSource::DriveCopy,
    ]
    .into_iter()
    .enumerate()
    {
        let (att_ok, _) = seed_attachment(
            &su,
            ws,
            ch_regular,
            publisher.id,
            None,
            None,
            &format!("ok-{idx}.pdf"),
            "application/pdf",
            256,
            "complete",
            now,
        )
        .await;
        let pub_row = publish_original(&app, ws, publisher.id, att_ok, ch_regular, src)
            .await
            .expect("closed source publishes");
        assert_eq!(pub_row.source, src);
        assert_eq!(pub_row.version_no, 1);
        assert_eq!(pub_row.anchor_channel_id, ch_regular);
    }
}

// ---------------------------------------------------------------------------
// AC-10: Totals and nextCursor count readable originals only
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn totals_and_next_cursor_count_readable_originals_only() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "paging").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let viewer = seed_human(&su, ws, "member", "Viewer").await;

    let ch_visible = seed_channel(&su, ws, "public", "visible-ch", owner.id).await;
    let ch_hidden = seed_channel(&su, ws, "private", "hidden-ch", owner.id).await;
    join_channel(&su, ws, ch_visible, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_visible, viewer.id, "member", None).await;
    join_channel(&su, ws, ch_hidden, owner.id, "owner", None).await;

    let tok_owner = login(&http, &base, ws, &owner).await;
    let tok_viewer = login(&http, &base, ws, &viewer).await;
    set_file_collections_switch(&http, &base, ws, &tok_owner, true).await;

    let t0 = Utc::now() - ChronoDuration::minutes(10);
    // Interleave 3 hidden and 2 visible originals so hidden rows surround visible rows.
    let mut visible_ids = Vec::new();
    for (idx, (ch, name)) in [
        (ch_hidden, "hidden-1.pdf"),
        (ch_visible, "visible-1.pdf"),
        (ch_hidden, "hidden-2.pdf"),
        (ch_visible, "visible-2.pdf"),
        (ch_hidden, "hidden-3.pdf"),
    ]
    .into_iter()
    .enumerate()
    {
        let ts = t0 + ChronoDuration::seconds((idx as i64) * 10);
        let (att, _) = seed_attachment(
            &su,
            ws,
            ch,
            owner.id,
            None,
            None,
            name,
            "application/pdf",
            256,
            "complete",
            ts,
        )
        .await;
        let orig = publish_original(&app, ws, owner.id, att, ch, VaultFileSource::DirectUpload)
            .await
            .expect("publish");
        sqlx::query(
            "UPDATE file_vault_original SET published_at = $3 WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(orig.id)
        .bind(ts)
        .execute(&su)
        .await
        .expect("set published_at");
        if ch == ch_visible {
            visible_ids.push(orig.id.to_string());
        }
    }

    // limit=2 -> exactly 2 visible items, total=2, nextCursor=null (0 hidden items added!).
    let (st_exact, body_exact, raw_exact) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals?limit=2"),
        &tok_viewer,
        None,
    )
    .await;
    assert_eq!(st_exact, StatusCode::OK);
    assert_eq!(body_exact["total"], 2);
    assert_eq!(body_exact["items"].as_array().unwrap().len(), 2);
    assert!(
        body_exact["nextCursor"].is_null(),
        "nextCursor must be null when no more readable rows"
    );
    assert!(!raw_exact.contains("hidden-"));

    // limit=1 -> page 1 has nextCursor, page 2 has nextCursor=null.
    let (st_p1, body_p1, raw_p1) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals?limit=1"),
        &tok_viewer,
        None,
    )
    .await;
    assert_eq!(st_p1, StatusCode::OK);
    assert_eq!(body_p1["total"], 2);
    assert_eq!(body_p1["items"].as_array().unwrap().len(), 1);
    assert!(!raw_p1.contains("hidden-"));
    let cursor = body_p1["nextCursor"].as_str().expect("page 1 nextCursor");

    let (st_p2, body_p2, raw_p2) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals?limit=1&cursor={cursor}"),
        &tok_viewer,
        None,
    )
    .await;
    assert_eq!(st_p2, StatusCode::OK);
    assert_eq!(body_p2["total"], 2);
    assert_eq!(body_p2["items"].as_array().unwrap().len(), 1);
    assert!(body_p2["nextCursor"].is_null());
    assert!(!raw_p2.contains("hidden-"));

    let mut walked = vec![
        body_p1["items"][0]["id"].as_str().unwrap().to_string(),
        body_p2["items"][0]["id"].as_str().unwrap().to_string(),
    ];
    walked.sort();
    visible_ids.sort();
    assert_eq!(walked, visible_ids);
}

// ---------------------------------------------------------------------------
// AC-11: Agent bearer, developer token, and signed work-host credentials are
// all refused on both read and delete routes (person full app session succeeds)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn agent_developer_and_signed_work_host_credentials_are_refused_on_read_and_delete() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, archive_calls) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "creds").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch = seed_channel(&su, ws, "public", "general", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;

    let (agent_id, agent_tok) = seed_agent_with_bearer(&su, ws, owner.id).await;
    join_channel(&su, ws, ch, agent_id, "member", None).await;

    let owner_tok = login(&http, &base, ws, &owner).await;
    set_file_collections_switch(&http, &base, ws, &owner_tok, true).await;
    let dev_tok = mint_developer_token(&app, ws, owner.id).await;
    let (host_id, host_seed) = register_work_host(&http, &base, ws, &owner_tok).await;

    let now = Utc::now();
    let (att, _) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "person-only-vault.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let orig = publish_original(&app, ws, owner.id, att, ch, VaultFileSource::DirectUpload)
        .await
        .expect("publish");

    let paths_and_methods = [
        (
            Method::GET,
            format!("/v1/workspaces/{ws}/file-vault/originals"),
        ),
        (
            Method::GET,
            format!("/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        ),
        (
            Method::GET,
            format!(
                "/v1/workspaces/{ws}/file-vault/originals/{}/content",
                orig.id
            ),
        ),
        (
            Method::GET,
            format!(
                "/v1/workspaces/{ws}/file-vault/originals/{}/deletion-check",
                orig.id
            ),
        ),
        (
            Method::DELETE,
            format!("/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        ),
    ];

    // Positive controls proving all three non-person credentials are genuinely valid on their own
    // allow-listed endpoints before testing that they are blocked on every vault original route.
    let (st_ag_ctrl, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels/{ch}/messages"),
        &agent_tok,
        None,
    )
    .await;
    assert_eq!(
        st_ag_ctrl,
        StatusCode::OK,
        "control: agent bearer succeeds on allow-listed channel messages read"
    );
    let (st_dev_ctrl, _, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/channels"),
        &dev_tok,
        None,
    )
    .await;
    assert_eq!(
        st_dev_ctrl,
        StatusCode::OK,
        "control: developer token succeeds on allow-listed channels read"
    );
    let (st_host_ctrl, body_host_ctrl) = signed_host_request(
        &http,
        &base,
        Method::GET,
        &host_seed,
        ws,
        host_id,
        &format!("/v1/workspaces/{ws}/work-hosts/{host_id}/pending-controls"),
    )
    .await;
    assert_eq!(
        st_host_ctrl,
        StatusCode::OK,
        "control: signed work host succeeds on allow-listed pending-controls route: {body_host_ctrl}"
    );

    for (method, path) in &paths_and_methods {
        let url = format!("{base}{path}");
        let (st_ag, _, raw_ag) = send_json(&http, method.clone(), &url, &agent_tok, None).await;
        assert_eq!(
            st_ag,
            StatusCode::FORBIDDEN,
            "agent refused on {method} {path}: {raw_ag}"
        );
        assert!(!raw_ag.contains("person-only-vault.pdf"));

        let (st_dev, _, raw_dev) = send_json(&http, method.clone(), &url, &dev_tok, None).await;
        assert_eq!(
            st_dev,
            StatusCode::FORBIDDEN,
            "dev token refused on {method} {path}: {raw_dev}"
        );
        assert!(!raw_dev.contains("person-only-vault.pdf"));

        let (st_host, body_host) =
            signed_host_request(&http, &base, method.clone(), &host_seed, ws, host_id, path).await;
        // Signed work hosts fail closed with 401 on any route outside `is_allowed_signed_path`.
        assert_eq!(
            st_host,
            StatusCode::UNAUTHORIZED,
            "signed work host refused on {method} {path}: {body_host}"
        );
    }

    assert_eq!(
        archive_calls.load(Ordering::SeqCst),
        0,
        "0 archive calls from refused credentials"
    );
    let still_active: bool = sqlx::query_scalar(
        "SELECT deleted_at IS NULL FROM file_vault_original WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(orig.id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert!(
        still_active,
        "original untouched by non-person delete attempts"
    );

    // Positive control: full person app session reads and deletes.
    let (st_ok, body_ok, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &owner_tok,
        None,
    )
    .await;
    assert_eq!(st_ok, StatusCode::OK);
    assert_eq!(body_ok["total"], 1);

    let (st_del_ok, _, _) = send_json(
        &http,
        Method::DELETE,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        &owner_tok,
        None,
    )
    .await;
    assert_eq!(st_del_ok, StatusCode::OK);
}

// ---------------------------------------------------------------------------
// AC-12: Workspace switch OFF closes all vault read/delete routes while
// preserving existing attachment reads and temporary reclaim sweep
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn workspace_switch_off_closes_vault_routes_while_preserving_existing_attachment_reads_and_reclaim(
) {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "switch-off").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let ch = seed_channel(&su, ws, "public", "general", owner.id).await;
    join_channel(&su, ws, ch, owner.id, "owner", None).await;
    let tok = login(&http, &base, ws, &owner).await;

    let now = Utc::now();
    let old = now - ChronoDuration::days(45);
    let (msg_id, msg_seq) = seed_message(&su, ws, ch, owner.id, "hello", now).await;
    let (att_msg, _) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        Some(msg_id),
        Some(msg_seq),
        "msg-att.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let (att_draft_fresh, _) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "fresh-draft.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        now,
    )
    .await;
    let (att_draft_expired, drive_expired) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "expired-draft.pdf",
        "application/pdf",
        256,
        "complete",
        old,
    )
    .await;
    let (att_vault, _) = seed_attachment(
        &su,
        ws,
        ch,
        owner.id,
        None,
        None,
        "vault-off.pdf",
        "application/pdf",
        FIXTURE_BYTES.len() as i64,
        "complete",
        old,
    )
    .await;
    let orig = publish_original(
        &app,
        ws,
        owner.id,
        att_vault,
        ch,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("publish");

    // Default switch is OFF -> all 5 vault routes return 404 file_collections_disabled.
    for (method, path) in [
        (
            Method::GET,
            format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        ),
        (
            Method::GET,
            format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        ),
        (
            Method::GET,
            format!(
                "{base}/v1/workspaces/{ws}/file-vault/originals/{}/content",
                orig.id
            ),
        ),
        (
            Method::GET,
            format!(
                "{base}/v1/workspaces/{ws}/file-vault/originals/{}/deletion-check",
                orig.id
            ),
        ),
        (
            Method::DELETE,
            format!("{base}/v1/workspaces/{ws}/file-vault/originals/{}", orig.id),
        ),
    ] {
        let (st, body, _) = send_json(&http, method.clone(), &path, &tok, None).await;
        assert_eq!(
            st,
            StatusCode::NOT_FOUND,
            "switch off closes {method} {path}"
        );
        assert_eq!(body["error"]["code"], "file_collections_disabled");
    }

    // Existing attachment content reads keep working unchanged (live message + own fresh draft),
    // while the published vault original stays off the legacy draft route.
    for att_ok in [att_msg, att_draft_fresh] {
        let resp = http
            .get(format!(
                "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{att_ok}/content"
            ))
            .bearer_auth(&tok)
            .send()
            .await
            .expect("existing attachment content");
        assert_eq!(resp.status(), StatusCode::OK);
        assert_eq!(resp.bytes().await.unwrap().as_ref(), FIXTURE_BYTES);
    }
    let resp_vault_legacy = http
        .get(format!(
            "{base}/v1/workspaces/{ws}/channels/{ch}/attachments/{att_vault}/content"
        ))
        .bearer_auth(&tok)
        .send()
        .await
        .expect("vault via legacy attachment route");
    assert_eq!(resp_vault_legacy.status(), StatusCode::NOT_FOUND);

    // Reclaim sweep still reclaims expired draft while preserving vault original.
    let recorder = Arc::new(RecordingDeleter::default());
    let deleter: Arc<dyn AttachmentDeleter> = recorder.clone();
    let mut failures = 0u32;
    let sweep = sweep_workspace(&app, ws, UNBOUND_TTL, 50, &deleter, &mut failures)
        .await
        .expect("sweep");
    assert_eq!(sweep.counts.reclaimed, 1);
    assert_eq!(recorder.calls(), vec![drive_expired]);
    let expired_left: i64 =
        sqlx::query_scalar("SELECT count(*) FROM attachment WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(att_draft_expired)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(expired_left, 0, "expired temp draft reclaimed");

    // Turning switch ON opens the vault routes.
    set_file_collections_switch(&http, &base, ws, &tok, true).await;
    let (st_on, body_on, _) = send_json(
        &http,
        Method::GET,
        &format!("{base}/v1/workspaces/{ws}/file-vault/originals"),
        &tok,
        None,
    )
    .await;
    assert_eq!(st_on, StatusCode::OK);
    assert_eq!(body_on["total"], 1);
}

// ---------------------------------------------------------------------------
// AC-13: RLS FORCE, NULLIF ws_isolation policy, momo_app-only lockdown,
// and 0 new BYPASSRLS roles
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn new_vault_tables_pass_rls_force_lockdown_and_zero_new_bypassrls_roles() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;

    for table in [
        "file_collection",
        "file_collection_item",
        "file_vault_original",
        "file_collection_event",
    ] {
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
                .is_some_and(|s| s.contains("app.workspace_id") && s.contains("NULLIF")),
            "{table}.ws_isolation USING must use NULLIF(app.workspace_id, ''): {qual:?}"
        );
        assert!(
            with_check
                .as_deref()
                .is_some_and(|s| s.contains("app.workspace_id") && s.contains("NULLIF")),
            "{table}.ws_isolation WITH CHECK must use NULLIF(app.workspace_id, ''): {with_check:?}"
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
            AND c.relname IN ('file_vault_original', 'file_collection_event') \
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

// ---------------------------------------------------------------------------
// AC-16 (#6648 security review): Adding/removing a hidden item NEVER advances
// revision or updatedAtMs for non-readers, while advancing them for readers
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn hidden_item_add_and_remove_never_advance_revision_or_updated_at_for_non_readers() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;
    let (base, _) = spawn_server(app.clone()).await;
    let http = reqwest::Client::new();

    let ws = seed_workspace(&su, "rev-iso").await;
    let bob = seed_human(&su, ws, "owner", "Bob Admin").await;
    let alice = seed_human(&su, ws, "member", "Alice A Only").await;
    let guest = seed_human(&su, ws, "guest", "Floor Guest").await;

    let ch_a = seed_channel(&su, ws, "public", "chan-a", bob.id).await;
    let ch_b = seed_channel(&su, ws, "private", "chan-b-secret", bob.id).await;
    join_channel(&su, ws, ch_a, bob.id, "owner", None).await;
    join_channel(&su, ws, ch_a, alice.id, "member", None).await;
    join_channel(&su, ws, ch_b, bob.id, "owner", None).await;

    let tok_bob = login(&http, &base, ws, &bob).await;
    let tok_alice = login(&http, &base, ws, &alice).await;
    let tok_guest = login(&http, &base, ws, &guest).await;
    set_file_collections_switch(&http, &base, ws, &tok_bob, true).await;

    let t0 = Utc::now() - ChronoDuration::seconds(30);
    let (msg_a1, seq_a1) = seed_message(&su, ws, ch_a, bob.id, "below floor", t0).await;
    let (msg_a2, seq_a2) = seed_message(&su, ws, ch_a, bob.id, "above floor", t0).await;
    join_channel(&su, ws, ch_a, guest.id, "guest", Some(seq_a2)).await;

    let (att_a1, _) = seed_attachment(
        &su,
        ws,
        ch_a,
        bob.id,
        Some(msg_a1),
        Some(seq_a1),
        "old-a1.pdf",
        "application/pdf",
        256,
        "complete",
        t0,
    )
    .await;
    let (att_a2, _) = seed_attachment(
        &su,
        ws,
        ch_a,
        bob.id,
        Some(msg_a2),
        Some(seq_a2),
        "new-a2.pdf",
        "application/pdf",
        256,
        "complete",
        t0,
    )
    .await;
    let (att_b_vault, _) = seed_attachment(
        &su,
        ws,
        ch_b,
        bob.id,
        None,
        None,
        "secret-b-vault.pdf",
        "application/pdf",
        256,
        "complete",
        t0,
    )
    .await;
    publish_original(
        &app,
        ws,
        bob.id,
        att_b_vault,
        ch_b,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("publish vault original in ch_b");

    // --- Part A: Workspace collection (Alice sees ch_a only; Bob sees ch_a + ch_b) ---
    let col_ws = seed_collection(&su, ws, "workspace", None, "Shared Vault Pack", bob.id, t0).await;
    add_item(&app, ws, bob.id, col_ws, att_a2)
        .await
        .expect("seed visible item");

    let fetch_ws_col = |tok: &str| {
        let http = http.clone();
        let url = format!("{base}/v1/workspaces/{ws}/file-collections");
        let tok = tok.to_string();
        async move {
            let (st, body, _) = send_json(&http, Method::GET, &url, &tok, None).await;
            assert_eq!(st, StatusCode::OK);
            let c = &body["collections"][0];
            (
                c["revision"].as_i64().unwrap(),
                c["updatedAtMs"].as_i64().unwrap(),
                c["itemCount"].as_i64().unwrap(),
            )
        }
    };

    let (alice_rev0, alice_upd0, alice_cnt0) = fetch_ws_col(&tok_alice).await;
    let (bob_rev0, bob_upd0, bob_cnt0) = fetch_ws_col(&tok_bob).await;
    assert_eq!((alice_rev0, alice_cnt0), (2, 1));
    assert_eq!((bob_rev0, bob_cnt0), (2, 1));

    tokio::time::sleep(Duration::from_millis(20)).await;
    add_item(&app, ws, bob.id, col_ws, att_b_vault)
        .await
        .expect("bob adds hidden ch_b vault original");

    let (alice_rev1, alice_upd1, alice_cnt1) = fetch_ws_col(&tok_alice).await;
    let (bob_rev1, bob_upd1, bob_cnt1) = fetch_ws_col(&tok_bob).await;
    assert_eq!(
        (alice_rev1, alice_upd1, alice_cnt1),
        (alice_rev0, alice_upd0, 1),
        "adding a hidden item must NOT change Alice's revision or updatedAtMs"
    );
    assert_eq!(bob_rev1, bob_rev0 + 1);
    assert!(bob_upd1 > bob_upd0);
    assert_eq!(bob_cnt1, 2);

    tokio::time::sleep(Duration::from_millis(20)).await;
    remove_item(&app, ws, bob.id, col_ws, att_b_vault)
        .await
        .expect("bob removes hidden ch_b vault original");

    let (alice_rev2, alice_upd2, alice_cnt2) = fetch_ws_col(&tok_alice).await;
    let (bob_rev2, bob_upd2, bob_cnt2) = fetch_ws_col(&tok_bob).await;
    assert_eq!(
        (alice_rev2, alice_upd2, alice_cnt2),
        (alice_rev0, alice_upd0, 1),
        "removing a hidden item must NOT change Alice's revision or updatedAtMs"
    );
    assert_eq!(bob_rev2, bob_rev0 + 2);
    assert!(bob_upd2 > bob_upd1);
    assert_eq!(bob_cnt2, 1);

    // --- Part B: Channel collection with guest read floor (below-floor add/remove hidden) ---
    let col_ch = seed_collection(&su, ws, "channel", Some(ch_a), "Channel Pack", bob.id, t0).await;
    add_item(&app, ws, bob.id, col_ch, att_a2)
        .await
        .expect("seed above-floor item");

    let fetch_ch_col = |tok: &str| {
        let http = http.clone();
        let url = format!("{base}/v1/workspaces/{ws}/channels/{ch_a}/file-collections");
        let tok = tok.to_string();
        async move {
            let (st, body, _) = send_json(&http, Method::GET, &url, &tok, None).await;
            assert_eq!(st, StatusCode::OK);
            let c = &body["collections"][0];
            (
                c["revision"].as_i64().unwrap(),
                c["updatedAtMs"].as_i64().unwrap(),
                c["itemCount"].as_i64().unwrap(),
            )
        }
    };

    let (guest_rev0, guest_upd0, guest_cnt0) = fetch_ch_col(&tok_guest).await;
    let (bob_ch_rev0, bob_ch_upd0, _) = fetch_ch_col(&tok_bob).await;
    assert_eq!(guest_cnt0, 1);

    tokio::time::sleep(Duration::from_millis(20)).await;
    add_item(&app, ws, bob.id, col_ch, att_a1)
        .await
        .expect("bob adds below-floor item");
    tokio::time::sleep(Duration::from_millis(20)).await;
    remove_item(&app, ws, bob.id, col_ch, att_a1)
        .await
        .expect("bob removes below-floor item");

    let (guest_rev2, guest_upd2, guest_cnt2) = fetch_ch_col(&tok_guest).await;
    let (bob_ch_rev2, bob_ch_upd2, _) = fetch_ch_col(&tok_bob).await;
    assert_eq!(
        (guest_rev2, guest_upd2, guest_cnt2),
        (guest_rev0, guest_upd0, 1),
        "below-floor add+remove must NOT advance guest's observed revision or updatedAtMs"
    );
    assert_eq!(bob_ch_rev2, bob_ch_rev0 + 2);
    assert!(bob_ch_upd2 > bob_ch_upd0);
}

// ---------------------------------------------------------------------------
// AC-17 (#6648 security review): Write paths enforce live channel membership,
// regular-channel boundary, and per-message history_from_seq read floor
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with file_vault_originals migration + bootstrap_roles.sql"]
async fn collection_item_writes_enforce_channel_membership_and_read_floor() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let app = momo_app_pool().await;

    let ws = seed_workspace(&su, "write-floor").await;
    let owner = seed_human(&su, ws, "owner", "Owner").await;
    let outsider_admin = seed_human(&su, ws, "admin", "Outside Admin").await;
    let leaver = seed_human(&su, ws, "member", "Former Member").await;
    let guest = seed_human(&su, ws, "guest", "Floored Guest").await;

    let ch_pub = seed_channel(&su, ws, "public", "pub-ch", owner.id).await;
    let ch_priv = seed_channel(&su, ws, "private", "priv-ch", owner.id).await;
    let ch_dm = seed_channel(&su, ws, "dm", "", owner.id).await;

    join_channel(&su, ws, ch_pub, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_priv, owner.id, "owner", None).await;
    join_channel(&su, ws, ch_priv, leaver.id, "member", None).await;
    join_channel(&su, ws, ch_dm, owner.id, "member", None).await;
    join_channel(&su, ws, ch_dm, outsider_admin.id, "member", None).await;

    let now = Utc::now();
    let (msg_below, seq_below) = seed_message(&su, ws, ch_pub, owner.id, "seq1", now).await;
    let (msg_above, seq_above) = seed_message(&su, ws, ch_pub, owner.id, "seq2", now).await;
    let (msg_priv, seq_priv) = seed_message(&su, ws, ch_priv, owner.id, "priv", now).await;
    let (msg_dm, seq_dm) = seed_message(&su, ws, ch_dm, owner.id, "dm", now).await;

    join_channel(&su, ws, ch_pub, guest.id, "guest", Some(seq_above)).await;
    leave_channel_sql(&su, ws, ch_priv, leaver.id).await;

    let (att_below, _) = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(msg_below),
        Some(seq_below),
        "below.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let (att_above, _) = seed_attachment(
        &su,
        ws,
        ch_pub,
        owner.id,
        Some(msg_above),
        Some(seq_above),
        "above.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let (att_priv_msg, _) = seed_attachment(
        &su,
        ws,
        ch_priv,
        owner.id,
        Some(msg_priv),
        Some(seq_priv),
        "priv-msg.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    let (att_priv_vault, _) = seed_attachment(
        &su,
        ws,
        ch_priv,
        owner.id,
        None,
        None,
        "priv-vault.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;
    publish_original(
        &app,
        ws,
        owner.id,
        att_priv_vault,
        ch_priv,
        VaultFileSource::DirectUpload,
    )
    .await
    .expect("publish priv vault");
    let (att_dm, _) = seed_attachment(
        &su,
        ws,
        ch_dm,
        owner.id,
        Some(msg_dm),
        Some(seq_dm),
        "dm-file.pdf",
        "application/pdf",
        128,
        "complete",
        now,
    )
    .await;

    let col_ws = seed_collection(&su, ws, "workspace", None, "WS Col", owner.id, now).await;
    let col_guest_ch = seed_collection(
        &su,
        ws,
        "channel",
        Some(ch_pub),
        "Guest Pack",
        guest.id,
        now,
    )
    .await;

    // 1. Outside workspace admin cannot add private channel's message OR vault original.
    assert_eq!(
        add_item(&app, ws, outsider_admin.id, col_ws, att_priv_msg).await,
        Err(FileCollectionItemWriteError::AttachmentNotReadable)
    );
    assert_eq!(
        add_item(&app, ws, outsider_admin.id, col_ws, att_priv_vault).await,
        Err(FileCollectionItemWriteError::AttachmentNotReadable)
    );

    // 2. Former member who left private channel cannot add its files.
    assert_eq!(
        add_item(&app, ws, leaver.id, col_ws, att_priv_msg).await,
        Err(FileCollectionItemWriteError::AttachmentNotReadable)
    );
    assert_eq!(
        add_item(&app, ws, leaver.id, col_ws, att_priv_vault).await,
        Err(FileCollectionItemWriteError::AttachmentNotReadable)
    );

    // 3. DM attachment cannot be added into a workspace collection.
    assert_eq!(
        add_item(&app, ws, owner.id, col_ws, att_dm).await,
        Err(FileCollectionItemWriteError::AttachmentNotReadable)
    );

    // 4. Guest cannot add a below-floor message attachment, but CAN add an above-floor one.
    assert_eq!(
        add_item(&app, ws, guest.id, col_guest_ch, att_below).await,
        Err(FileCollectionItemWriteError::AttachmentNotReadable)
    );
    add_item(&app, ws, guest.id, col_guest_ch, att_above)
        .await
        .expect("guest can add above-floor message attachment");

    // 5. Guest cannot add into a workspace collection at all.
    assert_eq!(
        add_item(&app, ws, guest.id, col_ws, att_above).await,
        Err(FileCollectionItemWriteError::NotEligible)
    );

    // 6. Remove path enforces read floor and live origin-channel membership too:
    //    Owner adds att_below to col_guest_ch (valid for owner), then guest (creator!)
    //    tries to remove att_below -> refused with ItemNotFound (below guest's floor).
    add_item(&app, ws, owner.id, col_guest_ch, att_below)
        .await
        .expect("owner adds att_below");
    assert_eq!(
        remove_item(&app, ws, guest.id, col_guest_ch, att_below).await,
        Err(FileCollectionItemWriteError::ItemNotFound),
        "guest cannot remove a below-floor item even from their own collection"
    );

    // Outside workspace admin cannot remove a private-channel item from col_ws either.
    add_item(&app, ws, owner.id, col_ws, att_priv_vault)
        .await
        .expect("owner adds priv vault");
    assert_eq!(
        remove_item(&app, ws, outsider_admin.id, col_ws, att_priv_vault).await,
        Err(FileCollectionItemWriteError::ItemNotFound),
        "workspace admin outside private channel cannot remove unreadable item"
    );

    // Positive controls: guest removes their readable above-floor item; owner removes priv vault.
    remove_item(&app, ws, guest.id, col_guest_ch, att_above)
        .await
        .expect("guest removes readable item");
    remove_item(&app, ws, owner.id, col_ws, att_priv_vault)
        .await
        .expect("owner removes readable vault original item");
}

struct ConfHarness<'a> {
    su: &'a PgPool,
    app: &'a PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
    now: DateTime<Utc>,
}

impl ConfHarness<'_> {
    async fn user(&self, ws: Uuid, role: &str, name: &str) -> (Uuid, String) {
        let u = seed_human(self.su, ws, role, name).await;
        (u.id, login(&self.http, &self.base, ws, &u).await)
    }
    async fn set_policy(&self, ch: Uuid, conf: bool) {
        let q = if conf {
            "INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,\
               content_read_ceiling,is_confidential,organize_mode) \
             VALUES ($1,$2,'channel_only','none',true,'on_ask') \
             ON CONFLICT (workspace_id,channel_id) DO UPDATE SET \
               export_scope='channel_only',content_read_ceiling='none',\
               is_confidential=true,organize_mode='on_ask'"
        } else {
            "UPDATE channel_file_policy SET export_scope='workspace',\
               content_read_ceiling='granted_collections',is_confidential=false,\
               organize_mode='suggest_confirm' WHERE workspace_id=$1 AND channel_id=$2"
        };
        sqlx::query(q)
            .bind(self.ws)
            .bind(ch)
            .execute(self.su)
            .await
            .unwrap();
    }
    async fn raw(&self, m: Method, u: &str, t: &str, r: Option<&str>) -> (StatusCode, bool, Bytes) {
        let mut req = self.http.request(m, u).bearer_auth(t);
        if let Some(rv) = r {
            req = req.header("Range", rv);
        }
        let resp = req.send().await.expect("raw http");
        let (st, cr) = (resp.status(), resp.headers().contains_key("content-range"));
        (st, cr, resp.bytes().await.expect("raw body"))
    }
    async fn get(&self, url: &str, tok: &str) -> (StatusCode, Value, String) {
        send_json(&self.http, Method::GET, url, tok, None).await
    }
    async fn put_pdf(&self, ch: Uuid, own: Uuid, name: &str, age_s: i64) -> Uuid {
        let ts = self.now - ChronoDuration::seconds(age_s);
        let (su, ws, n) = (self.su, self.ws, FIXTURE_BYTES.len() as i64);
        let m = "application/pdf";
        let (att, _) =
            seed_attachment(su, ws, ch, own, None, None, name, m, n, "complete", ts).await;
        let orig = publish_original(self.app, ws, own, att, ch, VaultFileSource::DirectUpload)
            .await
            .unwrap();
        let q = "UPDATE file_vault_original SET published_at=$3 WHERE workspace_id=$1 AND id=$2";
        sqlx::query(q)
            .bind(ws)
            .bind(orig.id)
            .bind(ts)
            .execute(su)
            .await
            .unwrap();
        orig.id
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with channel_file_policy migration + bootstrap_roles.sql"]
async fn confidential_anchor_channel_blocks_vault_reads_and_range_preserves_original_and_delete() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool_with_max(8).await);
    let (base, drive_calls) = spawn_server(app.clone()).await;
    let ws = seed_workspace(&su, "conf-v1").await;
    let ws_b = seed_workspace(&su, "conf-v2").await;
    let now = Utc::now();
    let h = ConfHarness {
        su: &su,
        app: &app,
        http: reqwest::Client::new(),
        base,
        ws,
        now,
    };

    let (own_id, t_own) = h.user(ws, "owner", "Owner").await;
    let (rd_id, t_rd) = h.user(ws, "member", "Reader").await;
    let (_, t_out) = h.user(ws, "member", "Outsider").await;
    let (_, t_wg) = h.user(ws, "guest", "WsGuest").await;
    let (cg_id, t_cg) = h.user(ws, "member", "ChGuest").await;
    let (lv_id, t_lv) = h.user(ws, "member", "Leaver").await;
    let (dm_id, t_dm) = h.user(ws, "member", "Demoted").await;
    let (_, t_other) = h.user(ws_b, "owner", "OtherWs").await;
    set_file_collections_switch(&h.http, &h.base, ws, &t_own, true).await;
    set_file_collections_switch(&h.http, &h.base, ws_b, &t_other, true).await;

    let ch_reg = seed_channel(&su, ws, "public", "reg-files", own_id).await;
    let ch_arch = seed_channel(&su, ws, "private", "arch-reg", own_id).await;
    let ch_conf = seed_channel(&su, ws, "private", "conf-ops", own_id).await;
    for ch in [ch_reg, ch_arch, ch_conf] {
        join_channel(&su, ws, ch, own_id, "owner", None).await;
        join_channel(&su, ws, ch, rd_id, "member", None).await;
    }
    join_channel(&su, ws, ch_conf, cg_id, "guest", None).await;
    join_channel(&su, ws, ch_conf, lv_id, "member", None).await;
    join_channel(&su, ws, ch_conf, dm_id, "member", None).await;

    let o_reg = h.put_pdf(ch_reg, own_id, "reg-guide.pdf", 10).await;
    let o_conf = h.put_pdf(ch_conf, own_id, "conf-board.pdf", 15).await;
    let o_arch = h.put_pdf(ch_arch, own_id, "arch-notes.pdf", 20).await;
    let o_tail = h.put_pdf(ch_conf, own_id, "conf-ledger.pdf", 30).await;
    let ts_c = now - ChronoDuration::seconds(15);

    let list_u = format!("{}/v1/workspaces/{ws}/file-vault/originals", h.base);
    let det_u = format!("{list_u}/{o_conf}");
    let cnt_u = format!("{det_u}/content");
    let (r_ok, r_hi) = (Some("bytes=0-3"), Some("bytes=99999-"));
    let (ok, nf) = (StatusCode::OK, StatusCode::NOT_FOUND);
    let (pc, fb) = (StatusCode::PARTIAL_CONTENT, StatusCode::FORBIDDEN);

    // Baseline before confidential: detail 200, content 200, Range 206, HEAD 200.
    assert_eq!(h.raw(Method::GET, &det_u, &t_rd, None).await.0, ok);
    let (sc0, _, bc0) = h.raw(Method::GET, &cnt_u, &t_rd, None).await;
    assert_eq!((sc0, bc0.as_ref()), (ok, FIXTURE_BYTES));
    let (sr0, cr0, br0) = h.raw(Method::GET, &cnt_u, &t_rd, r_ok).await;
    assert_eq!((sr0, cr0, br0.as_ref()), (pc, true, &FIXTURE_BYTES[..4]));
    assert_eq!(h.raw(Method::HEAD, &cnt_u, &t_rd, None).await.0, ok);

    // Archive ch_arch, flip ch_conf to confidential, and remove leaver.
    let qa = "UPDATE channel SET archived_at = now() WHERE workspace_id = $1 AND id = $2";
    sqlx::query(qa)
        .bind(ws)
        .bind(ch_arch)
        .execute(&su)
        .await
        .unwrap();
    h.set_policy(ch_conf, true).await;
    leave_channel_sql(&su, ws, ch_conf, lv_id).await;

    // AC-1 & AC-3: detail/content/HEAD/Range match missing 404 twice; 0 drive reads; row intact.
    let miss_u = format!("{list_u}/{}", Uuid::new_v4());
    let miss_c = format!("{miss_u}/content");
    let m_d = h.raw(Method::GET, &miss_u, &t_rd, None).await;
    let m_c = h.raw(Method::GET, &miss_c, &t_rd, None).await;
    let m_r = h.raw(Method::GET, &miss_c, &t_rd, r_ok).await;
    let m_o = h.raw(Method::GET, &miss_c, &t_rd, r_hi).await;
    assert_eq!(m_d.0, nf);
    let calls0 = drive_calls.load(Ordering::SeqCst);
    for _ in 0..2 {
        assert_eq!(h.raw(Method::GET, &det_u, &t_rd, None).await, m_d);
        assert_eq!(h.raw(Method::GET, &cnt_u, &t_rd, r_ok).await, m_r);
        assert_eq!(h.raw(Method::GET, &cnt_u, &t_rd, r_hi).await, m_o);
        assert_eq!(h.raw(Method::GET, &cnt_u, &t_rd, None).await, m_c);
        let (sh, _, bh) = h.raw(Method::HEAD, &cnt_u, &t_rd, None).await;
        assert_eq!((sh, bh.len()), (nf, 0));
    }
    assert_eq!(drive_calls.load(Ordering::SeqCst), calls0);
    assert_eq!(h.raw(Method::GET, &cnt_u, &t_own, r_ok).await.0, nf);
    let qr = "SELECT version_no FROM file_vault_original \
               WHERE workspace_id=$1 AND id=$2 AND deleted_at IS NULL";
    let ver: i32 = sqlx::query_scalar(qr)
        .bind(ws)
        .bind(o_conf)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(ver, 1);

    // AC-2: list, filters, nextCursor hide confidential rows; archived regular stays open.
    let (st, b2, r2) = h.get(&format!("{list_u}?limit=2"), &t_rd).await;
    assert_eq!((st, b2["total"].as_i64()), (ok, Some(2)));
    assert!(b2["nextCursor"].is_null() && b2["items"].as_array().unwrap().len() == 2);
    assert_eq!(
        (&b2["items"][0]["id"], &b2["items"][1]["id"]),
        (&json!(o_reg), &json!(o_arch))
    );
    assert!(!r2.contains("conf-board.pdf") && !r2.contains("conf-ledger.pdf"));

    let (_, p1, _) = h.get(&format!("{list_u}?limit=1"), &t_rd).await;
    let cur = p1["nextCursor"].as_str().expect("cursor");
    let (_, p2, _) = h
        .get(&format!("{list_u}?limit=1&cursor={cur}"), &t_rd)
        .await;
    assert_eq!(
        (&p1["items"][0]["id"], &p2["items"][0]["id"]),
        (&json!(o_reg), &json!(o_arch))
    );
    assert!(p2["nextCursor"].is_null());

    let ms = ts_c.timestamp_millis();
    for qs in [
        format!("channelId={ch_conf}"),
        "q=conf-".to_string(),
        format!("source=direct_upload&kind=document&channelId={ch_conf}"),
        format!("uploaderId={own_id}&q=ledger"),
        format!("fromMs={}&toMs={}", ms - 1000, ms + 1000),
    ] {
        let (sf, bf, rf) = h.get(&format!("{list_u}?{qs}"), &t_rd).await;
        assert_eq!((sf, bf["total"].as_i64()), (ok, Some(0)));
        assert!(bf["nextCursor"].is_null());
        assert!(!rf.contains("conf-board.pdf") && !rf.contains("conf-ledger.pdf"));
    }

    let arch_u = format!("{list_u}/{o_arch}");
    let arch_c = format!("{arch_u}/content");
    assert_eq!(h.get(&arch_u, &t_rd).await.0, ok);
    let (sa, _, ba) = h.raw(Method::GET, &arch_c, &t_rd, r_ok).await;
    assert_eq!((sa, ba.as_ref()), (pc, &FIXTURE_BYTES[..4]));

    for tok in [&t_out, &t_cg, &t_lv] {
        let (sl, bl, rl) = h.get(&list_u, tok).await;
        assert_eq!((sl, bl["total"].as_i64()), (ok, Some(0)));
        assert!(!rl.contains("conf-board.pdf") && !rl.contains("conf-ledger.pdf"));
        assert_eq!(h.get(&det_u, tok).await.0, nf);
    }
    let (swg, _, rwg) = h.get(&list_u, &t_wg).await;
    assert_eq!((swg, rwg.contains("conf-board.pdf")), (fb, false));
    let (sow, _, row_ws) = h.get(&list_u, &t_other).await;
    assert_eq!((sow, row_ws.contains("conf-board.pdf")), (fb, false));
    let ws_b_u = format!("{}/v1/workspaces/{ws_b}/file-vault/originals", h.base);
    let (sb, bb, rb) = h.get(&ws_b_u, &t_other).await;
    assert_eq!((sb, bb["total"].as_i64()), (ok, Some(0)));
    assert!(!rb.contains("conf-ledger.pdf"));

    // AC-3: delete judgment & authority unchanged while confidential.
    let del_u = format!("{list_u}/{o_tail}");
    let chk_u = format!("{del_u}/deletion-check");
    assert_eq!(h.get(&chk_u, &t_rd).await.0, fb);
    assert_eq!(h.get(&chk_u, &t_out).await.0, nf);
    let (sc, bc, _) = h.get(&chk_u, &t_own).await;
    assert_eq!((sc, bc["mode"].as_str()), (ok, Some("primary")));
    let (sd_st, bd, _) = send_json(&h.http, Method::DELETE, &del_u, &t_own, None).await;
    assert_eq!((sd_st, bd["versionNo"].as_i64()), (ok, Some(1)));

    // AC-3: lift confidential -> only live eligible non-guest members regain read access.
    join_channel(&su, ws, ch_conf, dm_id, "guest", None).await;
    h.set_policy(ch_conf, false).await;
    let (sbk, _, bbk) = h.raw(Method::GET, &cnt_u, &t_rd, r_ok).await;
    assert_eq!((sbk, bbk.as_ref()), (pc, &FIXTURE_BYTES[..4]));
    for tok in [&t_lv, &t_dm, &t_out] {
        for _ in 0..2 {
            assert_eq!(h.raw(Method::GET, &det_u, tok, None).await.0, nf);
            assert_eq!(h.raw(Method::GET, &cnt_u, tok, r_ok).await.0, nf);
        }
    }
}

struct PubHarness<'a> {
    su: &'a PgPool,
    app: &'a PgPool,
    ws: Uuid,
    now: DateTime<Utc>,
}

impl PubHarness<'_> {
    async fn att(&self, ch: Uuid, u: Uuid, n: &str) -> Uuid {
        let (su, ws, m, t) = (self.su, self.ws, "application/pdf", self.now);
        seed_attachment(su, ws, ch, u, None, None, n, m, 64, "complete", t)
            .await
            .0
    }
    async fn counts(&self, a: Uuid) -> (i64, i64) {
        let q = "SELECT \
            (SELECT count(*) FROM file_vault_original WHERE workspace_id=$1 AND attachment_id=$2), \
            (SELECT count(*) FROM audit_log WHERE workspace_id=$1 \
               AND action='file_vault_original.published' AND detail->>'attachment_id'=$2::text)";
        sqlx::query_as(q)
            .bind(self.ws)
            .bind(a)
            .fetch_one(self.su)
            .await
            .unwrap()
    }
    async fn ok(&self, u: Uuid, ch: Uuid, n: &str, s: VaultFileSource) -> (Uuid, Uuid) {
        let a = self.att(ch, u, n).await;
        let v = publish_original(self.app, self.ws, u, a, ch, s)
            .await
            .unwrap();
        assert_eq!((v.version_no, self.counts(a).await), (1, (1, 1)));
        (a, v.id)
    }
    async fn deny(&self, u: Uuid, ch: Uuid, n: &str, want: VaultOriginalPublishError) {
        let a = self.att(ch, u, n).await;
        let r = publish_original(self.app, self.ws, u, a, ch, VaultFileSource::DirectUpload).await;
        assert_eq!((r, self.counts(a).await), (Err(want), (0, 0)));
    }
    async fn race(
        &self,
        target: (Uuid, Uuid),
        sql: &str,
        m: Option<Uuid>,
        want: VaultOriginalPublishError,
    ) {
        let (u, ch) = target;
        let a = self.att(ch, u, "race.pdf").await;
        let mut tx1 = self.su.begin().await.unwrap();
        let pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
            .fetch_one(&mut *tx1)
            .await
            .unwrap();
        let q = sqlx::query(sql).bind(self.ws).bind(ch);
        (if let Some(mid) = m { q.bind(mid) } else { q })
            .execute(&mut *tx1)
            .await
            .unwrap();
        let (app_c, ws) = (self.app.clone(), self.ws);
        let h = tokio::spawn(async move {
            publish_original(&app_c, ws, u, a, ch, VaultFileSource::DirectUpload).await
        });
        let qw =
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid)))";
        let mut blocked = false;
        for _ in 0..150 {
            let w: bool = sqlx::query_scalar(qw)
                .bind(pid)
                .fetch_one(self.su)
                .await
                .unwrap();
            if w || h.is_finished() {
                blocked = w;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        tx1.commit().await.unwrap();
        assert_eq!(
            (blocked, h.await.expect("race"), self.counts(a).await),
            (true, Err(want), (0, 0))
        );
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL (DATABASE_URL) with channel_file_policy migration + bootstrap_roles.sql"]
async fn publish_vault_original_rejects_confidential_and_serializes_concurrent_races() {
    let _guard = test_lock().await;
    ensure_schema_and_roles();
    let (su, app) = (superuser_pool().await, momo_app_pool_with_max(8).await);
    let (ws, ws_b, now) = (
        seed_workspace(&su, "pub-conf-a").await,
        seed_workspace(&su, "pub-conf-b").await,
        Utc::now(),
    );
    let h = PubHarness {
        su: &su,
        app: &app,
        ws,
        now,
    };
    let own = seed_human(&su, ws, "owner", "Owner").await.id;
    let adm = seed_human(&su, ws, "admin", "WsAdmin").await.id;
    let out = seed_human(&su, ws, "admin", "OutAdmin").await.id;
    let mem = seed_human(&su, ws, "member", "Member").await.id;
    let wg = seed_human(&su, ws, "guest", "WsGuest").await.id;
    let cg = seed_human(&su, ws, "member", "ChGuest").await.id;
    let oth = seed_human(&su, ws_b, "owner", "OtherWs").await.id;
    let ch_pub = seed_channel(&su, ws, "public", "reg-pub", own).await;
    let ch_priv = seed_channel(&su, ws, "private", "reg-priv", own).await;
    let ch_cpub = seed_channel(&su, ws, "public", "conf-pub", own).await;
    let ch_cpriv = seed_channel(&su, ws, "private", "conf-priv", own).await;
    let ch_arch = seed_channel(&su, ws, "public", "arch-pub", own).await;
    let ch_dm = seed_channel(&su, ws, "dm", "", own).await;
    let ch_rev = seed_channel(&su, ws, "private", "race-rev", own).await;
    let ch_oth = seed_channel(&su, ws_b, "public", "other-ws", oth).await;
    for ch in [ch_pub, ch_priv, ch_cpub, ch_cpriv, ch_arch, ch_dm, ch_rev] {
        join_channel(&su, ws, ch, own, "owner", None).await;
    }
    for ch in [ch_pub, ch_priv, ch_cpub, ch_cpriv, ch_rev] {
        join_channel(&su, ws, ch, mem, "member", None).await;
    }
    for (ch, u, r) in [
        (ch_cpub, adm, "admin"),
        (ch_cpriv, adm, "admin"),
        (ch_pub, wg, "member"),
        (ch_pub, cg, "guest"),
    ] {
        join_channel(&su, ws, ch, u, r, None).await;
    }
    join_channel(&su, ws_b, ch_oth, oth, "owner", None).await;

    let ins_reg = "INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,\
        content_read_ceiling,is_confidential,organize_mode) \
        VALUES ($1,$2,'workspace','granted_collections',false,'suggest_confirm')";
    let ins_conf = "INSERT INTO channel_file_policy (workspace_id,channel_id,export_scope,\
        content_read_ceiling,is_confidential,organize_mode) \
        VALUES ($1,$2,'channel_only','none',true,'on_ask')";
    let qa = "UPDATE channel SET archived_at=now() WHERE workspace_id=$1 AND id=$2";
    for (q, ch) in [
        (ins_reg, ch_priv),
        (ins_conf, ch_cpub),
        (ins_conf, ch_cpriv),
        (qa, ch_arch),
    ] {
        sqlx::query(q).bind(ws).bind(ch).execute(&su).await.unwrap();
    }

    use VaultFileSource as S;
    use VaultOriginalPublishError as E;

    // AC-1: regular public & joined regular private succeed once; concurrent duplicate yields 1 copy.
    let (a_pub, o_pub) = h.ok(mem, ch_pub, "pub.pdf", S::DirectUpload).await;
    let (_, o_priv) = h.ok(mem, ch_priv, "priv.pdf", S::ZipExtract).await;
    let a_dup = h.att(ch_pub, mem, "dup.pdf").await;
    let (r1, r2) = tokio::join!(
        publish_original(&app, ws, mem, a_dup, ch_pub, S::DirectUpload),
        publish_original(&app, ws, mem, a_dup, ch_pub, S::DirectUpload),
    );
    let tally = [&r1, &r2].iter().fold((0, 0), |(o, d), r| match r {
        Ok(v) if v.version_no == 1 => (o + 1, d),
        Err(E::AlreadyPublished) => (o, d + 1),
        other => panic!("unexpected dup outcome: {other:?}"),
    });
    assert_eq!((tally, h.counts(a_dup).await), ((1, 1), (1, 1)));

    // AC-2: confidential rejects owner/admin/member; archived/DM/cross-ws/non-member/guests fail.
    let m = "application/pdf";
    let a_oth = seed_attachment(
        &su, ws_b, ch_oth, oth, None, None, "o.pdf", m, 64, "complete", now,
    )
    .await
    .0;
    for (u, a, ch, want) in [
        (own, a_oth, ch_oth, E::AnchorChannelNotFound),
        (oth, a_pub, ch_pub, E::PublisherNotEligible),
    ] {
        assert_eq!(
            publish_original(&app, ws, u, a, ch, S::DirectUpload).await,
            Err(want)
        );
    }
    assert_eq!(h.counts(a_oth).await, (0, 0));
    for (u, ch, n, want) in [
        (own, ch_cpub, "cp-o.pdf", E::AnchorChannelConfidential),
        (adm, ch_cpub, "cp-a.pdf", E::AnchorChannelConfidential),
        (adm, ch_cpriv, "cv-a.pdf", E::AnchorChannelConfidential),
        (mem, ch_cpriv, "cv-m.pdf", E::AnchorChannelConfidential),
        (own, ch_arch, "arch.pdf", E::AnchorChannelArchived),
        (own, ch_dm, "dm.pdf", E::AnchorChannelNotRegular),
        (out, ch_priv, "op.pdf", E::NotAnchorChannelMember),
        (out, ch_cpriv, "oc.pdf", E::NotAnchorChannelMember),
        (wg, ch_pub, "wg.pdf", E::PublisherNotEligible),
        (cg, ch_pub, "cg.pdf", E::PublisherNotEligible),
    ] {
        h.deny(u, ch, n, want).await;
    }

    // AC-3: concurrent membership revoke & confidential insert/update block publish; baseline kept.
    let (mid, seq) = seed_message(&su, ws, ch_rev, own, "keep-rev", now).await;
    let (s_m, s_s) = (Some(mid), Some(seq));
    let (a_msg, drv) = seed_attachment(
        &su, ws, ch_rev, own, s_m, s_s, "km.pdf", m, 64, "complete", now,
    )
    .await;
    let rev_sql = "UPDATE membership SET left_at=now() WHERE workspace_id=$1 AND channel_id=$2 AND member_id=$3 AND left_at IS NULL";
    let upd_conf = "UPDATE channel_file_policy SET export_scope='channel_only',content_read_ceiling='none',is_confidential=true,organize_mode='on_ask' WHERE workspace_id=$1 AND channel_id=$2";
    for (t, q, bm, want) in [
        ((mem, ch_rev), rev_sql, Some(mem), E::NotAnchorChannelMember),
        ((own, ch_pub), ins_conf, None, E::AnchorChannelConfidential),
        ((own, ch_priv), upd_conf, None, E::AnchorChannelConfidential),
    ] {
        h.race(t, q, bm, want).await;
    }
    let q_keep = "SELECT \
        (SELECT status='complete' AND message_id=$2 AND drive_file_id=$3 FROM attachment WHERE workspace_id=$1 AND id=$4), \
        (SELECT version_no=1 AND deleted_at IS NULL AND anchor_channel_id=$5 FROM file_vault_original WHERE workspace_id=$1 AND id=$6), \
        (SELECT version_no=1 AND deleted_at IS NULL AND anchor_channel_id=$7 FROM file_vault_original WHERE workspace_id=$1 AND id=$8)";
    let kept: (Option<bool>, Option<bool>, Option<bool>) = sqlx::query_as(q_keep)
        .bind(ws)
        .bind(mid)
        .bind(&drv)
        .bind(a_msg)
        .bind(ch_pub)
        .bind(o_pub)
        .bind(ch_priv)
        .bind(o_priv)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(kept, (Some(true), Some(true), Some(true)));
}
