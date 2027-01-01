//! #5392 / ADR-0221 D9 · D10 · D12 & ADR-0128 D4 — Group DM leave, pending-admission
//! cancellation, archival, lock ordering, and post-leave exclusion conformance tests.
//!
//! Runs against an isolated `pgvector/pg18` database (`DATABASE_URL`), exercising real
//! HTTP routes (`DELETE /v1/workspaces/{ws}/channels/{ch}/members/me`,
//! `POST /v1/workspaces/{ws}/dms/groups`, `PATCH /v1/workspaces/{ws}/dms/{ch}`,
//! `DELETE /v1/workspaces/{ws}/channels/{ch}/dm-agents/{agent}`,
//! `POST /v1/workspaces/{ws}/approvals/{id}/decision`,
//! `POST /v1/workspaces/{ws}/channels/{ch}/messages`,
//! `GET /v1/workspaces/{ws}/channels/{ch}/messages`,
//! `GET /v1/workspaces/{ws}/channels/{ch}/messages/{root}/replies`,
//! `GET /v1/workspaces/{ws}/channels/{ch}/attachments/{id}/content`,
//! `GET /v1/workspaces/{ws}/search/messages`,
//! `GET /v1/workspaces/{ws}/inbox`,
//! `GET /v1/workspaces/{ws}/dms`,
//! `POST /v1/centrifugo/subscribe`,
//! `DELETE /v1/workspaces/{ws}/members/{member}`), real `momo_app` (NOBYPASSRLS) tenant
//! transactions, DB write triggers (`guard_dm_agent_write`), and `momo_push::judge_targets`
//! (`momo_notifier`).
//!
//! ## Failure sensitivity (each test fails RED if its guarded product line breaks)
//!
//! | Test | Guarded product line |
//! |---|---|
//! | `group_dm_leave_allows_group_refuses_1to1_keeps_dm_key_and_clears_only_own_closure` | `preflight_group_dm_leave_in_tx` (`dm_is_group`), `leave_group_dm_in_tx` (`left_at`, `post_group_dm_member_left_in_tx` / `DM_SYSTEM_KIND_MEMBER_LEFT`, `DELETE FROM dm_closure ... AND member_id = $3`, immutable `dm_key`), `dm_agents::remove` after human departure, 156/203 `guard_dm_agent_write` |
//! | `group_dm_leave_cancels_pending_admissions_and_late_vote_is_refused_without_500` | `cancel_pending_admissions_in_tx` in `leave_group_dm_in_tx` (both pre-admission and `@`-mention requests) |
//! | `group_dm_leave_last_human_archives_ends_seated_agents_and_handles_empty_room` | `group_dm_leave_should_archive` (last active human & empty room creator leave), `remove_all_seated_agents_in_tx`, `UPDATE channel SET archived_at` |
//! | `group_dm_departed_member_gets_zero_history_threads_attachments_search_push_inbox_and_subscribe_denied` | `membership.left_at IS NULL` gates across history, replies, attachments, search, inbox, `momo_push::judge_targets`, realtime subscribe proxy, and `GROUP_DM_SILENT_SYSTEM_KINDS` for `member_left` |
//! | `group_dm_permissions_non_participant_admin_404_and_workspace_removal_excludes_everywhere` | D10 non-participant admin 404 (rename/leave/agent-remove), `terminate_workspace_membership_in_tx` exclusion from `dm_active_member_count` / push / inbox |
//! | `group_dm_concurrent_last_two_humans_leave_archives_once_and_ends_agent_seat` | `channel_seq FOR UPDATE` serialization of last-human check in `leave_group_dm_in_tx` |
//! | `group_dm_concurrent_send_and_leave_repeated_zero_deadlocks_and_lock_order_proof` | `channel_seq` locked BEFORE `membership` and `channel` in `leave_group_dm_in_tx` (deterministic `FOR UPDATE NOWAIT` barrier proof + repeated hosted-agent send/leave stress) |
//! | `every_way_out_queues_the_release_of_the_open_subscriptions` | `emit_room_release_in_tx` in `leave_group_dm_in_tx` · `remove_seated_agent_under_room_lock_in_tx` · `leave_channel_in_tx` · `remove_channel_member_in_tx`, `emit_workspace_release_in_tx` in `terminate_workspace_membership_in_tx` (#5393; the relay half is `momo-relay/tests/release_conformance_pg.rs`) |
//! | `group_dm_concurrent_leave_vs_last_consent_vote_never_returns_500` | `lock_pending_admission_cards_in_tx` before `channel_seq` in `leave_group_dm_in_tx` (deterministic `FOR UPDATE NOWAIT` barrier proof + repeated concurrent leave-vs-vote stress) |

mod common;

use std::collections::BTreeSet;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use common::{DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_drive::{DriveArchive, StubDriveArchive};
use momo_messaging::{cent_channel, DM_SYSTEM_KIND_MEMBER_LEFT};
use momo_push::judge_targets;
use momo_server::config::{AgentPortConfig, RateLimitConfig, RealtimeSettings};
use momo_server::routes::realtime::PROXY_SECRET_HEADER;
use momo_server::{build_app, AppState};
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, superuser_pool, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use tokio::sync::Barrier;
use uuid::Uuid;

const CENT_SIGNING: &str = "group-dm-leave-cent-secret";
const PROXY_HEADER_VALUE: &str = "group-dm-leave-proxy-secret";

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

struct World {
    su: PgPool,
    app: PgPool,
    base: String,
    http: reqwest::Client,
}

#[derive(Clone)]
struct Person {
    id: Uuid,
    token: String,
}

impl World {
    async fn boot() -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind momo-server");
        let address: SocketAddr = listener.local_addr().expect("server address");
        let base = format!("http://{address}");
        let archive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(&base));
        let state = AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_group_dm_enabled(true)
        .with_team_agent_archive_enabled(true)
        .with_drive(archive)
        .with_realtime(RealtimeSettings {
            cent_token_hmac: Some(CENT_SIGNING.to_string()),
            cent_proxy_secret: Some(PROXY_HEADER_VALUE.to_string()),
            connection_token_ttl_seconds: momo_auth::CONNECTION_TOKEN_TTL_SECONDS,
        })
        .with_rate_limit(RateLimitConfig {
            group_dm_create_per_member_limit: 200,
            group_dm_create_per_hour_limit: 200,
            group_dm_create_per_day_limit: 500,
            group_dm_create_pair_per_day_limit: 200,
            group_dm_max_pending_admission_rooms: 50,
            ..RateLimitConfig::default()
        })
        .with_agent_port(AgentPortConfig {
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            ..Default::default()
        });
        let router = build_app(state);
        tokio::spawn(async move {
            let _ = axum::serve(
                listener,
                router.into_make_service_with_connect_info::<SocketAddr>(),
            )
            .await;
        });
        World {
            su,
            app,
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
        let email = format!("{id}@leave.test");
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

    async fn seed_managed_agent(&self, ws: Uuid, owner: Uuid, name: &str) -> (Uuid, String) {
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
        sqlx::query(
            "INSERT INTO agent \
               (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                owner_human_id, invocation_scope, subscription_harness, uses_owner_key, \
                personal_agent, classification, classification_status, classification_source, \
                classified_at, thread_reply_wake) \
             VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, \
                     $3, 'workspace', NULL, false, false, 'team', 'classified', \
                     'team_registration', now(), true)",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("seed agent");
        sqlx::query(
            "INSERT INTO workspace_membership (workspace_id, member_id, role) \
             VALUES ($1, $2, 'member'::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .execute(&self.su)
        .await
        .expect("seed agent workspace_membership");
        sqlx::query(
            "INSERT INTO agent_profile (workspace_id, agent_member_id, updated_by, paused) \
             VALUES ($1, $2, $3, false) \
             ON CONFLICT (agent_member_id) DO UPDATE SET paused = false",
        )
        .bind(ws)
        .bind(id)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("seed agent_profile");
        (id, handle)
    }

    async fn seed_agent_bearer(&self, ws: Uuid, agent_id: Uuid, scopes: &[&str]) -> String {
        let raw = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let scope_vec: Vec<String> = scopes.iter().map(|s| (*s).to_string()).collect();
        sqlx::query(
            "INSERT INTO token \
               (workspace_id, kind, actor_member_id, subject_member_id, token_hash, scopes, label) \
             VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), $4, 'group-dm-leave-test')",
        )
        .bind(ws)
        .bind(agent_id)
        .bind(&raw)
        .bind(&scope_vec)
        .execute(&self.su)
        .await
        .expect("seed agent_bearer token");
        raw
    }

    async fn seed_hosted_agent(&self, ws: Uuid, owner: Uuid, name: &str) -> (Uuid, String, Uuid) {
        let (agent_id, handle) = self.seed_managed_agent(ws, owner, name).await;
        sqlx::query(
            "UPDATE agent \
                SET model = 'hosted-agent', \
                    base_url = 'https://hosted-agent.invalid/disabled', \
                    config = jsonb_build_object('execution_mode', 'hosted_dial_in') \
              WHERE workspace_id = $1 AND member_id = $2",
        )
        .bind(ws)
        .bind(agent_id)
        .execute(&self.su)
        .await
        .expect("mark agent hosted");
        let conn_id = Uuid::new_v4();
        let raw_token = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        sqlx::query(
            "INSERT INTO hosted_agent_connection \
               (id, workspace_id, agent_member_id, status, created_by, \
                pairing_consumed_at, detected_at, detected_by) \
             VALUES ($1, $2, $3, 'detected', $4, now(), now(), $4)",
        )
        .bind(conn_id)
        .bind(ws)
        .bind(agent_id)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("seed hosted connection detected");
        let token_id: Uuid = sqlx::query_scalar(
            "INSERT INTO token \
               (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                credential_class, hosted_connection_id, audience, created_by) \
             VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                     ARRAY['agent:port:connect','messages:read','messages:write',\
                           'agent:inbox:read','agent:jobs:read','agent:runs:callback'], \
                     'leave-hosted', 'hosted_active', $4, '/v1/mcp/agent-port', $5) \
             RETURNING id",
        )
        .bind(ws)
        .bind(agent_id)
        .bind(&raw_token)
        .bind(conn_id)
        .bind(owner)
        .fetch_one(&self.su)
        .await
        .expect("seed hosted bearer token");
        sqlx::query(
            "UPDATE hosted_agent_connection \
                SET status = 'active', active_token_id = $2, \
                    confirmed_by = $3, confirmed_at = now(), \
                    proved_at = now(), proved_by = $3, \
                    approved_scopes = ARRAY['agent:port:connect','messages:read',\
                                            'messages:write','agent:inbox:read',\
                                            'agent:jobs:read','agent:runs:callback'] \
              WHERE id = $1",
        )
        .bind(conn_id)
        .bind(token_id)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("activate hosted connection");
        (agent_id, handle, conn_id)
    }

    async fn seed_push_device(&self, ws: Uuid, member: Uuid) {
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
        .bind(format!("apns-{}", token.simple()))
        .execute(&self.su)
        .await
        .expect("seed push_token");
    }

    async fn req(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<Value>,
    ) -> (u16, Value) {
        let mut builder = self.http.request(method, self.url(path)).bearer_auth(token);
        if let Some(payload) = body {
            builder = builder.json(&payload);
        }
        let resp = builder.send().await.expect("http request");
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        let json = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        (status, json)
    }

    async fn create_group_dm(
        &self,
        ws: Uuid,
        creator: &Person,
        recipients: &[Uuid],
        name: Option<&str>,
        client_request_id: &str,
    ) -> (u16, Value) {
        let mut body = json!({
            "memberIds": recipients.iter().map(Uuid::to_string).collect::<Vec<_>>(),
            "clientRequestId": client_request_id,
        });
        if let Some(n) = name {
            body["name"] = json!(n);
        }
        self.req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &creator.token,
            Some(body),
        )
        .await
    }

    async fn leave_channel(&self, ws: Uuid, ch: Uuid, actor: &Person) -> (u16, Value) {
        self.req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{ch}/members/me"),
            &actor.token,
            None,
        )
        .await
    }

    async fn decide(
        &self,
        ws: Uuid,
        approval: Uuid,
        voter: &Person,
        approve: bool,
    ) -> (u16, Value) {
        self.req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/approvals/{approval}/decision"),
            &voter.token,
            Some(json!({
                "approvalId": approval,
                "approve": approve,
                "clientDecisionId": Uuid::new_v4().to_string(),
            })),
        )
        .await
    }

    async fn send_message(&self, ws: Uuid, ch: Uuid, sender: &Person, body: Value) -> (u16, Value) {
        self.req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &sender.token,
            Some(body),
        )
        .await
    }

    async fn send_text(&self, ws: Uuid, ch: Uuid, sender: &Person, text: &str) -> Uuid {
        let (status, body) = self
            .send_message(
                ws,
                ch,
                sender,
                json!({ "clientMsgId": Uuid::new_v4().to_string(), "body": text }),
            )
            .await;
        assert_eq!(status, 201, "send_text failed: {body}");
        Uuid::parse_str(body["id"].as_str().expect("msg id")).expect("msg uuid")
    }

    async fn upload_file(
        &self,
        ws: Uuid,
        ch: Uuid,
        uploader: &Person,
        name: &str,
        bytes: &[u8],
    ) -> String {
        let base = format!("/v1/workspaces/{ws}/channels/{ch}/attachments");
        let (status, created) = self
            .req(
                Method::POST,
                &format!("{base}/uploads"),
                &uploader.token,
                Some(json!({ "name": name, "mime": "text/plain", "size": bytes.len() })),
            )
            .await;
        assert_eq!(status, 201, "create upload: {created}");
        let id = created["id"].as_str().expect("att id").to_string();
        let put_resp = self
            .http
            .put(created["uploadUrl"].as_str().expect("uploadUrl"))
            .header(reqwest::header::CONTENT_TYPE, "text/plain")
            .body(bytes.to_vec())
            .send()
            .await
            .expect("upload bytes");
        assert_eq!(put_resp.status().as_u16(), 200, "stub upload bytes");
        let (comp_status, comp_body) = self
            .req(
                Method::POST,
                &format!("{base}/{id}/complete"),
                &uploader.token,
                None,
            )
            .await;
        assert_eq!(comp_status, 200, "complete upload: {comp_body}");
        id
    }

    async fn subscribe_proxy(&self, ws: Uuid, ch: Uuid, person: &Person) -> Value {
        let (rt_status, rt_body) = self
            .req(
                Method::POST,
                "/v1/auth/realtime-token",
                &person.token,
                Some(json!({})),
            )
            .await;
        assert_eq!(rt_status, 200, "mint realtime token: {rt_body}");
        let claims = jsonwebtoken::decode::<momo_auth::CentrifugoConnectionClaims>(
            rt_body["token"].as_str().expect("rt token"),
            &jsonwebtoken::DecodingKey::from_secret(CENT_SIGNING.as_bytes()),
            &jsonwebtoken::Validation::new(jsonwebtoken::Algorithm::HS256),
        )
        .expect("decode realtime token")
        .claims;
        let resp = self
            .http
            .post(self.url("/v1/centrifugo/subscribe"))
            .header(PROXY_SECRET_HEADER, PROXY_HEADER_VALUE)
            .json(&json!({
                "client": Uuid::new_v4().to_string(),
                "user": claims.sub,
                "channel": cent_channel(ws, ch),
                "meta": { "schema": claims.meta.schema, "token_id": claims.meta.token_id },
            }))
            .send()
            .await
            .expect("subscribe proxy");
        assert_eq!(
            resp.status().as_u16(),
            200,
            "subscribe proxy envelope is 200"
        );
        resp.json().await.expect("subscribe proxy json")
    }

    async fn judge_push_recipients(&self, ws: Uuid, message_id: Uuid) -> BTreeSet<Uuid> {
        let notifier = momo_notifier_pool().await;
        let mut nconn = notifier.acquire().await.expect("notifier conn");
        momo_test_support::bind_workspace(&mut nconn, ws).await;
        let targets = judge_targets(&mut nconn, ws, message_id)
            .await
            .expect("judge_targets");
        targets.into_iter().map(|t| t.member_id).collect()
    }

    async fn approval_for_target(&self, ws: Uuid, admission_id: Uuid, target: Uuid) -> Uuid {
        sqlx::query_scalar(
            "SELECT id FROM approval \
              WHERE workspace_id = $1 \
                AND payload->>'dm_admission_id' = $2 \
                AND payload->'action'->'pins'->>'target' = $3",
        )
        .bind(ws)
        .bind(admission_id.to_string())
        .bind(target.to_string())
        .fetch_one(&self.su)
        .await
        .expect("approval card for target")
    }
}

// ---------------------------------------------------------------------------
// 1. D9 ① · ② · ④(dm_closure) · ⑥ · ⑦ · ADR-0128 D4
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 · ADR-0128 D4)"]
async fn group_dm_leave_allows_group_refuses_1to1_keeps_dm_key_and_clears_only_own_closure() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("leave-basic").await;
    let ws_other = w.workspace("leave-other-tenant").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let outsider_tenant = w.human(ws_other, "owner", "외부인").await;
    let (bot, _) = w.seed_managed_agent(ws, alice.id, "팀봇").await;
    let bot_bearer = w
        .seed_agent_bearer(ws, bot, &["messages:read", "messages:write"])
        .await;

    // --- 1:1 DM leave remains forbidden (403, ADR-0128 D4 · ADR-0221 D9 ①) ---
    let (open_st, dm1_body) = w
        .req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &alice.token,
            Some(json!({ "memberId": bob.id.to_string() })),
        )
        .await;
    assert!(open_st == 200 || open_st == 201, "open 1:1: {dm1_body}");
    let dm_1to1 = Uuid::parse_str(dm1_body["channel"]["id"].as_str().expect("1:1 id")).unwrap();
    let (st_1to1, body_1to1) = w.leave_channel(ws, dm_1to1, &bob).await;
    assert_eq!(st_1to1, 403, "1:1 DM leave must remain 403: {body_1to1}");
    assert_eq!(
        body_1to1["error"]["message"],
        json!("direct message channels cannot be left")
    );
    let dm1_left: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
        "SELECT left_at FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(dm_1to1)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(dm1_left.is_none(), "1:1 membership stays active");

    // --- Group DM (`group:<id>`) leave ---
    let req_id = format!("req-leave-{}", Uuid::new_v4().simple());
    let (st_create, created) = w
        .create_group_dm(ws, &alice, &[bob.id, carol.id], Some("점심 모임"), &req_id)
        .await;
    assert_eq!(st_create, 201, "create group dm: {created}");
    let ch = Uuid::parse_str(created["channel"]["id"].as_str().expect("ch id")).unwrap();
    let expected_group_key = format!("group:{ch}");
    w.send_text(ws, ch, &alice, "오늘 뭐 먹을까요").await;

    // Negative controls: agent bearer & cross-workspace human refused.
    let (st_agent, _) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{ch}/members/me"),
            &bot_bearer,
            None,
        )
        .await;
    assert_eq!(st_agent, 403, "agent bearer cannot leave group DM");
    let (st_xws, _) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{ch}/members/me"),
            &outsider_tenant.token,
            None,
        )
        .await;
    assert_eq!(
        st_xws, 403,
        "other workspace human cannot cross tenant boundary"
    );

    // Both Bob and Carol hold `dm_closure` rows before Bob leaves.
    for who in [&bob, &carol] {
        let (st_close, close_body) = w
            .req(
                Method::PUT,
                &format!("/v1/workspaces/{ws}/channels/{ch}/closure"),
                &who.token,
                Some(json!({ "seenSeq": 2 })),
            )
            .await;
        assert_eq!(st_close, 204, "seed dm_closure: {close_body}");
    }

    // Bob leaves the group DM.
    let (st_leave, leave_body) = w.leave_channel(ws, ch, &bob).await;
    assert_eq!(st_leave, 200, "group DM leave succeeds: {leave_body}");
    assert_eq!(leave_body["archived"], json!(false));

    // Verify DB state: left_at set, dm_key unchanged, member_left system line, dm_closure cleared for Bob only.
    let (dm_key, archived_at): (Option<String>, Option<chrono::DateTime<chrono::Utc>>) =
        sqlx::query_as("SELECT dm_key, archived_at FROM channel WHERE id = $1")
            .bind(ch)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        dm_key.as_deref(),
        Some(expected_group_key.as_str()),
        "dm_key stays group:<id>"
    );
    assert!(archived_at.is_none(), "room stays open while humans remain");

    let (msg_body, msg_props): (Option<String>, Value) = sqlx::query_as(
        "SELECT body, props FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND type = 'system' \
            AND props->>'kind' = $3 \
          ORDER BY seq DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(DM_SYSTEM_KIND_MEMBER_LEFT)
    .fetch_one(&w.su)
    .await
    .expect("member_left system line written");
    assert_eq!(msg_body.as_deref(), Some("밥님이 나갔어요"));
    assert_eq!(msg_props["kind"], json!(DM_SYSTEM_KIND_MEMBER_LEFT));
    assert_eq!(msg_props["actor_member_id"], json!(bob.id.to_string()));

    let bob_closures: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dm_closure WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let carol_closures: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dm_closure WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(carol.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(bob_closures, 0, "leaver's dm_closure row is deleted");
    assert_eq!(
        carol_closures, 1,
        "other participant's dm_closure row stays intact"
    );

    // Repeat leave by Bob -> 404, no extra system line.
    let (st_again, _) = w.leave_channel(ws, ch, &bob).await;
    assert_eq!(st_again, 404, "departed member leaving again is 404");

    // D9 ⑦: creating a new group DM with the same people creates a brand-new room;
    // Bob's old membership stays departed.
    let (st_new, created2) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id],
            Some("새 모임"),
            &format!("req-new-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_new, 201, "recreate group DM: {created2}");
    let ch2 = Uuid::parse_str(created2["channel"]["id"].as_str().unwrap()).unwrap();
    assert_ne!(ch, ch2, "always a new room");
    let bob_old_left: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
        "SELECT left_at FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(bob_old_left.is_some(), "Bob stays departed in the old room");

    // D2 replay: creator leaves old room, then replays original `clientRequestId` -> 409 without room info.
    let (st_alice_leave, _) = w.leave_channel(ws, ch, &alice).await;
    assert_eq!(st_alice_leave, 200);
    let (st_replay, replay_body) = w
        .create_group_dm(ws, &alice, &[bob.id, carol.id], Some("점심 모임"), &req_id)
        .await;
    assert_eq!(
        st_replay, 409,
        "replay after creator left must be 409: {replay_body}"
    );
    assert!(
        replay_body.get("channel").is_none(),
        "409 must not leak channel"
    );

    // --- D9 ② & ⑥: `admitted:<id>` room keeps key on human leave; remaining human removes agent; 156 blocks agent write ---
    let (st_adm_ch, adm_created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id, bot],
            None,
            &format!("req-admitted-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_adm_ch, 201, "create group dm with agent: {adm_created}");
    let ch_adm = Uuid::parse_str(adm_created["channel"]["id"].as_str().unwrap()).unwrap();
    let admission_id = Uuid::parse_str(
        adm_created["agentRequests"][0]["admissionId"]
            .as_str()
            .expect("admissionId"),
    )
    .unwrap();
    for voter in [&bob, &carol] {
        let card = w.approval_for_target(ws, admission_id, voter.id).await;
        let (vs, vb) = w.decide(ws, card, voter, true).await;
        assert_eq!(vs, 200, "consent vote: {vb}");
    }
    let expected_admitted_key = format!("admitted:{ch_adm}");
    let key_before: Option<String> = sqlx::query_scalar("SELECT dm_key FROM channel WHERE id = $1")
        .bind(ch_adm)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(key_before.as_deref(), Some(expected_admitted_key.as_str()));

    // Carol leaves: key stays `admitted:<id>`, bot stays seated!
    let (st_carol_leave, carol_leave_body) = w.leave_channel(ws, ch_adm, &carol).await;
    assert_eq!(st_carol_leave, 200, "{carol_leave_body}");
    assert_eq!(carol_leave_body["archived"], json!(false));
    let key_after: Option<String> = sqlx::query_scalar("SELECT dm_key FROM channel WHERE id = $1")
        .bind(ch_adm)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(
        key_after.as_deref(),
        Some(expected_admitted_key.as_str()),
        "dm_key stays admitted:<id> after human leave"
    );

    // Remaining human (Alice) can still remove the seated agent (D9 ②).
    let (st_rem, rem_body) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{ch_adm}/dm-agents/{bot}"),
            &alice.token,
            None,
        )
        .await;
    assert_eq!(
        st_rem, 200,
        "remove seated agent after human left: {rem_body}"
    );
    assert_eq!(rem_body["removed"], json!(true));

    // The two remaining people are notified by the same transaction that ended the seat.
    let recipients: Vec<Uuid> = sqlx::query_scalar(
        "SELECT o.partition_key FROM membership ms \
           JOIN outbox o ON o.workspace_id = ms.workspace_id AND o.xmin = ms.xmin \
          WHERE ms.workspace_id = $1 AND ms.channel_id = $2 AND ms.member_id = $3 \
            AND ms.left_at IS NOT NULL AND o.payload #>> '{data,type}' = 'dm.members.changed' \
            AND o.payload #>> '{data,payload,channel_id}' = upper(ms.channel_id::text) \
          ORDER BY o.partition_key",
    )
    .bind(ws)
    .bind(ch_adm)
    .bind(bot)
    .fetch_all(&w.su)
    .await
    .unwrap();
    let mut remaining = [alice.id, bob.id];
    remaining.sort();
    assert_eq!(recipients, remaining);

    // D9 ⑥: removed agent attempting direct SQL INSERT INTO message as `momo_app` is blocked by 156/203 guard (42501).
    let write_err = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query(
                "INSERT INTO message (workspace_id, channel_id, seq, author_member_id, type, body) \
                 VALUES ($1, $2, 999, $3, 'text', 'unauthorized agent write')",
            )
            .bind(ws)
            .bind(ch_adm)
            .bind(bot)
            .execute(&mut *conn)
            .await?;
            Ok::<(), momo_db::DbError>(())
        })
    })
    .await
    .expect_err("removed agent INSERT must fail 156/203 guard");
    let err_str = write_err.to_string();
    assert!(
        err_str.contains("42501") || err_str.contains("not an active DM member"),
        "expected SQLSTATE 42501 guard error, got: {err_str}"
    );
}

// ---------------------------------------------------------------------------
// 2. D9 ③ — Pending admission cancelled on leave; late vote refused without 500
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 ③)"]
async fn group_dm_leave_cancels_pending_admissions_and_late_vote_is_refused_without_500() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("leave-pending-adm").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bot, bot_handle) = w.seed_managed_agent(ws, alice.id, "루나").await;

    // Part A: pre-admission request created with group DM.
    let (st_create, created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id, bot],
            None,
            &format!("req-pend-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_create, 201, "{created}");
    let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
    let admission_id =
        Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
    let bob_card = w.approval_for_target(ws, admission_id, bob.id).await;
    let carol_card = w.approval_for_target(ws, admission_id, carol.id).await;

    // Bob approves first; Carol's card is still pending.
    let (st_bob_vote, bob_vote_body) = w.decide(ws, bob_card, &bob, true).await;
    assert_eq!(st_bob_vote, 200, "{bob_vote_body}");

    // Now Alice leaves while Carol's card is still pending.
    let (st_leave, leave_body) = w.leave_channel(ws, ch, &alice).await;
    assert_eq!(st_leave, 200, "{leave_body}");
    assert_eq!(leave_body["archived"], json!(false));

    // Verify: admission revoked, Carol's card cancelled + props patched, held run cancelled, bot unseated.
    let (admitted_at, revoked_at): (
        Option<chrono::DateTime<chrono::Utc>>,
        Option<chrono::DateTime<chrono::Utc>>,
    ) = sqlx::query_as("SELECT admitted_at, revoked_at FROM dm_agent_admission WHERE id = $1")
        .bind(admission_id)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert!(admitted_at.is_none());
    assert!(
        revoked_at.is_some(),
        "pending admission must be revoked on leave"
    );

    let (carol_status, carol_msg_props): (String, Value) = sqlx::query_as(
        "SELECT a.status::text, m.props \
           FROM approval a JOIN message m ON m.id = a.request_message_id \
          WHERE a.id = $1",
    )
    .bind(carol_card)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(carol_status, "cancelled", "sibling card must be cancelled");
    assert_eq!(carol_msg_props["status"], json!("cancelled"));

    let held_awaiting: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE channel_id = $1 AND status = 'awaiting_approval'",
    )
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(held_awaiting, 0, "held run must be cancelled");

    // Carol tries a late approve on her now-cancelled card -> NOT 500, bot stays unseated!
    let (st_late, late_body) = w.decide(ws, carol_card, &carol, true).await;
    assert_ne!(st_late, 500, "late vote must never 500: {late_body}");
    assert!(
        st_late == 200 || st_late == 403 || st_late == 409,
        "late vote must return terminal/refusal status, got {st_late}: {late_body}"
    );
    if st_late == 200 {
        assert_eq!(late_body["status"], json!("cancelled"), "{late_body}");
    }
    let bot_seats: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL",
    )
    .bind(ws)
    .bind(ch)
    .bind(bot)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(bot_seats, 0, "bot must not be seated after audience left");

    // Part B: `@`-mention pending admission in an existing group DM is also cancelled on leave.
    let dave = w.human(ws, "member", "데이브").await;
    let (st_g2, g2) = w
        .create_group_dm(
            ws,
            &bob,
            &[carol.id, dave.id],
            None,
            &format!("req-mention-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_g2, 201, "{g2}");
    let ch2 = Uuid::parse_str(g2["channel"]["id"].as_str().unwrap()).unwrap();
    w.send_text(ws, ch2, &bob, &format!("@{bot_handle} 도와줘"))
        .await;
    let mention_adm: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission WHERE workspace_id = $1 AND channel_id = $2 AND admitted_at IS NULL AND revoked_at IS NULL",
    )
    .bind(ws)
    .bind(ch2)
    .fetch_one(&w.su)
    .await
    .expect("@-mention raised pending admission");
    let dave_card = w.approval_for_target(ws, mention_adm, dave.id).await;

    let (st_carol_leave, _) = w.leave_channel(ws, ch2, &carol).await;
    assert_eq!(st_carol_leave, 200);
    let dave_card_status: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(dave_card)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(dave_card_status, "cancelled");
    let (st_dave_late, dave_late_body) = w.decide(ws, dave_card, &dave, true).await;
    assert_ne!(st_dave_late, 500, "{dave_late_body}");
}

// ---------------------------------------------------------------------------
// 3. D9 ⑤ & D8 — Last active human archives & ends seated agents; empty room archived on creator leave
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D8 · D9 ⑤)"]
async fn group_dm_leave_last_human_archives_ends_seated_agents_and_handles_empty_room() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("leave-archive").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bot, _) = w.seed_managed_agent(ws, alice.id, "아카이브봇").await;

    // Subcase A: 2 humans + 1 seated agent with an active queued run -> last human leaves -> archive + end seat + cancel run.
    let (st, created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, bot],
            None,
            &format!("req-arch-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
    let adm_id =
        Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
    let bob_card = w.approval_for_target(ws, adm_id, bob.id).await;
    let (vs, vb) = w.decide(ws, bob_card, &bob, true).await;
    assert_eq!(vs, 200, "{vb}");

    // Seed an active running run for the seated bot so we prove archive cancels it.
    let live_run = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, channel_id, agent_member_id, status) \
         VALUES ($1, $2, $3, $4, 'running'::run_status)",
    )
    .bind(live_run)
    .bind(ws)
    .bind(ch)
    .bind(bot)
    .execute(&w.su)
    .await
    .unwrap();

    // First human (Alice) leaves: Bob remains -> NOT archived, bot stays seated, run stays running.
    let (s1, b1) = w.leave_channel(ws, ch, &alice).await;
    assert_eq!(s1, 200, "{b1}");
    assert_eq!(b1["archived"], json!(false));
    let bot_active_mid: bool = sqlx::query_scalar(
        "SELECT left_at IS NULL FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(bot)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(bot_active_mid, "bot stays seated while Bob remains");

    // Last active human (Bob) leaves -> archived = true, bot seat ended, run cancelled, dm_key unchanged!
    let (s2, b2) = w.leave_channel(ws, ch, &bob).await;
    assert_eq!(s2, 200, "{b2}");
    assert_eq!(b2["archived"], json!(true));

    let (archived_at, dm_key): (Option<chrono::DateTime<chrono::Utc>>, Option<String>) =
        sqlx::query_as("SELECT archived_at, dm_key FROM channel WHERE id = $1")
            .bind(ch)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert!(
        archived_at.is_some(),
        "channel must be archived when last active human leaves"
    );
    assert_eq!(
        dm_key.as_deref(),
        Some(format!("admitted:{ch}").as_str()),
        "dm_key immutable on archive"
    );

    let bot_left: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar(
        "SELECT left_at FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(bot)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        bot_left.is_some(),
        "seated agent membership ended on archive"
    );
    let adm_revoked: Option<chrono::DateTime<chrono::Utc>> =
        sqlx::query_scalar("SELECT revoked_at FROM dm_agent_admission WHERE id = $1")
            .bind(adm_id)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert!(
        adm_revoked.is_some(),
        "seated agent admission revoked on archive"
    );
    let run_status: String = sqlx::query_scalar("SELECT status::text FROM agent_run WHERE id = $1")
        .bind(live_run)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(
        run_status, "cancelled",
        "seated agent run cancelled on archive"
    );

    // Subcase B: empty room (`last_readable_seq = 0`, no readable messages) archived when creator leaves (D8 · D9 ⑤).
    let (st_empty, empty_created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id],
            None,
            &format!("req-empty-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_empty, 201, "{empty_created}");
    let ch_empty = Uuid::parse_str(empty_created["channel"]["id"].as_str().unwrap()).unwrap();

    // Verify D8 precondition: `last_readable_seq == 0`, Bob cannot see it in GET /dms, Alice can.
    let readable_seq: i64 =
        sqlx::query_scalar("SELECT last_readable_seq FROM channel_seq WHERE channel_id = $1")
            .bind(ch_empty)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(readable_seq, 0);
    let (_, bob_dms) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &bob.token,
            None,
        )
        .await;
    assert!(
        !bob_dms["channels"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["id"] == json!(ch_empty.to_string())),
        "empty group DM hidden from non-creator before leave"
    );

    // Non-creator leaving an empty room does NOT archive it while creator stays; creator leaving DOES archive it.
    let (st_bob_empty, bob_empty_body) = w.leave_channel(ws, ch_empty, &bob).await;
    assert_eq!(st_bob_empty, 200, "{bob_empty_body}");
    assert_eq!(bob_empty_body["archived"], json!(false));

    let (st_alice_empty, alice_empty_body) = w.leave_channel(ws, ch_empty, &alice).await;
    assert_eq!(st_alice_empty, 200, "{alice_empty_body}");
    assert_eq!(
        alice_empty_body["archived"],
        json!(true),
        "empty group DM must archive when creator leaves even if unseen recipient membership rows exist"
    );
    let (empty_archived_at, empty_key): (Option<chrono::DateTime<chrono::Utc>>, Option<String>) =
        sqlx::query_as("SELECT archived_at, dm_key FROM channel WHERE id = $1")
            .bind(ch_empty)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert!(empty_archived_at.is_some());
    assert_eq!(
        empty_key.as_deref(),
        Some(format!("group:{ch_empty}").as_str())
    );
}

// ---------------------------------------------------------------------------
// 4. D9 ④ & D12 — Departed member sees 0 history/threads/attachments/search/push/inbox & subscribe denied
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 ④ · D12)"]
async fn group_dm_departed_member_gets_zero_history_threads_attachments_search_push_inbox_and_subscribe_denied(
) {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("leave-exclusion").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bot, _) = w.seed_managed_agent(ws, alice.id, "조용한봇").await;

    for person in [&alice, &bob, &carol] {
        w.seed_push_device(ws, person.id).await;
    }
    w.seed_push_device(ws, bot).await;

    let (st, created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id, bot],
            Some("기밀 논의"),
            &format!("req-excl-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
    let adm_id =
        Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
    for voter in [&bob, &carol] {
        let card = w.approval_for_target(ws, adm_id, voter.id).await;
        let (vs, _) = w.decide(ws, card, voter, true).await;
        assert_eq!(vs, 200);
    }

    // Seed attachment + root message + thread reply BEFORE Bob leaves.
    let att_id = w
        .upload_file(
            ws,
            ch,
            &alice,
            "secret-note.txt",
            b"secret attachment bytes 5392",
        )
        .await;
    let (st_root, root_body) = w
        .send_message(
            ws,
            ch,
            &alice,
            json!({
                "clientMsgId": Uuid::new_v4().to_string(),
                "body": "사전비밀토큰_5392 첨부 확인",
                "attachmentIds": [att_id],
            }),
        )
        .await;
    assert_eq!(st_root, 201, "send root with attachment: {root_body}");
    let root_id = Uuid::parse_str(root_body["id"].as_str().unwrap()).unwrap();

    let (st_reply, reply_body) = w
        .send_message(
            ws,
            ch,
            &alice,
            json!({
                "clientMsgId": Uuid::new_v4().to_string(),
                "body": "스레드비밀토큰_5392 답글",
                "rootId": root_id.to_string(),
            }),
        )
        .await;
    assert_eq!(st_reply, 201, "send thread reply: {reply_body}");

    // --- Positive controls BEFORE Bob leaves ---
    let (st_h_pre, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(
        st_h_pre, 200,
        "positive control: Bob reads history before leave"
    );
    let (st_t_pre, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages/{root_id}/replies"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(
        st_t_pre, 200,
        "positive control: Bob reads thread before leave"
    );
    let att_pre = w
        .http
        .get(w.url(format!(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/content"
        )))
        .bearer_auth(&bob.token)
        .send()
        .await
        .expect("att pre");
    assert_eq!(
        att_pre.status().as_u16(),
        200,
        "positive control: Bob downloads attachment before leave"
    );
    let (_, search_pre) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/search/messages?q=%EC%82%AC%EC%A0%84%EB%B9%84%EB%B0%80%ED%86%A0%ED%81%B0_5392"),
            &bob.token,
            None,
        )
        .await;
    assert!(
        !search_pre["hits"].as_array().unwrap_or(&vec![]).is_empty(),
        "positive control: Bob finds pre-leave message in search: {search_pre}"
    );
    let (_, inbox_pre) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &bob.token,
            None,
        )
        .await;
    assert!(
        inbox_pre["items"]
            .as_array()
            .unwrap_or(&vec![])
            .iter()
            .any(|i| i["channel"]["id"] == json!(ch.to_string())),
        "positive control: Bob has inbox items from the group DM before leave: {inbox_pre}"
    );
    let push_pre = w.judge_push_recipients(ws, root_id).await;
    assert_eq!(
        push_pre,
        BTreeSet::from([bob.id, carol.id]),
        "positive control (D12): active humans minus author, excluding seated agent"
    );
    let sub_pre = w.subscribe_proxy(ws, ch, &bob).await;
    assert!(
        sub_pre.get("result").is_some(),
        "positive control: subscribe allowed before leave: {sub_pre}"
    );

    // --- Bob leaves ---
    let (st_leave, _) = w.leave_channel(ws, ch, &bob).await;
    assert_eq!(st_leave, 200);

    // D12: the `member_left` system line itself produces 0 push targets!
    let left_msg_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM message WHERE workspace_id = $1 AND channel_id = $2 AND props->>'kind' = $3 ORDER BY seq DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(DM_SYSTEM_KIND_MEMBER_LEFT)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let push_left_sys = w.judge_push_recipients(ws, left_msg_id).await;
    assert!(
        push_left_sys.is_empty(),
        "D12: member_left system line must produce 0 push targets: {push_left_sys:?}"
    );

    // Alice posts a new message after Bob left.
    let post_msg_id = w
        .send_text(ws, ch, &alice, "나간뒤비밀토큰_5392 새 글")
        .await;

    // --- Negative controls for Bob (departed) + positive controls for Carol (still active) ---
    // 1. History GET
    let (st_h_bob, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_h_bob, 403, "departed member history GET refused");
    let (st_h_carol, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &carol.token,
            None,
        )
        .await;
    assert_eq!(st_h_carol, 200, "remaining member reads history");

    // 2. Write POST
    let (st_send_bob, _) = w
        .send_message(
            ws,
            ch,
            &bob,
            json!({ "clientMsgId": Uuid::new_v4().to_string(), "body": "침입" }),
        )
        .await;
    assert_eq!(st_send_bob, 403, "departed member send refused");

    // 3. Thread replies GET
    let (st_t_bob, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages/{root_id}/replies"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_t_bob, 403, "departed member thread GET refused");
    let (st_t_carol, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages/{root_id}/replies"),
            &carol.token,
            None,
        )
        .await;
    assert_eq!(st_t_carol, 200);

    // 4. Attachments GET (content & media list)
    let att_bob = w
        .http
        .get(w.url(format!(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/content"
        )))
        .bearer_auth(&bob.token)
        .send()
        .await
        .expect("att bob");
    assert_eq!(
        att_bob.status().as_u16(),
        403,
        "departed member attachment content refused"
    );
    let att_carol = w
        .http
        .get(w.url(format!(
            "/v1/workspaces/{ws}/channels/{ch}/attachments/{att_id}/content"
        )))
        .bearer_auth(&carol.token)
        .send()
        .await
        .expect("att carol");
    assert_eq!(
        att_carol.status().as_u16(),
        200,
        "remaining member downloads attachment"
    );

    // 5. Search (workspace-wide pre-leave & post-leave + channel-scoped)
    for needle_enc in [
        "%EC%82%AC%EC%A0%84%EB%B9%84%EB%B0%80%ED%86%A0%ED%81%B0_5392",
        "%EB%82%98%EA%B0%84%EB%92%A4%EB%B9%84%EB%B0%80%ED%86%A0%ED%81%B0_5392",
    ] {
        let (_, sb) = w
            .req(
                Method::GET,
                &format!("/v1/workspaces/{ws}/search/messages?q={needle_enc}"),
                &bob.token,
                None,
            )
            .await;
        assert!(
            sb["hits"].as_array().unwrap_or(&vec![]).is_empty(),
            "departed member search hits must be 0: {sb}"
        );
        let (_, sc) = w
            .req(
                Method::GET,
                &format!("/v1/workspaces/{ws}/search/messages?q={needle_enc}"),
                &carol.token,
                None,
            )
            .await;
        assert!(
            !sc["hits"].as_array().unwrap_or(&vec![]).is_empty(),
            "remaining member search still finds hits: {sc}"
        );
    }
    let (st_ch_search_bob, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/search/messages?q=%EC%82%AC%EC%A0%84%EB%B9%84%EB%B0%80%ED%86%A0%ED%81%B0_5392&channel={ch}"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(
        st_ch_search_bob, 404,
        "departed member channel-scoped search is 404"
    );

    // 6. Inbox (both pre-leave & post-leave items = 0 for Bob; Carol keeps hers)
    let (_, inbox_bob) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &bob.token,
            None,
        )
        .await;
    assert!(
        !inbox_bob["items"]
            .as_array()
            .unwrap_or(&vec![])
            .iter()
            .any(|i| i["channel"]["id"] == json!(ch.to_string())),
        "departed member inbox items for left group DM must be 0: {inbox_bob}"
    );
    let (_, inbox_carol) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &carol.token,
            None,
        )
        .await;
    assert!(
        inbox_carol["items"]
            .as_array()
            .unwrap_or(&vec![])
            .iter()
            .any(|i| i["message"]["id"] == json!(post_msg_id.to_string())),
        "remaining member receives post-leave inbox item: {inbox_carol}"
    );

    // 7. Push judgment on post-leave message: Carol only (Bob & bot excluded)
    let push_post = w.judge_push_recipients(ws, post_msg_id).await;
    assert_eq!(
        push_post,
        BTreeSet::from([carol.id]),
        "D9 ④ · D12: departed member and agent get 0 push targets"
    );

    // 8. Realtime subscribe proxy refuses new subscription for Bob; allows Carol.
    let sub_bob = w.subscribe_proxy(ws, ch, &bob).await;
    assert!(
        sub_bob.get("result").is_none(),
        "departed member subscribe must be denied: {sub_bob}"
    );
    assert_eq!(sub_bob["error"]["code"], json!(403), "{sub_bob}");
    assert_eq!(
        sub_bob["error"]["message"],
        json!("not a member of this channel"),
        "{sub_bob}"
    );
    let sub_carol = w.subscribe_proxy(ws, ch, &carol).await;
    assert!(
        sub_carol.get("result").is_some(),
        "remaining member subscribe allowed: {sub_carol}"
    );

    // 9. DM list hides room from Bob and removes Bob from memberIds for Carol.
    let (_, bob_dms) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &bob.token,
            None,
        )
        .await;
    assert!(!bob_dms["channels"]
        .as_array()
        .unwrap()
        .iter()
        .any(|c| c["id"] == json!(ch.to_string())));
    let (_, carol_dms) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &carol.token,
            None,
        )
        .await;
    let carol_room = carol_dms["channels"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["id"] == json!(ch.to_string()))
        .expect("Carol still lists room");
    let member_ids: Vec<&str> = carol_room["memberIds"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(!member_ids.contains(&bob.id.to_string().as_str()));
}

// ---------------------------------------------------------------------------
// 5. D10 — Non-participant admin 404 & workspace removal excludes everywhere
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D10)"]
async fn group_dm_permissions_non_participant_admin_404_and_workspace_removal_excludes_everywhere()
{
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("leave-d10").await;

    let owner = w.human(ws, "owner", "오너").await;
    let admin_outsider = w.human(ws, "admin", "비참여관리자").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bot, _) = w.seed_managed_agent(ws, owner.id, "봇").await;

    for p in [&owner, &bob, &carol] {
        w.seed_push_device(ws, p.id).await;
    }

    let (st, created) = w
        .create_group_dm(
            ws,
            &owner,
            &[bob.id, carol.id, bot],
            Some("팀 대화"),
            &format!("req-d10-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
    let adm_id =
        Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
    for voter in [&bob, &carol] {
        let card = w.approval_for_target(ws, adm_id, voter.id).await;
        let (vs, _) = w.decide(ws, card, voter, true).await;
        assert_eq!(vs, 200);
    }

    // Non-participant admin gets 404 on rename, leave, and agent removal, and 403 on history.
    let (st_ren, _) = w
        .req(
            Method::PATCH,
            &format!("/v1/workspaces/{ws}/dms/{ch}"),
            &admin_outsider.token,
            Some(json!({ "name": "관리자변경" })),
        )
        .await;
    assert_eq!(st_ren, 404, "non-participant admin rename must be 404");

    let (st_lv, _) = w.leave_channel(ws, ch, &admin_outsider).await;
    assert_eq!(st_lv, 404, "non-participant admin leave must be 404");

    let (st_rm_ag, _) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{ch}/dm-agents/{bot}"),
            &admin_outsider.token,
            None,
        )
        .await;
    assert_eq!(
        st_rm_ag, 404,
        "non-participant admin agent remove must be 404"
    );

    let (st_hist, _) = w
        .req(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            &admin_outsider.token,
            None,
        )
        .await;
    assert_eq!(
        st_hist, 403,
        "non-participant admin cannot read group DM history"
    );

    // Workspace removal (ADR-0128 D3) removes Carol from every group DM.
    let count_before: i64 = sqlx::query_scalar("SELECT public.dm_active_member_count($1, $2)")
        .bind(ws)
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(count_before, 4, "owner + bob + carol + bot");

    let (st_kick, kick_body) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/members/{}", carol.id),
            &owner.token,
            Some(json!({})),
        )
        .await;
    assert_eq!(st_kick, 200, "workspace member removal: {kick_body}");

    let count_after: i64 = sqlx::query_scalar("SELECT public.dm_active_member_count($1, $2)")
        .bind(ws)
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(
        count_after, 3,
        "removed member dropped from dm_active_member_count"
    );

    let msg_after_kick = w.send_text(ws, ch, &owner, "추방 뒤 메시지").await;
    let push_targets = w.judge_push_recipients(ws, msg_after_kick).await;
    assert_eq!(
        push_targets,
        BTreeSet::from([bob.id]),
        "removed member excluded from push"
    );

    let carol_inbox_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM inbox_item WHERE workspace_id = $1 AND message_id = $2 AND member_id = $3",
    )
    .bind(ws)
    .bind(msg_after_kick)
    .bind(carol.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        carol_inbox_rows, 0,
        "removed member excluded from inbox projection"
    );
}

// ---------------------------------------------------------------------------
// 6. D9 ⑧ part 1 — Concurrent last-two-humans leave = archive ONCE & end agent seat
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 ⑧)"]
async fn group_dm_concurrent_last_two_humans_leave_archives_once_and_ends_agent_seat() {
    let _guard = test_lock().await;
    let w = Arc::new(World::boot().await);
    let ws = w.workspace("leave-race-last2").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let (bot, _) = w.seed_managed_agent(ws, alice.id, "경합봇").await;

    for round in 0..5 {
        let (st, created) = w
            .create_group_dm(
                ws,
                &alice,
                &[bob.id, bot],
                None,
                &format!("req-race2-{round}-{}", Uuid::new_v4().simple()),
            )
            .await;
        assert_eq!(st, 201, "round {round}: {created}");
        let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
        let adm_id =
            Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
        let bob_card = w.approval_for_target(ws, adm_id, bob.id).await;
        let (vs, vb) = w.decide(ws, bob_card, &bob, true).await;
        assert_eq!(vs, 200, "round {round} consent: {vb}");

        let barrier = Arc::new(Barrier::new(2));
        let (w1, w2) = (w.clone(), w.clone());
        let (b1, b2) = (barrier.clone(), barrier.clone());
        let (a_c, b_c) = (alice.clone(), bob.clone());

        let t1 = tokio::spawn(async move {
            b1.wait().await;
            w1.leave_channel(ws, ch, &a_c).await
        });
        let t2 = tokio::spawn(async move {
            b2.wait().await;
            w2.leave_channel(ws, ch, &b_c).await
        });
        let (r1_join, r2_join) = tokio::join!(t1, t2);
        let (s1, r1) = r1_join.expect("join t1");
        let (s2, r2) = r2_join.expect("join t2");

        assert_eq!(s1, 200, "round {round} alice leave: {r1}");
        assert_eq!(s2, 200, "round {round} bob leave: {r2}");
        let arch1 = r1["archived"].as_bool().expect("arch1 bool");
        let arch2 = r2["archived"].as_bool().expect("arch2 bool");
        assert_ne!(
            arch1, arch2,
            "round {round}: exactly one of the last two leavers must archive (got {arch1}, {arch2})"
        );

        let archive_audits: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_log \
              WHERE workspace_id = $1 AND action = 'channel.left' \
                AND target_id = $2 AND detail->>'archived' = 'true'",
        )
        .bind(ws)
        .bind(ch)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert_eq!(
            archive_audits, 1,
            "round {round}: archived audit count must be 1"
        );

        let (archived_at, dm_key): (Option<chrono::DateTime<chrono::Utc>>, Option<String>) =
            sqlx::query_as("SELECT archived_at, dm_key FROM channel WHERE id = $1")
                .bind(ch)
                .fetch_one(&w.su)
                .await
                .unwrap();
        assert!(archived_at.is_some());
        assert_eq!(dm_key.as_deref(), Some(format!("admitted:{ch}").as_str()));

        let bot_active: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL",
        )
        .bind(ws)
        .bind(ch)
        .bind(bot)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert_eq!(bot_active, 0, "round {round}: seated agent must be removed");
    }
}

// ---------------------------------------------------------------------------
// 7. D9 ⑧ part 2 — Concurrent send + leave repeated 0 deadlocks + deterministic lock-order proof
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 ⑧ lock order)"]
async fn group_dm_concurrent_send_and_leave_repeated_zero_deadlocks_and_lock_order_proof() {
    let _guard = test_lock().await;
    let w = Arc::new(World::boot().await);
    let ws = w.workspace("leave-lock-order").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let dave = w.human(ws, "member", "데이브").await;
    let (hosted_bot, hosted_handle, _) = w.seed_hosted_agent(ws, alice.id, "호스트봇").await;

    // --- Part A: Deterministic lock-order barrier proof ---
    // Hold `channel_seq FOR UPDATE` in a barrier tx, spawn HTTP leave, and verify that
    // the blocked leave has NOT acquired locks on `membership` or `channel` yet!
    // Reversing the lock order in `leave_group_dm_in_tx` turns this deterministically RED (55P03).
    let (st_bar, bar_created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id],
            None,
            &format!("req-barrier-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_bar, 201, "{bar_created}");
    let ch_bar = Uuid::parse_str(bar_created["channel"]["id"].as_str().unwrap()).unwrap();
    w.send_text(ws, ch_bar, &alice, "잠금 순서 증명").await;

    let mut barrier_tx = w.app.begin().await.expect("begin barrier tx");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *barrier_tx)
        .await
        .unwrap();
    sqlx::query(
        "SELECT channel_id FROM channel_seq WHERE workspace_id = $1 AND channel_id = $2 FOR UPDATE",
    )
    .bind(ws)
    .bind(ch_bar)
    .fetch_one(&mut *barrier_tx)
    .await
    .expect("lock channel_seq in barrier tx");

    let w_leave = w.clone();
    let bob_clone = bob.clone();
    let leave_handle =
        tokio::spawn(async move { w_leave.leave_channel(ws, ch_bar, &bob_clone).await });

    // Give the HTTP leave time to pass preflight and park on `channel_seq FOR UPDATE`.
    tokio::time::sleep(Duration::from_millis(150)).await;

    // If `leave_group_dm_in_tx` locked `channel` or `membership` before `channel_seq`,
    // these `NOWAIT` locks fail with SQLSTATE 55P03 (lock_not_available).
    sqlx::query("SELECT id FROM channel WHERE workspace_id = $1 AND id = $2 FOR UPDATE NOWAIT")
        .bind(ws)
        .bind(ch_bar)
        .fetch_one(&mut *barrier_tx)
        .await
        .expect("leave must NOT lock channel before channel_seq");
    sqlx::query(
        "SELECT id FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 FOR UPDATE NOWAIT",
    )
    .bind(ws)
    .bind(ch_bar)
    .bind(bob.id)
    .fetch_one(&mut *barrier_tx)
    .await
    .expect("leave must NOT lock membership before channel_seq");

    barrier_tx.commit().await.expect("release barrier tx");
    let (st_bar_leave, body_bar_leave) = leave_handle.await.expect("join leave");
    assert_eq!(
        st_bar_leave, 200,
        "leave completes once barrier releases: {body_bar_leave}"
    );

    // --- Part B: Repeated concurrent send (with seated hosted agent) + leave = 0 deadlocks (0 500s) ---
    for round in 0..6 {
        let (st, created) = w
            .create_group_dm(
                ws,
                &alice,
                &[bob.id, carol.id, dave.id, hosted_bot],
                None,
                &format!("req-stress-{round}-{}", Uuid::new_v4().simple()),
            )
            .await;
        assert_eq!(st, 201, "stress round {round}: {created}");
        let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
        let adm_id =
            Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
        for voter in [&bob, &carol, &dave] {
            let card = w.approval_for_target(ws, adm_id, voter.id).await;
            let (vs, vb) = w.decide(ws, card, voter, true).await;
            assert_eq!(vs, 200, "stress round {round} consent: {vb}");
        }

        let barrier = Arc::new(Barrier::new(4));
        let mut tasks = Vec::new();
        for (i, sender) in [alice.clone(), bob.clone()].into_iter().enumerate() {
            let ww = w.clone();
            let bb = barrier.clone();
            let handle = hosted_handle.clone();
            tasks.push(tokio::spawn(async move {
                bb.wait().await;
                ww.send_message(
                    ws,
                    ch,
                    &sender,
                    json!({
                        "clientMsgId": Uuid::new_v4().to_string(),
                        "body": format!("@{handle} 동시 전송 {round}-{i}"),
                    }),
                )
                .await
            }));
        }
        for leaver in [carol.clone(), dave.clone()] {
            let ww = w.clone();
            let bb = barrier.clone();
            tasks.push(tokio::spawn(async move {
                bb.wait().await;
                ww.leave_channel(ws, ch, &leaver).await
            }));
        }
        for task in tasks {
            let (status, body) = task.await.expect("join stress task");
            assert_ne!(
                status, 500,
                "stress round {round}: concurrent send+leave with hosted agent must never 500/deadlock: {body}"
            );
            assert!(
                status == 200 || status == 201 || status == 403 || status == 404,
                "stress round {round}: unexpected status {status}: {body}"
            );
        }
    }
}

// ---------------------------------------------------------------------------
// 8. D9 ⑧ part 3 — Concurrent leave vs last consent vote never returns 500
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 ⑧ leave vs vote)"]
async fn group_dm_concurrent_leave_vs_last_consent_vote_never_returns_500() {
    let _guard = test_lock().await;
    let w = Arc::new(World::boot().await);
    let ws = w.workspace("leave-vs-vote").await;

    let alice = w.human(ws, "owner", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bot, _) = w.seed_managed_agent(ws, alice.id, "투표봇").await;

    // --- Part A: Deterministic approval-before-channel_seq barrier proof ---
    // Hold `approval FOR UPDATE` (as `approvals.rs` does before calling `vote_in_tx`), spawn leave,
    // and prove leave waits on `approval` without holding `channel_seq` yet.
    let (st_b, b_created) = w
        .create_group_dm(
            ws,
            &alice,
            &[bob.id, carol.id, bot],
            None,
            &format!("req-vote-bar-{}", Uuid::new_v4().simple()),
        )
        .await;
    assert_eq!(st_b, 201, "{b_created}");
    let ch_b = Uuid::parse_str(b_created["channel"]["id"].as_str().unwrap()).unwrap();
    let adm_b = Uuid::parse_str(
        b_created["agentRequests"][0]["admissionId"]
            .as_str()
            .unwrap(),
    )
    .unwrap();
    let carol_card_b = w.approval_for_target(ws, adm_b, carol.id).await;

    let mut vote_barrier = w.app.begin().await.expect("begin vote barrier");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *vote_barrier)
        .await
        .unwrap();
    sqlx::query("SELECT id FROM approval WHERE workspace_id = $1 AND id = $2 FOR UPDATE")
        .bind(ws)
        .bind(carol_card_b)
        .fetch_one(&mut *vote_barrier)
        .await
        .expect("lock approval in vote barrier");

    let w_lv = w.clone();
    let bob_c = bob.clone();
    let leave_task = tokio::spawn(async move { w_lv.leave_channel(ws, ch_b, &bob_c).await });
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Removing `lock_pending_admission_cards_in_tx` before `channel_seq` turns this RED (55P03).
    sqlx::query("SELECT channel_id FROM channel_seq WHERE workspace_id = $1 AND channel_id = $2 FOR UPDATE NOWAIT")
        .bind(ws)
        .bind(ch_b)
        .fetch_one(&mut *vote_barrier)
        .await
        .expect("leave must lock pending admission approval cards BEFORE channel_seq");

    vote_barrier.commit().await.expect("release vote barrier");
    let (st_lv_b, body_lv_b) = leave_task.await.expect("join leave");
    assert_eq!(st_lv_b, 200, "{body_lv_b}");

    // --- Part B: Repeated concurrent leave vs final consent vote ---
    for round in 0..6 {
        let (st, created) = w
            .create_group_dm(
                ws,
                &alice,
                &[bob.id, carol.id, bot],
                None,
                &format!("req-lv-vote-{round}-{}", Uuid::new_v4().simple()),
            )
            .await;
        assert_eq!(st, 201, "round {round}: {created}");
        let ch = Uuid::parse_str(created["channel"]["id"].as_str().unwrap()).unwrap();
        let adm_id =
            Uuid::parse_str(created["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
        let bob_card = w.approval_for_target(ws, adm_id, bob.id).await;
        let carol_card = w.approval_for_target(ws, adm_id, carol.id).await;

        // Bob approves first so Carol's vote is the FINAL consent vote.
        let (s_bob, b_bob) = w.decide(ws, bob_card, &bob, true).await;
        assert_eq!(s_bob, 200, "round {round} bob vote: {b_bob}");

        let barrier = Arc::new(Barrier::new(2));
        let (w1, w2) = (w.clone(), w.clone());
        let (b1, b2) = (barrier.clone(), barrier.clone());
        let (a_c, c_c) = (alice.clone(), carol.clone());

        let t_leave = tokio::spawn(async move {
            b1.wait().await;
            w1.leave_channel(ws, ch, &a_c).await
        });
        let t_vote = tokio::spawn(async move {
            b2.wait().await;
            w2.decide(ws, carol_card, &c_c, true).await
        });
        let (r_leave, r_vote) = tokio::join!(t_leave, t_vote);
        let (st_leave, body_leave) = r_leave.expect("join leave");
        let (st_vote, body_vote) = r_vote.expect("join vote");

        assert_eq!(st_leave, 200, "round {round} leave: {body_leave}");
        assert_ne!(
            st_vote, 500,
            "round {round} vote must never 500: {body_vote}"
        );
        assert!(
            st_vote == 200 || st_vote == 403 || st_vote == 409,
            "round {round} vote status {st_vote}: {body_vote}"
        );

        let (admitted_at, revoked_at): (
            Option<chrono::DateTime<chrono::Utc>>,
            Option<chrono::DateTime<chrono::Utc>>,
        ) = sqlx::query_as("SELECT admitted_at, revoked_at FROM dm_agent_admission WHERE id = $1")
            .bind(adm_id)
            .fetch_one(&w.su)
            .await
            .unwrap();
        let bot_seated: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM membership WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL)",
        )
        .bind(ws)
        .bind(ch)
        .bind(bot)
        .fetch_one(&w.su)
        .await
        .unwrap();

        // Exactly one of the two valid linearizations:
        // (1) leave won first -> revoked, unseated, vote cancelled/refused
        // (2) vote won first  -> admitted, seated, leave succeeded afterwards
        assert_ne!(
            admitted_at.is_some(),
            revoked_at.is_some(),
            "round {round}: admission must be cleanly either admitted or revoked (admitted={admitted_at:?}, revoked={revoked_at:?})"
        );
        assert_eq!(
            bot_seated,
            admitted_at.is_some(),
            "round {round}: seat matches admission state"
        );
    }
}

// ---------------------------------------------------------------------------
// 9. 서버-4 (#5393) — the leave queues the release of the open subscriptions
// ---------------------------------------------------------------------------

/// The release rows of one room, oldest first: (member, ends the connections, frames that go first).
async fn releases(w: &World, ws: Uuid, ch: Uuid) -> Vec<(Uuid, bool, usize)> {
    let rows: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND partition_key = $2 \
            AND kind = 'broadcast' AND method = 'unsubscribe' AND status = 'pending' \
          ORDER BY id",
    )
    .bind(ws)
    .bind(ch)
    .fetch_all(&w.su)
    .await
    .expect("release rows");
    rows.iter()
        .map(|payload| {
            (
                Uuid::parse_str(payload["member_id"].as_str().expect("member")).expect("uuid"),
                payload["disconnect"].as_bool().expect("disconnect"),
                payload["before"].as_array().expect("before").len(),
            )
        })
        .collect()
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18 (ADR-0221 D9 서버-4)"]
async fn every_way_out_queues_the_release_of_the_open_subscriptions() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("release").await;
    let owner = w.human(ws, "owner", "오너").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bot, _) = w.seed_managed_agent(ws, owner.id, "팀봇").await;

    // A refused leave queues nothing.
    let (st, dm) = w
        .req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms"),
            &owner.token,
            Some(json!({ "memberId": bob.id.to_string() })),
        )
        .await;
    assert!(st == 200 || st == 201, "open 1:1: {dm}");
    let one_to_one = Uuid::parse_str(dm["channel"]["id"].as_str().expect("id")).unwrap();
    assert_eq!(w.leave_channel(ws, one_to_one, &bob).await.0, 403);
    assert_eq!(releases(&w, ws, one_to_one).await, []);

    // Group DM: the leaver, then the last human with the agent seated beside them.
    let (st, group) = w
        .create_group_dm(ws, &owner, &[bob.id, carol.id], None, "release-1")
        .await;
    assert!(st == 200 || st == 201, "create group: {group}");
    let group = Uuid::parse_str(group["channel"]["id"].as_str().expect("id")).unwrap();
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(group)
        .bind(bot)
        .execute(&w.su)
        .await
        .expect("seat the agent");
    // The two frames the relay has not taken yet: the `group_created` line and this message.
    w.send_text(ws, group, &owner, "나가기 전").await;
    assert_eq!(w.leave_channel(ws, group, &carol).await.0, 200);
    assert_eq!(releases(&w, ws, group).await, [(carol.id, false, 2)]);
    w.send_text(ws, group, &owner, "나간 뒤").await;
    assert_eq!(
        releases(&w, ws, group).await,
        [(carol.id, false, 2)],
        "a later message is not on the list"
    );
    assert_eq!(w.leave_channel(ws, group, &bob).await.0, 200);
    assert_eq!(w.leave_channel(ws, group, &owner).await.0, 200);
    let who: Vec<(Uuid, bool)> = releases(&w, ws, group)
        .await
        .into_iter()
        .map(|(member, disconnect, _)| (member, disconnect))
        .collect();
    assert_eq!(
        who,
        [
            (carol.id, false),
            (bob.id, false),
            (owner.id, false),
            (bot, false)
        ],
        "the archived room releases its agent too"
    );

    // A private channel: one leaves, one is removed; then one is removed from the workspace.
    let (st, room) = w
        .req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels"),
            &owner.token,
            Some(json!({ "name": "release", "kind": "private" })),
        )
        .await;
    assert!(st == 200 || st == 201, "create channel: {room}");
    let room = Uuid::parse_str(room["channel"]["id"].as_str().expect("id")).unwrap();
    for member in [bob.id, carol.id, bot] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(ws)
        .bind(room)
        .bind(member)
        .execute(&w.su)
        .await
        .expect("seat");
    }
    assert_eq!(w.leave_channel(ws, room, &bob).await.0, 200);
    let (st, body) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/channels/{room}/members/{bot}"),
            &owner.token,
            None,
        )
        .await;
    assert_eq!(st, 200, "remove from the channel: {body}");
    let (st, body) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/members/{}", carol.id),
            &owner.token,
            Some(json!({})),
        )
        .await;
    assert_eq!(st, 200, "remove from the workspace: {body}");
    let who: Vec<(Uuid, bool)> = releases(&w, ws, room)
        .await
        .into_iter()
        .map(|(member, disconnect, _)| (member, disconnect))
        .collect();
    assert_eq!(who, [(bob.id, false), (bot, false), (carol.id, true)]);
}

// ADR-0124: compare the full set of personal publications, including duplicates.
// Read across tenants so a row written under another workspace also fails.
async fn member_changes(w: &World, ws: Uuid, room: Uuid, expected: &[Uuid]) {
    let rows: Vec<(Uuid, Uuid, Value)> = sqlx::query_as(
        "SELECT workspace_id, partition_key, payload FROM outbox \
          WHERE kind = 'broadcast' AND method = 'publish' \
            AND payload #>> '{data,type}' = 'dm.members.changed' \
            AND (workspace_id = $1 OR payload::text ILIKE '%' || $2::text || '%') \
          ORDER BY partition_key",
    )
    .bind(ws)
    .bind(room.to_string())
    .fetch_all(&w.su)
    .await
    .unwrap();
    let mut recipients = expected.to_vec();
    recipients.sort();
    assert_eq!(rows.iter().map(|row| row.1).collect::<Vec<_>>(), recipients);
    let mut keys = BTreeSet::new();
    for (workspace, member, frame) in rows {
        assert_eq!(workspace, ws);
        assert_eq!(frame["channel"], momo_messaging::read_state_channel(member));
        assert_eq!(
            frame["data"],
            json!({
                "type": "dm.members.changed",
                "payload": {"channel_id": room.to_string().to_uppercase()},
            })
        );
        assert!(keys.insert(frame["idempotency_key"].as_str().unwrap().to_owned()));
    }
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18"]
async fn member_signal_group_creation_and_leave_use_the_final_seats_once() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("dm-members").await;
    let owner = w.human(ws, "owner", "개설자").await;
    let peer = w.human(ws, "member", "참여자").await;
    let leaving = w.human(ws, "member", "퇴장").await;
    let paused = w.human(ws, "member", "정지").await;
    let _outside = w.human(ws, "admin", "관리자").await;
    let other = w.workspace("dm-other").await;
    let _foreign = w.human(other, "owner", "다른 공간").await;
    let ids = [peer.id, leaving.id, paused.id];
    let (code, group) = w.create_group_dm(ws, &owner, &ids, None, "members").await;
    assert_eq!(code, 201, "{group}");
    let room = Uuid::parse_str(group["channel"]["id"].as_str().unwrap()).unwrap();
    let mut expected = vec![owner.id, peer.id, leaving.id, paused.id];
    member_changes(&w, ws, room, &expected).await;
    assert_eq!(
        w.create_group_dm(ws, &owner, &ids, None, "members").await.0,
        200
    );
    // A guest keeps an existing seat. Suspension also keeps it, but stops delivery.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(peer.id)
    .execute(&w.su)
    .await
    .unwrap();
    let (code, body) = w
        .req(
            Method::POST,
            &format!("/v1/workspaces/{ws}/members/{}/suspend", paused.id),
            &owner.token,
            None,
        )
        .await;
    assert_eq!(code, 200, "{body}");
    member_changes(&w, ws, room, &expected).await;
    assert_eq!(w.leave_channel(ws, room, &leaving).await.0, 200);
    expected.extend([owner.id, peer.id]);
    member_changes(&w, ws, room, &expected).await;
    assert_eq!(w.leave_channel(ws, room, &leaving).await.0, 404);
    member_changes(&w, ws, room, &expected).await;
    let (code, body) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/members/{}", peer.id),
            &owner.token,
            Some(json!({})),
        )
        .await;
    assert_eq!(code, 200, "{body}");
    expected.push(owner.id);
    member_changes(&w, ws, room, &expected).await;
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18"]
async fn member_signal_only_on_final_approval_and_actual_agent_removal() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("dm-agents").await;
    let owner = w.human(ws, "owner", "개설자").await;
    let first = w.human(ws, "member", "첫 참여자").await;
    let last = w.human(ws, "member", "끝 참여자").await;
    let (agent, _) = w.seed_managed_agent(ws, owner.id, "도우미").await;
    let (code, group) = w
        .create_group_dm(ws, &owner, &[first.id, last.id, agent], None, "admit")
        .await;
    assert_eq!(code, 201, "{group}");
    let room = Uuid::parse_str(group["channel"]["id"].as_str().unwrap()).unwrap();
    let request =
        Uuid::parse_str(group["agentRequests"][0]["admissionId"].as_str().unwrap()).unwrap();
    let people = [owner.id, first.id, last.id];
    let mut expected = people.to_vec();
    for voter in [&first, &last] {
        let card = w.approval_for_target(ws, request, voter.id).await;
        let path = format!("/v1/workspaces/{ws}/approvals/{card}/decision");
        let vote = json!({"approvalId":card, "approve":true, "clientDecisionId":Uuid::new_v4()});
        let (code, body) = w
            .req(Method::POST, &path, &voter.token, Some(vote.clone()))
            .await;
        assert_eq!(code, 200, "{body}");
        if voter.id == last.id {
            expected.extend(people);
        }
        member_changes(&w, ws, room, &expected).await;
        assert_eq!(
            w.req(Method::POST, &path, &voter.token, Some(vote)).await.0,
            200
        );
        member_changes(&w, ws, room, &expected).await;
    }
    assert_eq!(w.leave_channel(ws, room, &first).await.0, 200);
    expected.extend([owner.id, last.id]);
    member_changes(&w, ws, room, &expected).await;
    let path = format!("/v1/workspaces/{ws}/channels/{room}/dm-agents/{agent}");
    assert_eq!(
        w.req(Method::DELETE, &path, &owner.token, None).await.0,
        200
    );
    expected.extend([owner.id, last.id]);
    member_changes(&w, ws, room, &expected).await;
    assert_eq!(
        w.req(Method::DELETE, &path, &owner.token, None).await.0,
        404
    );
    member_changes(&w, ws, room, &expected).await;
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18"]
async fn member_signal_pair_open_retry_history_floor_and_workspace_departure() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("dm-pair").await;
    let owner = w.human(ws, "owner", "개설자").await;
    let peer = w.human(ws, "member", "참여자").await;
    let path = format!("/v1/workspaces/{ws}/dms");
    let body = json!({"memberId": peer.id});
    let (code, dm) = w
        .req(Method::POST, &path, &owner.token, Some(body.clone()))
        .await;
    assert_eq!(code, 201, "{dm}");
    let room = Uuid::parse_str(dm["channel"]["id"].as_str().unwrap()).unwrap();
    member_changes(&w, ws, room, &[owner.id, peer.id]).await;
    assert_eq!(
        w.req(Method::POST, &path, &owner.token, Some(body)).await.0,
        200
    );
    w.send_text(ws, room, &owner, "확인").await;
    let (code, reply) = w
        .req(
            Method::PUT,
            &format!("/v1/workspaces/{ws}/channels/{room}/dm-leave"),
            &peer.token,
            Some(json!({"seenSeq":1})),
        )
        .await;
    assert_eq!(code, 204, "{reply}");
    member_changes(&w, ws, room, &[owner.id, peer.id]).await;
    let (code, reply) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/members/me"),
            &peer.token,
            None,
        )
        .await;
    assert_eq!(code, 200, "{reply}");
    member_changes(&w, ws, room, &[owner.id, peer.id, owner.id]).await;
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18"]
async fn member_signal_follows_seats_through_agent_lifecycle() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("dm-lifecycle").await;
    let owner = w.human(ws, "owner", "개설자").await;
    let peer = w.human(ws, "member", "참여자").await;
    let (managed, _) = w.seed_managed_agent(ws, owner.id, "팀 도우미").await;
    let (external, _, connection) = w.seed_hosted_agent(ws, owner.id, "외부 도우미").await;
    let (code, group) = w
        .create_group_dm(ws, &owner, &[peer.id, managed, external], None, "lifecycle")
        .await;
    assert_eq!(code, 201, "{group}");
    let room = Uuid::parse_str(group["channel"]["id"].as_str().unwrap()).unwrap();
    let mut expected = vec![owner.id, peer.id];
    for request in group["agentRequests"].as_array().unwrap() {
        let id = Uuid::parse_str(request["admissionId"].as_str().unwrap()).unwrap();
        let card = w.approval_for_target(ws, id, peer.id).await;
        let (code, reply) = w.decide(ws, card, &peer, true).await;
        assert_eq!(code, 200, "{reply}");
        expected.extend([owner.id, peer.id]);
    }
    assert_eq!(expected.len(), 6);
    member_changes(&w, ws, room, &expected).await;
    for path in [
        format!("members/{managed}/suspend"),
        format!("members/{managed}/reinstate"),
        format!("agents/{managed}/archive"),
        format!("hosted-agent-connections/{connection}/disconnect"),
    ] {
        let (code, reply) = w
            .req(
                Method::POST,
                &format!("/v1/workspaces/{ws}/{path}"),
                &owner.token,
                None,
            )
            .await;
        assert_eq!(code, 200, "{path}: {reply}");
        let seats: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM membership \
              WHERE workspace_id = $1 AND channel_id = $2 AND left_at IS NULL",
        )
        .bind(ws)
        .bind(room)
        .fetch_one(&w.su)
        .await
        .unwrap();
        assert_eq!(seats, 4, "{path}");
        member_changes(&w, ws, room, &expected).await;
    }
    // An actual workspace removal does drop a seat, including an archived agent's.
    let (code, reply) = w
        .req(
            Method::DELETE,
            &format!("/v1/workspaces/{ws}/members/{managed}"),
            &owner.token,
            None,
        )
        .await;
    assert_eq!(code, 200, "{reply}");
    expected.extend([owner.id, peer.id]);
    member_changes(&w, ws, room, &expected).await;
}

#[tokio::test]
#[ignore = "needs isolated PostgreSQL 18"]
async fn member_signal_rolls_back_with_the_seats() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("dm-rollback").await;
    let opener = w.human(ws, "owner", "개설자").await;
    let peer = w.human(ws, "member", "참여자").await;
    let room = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            sqlx::query("SAVEPOINT before_open")
                .execute(&mut *conn)
                .await?;
            let momo_messaging::dm::OpenedDirectMessage::Opened { channel, .. } =
                momo_messaging::dm::open_direct_message_in_tx(conn, ws, opener.id, peer.id).await?
            else {
                panic!("expected a new DM")
            };
            let count: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM outbox WHERE workspace_id = $1 \
                  AND payload #>> '{data,type}' = 'dm.members.changed'",
            )
            .bind(ws)
            .fetch_one(&mut *conn)
            .await?;
            assert_eq!(count, 2);
            sqlx::query("ROLLBACK TO SAVEPOINT before_open")
                .execute(&mut *conn)
                .await?;
            Ok(channel.id)
        })
    })
    .await
    .unwrap();
    member_changes(&w, ws, room, &[]).await;
}
