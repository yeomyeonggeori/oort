//! #6454 (그1) / ADR-0221 D1~D5 · D8 · D11 · D14 — 그룹 DM 만들기 본체 · 재시도 안전 · 10명 상한.
//!
//! 실제 격리 PostgreSQL 18(`momo_app` NOBYPASSRLS 역할 · 두 워크스페이스)에서 #6454 수용 기준
//! 전체를 검증한다.
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test --manifest-path server-rust/Cargo.toml -p momo-server \
//!     --test group_dm_pg -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `create_group_dm_recipient_bounds_and_uniform_404_and_agent_refusals` | `validate_group_dm_recipient_count`, `AgentsNotSupportedYet`, or workspace-role guest check removed |
//! | `create_group_dm_retry_idempotency_concurrency_fingerprint_and_replay_guards` | drop `request_fingerprint` comparison (`group_dm_request_conflict`) or `archived \|\| !actor_live` check (`group_dm_replay_unavailable`) |
//! | `create_group_dm_mid_tx_failure_leaves_zero_channels_and_memberships` | split create across separate transactions |
//! | `one_to_one_golden_response_and_concurrent_send_open_deadlock_free` | add `isGroup` to 1:1 `POST …/dms`, mutate 1:1 `dm_key`, or break `channel_seq` lock ordering |
//! | `member_cap_10_enforced_by_api_and_direct_sql_trigger_concurrent_and_single_statement` | `DROP TRIGGER membership_dm_member_cap_trg ON membership` (all three direct SQL refusals assert SQLSTATE `23514` and trigger message) |
//! | `human_only_enforced_by_middleware_and_direct_handler_calls` | add `/dms/groups` to `required_agent_scope` or remove `require_human` in `create_group`/`rename_group` |
//! | `rename_group_dm_validation_precedence_audit_system_line_and_clear` | swap participant check (404) after 1:1 check (400), drop Cc/Cf guard, skip audit/system line, or store raw name in audit detail |
//! | `empty_group_dm_hidden_from_non_creators_until_first_readable_message` | remove D8 `CASE WHEN ... THEN NOT dm_is_group(c)` predicate from `list_direct_messages` / `list_workspace_channels_within` / `list_read_state_projection` / `judge_targets` |
//! | `dm_is_group_truth_table_and_is_group_dto_projection` | alter `dm_is_group` prefix or cumulative membership rule, or omit `isGroup` from DM/channel list |
//! | `group_dm_memory_exclusion_and_count2_branch_alignment_on_shrunk_group` | drop `NOT dm_is_group(c)` from `hosted_connection_channel_ids_before_dm_admission` / `list_hosted_agent_dms_in_tx` / `dm_agent_message_visible` |
//! | `admin_channel_member_routes_refuse_1to1_and_group_dm_with_404_and_switch_off_contract` | mount group DM routes when `group_dm_enabled == false`, or widen admin channel member routes to `kind = 'dm'` |
//! | `empty_group_dm_excluded_from_non_creator_app_badge_until_first_readable_message` (#6485 #1) | remove D8 `CASE WHEN ... THEN NOT dm_is_group(c)` predicate from `momo_push::unread_badge` |
//! | `empty_group_dm_system_lines_return_zero_search_hits_for_non_creators` (#6485 #2) | remove D8 `CASE WHEN ... THEN NOT dm_is_group(c)` predicate from `momo_messaging::search::SEARCH_FROM` |
//! | `agent_admission_into_10_member_dm_returns_defined_409_with_zero_writes_and_keeps_prior_votes` (#6485 #3) | remove pre-write `dm_room_at_member_cap_in_tx` check in `routes::dm_agents::vote_in_tx` (hits DB trigger -> 500) |
//! | `legacy_dm_with_three_or_more_cumulative_memberships_blocks_unseated_agent_notice_while_1to1_allows_it` (#6485 #4) | drop `dm_is_group(c)` from `dm_agent_can_speak` or over-broaden it to 1:1 DMs |
//! | `concurrent_group_dm_renames_stay_serialized_and_do_not_block_channel_key_share` (#6485 #5) | revert `FOR NO KEY UPDATE OF c` to `FOR UPDATE OF c` in `rename_group_dm_in_tx` (blocks on `FOR KEY SHARE`) or drop row lock serialization |
//! | `narrow_human_tokens_push_action_push_fetch_and_dev_cannot_create_or_rename_group_dm` (#6485 #6, #6547 #2) | add group DM routes to dev/push-action/push-fetch tables (door message check goes RED even if Layer 2 still returns 403) or remove `FullPersonSession` check in `create_group`/`rename_group` |
//! | `concurrent_agent_admissions_hitting_10_member_cap_seat_one_and_refuse_other_with_409` (#6547 #3, #6585 #1) | remove `lock_room` in `routes::dm_agents::vote_in_tx` (waiters skip `channel_seq` and hit trigger -> 500) or remove `dm_room_at_member_cap_in_tx` (losing request hits DB trigger -> 500 instead of 409) |
//! | `search_and_unread_badge_skip_dm_is_group_when_last_readable_seq_nonzero` (#6547 #1) | revert `CASE WHEN COALESCE(cs.last_readable_seq, 0) = 0 ... THEN NOT dm_is_group(c)` back to unguarded `dm_is_group(c) AND ...` (`dm_is_group` call count jumps from 0 / 2 to 50+ / 2000+) |
//! | `inbox_read_state_dm_and_channel_lists_skip_dm_is_group_outside_empty_other_dms` (#6585 #2) | revert `CASE WHEN ... THEN NOT dm_is_group(c)` in `inbox.rs` / `read_state.rs` / `dm.rs` / `channel.rs` (call counts jump across all rooms/items) or drop the hide guard / `c.kind = 'dm'` projection guard |

mod common;

use std::collections::BTreeSet;
use std::time::Duration;

use axum::extract::{Path as AxPath, State as AxState};
use axum::{Extension, Json};
use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::hosted_dm::{list_hosted_agent_dms_in_tx, load_hosted_dm_connection_in_tx};
use momo_agent::memory as mem;
use momo_agent::memory_items::{self as mem_items, NewItem};
use momo_agent::memory_suggest as mem_suggest;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_auth::dev_token::{issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, FIXED_POLICY};
use momo_auth::{Principal, PrincipalKind};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_messaging::{
    inbox_unread_count_in_tx, list_direct_messages, list_inbox_in_tx, list_read_state_projection,
    list_workspace_channels, list_workspace_channels_within, search_messages, send_message_in_tx,
    ChannelRestriction, InboxFilter, NewMessage, SearchScope,
};
use momo_push::{judge_targets, unread_badge, PushReason};
use momo_server::auth::FullPersonSession;
use momo_server::dto::CreateGroupDirectMessageRequest;
use momo_server::routes::dms as dm_routes;
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, momo_worker_pool, superuser_pool,
    test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// Test harness
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    state: AppState,
    base: String,
    http: reqwest::Client,
}

#[derive(Clone)]
struct Person {
    id: Uuid,
    token: String,
}

impl World {
    async fn boot(group_dm_enabled: bool) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let state = AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_group_dm_enabled(group_dm_enabled);
        let base = serve_state_with_connect_info(state.clone()).await;
        World {
            su,
            app,
            state,
            base,
            http: reqwest::Client::new(),
        }
    }

    fn url(&self, path: impl AsRef<str>) -> String {
        format!("{}{}", self.base, path.as_ref())
    }

    async fn workspace(&self, hint: &str) -> Uuid {
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(ws)
            .bind(format!("{hint}-{ws}"))
            .execute(&self.su)
            .await
            .expect("seed workspace");
        ws
    }

    async fn human(&self, ws: Uuid, role: &str, name: &str) -> Person {
        let id = Uuid::new_v4();
        let email = format!("{id}@example.test");
        let handle = format!("u{}", &id.simple().to_string()[..10]);
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'human', $3, $4)",
        )
        .bind(id)
        .bind(ws)
        .bind(name)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("seed human member");
        sqlx::query(
            "INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
             VALUES ($1, $2, $3, true, momo_password_hash($4))",
        )
        .bind(id)
        .bind(ws)
        .bind(&email)
        .bind(TEST_PASSWORD)
        .execute(&self.su)
        .await
        .expect("seed human auth");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, $3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(&self.su)
        .await
        .expect("seed workspace_membership");

        let token = common::login(&self.http, &self.base, ws, &email).await;
        Person { id, token }
    }

    async fn seed_agent(
        &self,
        ws: Uuid,
        owner: Uuid,
        name: &str,
        invocation_scope: &str,
        is_personal: bool,
        paused: bool,
    ) -> Uuid {
        let id = Uuid::new_v4();
        let handle = format!("ag{}", &id.simple().to_string()[..10]);
        sqlx::query(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
             VALUES ($1, $2, 'agent', $3, $4)",
        )
        .bind(id)
        .bind(ws)
        .bind(name)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("seed agent member");
        let subscription_harness: Option<&str> = if invocation_scope == "owner_only" {
            Some(if is_personal { "claude_code" } else { "codex" })
        } else {
            None
        };
        sqlx::query(
            "INSERT INTO agent \
               (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                owner_human_id, invocation_scope, subscription_harness, personal_agent) \
             VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, $3, $4, $5, $6)",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .bind(invocation_scope)
        .bind(subscription_harness)
        .bind(is_personal)
        .execute(&self.su)
        .await
        .expect("seed agent row");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, 'member')",
        )
        .bind(ws)
        .bind(id)
        .execute(&self.su)
        .await
        .expect("seed agent workspace_membership");
        sqlx::query(
            "INSERT INTO agent_profile (workspace_id, agent_member_id, updated_by, paused) \
             VALUES ($1, $2, $3, $4) \
             ON CONFLICT (agent_member_id) DO UPDATE SET paused = EXCLUDED.paused",
        )
        .bind(ws)
        .bind(id)
        .bind(owner)
        .bind(paused)
        .execute(&self.su)
        .await
        .expect("seed agent_profile");
        id
    }

    async fn seed_agent_bearer(&self, ws: Uuid, agent_id: Uuid) -> String {
        let token = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        sqlx::query(
            "INSERT INTO token \
               (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) \
             VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                     ARRAY['messages:write','messages:read']::text[], 'group-dm-test')",
        )
        .bind(ws)
        .bind(agent_id)
        .bind(&token)
        .execute(&self.su)
        .await
        .expect("seed agent bearer");
        token
    }

    async fn seed_work_host(&self, ws: Uuid, owner: Uuid) -> (Uuid, [u8; 32]) {
        use base64::Engine as _;
        let host = Uuid::new_v4();
        let seed: [u8; 32] = [0x42; 32];
        let public = ed25519_dalek::SigningKey::from_bytes(&seed)
            .verifying_key()
            .to_bytes();
        let pubkey = base64::engine::general_purpose::STANDARD.encode(public);
        sqlx::query(
            "INSERT INTO work_host \
               (id, workspace_id, scope, owner_member_id, type, display_name, public_key, \
                capabilities, last_seen_at) \
             VALUES ($1, $2, 'member', $3, 'workd', 'host', $4, '{}'::jsonb, clock_timestamp())",
        )
        .bind(host)
        .bind(ws)
        .bind(owner)
        .bind(&pubkey)
        .execute(&self.su)
        .await
        .expect("seed work_host");
        (host, seed)
    }

    async fn signed_host_call(
        &self,
        method: Method,
        path: &str,
        ws: Uuid,
        host: Uuid,
        seed: &[u8; 32],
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
            ws,
            host,
            sent_at_ms,
            &digest,
            request_id,
        );
        let signature = momo_wire::signing::sign_base64(seed, &payload).expect("sign");
        let resp = self
            .http
            .request(method, self.url(path))
            .header("Authorization", format!("MomoHost {host}"))
            .header("Content-Type", "application/json")
            .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
            .header("X-Momo-Work-Host-Signature", signature)
            .header("X-Momo-Work-Host-Request-ID", request_id.to_string())
            .body(body.to_vec())
            .send()
            .await
            .expect("signed host call");
        let status = resp.status().as_u16();
        (status, resp.text().await.unwrap_or_default())
    }

    async fn seed_dev_token(&self, ws: Uuid, owner: Uuid) -> String {
        let card = NewDevCard {
            label: "group-dm-test".to_string(),
            tool: DevTool::Cli,
            scopes: DEV_SCOPES.iter().map(|s| s.to_string()).collect(),
            channel_ids: None,
            expires_in_days: 7,
        };
        let issued = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                issue_dev_card_in_tx(conn, ws, owner, &card, FIXED_POLICY)
                    .await
                    .map_err(DbError::from)?
                    .map_err(|e| DbError::from(sqlx::Error::Protocol(format!("{e:?}"))))
            })
        })
        .await
        .expect("issue dev token");
        issued.secret
    }

    async fn call_raw(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<Vec<u8>>,
    ) -> (u16, String) {
        let mut req = self.http.request(method, self.url(path));
        if let Some(t) = token {
            req = req.bearer_auth(t);
        }
        if let Some(b) = body {
            req = req.header("Content-Type", "application/json").body(b);
        }
        let resp = req.send().await.expect("http call");
        let status = resp.status().as_u16();
        (status, resp.text().await.unwrap_or_default())
    }

    async fn call_json(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<&Value>,
    ) -> (u16, Value) {
        let bytes = body.map(|b| serde_json::to_vec(b).expect("encode json"));
        let (status, text) = self.call_raw(method, path, Some(token), bytes).await;
        let json = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)
                .unwrap_or_else(|e| panic!("non-json response ({status}): {text} ({e})"))
        };
        (status, json)
    }

    async fn seed_push_device(&self, ws: Uuid, member: Uuid) -> Uuid {
        let device = Uuid::new_v4();
        let token = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO device (id, workspace_id, member_id, platform) \
             VALUES ($1, $2, $3, 'ios')",
        )
        .bind(device)
        .bind(ws)
        .bind(member)
        .execute(&self.su)
        .await
        .expect("seed device");
        sqlx::query(
            "INSERT INTO push_token (id, workspace_id, device_id, member_id, apns_token, env, topic) \
             VALUES ($1, $2, $3, $4, $5, 'sandbox', 'com.oort.app')",
        )
        .bind(token)
        .bind(ws)
        .bind(device)
        .bind(member)
        .bind(format!("tok-{}", token.simple()))
        .execute(&self.su)
        .await
        .expect("seed push_token");
        device
    }

    async fn dm_count(&self, ws: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM channel WHERE workspace_id = $1 AND kind = 'dm'")
            .bind(ws)
            .fetch_one(&self.su)
            .await
            .expect("dm count")
    }

    async fn membership_count(&self, ch: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM membership WHERE channel_id = $1 AND left_at IS NULL",
        )
        .bind(ch)
        .fetch_one(&self.su)
        .await
        .expect("membership count")
    }

    async fn approval_count(&self, ws: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&self.su)
            .await
            .expect("approval count")
    }

    async fn agent_handle(&self, agent_id: Uuid) -> String {
        sqlx::query_scalar("SELECT handle FROM member WHERE id = $1")
            .bind(agent_id)
            .fetch_one(&self.su)
            .await
            .expect("agent handle")
    }

    async fn mint_narrow_token(&self, bearer: &str, path: &str) -> String {
        let resp = self
            .http
            .post(self.url(path))
            .bearer_auth(bearer)
            .send()
            .await
            .expect("mint narrow token");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.expect("mint narrow token json");
        assert_eq!(status, 200, "mint {path}: {body}");
        body["token"]
            .as_str()
            .expect("narrow token field")
            .to_string()
    }

    async fn search_messages(
        &self,
        ws: Uuid,
        token: &str,
        query: &str,
        channel: Option<Uuid>,
    ) -> (u16, Value) {
        let mut params: Vec<(&str, String)> = vec![("q", query.to_string())];
        if let Some(ch) = channel {
            params.push(("channel", ch.to_string()));
        }
        let resp = self
            .http
            .get(self.url(format!("/v1/workspaces/{ws}/search/messages")))
            .bearer_auth(token)
            .query(&params)
            .send()
            .await
            .expect("search messages");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.expect("search messages json");
        (status, body)
    }
}

fn uuid_field(v: &Value, ptr: &str) -> Uuid {
    Uuid::parse_str(
        v.pointer(ptr)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing uuid at {ptr}: {v}")),
    )
    .expect("valid uuid")
}

/// Assert that a `DbError` came specifically from the DM active-member cap
/// trigger (`SQLSTATE 23514` / `check_violation` + cap message), rather than
/// any unrelated database error.
fn assert_dm_member_cap_trigger_error(err: &DbError, context: &str) {
    let db_err = match err {
        DbError::Sqlx(sqlx::Error::Database(db_err)) => db_err,
        other => {
            panic!("{context}: expected PostgreSQL database error (23514), got {other:?}")
        }
    };
    assert_eq!(
        db_err.code().as_deref(),
        Some("23514"),
        "{context}: expected SQLSTATE 23514 from DM member cap trigger, got code={:?} message={:?}",
        db_err.code(),
        db_err.message()
    );
    assert!(
        db_err
            .message()
            .contains("dm active member limit exceeded (max 10)"),
        "{context}: expected DM member cap trigger message, got {:?}",
        db_err.message()
    );
}

// ---------------------------------------------------------------------------
// 1. Acceptance #1 · #7 · #13 — recipient bounds, uniform 404, agent 400, guest
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn create_group_dm_recipient_bounds_and_uniform_404_and_agent_refusals() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-bounds").await;
    let ws_other = w.workspace("gdm-other").await;

    let creator = w.human(ws, "member", "만든이").await;
    let mut peers = Vec::new();
    for i in 1..=10 {
        peers.push(w.human(ws, "member", &format!("동료{i}")).await);
    }
    let suspended = w.human(ws, "member", "정지됨").await;
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(suspended.id)
        .execute(&w.su)
        .await
        .expect("suspend");
    let inactive = w.human(ws, "member", "비활성").await;
    sqlx::query("UPDATE member SET status = 'invited' WHERE id = $1")
        .bind(inactive.id)
        .execute(&w.su)
        .await
        .expect("mark invited/inactive");
    let deleted = w.human(ws, "member", "삭제됨").await;
    sqlx::query("UPDATE member SET deleted_at = now() WHERE id = $1")
        .bind(deleted.id)
        .execute(&w.su)
        .await
        .expect("delete");
    let guest = w.human(ws, "guest", "손님").await;
    let foreign = w.human(ws_other, "member", "다른공간").await;

    let team_agent = w
        .seed_agent(ws, creator.id, "팀봇", "workspace", false, false)
        .await;
    let personal_agent = w
        .seed_agent(ws, peers[0].id, "개인봇", "owner_only", true, false)
        .await;
    let owner_only_agent = w
        .seed_agent(ws, peers[0].id, "주인전용봇", "owner_only", false, false)
        .await;
    let paused_agent = w
        .seed_agent(ws, creator.id, "멈춘봇", "workspace", false, true)
        .await;

    let path = format!("/v1/workspaces/{ws}/dms/groups");

    // 1 recipient -> 400; 10 recipients -> 400; 0 recipients -> 400.
    for (label, ids) in [
        ("0 recipients", vec![]),
        ("1 recipient", vec![peers[0].id]),
        (
            "10 recipients",
            peers.iter().map(|p| p.id).collect::<Vec<_>>(),
        ),
    ] {
        let (st, body) = w
            .call_json(
                Method::POST,
                &path,
                &creator.token,
                Some(&json!({"memberIds": ids, "clientRequestId": format!("bound-{}", Uuid::new_v4().simple())})),
            )
            .await;
        assert_eq!(st, 400, "{label}: {body}");
    }
    assert_eq!(w.dm_count(ws).await, 0);

    // 0 humans (agents only) and any agent id -> uniform 400, 0 rooms / 0 memberships / 0 approvals.
    let mut agent_bodies = BTreeSet::new();
    for (label, ids) in [
        ("0 humans (2 agents)", vec![team_agent, personal_agent]),
        ("team agent", vec![peers[0].id, team_agent]),
        ("personal agent", vec![peers[0].id, personal_agent]),
        ("owner-only agent", vec![peers[0].id, owner_only_agent]),
        ("paused agent", vec![peers[0].id, paused_agent]),
    ] {
        let req_bytes = serde_json::to_vec(&json!({
            "memberIds": ids,
            "clientRequestId": format!("ag-{}", Uuid::new_v4().simple()),
        }))
        .unwrap();
        let (st, raw) = w
            .call_raw(Method::POST, &path, Some(&creator.token), Some(req_bytes))
            .await;
        assert_eq!(st, 400, "{label}: {raw}");
        agent_bodies.insert(raw);
    }
    assert_eq!(
        agent_bodies.len(),
        1,
        "all agent rejections must share identical response bytes: {agent_bodies:?}"
    );
    assert_eq!(w.dm_count(ws).await, 0);
    assert_eq!(w.approval_count(ws).await, 0);

    // Self, duplicate, suspended, inactive, deleted, nonexistent, foreign, guest recipient, guest creator
    // -> identical 404 revealing nothing about which id/pair failed.
    let mut not_found_bodies = BTreeSet::new();
    let cases: Vec<(&str, &str, Vec<Uuid>)> = vec![
        ("self", &creator.token, vec![creator.id, peers[0].id]),
        ("duplicate", &creator.token, vec![peers[0].id, peers[0].id]),
        ("suspended", &creator.token, vec![peers[0].id, suspended.id]),
        ("inactive", &creator.token, vec![peers[0].id, inactive.id]),
        ("deleted", &creator.token, vec![peers[0].id, deleted.id]),
        (
            "nonexistent",
            &creator.token,
            vec![peers[0].id, Uuid::new_v4()],
        ),
        ("foreign", &creator.token, vec![peers[0].id, foreign.id]),
        (
            "guest recipient",
            &creator.token,
            vec![peers[0].id, guest.id],
        ),
        (
            "guest creator",
            &guest.token,
            vec![peers[0].id, peers[1].id],
        ),
    ];
    for (label, tok, ids) in cases {
        let req_bytes = serde_json::to_vec(&json!({
            "memberIds": ids,
            "clientRequestId": format!("nf-{}", Uuid::new_v4().simple()),
        }))
        .unwrap();
        let (st, raw) = w
            .call_raw(Method::POST, &path, Some(tok), Some(req_bytes))
            .await;
        assert_eq!(st, 404, "{label}: {raw}");
        assert!(
            !raw.contains(&guest.id.to_string()) && !raw.contains(&foreign.id.to_string()),
            "{label}: response must not echo invisible ids: {raw}"
        );
        not_found_bodies.insert(raw);
    }
    assert_eq!(
        not_found_bodies.len(),
        1,
        "all 404 refusals must be byte-identical: {not_found_bodies:?}"
    );
    assert_eq!(w.dm_count(ws).await, 0);

    // L-7 positive control: channel-level membership.role='guest' on a workspace 'member' is NOT a workspace guest.
    let pub_ch = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'ch-role-test')")
        .bind(pub_ch)
        .bind(ws)
        .execute(&w.su)
        .await
        .expect("pub ch");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1, $2, $3, 'guest')")
        .bind(ws)
        .bind(pub_ch)
        .bind(peers[0].id)
        .execute(&w.su)
        .await
        .expect("channel guest role");

    // 2 recipients -> 201 (3-member group DM).
    let (st, room3) = w
        .call_json(
            Method::POST,
            &path,
            &creator.token,
            Some(&json!({
                "memberIds": [peers[0].id, peers[1].id],
                "clientRequestId": "ok-2-recipients",
            })),
        )
        .await;
    assert_eq!(st, 201, "{room3}");
    assert_eq!(room3["created"], json!(true));
    assert_eq!(room3["agentRequests"], json!([]));
    assert_eq!(room3["channel"]["isGroup"], json!(true));
    let ch3 = uuid_field(&room3, "/channel/id");
    assert_eq!(room3["channel"]["dmKey"], json!(format!("group:{ch3}")));
    assert_eq!(w.membership_count(ch3).await, 3);

    // 9 recipients -> 201 (10-member group DM).
    let nine: Vec<Uuid> = peers[..9].iter().map(|p| p.id).collect();
    let (st, room10) = w
        .call_json(
            Method::POST,
            &path,
            &creator.token,
            Some(&json!({
                "memberIds": nine,
                "name": "열명 방",
                "clientRequestId": "ok-9-recipients",
            })),
        )
        .await;
    assert_eq!(st, 201, "{room10}");
    assert_eq!(room10["created"], json!(true));
    let ch10 = uuid_field(&room10, "/channel/id");
    assert_eq!(room10["channel"]["dmKey"], json!(format!("group:{ch10}")));
    assert_eq!(room10["channel"]["name"], json!("열명 방"));
    assert_eq!(w.membership_count(ch10).await, 10);
}

// ---------------------------------------------------------------------------
// 2. Acceptance #2 — always-new room, idempotent/concurrent retry, 409 guards
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn create_group_dm_retry_idempotency_concurrency_fingerprint_and_replay_guards() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-retry").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let dave = w.human(ws, "member", "데이브").await;
    let path = format!("/v1/workspaces/{ws}/dms/groups");

    // Malformed clientRequestId -> 400.
    for bad in ["", &"a".repeat(129), "bad space", "bad:id", "한글id"] {
        let (st, body) = w
            .call_json(
                Method::POST,
                &path,
                &alice.token,
                Some(&json!({
                    "memberIds": [bob.id, carol.id],
                    "clientRequestId": bad,
                })),
            )
            .await;
        assert_eq!(st, 400, "bad id {bad:?}: {body}");
    }

    // Same participant set, two different clientRequestIds -> 2 rooms, room 1 untouched.
    let (st1, r1) = w
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "name": "첫째 방",
                "clientRequestId": "req-room-1",
            })),
        )
        .await;
    assert_eq!(st1, 201, "{r1}");
    let ch1 = uuid_field(&r1, "/channel/id");
    let ch1_msgs_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
            .bind(ch1)
            .fetch_one(&w.su)
            .await
            .unwrap();

    let (st2, r2) = w
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "name": "둘째 방",
                "clientRequestId": "req-room-2",
            })),
        )
        .await;
    assert_eq!(st2, 201, "{r2}");
    let ch2 = uuid_field(&r2, "/channel/id");
    assert_ne!(ch1, ch2, "different clientRequestId must create a new room");
    let ch1_msgs_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
            .bind(ch1)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(ch1_msgs_before, ch1_msgs_after);
    assert_eq!(w.membership_count(ch1).await, 3);

    // Concurrent 2x retry with identical clientRequestId -> 1 room, one 201 + one 200 created=false.
    let concurrent_body = json!({
        "memberIds": [bob.id, carol.id],
        "name": "동시 방",
        "clientRequestId": "req-concurrent-1",
    });
    let (res_a, res_b) = tokio::join!(
        w.call_json(Method::POST, &path, &alice.token, Some(&concurrent_body)),
        w.call_json(Method::POST, &path, &alice.token, Some(&concurrent_body)),
    );
    let statuses = BTreeSet::from([res_a.0, res_b.0]);
    assert_eq!(
        statuses,
        BTreeSet::from([200, 201]),
        "{res_a:?} / {res_b:?}"
    );
    let ch_conc = uuid_field(&res_a.1, "/channel/id");
    assert_eq!(ch_conc, uuid_field(&res_b.1, "/channel/id"));
    assert_eq!(
        BTreeSet::from([
            res_a.1["created"].as_bool().unwrap(),
            res_b.1["created"].as_bool().unwrap(),
        ]),
        BTreeSet::from([false, true])
    );
    assert_eq!(w.dm_count(ws).await, 3);
    assert_eq!(w.approval_count(ws).await, 0);

    // Reordered memberIds + untrimmed/NFD equivalent name -> 200 created=false.
    let (st_re, r_re) = w
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [carol.id, bob.id],
                "name": "  동시 방  ",
                "clientRequestId": "req-concurrent-1",
            })),
        )
        .await;
    assert_eq!(st_re, 200, "{r_re}");
    assert_eq!(r_re["created"], json!(false));
    assert_eq!(uuid_field(&r_re, "/channel/id"), ch_conc);

    // Same clientRequestId with different recipients OR different name -> 409 (no room info).
    for (label, diff_body) in [
        (
            "different recipients",
            json!({"memberIds": [bob.id, dave.id], "name": "동시 방", "clientRequestId": "req-concurrent-1"}),
        ),
        (
            "different name",
            json!({"memberIds": [bob.id, carol.id], "name": "바뀐 이름", "clientRequestId": "req-concurrent-1"}),
        ),
        (
            "name omitted",
            json!({"memberIds": [bob.id, carol.id], "clientRequestId": "req-concurrent-1"}),
        ),
    ] {
        let (st, raw) = w
            .call_raw(
                Method::POST,
                &path,
                Some(&alice.token),
                Some(serde_json::to_vec(&diff_body).unwrap()),
            )
            .await;
        assert_eq!(st, 409, "{label}: {raw}");
        assert!(
            !raw.contains(&ch_conc.to_string()) && !raw.contains("동시 방"),
            "{label}: 409 must not leak room info: {raw}"
        );
    }

    // Another participant (carol) leaves -> creator's identical retry STILL returns 200 created=false.
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch_conc)
        .bind(carol.id)
        .execute(&w.su)
        .await
        .expect("carol leaves");
    let (st_after_other_left, r_after) = w
        .call_json(Method::POST, &path, &alice.token, Some(&concurrent_body))
        .await;
    assert_eq!(st_after_other_left, 200, "{r_after}");
    assert_eq!(r_after["created"], json!(false));
    assert_eq!(uuid_field(&r_after, "/channel/id"), ch_conc);

    // Creator leaves -> replay returns 409 with NO room info.
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch_conc)
        .bind(alice.id)
        .execute(&w.su)
        .await
        .expect("alice leaves");
    let (st_left, raw_left) = w
        .call_raw(
            Method::POST,
            &path,
            Some(&alice.token),
            Some(serde_json::to_vec(&concurrent_body).unwrap()),
        )
        .await;
    assert_eq!(st_left, 409, "{raw_left}");
    assert!(
        !raw_left.contains(&ch_conc.to_string())
            && !raw_left.contains("동시 방")
            && !raw_left.contains(&bob.id.to_string()),
        "replay after creator left must leak zero room info: {raw_left}"
    );

    // Room archived -> replay returns 409 with NO room info.
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch1)
        .execute(&w.su)
        .await
        .expect("archive ch1");
    let (st_arch, raw_arch) = w
        .call_raw(
            Method::POST,
            &path,
            Some(&alice.token),
            Some(
                serde_json::to_vec(&json!({
                    "memberIds": [bob.id, carol.id],
                    "name": "첫째 방",
                    "clientRequestId": "req-room-1",
                }))
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(st_arch, 409, "{raw_arch}");
    assert!(
        !raw_arch.contains(&ch1.to_string()) && !raw_arch.contains("첫째 방"),
        "replay after archive must leak zero room info: {raw_arch}"
    );
}

// ---------------------------------------------------------------------------
// 3. Acceptance #3 — mid-transaction forced failure rolls back everything
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn create_group_dm_mid_tx_failure_leaves_zero_channels_and_memberships() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-rollback").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    // Force failure AFTER channel + channel_seq + memberships are inserted, when
    // the group_created system line is inserted in the same transaction.
    sqlx::query(
        "CREATE OR REPLACE FUNCTION public.test_fail_group_created_6454() RETURNS trigger \
         LANGUAGE plpgsql AS $$ BEGIN \
           IF NEW.props->>'kind' = 'group_created' THEN \
             RAISE EXCEPTION 'injected mid-tx failure'; \
           END IF; \
           RETURN NEW; \
         END $$",
    )
    .execute(&w.su)
    .await
    .expect("create fail fn");
    sqlx::query(
        "CREATE TRIGGER test_fail_group_created_trg BEFORE INSERT ON message \
         FOR EACH ROW EXECUTE FUNCTION public.test_fail_group_created_6454()",
    )
    .execute(&w.su)
    .await
    .expect("create fail trg");

    let path = format!("/v1/workspaces/{ws}/dms/groups");
    let body = json!({
        "memberIds": [bob.id, carol.id],
        "clientRequestId": "req-mid-tx-fail",
    });
    let (st, _) = w
        .call_json(Method::POST, &path, &alice.token, Some(&body))
        .await;

    // Clean up injected trigger before assertions so later tests stay clean.
    sqlx::query("DROP TRIGGER IF EXISTS test_fail_group_created_trg ON message")
        .execute(&w.su)
        .await
        .expect("drop fail trg");
    sqlx::query("DROP FUNCTION IF EXISTS public.test_fail_group_created_6454()")
        .execute(&w.su)
        .await
        .expect("drop fail fn");

    assert_eq!(st, 500, "injected mid-tx error must answer 500");
    assert_eq!(w.dm_count(ws).await, 0, "0 channels after rollback");
    let memberships: i64 =
        sqlx::query_scalar("SELECT count(*) FROM membership WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(memberships, 0, "0 memberships after rollback");
    let seqs: i64 = sqlx::query_scalar("SELECT count(*) FROM channel_seq WHERE workspace_id = $1")
        .bind(ws)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(seqs, 0, "0 channel_seq rows after rollback");
}

// ---------------------------------------------------------------------------
// 4. Acceptance #4 — 1:1 golden bytes & concurrent send+open deadlock 0
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn one_to_one_golden_response_and_concurrent_send_open_deadlock_free() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-1to1-golden").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;

    let dms_path = format!("/v1/workspaces/{ws}/dms");
    let (st1, first) = w
        .call_json(
            Method::POST,
            &dms_path,
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert_eq!(st1, 201, "{first}");
    assert_eq!(first["created"], json!(true));
    let ch_obj = first["channel"].as_object().expect("channel obj");
    let keys: BTreeSet<&str> = ch_obj.keys().map(String::as_str).collect();
    // Exact pre-ADR-0221 key set for 1:1 POST /dms (`isGroup` omitted).
    assert_eq!(
        keys,
        BTreeSet::from([
            "browseListed",
            "createdBy",
            "dmKey",
            "id",
            "isDefault",
            "kind",
            "memberIds",
            "muted",
            "workspaceId",
        ]),
        "1:1 POST /dms keys must match pre-ADR-0221 golden: {first}"
    );
    let dm_key = first["channel"]["dmKey"].as_str().expect("dmKey");
    assert_eq!(dm_key.len(), 64, "plain sha256 hex dm_key: {dm_key}");
    assert!(!dm_key.starts_with("group:") && !dm_key.starts_with("admitted:"));

    let (st2, reopen) = w
        .call_json(
            Method::POST,
            &dms_path,
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert_eq!(st2, 200, "{reopen}");
    assert_eq!(reopen["created"], json!(false));
    assert_eq!(
        serde_json::to_string(&first["channel"]).unwrap(),
        serde_json::to_string(&reopen["channel"]).unwrap(),
        "reopen channel bytes must match initial open byte-for-byte"
    );

    // Concurrent send + open stress loop: 0 deadlocks (40P01).
    let dm_id = uuid_field(&first, "/channel/id");
    let msg_path = format!("/v1/workspaces/{ws}/channels/{dm_id}/messages");
    for i in 0..20 {
        let send_body = json!({"body": format!("msg-{i}"), "clientMsgId": Uuid::new_v4()});
        let open_body = json!({"memberId": alice.id});
        let send_fut = w.call_json(Method::POST, &msg_path, &alice.token, Some(&send_body));
        let open_fut = w.call_json(Method::POST, &dms_path, &bob.token, Some(&open_body));
        let ((st_s, bs), (st_o, bo)) = tokio::join!(send_fut, open_fut);
        assert_eq!(st_s, 201, "iter {i} send failed (possible deadlock): {bs}");
        assert_eq!(st_o, 200, "iter {i} open failed (possible deadlock): {bo}");
    }
}

// ---------------------------------------------------------------------------
// 5. Acceptance #5 — 10-member cap: API + direct SQL (momo_app), race & 11-row
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn member_cap_10_enforced_by_api_and_direct_sql_trigger_concurrent_and_single_statement() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-cap").await;

    let mut people = Vec::new();
    for i in 0..12 {
        people.push(w.human(ws, "member", &format!("사람{i}")).await);
    }

    // Create a 9-member group DM via API (creator + 8 recipients).
    let eight: Vec<Uuid> = people[1..9].iter().map(|p| p.id).collect();
    let (st, body) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &people[0].token,
            Some(&json!({
                "memberIds": eight,
                "clientRequestId": "cap-9-room",
            })),
        )
        .await;
    assert_eq!(st, 201, "{body}");
    let room = uuid_field(&body, "/channel/id");
    assert_eq!(w.membership_count(room).await, 9);

    // Concurrent direct SQL (non-bypass momo_app) inserting 2 different members into the 9-member room:
    // exactly 1 succeeds and 1 fails (trigger locks channel_seq FOR UPDATE).
    let m9 = people[9].id;
    let m10 = people[10].id;
    let ins_one = |member_id: Uuid| {
        let pool = w.app.clone();
        async move {
            with_tenant_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    sqlx::query(
                        "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                         VALUES ($1, $2, $3, 'member')",
                    )
                    .bind(ws)
                    .bind(room)
                    .bind(member_id)
                    .execute(&mut *conn)
                    .await?;
                    Ok(())
                })
            })
            .await
        }
    };
    let (r_a, r_b) = tokio::join!(ins_one(m9), ins_one(m10));
    let concurrent_err = match (r_a, r_b) {
        (Ok(()), Err(err)) | (Err(err), Ok(())) => err,
        other => panic!(
            "exactly one concurrent insert into a 9-member DM must succeed and the other must fail by cap trigger: {other:?}"
        ),
    };
    assert_dm_member_cap_trigger_error(&concurrent_err, "concurrent 10th/11th seat insert");
    assert_eq!(w.membership_count(room).await, 10);

    // 11th direct SQL INSERT into the now 10-member DM must fail via cap trigger (23514).
    let m11 = people[11].id;
    let eleventh_err = ins_one(m11)
        .await
        .expect_err("11th active member direct SQL insert must be rejected by cap trigger");
    assert_dm_member_cap_trigger_error(&eleventh_err, "11th active member direct SQL insert");
    assert_eq!(w.membership_count(room).await, 10);

    // Single-statement 11-row insert into a brand-new DM as non-bypass momo_app must fail via cap trigger (23514).
    let eleven_ids: Vec<Uuid> = people[..11].iter().map(|p| p.id).collect();
    let dm_before = w.dm_count(ws).await;
    let single_stmt_res = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "WITH ch AS ( \
                   INSERT INTO channel (id, workspace_id, kind, dm_key) \
                   SELECT v.id, $1, 'dm'::channel_kind, 'group:' || v.id::text \
                     FROM (SELECT uuidv7() AS id) v \
                   RETURNING id, workspace_id \
                 ) \
                 INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 SELECT ch.workspace_id, ch.id, u.member_id, 'member'::membership_role \
                   FROM ch \
                   CROSS JOIN unnest($2::uuid[]) AS u(member_id)",
            )
            .bind(ws)
            .bind(&eleven_ids)
            .execute(&mut *conn)
            .await?;
            Ok(())
        })
    })
    .await;
    let single_stmt_err = single_stmt_res
        .expect_err("single-statement 11-row DM insert must be rejected by cap trigger");
    assert_dm_member_cap_trigger_error(&single_stmt_err, "single-statement 11-row DM insert");
    assert_eq!(
        w.dm_count(ws).await,
        dm_before,
        "failed 11-row statement must leave 0 new DM rooms"
    );
}

// ---------------------------------------------------------------------------
// 6. Acceptance #6 — human-only (middleware allow-list + direct handler call)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn human_only_enforced_by_middleware_and_direct_handler_calls() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-human-only").await;
    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let agent = w
        .seed_agent(ws, alice.id, "봇", "workspace", false, false)
        .await;
    let agent_token = w.seed_agent_bearer(ws, agent).await;
    let (host_id, host_seed) = w.seed_work_host(ws, alice.id).await;
    let dev_token = w.seed_dev_token(ws, alice.id).await;

    // Create a group DM as human first so we have a real channel id for PATCH.
    let create_path = format!("/v1/workspaces/{ws}/dms/groups");
    let (st, created) = w
        .call_json(
            Method::POST,
            &create_path,
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "human-only-seed",
            })),
        )
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = uuid_field(&created, "/channel/id");
    let rename_path = format!("/v1/workspaces/{ws}/dms/{ch}");

    // 1. Agent bearer rejected at middleware (403).
    let (st_ag_c, _) = w
        .call_json(
            Method::POST,
            &create_path,
            &agent_token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "ag-create"})),
        )
        .await;
    assert_eq!(st_ag_c, 403, "agent bearer create must be 403");
    let (st_ag_r, _) = w
        .call_json(
            Method::PATCH,
            &rename_path,
            &agent_token,
            Some(&json!({"name": "봇이름"})),
        )
        .await;
    assert_eq!(st_ag_r, 403, "agent bearer rename must be 403");

    // 2. Signed work-host rejected at middleware (401/403).
    let c_bytes = serde_json::to_vec(&json!({
        "memberIds": [bob.id, carol.id],
        "clientRequestId": "wh-create",
    }))
    .unwrap();
    let (st_wh_c, _) = w
        .signed_host_call(
            Method::POST,
            &create_path,
            ws,
            host_id,
            &host_seed,
            &c_bytes,
        )
        .await;
    assert!(
        matches!(st_wh_c, 401 | 403),
        "work-host create must be refused: {st_wh_c}"
    );
    let r_bytes = serde_json::to_vec(&json!({"name": "호스트이름"})).unwrap();
    let (st_wh_r, _) = w
        .signed_host_call(
            Method::PATCH,
            &rename_path,
            ws,
            host_id,
            &host_seed,
            &r_bytes,
        )
        .await;
    assert!(
        matches!(st_wh_r, 401 | 403),
        "work-host rename must be refused: {st_wh_r}"
    );

    // 3. Developer token rejected at middleware (403).
    let (st_dev_c, _) = w
        .call_json(
            Method::POST,
            &create_path,
            &dev_token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "dev-create"})),
        )
        .await;
    assert_eq!(st_dev_c, 403);
    let (st_dev_r, _) = w
        .call_json(
            Method::PATCH,
            &rename_path,
            &dev_token,
            Some(&json!({"name": "토큰이름"})),
        )
        .await;
    assert_eq!(st_dev_r, 403);

    // 4. Direct handler call bypassing middleware — MUST STILL REFUSE Agent & WorkHost (403).
    for kind in [PrincipalKind::Agent, PrincipalKind::WorkHost] {
        let p = Principal {
            member_id: if kind == PrincipalKind::Agent {
                agent
            } else {
                alice.id
            },
            workspace_id: ws,
            token_id: Some(Uuid::new_v4()),
            scopes: vec![],
            kind,
        };
        let err_c = dm_routes::create_group(
            AxState(w.state.clone()),
            Extension(p.clone()),
            Some(Extension(FullPersonSession)),
            AxPath(ws.to_string()),
            Ok(Json(CreateGroupDirectMessageRequest {
                member_ids: vec![bob.id, carol.id],
                name: None,
                client_request_id: "direct-call".to_string(),
            })),
        )
        .await
        .expect_err("direct handler create_group must reject non-human");
        assert_eq!(err_c.status.as_u16(), 403);

        let err_r = dm_routes::rename_group(
            AxState(w.state.clone()),
            Extension(p),
            Some(Extension(FullPersonSession)),
            AxPath((ws.to_string(), ch.to_string())),
            Ok(Json(json!({"name": "우회이름"}))),
        )
        .await
        .expect_err("direct handler rename_group must reject non-human");
        assert_eq!(err_r.status.as_u16(), 403);
    }
}

// ---------------------------------------------------------------------------
// 7. Acceptance #8 — rename validation, precedence (404 before 400), audit & system line
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn rename_group_dm_validation_precedence_audit_system_line_and_clear() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-rename").await;
    let ws_other = w.workspace("gdm-rename-other").await;

    let admin = w.human(ws, "admin", "관리자").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let outsider = w.human(ws, "member", "바깥사람").await;
    let foreign = w.human(ws_other, "owner", "타공간").await;
    let agent = w
        .seed_agent(ws, alice.id, "봇", "workspace", false, false)
        .await;
    let agent_token = w.seed_agent_bearer(ws, agent).await;

    // Seed 1:1 DM (alice <-> bob) and group DM (alice, bob, carol).
    let (_, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    let dm1_id = uuid_field(&dm1, "/channel/id");

    let (st, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "rename-seed",
            })),
        )
        .await;
    assert_eq!(st, 201, "{gdm}");
    let gdm_id = uuid_field(&gdm, "/channel/id");

    let gdm_path = format!("/v1/workspaces/{ws}/dms/{gdm_id}");
    let dm1_path = format!("/v1/workspaces/{ws}/dms/{dm1_id}");

    // 61 chars, empty, whitespace-only, control, format -> 400.
    for bad in [
        "가".repeat(61),
        "".to_string(),
        "   ".to_string(),
        "줄\n바꿈".to_string(),
        "방향\u{202E}전환".to_string(),
    ] {
        let (st, body) = w
            .call_json(
                Method::PATCH,
                &gdm_path,
                &alice.token,
                Some(&json!({"name": bad})),
            )
            .await;
        assert_eq!(st, 400, "bad name {bad:?}: {body}");
    }

    // Non-participant (outsider & non-participant admin!) on 1:1 DM -> 404 (participant check FIRST!).
    for (label, tok) in [
        ("outsider", &outsider.token),
        ("non-participant admin", &admin.token),
    ] {
        let (st1, _) = w
            .call_json(
                Method::PATCH,
                &dm1_path,
                tok,
                Some(&json!({"name": "시도"})),
            )
            .await;
        assert_eq!(st1, 404, "{label} on 1:1 must be 404 (not 400)");
        let (st2, _) = w
            .call_json(
                Method::PATCH,
                &gdm_path,
                tok,
                Some(&json!({"name": "시도"})),
            )
            .await;
        assert_eq!(st2, 404, "{label} on group DM must be 404");
    }

    // Foreign workspace caller -> 403.
    let (st_f, _) = w
        .call_json(
            Method::PATCH,
            &gdm_path,
            &foreign.token,
            Some(&json!({"name": "타공간"})),
        )
        .await;
    assert_eq!(st_f, 403);

    // Active participant on 1:1 DM -> 400.
    let (st_1to1, _) = w
        .call_json(
            Method::PATCH,
            &dm1_path,
            &alice.token,
            Some(&json!({"name": "일대일이름"})),
        )
        .await;
    assert_eq!(st_1to1, 400, "participant renaming 1:1 DM must be 400");

    // Agent -> 403.
    let (st_ag, _) = w
        .call_json(
            Method::PATCH,
            &gdm_path,
            &agent_token,
            Some(&json!({"name": "봇이름"})),
        )
        .await;
    assert_eq!(st_ag, 403);

    // Active non-creator participant (bob) renames -> 200, 1 audit row + 1 system line.
    let (st_ok, renamed) = w
        .call_json(
            Method::PATCH,
            &gdm_path,
            &bob.token,
            Some(&json!({"name": "  출시 준비  "})),
        )
        .await;
    assert_eq!(st_ok, 200, "{renamed}");
    assert_eq!(renamed["channel"]["name"], json!("출시 준비"));
    assert_eq!(renamed["channel"]["isGroup"], json!(true));

    let audit_details_1: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'dm.group.renamed' AND target_id = $2 \
          ORDER BY created_at ASC, id ASC",
    )
    .bind(ws)
    .bind(gdm_id)
    .fetch_all(&w.su)
    .await
    .unwrap();
    let sys_1: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed'",
    )
    .bind(gdm_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(audit_details_1.len(), 1);
    assert_eq!(sys_1, 1);
    let d1 = &audit_details_1[0];
    assert_eq!(d1["had_name"], json!(false), "audit detail: {d1}");
    assert_eq!(d1["old_len"], json!(0), "audit detail: {d1}");
    assert_eq!(d1["has_name"], json!(true), "audit detail: {d1}");
    assert_eq!(d1["new_len"], json!(5), "audit detail: {d1}");
    assert!(
        d1.get("old").is_none() && d1.get("new").is_none(),
        "rename audit detail must omit raw name keys: {d1}"
    );
    assert!(
        !d1.to_string().contains("출시 준비"),
        "rename audit detail must not store raw room name text: {d1}"
    );

    // Clear with {"name": null} -> name removed, +1 audit, +1 system line.
    let (st_clr, cleared) = w
        .call_json(
            Method::PATCH,
            &gdm_path,
            &carol.token,
            Some(&json!({"name": null})),
        )
        .await;
    assert_eq!(st_clr, 200, "{cleared}");
    assert!(
        cleared["channel"].get("name").is_none(),
        "cleared name must be omitted: {cleared}"
    );
    let stored_name: Option<String> = sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
        .bind(gdm_id)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert!(stored_name.is_none());

    let audit_details_2: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log \
          WHERE workspace_id = $1 AND action = 'dm.group.renamed' AND target_id = $2 \
          ORDER BY created_at ASC, id ASC",
    )
    .bind(ws)
    .bind(gdm_id)
    .fetch_all(&w.su)
    .await
    .unwrap();
    let sys_2: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed'",
    )
    .bind(gdm_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(audit_details_2.len(), 2);
    assert_eq!(sys_2, 2);
    let d2 = &audit_details_2[1];
    assert_eq!(d2["had_name"], json!(true), "audit detail: {d2}");
    assert_eq!(d2["old_len"], json!(5), "audit detail: {d2}");
    assert_eq!(d2["has_name"], json!(false), "audit detail: {d2}");
    assert_eq!(d2["new_len"], json!(0), "audit detail: {d2}");
    assert!(
        d2.get("old").is_none() && d2.get("new").is_none(),
        "clear rename audit detail must omit raw name keys: {d2}"
    );
    assert!(
        !d2.to_string().contains("출시 준비"),
        "clear rename audit detail must not store raw room name text: {d2}"
    );

    // Departed member -> 404.
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(gdm_id)
        .bind(carol.id)
        .execute(&w.su)
        .await
        .expect("carol leaves");
    let (st_left, _) = w
        .call_json(
            Method::PATCH,
            &gdm_path,
            &carol.token,
            Some(&json!({"name": "나간뒤"})),
        )
        .await;
    assert_eq!(st_left, 404, "departed participant rename must be 404");
}

// ---------------------------------------------------------------------------
// 8. Acceptance #9 — D8 empty group DM hidden until first readable message
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn empty_group_dm_hidden_from_non_creators_until_first_readable_message() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let notifier = momo_notifier_pool().await;
    let ws = w.workspace("gdm-d8").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    w.seed_push_device(ws, alice.id).await;
    w.seed_push_device(ws, bob.id).await;
    w.seed_push_device(ws, carol.id).await;

    let (st, created) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "d8-empty-room",
            })),
        )
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = uuid_field(&created, "/channel/id");

    // Verify last_readable_seq == 0 after group_created system line.
    let readable_before: i64 =
        sqlx::query_scalar("SELECT last_readable_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(readable_before, 0);

    // Creator sees it in GET /dms and GET /read-state.
    let (_, alice_dms) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            None,
        )
        .await;
    assert!(
        alice_dms["channels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == json!(ch.to_string())),
        "creator must see empty group DM: {alice_dms}"
    );
    let (st_alice_rs, alice_rs) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/read-state"),
            &alice.token,
            None,
        )
        .await;
    assert_eq!(st_alice_rs, 200, "{alice_rs}");
    assert!(
        alice_rs["read_states"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["channel_id"] == json!(ch.to_string())),
        "creator must see empty group DM in GET /read-state: {alice_rs}"
    );

    // Non-creator (bob) sees 0 in GET /dms, 0 in GET /channels, 0 in GET /read-state, 0 in push, 0 in inbox.
    let (_, bob_dms_before) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(
        bob_dms_before["channels"].as_array().unwrap().len(),
        0,
        "bob must not see empty group DM in GET /dms: {bob_dms_before}"
    );
    let (_, bob_chs_before) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels"),
            &bob.token,
            None,
        )
        .await;
    assert!(
        !bob_chs_before["channels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == json!(ch.to_string())),
        "bob must not see empty group DM in GET /channels: {bob_chs_before}"
    );
    let (st_bob_rs_before, bob_rs_before) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/read-state"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_bob_rs_before, 200, "{bob_rs_before}");
    assert!(
        !bob_rs_before["read_states"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["channel_id"] == json!(ch.to_string())),
        "bob must not see empty group DM in GET /read-state: {bob_rs_before}"
    );

    let sys_msg_id: Uuid =
        sqlx::query_scalar("SELECT id FROM message WHERE channel_id = $1 ORDER BY seq ASC LIMIT 1")
            .bind(ch)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let mut nconn = notifier.acquire().await.expect("notifier conn");
    let push_before = judge_targets(&mut nconn, ws, sys_msg_id)
        .await
        .expect("judge_targets system line");
    assert_eq!(
        push_before.len(),
        0,
        "system-only empty group DM must produce 0 pushes: {push_before:?}"
    );

    // End-to-end invariant: a system-only empty group DM produces 0 inbox items.
    // Note: `inbox_item_project_message` already ignores `type = 'system'` rows, so this
    // check verifies the end-to-end absence of inbox noise rather than independently going
    // red if the defense-in-depth D8 predicate in `momo_messaging::inbox` is removed.
    let (_, bob_inbox_before) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(
        bob_inbox_before["items"].as_array().unwrap().len(),
        0,
        "empty group DM must produce 0 inbox items: {bob_inbox_before}"
    );

    // First readable message lands -> bob now gets 1 in DM list, 1 in read-state, 1 in push, 1 in inbox.
    let (st_msg, sent) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &alice.token,
            Some(&json!({"body": "안녕하세요 첫 글이에요", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    assert_eq!(st_msg, 201, "{sent}");
    let first_msg_id = uuid_field(&sent, "/id");

    let (_, bob_dms_after) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(bob_dms_after["channels"].as_array().unwrap().len(), 1);
    assert_eq!(bob_dms_after["channels"][0]["id"], json!(ch.to_string()));
    assert_eq!(bob_dms_after["channels"][0]["isGroup"], json!(true));

    let (st_bob_rs_after, bob_rs_after) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/read-state"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_bob_rs_after, 200, "{bob_rs_after}");
    assert!(
        bob_rs_after["read_states"]
            .as_array()
            .unwrap()
            .iter()
            .any(|r| r["channel_id"] == json!(ch.to_string())),
        "bob must see group DM in GET /read-state after first readable message: {bob_rs_after}"
    );

    let push_after = judge_targets(&mut nconn, ws, first_msg_id)
        .await
        .expect("judge_targets first readable");
    let bob_pushes: Vec<_> = push_after
        .iter()
        .filter(|t| t.member_id == bob.id)
        .collect();
    assert_eq!(
        bob_pushes.len(),
        1,
        "bob must receive 1 DM push: {push_after:?}"
    );
    assert_eq!(bob_pushes[0].reason, PushReason::Dm);

    let (_, bob_inbox_after) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &bob.token,
            None,
        )
        .await;
    let bob_items = bob_inbox_after["items"].as_array().unwrap();
    assert_eq!(
        bob_items.len(),
        1,
        "bob must receive 1 inbox item: {bob_inbox_after}"
    );
}

// ---------------------------------------------------------------------------
// 9. Acceptance #10 — dm_is_group truth table + isGroup DTO projection
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn dm_is_group_truth_table_and_is_group_dto_projection() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-truth").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    let eval_is_group = |ch: Uuid| {
        let pool = w.app.clone();
        async move {
            with_tenant_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    let v: bool = sqlx::query_scalar(
                        "SELECT dm_is_group(c) FROM channel c WHERE c.workspace_id = $1 AND c.id = $2",
                    )
                    .bind(ws)
                    .bind(ch)
                    .fetch_one(&mut *conn)
                    .await?;
                    Ok(v)
                })
            })
            .await
            .expect("eval dm_is_group")
        }
    };

    // Public channel -> false.
    let pub_ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'truth-pub')",
    )
    .bind(pub_ch)
    .bind(ws)
    .execute(&w.su)
    .await
    .unwrap();
    assert!(!eval_is_group(pub_ch).await);

    // 1:1 DM (2 active, plain hash) -> false.
    let (_, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    let dm1_id = uuid_field(&dm1, "/channel/id");
    assert!(!eval_is_group(dm1_id).await);

    // Unprefixed DM with 3 active -> true; shrunk to 2 active (left_at) -> STILL true (#6364 parity).
    let unprefixed = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, dm_key) VALUES ($1, $2, 'dm', $3)")
        .bind(unprefixed)
        .bind(ws)
        .bind(format!("legacy-hash-{}", unprefixed.simple()))
        .execute(&w.su)
        .await
        .unwrap();
    for m in [alice.id, bob.id, carol.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(unprefixed)
        .bind(m)
        .execute(&w.su)
        .await
        .unwrap();
    }
    assert!(
        eval_is_group(unprefixed).await,
        "3 active unprefixed DM = true"
    );
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(unprefixed)
        .bind(carol.id)
        .execute(&w.su)
        .await
        .unwrap();
    assert!(
        eval_is_group(unprefixed).await,
        "unprefixed DM shrunk from 3 to 2 via left_at = true"
    );

    // group: prefix DM (3 active, then shrunk to 2 via DELETE) -> true in both states.
    let (_, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "truth-group"})),
        )
        .await;
    let gdm_id = uuid_field(&gdm, "/channel/id");
    assert!(eval_is_group(gdm_id).await);
    sqlx::query("DELETE FROM membership WHERE channel_id = $1 AND member_id = $2")
        .bind(gdm_id)
        .bind(carol.id)
        .execute(&w.su)
        .await
        .unwrap();
    assert!(eval_is_group(gdm_id).await, "group: shrunk to 2 = true");

    // admitted: prefix DM shrunk to 2 -> true.
    let adm = Uuid::new_v4();
    sqlx::query("INSERT INTO channel (id, workspace_id, kind, dm_key) VALUES ($1, $2, 'dm', $3)")
        .bind(adm)
        .bind(ws)
        .bind(format!("admitted:{adm}"))
        .execute(&w.su)
        .await
        .unwrap();
    for m in [alice.id, bob.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(adm)
        .bind(m)
        .execute(&w.su)
        .await
        .unwrap();
    }
    assert!(eval_is_group(adm).await, "admitted: with 2 active = true");

    // DTO projection check across GET /dms and GET /channels.
    let (_, dms_list) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            None,
        )
        .await;
    let find_flag = |list: &Value, id: Uuid| -> bool {
        list["channels"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == json!(id.to_string()))
            .unwrap_or_else(|| panic!("channel {id} missing from {list}"))["isGroup"]
            .as_bool()
            .expect("isGroup boolean")
    };
    assert!(!find_flag(&dms_list, dm1_id));
    assert!(find_flag(&dms_list, gdm_id));

    let (_, ch_list) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels"),
            &alice.token,
            None,
        )
        .await;
    assert!(!find_flag(&ch_list, dm1_id));
    assert!(find_flag(&ch_list, gdm_id));
}

// ---------------------------------------------------------------------------
// 10. Acceptance #11 · #12 — memory exclusion & 3 count=2 branches on shrunk group
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_memory_exclusion_and_count2_branch_alignment_on_shrunk_group() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let wp = momo_worker_pool().await;
    let ws = w.workspace("gdm-mem-align").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let agent = w
        .seed_agent(ws, alice.id, "호스트봇", "workspace", false, false)
        .await;

    // 1. Create a group DM via the new route, seat the agent, and shrink it to 1 human (alice) + 1 agent.
    let (st, created) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "mem-shrunk-group",
            })),
        )
        .await;
    assert_eq!(st, 201, "{created}");
    let shrunk_group = uuid_field(&created, "/channel/id");

    // Seat agent directly and depart bob & carol -> exact 2 active members (alice + agent), dm_key='group:<id>'.
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(shrunk_group)
        .bind(agent)
        .execute(&w.su)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = ANY($2)",
    )
    .bind(shrunk_group)
    .bind(vec![bob.id, carol.id])
    .execute(&w.su)
    .await
    .unwrap();
    assert_eq!(w.membership_count(shrunk_group).await, 2);

    // 2. Positive control: genuine 1:1 DM between alice and agent.
    let (_, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": agent})),
        )
        .await;
    let one_to_one = uuid_field(&dm1, "/channel/id");

    // Enable team memory workspace switch so mem_channel_eligible tests the group predicate itself.
    sqlx::query(
        "INSERT INTO mem_settings (workspace_id, scope, enabled) VALUES ($1, 'workspace', true) \
         ON CONFLICT (workspace_id) WHERE scope = 'workspace' DO UPDATE SET enabled = true",
    )
    .bind(ws)
    .execute(&w.su)
    .await
    .unwrap();

    // Post messages in both rooms.
    let post = |ch: Uuid, text: &'static str| {
        let pool = wp.clone();
        async move {
            with_tenant_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    send_message_in_tx(conn, ws, NewMessage::text(ch, alice.id, text)).await
                })
            })
            .await
            .expect("send msg")
        }
    };
    let g_m1 = post(shrunk_group, "그룹 대화 글 하나").await;
    let g_m2 = post(shrunk_group, "그룹 대화 글 둘").await;
    let d_m1 = post(one_to_one, "일대일 대화 글 하나").await;

    // --- Acceptance #11: memory eligibility & direct DB write refusal on shrunk_group ---
    let eligible = |ch: Uuid| {
        let pool = wp.clone();
        async move {
            mem::with_memory_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    let ok: bool = sqlx::query_scalar("SELECT mem_channel_eligible($1)")
                        .bind(ch)
                        .fetch_one(&mut *conn)
                        .await?;
                    Ok(ok)
                })
            })
            .await
            .expect("mem_channel_eligible")
        }
    };
    assert!(
        !eligible(shrunk_group).await,
        "shrunk group DM must NOT be memory-eligible"
    );
    assert!(
        eligible(one_to_one).await,
        "positive control: genuine 1:1 agent DM must be memory-eligible"
    );

    // Verify dm_is_group(c) agrees with mem_channel_eligible on shrunk_group vs 1:1.
    let eval_is_group = |ch: Uuid| {
        let pool = w.app.clone();
        async move {
            with_tenant_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    let v: bool = sqlx::query_scalar(
                        "SELECT dm_is_group(c) FROM channel c WHERE c.workspace_id = $1 AND c.id = $2",
                    )
                    .bind(ws)
                    .bind(ch)
                    .fetch_one(&mut *conn)
                    .await?;
                    Ok(v)
                })
            })
            .await
            .expect("eval dm_is_group")
        }
    };
    assert!(
        eval_is_group(shrunk_group).await,
        "dm_is_group(shrunk_group) must agree with memory exclusion (= true)"
    );
    assert!(
        !eval_is_group(one_to_one).await,
        "dm_is_group(one_to_one) must agree with memory eligibility (= false)"
    );

    // Direct DB write calls (mem_apply_digest, mem_propose_item, mem_add_item) -> SQLSTATE 55000.
    let read_at = with_tenant_tx(&wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("clock");
    let refs = vec![
        mem::EvidenceRef {
            message_id: g_m1.message.id,
            seq: g_m1.message.seq,
            edited_at: None,
        },
        mem::EvidenceRef {
            message_id: g_m2.message.id,
            seq: g_m2.message.seq,
            edited_at: None,
        },
    ];
    let err_digest = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: shrunk_group,
                    thread_root_id: None,
                    level: "window",
                    from_seq: g_m1.message.seq,
                    to_seq: g_m2.message.seq,
                    body: "- 거절되어야 할 요약",
                    source_digest_ids: &[],
                    model: "sum-model",
                    model_source: "instance_default",
                    evidence: &refs,
                    read_at,
                },
            )
            .await
        })
    })
    .await
    .expect_err("mem_apply_digest must refuse shrunk group DM");
    assert_eq!(mem::sqlstate(&err_digest).as_deref(), Some("55000"));

    let run = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: shrunk_group,
                    trigger: RunTrigger::Mention {
                        message_id: g_m1.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 4,
                    depth: 0,
                    input: json!({"type": "mention"}),
                },
            )
            .await
        })
    })
    .await
    .expect("create run");
    let suggestion = mem_suggest::Suggestion {
        kind: "decision",
        text: "거절되어야 할 제안".to_string(),
        subject: Some("주제".to_string()),
        evidence_seqs: vec![g_m1.message.seq],
    };
    let err_prop = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            mem_suggest::propose(conn, run.id, &suggestion, &[g_m1.message.id]).await
        })
    })
    .await
    .expect_err("mem_propose_item must refuse shrunk group DM");
    assert_eq!(mem::sqlstate(&err_prop).as_deref(), Some("55000"));

    // Plant a digest as superuser to verify mem_add_item also refuses on shrunk_group.
    let planted_digest = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_digest \
           (id, workspace_id, channel_id, level, from_seq, to_seq, body, model, model_source, \
            prompt_version) \
         VALUES ($1, $2, $3, 'window', $4, $5, '- 심은 요약', 'sum-model', 'instance_default', 'v1')",
    )
    .bind(planted_digest)
    .bind(ws)
    .bind(shrunk_group)
    .bind(g_m1.message.seq)
    .bind(g_m2.message.seq)
    .execute(&w.su)
    .await
    .unwrap();
    let new_item = NewItem {
        kind: "fact",
        body: "거절되어야 할 항목".to_string(),
        subject_key: None,
        evidence: vec![g_m1.message.id],
        confidence: 0.9,
        ephemeral: false,
    };
    let err_item = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(
            async move { mem_items::add_item(conn, planted_digest, &new_item, "sum-model").await },
        )
    })
    .await
    .expect_err("mem_add_item must refuse shrunk group DM");
    assert_eq!(mem::sqlstate(&err_item).as_deref(), Some("55000"));

    // --- Acceptance #11 + #12: serve candidates 0 & align ALL THREE count=2 branches ---
    // Branch 1: mem_item_audience_ok + mem_serve_candidates (public channel memory asked in shrunk_group vs 1:1).
    let pub_ch = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', 'align-pub')",
    )
    .bind(pub_ch)
    .bind(ws)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(pub_ch)
        .bind(ws)
        .execute(&w.su)
        .await
        .unwrap();
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(pub_ch)
        .bind(alice.id)
        .execute(&w.su)
        .await
        .unwrap();
    let pub_msg = post(pub_ch, "공개 채널 기억 원문").await;
    let pub_refs = vec![mem::EvidenceRef {
        message_id: pub_msg.message.id,
        seq: pub_msg.message.seq,
        edited_at: None,
    }];
    let pub_read_at = with_tenant_tx(&wp, ws, |conn| {
        Box::pin(async move { mem::read_clock(conn).await })
    })
    .await
    .expect("clock");
    mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            mem::apply_digest(
                conn,
                &mem::NewDigest {
                    channel_id: pub_ch,
                    thread_root_id: None,
                    level: "window",
                    from_seq: pub_msg.message.seq,
                    to_seq: pub_msg.message.seq,
                    body: "- 공개 채널 요약",
                    source_digest_ids: &[],
                    model: "sum-model",
                    model_source: "instance_default",
                    evidence: &pub_refs,
                    read_at: pub_read_at,
                },
            )
            .await
        })
    })
    .await
    .expect("apply_digest on public positive control");

    // Memory serving candidates on shrunk_group run -> None (0 candidates); on 1:1 run -> Some.
    let shrunk_serve = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(async move { mem::serve_candidates(conn, run.id, None, 12, 3000).await })
    })
    .await
    .expect("mem_serve_candidates shrunk_group");
    assert!(
        shrunk_serve.is_none(),
        "shrunk group DM must yield 0 serving memory candidates: {shrunk_serve:?}"
    );
    let one_to_one_run = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move {
            create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: one_to_one,
                    trigger: RunTrigger::Mention {
                        message_id: d_m1.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 4,
                    depth: 0,
                    input: json!({"type": "mention"}),
                },
            )
            .await
        })
    })
    .await
    .expect("create 1:1 run");
    let one_to_one_serve = mem::with_memory_tx(&wp, ws, move |conn| {
        Box::pin(
            async move { mem::serve_candidates(conn, one_to_one_run.id, None, 12, 3000).await },
        )
    })
    .await
    .expect("mem_serve_candidates 1:1");
    assert!(
        one_to_one_serve.is_some(),
        "positive control: genuine 1:1 agent DM yields serving memory candidates"
    );

    let pub_item = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO mem_item \
           (id, workspace_id, channel_id, kind, origin, body, space_kind, valid_from, confidence, \
            content_hash, extractor_version, model, source_count) \
         VALUES ($1, $2, $3, 'fact', 'extracted', '공개 사실', 'channel', now(), 0.9, $4, 'v1', 'sum-model', 1)",
    )
    .bind(pub_item)
    .bind(ws)
    .bind(pub_ch)
    .bind(format!("hash-{}", pub_item.simple()))
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO mem_evidence (workspace_id, item_id, channel_id, message_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(ws)
    .bind(pub_item)
    .bind(pub_ch)
    .bind(pub_msg.message.id)
    .execute(&w.su)
    .await
    .unwrap();

    let aud = |answer_ch: Uuid| {
        let pool = wp.clone();
        async move {
            mem::with_memory_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    let ok: bool = sqlx::query_scalar("SELECT mem_item_audience_ok($1, $2, $3)")
                        .bind(pub_item)
                        .bind(answer_ch)
                        .bind(alice.id)
                        .fetch_one(&mut *conn)
                        .await?;
                    Ok(ok)
                })
            })
            .await
            .expect("mem_item_audience_ok")
        }
    };
    assert!(
        !aud(shrunk_group).await,
        "Branch 1 (mem_item_audience_ok): shrunk group DM must NOT behave as 1:1"
    );
    assert!(
        aud(one_to_one).await,
        "Branch 1 positive control: genuine 1:1 DM passes mem_item_audience_ok"
    );

    // Branch 2: hosted 1:1 (`hosted_connection_channel_ids` & `list_hosted_agent_dms_in_tx`).
    // Hosted connections require the dedicated dial-in sentinel shape on `agent`.
    sqlx::query(
        "UPDATE agent \
            SET model = 'hosted-agent', \
                base_url = 'https://hosted-agent.invalid/disabled', \
                config = jsonb_build_object('execution_mode', 'hosted_dial_in') \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&w.su)
    .await
    .unwrap();
    let conn_id = Uuid::new_v4();
    let tok_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO hosted_agent_connection \
           (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, \
            detected_by, created_by) \
         VALUES ($1, $2, $3, 'detected', now(), now(), $4, $4)",
    )
    .bind(conn_id)
    .bind(ws)
    .bind(agent)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO token \
           (id, workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, \
            label, credential_class, hosted_connection_id, audience) \
         VALUES ($1, $2, 'agent_bearer', $3, NULL, digest($4::text, 'sha256'), \
                 ARRAY['agent:port:connect']::text[], 'hosted-align', 'hosted_active', $5, \
                 '/v1/mcp/agent-port')",
    )
    .bind(tok_id)
    .bind(ws)
    .bind(agent)
    .bind(format!("momo_agent_v1.{ws}.{}", Uuid::new_v4().simple()))
    .bind(conn_id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'active', confirmed_by = $3, confirmed_at = now(), \
                active_token_id = $4, proved_at = now(), proved_by = $3, \
                approved_scopes = ARRAY['agent:port:connect']::text[] \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(conn_id)
    .bind(alice.id)
    .bind(tok_id)
    .execute(&w.su)
    .await
    .unwrap();
    let (covered_ids, listed_dms) = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let covered: Vec<Uuid> =
                sqlx::query_scalar("SELECT hosted_connection_channel_ids($1, $2)")
                    .bind(ws)
                    .bind(conn_id)
                    .fetch_one(&mut *conn)
                    .await?;
            let hc = load_hosted_dm_connection_in_tx(&mut *conn, ws, conn_id, false)
                .await?
                .expect("hosted conn");
            let listed = list_hosted_agent_dms_in_tx(&mut *conn, ws, &hc).await?;
            Ok((covered, listed))
        })
    })
    .await
    .expect("hosted 1:1 checks");
    assert!(
        !covered_ids.contains(&shrunk_group),
        "Branch 2 (hosted_connection_channel_ids): shrunk group DM must NOT auto-cover as 1:1"
    );
    assert!(
        covered_ids.contains(&one_to_one),
        "Branch 2 positive control: genuine owner 1:1 DM is covered"
    );
    assert!(
        !listed_dms.iter().any(|d| d.channel_id == shrunk_group),
        "Branch 2 (list_hosted_agent_dms_in_tx): shrunk group DM must NOT be listed as 1:1"
    );
    assert!(
        listed_dms.iter().any(|d| d.channel_id == one_to_one),
        "Branch 2 positive control: genuine 1:1 DM is listed"
    );

    // Branch 3: `dm_agent_message_visible` (no dm_agent_admission row).
    let visible = |ch: Uuid, msg_id: Uuid, seq: i64| {
        let pool = w.app.clone();
        async move {
            with_tenant_tx(&pool, ws, move |conn| {
                Box::pin(async move {
                    let ok: bool = sqlx::query_scalar(
                        "SELECT dm_agent_message_visible($1, $2, $3, $4, now(), $5)",
                    )
                    .bind(ws)
                    .bind(ch)
                    .bind(agent)
                    .bind(msg_id)
                    .bind(seq)
                    .fetch_one(&mut *conn)
                    .await?;
                    Ok(ok)
                })
            })
            .await
            .expect("dm_agent_message_visible")
        }
    };
    assert!(
        !visible(shrunk_group, g_m1.message.id, g_m1.message.seq).await,
        "Branch 3 (dm_agent_message_visible): shrunk group DM without admission must NOT fall back to 1:1"
    );
    assert!(
        visible(one_to_one, d_m1.message.id, d_m1.message.seq).await,
        "Branch 3 positive control: genuine 1:1 DM is visible"
    );
}

// ---------------------------------------------------------------------------
// 11. Acceptance #14 · #16 — admin channel member routes 404 on DMs + switch off
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn admin_channel_member_routes_refuse_1to1_and_group_dm_with_404_and_switch_off_contract() {
    let _guard = test_lock().await;
    let w_on = World::boot(true).await;
    let ws = w_on.workspace("gdm-admin-404").await;
    let owner = w_on.human(ws, "owner", "주인").await;
    let bob = w_on.human(ws, "member", "밥").await;
    let carol = w_on.human(ws, "member", "캐롤").await;
    let dave = w_on.human(ws, "member", "데이브").await;

    // 1:1 DM + group DM + public channel (positive control).
    let (_, dm1) = w_on
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &owner.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    let dm1_id = uuid_field(&dm1, "/channel/id");

    let (st_g, gdm) = w_on
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &owner.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "admin-404-gdm"})),
        )
        .await;
    assert_eq!(st_g, 201);
    let gdm_id = uuid_field(&gdm, "/channel/id");

    let (st_pub, pub_body) = w_on
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels"),
            &owner.token,
            Some(&json!({"kind": "public", "name": "admin-pos-ctrl"})),
        )
        .await;
    assert_eq!(st_pub, 201, "{pub_body}");
    let pub_id = uuid_field(&pub_body, "/channel/id");

    // Admin add/remove on 1:1 DM and group DM -> 404.
    for (label, ch_id) in [("1:1 DM", dm1_id), ("group DM", gdm_id)] {
        let (st_add, b_add) = w_on
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/channels/{ch_id}/members"),
                &owner.token,
                Some(&json!({"memberId": dave.id, "role": "member"})),
            )
            .await;
        assert_eq!(st_add, 404, "{label} admin add must be 404: {b_add}");
        let (st_rm, b_rm) = w_on
            .call_json(
                Method::DELETE,
                &format!("/v1/workspaces/{ws}/channels/{ch_id}/members/{}", bob.id),
                &owner.token,
                None,
            )
            .await;
        assert_eq!(st_rm, 404, "{label} admin remove must be 404: {b_rm}");
    }
    // Positive control: public channel add & remove succeed.
    let (st_pos_add, _) = w_on
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{pub_id}/members"),
            &owner.token,
            Some(&json!({"memberId": dave.id, "role": "member"})),
        )
        .await;
    assert_eq!(st_pos_add, 200);
    let (st_pos_rm, _) = w_on
        .call_json(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{pub_id}/members/{}", dave.id),
            &owner.token,
            None,
        )
        .await;
    assert_eq!(st_pos_rm, 200);

    // Acceptance #16: default server (group_dm_enabled == false) answers identical 404 to unknown path
    // on both new routes, while 1:1 DM contract works identically.
    let w_off = World::boot(false).await;
    let unknown = w_off
        .call_raw(
            Method::POST,
            &format!("/v1/workspaces/{ws}/does-not-exist"),
            Some(&owner.token),
            Some(b"{}".to_vec()),
        )
        .await;
    assert_eq!(unknown.0, 404);

    let off_create = w_off
        .call_raw(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            Some(&owner.token),
            Some(
                serde_json::to_vec(&json!({
                    "memberIds": [bob.id, carol.id],
                    "clientRequestId": "off-check",
                }))
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(
        off_create, unknown,
        "switch-off POST /dms/groups must match unknown path byte-for-byte"
    );

    let off_rename = w_off
        .call_raw(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{gdm_id}"),
            Some(&owner.token),
            Some(b"{\"name\":\"off\"}".to_vec()),
        )
        .await;
    assert_eq!(
        off_rename, unknown,
        "switch-off PATCH /dms/{{ch}} must match unknown path byte-for-byte"
    );

    // Existing 1:1 DM open/list still works identically when switch is off.
    let (st_off_1to1, body_off_1to1) = w_off
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &owner.token,
            Some(&json!({"memberId": dave.id})),
        )
        .await;
    assert_eq!(st_off_1to1, 201, "{body_off_1to1}");
    assert!(body_off_1to1["channel"].get("isGroup").is_none());
}

// ---------------------------------------------------------------------------
// 12. #6485 Acceptance #1 — empty group DM excluded from non-creator app badge
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn empty_group_dm_excluded_from_non_creator_app_badge_until_first_readable_message() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let notifier = momo_notifier_pool().await;
    let ws = w.workspace("gdm-badge").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    // Baseline: 1 readable message in a 1:1 DM between alice and bob so bob's
    // starting badge is 1 (proves non-zero unrelated unread stays counted).
    let (st_dm1, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert_eq!(st_dm1, 201, "{dm1}");
    let dm1_id = uuid_field(&dm1, "/channel/id");
    let (st_dm1_msg, dm1_msg) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{dm1_id}/messages"),
            &alice.token,
            Some(&json!({"body": "일대일 첫 글", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    assert_eq!(st_dm1_msg, 201, "{dm1_msg}");

    // Create an empty group DM (system line only -> last_seq = 1, last_readable_seq = 0).
    let (st_g, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "badge-empty-room",
            })),
        )
        .await;
    assert_eq!(st_g, 201, "{gdm}");
    let gdm_id = uuid_field(&gdm, "/channel/id");

    // Rename while still empty (adds a second system line -> last_seq = 2, last_readable_seq = 0).
    let (st_ren, ren) = w
        .call_json(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{gdm_id}"),
            &alice.token,
            Some(&json!({"name": "빈방배지"})),
        )
        .await;
    assert_eq!(st_ren, 200, "{ren}");

    let (last_seq_before, readable_before): (i64, i64) =
        sqlx::query_as("SELECT last_seq, last_readable_seq FROM channel_seq WHERE channel_id = $1")
            .bind(gdm_id)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!((last_seq_before, readable_before), (2, 0));

    let mut nconn = notifier.acquire().await.expect("notifier conn");
    // Negative controls: empty group DM MUST NOT enter non-creators' app badge.
    // Removing the D8 predicate from `momo_push::unread_badge` makes bob = 3 and carol = 2 (RED).
    let bob_badge_before = unread_badge(&mut nconn, ws, bob.id)
        .await
        .expect("bob unread_badge before");
    let carol_badge_before = unread_badge(&mut nconn, ws, carol.id)
        .await
        .expect("carol unread_badge before");
    assert_eq!(
        bob_badge_before, 1,
        "bob's app badge must count only the 1:1 DM, never the hidden empty group DM"
    );
    assert_eq!(
        carol_badge_before, 0,
        "carol's app badge must be 0 while the group DM has no readable messages"
    );

    // Positive control 1 (creator): creator sees the empty room (matches GET /read-state).
    let alice_badge_before = unread_badge(&mut nconn, ws, alice.id)
        .await
        .expect("alice unread_badge before");
    assert_eq!(
        alice_badge_before, 3,
        "creator's badge includes 1 (1:1 DM) + 2 (empty group DM)"
    );

    // Positive control 2: first readable message lands -> last_seq = 3, last_readable_seq = 3.
    let (st_first, first) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{gdm_id}/messages"),
            &alice.token,
            Some(&json!({"body": "첫 읽을 글", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    assert_eq!(st_first, 201, "{first}");

    let bob_badge_after = unread_badge(&mut nconn, ws, bob.id)
        .await
        .expect("bob unread_badge after");
    let carol_badge_after = unread_badge(&mut nconn, ws, carol.id)
        .await
        .expect("carol unread_badge after");
    assert_eq!(
        bob_badge_after, 4,
        "after first readable message, bob's badge includes 1 (1:1) + 3 (group DM)"
    );
    assert_eq!(
        carol_badge_after, 3,
        "after first readable message, carol's badge includes all 3 seqs in the group DM"
    );
}

// ---------------------------------------------------------------------------
// 13. #6485 Acceptance #2 — empty group DM system lines hidden in search
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn empty_group_dm_system_lines_return_zero_search_hits_for_non_creators() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-search").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    let (st_g, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "search-empty-room",
            })),
        )
        .await;
    assert_eq!(st_g, 201, "{gdm}");
    let gdm_id = uuid_field(&gdm, "/channel/id");

    // Add a second system line (`renamed`) with a unique token while still empty.
    let rename_token = "초안비밀이름6485";
    let (st_ren, ren) = w
        .call_json(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{gdm_id}"),
            &alice.token,
            Some(&json!({"name": rename_token})),
        )
        .await;
    assert_eq!(st_ren, 200, "{ren}");

    let readable_before: i64 =
        sqlx::query_scalar("SELECT last_readable_seq FROM channel_seq WHERE channel_id = $1")
            .bind(gdm_id)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(readable_before, 0);

    // Negative controls: non-creator `bob` gets 0 hits for both system lines in
    // workspace search AND channel-scoped search. Removing the D8 predicate from
    // `SEARCH_FROM` returns 1 hit here (RED).
    for (label, needle, scope_ch) in [
        ("workspace group_created", "이 대화를 만들었어요", None),
        ("workspace renamed", rename_token, None),
        ("channel-scoped renamed", rename_token, Some(gdm_id)),
    ] {
        let (st, res) = w.search_messages(ws, &bob.token, needle, scope_ch).await;
        assert_eq!(st, 200, "{label}: {res}");
        assert_eq!(
            res["hits"].as_array().unwrap().len(),
            0,
            "{label}: non-creator must get 0 search hits from an empty group DM: {res}"
        );
    }

    // Positive control 1 (creator): creator finds the system line in her own empty room.
    let (st_a, alice_res) = w
        .search_messages(ws, &alice.token, rename_token, None)
        .await;
    assert_eq!(st_a, 200, "{alice_res}");
    let alice_hits = alice_res["hits"].as_array().unwrap();
    assert_eq!(
        alice_hits.len(),
        1,
        "creator must be able to search her empty group DM: {alice_res}"
    );
    assert_eq!(alice_hits[0]["channelId"], json!(gdm_id.to_string()));

    // Positive control 2 (after first readable message): bob now finds both the
    // first readable message and the system line.
    let readable_token = "공개첫글토큰6485";
    let (st_msg, sent) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{gdm_id}/messages"),
            &alice.token,
            Some(&json!({"body": readable_token, "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    assert_eq!(st_msg, 201, "{sent}");

    let (st_b1, bob_after_msg) = w
        .search_messages(ws, &bob.token, readable_token, None)
        .await;
    assert_eq!(st_b1, 200, "{bob_after_msg}");
    assert_eq!(bob_after_msg["hits"].as_array().unwrap().len(), 1);
    assert_eq!(
        bob_after_msg["hits"][0]["channelId"],
        json!(gdm_id.to_string())
    );

    let (st_b2, bob_after_sys) = w.search_messages(ws, &bob.token, rename_token, None).await;
    assert_eq!(st_b2, 200, "{bob_after_sys}");
    assert_eq!(
        bob_after_sys["hits"].as_array().unwrap().len(),
        1,
        "once visible, prior system line becomes searchable for participants: {bob_after_sys}"
    );
}

// ---------------------------------------------------------------------------
// 14. #6485 Acceptance #3 — agent admission into 10-member room refused cleanly
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn agent_admission_into_10_member_dm_returns_defined_409_with_zero_writes_and_keeps_prior_votes(
) {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-admit-cap").await;

    // 9 humans total: alice + bob + carol + h4..h9 -> 9-member group DM via REST.
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let mut others = vec![bob.clone(), carol.clone()];
    for i in 4..=9 {
        others.push(w.human(ws, "member", &format!("멤버{i}")).await);
    }
    let recipient_ids: Vec<Uuid> = others.iter().map(|p| p.id).collect();
    assert_eq!(recipient_ids.len(), 8);

    let (st_g, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": recipient_ids,
                "clientRequestId": "admit-cap-9-humans",
            })),
        )
        .await;
    assert_eq!(st_g, 201, "{gdm}");
    let ch = uuid_field(&gdm, "/channel/id");
    assert_eq!(w.membership_count(ch).await, 9);

    // Seed two invocable workspace agents.
    let agent_a = w
        .seed_agent(ws, alice.id, "에이전트A", "workspace", false, false)
        .await;
    let agent_b = w
        .seed_agent(ws, alice.id, "에이전트B", "workspace", false, false)
        .await;
    let handle_a = w.agent_handle(agent_a).await;
    let handle_b = w.agent_handle(agent_b).await;

    // Propose agent_a while room has 9 members.
    let (st_ma, ma) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &alice.token,
            Some(&json!({
                "body": format!("@{handle_a} 합류해 주세요"),
                "clientMsgId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(st_ma, 201, "{ma}");
    let adm_a: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent_a)
    .fetch_one(&w.su)
    .await
    .expect("admission a");

    // 7 of 8 required humans (everyone except carol) approve agent_a while room is at 9.
    for person in others.iter().filter(|p| p.id != carol.id) {
        let card: Uuid = sqlx::query_scalar(
            "SELECT id FROM approval \
              WHERE workspace_id = $1 \
                AND payload->>'dm_admission_id' = $2 \
                AND payload->'action'->'pins'->>'target' = $3",
        )
        .bind(ws)
        .bind(adm_a.to_string())
        .bind(person.id.to_string())
        .fetch_one(&w.su)
        .await
        .expect("card for prior voter");
        let (st, body) = w
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/approvals/{card}/decision"),
                &person.token,
                Some(&json!({
                    "approvalId": card,
                    "approve": true,
                    "clientDecisionId": Uuid::new_v4(),
                })),
            )
            .await;
        assert_eq!(st, 200, "prior vote must succeed: {body}");
        assert_eq!(body["status"], json!("approved"));
    }
    let carol_card_a: Uuid = sqlx::query_scalar(
        "SELECT id FROM approval \
          WHERE workspace_id = $1 \
            AND payload->>'dm_admission_id' = $2 \
            AND payload->'action'->'pins'->>'target' = $3",
    )
    .bind(ws)
    .bind(adm_a.to_string())
    .bind(carol.id.to_string())
    .fetch_one(&w.su)
    .await
    .expect("carol card for admission a");

    // Now propose and unanimously admit agent_b so the room reaches 10 active members.
    let (st_mb, mb) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &alice.token,
            Some(&json!({
                "body": format!("@{handle_b} 먼저 합류해 주세요"),
                "clientMsgId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(st_mb, 201, "{mb}");
    let adm_b: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent_b)
    .fetch_one(&w.su)
    .await
    .expect("admission b");
    for person in &others {
        let card: Uuid = sqlx::query_scalar(
            "SELECT id FROM approval \
              WHERE workspace_id = $1 \
                AND payload->>'dm_admission_id' = $2 \
                AND payload->'action'->'pins'->>'target' = $3",
        )
        .bind(ws)
        .bind(adm_b.to_string())
        .bind(person.id.to_string())
        .fetch_one(&w.su)
        .await
        .expect("card for admission b");
        let (st, body) = w
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/approvals/{card}/decision"),
                &person.token,
                Some(&json!({
                    "approvalId": card,
                    "approve": true,
                    "clientDecisionId": Uuid::new_v4(),
                })),
            )
            .await;
        assert_eq!(st, 200, "admit agent_b vote must succeed: {body}");
    }
    assert_eq!(
        w.membership_count(ch).await,
        10,
        "room now holds 9 humans + agent_b = 10 active seats"
    );

    // Snapshot every relevant ledger before carol casts the final approval on adm_a.
    let msg_before: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let outbox_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let audit_before: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let run_a: Uuid = sqlx::query_scalar("SELECT run_id FROM approval WHERE id = $1")
        .bind(carol_card_a)
        .fetch_one(&w.su)
        .await
        .unwrap();

    // Carol casts the final vote on adm_a while the room is full (10 members).
    // MUST answer 409 `action_args_invalid` (NOT 500 DB trigger error), with 0 writes
    // and all prior approvals intact.
    let (st_cap, cap_body) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/approvals/{carol_card_a}/decision"),
            &carol.token,
            Some(&json!({
                "approvalId": carol_card_a,
                "approve": true,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(
        st_cap, 409,
        "seating into a 10-member room must return 409 refusal (never 500): {cap_body}"
    );
    assert_eq!(
        cap_body["status"],
        json!("action_args_invalid"),
        "{cap_body}"
    );
    assert!(
        cap_body["decisionReason"]
            .as_str()
            .is_some_and(|r| r.contains("max 10")),
        "decisionReason must explain the 10-member cap: {cap_body}"
    );

    // 0 rows written across membership, approval_decision, message, outbox, audit_log.
    assert_eq!(w.membership_count(ch).await, 10);
    let agent_a_seated: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE channel_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(ch)
    .bind(agent_a)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(agent_a_seated, 0, "agent_a must not be seated");
    let decision_rows: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval_decision WHERE approval_id = $1")
            .bind(carol_card_a)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        decision_rows, 0,
        "no approval_decision row written on cap refusal"
    );
    let msg_after: i64 = sqlx::query_scalar("SELECT count(*) FROM message WHERE channel_id = $1")
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let outbox_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM outbox WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let audit_after: i64 =
        sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(msg_after, msg_before, "0 messages written");
    assert_eq!(outbox_after, outbox_before, "0 outbox rows written");
    assert_eq!(audit_after, audit_before, "0 audit rows written");

    // Prior approval state stays completely intact: 7 approved + 1 pending (carol),
    // admission still unadmitted/unrevoked, held run still awaiting_approval.
    let prior_approved: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM approval \
          WHERE workspace_id = $1 \
            AND payload->>'dm_admission_id' = $2 \
            AND status = 'approved'",
    )
    .bind(ws)
    .bind(adm_a.to_string())
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        prior_approved, 7,
        "all 7 prior approvals must stay approved"
    );
    let carol_status: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(carol_card_a)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(carol_status, "pending", "carol's card must stay pending");
    let (admitted_at, revoked_at): (
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = sqlx::query_as("SELECT admitted_at, revoked_at FROM dm_agent_admission WHERE id = $1")
        .bind(adm_a)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert!(admitted_at.is_none() && revoked_at.is_none());
    let run_status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(run_a)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(run_status, "awaiting_approval");

    // Positive control: once agent_b is removed (count drops 10 -> 9), carol's retry
    // succeeds with 200 OK and seats agent_a using the 7 preserved prior approvals.
    let (st_rm, rm_body) = w
        .call_json(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{ch}/dm-agents/{agent_b}"),
            &alice.token,
            None,
        )
        .await;
    assert_eq!(st_rm, 200, "remove agent_b: {rm_body}");
    assert_eq!(w.membership_count(ch).await, 9);

    let (st_retry, retry_body) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/approvals/{carol_card_a}/decision"),
            &carol.token,
            Some(&json!({
                "approvalId": carol_card_a,
                "approve": true,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(
        st_retry, 200,
        "retry after seat opens must seat agent_a: {retry_body}"
    );
    assert_eq!(retry_body["status"], json!("approved"));
    assert_eq!(w.membership_count(ch).await, 10);
    let agent_a_seated_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE channel_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(ch)
    .bind(agent_a)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(agent_a_seated_after, 1, "agent_a seated after cap cleared");
}

// ---------------------------------------------------------------------------
// 15. #6485 Acceptance #4 — legacy >=3-cumulative DM blocks unseated agent notice
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn legacy_dm_with_three_or_more_cumulative_memberships_blocks_unseated_agent_notice_while_1to1_allows_it(
) {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-legacy-notice").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    // Seed alice's personal agent (never seated in any of the three DMs below).
    let personal_agent = w
        .seed_agent(ws, alice.id, "앨리스개인봇", "owner_only", true, false)
        .await;
    let personal_handle = w.agent_handle(personal_agent).await;

    // 1. Positive control: genuine 1:1 DM (unprefixed dm_key, 2 cumulative memberships).
    let (st_1to1, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert_eq!(st_1to1, 201, "{dm1}");
    let dm_1to1 = uuid_field(&dm1, "/channel/id");

    // 2. Legacy unprefixed DM with 3 active memberships (no group:/admitted: prefix, no admission row).
    let legacy_3_active = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(legacy_3_active)
    .bind(ws)
    .bind(format!(
        "legacy-unprefixed-3-active-{}",
        legacy_3_active.simple()
    ))
    .bind(alice.id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(legacy_3_active)
        .bind(ws)
        .execute(&w.su)
        .await
        .unwrap();
    for m in [alice.id, bob.id, carol.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(legacy_3_active)
        .bind(m)
        .execute(&w.su)
        .await
        .unwrap();
    }

    // 3. Legacy unprefixed DM with 2 active + 1 departed = 3 cumulative memberships.
    let legacy_2_plus_1 = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(legacy_2_plus_1)
    .bind(ws)
    .bind(format!(
        "legacy-unprefixed-2p1-{}",
        legacy_2_plus_1.simple()
    ))
    .bind(alice.id)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(legacy_2_plus_1)
        .bind(ws)
        .execute(&w.su)
        .await
        .unwrap();
    for (m, left) in [(alice.id, false), (bob.id, false), (carol.id, true)] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role, left_at) \
             VALUES ($1, $2, $3, 'member', CASE WHEN $4 THEN now() ELSE NULL END)",
        )
        .bind(ws)
        .bind(legacy_2_plus_1)
        .bind(m)
        .bind(left)
        .execute(&w.su)
        .await
        .unwrap();
    }

    // Both legacy >=3-cumulative DMs are classified as group DMs by `dm_is_group(c)`
    // (`203_group_dm.sql`), so `dm_agent_can_speak` intentionally blocks unseated agents:
    // direct INSERT fails with 42501, and REST mention commits the human message (201)
    // while omitting the unseated personal-agent notice cleanly.
    for (label, dm_id) in [
        ("legacy 3-active unprefixed DM", legacy_3_active),
        ("legacy 2-active + 1-left unprefixed DM", legacy_2_plus_1),
    ] {
        let (is_group, can_speak): (bool, bool) = with_tenant_tx(&w.app, ws, move |conn| {
            Box::pin(async move {
                let g: bool = sqlx::query_scalar(
                    "SELECT dm_is_group(c) FROM channel c WHERE c.workspace_id = $1 AND c.id = $2",
                )
                .bind(ws)
                .bind(dm_id)
                .fetch_one(&mut *conn)
                .await?;
                let s: bool = sqlx::query_scalar("SELECT dm_agent_can_speak($1, $2, $3)")
                    .bind(ws)
                    .bind(dm_id)
                    .bind(personal_agent)
                    .fetch_one(&mut *conn)
                    .await?;
                Ok((g, s))
            })
        })
        .await
        .expect("query dm_is_group / dm_agent_can_speak");
        assert!(is_group, "{label}: dm_is_group must be true");
        assert!(
            !can_speak,
            "{label}: dm_agent_can_speak must be false for unseated agent"
        );

        // Direct INSERT by unseated agent is blocked at DB trigger boundary (42501).
        let insert_err = with_tenant_tx(&w.su, ws, move |conn| {
            Box::pin(async move {
                send_message_in_tx(
                    conn,
                    ws,
                    NewMessage::text(dm_id, personal_agent, "unseated notice".to_string()),
                )
                .await
            })
        })
        .await
        .expect_err("unseated agent INSERT in legacy >=3 DM must be blocked");
        match &insert_err {
            DbError::Sqlx(sqlx::Error::Database(db_err)) => {
                assert_eq!(
                    db_err.code().as_deref(),
                    Some("42501"),
                    "{label}: {db_err:?}"
                );
                assert!(
                    db_err
                        .message()
                        .contains("agent is not an active DM member"),
                    "{label}: {db_err:?}"
                );
            }
            other => panic!("{label}: expected 42501 DB error, got {other:?}"),
        }

        // REST mention by bob: commits bob's message (201), audits skip, posts 0 notices.
        let (st_send, sent) = w
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/channels/{dm_id}/messages"),
                &bob.token,
                Some(&json!({
                    "body": format!("@{personal_handle} 확인해 줘"),
                    "clientMsgId": Uuid::new_v4(),
                })),
            )
            .await;
        assert_eq!(st_send, 201, "{label}: human message must commit: {sent}");
        let sent_id = uuid_field(&sent, "/id");
        let skip_reason: Option<String> = sqlx::query_scalar(
            "SELECT detail->>'reason' FROM audit_log \
              WHERE workspace_id = $1 AND action = 'agent.mention.skipped' \
                AND target_id = $2 AND subject_member_id = $3 \
              ORDER BY created_at DESC, id DESC LIMIT 1",
        )
        .bind(ws)
        .bind(sent_id)
        .bind(personal_agent)
        .fetch_optional(&w.su)
        .await
        .unwrap();
        assert_eq!(
            skip_reason.as_deref(),
            Some("owner_only_non_owner"),
            "{label}: skip audit must still be recorded"
        );
        let notices: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
        )
        .bind(dm_id)
        .bind(personal_agent)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert_eq!(
            notices, 0,
            "{label}: unseated personal agent must post 0 notices in legacy >=3 DM"
        );
    }

    // Positive control: genuine 1:1 DM (2 cumulative memberships) preserves legacy notice.
    let (is_group_1to1, can_speak_1to1): (bool, bool) = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let g: bool = sqlx::query_scalar(
                "SELECT dm_is_group(c) FROM channel c WHERE c.workspace_id = $1 AND c.id = $2",
            )
            .bind(ws)
            .bind(dm_1to1)
            .fetch_one(&mut *conn)
            .await?;
            let s: bool = sqlx::query_scalar("SELECT dm_agent_can_speak($1, $2, $3)")
                .bind(ws)
                .bind(dm_1to1)
                .bind(personal_agent)
                .fetch_one(&mut *conn)
                .await?;
            Ok((g, s))
        })
    })
    .await
    .expect("1:1 dm_is_group / dm_agent_can_speak");
    assert!(!is_group_1to1);
    assert!(
        can_speak_1to1,
        "1:1 DM must still allow legacy personal-agent notice"
    );

    let (st_1to1_send, sent_1to1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{dm_1to1}/messages"),
            &bob.token,
            Some(&json!({
                "body": format!("@{personal_handle} 확인해 줘"),
                "clientMsgId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(st_1to1_send, 201, "{sent_1to1}");
    let notices_1to1: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message WHERE channel_id = $1 AND author_member_id = $2",
    )
    .bind(dm_1to1)
    .bind(personal_agent)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        notices_1to1, 1,
        "1:1 DM positive control: legacy personal-agent notice still enters"
    );
}

// ---------------------------------------------------------------------------
// 16. #6485 Acceptance #5 — weaker rename row lock + concurrent rename safety
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn concurrent_group_dm_renames_stay_serialized_and_do_not_block_channel_key_share() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-rename-lock").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    let (st_g, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "rename-lock-room",
            })),
        )
        .await;
    assert_eq!(st_g, 201, "{gdm}");
    let ch = uuid_field(&gdm, "/channel/id");
    let rename_path = format!("/v1/workspaces/{ws}/dms/{ch}");

    // Part A: hold `FOR KEY SHARE` on `channel` (the lock child-table FK writes take).
    // With `FOR NO KEY UPDATE OF c`, rename finishes immediately; reverting to
    // `FOR UPDATE OF c` blocks on this open tx and trips the timeout (RED).
    let mut key_share_tx = w.app.begin().await.expect("begin key share tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *key_share_tx)
        .await
        .expect("bind workspace");
    let locked_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM channel WHERE workspace_id = $1 AND id = $2 FOR KEY SHARE",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&mut *key_share_tx)
    .await
    .expect("acquire FOR KEY SHARE on channel");
    assert_eq!(locked_id, ch);

    let (st_ks, ks_body) = tokio::time::timeout(
        Duration::from_secs(3),
        w.call_json(
            Method::PATCH,
            &rename_path,
            &alice.token,
            Some(&json!({"name": "키공유비차단"})),
        ),
    )
    .await
    .expect("rename under FOR NO KEY UPDATE must not block on channel FOR KEY SHARE");
    assert_eq!(st_ks, 200, "{ks_body}");
    assert_eq!(ks_body["channel"]["name"], json!("키공유비차단"));
    key_share_tx.commit().await.expect("release key share tx");

    // Part B: concurrent same-name rename race -> both 200, exactly +1 audit & +1 system line.
    let (audit_base, sys_base): (i64, i64) = (
        sqlx::query_scalar(
            "SELECT count(*) FROM audit_log \
              WHERE workspace_id = $1 AND action = 'dm.group.renamed' AND target_id = $2",
        )
        .bind(ws)
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap(),
        sqlx::query_scalar(
            "SELECT count(*) FROM message \
              WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed'",
        )
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap(),
    );

    let same_body = json!({"name": "동시같은이름"});
    let ((st1, b1), (st2, b2)) = tokio::join!(
        w.call_json(Method::PATCH, &rename_path, &alice.token, Some(&same_body)),
        w.call_json(Method::PATCH, &rename_path, &bob.token, Some(&same_body)),
    );
    assert_eq!(st1, 200, "{b1}");
    assert_eq!(st2, 200, "{b2}");
    assert_eq!(b1["channel"]["name"], json!("동시같은이름"));
    assert_eq!(b2["channel"]["name"], json!("동시같은이름"));

    let audit_after_same: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'dm.group.renamed' AND target_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let sys_after_same: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed'",
    )
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        audit_after_same,
        audit_base + 1,
        "serialized same-name race must write exactly 1 audit row"
    );
    assert_eq!(
        sys_after_same,
        sys_base + 1,
        "serialized same-name race must write exactly 1 renamed system line"
    );

    // Part C: concurrent different-name renames + concurrent message send across 10 rounds.
    let msg_path = format!("/v1/workspaces/{ws}/channels/{ch}/messages");
    for round in 0..10 {
        let a_body = json!({"name": format!("알파-{round}")});
        let b_body = json!({"name": format!("베타-{round}")});
        let m_body = json!({"body": format!("동시글-{round}"), "clientMsgId": Uuid::new_v4()});
        let ((sa, ba), (sb, bb), (sm, bm)) = tokio::join!(
            w.call_json(Method::PATCH, &rename_path, &alice.token, Some(&a_body)),
            w.call_json(Method::PATCH, &rename_path, &bob.token, Some(&b_body)),
            w.call_json(Method::POST, &msg_path, &carol.token, Some(&m_body)),
        );
        assert_eq!(sa, 200, "round {round} alice rename: {ba}");
        assert_eq!(sb, 200, "round {round} bob rename: {bb}");
        assert_eq!(sm, 201, "round {round} carol send: {bm}");
    }

    // Verify strict serialization chain: every `renamed` system line's `old_name`
    // matches the previous `new_name`, and the last `new_name` matches `channel.name`.
    let chain: Vec<(Option<String>, Option<String>)> = sqlx::query_as(
        "SELECT props->>'old_name', props->>'new_name' FROM message \
          WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed' \
          ORDER BY seq ASC",
    )
    .bind(ch)
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(chain.len(), (sys_after_same + 20) as usize);
    let mut prev: Option<String> = None;
    for (idx, (old_name, new_name)) in chain.iter().enumerate() {
        assert_eq!(
            old_name, &prev,
            "rename chain broken at step {idx}: expected old_name={prev:?}, got {old_name:?}"
        );
        prev = new_name.clone();
    }
    let stored_name: Option<String> = sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(
        stored_name, prev,
        "stored channel.name must match the final serialized rename line"
    );
}

// ---------------------------------------------------------------------------
// 17. #6485 Acceptance #6 — narrow human tokens refused at doors and handlers
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn narrow_human_tokens_push_action_push_fetch_and_dev_cannot_create_or_rename_group_dm() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-narrow-tokens").await;

    // Active owner so a developer token can be issued under FIXED_POLICY before testing door refusals.
    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    let create_path = format!("/v1/workspaces/{ws}/dms/groups");
    let (st_seed, seeded) = w
        .call_json(
            Method::POST,
            &create_path,
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "narrow-token-seed",
            })),
        )
        .await;
    assert_eq!(st_seed, 201, "{seeded}");
    let ch = uuid_field(&seeded, "/channel/id");
    let rename_path = format!("/v1/workspaces/{ws}/dms/{ch}");
    let dms_before = w.dm_count(ws).await;

    // Mint all three narrow human credentials for alice.
    let push_action = w
        .mint_narrow_token(&alice.token, "/v1/auth/push-action-token")
        .await;
    let push_fetch = w
        .mint_narrow_token(&alice.token, "/v1/auth/push-fetch-token")
        .await;
    let dev_token = w.seed_dev_token(ws, alice.id).await;

    // Layer 1 (HTTP doors): all three narrow human tokens MUST be refused at their
    // own closed door table with 403 AND the door's distinct refusal reason — NOT
    // the Layer 2 handler message (`creating/renaming a group DM requires a human bearer`).
    const CREATE_HANDLER_MSG: &str = "creating a group DM requires a human bearer";
    const RENAME_HANDLER_MSG: &str = "renaming a group DM requires a human bearer";

    for (label, tok, expected_door_msg, expected_code) in [
        (
            "push_action",
            &push_action,
            "push-action token is not allowed for this route",
            None,
        ),
        (
            "push_fetch",
            &push_fetch,
            "push-fetch token is not allowed for this route",
            None,
        ),
        (
            "dev_token",
            &dev_token,
            "developer token is not allowed for this route",
            Some("dev_route_not_allowed"),
        ),
    ] {
        let (st_c, body_c) = w
            .call_json(
                Method::POST,
                &create_path,
                tok,
                Some(&json!({
                    "memberIds": [bob.id, carol.id],
                    "clientRequestId": format!("narrow-create-{label}"),
                })),
            )
            .await;
        assert_eq!(st_c, 403, "{label} create_group must be 403: {body_c}");
        assert_eq!(
            body_c["error"]["message"],
            json!(expected_door_msg),
            "{label} create_group must be refused at its door with the door reason: {body_c}"
        );
        assert_ne!(
            body_c["error"]["message"],
            json!(CREATE_HANDLER_MSG),
            "{label} create_group must not slip past the door into Layer 2: {body_c}"
        );
        if let Some(code) = expected_code {
            assert_eq!(
                body_c["error"]["code"],
                json!(code),
                "{label} create_group must carry closed-door code {code}: {body_c}"
            );
        }

        let (st_r, body_r) = w
            .call_json(
                Method::PATCH,
                &rename_path,
                tok,
                Some(&json!({"name": format!("좁은토큰-{label}")})),
            )
            .await;
        assert_eq!(st_r, 403, "{label} rename_group must be 403: {body_r}");
        assert_eq!(
            body_r["error"]["message"],
            json!(expected_door_msg),
            "{label} rename_group must be refused at its door with the door reason: {body_r}"
        );
        assert_ne!(
            body_r["error"]["message"],
            json!(RENAME_HANDLER_MSG),
            "{label} rename_group must not slip past the door into Layer 2: {body_r}"
        );
        if let Some(code) = expected_code {
            assert_eq!(
                body_r["error"]["code"],
                json!(code),
                "{label} rename_group must carry closed-door code {code}: {body_r}"
            );
        }
    }

    // Layer 2 (direct handler calls bypassing middleware): `PrincipalKind::Human`
    // WITHOUT `FullPersonSession` MUST STILL be refused with 403 and handler reason.
    let human_without_full = Principal {
        member_id: alice.id,
        workspace_id: ws,
        token_id: Some(Uuid::new_v4()),
        scopes: vec![],
        kind: PrincipalKind::Human,
    };
    let direct_create_err = dm_routes::create_group(
        AxState(w.state.clone()),
        Extension(human_without_full.clone()),
        None,
        AxPath(ws.to_string()),
        Ok(Json(CreateGroupDirectMessageRequest {
            member_ids: vec![bob.id, carol.id],
            name: Some("직접우회".to_string()),
            client_request_id: "direct-narrow-create".to_string(),
        })),
    )
    .await
    .expect_err("direct create_group without FullPersonSession must return 403");
    assert_eq!(direct_create_err.status.as_u16(), 403);
    assert_eq!(direct_create_err.message, CREATE_HANDLER_MSG);

    let direct_rename_err = dm_routes::rename_group(
        AxState(w.state.clone()),
        Extension(human_without_full),
        None,
        AxPath((ws.to_string(), ch.to_string())),
        Ok(Json(json!({"name": "직접우회"}))),
    )
    .await
    .expect_err("direct rename_group without FullPersonSession must return 403");
    assert_eq!(direct_rename_err.status.as_u16(), 403);
    assert_eq!(direct_rename_err.message, RENAME_HANDLER_MSG);

    // Nothing was created or renamed by any narrow token.
    assert_eq!(w.dm_count(ws).await, dms_before);
    let stored_before: Option<String> =
        sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
            .bind(ch)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert!(stored_before.is_none());

    // Positive control: alice's full app session succeeds on rename (and already succeeded on create).
    let (st_ok, ok_body) = w
        .call_json(
            Method::PATCH,
            &rename_path,
            &alice.token,
            Some(&json!({"name": "정규세션이름"})),
        )
        .await;
    assert_eq!(st_ok, 200, "full human session must succeed: {ok_body}");
    assert_eq!(ok_body["channel"]["name"], json!("정규세션이름"));
}

// ---------------------------------------------------------------------------
// 18. #6547 Acceptance #3 — two concurrent final approvals racing for seat #10
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn concurrent_agent_admissions_hitting_10_member_cap_seat_one_and_refuse_other_with_409() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-admit-cap-race").await;

    // 9 humans total: alice + bob + carol + h4..h9 -> 9-member group DM via REST.
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let mut others = vec![bob.clone(), carol.clone()];
    for i in 4..=9 {
        others.push(w.human(ws, "member", &format!("동시멤버{i}")).await);
    }
    let recipient_ids: Vec<Uuid> = others.iter().map(|p| p.id).collect();
    assert_eq!(recipient_ids.len(), 8);

    let (st_g, gdm) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": recipient_ids,
                "clientRequestId": "admit-cap-race-9-humans",
            })),
        )
        .await;
    assert_eq!(st_g, 201, "{gdm}");
    let ch = uuid_field(&gdm, "/channel/id");
    assert_eq!(w.membership_count(ch).await, 9);

    let agent_a = w
        .seed_agent(ws, alice.id, "경합봇A", "workspace", false, false)
        .await;
    let agent_b = w
        .seed_agent(ws, alice.id, "경합봇B", "workspace", false, false)
        .await;
    let handle_a = w.agent_handle(agent_a).await;
    let handle_b = w.agent_handle(agent_b).await;

    // Propose both agents while room has 9 members.
    for (handle, label) in [(&handle_a, "propose a"), (&handle_b, "propose b")] {
        let (st, body) = w
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
                &alice.token,
                Some(&json!({
                    "body": format!("@{handle} 동시 상한 시험 합류"),
                    "clientMsgId": Uuid::new_v4(),
                })),
            )
            .await;
        assert_eq!(st, 201, "{label}: {body}");
    }

    let adm_a: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent_a)
    .fetch_one(&w.su)
    .await
    .expect("admission a");
    let adm_b: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent_b)
    .fetch_one(&w.su)
    .await
    .expect("admission b");

    // 7 of 8 approvals land on each admission, leaving two disjoint final voters:
    // carol holds the final card for adm_a, and bob holds the final card for adm_b.
    for (adm_id, held_voter_id, label) in [(adm_a, carol.id, "adm_a"), (adm_b, bob.id, "adm_b")] {
        for person in others.iter().filter(|p| p.id != held_voter_id) {
            let card: Uuid = sqlx::query_scalar(
                "SELECT id FROM approval \
                  WHERE workspace_id = $1 \
                    AND payload->>'dm_admission_id' = $2 \
                    AND payload->'action'->'pins'->>'target' = $3",
            )
            .bind(ws)
            .bind(adm_id.to_string())
            .bind(person.id.to_string())
            .fetch_one(&w.su)
            .await
            .expect("prior voter card");
            let (st, body) = w
                .call_json(
                    Method::POST,
                    &format!("/v1/workspaces/{ws}/approvals/{card}/decision"),
                    &person.token,
                    Some(&json!({
                        "approvalId": card,
                        "approve": true,
                        "clientDecisionId": Uuid::new_v4(),
                    })),
                )
                .await;
            assert_eq!(st, 200, "{label} prior vote must succeed: {body}");
            assert_eq!(body["status"], json!("approved"));
        }
    }
    assert_eq!(w.membership_count(ch).await, 9);

    let carol_card_a: Uuid = sqlx::query_scalar(
        "SELECT id FROM approval \
          WHERE workspace_id = $1 \
            AND payload->>'dm_admission_id' = $2 \
            AND payload->'action'->'pins'->>'target' = $3",
    )
    .bind(ws)
    .bind(adm_a.to_string())
    .bind(carol.id.to_string())
    .fetch_one(&w.su)
    .await
    .expect("carol final card for adm_a");
    let bob_card_b: Uuid = sqlx::query_scalar(
        "SELECT id FROM approval \
          WHERE workspace_id = $1 \
            AND payload->>'dm_admission_id' = $2 \
            AND payload->'action'->'pins'->>'target' = $3",
    )
    .bind(ws)
    .bind(adm_b.to_string())
    .bind(bob.id.to_string())
    .fetch_one(&w.su)
    .await
    .expect("bob final card for adm_b");

    let run_a: Uuid = sqlx::query_scalar("SELECT run_id FROM approval WHERE id = $1")
        .bind(carol_card_a)
        .fetch_one(&w.su)
        .await
        .unwrap();
    let run_b: Uuid = sqlx::query_scalar("SELECT run_id FROM approval WHERE id = $1")
        .bind(bob_card_b)
        .fetch_one(&w.su)
        .await
        .unwrap();

    // Hold `channel_seq FOR UPDATE` on `w.su` so both HTTP requests clear auth,
    // lock their own disjoint `approval` rows, and contend head-to-head on
    // `lock_room`. Record `gate_pid` so we observe BOTH waiters queued behind
    // this exact lock in `pg_stat_activity` before releasing it — never a fixed
    // sleep that a sequential execution or a missing `lock_room` could slip past.
    let mut gate_tx = w.su.begin().await.expect("begin channel_seq gate tx");
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate_tx)
        .await
        .expect("read gate backend pid");
    let locked: Uuid = sqlx::query_scalar(
        "SELECT channel_id FROM channel_seq \
          WHERE workspace_id = $1 AND channel_id = $2 FOR UPDATE",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&mut *gate_tx)
    .await
    .expect("hold channel_seq gate");
    assert_eq!(locked, ch);

    let url_a = w.url(format!(
        "/v1/workspaces/{ws}/approvals/{carol_card_a}/decision"
    ));
    let url_b = w.url(format!(
        "/v1/workspaces/{ws}/approvals/{bob_card_b}/decision"
    ));
    let body_a = json!({
        "approvalId": carol_card_a,
        "approve": true,
        "clientDecisionId": Uuid::new_v4(),
    });
    let body_b = json!({
        "approvalId": bob_card_b,
        "approve": true,
        "clientDecisionId": Uuid::new_v4(),
    });

    let http_a = w.http.clone();
    let http_b = w.http.clone();
    let tok_a = carol.token.clone();
    let tok_b = bob.token.clone();

    let req_a = tokio::spawn(async move {
        let resp = http_a
            .post(&url_a)
            .bearer_auth(&tok_a)
            .json(&body_a)
            .send()
            .await
            .expect("send concurrent approval a");
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let val = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        (status, val)
    });
    let req_b = tokio::spawn(async move {
        let resp = http_b
            .post(&url_b)
            .bearer_auth(&tok_b)
            .json(&body_b)
            .send()
            .await
            .expect("send concurrent approval b");
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let val = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        (status, val)
    });

    // Follow the blocking chain recursively from `gate_pid`: on a row-level
    // `FOR UPDATE` contention, waiter #1 holds the tuple lock and waits on
    // `gate_pid`'s transactionid, while waiter #2 waits on waiter #1's tuple
    // lock (`B -> A -> gate_pid`). A plain 1-hop `pg_blocking_pids` query only
    // sees waiter #1; the recursive query observes both queued requests.
    let wait_deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut waiter_queries: Vec<String> = Vec::new();
    let mut finished_early = false;
    loop {
        if req_a.is_finished() || req_b.is_finished() {
            finished_early = true;
            break;
        }
        let queries: Vec<String> = sqlx::query_scalar(
            "WITH RECURSIVE blocked(pid, query) AS ( \
               SELECT a.pid, COALESCE(a.query, '') \
                 FROM pg_stat_activity a \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
                  AND $1 = ANY(pg_blocking_pids(a.pid)) \
               UNION \
               SELECT a.pid, COALESCE(a.query, '') \
                 FROM pg_stat_activity a \
                 JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid)) \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
             ) \
             SELECT query FROM blocked",
        )
        .bind(gate_pid)
        .fetch_all(&w.su)
        .await
        .expect("read pg_stat_activity lock waiters");
        if queries.len() >= 2 {
            waiter_queries = queries;
            break;
        }
        if std::time::Instant::now() >= wait_deadline {
            waiter_queries = queries;
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }

    // Always release the gate before assertions so a failing test never leaks
    // an uncommitted row lock onto subsequent tests.
    gate_tx.rollback().await.expect("release channel_seq gate");

    let ((st_a, res_a), (st_b, res_b)) = tokio::time::timeout(Duration::from_secs(10), async {
        let a = req_a.await.expect("join concurrent approval a");
        let b = req_b.await.expect("join concurrent approval b");
        (a, b)
    })
    .await
    .expect("concurrent cap race must finish without deadlock");

    assert!(
        !finished_early,
        "at least one concurrent approval finished before channel_seq gate was released (did not queue on lock_room): a=({st_a}, {res_a}), b=({st_b}, {res_b})"
    );
    assert_eq!(
        waiter_queries.len(),
        2,
        "expected both concurrent approval requests to queue on gate_pid={gate_pid} before release, saw {} ({waiter_queries:?}); a=({st_a}, {res_a}), b=({st_b}, {res_b})",
        waiter_queries.len()
    );
    assert!(
        waiter_queries.iter().all(|q| q.contains("channel_seq")),
        "expected both queued waiters to be blocked in lock_room (channel_seq), not a later write/trigger: {waiter_queries:?}; a=({st_a}, {res_a}), b=({st_b}, {res_b})"
    );

    // Exactly one request wins seat #10 (200 approved) and the other is refused
    // cleanly at the cap pre-check (409 action_args_invalid, NEVER 500 trigger error).
    assert!(
        (st_a == 200 && st_b == 409) || (st_a == 409 && st_b == 200),
        "expected exactly one 200 and one 409 (never 500 or double seat): a=({st_a}, {res_a}), b=({st_b}, {res_b})"
    );
    assert_eq!(
        w.membership_count(ch).await,
        10,
        "active DM seats must cap at exactly 10"
    );

    struct RaceSide<'a> {
        agent: Uuid,
        adm: Uuid,
        final_card: Uuid,
        run: Uuid,
        voter: &'a Person,
        res: Value,
    }
    let side_a = RaceSide {
        agent: agent_a,
        adm: adm_a,
        final_card: carol_card_a,
        run: run_a,
        voter: &carol,
        res: res_a,
    };
    let side_b = RaceSide {
        agent: agent_b,
        adm: adm_b,
        final_card: bob_card_b,
        run: run_b,
        voter: &bob,
        res: res_b,
    };
    let (winner, loser) = if st_a == 200 {
        (side_a, side_b)
    } else {
        (side_b, side_a)
    };

    assert_eq!(winner.res["status"], json!("approved"), "{}", winner.res);
    assert_eq!(
        loser.res["status"],
        json!("action_args_invalid"),
        "{}",
        loser.res
    );
    assert!(
        loser.res["decisionReason"]
            .as_str()
            .is_some_and(|r| r.contains("max 10")),
        "losing concurrent request must explain the 10-member cap: {}",
        loser.res
    );

    // Winner state: seated, admission granted, final card approved, 1 decision row, run succeeded.
    let winner_seated: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE channel_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(ch)
    .bind(winner.agent)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(winner_seated, 1, "winning agent must be actively seated");
    let (win_adm_at, win_rev_at): (
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = sqlx::query_as("SELECT admitted_at, revoked_at FROM dm_agent_admission WHERE id = $1")
        .bind(winner.adm)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert!(win_adm_at.is_some() && win_rev_at.is_none());
    let win_run_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(winner.run)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(win_run_status, "succeeded");

    // Loser state: 0 writes, unseated, final card pending, 0 decision rows, all 7 prior votes intact.
    let loser_seated: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE channel_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(ch)
    .bind(loser.agent)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(loser_seated, 0, "losing agent must not be seated");
    let loser_decisions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval_decision WHERE approval_id = $1")
            .bind(loser.final_card)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        loser_decisions, 0,
        "losing concurrent request must write 0 approval_decision rows"
    );
    let loser_card_status: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(loser.final_card)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(loser_card_status, "pending");
    let loser_prior_approved: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM approval \
          WHERE workspace_id = $1 \
            AND payload->>'dm_admission_id' = $2 \
            AND status = 'approved'",
    )
    .bind(ws)
    .bind(loser.adm.to_string())
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        loser_prior_approved, 7,
        "all 7 prior approvals for the losing admission must stay approved"
    );
    let (lose_adm_at, lose_rev_at): (
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = sqlx::query_as("SELECT admitted_at, revoked_at FROM dm_agent_admission WHERE id = $1")
        .bind(loser.adm)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert!(lose_adm_at.is_none() && lose_rev_at.is_none());
    let lose_run_status: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
            .bind(loser.run)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(lose_run_status, "awaiting_approval");

    // Positive control: once the winning agent is removed (10 -> 9), the losing
    // voter retries their preserved final card and seats the losing agent.
    let (st_rm, rm_body) = w
        .call_json(
            Method::DELETE,
            &format!(
                "/v1/workspaces/{ws}/channels/{ch}/dm-agents/{}",
                winner.agent
            ),
            &alice.token,
            None,
        )
        .await;
    assert_eq!(st_rm, 200, "remove winning agent: {rm_body}");
    assert_eq!(w.membership_count(ch).await, 9);

    let (st_retry, retry_body) = w
        .call_json(
            Method::POST,
            &format!(
                "/v1/workspaces/{ws}/approvals/{}/decision",
                loser.final_card
            ),
            &loser.voter.token,
            Some(&json!({
                "approvalId": loser.final_card,
                "approve": true,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(
        st_retry, 200,
        "retry after winning seat vacates must succeed: {retry_body}"
    );
    assert_eq!(retry_body["status"], json!("approved"));
    assert_eq!(w.membership_count(ch).await, 10);
    let loser_seated_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE channel_id = $1 AND member_id = $2 AND left_at IS NULL",
    )
    .bind(ch)
    .bind(loser.agent)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(loser_seated_after, 1, "losing agent seated on retry");
}

// ---------------------------------------------------------------------------
// 19. #6547 Acceptance #1 — search & unread_badge short-circuit dm_is_group(c)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn search_and_unread_badge_skip_dm_is_group_when_last_readable_seq_nonzero() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let notifier = momo_notifier_pool().await;
    let ws = w.workspace("gdm-short-circuit").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    // 1. High-volume readable 1:1 DM (2,000 readable messages -> last_readable_seq = 2000).
    let (st_dm1, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert_eq!(st_dm1, 201, "{dm1}");
    let dm_active = uuid_field(&dm1, "/channel/id");
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         SELECT $1, $2, g, 1765000000000 + g, 0, $3, 'text'::message_type, \
                '읽을글전용6547 비용표본6547 메시지 ' || g::text \
           FROM generate_series(1, 2000) AS g",
    )
    .bind(ws)
    .bind(dm_active)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed 2,000 readable messages");
    sqlx::query(
        "UPDATE channel_seq SET last_seq = 2000, last_readable_seq = 2000 \
          WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(dm_active)
    .execute(&w.su)
    .await
    .expect("sync dm_active channel_seq");

    // 2. 50 additional active 1:1 DMs (last_readable_seq = 1) to exercise unread_badge cost.
    for i in 0..50 {
        let ch_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
             VALUES ($1, $2, 'dm', $3, $4)",
        )
        .bind(ch_id)
        .bind(ws)
        .bind(format!("bench-1to1-{i}-{}", ch_id.simple()))
        .bind(alice.id)
        .execute(&w.su)
        .await
        .expect("seed active 1:1 DM");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
             VALUES ($1, $2, 1, 1)",
        )
        .bind(ch_id)
        .bind(ws)
        .execute(&w.su)
        .await
        .expect("seed active 1:1 channel_seq");
        for m in [alice.id, bob.id] {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 VALUES ($1, $2, $3, 'member')",
            )
            .bind(ws)
            .bind(ch_id)
            .bind(m)
            .execute(&w.su)
            .await
            .expect("seed active 1:1 membership");
        }
    }

    // 3. Empty 1:1 DM (last_readable_seq = 0, dm_is_group = false) -> MUST remain visible.
    let dm_other_empty = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(dm_other_empty)
    .bind(ws)
    .bind(format!("empty-1to1-{}", dm_other_empty.simple()))
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty 1:1 DM");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, 1, 0)",
    )
    .bind(dm_other_empty)
    .bind(ws)
    .execute(&w.su)
    .await
    .expect("seed empty 1:1 seq");
    for m in [alice.id, bob.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(dm_other_empty)
        .bind(m)
        .execute(&w.su)
        .await
        .expect("seed empty 1:1 membership");
    }
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         VALUES ($1, $2, 1, 1765000010001, 0, $3, 'system'::message_type, '비용표본6547-빈일대일')",
    )
    .bind(ws)
    .bind(dm_other_empty)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty 1:1 system line");

    // 4. Empty public channel (last_readable_seq = 0, kind = 'public') -> skips dm_is_group, visible.
    let pub_empty = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(pub_empty)
    .bind(ws)
    .bind(format!("empty-pub-{}", pub_empty.simple()))
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty public channel");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, 1, 0)",
    )
    .bind(pub_empty)
    .bind(ws)
    .execute(&w.su)
    .await
    .expect("seed empty public seq");
    for m in [alice.id, bob.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(pub_empty)
        .bind(m)
        .execute(&w.su)
        .await
        .expect("seed empty public membership");
    }
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         VALUES ($1, $2, 1, 1765000010002, 0, $3, 'system'::message_type, '비용표본6547-빈공개')",
    )
    .bind(ws)
    .bind(pub_empty)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty public system line");

    // 5. Empty group DM created by bob -> skips dm_is_group for bob (creator), visible to bob.
    let (st_own, gdm_own) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &bob.token,
            Some(&json!({
                "memberIds": [alice.id, carol.id],
                "clientRequestId": "sc-bob-own-empty",
            })),
        )
        .await;
    assert_eq!(st_own, 201, "{gdm_own}");
    let gdm_own_empty = uuid_field(&gdm_own, "/channel/id");
    let (st_own_ren, own_ren) = w
        .call_json(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{gdm_own_empty}"),
            &bob.token,
            Some(&json!({"name": "비용표본6547-내빈그룹"})),
        )
        .await;
    assert_eq!(st_own_ren, 200, "{own_ren}");

    // 6. Empty group DM created by alice -> dm_is_group called for bob -> hidden from bob.
    let (st_other, gdm_other) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "sc-alice-other-empty",
            })),
        )
        .await;
    assert_eq!(st_other, 201, "{gdm_other}");
    let gdm_other_empty = uuid_field(&gdm_other, "/channel/id");
    let (st_other_ren, other_ren) = w
        .call_json(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{gdm_other_empty}"),
            &alice.token,
            Some(&json!({"name": "비용표본6547-타인빈그룹"})),
        )
        .await;
    assert_eq!(st_other_ren, 200, "{other_ren}");

    sqlx::query("ANALYZE message, channel, channel_seq, membership, member, read_state")
        .execute(&w.su)
        .await
        .expect("analyze tables");

    // The per-function counter is this backend's pending statistics, and it is not
    // cleared when a pooled connection starts its next transaction. Every probe
    // therefore reads the counter before and after the measured statement inside
    // one transaction and reports the difference.
    const DM_IS_GROUP_XACT_CALLS: &str = "SELECT COALESCE(\
        pg_stat_get_xact_function_calls('public.dm_is_group(public.channel)'::regprocedure), \
        0)";

    // Measure exact `dm_is_group(public.channel)` calls made by production
    // `search_messages` and `unread_badge` using transaction-local PG function stats.
    let measure_search = |member_id: Uuid, query: String, limit: i64| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin search stat tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .expect("track_functions");
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .expect("set workspace");
            let base_calls: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .expect("read base xact function calls");
            let page = search_messages(
                &mut tx,
                ws,
                member_id,
                SearchScope::Workspace,
                &query,
                None,
                limit,
            )
            .await
            .expect("search_messages");
            let calls: i64 = sqlx::query_scalar(
                "SELECT COALESCE(\
                   pg_stat_get_xact_function_calls('public.dm_is_group(public.channel)'::regprocedure),\
                   0\
                 )",
            )
            .fetch_one(&mut *tx)
            .await
            .expect("read xact function calls");
            tx.rollback().await.unwrap();
            (page, calls - base_calls)
        }
    };

    let (readable_page, readable_search_calls) =
        measure_search(bob.id, "읽을글전용6547".to_string(), 50).await;
    assert_eq!(readable_page.hits.len(), 50);
    assert!(readable_page.next_cursor.is_some());
    // The hide predicate reads only the channel and its counter, so the planner may
    // evaluate it once per room before it ever touches a message row. The bound is
    // therefore the number of other-created empty DMs (2), never the number of
    // readable rooms (51) or readable messages (2,000).
    assert!(
        readable_search_calls <= 2,
        "searching 2,000 readable 1:1 DM messages may only invoke dm_is_group on the 2 other-created empty DMs, got {readable_search_calls}"
    );

    let (mixed_page, mixed_search_calls) =
        measure_search(bob.id, "비용표본6547".to_string(), 20).await;
    assert_eq!(mixed_page.hits.len(), 20);
    assert!(
        mixed_search_calls <= 2,
        "mixed search may only invoke dm_is_group on the 2 other-created empty DMs, got {mixed_search_calls}"
    );

    let measure_badge = |member_id: Uuid| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin badge stat tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .expect("track_functions");
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .expect("set workspace");
            let base_calls: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .expect("read base xact function calls");
            let badge = unread_badge(&mut tx, ws, member_id)
                .await
                .expect("unread_badge");
            let calls: i64 = sqlx::query_scalar(
                "SELECT COALESCE(\
                   pg_stat_get_xact_function_calls('public.dm_is_group(public.channel)'::regprocedure),\
                   0\
                 )",
            )
            .fetch_one(&mut *tx)
            .await
            .expect("read xact function calls");
            tx.rollback().await.unwrap();
            (badge, calls - base_calls)
        }
    };

    // Expected badge for both bob and alice: 2000 (dm_active) + 50 (50 active DMs)
    // + 1 (dm_other_empty) + 1 (pub_empty) + 2 (own empty group DM) = 2054.
    let (bob_badge, bob_badge_calls) = measure_badge(bob.id).await;
    assert_eq!(bob_badge, 2054);
    assert_eq!(
        bob_badge_calls, 2,
        "bob's unread_badge across 55 rooms must call dm_is_group only on dm_other_empty + gdm_other_empty, got {bob_badge_calls}"
    );

    let (alice_badge, alice_badge_calls) = measure_badge(alice.id).await;
    assert_eq!(alice_badge, 2054);
    assert_eq!(
        alice_badge_calls, 1,
        "alice's unread_badge across 55 rooms must call dm_is_group only on gdm_own_empty, got {alice_badge_calls}"
    );

    // End-to-end role checks (momo_app HTTP search + momo_notifier unread_badge):
    // confirm exact semantic parity across all CASE WHEN branches.
    let (st_hidden, bob_hidden) = w
        .search_messages(ws, &bob.token, "비용표본6547-타인빈그룹", None)
        .await;
    assert_eq!(st_hidden, 200, "{bob_hidden}");
    assert_eq!(bob_hidden["hits"].as_array().unwrap().len(), 0);

    let (st_creator, alice_visible) = w
        .search_messages(ws, &alice.token, "비용표본6547-타인빈그룹", None)
        .await;
    assert_eq!(st_creator, 200, "{alice_visible}");
    assert_eq!(alice_visible["hits"].as_array().unwrap().len(), 1);

    for (label, needle) in [
        ("empty 1:1 DM stays visible", "비용표본6547-빈일대일"),
        ("empty public channel stays visible", "비용표본6547-빈공개"),
        (
            "creator empty group DM stays visible",
            "비용표본6547-내빈그룹",
        ),
    ] {
        let (st, res) = w.search_messages(ws, &bob.token, needle, None).await;
        assert_eq!(st, 200, "{label}: {res}");
        assert_eq!(
            res["hits"].as_array().unwrap().len(),
            1,
            "{label}: must remain searchable: {res}"
        );
    }

    let mut nconn = notifier.acquire().await.expect("notifier conn");
    assert_eq!(unread_badge(&mut nconn, ws, bob.id).await.unwrap(), 2054);
    assert_eq!(unread_badge(&mut nconn, ws, alice.id).await.unwrap(), 2054);

    // Before-vs-after EXPLAIN (ANALYZE, BUFFERS) + call-count comparison on the
    // 2,000-message / 55-room sample (printed with `--nocapture` for the PR record).
    let explain_search = |predicate: &'static str| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin explain search tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let base_calls: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .expect("read base xact function calls");
            let sql = format!(
                "EXPLAIN (ANALYZE, BUFFERS) \
                 SELECT m.id FROM message m \
                  JOIN membership ms \
                    ON ms.workspace_id = m.workspace_id \
                   AND ms.channel_id = m.channel_id \
                   AND ms.member_id = $2 \
                   AND ms.left_at IS NULL \
                  JOIN channel c \
                    ON c.id = m.channel_id \
                   AND c.workspace_id = m.workspace_id \
                  LEFT JOIN channel_seq cs \
                    ON cs.channel_id = c.id \
                   AND cs.workspace_id = c.workspace_id \
                  JOIN member caller \
                    ON caller.id = ms.member_id \
                   AND caller.workspace_id = m.workspace_id \
                   AND caller.status = 'active' \
                   AND caller.deleted_at IS NULL \
                 WHERE m.workspace_id = $1 \
                   AND m.deleted_at IS NULL \
                   AND m.body IS NOT NULL \
                   AND m.body ILIKE $3 \
                   AND {predicate} \
                 ORDER BY m.created_at DESC, m.seq DESC, m.id DESC LIMIT 51"
            );
            let plan: Vec<String> = sqlx::query_scalar(&sql)
                .bind(ws)
                .bind(bob.id)
                .bind("%읽을글전용6547%")
                .fetch_all(&mut *tx)
                .await
                .expect("explain search");
            let calls: i64 = sqlx::query_scalar(
                "SELECT COALESCE(\
                   pg_stat_get_xact_function_calls('public.dm_is_group(public.channel)'::regprocedure),\
                   0\
                 )",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            tx.rollback().await.unwrap();
            (plan.join("\n"), calls - base_calls)
        }
    };

    let explain_badge = |predicate: &'static str| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin explain badge tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let base_calls: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .expect("read base xact function calls");
            let sql = format!(
                "EXPLAIN (ANALYZE, BUFFERS) \
                 SELECT COALESCE(SUM(GREATEST( \
                          COALESCE(cs.last_seq, 0) - COALESCE(rs.last_read_seq, 0), 0 \
                        )), 0)::bigint \
                   FROM membership ms \
                   JOIN channel c \
                     ON c.id = ms.channel_id \
                    AND c.workspace_id = $1 \
                    AND c.archived_at IS NULL \
                   JOIN channel_seq cs \
                     ON cs.channel_id = c.id \
                    AND cs.workspace_id = $1 \
                   LEFT JOIN read_state rs \
                     ON rs.channel_id = ms.channel_id \
                    AND rs.member_id = ms.member_id \
                    AND rs.workspace_id = $1 \
                  WHERE ms.workspace_id = $1 \
                    AND ms.member_id = $2 \
                    AND ms.left_at IS NULL \
                    AND {predicate}"
            );
            let plan: Vec<String> = sqlx::query_scalar(&sql)
                .bind(ws)
                .bind(bob.id)
                .fetch_all(&mut *tx)
                .await
                .expect("explain badge");
            let calls: i64 = sqlx::query_scalar(
                "SELECT COALESCE(\
                   pg_stat_get_xact_function_calls('public.dm_is_group(public.channel)'::regprocedure),\
                   0\
                 )",
            )
            .fetch_one(&mut *tx)
            .await
            .unwrap();
            tx.rollback().await.unwrap();
            (plan.join("\n"), calls - base_calls)
        }
    };

    const OLD_PREDICATE: &str = "NOT ( \
        dm_is_group(c) \
        AND COALESCE(cs.last_readable_seq, 0) = 0 \
        AND c.created_by IS DISTINCT FROM $2 \
    )";
    const NEW_PREDICATE: &str = "CASE \
        WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
         AND c.kind = 'dm' \
         AND c.created_by IS DISTINCT FROM $2 \
        THEN NOT dm_is_group(c) \
        ELSE TRUE \
    END";

    let (search_plan_before, search_calls_before) = explain_search(OLD_PREDICATE).await;
    let (search_plan_after, search_calls_after) = explain_search(NEW_PREDICATE).await;
    let (badge_plan_before, badge_calls_before) = explain_badge(OLD_PREDICATE).await;
    let (badge_plan_after, badge_calls_after) = explain_badge(NEW_PREDICATE).await;

    eprintln!(
        "\n=== #6547 SEARCH BEFORE (dm_is_group calls = {search_calls_before}) ===\n{search_plan_before}\n\
         === #6547 SEARCH AFTER (dm_is_group calls = {search_calls_after}) ===\n{search_plan_after}\n\
         === #6547 UNREAD_BADGE BEFORE (dm_is_group calls = {badge_calls_before}) ===\n{badge_plan_before}\n\
         === #6547 UNREAD_BADGE AFTER (dm_is_group calls = {badge_calls_after}) ===\n{badge_plan_after}\n"
    );

    assert!(
        search_calls_before >= 50,
        "baseline search predicate should invoke dm_is_group across matching rows, got {search_calls_before}"
    );
    assert!(
        search_calls_after <= 2,
        "the reordered search predicate may only invoke dm_is_group on the 2 other-created empty DMs, got {search_calls_after}"
    );
    assert!(
        badge_calls_before >= 50,
        "baseline badge predicate should invoke dm_is_group across all rooms, got {badge_calls_before}"
    );
    assert_eq!(badge_calls_after, 2);
}

// ---------------------------------------------------------------------------
// 20. #6585 Acceptance #2 — inbox, read-state, DM list & channel list
//     short-circuit dm_is_group(c) outside other-created empty DMs
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn inbox_read_state_dm_and_channel_lists_skip_dm_is_group_outside_empty_other_dms() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-lists-short-circuit").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    // 1. High-volume readable 1:1 DM: 200 text messages from alice -> 200
    //    inbox_item rows projected for bob, last_readable_seq = 200.
    let (st_dm1, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert_eq!(st_dm1, 201, "{dm1}");
    let dm_active = uuid_field(&dm1, "/channel/id");
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         SELECT $1, $2, g, 1765100000000 + g, 0, $3, 'text'::message_type, \
                '목록비용표본6585 메시지 ' || g::text \
           FROM generate_series(1, 200) AS g",
    )
    .bind(ws)
    .bind(dm_active)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed 200 readable DM messages");
    sqlx::query(
        "UPDATE channel_seq SET last_seq = 200, last_readable_seq = 200 \
          WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(dm_active)
    .execute(&w.su)
    .await
    .expect("sync dm_active channel_seq");

    // 2. 50 additional active 1:1 DMs, each with 20 readable text messages
    //    (1,000 more inbox items; total 1,200 across 51 rooms). By pigeonhole,
    //    even a LIMIT 1001 unread scan in any order touches at least 42 distinct
    //    rooms, guaranteeing OLD_PRED invokes dm_is_group >= 40 times regardless
    //    of join order while NEW_PRED invokes it 0 times.
    for i in 0..50i64 {
        let ch_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
             VALUES ($1, $2, 'dm', $3, $4)",
        )
        .bind(ch_id)
        .bind(ws)
        .bind(format!("bench6585-1to1-{i}-{}", ch_id.simple()))
        .bind(alice.id)
        .execute(&w.su)
        .await
        .expect("seed active 1:1 DM");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
             VALUES ($1, $2, 20, 20)",
        )
        .bind(ch_id)
        .bind(ws)
        .execute(&w.su)
        .await
        .expect("seed active 1:1 seq");
        for m in [alice.id, bob.id] {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 VALUES ($1, $2, $3, 'member')",
            )
            .bind(ws)
            .bind(ch_id)
            .bind(m)
            .execute(&w.su)
            .await
            .expect("seed active 1:1 membership");
        }
        sqlx::query(
            "INSERT INTO message \
               (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
             SELECT $1, $2, g, $3 + g, 0, $4, 'text'::message_type, $5 || '-' || g::text \
               FROM generate_series(1, 20) AS g",
        )
        .bind(ws)
        .bind(ch_id)
        .bind(1765100005000i64 + i * 100)
        .bind(alice.id)
        .bind(format!("목록비용표본6585-추가DM-{i}"))
        .execute(&w.su)
        .await
        .expect("seed active 1:1 inbox messages");
    }

    let seeded_inbox_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .expect("count seeded inbox items");
    assert_eq!(
        seeded_inbox_count, 1200,
        "200 + 50*20 readable DM messages should project 1,200 inbox items for bob"
    );

    // 3. 20 active public channels (last_readable_seq = 1) to verify channel
    //    list skips dm_is_group(c) for non-DM channels in both WHERE and SELECT.
    let mut public_ids = Vec::with_capacity(21);
    for i in 0..20 {
        let ch_id = Uuid::new_v4();
        public_ids.push(ch_id);
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
             VALUES ($1, $2, 'public', $3, $4)",
        )
        .bind(ch_id)
        .bind(ws)
        .bind(format!("bench6585-pub-{i}-{}", ch_id.simple()))
        .bind(alice.id)
        .execute(&w.su)
        .await
        .expect("seed active public channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
             VALUES ($1, $2, 1, 1)",
        )
        .bind(ch_id)
        .bind(ws)
        .execute(&w.su)
        .await
        .expect("seed active public seq");
        for m in [alice.id, bob.id] {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
                 VALUES ($1, $2, $3, 'member')",
            )
            .bind(ws)
            .bind(ch_id)
            .bind(m)
            .execute(&w.su)
            .await
            .expect("seed active public membership");
        }
    }

    // 4. Empty 1:1 DM created by alice (last_readable_seq = 0, dm_is_group = false) -> visible.
    let dm_other_empty = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(dm_other_empty)
    .bind(ws)
    .bind(format!("empty6585-1to1-{}", dm_other_empty.simple()))
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty 1:1 DM");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, 1, 0)",
    )
    .bind(dm_other_empty)
    .bind(ws)
    .execute(&w.su)
    .await
    .expect("seed empty 1:1 seq");
    for m in [alice.id, bob.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(dm_other_empty)
        .bind(m)
        .execute(&w.su)
        .await
        .expect("seed empty 1:1 membership");
    }
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         VALUES ($1, $2, 1, 1765100010001, 0, $3, 'system'::message_type, '목록비용표본6585-빈일대일')",
    )
    .bind(ws)
    .bind(dm_other_empty)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty 1:1 system line");

    // 5. Empty public channel created by alice (last_readable_seq = 0, kind = 'public') -> visible.
    let pub_empty = Uuid::new_v4();
    public_ids.push(pub_empty);
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, created_by) \
         VALUES ($1, $2, 'public', $3, $4)",
    )
    .bind(pub_empty)
    .bind(ws)
    .bind(format!("empty6585-pub-{}", pub_empty.simple()))
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed empty public channel");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, 1, 0)",
    )
    .bind(pub_empty)
    .bind(ws)
    .execute(&w.su)
    .await
    .expect("seed empty public seq");
    for m in [alice.id, bob.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws)
        .bind(pub_empty)
        .bind(m)
        .execute(&w.su)
        .await
        .expect("seed empty public membership");
    }

    // 6. Empty group DM created by bob -> visible to bob (creator), hidden from alice.
    let (st_own, gdm_own) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &bob.token,
            Some(&json!({
                "memberIds": [alice.id, carol.id],
                "clientRequestId": "sc6585-bob-own-empty",
            })),
        )
        .await;
    assert_eq!(st_own, 201, "{gdm_own}");
    let gdm_own_empty = uuid_field(&gdm_own, "/channel/id");

    // 7. Empty group DM created by alice -> hidden from bob, visible to alice (creator).
    let (st_other, gdm_other) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "sc6585-alice-other-empty",
            })),
        )
        .await;
    assert_eq!(st_other, 201, "{gdm_other}");
    let gdm_other_empty = uuid_field(&gdm_other, "/channel/id");

    sqlx::query(
        "ANALYZE message, channel, channel_seq, membership, member, read_state, inbox_item",
    )
    .execute(&w.su)
    .await
    .expect("analyze tables");

    // Total sample: 75 rooms (21 public + 54 DMs), 1,200 readable inbox items for bob.
    // Visible to bob: 74 rooms (21 public + 53 DMs; gdm_other_empty hidden);
    //   bob's other-created empty DMs = 2 (dm_other_empty + gdm_other_empty).
    // Visible to alice: 74 rooms (21 public + 53 DMs; gdm_own_empty hidden);
    //   alice's other-created empty DMs = 1 (gdm_own_empty).
    //
    // Always read pg_stat_get_xact_function_calls BEFORE and AFTER the measured
    // statement inside the same transaction and assert on `after - base`.
    const DM_IS_GROUP_XACT_CALLS: &str = "SELECT COALESCE(\
        pg_stat_get_xact_function_calls('public.dm_is_group(public.channel)'::regprocedure), \
        0)";

    // --- (a) Inbox: list_inbox_in_tx + inbox_unread_count_in_tx ---
    let (bob_inbox_page, bob_inbox_calls) = {
        let mut tx = w.su.begin().await.expect("begin inbox tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let page = list_inbox_in_tx(&mut tx, ws, bob.id, InboxFilter::All, None, 50, true)
            .await
            .expect("list_inbox_in_tx");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (page, after - base)
    };
    assert_eq!(bob_inbox_page.items.len(), 50);
    assert!(bob_inbox_page.next_cursor.is_some());
    assert_eq!(bob_inbox_page.unread_count, 1000);
    assert_eq!(
        bob_inbox_calls, 0,
        "list_inbox_in_tx across 1,200 readable DM inbox items must call dm_is_group 0 times, got {bob_inbox_calls}"
    );

    let (bob_inbox_unread, bob_inbox_unread_calls) = {
        let mut tx = w.su.begin().await.expect("begin inbox unread tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let count = inbox_unread_count_in_tx(&mut tx, ws, bob.id, true)
            .await
            .expect("inbox_unread_count_in_tx");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (count, after - base)
    };
    assert_eq!(bob_inbox_unread, 1000);
    assert_eq!(
        bob_inbox_unread_calls, 0,
        "inbox_unread_count_in_tx across 1,200 readable items must call dm_is_group 0 times, got {bob_inbox_unread_calls}"
    );

    // --- (b) Read state: list_read_state_projection ---
    let measure_read_state = |member_id: Uuid| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin read_state tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            let rows = list_read_state_projection(&mut tx, ws, member_id)
                .await
                .expect("list_read_state_projection");
            let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            tx.rollback().await.unwrap();
            (rows, after - base)
        }
    };

    let (bob_rs, bob_rs_calls) = measure_read_state(bob.id).await;
    assert_eq!(bob_rs.len(), 74);
    assert!(bob_rs.iter().any(|r| r.state.channel_id == dm_other_empty));
    assert!(bob_rs.iter().any(|r| r.state.channel_id == pub_empty));
    assert!(bob_rs.iter().any(|r| r.state.channel_id == gdm_own_empty));
    assert!(!bob_rs.iter().any(|r| r.state.channel_id == gdm_other_empty));
    assert_eq!(
        bob_rs_calls, 2,
        "bob's list_read_state_projection across 75 rooms must call dm_is_group only on dm_other_empty + gdm_other_empty (2), got {bob_rs_calls}"
    );

    let (alice_rs, alice_rs_calls) = measure_read_state(alice.id).await;
    assert_eq!(alice_rs.len(), 74);
    assert!(alice_rs
        .iter()
        .any(|r| r.state.channel_id == dm_other_empty));
    assert!(alice_rs.iter().any(|r| r.state.channel_id == pub_empty));
    assert!(alice_rs
        .iter()
        .any(|r| r.state.channel_id == gdm_other_empty));
    assert!(!alice_rs.iter().any(|r| r.state.channel_id == gdm_own_empty));
    assert_eq!(
        alice_rs_calls, 1,
        "alice's list_read_state_projection across 75 rooms must call dm_is_group only on gdm_own_empty (1), got {alice_rs_calls}"
    );

    // --- (c) DM list: list_direct_messages ---
    // Returned DMs (53) each evaluate `SELECT dm_is_group(c) AS is_group` once
    // for the DTO projection, while the WHERE hide predicate evaluates
    // `dm_is_group(c)` only on other-created empty DMs (2 for bob, 1 for alice).
    // Before this change, WHERE evaluated all 54 DMs (53 + 54 = 107 calls).
    let measure_dm_list = |member_id: Uuid| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin dm_list tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            let dms = list_direct_messages(&mut tx, ws, member_id)
                .await
                .expect("list_direct_messages");
            let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            tx.rollback().await.unwrap();
            (dms, after - base)
        }
    };

    let (bob_dms, bob_dm_calls) = measure_dm_list(bob.id).await;
    assert_eq!(bob_dms.len(), 53);
    assert!(bob_dms
        .iter()
        .any(|d| d.id == dm_other_empty && !d.is_group));
    assert!(bob_dms.iter().any(|d| d.id == gdm_own_empty && d.is_group));
    assert!(!bob_dms.iter().any(|d| d.id == gdm_other_empty));
    assert_eq!(
        bob_dm_calls,
        53 + 2,
        "bob's list_direct_messages must call dm_is_group 53 (SELECT is_group) + 2 (WHERE other empty DMs) = 55 times, got {bob_dm_calls}"
    );

    let (alice_dms, alice_dm_calls) = measure_dm_list(alice.id).await;
    assert_eq!(alice_dms.len(), 53);
    assert!(alice_dms
        .iter()
        .any(|d| d.id == dm_other_empty && !d.is_group));
    assert!(alice_dms
        .iter()
        .any(|d| d.id == gdm_other_empty && d.is_group));
    assert!(!alice_dms.iter().any(|d| d.id == gdm_own_empty));
    assert_eq!(
        alice_dm_calls,
        53 + 1,
        "alice's list_direct_messages must call dm_is_group 53 (SELECT is_group) + 1 (WHERE gdm_own_empty) = 54 times, got {alice_dm_calls}"
    );

    // --- (d) Channel list: list_workspace_channels & list_workspace_channels_within ---
    // Public channels (21) never call dm_is_group(c) in WHERE or SELECT.
    // Visible DMs (53) evaluate SELECT is_group once each, plus WHERE only on
    // other-created empty DMs (2 for bob -> 55, 1 for alice -> 54).
    let measure_channel_list = |member_id: Uuid| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin channel_list tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            let chs = list_workspace_channels(&mut tx, ws, member_id, false, 500)
                .await
                .expect("list_workspace_channels");
            let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            tx.rollback().await.unwrap();
            (chs, after - base)
        }
    };

    let (bob_chs, bob_ch_calls) = measure_channel_list(bob.id).await;
    assert_eq!(bob_chs.len(), 74);
    assert!(bob_chs.iter().any(|c| c.id == pub_empty && !c.is_group));
    assert!(bob_chs
        .iter()
        .any(|c| c.id == dm_other_empty && !c.is_group));
    assert!(bob_chs.iter().any(|c| c.id == gdm_own_empty && c.is_group));
    assert!(!bob_chs.iter().any(|c| c.id == gdm_other_empty));
    assert_eq!(
        bob_ch_calls,
        53 + 2,
        "bob's list_workspace_channels across 21 public + 54 DMs must call dm_is_group 53 (DM SELECT) + 2 (WHERE other empty DMs) = 55 times, got {bob_ch_calls}"
    );

    let (alice_chs, alice_ch_calls) = measure_channel_list(alice.id).await;
    assert_eq!(alice_chs.len(), 74);
    assert!(alice_chs.iter().any(|c| c.id == pub_empty && !c.is_group));
    assert!(alice_chs
        .iter()
        .any(|c| c.id == dm_other_empty && !c.is_group));
    assert!(alice_chs
        .iter()
        .any(|c| c.id == gdm_other_empty && c.is_group));
    assert!(!alice_chs.iter().any(|c| c.id == gdm_own_empty));
    assert_eq!(
        alice_ch_calls,
        53 + 1,
        "alice's list_workspace_channels across 21 public + 54 DMs must call dm_is_group 53 (DM SELECT) + 1 (WHERE gdm_own_empty) = 54 times, got {alice_ch_calls}"
    );

    // Public-only slice via `list_workspace_channels_within`: 0 calls total.
    let (bob_pub_chs, bob_pub_calls) = {
        let mut tx = w.su.begin().await.expect("begin public channel_list tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let chs = list_workspace_channels_within(
            &mut tx,
            ws,
            bob.id,
            false,
            500,
            ChannelRestriction::from_channel_ids(Some(&public_ids)),
        )
        .await
        .expect("list_workspace_channels_within public only");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (chs, after - base)
    };
    assert_eq!(bob_pub_chs.len(), 21);
    assert!(bob_pub_chs.iter().all(|c| !c.is_group));
    assert_eq!(
        bob_pub_calls, 0,
        "public-only channel list must invoke dm_is_group 0 times, got {bob_pub_calls}"
    );

    // --- (e) Baseline (OLD) vs reordered (NEW) call counts on the same sample ---
    const OLD_PRED: &str = "NOT ( \
        dm_is_group(c) \
        AND COALESCE(cs.last_readable_seq, 0) = 0 \
        AND c.created_by IS DISTINCT FROM $2 \
    )";
    const NEW_PRED: &str = "CASE \
        WHEN COALESCE(cs.last_readable_seq, 0) = 0 \
         AND c.kind = 'dm' \
         AND c.created_by IS DISTINCT FROM $2 \
        THEN NOT dm_is_group(c) \
        ELSE TRUE \
    END";

    let measure_sql_calls = |sql: String| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin baseline compare tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
                .bind(ws.to_string())
                .execute(&mut *tx)
                .await
                .unwrap();
            let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            let plan: Vec<String> = sqlx::query_scalar(&sql)
                .bind(ws)
                .bind(bob.id)
                .fetch_all(&mut *tx)
                .await
                .expect("explain query");
            let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
                .fetch_one(&mut *tx)
                .await
                .unwrap();
            tx.rollback().await.unwrap();
            (plan.join("\n"), after - base)
        }
    };

    let inbox_sql = |pred: &str| {
        format!(
            "EXPLAIN (ANALYZE, BUFFERS) \
             SELECT count(*) FROM ( \
               SELECT 1 FROM inbox_item i \
                 JOIN membership ms ON ms.channel_id = i.channel_id \
                  AND ms.member_id = i.member_id AND ms.left_at IS NULL \
                 JOIN channel c ON c.id = i.channel_id \
                 LEFT JOIN channel_seq cs ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id \
                 JOIN message m ON m.id = i.message_id \
                WHERE i.workspace_id = $1 AND i.member_id = $2 \
                  AND {pred} \
                  AND i.read_at IS NULL \
                LIMIT 1001 \
             ) capped"
        )
    };
    let rs_sql = |pred: &str| {
        format!(
            "EXPLAIN (ANALYZE, BUFFERS) \
             SELECT c.id FROM membership ms \
               JOIN channel c ON c.id = ms.channel_id AND c.workspace_id = $1 AND c.archived_at IS NULL \
               JOIN channel_seq cs ON cs.channel_id = c.id AND cs.workspace_id = $1 \
              WHERE ms.member_id = $2 AND ms.left_at IS NULL AND {pred} \
              ORDER BY ms.joined_at, c.id"
        )
    };
    let dm_sql = |pred: &str| {
        format!(
            "EXPLAIN (ANALYZE, BUFFERS) \
             SELECT c.id, dm_is_group(c) AS is_group FROM channel c \
               JOIN membership actor_membership ON actor_membership.channel_id = c.id \
                AND actor_membership.member_id = $2 AND actor_membership.left_at IS NULL \
               LEFT JOIN channel_seq cs ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id \
              WHERE c.workspace_id = $1 AND c.kind = 'dm' AND c.archived_at IS NULL AND {pred} \
              ORDER BY c.created_at DESC, c.id LIMIT 500"
        )
    };
    let ch_sql = |proj: &str, pred: &str| {
        format!(
            "EXPLAIN (ANALYZE, BUFFERS) \
             SELECT c.id, {proj} AS is_group FROM channel c \
               JOIN membership actor_membership ON actor_membership.channel_id = c.id \
                AND actor_membership.member_id = $2 AND actor_membership.left_at IS NULL \
               LEFT JOIN channel_seq cs ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id \
              WHERE c.workspace_id = $1 AND c.archived_at IS NULL AND {pred} \
              ORDER BY CASE c.kind::text WHEN 'public' THEN 0 WHEN 'private' THEN 1 ELSE 2 END, \
                       lower(COALESCE(c.name, '')), c.id LIMIT 500"
        )
    };

    let (inbox_plan_before, inbox_calls_before) = measure_sql_calls(inbox_sql(OLD_PRED)).await;
    let (inbox_plan_after, inbox_calls_after) = measure_sql_calls(inbox_sql(NEW_PRED)).await;
    let (rs_plan_before, rs_calls_before) = measure_sql_calls(rs_sql(OLD_PRED)).await;
    let (rs_plan_after, rs_calls_after) = measure_sql_calls(rs_sql(NEW_PRED)).await;
    let (dm_plan_before, dm_calls_before) = measure_sql_calls(dm_sql(OLD_PRED)).await;
    let (dm_plan_after, dm_calls_after) = measure_sql_calls(dm_sql(NEW_PRED)).await;
    let (ch_plan_before, ch_calls_before) =
        measure_sql_calls(ch_sql("dm_is_group(c)", OLD_PRED)).await;
    let (ch_plan_after, ch_calls_after) = measure_sql_calls(ch_sql(
        "CASE WHEN c.kind = 'dm' THEN dm_is_group(c) ELSE FALSE END",
        NEW_PRED,
    ))
    .await;

    eprintln!(
        "\n=== #6585 INBOX BEFORE (dm_is_group calls = {inbox_calls_before}) ===\n{inbox_plan_before}\n\
         === #6585 INBOX AFTER (dm_is_group calls = {inbox_calls_after}) ===\n{inbox_plan_after}\n\
         === #6585 READ_STATE BEFORE (dm_is_group calls = {rs_calls_before}) ===\n{rs_plan_before}\n\
         === #6585 READ_STATE AFTER (dm_is_group calls = {rs_calls_after}) ===\n{rs_plan_after}\n\
         === #6585 DM_LIST BEFORE (dm_is_group calls = {dm_calls_before}) ===\n{dm_plan_before}\n\
         === #6585 DM_LIST AFTER (dm_is_group calls = {dm_calls_after}) ===\n{dm_plan_after}\n\
         === #6585 CHANNEL_LIST BEFORE (dm_is_group calls = {ch_calls_before}) ===\n{ch_plan_before}\n\
         === #6585 CHANNEL_LIST AFTER (dm_is_group calls = {ch_calls_after}) ===\n{ch_plan_after}\n"
    );

    assert!(
        inbox_calls_before >= 40,
        "baseline inbox unread query across 51 readable DMs should invoke dm_is_group at least 40 times, got {inbox_calls_before}"
    );
    assert_eq!(inbox_calls_after, 0);
    assert!(
        rs_calls_before >= 75,
        "baseline read_state query should invoke dm_is_group across all 75 rooms, got {rs_calls_before}"
    );
    assert_eq!(rs_calls_after, 2);
    assert!(
        dm_calls_before >= 107,
        "baseline dm_list query should invoke dm_is_group in both WHERE (54) and SELECT (53), got {dm_calls_before}"
    );
    assert_eq!(dm_calls_after, 55);
    assert!(
        ch_calls_before >= 149,
        "baseline channel_list query should invoke dm_is_group across all 75 rooms in WHERE and 74 in SELECT, got {ch_calls_before}"
    );
    assert_eq!(ch_calls_after, 55);

    // --- (f) Defense-in-depth inbox hide check (positive & negative control) ---
    // Seed one inbox item in dm_other_empty (1:1, MUST remain visible) and one
    // in gdm_other_empty (other-created group DM, MUST stay hidden when
    // last_readable_seq = 0) so dropping or widening the inbox CASE guard goes red.
    for (ch_id, hlc, label) in [
        (dm_other_empty, 1765100090001i64, "빈일대일-받은함표본"),
        (gdm_other_empty, 1765100090002i64, "타인빈그룹-받은함표본"),
    ] {
        sqlx::query(
            "INSERT INTO message \
               (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, created_at) \
             VALUES ($1, $2, 2, $3, 0, $4, 'text'::message_type, $5, clock_timestamp())",
        )
        .bind(ws)
        .bind(ch_id)
        .bind(hlc)
        .bind(alice.id)
        .bind(label)
        .execute(&w.su)
        .await
        .expect("seed defense-in-depth inbox message");
        sqlx::query(
            "UPDATE channel_seq SET last_seq = 2, last_readable_seq = 0 \
              WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(ws)
        .bind(ch_id)
        .execute(&w.su)
        .await
        .expect("hold last_readable_seq = 0 for defense-in-depth inbox check");
    }

    let (defense_page, defense_calls) = {
        let mut tx = w.su.begin().await.expect("begin inbox defense tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws.to_string())
            .execute(&mut *tx)
            .await
            .unwrap();
        let base: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        let page = list_inbox_in_tx(&mut tx, ws, bob.id, InboxFilter::All, None, 10, true)
            .await
            .expect("list_inbox_in_tx defense-in-depth");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (page, after - base)
    };
    assert!(
        defense_page
            .items
            .iter()
            .any(|item| item.channel.id == dm_other_empty),
        "empty 1:1 DM inbox item must remain visible (positive control)"
    );
    assert!(
        !defense_page
            .items
            .iter()
            .any(|item| item.channel.id == gdm_other_empty),
        "empty other-created group DM inbox item must stay hidden (negative control)"
    );
    assert!(
        (2..=4).contains(&defense_calls),
        "defense-in-depth list_inbox_in_tx may call dm_is_group only on the 2 empty other DMs across items + unread_count (2..=4), got {defense_calls}"
    );
}
