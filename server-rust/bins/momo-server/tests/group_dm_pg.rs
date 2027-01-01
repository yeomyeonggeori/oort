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
//! | `concurrent_agent_admissions_hitting_10_member_cap_seat_one_and_refuse_other_with_409` (#6547 #3, #6585 #1, #6609) | remove `lock_room` in `routes::dm_agents::vote_in_tx` (waiters acquire `membership` write lock before `channel_seq` and hit trigger -> 500) or remove `dm_room_at_member_cap_in_tx` (losing request hits DB trigger -> 500 instead of 409) |
//! | `search_and_unread_badge_skip_dm_is_group_when_last_readable_seq_nonzero` (#6547 #1) | revert `CASE WHEN COALESCE(cs.last_readable_seq, 0) = 0 ... THEN NOT dm_is_group(c)` back to unguarded `dm_is_group(c) AND ...` (`dm_is_group` call count jumps from 0 / 2 to 50+ / 2000+) |
//! | `inbox_read_state_dm_and_channel_lists_skip_dm_is_group_outside_empty_other_dms` (#6585 #2, #6693) | revert `CASE WHEN ... THEN NOT dm_is_group(c)` in `inbox.rs` / `read_state.rs` / `dm.rs` / `channel.rs` (call counts jump across all rooms/items), remove the `JOIN LATERAL (... LIMIT 1)` fence in `inbox.rs` (hash/merge join under `enable_nestloop = off` calls `dm_is_group` on unmatched empty DMs -> RED), or drop the hide guard / `c.kind = 'dm'` projection guard |
//! | `group_dm_rate_limit_windows_replay_zero_cost_and_restart_db_hard_cap` (#5390 D2 ①·④·⑥) | drop `GroupDmCreateLimiter` hourly/daily front-end, drop `check_group_dm_db_window_caps_in_tx` (post-restart DB 1h/24h cap), consume budget on `clientRequestId` replay, or drop `rate_limit.exceeded` audit |
//! | `group_dm_pair_24h_cap_survives_restart_and_leave_while_other_pairs_stay_open` (#5390 D2 ②·⑥) | drop `check_group_dm_pair_cap_in_tx` or filter out departed/archived memberships from the 24h pair count |
//! | `group_dm_pending_admission_rooms_cap_blocks_fourth_and_reopens_when_settled` (#5390 D2 ③·⑥) | drop `check_group_dm_pending_admission_rooms_in_tx` or count rows instead of distinct rooms |
//! | `group_dm_member_write_budgets_enforce_create_and_rename_with_audit_and_zero_writes` (#5390 D2 ⑤·⑥) | remove `.route_layer(member_write(GroupDmCreate))` or `.route_layer(member_write(GroupDmRename))` from `lib.rs` |
//! | `dm_list_orders_by_latest_readable_activity_and_caps_at_500_dropping_501st_oldest` (#5390 `DM_LIST_LIMIT`) | revert `list_direct_messages` `ORDER BY` back to `c.created_at DESC` or drop `LIMIT 500` |
//! | `group_dm_system_lines_and_adr0217_result_lines_push_zero_while_approval_cards_and_approvals_pending_stay_live` (#5390 D12) | remove any kind/event from `GROUP_DM_SILENT_SYSTEM_KINDS`/`DM_AGENT_MEMBERSHIP_SILENT_EVENTS` (that system line pushes > 0 -> RED), widen `dm` filter back to all `system` messages (1:1 agent DM timeout/failure lines drop to 0 -> RED), or widen filter to `approval_request` (cards & `approvalsPending` break -> RED) |
//! | `group_dm_concurrent_distinct_creates_at_cap_boundary_serialize_under_creator_lock` (#5390 D2 ④, #6609) | remove `pg_advisory_xact_lock` in `create_group_dm_in_tx` (both distinct requests commit 201 past cap `n` -> RED) |
//! | `group_dm_forged_lifecycle_system_lines_strip_kind_and_still_push_dm` (#6609) | remove any of the four `GROUP_DM_SILENT_SYSTEM_KINDS` entries from `routes::messages::SERVER_ONLY_PROPS_KINDS` (REST-sent system message keeps `props.kind` and suppresses DM push to 0 -> RED) |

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
    ChannelRestriction, InboxFilter, MessageType, NewMessage, SearchScope, DM_LIST_LIMIT,
};
use momo_push::{judge_targets, unread_badge, PushReason};
use momo_server::auth::FullPersonSession;
use momo_server::config::RateLimitConfig;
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
        Self::boot_with_rate_limit(group_dm_enabled, RateLimitConfig::default()).await
    }

    async fn boot_with_rate_limit(group_dm_enabled: bool, rate_limit: RateLimitConfig) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let state = AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_group_dm_enabled(group_dm_enabled)
        .with_rate_limit(rate_limit);
        let base = serve_state_with_connect_info(state.clone()).await;
        World {
            su,
            app,
            state,
            base,
            http: reqwest::Client::new(),
        }
    }

    /// Simulate a full server process restart: brand-new `AppState` and empty
    /// in-process `RateLimitState` backed by the exact same Postgres database.
    async fn restart_with_rate_limit(
        &self,
        group_dm_enabled: bool,
        rate_limit: RateLimitConfig,
    ) -> World {
        let state = AppState::new(
            self.app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_group_dm_enabled(group_dm_enabled)
        .with_rate_limit(rate_limit);
        let base = serve_state_with_connect_info(state.clone()).await;
        World {
            su: self.su.clone(),
            app: self.app.clone(),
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
        // #7353: team memory rides only for an agent a workspace admin allowed (ADR-0196 증보 불변식 4).
        momo_test_support::grant_agent_team_memory(&self.su, ws, id).await;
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

    async fn call_json_with_retry_after(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<&Value>,
    ) -> (u16, Option<u64>, Value) {
        let mut req = self.http.request(method, self.url(path)).bearer_auth(token);
        if let Some(b) = body {
            req = req
                .header("Content-Type", "application/json")
                .body(serde_json::to_vec(b).expect("encode json"));
        }
        let resp = req.send().await.expect("http call");
        let status = resp.status().as_u16();
        let retry_after = resp
            .headers()
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        let text = resp.text().await.unwrap_or_default();
        let json = if text.is_empty() {
            Value::Null
        } else {
            serde_json::from_str(&text)
                .unwrap_or_else(|e| panic!("non-json response ({status}): {text} ({e})"))
        };
        (status, retry_after, json)
    }

    async fn rate_limit_audit_details(&self, ws: Uuid, actor: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT detail FROM audit_log \
              WHERE workspace_id = $1 \
                AND actor_member_id = $2 \
                AND action = 'rate_limit.exceeded' \
              ORDER BY created_at ASC, id ASC",
        )
        .bind(ws)
        .bind(actor)
        .fetch_all(&self.su)
        .await
        .expect("query rate_limit.exceeded audit rows")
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

    // 0 humans (agents only) -> 400 (NoHumanRecipient); uninvocable agents -> uniform 400
    // (byte-identical), 0 rooms / 0 memberships / 0 approvals (ADR-0221 D2 · D7, #5391).
    let (st_no_human, body_no_human) = w
        .call_json(
            Method::POST,
            &path,
            &creator.token,
            Some(&json!({
                "memberIds": [team_agent, personal_agent],
                "clientRequestId": format!("ag-no-human-{}", Uuid::new_v4().simple()),
            })),
        )
        .await;
    assert_eq!(st_no_human, 400, "0 humans (2 agents): {body_no_human}");

    let mut agent_bodies = BTreeSet::new();
    for (label, ids) in [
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
        "all uninvocable agent rejections must share identical response bytes: {agent_bodies:?}"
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
    momo_test_support::bind_workspace(&mut nconn, ws).await;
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
        Box::pin(async move { mem::serve_candidates(conn, run.id, None, 12, 3000, true).await })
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
        Box::pin(async move {
            mem::serve_candidates(conn, one_to_one_run.id, None, 12, 3000, true).await
        })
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
    // Keep the alias visible so both room shapes exercise the notice delivery gate.
    sqlx::query(
        "UPDATE agent SET classification='team', classification_status='classified', \
                 classification_source='team_registration', classified_at=now() WHERE member_id=$1",
    )
    .bind(personal_agent)
    .execute(&w.su)
    .await
    .unwrap();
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
    // `lock_room`. Record `gate_pid` and the locked `channel_seq` tuple `ctid`
    // so we observe BOTH waiters queued on that exact `channel_seq` lock in
    // `pg_locks` before releasing it — never a fixed sleep or SQL text matching
    // that a sequential execution or a missing `lock_room` could slip past (#6609).
    let mut gate_tx = w.su.begin().await.expect("begin channel_seq gate tx");
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate_tx)
        .await
        .expect("read gate backend pid");
    let (locked, locked_ctid): (Uuid, String) = sqlx::query_as(
        "SELECT channel_id, ctid::text FROM channel_seq \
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
    // `FOR UPDATE` contention (`LockTupleExclusive`), PostgreSQL acquires a
    // heavyweight `tuple` `AccessExclusiveLock` (not `ExclusiveLock`, which is
    // `FOR NO KEY UPDATE`): waiter #1 holds that tuple lock (`granted = true`)
    // and waits on `gate_pid`'s `transactionid`, while waiter #2 waits on
    // waiter #1's tuple lock (`granted = false`, `B -> A -> gate_pid`).
    // Inspect `pg_locks` directly instead of matching SQL text in
    // `pg_stat_activity.query` (#6609 / #6585 Low):
    //   - `RowShareLock` on `public.channel_seq` (table lock of `FOR UPDATE`)
    //   - `AccessExclusiveLock` on the exact `public.channel_seq` tuple `ctid`
    //     (granted on waiter #1, waiting on waiter #2)
    //   - NO `RowExclusiveLock` on `public.membership` (proves both requests
    //     blocked in `lock_room` BEFORE `INSERT INTO membership` / trigger).
    let wait_deadline = std::time::Instant::now() + Duration::from_secs(10);
    let mut waiter_locks: Vec<(i32, bool, bool, bool, String)> = Vec::new();
    let mut finished_early = false;
    loop {
        if req_a.is_finished() || req_b.is_finished() {
            finished_early = true;
            break;
        }
        let locks: Vec<(i32, bool, bool, bool, String)> = sqlx::query_as(
            "WITH RECURSIVE blocked(pid) AS ( \
               SELECT a.pid \
                 FROM pg_stat_activity a \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
                  AND $1 = ANY(pg_blocking_pids(a.pid)) \
               UNION \
               SELECT a.pid \
                 FROM pg_stat_activity a \
                 JOIN blocked b ON b.pid = ANY(pg_blocking_pids(a.pid)) \
                WHERE a.datname = current_database() \
                  AND a.wait_event_type = 'Lock' \
                  AND a.pid <> $1 \
             ) \
             SELECT b.pid, \
                    EXISTS ( \
                      SELECT 1 FROM pg_locks l \
                       WHERE l.pid = b.pid \
                         AND l.locktype = 'relation' \
                         AND l.relation = 'public.channel_seq'::regclass \
                         AND l.mode = 'RowShareLock' \
                         AND l.granted \
                    ) AS holds_channel_seq_row_share, \
                    EXISTS ( \
                      SELECT 1 FROM pg_locks l \
                       WHERE l.pid = b.pid \
                         AND l.locktype = 'tuple' \
                         AND l.relation = 'public.channel_seq'::regclass \
                         AND l.mode = 'AccessExclusiveLock' \
                         AND format('(%s,%s)', l.page, l.tuple) = $2 \
                    ) AS on_channel_seq_tuple, \
                    EXISTS ( \
                      SELECT 1 FROM pg_locks l \
                       WHERE l.pid = b.pid \
                         AND l.locktype = 'relation' \
                         AND l.relation = 'public.membership'::regclass \
                         AND l.mode = 'RowExclusiveLock' \
                         AND l.granted \
                    ) AS holds_membership_write, \
                    COALESCE( \
                      (SELECT string_agg( \
                         format( \
                           '%s:%s:%s:(%s,%s)', \
                           l.locktype, \
                           l.mode, \
                           l.granted, \
                           COALESCE(l.page::text, ''), \
                           COALESCE(l.tuple::text, '') \
                         ), \
                         ',' \
                       ) \
                         FROM pg_locks l \
                        WHERE l.pid = b.pid \
                          AND (l.locktype = 'tuple' \
                               OR l.relation IN ( \
                                 'public.channel_seq'::regclass, \
                                 'public.membership'::regclass \
                               ))), \
                      '' \
                    ) AS lock_diag \
               FROM blocked b",
        )
        .bind(gate_pid)
        .bind(&locked_ctid)
        .fetch_all(&w.su)
        .await
        .expect("read pg_locks for queued lock waiters");
        if locks.len() >= 2 {
            waiter_locks = locks;
            break;
        }
        if std::time::Instant::now() >= wait_deadline {
            waiter_locks = locks;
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
        waiter_locks.len(),
        2,
        "expected both concurrent approval requests to queue on gate_pid={gate_pid} (channel_seq ctid={locked_ctid}) before release, saw {} ({waiter_locks:?}); a=({st_a}, {res_a}), b=({st_b}, {res_b})",
        waiter_locks.len()
    );
    assert!(
        waiter_locks
            .iter()
            .all(|(_, row_share, on_tuple, mem_write, _)| *row_share && *on_tuple && !*mem_write),
        "expected both queued waiters to wait on public.channel_seq lock (ctid={locked_ctid}) in lock_room before any membership write: {waiter_locks:?}; a=({st_a}, {res_a}), b=({st_b}, {res_b})"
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

    // Negative controls:
    // (a) Seeding 500 empty group DMs + an empty 1:1 DM in a separate workspace
    //     and refreshing table statistics must not raise `dm_is_group` calls in
    //     `ws` (workspace predicate + room-level MATERIALIZED CTE fence hold
    //     regardless of rows outside `ws`).
    let other_ws = w.workspace("gdm-short-circuit-other-ws").await;
    let other_alice = w.human(other_ws, "member", "타공간일").await;
    let other_bob = w.human(other_ws, "member", "타공간이").await;
    let other_carol = w.human(other_ws, "member", "타공간삼").await;
    let other_room_ids: Vec<Uuid> = (0..500).map(|_| Uuid::new_v4()).collect();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         SELECT id, $1, 'dm'::channel_kind, 'group:' || id::text, $2 \
           FROM unnest($3::uuid[]) AS u(id)",
    )
    .bind(other_ws)
    .bind(other_alice.id)
    .bind(&other_room_ids)
    .execute(&w.su)
    .await
    .expect("seed other-workspace empty group DMs");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         SELECT id, $1, 0, 0 FROM unnest($2::uuid[]) AS u(id)",
    )
    .bind(other_ws)
    .bind(&other_room_ids)
    .execute(&w.su)
    .await
    .expect("seed other-workspace channel_seq rows");
    for member_id in [other_alice.id, other_bob.id, other_carol.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             SELECT $1, id, $2, 'member'::membership_role FROM unnest($3::uuid[]) AS u(id)",
        )
        .bind(other_ws)
        .bind(member_id)
        .bind(&other_room_ids)
        .execute(&w.su)
        .await
        .expect("seed other-workspace memberships");
    }
    let other_empty_1to1 = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
         VALUES ($1, $2, 'dm', $3, $4)",
    )
    .bind(other_empty_1to1)
    .bind(other_ws)
    .bind(format!("other-empty-1to1-{}", other_empty_1to1.simple()))
    .bind(other_alice.id)
    .execute(&w.su)
    .await
    .expect("seed other-workspace empty 1:1 DM");
    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
         VALUES ($1, $2, 1, 0)",
    )
    .bind(other_empty_1to1)
    .bind(other_ws)
    .execute(&w.su)
    .await
    .expect("seed other-workspace empty 1:1 seq");
    for member_id in [other_alice.id, other_bob.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(other_ws)
        .bind(other_empty_1to1)
        .bind(member_id)
        .execute(&w.su)
        .await
        .expect("seed other-workspace empty 1:1 membership");
    }
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         VALUES ($1, $2, 1, 1765000019001, 0, $3, 'system'::message_type, '비용표본6547-타공간빈일대일')",
    )
    .bind(other_ws)
    .bind(other_empty_1to1)
    .bind(other_alice.id)
    .execute(&w.su)
    .await
    .expect("seed other-workspace empty 1:1 system line");

    sqlx::query(
        "ANALYZE message, channel, channel_seq, membership, member, read_state, workspace_membership",
    )
    .execute(&w.su)
    .await
    .expect("re-analyze tables after other-workspace seed");

    let (readable_after_other_ws, readable_calls_after_other_ws) =
        measure_search(bob.id, "읽을글전용6547".to_string(), 50).await;
    assert_eq!(readable_after_other_ws.hits.len(), 50);
    assert!(
        readable_calls_after_other_ws <= 2,
        "other-workspace empty DMs must not increase dm_is_group calls during search, got {readable_calls_after_other_ws}"
    );
    assert_eq!(
        readable_calls_after_other_ws, readable_search_calls,
        "search dm_is_group call count must stay identical after seeding empty DMs in another workspace"
    );

    let (mixed_after_other_ws, mixed_calls_after_other_ws) =
        measure_search(bob.id, "비용표본6547".to_string(), 20).await;
    assert_eq!(mixed_after_other_ws.hits.len(), 20);
    assert!(
        mixed_calls_after_other_ws <= 2,
        "other-workspace empty DMs must not increase dm_is_group calls during mixed search, got {mixed_calls_after_other_ws}"
    );
    assert_eq!(
        mixed_calls_after_other_ws, mixed_search_calls,
        "mixed search dm_is_group call count must stay identical after seeding empty DMs in another workspace"
    );

    let (bob_badge_after_other_ws, bob_badge_calls_after_other_ws) = measure_badge(bob.id).await;
    assert_eq!(bob_badge_after_other_ws, 2054);
    assert_eq!(
        bob_badge_calls_after_other_ws, bob_badge_calls,
        "unread_badge dm_is_group call count must stay identical after seeding empty DMs in another workspace"
    );

    // (b) Additional system lines inside an already-empty other-created group DM
    //     (`last_readable_seq = 0`) must still evaluate `dm_is_group` at most once
    //     per room, never once per message row.
    sqlx::query(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
         SELECT $1, $2, g, 1765000020000 + g, 0, $3, 'system'::message_type, \
                '비용표본6547-추가시스템줄-' || g::text \
           FROM generate_series(3, 5) AS g",
    )
    .bind(ws)
    .bind(gdm_other_empty)
    .bind(alice.id)
    .execute(&w.su)
    .await
    .expect("seed extra system lines in empty group DM");
    sqlx::query("UPDATE channel_seq SET last_seq = 5 WHERE workspace_id = $1 AND channel_id = $2")
        .bind(ws)
        .bind(gdm_other_empty)
        .execute(&w.su)
        .await
        .expect("sync gdm_other_empty last_seq keeping last_readable_seq = 0");
    sqlx::query("ANALYZE message, channel_seq")
        .execute(&w.su)
        .await
        .expect("re-analyze after extra system lines");

    let (readable_after_extra_sys, readable_calls_after_extra_sys) =
        measure_search(bob.id, "읽을글전용6547".to_string(), 50).await;
    assert_eq!(readable_after_extra_sys.hits.len(), 50);
    assert!(
        readable_calls_after_extra_sys <= 2,
        "extra system lines in an empty group DM must not multiply dm_is_group calls beyond 2 rooms, got {readable_calls_after_extra_sys}"
    );
    assert_eq!(
        readable_calls_after_extra_sys, readable_search_calls,
        "search dm_is_group call count must stay per-room even with 5 system lines in gdm_other_empty"
    );
    let (st_extra_hidden, bob_extra_hidden) = w
        .search_messages(ws, &bob.token, "비용표본6547-추가시스템줄-5", None)
        .await;
    assert_eq!(st_extra_hidden, 200, "{bob_extra_hidden}");
    assert_eq!(bob_extra_hidden["hits"].as_array().unwrap().len(), 0);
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

    // 8. Noise workspace with 5 empty other-created group DMs (#6693): ensures
    //    cross-workspace empty DMs are present in `channel`/`channel_seq` even
    //    when this test runs standalone (matching full-suite DB state).
    let ws_noise = w.workspace("gdm-lists-noise").await;
    let noise_creator = w.human(ws_noise, "member", "다른공간만든이").await;
    for _ in 0..5 {
        let ch_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by) \
             VALUES ($1, $2, 'dm', $3, $4)",
        )
        .bind(ch_id)
        .bind(ws_noise)
        .bind(format!("group:{ch_id}"))
        .bind(noise_creator.id)
        .execute(&w.su)
        .await
        .expect("seed noise workspace empty group DM");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq, last_readable_seq) \
             VALUES ($1, $2, 1, 0)",
        )
        .bind(ch_id)
        .bind(ws_noise)
        .execute(&w.su)
        .await
        .expect("seed noise workspace channel_seq");
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             VALUES ($1, $2, $3, 'member')",
        )
        .bind(ws_noise)
        .bind(ch_id)
        .bind(noise_creator.id)
        .execute(&w.su)
        .await
        .expect("seed noise workspace membership");
    }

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

    // #6693 join-order-invariance contract: with `enable_nestloop = off`, an
    // unfenced `JOIN channel c LEFT JOIN channel_seq cs` plans `(c LEFT JOIN cs)`
    // ahead of `inbox_item i` via hash/merge join and calls `dm_is_group(c)` on
    // `dm_other_empty` / `gdm_other_empty` (and noise-workspace DMs if workspace
    // pins are missing). With the `JOIN LATERAL (... LIMIT 1)` fence, both
    // production queries still make 0 calls and return identical results.
    let (bob_inbox_hash_page, bob_inbox_hash_calls) = {
        let mut tx = w.su.begin().await.expect("begin inbox hash-join tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL enable_nestloop = off")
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
            .expect("list_inbox_in_tx under enable_nestloop = off");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (page, after - base)
    };
    assert_eq!(
        bob_inbox_hash_calls, 0,
        "list_inbox_in_tx under enable_nestloop = off must still call dm_is_group 0 times, got {bob_inbox_hash_calls}"
    );
    assert_eq!(
        bob_inbox_hash_page, bob_inbox_page,
        "list_inbox_in_tx result (order, items, cursor, unread_count) must stay identical under alternate join order"
    );

    let (bob_inbox_unread_hash, bob_inbox_unread_hash_calls) = {
        let mut tx = w.su.begin().await.expect("begin inbox unread hash-join tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL enable_nestloop = off")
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
            .expect("inbox_unread_count_in_tx under enable_nestloop = off");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (count, after - base)
    };
    assert_eq!(bob_inbox_unread_hash, bob_inbox_unread);
    assert_eq!(
        bob_inbox_unread_hash_calls, 0,
        "inbox_unread_count_in_tx under enable_nestloop = off must still call dm_is_group 0 times, got {bob_inbox_unread_hash_calls}"
    );

    // Parity check under the real runtime NOBYPASSRLS role (`momo_app`).
    let bob_app_inbox_page = with_tenant_tx(&w.app, ws, move |conn| {
        let bob_id = bob.id;
        Box::pin(async move {
            list_inbox_in_tx(conn, ws, bob_id, InboxFilter::All, None, 50, true).await
        })
    })
    .await
    .expect("list_inbox_in_tx as momo_app");
    assert_eq!(
        bob_app_inbox_page, bob_inbox_page,
        "list_inbox_in_tx under momo_app RLS must match superuser page"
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

    let measure_sql_calls_opts = |sql: String, disable_nestloop: bool| {
        let su = w.su.clone();
        async move {
            let mut tx = su.begin().await.expect("begin baseline compare tx");
            sqlx::query("SET LOCAL track_functions = 'all'")
                .execute(&mut *tx)
                .await
                .unwrap();
            if disable_nestloop {
                sqlx::query("SET LOCAL enable_nestloop = off")
                    .execute(&mut *tx)
                    .await
                    .unwrap();
            }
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
    let measure_sql_calls = |sql: String| measure_sql_calls_opts(sql, false);

    let inbox_sql_unfenced = |pred: &str| {
        format!(
            "EXPLAIN (ANALYZE, BUFFERS) \
             SELECT count(*) FROM ( \
               SELECT 1 FROM inbox_item i \
                 JOIN membership ms ON ms.workspace_id = i.workspace_id \
                  AND ms.channel_id = i.channel_id \
                  AND ms.member_id = i.member_id AND ms.left_at IS NULL \
                 JOIN channel c ON c.workspace_id = i.workspace_id AND c.id = i.channel_id \
                 LEFT JOIN channel_seq cs ON cs.workspace_id = c.workspace_id AND cs.channel_id = c.id \
                 JOIN message m ON m.workspace_id = i.workspace_id AND m.id = i.message_id \
                WHERE i.workspace_id = $1 AND i.member_id = $2 \
                  AND {pred} \
                  AND i.read_at IS NULL \
                LIMIT 1001 \
             ) capped"
        )
    };
    let inbox_sql_fenced = |pred: &str| {
        format!(
            "EXPLAIN (ANALYZE, BUFFERS) \
             SELECT count(*) FROM ( \
               SELECT 1 FROM inbox_item i \
                 JOIN membership ms ON ms.workspace_id = i.workspace_id \
                  AND ms.channel_id = i.channel_id \
                  AND ms.member_id = i.member_id AND ms.left_at IS NULL \
                 JOIN LATERAL ( \
                   SELECT c.id FROM channel c \
                     LEFT JOIN channel_seq cs ON cs.workspace_id = $1 AND cs.channel_id = c.id \
                    WHERE c.id = i.channel_id AND c.id = ms.channel_id AND c.workspace_id = $1 \
                      AND {pred} \
                    LIMIT 1 \
                 ) c ON TRUE \
                 JOIN message m ON m.workspace_id = i.workspace_id AND m.id = i.message_id \
                WHERE i.workspace_id = $1 AND i.member_id = $2 \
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

    let (inbox_plan_before, inbox_calls_before) =
        measure_sql_calls(inbox_sql_unfenced(OLD_PRED)).await;
    let (inbox_plan_after, inbox_calls_after) = measure_sql_calls(inbox_sql_fenced(NEW_PRED)).await;
    let (inbox_plan_unfenced_hash, inbox_calls_unfenced_hash) =
        measure_sql_calls_opts(inbox_sql_unfenced(NEW_PRED), true).await;
    let (inbox_plan_fenced_hash, inbox_calls_fenced_hash) =
        measure_sql_calls_opts(inbox_sql_fenced(NEW_PRED), true).await;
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
         === #6693 INBOX FENCED AFTER (dm_is_group calls = {inbox_calls_after}) ===\n{inbox_plan_after}\n\
         === #6693 INBOX UNFENCED HASH-JOIN (dm_is_group calls = {inbox_calls_unfenced_hash}) ===\n{inbox_plan_unfenced_hash}\n\
         === #6693 INBOX FENCED HASH-JOIN (dm_is_group calls = {inbox_calls_fenced_hash}) ===\n{inbox_plan_fenced_hash}\n\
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
        inbox_calls_unfenced_hash >= 2,
        "without the LATERAL (... LIMIT 1) fence, hash/merge join evaluates dm_is_group on the 2 unmatched empty other DMs (>= 2), got {inbox_calls_unfenced_hash}"
    );
    assert_eq!(
        inbox_calls_fenced_hash, 0,
        "fenced inbox query must stay at 0 dm_is_group calls even with enable_nestloop = off, got {inbox_calls_fenced_hash}"
    );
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

    let (defense_hash_page, defense_hash_calls) = {
        let mut tx =
            w.su.begin()
                .await
                .expect("begin inbox defense hash-join tx");
        sqlx::query("SET LOCAL track_functions = 'all'")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("SET LOCAL enable_nestloop = off")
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
            .expect("list_inbox_in_tx defense-in-depth under enable_nestloop = off");
        let after: i64 = sqlx::query_scalar(DM_IS_GROUP_XACT_CALLS)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
        tx.rollback().await.unwrap();
        (page, after - base)
    };
    assert_eq!(
        defense_hash_page, defense_page,
        "defense-in-depth inbox page must match under enable_nestloop = off"
    );
    assert!(
        (2..=4).contains(&defense_hash_calls),
        "defense-in-depth list_inbox_in_tx under enable_nestloop = off must stay within 2..=4 calls, got {defense_hash_calls}"
    );
}

// ===========================================================================
// #5390 (서버-1b) / ADR-0221 D2 속도 제한 · D12 푸시 필터 · DM_LIST_LIMIT
// ===========================================================================

// ---------------------------------------------------------------------------
// 21. #5390 — hourly/daily windows, replay zero cost, restart DB hard cap
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_rate_limit_windows_replay_zero_cost_and_restart_db_hard_cap() {
    let _guard = test_lock().await;
    let cfg_hourly = RateLimitConfig {
        group_dm_create_per_member_limit: 50,
        group_dm_create_per_hour_limit: 2,
        group_dm_create_per_day_limit: 5,
        group_dm_create_pair_per_day_limit: 50,
        group_dm_max_pending_admission_rooms: 50,
        ..RateLimitConfig::default()
    };
    let w1 = World::boot_with_rate_limit(true, cfg_hourly).await;
    let ws = w1.workspace("gdm-rl-hour").await;
    let ws_other = w1.workspace("gdm-rl-other").await;

    let alice = w1.human(ws, "member", "앨리스").await;
    let bob = w1.human(ws, "member", "밥").await;
    let carol = w1.human(ws, "member", "캐롤").await;
    let dave = w1.human(ws, "member", "데이브").await;
    let other_a = w1.human(ws_other, "member", "타공간A").await;
    let other_b = w1.human(ws_other, "member", "타공간B").await;
    let other_c = w1.human(ws_other, "member", "타공간C").await;

    let path = format!("/v1/workspaces/{ws}/dms/groups");

    // 1st room created (hourly 1/2).
    let req1 = json!({
        "memberIds": [bob.id, carol.id],
        "name": "방1",
        "clientRequestId": "rl-req-1",
    });
    let (st1, r1) = w1
        .call_json(Method::POST, &path, &alice.token, Some(&req1))
        .await;
    assert_eq!(st1, 201, "{r1}");
    let ch1 = uuid_field(&r1, "/channel/id");

    // Retrying req-1 three times must return 200 created=false and consume ZERO hourly budget.
    for i in 0..3 {
        let (st_re, re) = w1
            .call_json(Method::POST, &path, &alice.token, Some(&req1))
            .await;
        assert_eq!(st_re, 200, "replay {i} must stay 200: {re}");
        assert_eq!(re["created"], json!(false));
        assert_eq!(uuid_field(&re, "/channel/id"), ch1);
    }
    assert_eq!(w1.dm_count(ws).await, 1);

    // 2nd distinct room succeeds (proving the 3 replays consumed 0 of the 2/hour cap).
    let req2 = json!({
        "memberIds": [bob.id, dave.id],
        "name": "방2",
        "clientRequestId": "rl-req-2",
    });
    let (st2, r2) = w1
        .call_json(Method::POST, &path, &alice.token, Some(&req2))
        .await;
    assert_eq!(st2, 201, "{r2}");
    let ch2 = uuid_field(&r2, "/channel/id");
    assert_eq!(w1.dm_count(ws).await, 2);

    // Even AT the 2/2 hourly cap, replaying req-2 STILL answers 200 created=false!
    let (st_re2, re2) = w1
        .call_json(Method::POST, &path, &alice.token, Some(&req2))
        .await;
    assert_eq!(st_re2, 200, "replay at cap must still return 200: {re2}");
    assert_eq!(re2["created"], json!(false));
    assert_eq!(uuid_field(&re2, "/channel/id"), ch2);

    // 3rd distinct room hits the in-process hourly front-end -> 429 + Retry-After + audit row + 0 writes.
    let (st3, retry3, b3) = w1
        .call_json_with_retry_after(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [carol.id, dave.id],
                "clientRequestId": "rl-req-3",
            })),
        )
        .await;
    assert_eq!(st3, 429, "3rd room must be 429: {b3}");
    assert_eq!(b3, json!({"error": {"message": "rate limit exceeded"}}));
    let retry3 = retry3.expect("429 must carry Retry-After");
    assert!((1..=3600).contains(&retry3), "hourly Retry-After={retry3}");
    assert_eq!(w1.dm_count(ws).await, 2, "429 must create 0 rooms");
    assert_eq!(w1.approval_count(ws).await, 0);

    let audits_before_restart = w1.rate_limit_audit_details(ws, alice.id).await;
    assert_eq!(
        audits_before_restart.len(),
        1,
        "hourly 429 must write 1 rate_limit.exceeded audit row: {audits_before_restart:?}"
    );
    assert_eq!(
        audits_before_restart[0],
        json!({
            "schema": "oort.rate_limit.exceeded.v1",
            "scope": "member",
            "surface": "group_dm_create_hourly",
            "kind": "human",
            "limit": 2,
            "window_seconds": 3600,
        }),
        "hourly audit row must prove in-process hourly front-end fired without leaking recipient ids"
    );

    // Positive controls: another creator in the same workspace and another workspace stay open.
    let (st_bob, bob_body) = w1
        .call_json(
            Method::POST,
            &path,
            &bob.token,
            Some(&json!({
                "memberIds": [carol.id, dave.id],
                "clientRequestId": "bob-ok-1",
            })),
        )
        .await;
    assert_eq!(
        st_bob, 201,
        "bob must not be blocked by alice's cap: {bob_body}"
    );
    let (st_other, other_body) = w1
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws_other}/dms/groups"),
            &other_a.token,
            Some(&json!({
                "memberIds": [other_b.id, other_c.id],
                "clientRequestId": "other-ws-ok-1",
            })),
        )
        .await;
    assert_eq!(
        st_other, 201,
        "other workspace must stay open: {other_body}"
    );

    // SIMULATED RESTART: brand-new AppState / empty RateLimitState against the SAME Postgres DB!
    let w2 = w1.restart_with_rate_limit(true, cfg_hourly).await;
    let dms_before_restart_call = w2.dm_count(ws).await;

    // Replay of req-2 STILL returns 200 after restart.
    let (st_re_after, re_after) = w2
        .call_json(Method::POST, &path, &alice.token, Some(&req2))
        .await;
    assert_eq!(st_re_after, 200, "replay after restart: {re_after}");
    assert_eq!(re_after["created"], json!(false));

    // New room after restart: in-process limiter is empty (0/2), so ONLY the DB 1-hour hard cap
    // stops it -> 429 + Retry-After + group_dm_create_db_hourly audit row + 0 new rooms.
    let (st_db_hour, retry_db_hour, b_db_hour) = w2
        .call_json_with_retry_after(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [carol.id, dave.id],
                "clientRequestId": "rl-req-after-restart",
            })),
        )
        .await;
    assert_eq!(
        st_db_hour, 429,
        "DB 1-hour hard cap must refuse after restart: {b_db_hour}"
    );
    let retry_db_hour = retry_db_hour.expect("DB hard cap 429 must carry Retry-After");
    assert!((1..=3600).contains(&retry_db_hour));
    assert_eq!(w2.dm_count(ws).await, dms_before_restart_call);

    let audits_after_restart = w2.rate_limit_audit_details(ws, alice.id).await;
    assert!(
        audits_after_restart
            .iter()
            .any(|d| d["surface"] == json!("group_dm_create_db_hourly")),
        "post-restart 429 must record surface=group_dm_create_db_hourly: {audits_after_restart:?}"
    );

    // Daily DB backstop after restart: backdate alice's 2 rooms by 2 hours (outside 1h, inside 24h)
    // and restart with hourly=5, daily=2 -> DB 24h backstop refuses with group_dm_create_db_daily.
    sqlx::query(
        "UPDATE channel SET created_at = now() - interval '2 hours' \
          WHERE workspace_id = $1 AND created_by = $2 AND client_request_id IS NOT NULL",
    )
    .bind(ws)
    .bind(alice.id)
    .execute(&w2.su)
    .await
    .expect("backdate alice rooms by 2 hours");

    let cfg_daily = RateLimitConfig {
        group_dm_create_per_member_limit: 50,
        group_dm_create_per_hour_limit: 5,
        group_dm_create_per_day_limit: 2,
        group_dm_create_pair_per_day_limit: 50,
        group_dm_max_pending_admission_rooms: 50,
        ..RateLimitConfig::default()
    };
    let w3 = w2.restart_with_rate_limit(true, cfg_daily).await;
    let (st_db_day, retry_db_day, b_db_day) = w3
        .call_json_with_retry_after(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [carol.id, dave.id],
                "clientRequestId": "rl-req-db-daily",
            })),
        )
        .await;
    assert_eq!(
        st_db_day, 429,
        "DB 24h backstop must refuse >1h-old rooms after restart: {b_db_day}"
    );
    let retry_db_day = retry_db_day.expect("daily Retry-After");
    assert!((1..=86_400).contains(&retry_db_day));
    let audits_db_day = w3.rate_limit_audit_details(ws, alice.id).await;
    assert!(
        audits_db_day
            .iter()
            .any(|d| d["surface"] == json!("group_dm_create_db_daily")),
        "expected group_dm_create_db_daily audit row: {audits_db_day:?}"
    );

    // In-process daily front-end (hourly=5, daily=2) on fresh creator dave:
    for i in 1..=2 {
        let (st, body) = w3
            .call_json(
                Method::POST,
                &path,
                &dave.token,
                Some(&json!({
                    "memberIds": [bob.id, carol.id],
                    "clientRequestId": format!("dave-day-{i}"),
                })),
            )
            .await;
        assert_eq!(st, 201, "dave room {i}: {body}");
    }
    let (st_dave_day, retry_dave_day, b_dave_day) = w3
        .call_json_with_retry_after(
            Method::POST,
            &path,
            &dave.token,
            Some(&json!({
                "memberIds": [alice.id, carol.id],
                "clientRequestId": "dave-day-3",
            })),
        )
        .await;
    assert_eq!(
        st_dave_day, 429,
        "dave 3rd room must hit daily cap: {b_dave_day}"
    );
    assert!((1..=86_400).contains(&retry_dave_day.expect("Retry-After")));
    let dave_audits = w3.rate_limit_audit_details(ws, dave.id).await;
    assert!(
        dave_audits
            .iter()
            .any(|d| d["surface"] == json!("group_dm_create_daily")),
        "expected in-process group_dm_create_daily audit row: {dave_audits:?}"
    );
}

// ---------------------------------------------------------------------------
// 22. #5390 — 24h (creator, recipient) pair cap
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_pair_24h_cap_survives_restart_and_leave_while_other_pairs_stay_open() {
    let _guard = test_lock().await;
    let cfg = RateLimitConfig {
        group_dm_create_per_member_limit: 50,
        group_dm_create_per_hour_limit: 20,
        group_dm_create_per_day_limit: 60,
        group_dm_create_pair_per_day_limit: 2,
        group_dm_max_pending_admission_rooms: 50,
        ..RateLimitConfig::default()
    };
    let w1 = World::boot_with_rate_limit(true, cfg).await;
    let ws = w1.workspace("gdm-rl-pair").await;
    let alice = w1.human(ws, "member", "앨리스").await;
    let bob = w1.human(ws, "member", "밥").await;
    let carol = w1.human(ws, "member", "캐롤").await;
    let dave = w1.human(ws, "member", "데이브").await;
    let eve = w1.human(ws, "member", "이브").await;
    let path = format!("/v1/workspaces/{ws}/dms/groups");

    // Alice creates 2 rooms including Bob (with different third recipients).
    let (st1, r1) = w1
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "pair-1"})),
        )
        .await;
    assert_eq!(st1, 201, "{r1}");
    let ch1 = uuid_field(&r1, "/channel/id");

    let (st2, r2) = w1
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, dave.id], "clientRequestId": "pair-2"})),
        )
        .await;
    assert_eq!(st2, 201, "{r2}");
    let ch2 = uuid_field(&r2, "/channel/id");

    // Bob leaves both rooms and ch1 is archived; restart server to clear memory limiters.
    sqlx::query(
        "UPDATE membership SET left_at = now() WHERE channel_id IN ($1, $2) AND member_id = $3",
    )
    .bind(ch1)
    .bind(ch2)
    .bind(bob.id)
    .execute(&w1.su)
    .await
    .expect("bob leaves both rooms");
    sqlx::query("UPDATE channel SET archived_at = now() WHERE id = $1")
        .bind(ch1)
        .execute(&w1.su)
        .await
        .expect("archive ch1");

    let w2 = w1.restart_with_rate_limit(true, cfg).await;
    let dms_before = w2.dm_count(ws).await;

    // 3rd room by Alice including Bob -> 429 (pair cap = 2, even after leave/archive/restart).
    let (st3, retry3, b3) = w2
        .call_json_with_retry_after(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, eve.id], "clientRequestId": "pair-3-blocked"})),
        )
        .await;
    assert_eq!(st3, 429, "pair cap must block 3rd room with bob: {b3}");
    assert_eq!(b3, json!({"error": {"message": "rate limit exceeded"}}));
    assert!((1..=86_400).contains(&retry3.expect("pair Retry-After")));
    assert_eq!(w2.dm_count(ws).await, dms_before);

    let audits = w2.rate_limit_audit_details(ws, alice.id).await;
    assert_eq!(audits.len(), 1, "expected 1 pair-cap audit row: {audits:?}");
    assert_eq!(
        audits[0],
        json!({
            "schema": "oort.rate_limit.exceeded.v1",
            "scope": "member",
            "surface": "group_dm_create_pair_daily",
            "kind": "human",
            "limit": 2,
            "window_seconds": 86_400,
        })
    );
    assert!(
        !audits[0].to_string().contains(&bob.id.to_string()),
        "pair-cap audit detail must not record recipient id: {:?}",
        audits[0]
    );

    // Positive control 1: Alice creating a room WITHOUT Bob ([carol, dave]) succeeds.
    let (st_no_bob, r_no_bob) = w2
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [carol.id, dave.id], "clientRequestId": "pair-other-ok"})),
        )
        .await;
    assert_eq!(
        st_no_bob, 201,
        "other recipients must stay open: {r_no_bob}"
    );

    // Positive control 2: Bob creating a room WITH Alice ([alice, eve]) succeeds (creator is Bob).
    let (st_bob, r_bob) = w2
        .call_json(
            Method::POST,
            &path,
            &bob.token,
            Some(&json!({"memberIds": [alice.id, eve.id], "clientRequestId": "pair-reverse-ok"})),
        )
        .await;
    assert_eq!(st_bob, 201, "bob as creator has own pair budget: {r_bob}");

    // Positive control 3: once Alice's 2 earlier rooms with Bob age past 24h, Alice+Bob reopens.
    sqlx::query("UPDATE channel SET created_at = now() - interval '25 hours' WHERE id IN ($1, $2)")
        .bind(ch1)
        .bind(ch2)
        .execute(&w2.su)
        .await
        .expect("age out ch1 and ch2 past 24h");
    let (st_aged, r_aged) = w2
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, eve.id], "clientRequestId": "pair-after-24h"})),
        )
        .await;
    assert_eq!(st_aged, 201, "aged-out pair must reopen: {r_aged}");
}

// ---------------------------------------------------------------------------
// 23. #5390 — concurrent rooms with pending agent admission requests cap
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_pending_admission_rooms_cap_blocks_fourth_and_reopens_when_settled() {
    let _guard = test_lock().await;
    let cfg = RateLimitConfig {
        group_dm_create_per_member_limit: 50,
        group_dm_create_per_hour_limit: 20,
        group_dm_create_per_day_limit: 60,
        group_dm_create_pair_per_day_limit: 50,
        group_dm_max_pending_admission_rooms: 2,
        ..RateLimitConfig::default()
    };
    let w = World::boot_with_rate_limit(true, cfg).await;
    let ws = w.workspace("gdm-rl-pending").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let agent1 = w
        .seed_agent(ws, alice.id, "대기봇1", "workspace", false, false)
        .await;
    let agent2 = w
        .seed_agent(ws, alice.id, "대기봇2", "workspace", false, false)
        .await;
    let h1 = w.agent_handle(agent1).await;
    let h2 = w.agent_handle(agent2).await;

    let path = format!("/v1/workspaces/{ws}/dms/groups");
    let create_room = |tok: String, members: Vec<Uuid>, agents: Vec<Uuid>, req_id: String| {
        let http = w.http.clone();
        let url = w.url(&path);
        async move {
            let resp = http
                .post(&url)
                .bearer_auth(&tok)
                .json(
                    &json!({"memberIds": ([members, agents].concat()), "clientRequestId": req_id}),
                )
                .send()
                .await
                .expect("create");
            let st = resp.status().as_u16();
            let v: Value = resp.json().await.expect("json");
            assert_eq!(st, 201, "{v}");
            uuid_field(&v, "/channel/id")
        }
    };

    // ADR-0217 증보 2 (#8126): a call by `@` in a room that is there waits a day and does not count, or three of them would
    // keep Alice from making any group for that day. Three rooms > cap 2, and she still creates.
    for n in 0..3 {
        let called = create_room(
            alice.token.clone(),
            vec![bob.id, carol.id],
            vec![],
            format!("pend-called-{n}"),
        )
        .await;
        for handle in [&h1, &h2] {
            let (st, body) = w
                .call_json(
                    Method::POST,
                    &format!("/v1/workspaces/{ws}/channels/{called}/messages"),
                    &alice.token,
                    Some(
                        &json!({"body": format!("@{handle} 와줘"), "clientMsgId": Uuid::new_v4()}),
                    ),
                )
                .await;
            assert_eq!(st, 201, "{body}");
        }
    }
    let waiting: i64 = sqlx::query_scalar(
        "SELECT count(DISTINCT channel_id) FROM approval WHERE workspace_id = $1 AND status = 'pending'",
    )
    .bind(ws)
    .fetch_one(&w.su)
    .await
    .expect("rooms with a waiting call");
    assert_eq!(waiting, 3, "the calls do wait");

    // TWO agents chosen with the SAME room (ch1) -> counts as 1 room!
    create_room(
        alice.token.clone(),
        vec![bob.id, carol.id],
        vec![agent1, agent2],
        "pend-r1".into(),
    )
    .await;
    // ONE by Bob in ch3 -> must NOT count against Alice!
    create_room(
        bob.token.clone(),
        vec![alice.id, carol.id],
        vec![agent1],
        "pend-r3".into(),
    )
    .await;

    // Alice has only 1 pending room (ch1 < 2) -> creating a new group DM still succeeds!
    let (st_ok1, ok1) = w
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "pend-under-cap"})),
        )
        .await;
    assert_eq!(
        st_ok1, 201,
        "1 pending room (2 agents) must stay under cap 2: {ok1}"
    );

    // Now Alice makes ch2 with an agent -> 2 distinct pending rooms (== cap 2).
    let ch2 = create_room(
        alice.token.clone(),
        vec![bob.id, carol.id],
        vec![agent1],
        "pend-r2".into(),
    )
    .await;

    let dms_before = w.dm_count(ws).await;
    let (st_blocked, retry, b_blocked) = w
        .call_json_with_retry_after(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "pend-at-cap"})),
        )
        .await;
    assert_eq!(
        st_blocked, 429,
        "2 pending rooms must block new group DM creation: {b_blocked}"
    );
    assert_eq!(
        b_blocked,
        json!({"error": {"message": "rate limit exceeded"}})
    );
    assert!(retry.expect("Retry-After") >= 1);
    assert_eq!(w.dm_count(ws).await, dms_before);

    let audits = w.rate_limit_audit_details(ws, alice.id).await;
    assert_eq!(
        audits.len(),
        1,
        "expected 1 pending-rooms audit row: {audits:?}"
    );
    assert_eq!(
        audits[0],
        json!({
            "schema": "oort.rate_limit.exceeded.v1",
            "scope": "member",
            "surface": "group_dm_create_pending_rooms",
            "kind": "human",
            "limit": 2,
            "window_seconds": 0,
        })
    );

    // Positive control 1: Bob has only 1 pending room (ch3 < 2) -> Bob can still create.
    let (st_bob_ok, bob_ok) = w
        .call_json(
            Method::POST,
            &path,
            &bob.token,
            Some(&json!({"memberIds": [alice.id, carol.id], "clientRequestId": "pend-bob-ok"})),
        )
        .await;
    assert_eq!(st_bob_ok, 201, "bob has 1 pending room < 2: {bob_ok}");

    // Positive control 2: Bob rejects ch2's card -> Alice drops to 1 pending room -> reopens!
    let ch2_bob_card: Uuid = sqlx::query_scalar(
        "SELECT id FROM approval \
          WHERE workspace_id = $1 AND channel_id = $2 \
            AND payload->'action'->'pins'->>'target' = $3 AND status = 'pending'",
    )
    .bind(ws)
    .bind(ch2)
    .bind(bob.id.to_string())
    .fetch_one(&w.su)
    .await
    .expect("bob pending card in ch2");
    let (st_rej, rej) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/approvals/{ch2_bob_card}/decision"),
            &bob.token,
            Some(&json!({
                "approvalId": ch2_bob_card,
                "approve": false,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(st_rej, 200, "reject ch2 card: {rej}");

    let (st_reopen, reopen) = w
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "pend-reopened"})),
        )
        .await;
    assert_eq!(
        st_reopen, 201,
        "settling ch2 pending admission must reopen alice creation: {reopen}"
    );
}

// ---------------------------------------------------------------------------
// 24. #5390 — per-member write budgets on create & rename + 429 audit
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_member_write_budgets_enforce_create_and_rename_with_audit_and_zero_writes() {
    let _guard = test_lock().await;
    let cfg = RateLimitConfig {
        window_seconds: 60,
        group_dm_create_per_member_limit: 2,
        group_dm_rename_per_member_limit: 2,
        group_dm_create_per_hour_limit: 50,
        group_dm_create_per_day_limit: 50,
        group_dm_create_pair_per_day_limit: 50,
        group_dm_max_pending_admission_rooms: 50,
        ..RateLimitConfig::default()
    };
    let w = World::boot_with_rate_limit(true, cfg).await;
    let ws = w.workspace("gdm-rl-mw").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    let create_path = format!("/v1/workspaces/{ws}/dms/groups");
    let (st1, r1) = w
        .call_json(
            Method::POST,
            &create_path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "mw-c1"})),
        )
        .await;
    assert_eq!(st1, 201, "{r1}");
    let ch1 = uuid_field(&r1, "/channel/id");

    let (st2, r2) = w
        .call_json(
            Method::POST,
            &create_path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "mw-c2"})),
        )
        .await;
    assert_eq!(st2, 201, "{r2}");

    // 3rd & 4th creates hit MemberWrite::GroupDmCreate -> 429 + Retry-After + 1 audit row + 0 new rooms.
    let (st3, retry3, b3) = w
        .call_json_with_retry_after(
            Method::POST,
            &create_path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "mw-c3"})),
        )
        .await;
    assert_eq!(st3, 429, "3rd create must hit write budget: {b3}");
    assert!((1..=60).contains(&retry3.expect("Retry-After")));
    assert_eq!(b3, json!({"error": {"message": "rate limit exceeded"}}));
    let (st4, _, _) = w
        .call_json_with_retry_after(
            Method::POST,
            &create_path,
            &alice.token,
            Some(&json!({"memberIds": [bob.id, carol.id], "clientRequestId": "mw-c4"})),
        )
        .await;
    assert_eq!(st4, 429);
    assert_eq!(w.dm_count(ws).await, 2, "429 must leave 0 new rooms");

    // Positive control: Bob's create budget is independent.
    let (st_bob_c, bob_c) = w
        .call_json(
            Method::POST,
            &create_path,
            &bob.token,
            Some(&json!({"memberIds": [alice.id, carol.id], "clientRequestId": "mw-bob-c1"})),
        )
        .await;
    assert_eq!(st_bob_c, 201, "{bob_c}");

    // Alice's rename budget is separate from create: 2 renames pass, 3rd is 429 with 0 writes.
    let rename_path = format!("/v1/workspaces/{ws}/dms/{ch1}");
    for (idx, name) in [(1, "이름하나"), (2, "이름둘")] {
        let (st, body) = w
            .call_json(
                Method::PATCH,
                &rename_path,
                &alice.token,
                Some(&json!({"name": name})),
            )
            .await;
        assert_eq!(st, 200, "rename {idx}: {body}");
    }
    let rename_sys_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed'",
    )
    .bind(ch1)
    .fetch_one(&w.su)
    .await
    .unwrap();

    let (st_r3, retry_r3, b_r3) = w
        .call_json_with_retry_after(
            Method::PATCH,
            &rename_path,
            &alice.token,
            Some(&json!({"name": "막혀야함"})),
        )
        .await;
    assert_eq!(st_r3, 429, "3rd rename must hit write budget: {b_r3}");
    assert!((1..=60).contains(&retry_r3.expect("Retry-After")));
    assert_eq!(b_r3, json!({"error": {"message": "rate limit exceeded"}}));

    let stored_name: Option<String> = sqlx::query_scalar("SELECT name FROM channel WHERE id = $1")
        .bind(ch1)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(stored_name.as_deref(), Some("이름둘"));
    let rename_sys_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message \
          WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'renamed'",
    )
    .bind(ch1)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(rename_sys_after, rename_sys_before);

    // Positive control: Bob can still rename ch1.
    let (st_bob_r, bob_r) = w
        .call_json(
            Method::PATCH,
            &rename_path,
            &bob.token,
            Some(&json!({"name": "밥이바꿈"})),
        )
        .await;
    assert_eq!(st_bob_r, 200, "{bob_r}");

    // Verify Alice's rate_limit.exceeded audit rows: 1 for group_dm_create + 1 for group_dm_rename.
    let audits = w.rate_limit_audit_details(ws, alice.id).await;
    assert_eq!(
        audits,
        vec![
            json!({
                "schema": "oort.rate_limit.exceeded.v1",
                "scope": "member",
                "surface": "group_dm_create",
                "kind": "human",
                "limit": 2,
                "window_seconds": 60,
            }),
            json!({
                "schema": "oort.rate_limit.exceeded.v1",
                "scope": "member",
                "surface": "group_dm_rename",
                "kind": "human",
                "limit": 2,
                "window_seconds": 60,
            }),
        ]
    );
}

// ---------------------------------------------------------------------------
// 25. #5390 — DM_LIST_LIMIT (500) + latest readable activity ordering
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn dm_list_orders_by_latest_readable_activity_and_caps_at_500_dropping_501st_oldest() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws = w.workspace("gdm-list-limit").await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    // Seed 501 active group DMs for alice, bob, carol with staggered created_at:
    //   i = 1   -> oldest_active      (created 30 days ago; will get a fresh readable message NOW)
    //   i = 2   -> oldest_inactive_501 (created 29 days ago; will get ONLY a `renamed` system line NOW)
    //   i = 3..=501 -> 499 newer rooms (created 28 days .. 1 hour ago; no readable messages)
    let total = (DM_LIST_LIMIT + 1) as usize;
    let mut channel_ids: Vec<Uuid> = Vec::with_capacity(total);
    let mut ages_secs: Vec<i64> = Vec::with_capacity(total);
    for idx in 0..total {
        channel_ids.push(Uuid::new_v4());
        // idx=0 -> 30d old (oldest), idx=1 -> 29d old (2nd oldest), idx=2..500 -> decreasing age
        let age = if idx == 0 {
            30 * 86_400
        } else if idx == 1 {
            29 * 86_400
        } else {
            (28 * 86_400) - ((idx as i64) * 3_600)
        };
        ages_secs.push(age);
    }
    let oldest_active = channel_ids[0];
    let oldest_inactive_501 = channel_ids[1];
    let newest_empty = channel_ids[total - 1];

    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, dm_key, created_by, created_at, updated_at) \
         SELECT u.id, $1, 'dm'::channel_kind, 'group:' || u.id::text, $2, \
                now() - make_interval(secs => u.age::double precision), \
                now() - make_interval(secs => u.age::double precision) \
           FROM unnest($3::uuid[], $4::bigint[]) AS u(id, age)",
    )
    .bind(ws)
    .bind(alice.id)
    .bind(&channel_ids)
    .bind(&ages_secs)
    .execute(&w.su)
    .await
    .expect("bulk seed 501 group DMs");

    sqlx::query(
        "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) \
         SELECT id, $1, 0 FROM unnest($2::uuid[]) AS u(id)",
    )
    .bind(ws)
    .bind(&channel_ids)
    .execute(&w.su)
    .await
    .expect("bulk seed 501 channel_seq rows");

    for member_id in [alice.id, bob.id, carol.id] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
             SELECT $1, u.id, $2, 'member'::membership_role FROM unnest($3::uuid[]) AS u(id)",
        )
        .bind(ws)
        .bind(member_id)
        .bind(&channel_ids)
        .execute(&w.su)
        .await
        .expect("bulk seed 501 memberships");
    }

    // Send a real readable text message into `oldest_active` NOW (raises last_readable_seq = 1).
    let (st_send, sent) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{oldest_active}/messages"),
            &alice.token,
            Some(&json!({"body": "가장 오래된 방의 최신 활동", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    assert_eq!(st_send, 201, "{sent}");

    // Rename `oldest_inactive_501` NOW: writes a `renamed` system line (last_readable_seq stays 0!).
    let (st_ren, ren) = w
        .call_json(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{oldest_inactive_501}"),
            &alice.token,
            Some(&json!({"name": "시스템줄만있는방"})),
        )
        .await;
    assert_eq!(st_ren, 200, "{ren}");

    // Query GET /dms as creator alice (sees all 501 rooms before LIMIT 500):
    let (st_list, listed) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            None,
        )
        .await;
    assert_eq!(st_list, 200, "{listed}");
    let channels = listed["channels"].as_array().expect("channels array");
    assert_eq!(
        channels.len(),
        DM_LIST_LIMIT as usize,
        "GET /dms must cap at DM_LIST_LIMIT (500)"
    );
    let returned_ids: Vec<Uuid> = channels
        .iter()
        .map(|c| Uuid::parse_str(c["id"].as_str().expect("channel id")).expect("uuid"))
        .collect();

    // Oldest-created room with newest readable activity MUST rank #1 and survive the 500 cap.
    assert_eq!(
        returned_ids[0], oldest_active,
        "oldest-created room with latest readable activity must rank first"
    );
    // Second position is the newest empty room (created_at fallback).
    assert_eq!(
        returned_ids[1], newest_empty,
        "newest empty room must rank right after the active room"
    );
    // 501st oldest inactive room MUST be dropped, even though it just got a `renamed` system line.
    assert!(
        !returned_ids.contains(&oldest_inactive_501),
        "501st oldest room without readable activity must be cut off by DM_LIST_LIMIT"
    );
}

// ---------------------------------------------------------------------------
// 26. #5390 — D12 system-line push filter & approval_request / approvalsPending
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_system_lines_and_adr0217_result_lines_push_zero_while_approval_cards_and_approvals_pending_stay_live(
) {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let notifier = momo_notifier_pool().await;
    let ws = w.workspace("gdm-d12-push").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let departed = w.human(ws, "member", "나간사람").await;
    let agent = w
        .seed_agent(ws, alice.id, "팀봇", "workspace", false, false)
        .await;
    let agent_handle = w.agent_handle(agent).await;

    // Seed push devices for every human (including departed) and for the agent.
    for member_id in [alice.id, bob.id, carol.id, departed.id, agent] {
        w.seed_push_device(ws, member_id).await;
    }

    // Create group DM [alice, bob, carol, departed], then mark `departed` left.
    let (st_c, created) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id, departed.id],
                "clientRequestId": "d12-push-room",
            })),
        )
        .await;
    assert_eq!(st_c, 201, "{created}");
    let ch = uuid_field(&created, "/channel/id");

    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(ch)
        .bind(departed.id)
        .execute(&w.su)
        .await
        .expect("mark departed left");

    // 1. Send a real human text message FIRST so `channel_seq.last_readable_seq > 0`
    //    (ensuring D8's empty-room filter is NOT what hides the system lines below).
    let (st_txt, txt) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &alice.token,
            Some(&json!({"body": "사람 일반 메시지예요", "clientMsgId": Uuid::new_v4()})),
        )
        .await;
    assert_eq!(st_txt, 201, "{txt}");
    let human_msg_id = uuid_field(&txt, "/id");

    let mut nconn = notifier.acquire().await.expect("notifier conn");
    momo_test_support::bind_workspace(&mut nconn, ws).await;
    let human_targets = judge_targets(&mut nconn, ws, human_msg_id)
        .await
        .expect("judge human message");
    let human_recipients: BTreeSet<Uuid> = human_targets.iter().map(|t| t.member_id).collect();
    assert_eq!(
        human_recipients,
        BTreeSet::from([bob.id, carol.id]),
        "human text message must push active humans minus author (0 for departed/agent): {human_targets:?}"
    );
    assert!(human_targets.iter().all(|t| t.reason == PushReason::Dm));

    // Departed member has 0 inbox items for this DM.
    let (_, dep_inbox) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &departed.token,
            None,
        )
        .await;
    assert_eq!(
        dep_inbox["items"].as_array().unwrap().len(),
        0,
        "departed human must have 0 inbox items: {dep_inbox}"
    );

    // 2. Write all 4 ADR-0221 group DM system lines + both ADR-0217 result lines into the
    //    now-active (`last_readable_seq > 0`) group DM. Every one MUST produce 0 push rows!
    let system_cases: Vec<(&str, Uuid, &str, Value)> = vec![
        (
            "group_created",
            alice.id,
            "앨리스님이 이 대화를 만들었어요",
            json!({"kind": "group_created", "actor_member_id": alice.id}),
        ),
        (
            "member_left",
            departed.id,
            "나간사람님이 나갔어요",
            json!({"kind": "member_left", "actor_member_id": departed.id}),
        ),
        (
            "renamed",
            alice.id,
            "앨리스님이 이름을 \"출시방\"로 바꿨어요",
            json!({"kind": "renamed", "actor_member_id": alice.id, "old_name": null, "new_name": "출시방"}),
        ),
        (
            "agent_invited",
            alice.id,
            "앨리스님이 팀봇을 이 대화에 부르고 싶어 해요",
            json!({"kind": "agent_invited", "actor_member_id": alice.id, "agent_member_id": agent}),
        ),
        (
            "dm_agent_membership.joined",
            bob.id,
            "팀봇이 들어왔어요 · 이후 대화를 봐요",
            json!({"kind": "dm_agent_membership", "agent_member_id": agent, "event": "joined"}),
        ),
        (
            "dm_agent_membership.removed",
            bob.id,
            "팀봇을 내보냈어요 · 이제 이 대화를 보지 못해요",
            json!({"kind": "dm_agent_membership", "agent_member_id": agent, "event": "removed"}),
        ),
    ];

    let mut agent_invited_msg_id = None;
    let mut system_msg_ids = BTreeSet::new();
    for (label, author, body_text, props) in system_cases {
        let body_owned = body_text.to_string();
        let inserted = with_tenant_tx(&w.app, ws, move |conn| {
            Box::pin(async move {
                send_message_in_tx(
                    conn,
                    ws,
                    NewMessage {
                        channel_id: ch,
                        author_member_id: author,
                        message_type: MessageType::System,
                        body: Some(body_owned),
                        props,
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: None,
                        run_id: None,
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await
            })
        })
        .await
        .unwrap_or_else(|e| panic!("insert system line {label}: {e}"));
        let msg_id = inserted.message.id;
        if label == "agent_invited" {
            agent_invited_msg_id = Some(msg_id);
        }
        system_msg_ids.insert(msg_id);

        let targets = judge_targets(&mut nconn, ws, msg_id)
            .await
            .unwrap_or_else(|e| panic!("judge {label}: {e}"));
        assert_eq!(
            targets.len(),
            0,
            "D12: system line `{label}` in active group DM must produce 0 push rows: {targets:?}"
        );
    }

    // Confirm none of the 6 system lines produced an inbox item for bob or carol.
    for (who, tok) in [("bob", &bob.token), ("carol", &carol.token)] {
        let (_, inbox) = w
            .call_json(
                Method::GET,
                &format!("/v1/workspaces/{ws}/inbox"),
                tok,
                None,
            )
            .await;
        for item in inbox["items"].as_array().unwrap() {
            let mid = Uuid::parse_str(item["message"]["id"].as_str().unwrap()).unwrap();
            assert!(
                !system_msg_ids.contains(&mid),
                "{who} inbox must not contain system line {mid}: {inbox}"
            );
        }
    }

    // 3a. `@`-mention consent cards (real ADR-0217 route): alice mentions @agent ->
    //     creates `approval_request` cards pinned to bob and carol.
    let (st_at, at_body) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &alice.token,
            Some(&json!({
                "body": format!("@{agent_handle} 합류해 주세요"),
                "clientMsgId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(st_at, 201, "{at_body}");

    let at_cards: Vec<(Uuid, Uuid, String)> = sqlx::query_as(
        "SELECT id, request_message_id, payload->'action'->'pins'->>'target' \
           FROM approval \
          WHERE workspace_id = $1 AND channel_id = $2 AND status = 'pending'",
    )
    .bind(ws)
    .bind(ch)
    .fetch_all(&w.su)
    .await
    .expect("query @-mention admission cards");
    assert_eq!(
        at_cards.len(),
        2,
        "expected 2 @-mention cards (bob & carol)"
    );

    let mut bob_at_approval_id = None;
    let mut carol_at_approval_id = None;
    for (approval_id, card_msg_id, target_str) in &at_cards {
        let target_id = Uuid::parse_str(target_str).expect("pinned target uuid");
        if target_id == bob.id {
            bob_at_approval_id = Some(*approval_id);
        } else if target_id == carol.id {
            carol_at_approval_id = Some(*approval_id);
        }
        let targets = judge_targets(&mut nconn, ws, *card_msg_id)
            .await
            .expect("judge @-mention approval card");
        assert_eq!(
            targets.len(),
            1,
            "@-mention approval_request card must push exactly its pinned target: {targets:?}"
        );
        assert_eq!(targets[0].member_id, target_id);
        assert_eq!(targets[0].reason, PushReason::ApprovalRequest);
        assert_eq!(targets[0].approval_id, Some(*approval_id));
    }
    let bob_at_approval_id = bob_at_approval_id.expect("bob @-mention approval id");
    let carol_at_approval_id = carol_at_approval_id.expect("carol @-mention approval id");

    // 3b. Pre-admission shaped consent card (ADR-0221 D6: trigger = `agent_invited` system line,
    //     card = `MessageType::ApprovalRequest` pinned to bob) — verifies both push judgment AND
    //     `GET /inbox` `approvalsPending` stay live for pre-admission cards as well!
    let agent2 = w
        .seed_agent(ws, alice.id, "사전봇", "workspace", false, false)
        .await;
    let trigger_sys_id = agent_invited_msg_id.expect("agent_invited message id");
    let pre_adm_id = Uuid::new_v4();
    let expires = chrono::Utc::now() + chrono::Duration::minutes(15);
    sqlx::query(
        "INSERT INTO dm_agent_admission \
           (id, workspace_id, channel_id, agent_member_id, requested_by, \
            trigger_message_id, required_human_ids, expires_at) \
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)",
    )
    .bind(pre_adm_id)
    .bind(ws)
    .bind(ch)
    .bind(agent2)
    .bind(alice.id)
    .bind(trigger_sys_id)
    .bind(vec![bob.id, carol.id])
    .bind(expires)
    .execute(&w.su)
    .await
    .expect("seed pre-admission row");

    let (pre_approval_id, pre_card_msg_id) = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let held = momo_agent::create_held_agent_run_in_tx(
                conn,
                ws,
                momo_agent::NewAgentRun {
                    channel_id: ch,
                    trigger: momo_agent::RunTrigger::Work {
                        channel_id: ch,
                        actor_member_id: alice.id,
                        agent_member_id: agent2,
                        client_run_id: pre_adm_id,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"hold": "channel_grant", "dm_admission_id": pre_adm_id}),
                },
                expires,
            )
            .await?;
            let payload = json!({
                "origin": "dm_agent_admission",
                "dm_admission_id": pre_adm_id,
                "action": {
                    "id": momo_agent::actions::ACTION_DM_AGENT_ADMIT,
                    "args": {},
                    "pins": {"target": bob.id},
                    "requested_for": alice.id,
                }
            });
            let approval_id = momo_agent::create_pending_approval_in_tx(
                conn,
                ws,
                momo_agent::NewApproval {
                    run_id: held.id,
                    channel_id: ch,
                    requested_by: agent2,
                    action_type: momo_agent::ACTION_TYPE_WORKSPACE_ACTION.into(),
                    payload,
                    expires_at: expires,
                },
            )
            .await?;
            let card = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: ch,
                    author_member_id: alice.id,
                    message_type: MessageType::ApprovalRequest,
                    body: Some("사전봇을 이 대화에 부르고 싶어 해요".into()),
                    props: json!({
                        "origin": "dm_agent_admission",
                        "approval_id": approval_id,
                        "target_member_id": bob.id,
                        "status": "pending",
                    }),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: Some(momo_agent::card_client_msg_id(approval_id)),
                    run_id: Some(held.id),
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;
            momo_agent::attach_request_message_in_tx(conn, ws, approval_id, card.message.id)
                .await?;
            Ok((approval_id, card.message.id))
        })
    })
    .await
    .expect("seed pre-admission card");

    // Pre-admission card pushes ONLY pinned target bob with ApprovalRequest;
    // the triggering `agent_invited` system line stays at 0 push rows.
    let pre_targets = judge_targets(&mut nconn, ws, pre_card_msg_id)
        .await
        .expect("judge pre-admission card");
    assert_eq!(
        pre_targets.len(),
        1,
        "pre-admission approval_request card must push pinned target bob: {pre_targets:?}"
    );
    assert_eq!(pre_targets[0].member_id, bob.id);
    assert_eq!(pre_targets[0].reason, PushReason::ApprovalRequest);
    assert_eq!(pre_targets[0].approval_id, Some(pre_approval_id));

    let trigger_targets_again = judge_targets(&mut nconn, ws, trigger_sys_id)
        .await
        .expect("re-judge agent_invited system line");
    assert_eq!(trigger_targets_again.len(), 0);

    // 4. `GET /inbox` `approvalsPending` stays live for BOTH `@`-mention and pre-admission cards!
    let (st_bi, bob_inbox) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_bi, 200, "{bob_inbox}");
    let bob_pending_ids: BTreeSet<Uuid> = bob_inbox["approvalsPending"]
        .as_array()
        .expect("approvalsPending array")
        .iter()
        .map(|a| Uuid::parse_str(a["id"].as_str().expect("approval id")).expect("uuid"))
        .collect();
    assert!(
        bob_pending_ids.contains(&bob_at_approval_id),
        "bob approvalsPending must include @-mention card: {bob_inbox}"
    );
    assert!(
        bob_pending_ids.contains(&pre_approval_id),
        "bob approvalsPending must include pre-admission card: {bob_inbox}"
    );

    let (st_ci, carol_inbox) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &carol.token,
            None,
        )
        .await;
    assert_eq!(st_ci, 200, "{carol_inbox}");
    let carol_pending_ids: BTreeSet<Uuid> = carol_inbox["approvalsPending"]
        .as_array()
        .expect("approvalsPending array")
        .iter()
        .map(|a| Uuid::parse_str(a["id"].as_str().expect("approval id")).expect("uuid"))
        .collect();
    assert!(
        carol_pending_ids.contains(&carol_at_approval_id),
        "carol approvalsPending must include @-mention card: {carol_inbox}"
    );

    // 5. Positive control (ADR-0221 D12 narrowed filter): in a 1:1 human↔agent DM,
    //    system lines outside the outcome-only list (run stall timeout and run failure
    //    with no `props.kind`) keep pushing the asking human on the `dm` arm.
    let (st_dm1, dm1_body) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": agent})),
        )
        .await;
    assert!(
        st_dm1 == 200 || st_dm1 == 201,
        "open 1:1 agent DM failed ({st_dm1}): {dm1_body}"
    );
    let dm_1to1 = uuid_field(&dm1_body, "/channel/id");

    let (timeout_msg_id, failure_msg_id) = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let question = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: dm_1to1,
                    author_member_id: alice.id,
                    message_type: MessageType::Text,
                    body: Some("상태를 알려 주세요".into()),
                    props: json!({}),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: None,
                    run_id: None,
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;

            let run = create_agent_run_in_tx(
                conn,
                ws,
                NewAgentRun {
                    channel_id: dm_1to1,
                    trigger: RunTrigger::Mention {
                        message_id: question.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 4,
                    depth: 0,
                    input: json!({"type": "mention"}),
                },
            )
            .await?;

            let timeout_line = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: dm_1to1,
                    author_member_id: agent,
                    message_type: MessageType::System,
                    body: Some("응답 시간이 지나 실행이 끝났어요".into()),
                    props: json!({
                        "kind": "agent_run_timed_out",
                        "code": "lease_abandoned",
                        "run_id": run.id.to_string(),
                        momo_agent::PROP_ANSWERS_MESSAGE_ID: question.message.id.to_string(),
                    }),
                    root_id: None,
                    reply_to_id: None,
                    client_msg_id: Some(Uuid::new_v5(&run.id, b"agent_run_timed_out")),
                    run_id: Some(run.id),
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;

            let failure_line = send_message_in_tx(
                conn,
                ws,
                NewMessage {
                    channel_id: dm_1to1,
                    author_member_id: agent,
                    message_type: MessageType::System,
                    body: Some("실행 중 오류가 발생했어요".into()),
                    props: json!({
                        "run_id": run.id.to_string(),
                        "outcome": "failed",
                    }),
                    root_id: None,
                    reply_to_id: Some(question.message.id),
                    client_msg_id: None,
                    run_id: Some(run.id),
                    hlc_ts: None,
                    hlc_count: None,
                },
            )
            .await?;

            Ok((timeout_line.message.id, failure_line.message.id))
        })
    })
    .await
    .expect("seed 1:1 agent DM timeout and failure system lines");

    let timeout_targets = judge_targets(&mut nconn, ws, timeout_msg_id)
        .await
        .expect("judge 1:1 agent DM timeout system line");
    assert_eq!(
        timeout_targets.len(),
        1,
        "1:1 agent DM timeout system line must push the asking human: {timeout_targets:?}"
    );
    assert_eq!(timeout_targets[0].member_id, alice.id);
    assert_eq!(timeout_targets[0].reason, PushReason::Dm);

    let failure_targets = judge_targets(&mut nconn, ws, failure_msg_id)
        .await
        .expect("judge 1:1 agent DM failure system line");
    assert_eq!(
        failure_targets.len(),
        1,
        "1:1 agent DM failure system line (null props.kind) must push the asking human: {failure_targets:?}"
    );
    assert_eq!(failure_targets[0].member_id, alice.id);
    assert_eq!(failure_targets[0].reason, PushReason::Dm);
}

// ---------------------------------------------------------------------------
// 27. #5390 — concurrent distinct creates at cap boundary serialize under creator lock
// ---------------------------------------------------------------------------

/// ADR-0221 D2 ④ (#5390): at cap `n - 1`, two concurrent distinct `clientRequestId`
/// creations serialize under the per-creator advisory lock so exactly one returns
/// `201`, the other returns `429`, and total rooms remain `n`.
#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_concurrent_distinct_creates_at_cap_boundary_serialize_under_creator_lock() {
    let _guard = test_lock().await;
    let cap_n: usize = 2;
    let cfg = RateLimitConfig {
        group_dm_create_per_member_limit: 50,
        group_dm_create_per_hour_limit: cap_n as u32,
        group_dm_create_per_day_limit: 50,
        group_dm_create_pair_per_day_limit: 50,
        group_dm_max_pending_admission_rooms: 50,
        ..RateLimitConfig::default()
    };
    let w1 = World::boot_with_rate_limit(true, cfg).await;
    let ws = w1.workspace("gdm-conc-cap").await;
    let alice = w1.human(ws, "member", "앨리스").await;
    let bob = w1.human(ws, "member", "밥").await;
    let carol = w1.human(ws, "member", "캐롤").await;
    let dave = w1.human(ws, "member", "데이브").await;

    let path = format!("/v1/workspaces/{ws}/dms/groups");

    // Seed `n - 1` rooms on w1 so the creator sits one slot below the hourly cap.
    let (st_seed, seed_body) = w1
        .call_json(
            Method::POST,
            &path,
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "conc-seed-1",
            })),
        )
        .await;
    assert_eq!(st_seed, 201, "seed room must succeed: {seed_body}");
    assert_eq!(w1.dm_count(ws).await, (cap_n - 1) as i64);

    // Boot a fresh instance with an empty in-process limiter so both concurrent
    // distinct requests enforce the DB hard cap under the creator advisory lock.
    let w2 = std::sync::Arc::new(w1.restart_with_rate_limit(true, cfg).await);
    let req_a_id = format!("conc-distinct-a-{ws}");
    let req_b_id = format!("conc-distinct-b-{ws}");
    let gate_key = format!("test-hold-5390:{ws}");

    // Hold request A inside its transaction (after cap check, before commit) via
    // a dedicated advisory lock so request B genuinely overlaps without fixed sleeps.
    sqlx::query(
        "CREATE OR REPLACE FUNCTION public.test_hold_group_dm_create_5390() RETURNS trigger \
         LANGUAGE plpgsql AS $$ BEGIN \
           IF NEW.client_request_id = 'conc-distinct-a-' || NEW.workspace_id::text THEN \
             PERFORM pg_advisory_xact_lock( \
               hashtextextended('test-hold-5390:' || NEW.workspace_id::text, 0) \
             ); \
           END IF; \
           RETURN NEW; \
         END $$",
    )
    .execute(&w2.su)
    .await
    .expect("create hold fn");
    sqlx::query("DROP TRIGGER IF EXISTS test_hold_group_dm_create_5390_trg ON channel")
        .execute(&w2.su)
        .await
        .expect("drop stale hold trg");
    sqlx::query(
        "CREATE TRIGGER test_hold_group_dm_create_5390_trg BEFORE INSERT ON channel \
         FOR EACH ROW EXECUTE FUNCTION public.test_hold_group_dm_create_5390()",
    )
    .execute(&w2.su)
    .await
    .expect("create hold trg");

    // Run the gate lock, concurrent requests, and wait inside an isolated task
    // so the test trigger and function are ALWAYS dropped even if polling,
    // rollback, or request awaiting fails, times out, or panics (#6609).
    let run_result = tokio::spawn({
        let w2 = std::sync::Arc::clone(&w2);
        let path = path.clone();
        let token = alice.token.clone();
        let bob_id = bob.id;
        let carol_id = carol.id;
        let dave_id = dave.id;
        let req_a_id = req_a_id.clone();
        let req_b_id = req_b_id.clone();
        let gate_key = gate_key.clone();
        async move {
            let mut gate_tx = w2
                .su
                .begin()
                .await
                .map_err(|e| format!("begin gate tx: {e}"))?;
            sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 0))")
                .bind(&gate_key)
                .execute(&mut *gate_tx)
                .await
                .map_err(|e| format!("acquire gate lock: {e}"))?;
            let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
                .fetch_one(&mut *gate_tx)
                .await
                .map_err(|e| format!("read gate pid: {e}"))?;

            let mut req_a_handle = {
                let w2 = std::sync::Arc::clone(&w2);
                let path = path.clone();
                let token = token.clone();
                let body = json!({
                    "memberIds": [bob_id, dave_id],
                    "clientRequestId": req_a_id,
                });
                tokio::spawn(async move {
                    w2.call_json_with_retry_after(Method::POST, &path, &token, Some(&body))
                        .await
                })
            };

            let mut req_a_pid: Option<i32> = None;
            let mut poll_err: Option<String> = None;
            for _ in 0..500 {
                match sqlx::query_scalar::<_, i32>(
                    "SELECT pid FROM pg_stat_activity \
                      WHERE datname = current_database() \
                        AND wait_event_type = 'Lock' \
                        AND wait_event = 'advisory' \
                        AND $1 = ANY(pg_blocking_pids(pid)) \
                      LIMIT 1",
                )
                .bind(gate_pid)
                .fetch_optional(&w2.su)
                .await
                {
                    Ok(pid) => req_a_pid = pid,
                    Err(e) => {
                        poll_err = Some(format!("poll req_a gate wait: {e}"));
                        break;
                    }
                }
                if req_a_pid.is_some() || req_a_handle.is_finished() {
                    break;
                }
                tokio::time::sleep(Duration::from_millis(20)).await;
            }

            let mut req_b_handle = {
                let w2 = std::sync::Arc::clone(&w2);
                let path = path.clone();
                let token = token.clone();
                let body = json!({
                    "memberIds": [carol_id, dave_id],
                    "clientRequestId": req_b_id,
                });
                tokio::spawn(async move {
                    w2.call_json_with_retry_after(Method::POST, &path, &token, Some(&body))
                        .await
                })
            };

            let mut saw_creator_lock_wait = false;
            if poll_err.is_none() {
                if let Some(a_pid) = req_a_pid {
                    for _ in 0..500 {
                        match sqlx::query_scalar::<_, i32>(
                            "SELECT pid FROM pg_stat_activity \
                              WHERE datname = current_database() \
                                AND wait_event_type = 'Lock' \
                                AND wait_event = 'advisory' \
                                AND $1 = ANY(pg_blocking_pids(pid)) \
                              LIMIT 1",
                        )
                        .bind(a_pid)
                        .fetch_optional(&w2.su)
                        .await
                        {
                            Ok(Some(_)) => {
                                saw_creator_lock_wait = true;
                                break;
                            }
                            Ok(None) => {}
                            Err(e) => {
                                poll_err = Some(format!("poll req_b creator lock wait: {e}"));
                                break;
                            }
                        }
                        if req_b_handle.is_finished() {
                            break;
                        }
                        tokio::time::sleep(Duration::from_millis(20)).await;
                    }
                }
            }

            let rollback_res = gate_tx
                .rollback()
                .await
                .map_err(|e| format!("release gate tx: {e}"));
            let res_a = match tokio::time::timeout(Duration::from_secs(30), &mut req_a_handle).await
            {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(format!("req_a join: {e}")),
                Err(_) => {
                    req_a_handle.abort();
                    Err("req_a timed out".to_string())
                }
            };
            let res_b = match tokio::time::timeout(Duration::from_secs(30), &mut req_b_handle).await
            {
                Ok(Ok(v)) => Ok(v),
                Ok(Err(e)) => Err(format!("req_b join: {e}")),
                Err(_) => {
                    req_b_handle.abort();
                    Err("req_b timed out".to_string())
                }
            };

            if let Some(err) = poll_err {
                return Err(err);
            }
            rollback_res?;
            Ok::<_, String>((req_a_pid, saw_creator_lock_wait, res_a?, res_b?))
        }
    })
    .await;

    let drop_trg =
        sqlx::query("DROP TRIGGER IF EXISTS test_hold_group_dm_create_5390_trg ON channel")
            .execute(&w2.su)
            .await;
    let drop_fn = sqlx::query("DROP FUNCTION IF EXISTS public.test_hold_group_dm_create_5390()")
        .execute(&w2.su)
        .await;
    drop_trg.expect("drop hold trg");
    drop_fn.expect("drop hold fn");

    let (req_a_pid, saw_creator_lock_wait, res_a, res_b) = run_result
        .expect("concurrent create test task panicked")
        .unwrap_or_else(|e| panic!("{e}"));

    assert!(
        req_a_pid.is_some(),
        "request A must reach channel INSERT while gate lock is held"
    );
    assert!(
        saw_creator_lock_wait,
        "second distinct create must wait on the creator advisory lock held by request A: a={res_a:?} b={res_b:?}"
    );

    let mut statuses = vec![res_a.0, res_b.0];
    statuses.sort_unstable();
    assert_eq!(
        statuses,
        vec![201, 429],
        "at cap n-1, exactly one distinct concurrent create must return 201 and the other 429: a={res_a:?} b={res_b:?}"
    );
    assert_eq!(
        w2.dm_count(ws).await,
        cap_n as i64,
        "room count must stay at cap n={cap_n}"
    );

    let (rejected_status, retry_after, rejected_body) = if res_a.0 == 429 { res_a } else { res_b };
    assert_eq!(rejected_status, 429);
    assert_eq!(
        rejected_body,
        json!({"error": {"message": "rate limit exceeded"}})
    );
    let retry_after = retry_after.expect("concurrent 429 must carry Retry-After");
    assert!(
        (1..=3600).contains(&retry_after),
        "Retry-After={retry_after}"
    );
}

// ---------------------------------------------------------------------------
// 28. #6609 — forged group DM lifecycle system lines strip `kind` & still push DM
// ---------------------------------------------------------------------------

/// ADR-0221 D12 (#6609): a DM participant sending `type: "system"` with any of
/// the four group DM lifecycle `props.kind` values over REST must get `201` with
/// `props.kind` stripped (ordinary keys kept) and still trigger a DM push to the
/// recipient(s), closing the self-muting forgery path. Server-written system
/// lines of the same kinds keep `props.kind` and produce 0 DM push rows.
#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB with group_dm migration + bootstrap_roles.sql"]
async fn group_dm_forged_lifecycle_system_lines_strip_kind_and_still_push_dm() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let notifier = momo_notifier_pool().await;
    let ws = w.workspace("gdm-forged-kind-push").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    for member_id in [alice.id, bob.id, carol.id] {
        w.seed_push_device(ws, member_id).await;
    }

    // Active group DM [alice, bob, carol] with a readable message so D8's
    // empty-room filter is inactive.
    let (st_grp, grp) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &alice.token,
            Some(&json!({
                "memberIds": [bob.id, carol.id],
                "clientRequestId": "forged-kind-group-dm",
            })),
        )
        .await;
    assert_eq!(st_grp, 201, "{grp}");
    let group_ch = uuid_field(&grp, "/channel/id");

    let (st_seed_grp, seed_grp) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{group_ch}/messages"),
            &alice.token,
            Some(&json!({
                "body": "그룹 DM 첫 읽을 글",
                "clientMsgId": Uuid::new_v4(),
            })),
        )
        .await;
    assert_eq!(st_seed_grp, 201, "{seed_grp}");

    // Active 1:1 DM [alice, bob] so we also assert the exact 1-recipient case.
    let (st_dm1, dm1) = w
        .call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(&json!({"memberId": bob.id})),
        )
        .await;
    assert!(st_dm1 == 200 || st_dm1 == 201, "open 1:1 DM: {dm1}");
    let dm1_ch = uuid_field(&dm1, "/channel/id");

    let mut nconn = notifier.acquire().await.expect("notifier conn");
    momo_test_support::bind_workspace(&mut nconn, ws).await;
    let lifecycle_kinds = ["group_created", "member_left", "renamed", "agent_invited"];

    // 1. Negative control (attack blocked): DM participant forges `type: "system"`
    //    + each lifecycle `props.kind` over REST -> 400 and nothing stored (#8126); the
    //    same line as ordinary words -> 201, `kind` stripped from both echo and stored
    //    row (ordinary keys preserved), and recipients receive DM push.
    for kind in lifecycle_kinds {
        for room in [dm1_ch, group_ch] {
            let (st, refused) = w
                .call_json(
                    Method::POST,
                    &format!("/v1/workspaces/{ws}/channels/{room}/messages"),
                    &alice.token,
                    Some(&json!({
                        "clientMsgId": Uuid::new_v4(),
                        "type": "system",
                        "body": format!("서버의 줄 흉내 ({kind})"),
                        "props": {"kind": kind},
                    })),
                )
                .await;
            assert_eq!(st, 400, "forged {kind} as a system line: {refused}");
            assert_eq!(
                refused["error"]["code"],
                json!("message_type_not_allowed"),
                "{refused}"
            );
        }
        let stored: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM message WHERE workspace_id = $1 AND body = $2",
        )
        .bind(ws)
        .bind(format!("서버의 줄 흉내 ({kind})"))
        .fetch_one(&w.su)
        .await
        .expect("count the refused lines");
        assert_eq!(stored, 0, "a refused line is not stored");

        // 1a. 1:1 DM: single recipient `bob` receives 1 DM push.
        let (st_1to1, echo_1to1) = w
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/channels/{dm1_ch}/messages"),
                &alice.token,
                Some(&json!({
                    "clientMsgId": Uuid::new_v4(),
                    "type": "text",
                    "body": format!("1:1 수명 줄 흉내 ({kind})"),
                    "props": {
                        "kind": kind,
                        "note": "kept",
                    },
                })),
            )
            .await;
        assert_eq!(st_1to1, 201, "1:1 forged {kind}: {echo_1to1}");
        assert!(
            echo_1to1["props"].get("kind").is_none(),
            "1:1 forged {kind}: echo must strip server-only kind: {echo_1to1}"
        );
        assert_eq!(
            echo_1to1["props"]["note"],
            json!("kept"),
            "1:1 forged {kind}: ordinary prop must stay: {echo_1to1}"
        );
        let msg_1to1_id = uuid_field(&echo_1to1, "/id");
        let (stored_type, stored_props): (String, Value) =
            sqlx::query_as("SELECT type::text, props FROM message WHERE id = $1")
                .bind(msg_1to1_id)
                .fetch_one(&w.su)
                .await
                .expect("read stored 1:1 forged message");
        assert_eq!(stored_type, "text");
        assert!(
            stored_props.get("kind").is_none(),
            "1:1 forged {kind}: stored row must have 0 server-only kind: {stored_props}"
        );
        assert_eq!(stored_props["note"], json!("kept"));

        let targets_1to1 = judge_targets(&mut nconn, ws, msg_1to1_id)
            .await
            .unwrap_or_else(|e| panic!("judge 1:1 forged {kind}: {e}"));
        assert_eq!(
            targets_1to1.len(),
            1,
            "1:1 forged {kind}: recipient bob must still receive 1 DM push: {targets_1to1:?}"
        );
        assert_eq!(targets_1to1[0].member_id, bob.id);
        assert_eq!(targets_1to1[0].reason, PushReason::Dm);

        // 1b. Group DM: every other active human (`bob`, `carol`) receives 1 DM push.
        let (st_grp_msg, echo_grp) = w
            .call_json(
                Method::POST,
                &format!("/v1/workspaces/{ws}/channels/{group_ch}/messages"),
                &alice.token,
                Some(&json!({
                    "clientMsgId": Uuid::new_v4(),
                    "type": "text",
                    "body": format!("그룹 DM 수명 줄 흉내 ({kind})"),
                    "props": {
                        "kind": kind,
                        "note": "kept",
                    },
                })),
            )
            .await;
        assert_eq!(st_grp_msg, 201, "group forged {kind}: {echo_grp}");
        assert!(
            echo_grp["props"].get("kind").is_none(),
            "group forged {kind}: echo must strip server-only kind: {echo_grp}"
        );
        assert_eq!(echo_grp["props"]["note"], json!("kept"));
        let msg_grp_id = uuid_field(&echo_grp, "/id");
        let (grp_type, grp_props): (String, Value) =
            sqlx::query_as("SELECT type::text, props FROM message WHERE id = $1")
                .bind(msg_grp_id)
                .fetch_one(&w.su)
                .await
                .expect("read stored group forged message");
        assert_eq!(grp_type, "text");
        assert!(
            grp_props.get("kind").is_none(),
            "group forged {kind}: stored row must have 0 server-only kind: {grp_props}"
        );
        assert_eq!(grp_props["note"], json!("kept"));

        let targets_grp = judge_targets(&mut nconn, ws, msg_grp_id)
            .await
            .unwrap_or_else(|e| panic!("judge group forged {kind}: {e}"));
        let recipients: BTreeSet<Uuid> = targets_grp.iter().map(|t| t.member_id).collect();
        assert_eq!(
            recipients,
            BTreeSet::from([bob.id, carol.id]),
            "group forged {kind}: both other participants must receive DM push: {targets_grp:?}"
        );
        assert!(targets_grp.iter().all(|t| t.reason == PushReason::Dm));
    }

    // 2. Positive control: server-written lifecycle system lines of the exact same
    //    four kinds (via `send_message_in_tx`) preserve `props.kind` and produce 0
    //    DM push rows (mirrors test #26).
    for kind in lifecycle_kinds {
        let kind_owned = kind.to_string();
        let inserted = with_tenant_tx(&w.app, ws, move |conn| {
            Box::pin(async move {
                send_message_in_tx(
                    conn,
                    ws,
                    NewMessage {
                        channel_id: group_ch,
                        author_member_id: alice.id,
                        message_type: MessageType::System,
                        body: Some(format!("서버가 직접 쓴 수명 줄 ({kind_owned})")),
                        props: json!({
                            "kind": kind_owned,
                            "actor_member_id": alice.id,
                        }),
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: None,
                        run_id: None,
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await
            })
        })
        .await
        .unwrap_or_else(|e| panic!("server write {kind}: {e}"));
        let stored_props: Value = sqlx::query_scalar("SELECT props FROM message WHERE id = $1")
            .bind(inserted.message.id)
            .fetch_one(&w.su)
            .await
            .expect("read server-written lifecycle props");
        assert_eq!(
            stored_props["kind"],
            json!(kind),
            "server-written {kind} must keep its kind"
        );
        let server_targets = judge_targets(&mut nconn, ws, inserted.message.id)
            .await
            .unwrap_or_else(|e| panic!("judge server-written {kind}: {e}"));
        assert_eq!(
            server_targets.len(),
            0,
            "server-written {kind} must still produce 0 DM push rows: {server_targets:?}"
        );
    }
}
