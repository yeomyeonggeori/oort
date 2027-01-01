//! #5391 / ADR-0221 D6 · D7 — Group DM agent pre-admission conformance tests.
//!
//! Runs against an isolated `pgvector/pg18` database (`DATABASE_URL`), exercising real
//! HTTP routes (`POST /v1/workspaces/{ws}/dms/groups`, `POST .../approvals/{id}/decision`,
//! `POST .../channels/{ch}/messages`, `GET .../dms`, `GET .../inbox`), real `momo_app`
//! (NOBYPASSRLS) tenant transactions, `REQUEST_AGENT_MEMBER` RLS read floors, DB write
//! triggers (`guard_dm_agent_write`, `membership_dm_member_cap_trg`), and `momo_push`
//! target judgment (`momo_notifier`).
//!
//! ## Failure sensitivity (each test fails RED if its guarded product line breaks)
//!
//! | Test | Guarded product line |
//! |---|---|
//! | `preadmission_unanimous_consent_history_floor_admission_only_and_retry_idempotency` | `if !complete` unanimous consent check in `dm_agents::vote_in_tx`, `if !is_admission_only` skip in `vote_in_tx`, human-only `membership` in `commit_group_dm_in_tx`, `DM_SYSTEM_KIND_AGENT_INVITED` trigger line, `load_pre_admissions_in_tx` replay |
//! | `preadmission_rejection_and_expiry_seat_zero_and_recreation_makes_new_room_and_request` | `cancel_unadmitted_in_tx`, always-new `group:<id>` channel creation |
//! | `preadmission_invocation_proof_and_byte_identical_uniform_refusal` | `prove_group_dm_agents_in_tx` / `dm_admission_invocable` before first write, uniform `group_dm_agent_not_callable` 400 |
//! | `preadmission_card_wording_and_hosted_reproof_on_pause_or_connection_change` | `admission_card_rows` (`PreAdmission` + hosted row), `reprove_dm_admission_in_tx` in `dm_agents::vote_in_tx` |
//! | `preadmission_seating_rechecks_10_member_cap_including_suspended_seats` | `dm_room_at_member_cap_in_tx` (`dm_active_member_count >= 10`) in `dm_agents::vote_in_tx` |
//! | `preadmission_owner_only_agent_thread_reply_by_non_owner_delivers_zero_jobs` | `delivery_gate` inside `wake_thread_opener_in_tx` (`routes/agent_mentions.rs`) |
//! | `preadmission_personal_connection_offer_by_owner_only_on_group_creation` | #7098 owner route (`teammate_route` = `Owner`) in `dm_admission_invocable` — creation proof and vote re-proof |
//! | `preadmission_personal_connection_offer_by_owner_only_on_mention` | #7098 the same owner route on the @-mention proposal (`propose_in_tx`) |
//! | `preadmission_old_non_owner_request_last_consent_refused` | #7128 the stored `requested_by` passed to `reprove_dm_admission_in_tx` in `dm_agents::vote_in_tx`, judged by the #7098 owner route in `dm_admission_invocable` |
//! | `preadmission_old_owner_request_last_consent_seats_once` | #7128 positive control: the same old request raised by the owner seats once |

mod common;

use std::collections::BTreeSet;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{
    agent_context_window_for_member_in_tx, send_message_in_tx, NewMessage,
    DM_SYSTEM_KIND_AGENT_INVITED,
};
use momo_push::{judge_targets, PushReason};
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::AppState;
use momo_test_support::{
    ensure_schema_and_roles, momo_app_pool, momo_notifier_pool, superuser_pool, test_lock,
};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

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
        let state = AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_group_dm_enabled(true)
        .with_rate_limit(RateLimitConfig::default())
        .with_agent_port(AgentPortConfig {
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            ..Default::default()
        });
        let base = serve_state_with_connect_info(state).await;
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
        let email = format!("{id}@preadmit.test");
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

    #[allow(clippy::too_many_arguments)]
    async fn seed_agent(
        &self,
        ws: Uuid,
        owner: Uuid,
        name: &str,
        invocation_scope: &str,
        uses_owner_key: bool,
        is_personal: bool,
        paused: bool,
        classification: Option<&str>,
        classification_status: &str,
    ) -> (Uuid, String) {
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
        // Migration 117 (`agent_owner_only_shape`): `owner_only` has exactly one brain —
        // `subscription_harness` OR `uses_owner_key`, never both.
        let subscription_harness: Option<&str> =
            if invocation_scope == "owner_only" && !uses_owner_key {
                Some(if is_personal { "claude_code" } else { "codex" })
            } else {
                None
            };
        // Migration 205 (`agent_classification_shape_ck`):
        // - `classified` requires non-NULL classification, classification_source, classified_at
        // - `pending` requires NULL classification, classification_source, co_managing_owner_id, classified_at
        let (stored_classification, classification_source): (Option<&str>, Option<&str>) =
            match classification_status {
                "classified" => {
                    let class = classification.expect("classified agent needs classification");
                    let source = match class {
                        "team" => "team_registration",
                        "personal" if uses_owner_key => "assigned_key_registration",
                        "personal" => "self_registration",
                        other => panic!("unexpected classification: {other}"),
                    };
                    (Some(class), Some(source))
                }
                "pending" => {
                    assert!(
                        classification.is_none(),
                        "pending agent must leave classification NULL"
                    );
                    (None, None)
                }
                other => panic!("unexpected classification_status: {other}"),
            };
        sqlx::query(
            "INSERT INTO agent \
               (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps, \
                owner_human_id, invocation_scope, subscription_harness, uses_owner_key, \
                personal_agent, classification, classification_status, classification_source, \
                classified_at, thread_reply_wake) \
             VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', 2, 50, \
                     $3, $4, $5, $6, $7, $8, $9, $10, \
                     CASE WHEN $9 = 'classified' THEN now() ELSE NULL END, true)",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .bind(invocation_scope)
        .bind(subscription_harness)
        .bind(uses_owner_key)
        .bind(is_personal)
        .bind(stored_classification)
        .bind(classification_status)
        .bind(classification_source)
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
        (id, handle)
    }

    async fn seed_team_agent(&self, ws: Uuid, owner: Uuid, name: &str) -> (Uuid, String) {
        self.seed_agent(
            ws,
            owner,
            name,
            "workspace",
            false,
            false,
            false,
            Some("team"),
            "classified",
        )
        .await
    }

    /// Attach a hosted connection to `agent_id`. When `active` is true, seeds a live
    /// proved connection + active bearer token confirmed by `confirmed_by`; when false,
    /// seeds an `expired` (offline/unconnected) connection.
    async fn seed_hosted_connection(
        &self,
        ws: Uuid,
        agent_id: Uuid,
        confirmed_by: Uuid,
        active: bool,
    ) -> (Uuid, String) {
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
        let connection_id = Uuid::new_v4();
        let raw_token = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        if active {
            sqlx::query(
                "INSERT INTO hosted_agent_connection \
                   (id, workspace_id, agent_member_id, status, created_by, \
                    pairing_consumed_at, detected_at, detected_by) \
                 VALUES ($1, $2, $3, 'detected', $4, now(), now(), $4)",
            )
            .bind(connection_id)
            .bind(ws)
            .bind(agent_id)
            .bind(confirmed_by)
            .execute(&self.su)
            .await
            .expect("insert detected hosted connection");
            let token_id: Uuid = sqlx::query_scalar(
                "INSERT INTO token \
                   (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                    credential_class, hosted_connection_id, audience, created_by) \
                 VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), \
                         ARRAY['agent:port:connect','messages:read','messages:write',\
                               'agent:inbox:read','agent:jobs:read','agent:runs:callback'], \
                         'preadmit-hosted', 'hosted_active', $4, '/v1/mcp/agent-port', $5) \
                 RETURNING id",
            )
            .bind(ws)
            .bind(agent_id)
            .bind(&raw_token)
            .bind(connection_id)
            .bind(confirmed_by)
            .fetch_one(&self.su)
            .await
            .expect("insert hosted bearer token");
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
            .bind(connection_id)
            .bind(token_id)
            .bind(confirmed_by)
            .execute(&self.su)
            .await
            .expect("activate hosted connection");
        } else {
            sqlx::query(
                "INSERT INTO hosted_agent_connection \
                   (id, workspace_id, agent_member_id, status, created_by) \
                 VALUES ($1, $2, $3, 'expired', $4)",
            )
            .bind(connection_id)
            .bind(ws)
            .bind(agent_id)
            .bind(confirmed_by)
            .execute(&self.su)
            .await
            .expect("insert expired hosted connection");
        }
        (connection_id, raw_token)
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
                     ARRAY['messages:write','messages:read']::text[], 'preadmit-agent')",
        )
        .bind(ws)
        .bind(agent_id)
        .bind(&token)
        .execute(&self.su)
        .await
        .expect("seed agent bearer");
        token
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
        .bind(format!("tok-{}", token.simple()))
        .execute(&self.su)
        .await
        .expect("seed push_token");
    }

    async fn call_raw(
        &self,
        method: Method,
        path: &str,
        token: Option<&str>,
        body: Option<Vec<u8>>,
    ) -> (u16, String) {
        let mut req = self.http.request(method, self.url(path));
        if let Some(tok) = token {
            req = req.bearer_auth(tok);
        }
        if let Some(bytes) = body {
            req = req
                .header(reqwest::header::CONTENT_TYPE, "application/json")
                .body(bytes);
        }
        let resp = req.send().await.expect("http send");
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        (status, text)
    }

    async fn call_json(
        &self,
        method: Method,
        path: &str,
        token: &str,
        body: Option<&Value>,
    ) -> (u16, Value) {
        let bytes = body.map(|v| serde_json::to_vec(v).expect("encode json"));
        let (status, text) = self.call_raw(method, path, Some(token), bytes).await;
        let parsed = serde_json::from_str(&text).unwrap_or_else(|_| json!({ "raw": text }));
        (status, parsed)
    }

    async fn create_group(
        &self,
        ws: Uuid,
        creator: &Person,
        member_ids: &[Uuid],
        name: Option<&str>,
        client_request_id: &str,
    ) -> (u16, Value) {
        let mut payload = json!({
            "memberIds": member_ids,
            "clientRequestId": client_request_id,
        });
        if let Some(name) = name {
            payload["name"] = json!(name);
        }
        self.call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/dms/groups"),
            &creator.token,
            Some(&payload),
        )
        .await
    }

    async fn decide(
        &self,
        ws: Uuid,
        approval_id: Uuid,
        voter: &Person,
        approve: bool,
    ) -> (u16, Value) {
        self.call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/approvals/{approval_id}/decision"),
            &voter.token,
            Some(&json!({
                "approvalId": approval_id,
                "approve": approve,
                "clientDecisionId": Uuid::new_v4(),
            })),
        )
        .await
    }

    async fn send_msg(
        &self,
        ws: Uuid,
        channel: Uuid,
        sender: &Person,
        body: &str,
        root_id: Option<Uuid>,
    ) -> (u16, Value) {
        let mut payload = json!({
            "clientMsgId": Uuid::new_v4(),
            "body": body,
        });
        if let Some(root) = root_id {
            payload["rootId"] = json!(root);
        }
        self.call_json(
            Method::POST,
            &format!("/v1/workspaces/{ws}/channels/{channel}/messages"),
            &sender.token,
            Some(&payload),
        )
        .await
    }

    async fn card_for(&self, ws: Uuid, admission_id: Uuid, person: Uuid) -> Uuid {
        sqlx::query_scalar(
            "SELECT id FROM approval \
              WHERE workspace_id = $1 \
                AND payload->>'dm_admission_id' = $2 \
                AND payload->'action'->'pins'->>'target' = $3",
        )
        .bind(ws)
        .bind(admission_id.to_string())
        .bind(person.to_string())
        .fetch_one(&self.su)
        .await
        .expect("approval card for target human")
    }

    async fn agent_seats(&self, ws: Uuid, channel: Uuid, agent: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM membership \
              WHERE workspace_id = $1 AND channel_id = $2 \
                AND member_id = $3 AND left_at IS NULL",
        )
        .bind(ws)
        .bind(channel)
        .bind(agent)
        .fetch_one(&self.su)
        .await
        .expect("count agent seats")
    }

    async fn active_member_count(&self, channel: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM membership WHERE channel_id = $1 AND left_at IS NULL",
        )
        .bind(channel)
        .fetch_one(&self.su)
        .await
        .expect("count active members")
    }

    async fn agent_job_count(&self, ws: Uuid) -> i64 {
        sqlx::query_scalar(
            "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job'",
        )
        .bind(ws)
        .fetch_one(&self.su)
        .await
        .expect("count agent jobs")
    }

    async fn dm_count(&self, ws: Uuid) -> i64 {
        sqlx::query_scalar("SELECT count(*) FROM channel WHERE workspace_id = $1 AND kind = 'dm'")
            .bind(ws)
            .fetch_one(&self.su)
            .await
            .expect("count dm channels")
    }

    async fn read_as_agent(&self, ws: Uuid, channel: Uuid, agent: Uuid) -> Vec<String> {
        momo_db::tenant::REQUEST_AGENT_MEMBER
            .scope(
                agent,
                with_tenant_tx(&self.app, ws, move |conn| {
                    Box::pin(async move {
                        Ok(sqlx::query_scalar(
                            "SELECT COALESCE(body, '') FROM message \
                              WHERE channel_id = $1 ORDER BY seq ASC",
                        )
                        .bind(channel)
                        .fetch_all(conn)
                        .await?)
                    })
                }),
            )
            .await
            .expect("agent RLS read")
    }
}

fn uuid_at(val: &Value, ptr: &str) -> Uuid {
    Uuid::parse_str(
        val.pointer(ptr)
            .and_then(Value::as_str)
            .unwrap_or_else(|| panic!("missing uuid at {ptr}: {val}")),
    )
    .expect("valid uuid")
}

// ---------------------------------------------------------------------------
// 1. D6 ①②③⑤⑥⑦⑧ · D8 · D12: Pre-admission creation, unanimous consent,
//    admission-only (0 jobs), history floor, waiting @-mention dedup, replay
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_unanimous_consent_history_floor_admission_only_and_retry_idempotency() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-core").await;
    let ws_foreign = w.workspace("gdm-preadmit-foreign").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let outside_admin = w.human(ws, "admin", "밖관리자").await;

    let (team_agent, team_handle) = w.seed_team_agent(ws, alice.id, "팀봇").await;
    let (second_agent, _) = w.seed_team_agent(ws, alice.id, "보조봇").await;
    let agent_bearer = w.seed_agent_bearer(ws, team_agent).await;

    // Seed push devices for every participant (including outside_admin and team_agent)
    // so `judge_targets`'s `push_token`/`device` join only filters by judgment rules,
    // not missing tokens.
    for member_id in [alice.id, bob.id, carol.id, outside_admin.id, team_agent] {
        w.seed_push_device(ws, member_id).await;
    }

    // 1. Create group DM with [bob, carol, team_agent] -> 201, humans only seated, 1 request, 2 cards.
    let (st, created) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, team_agent],
            Some("사전입장 테스트"),
            "preadmit-req-1",
        )
        .await;
    assert_eq!(st, 201, "{created}");
    assert_eq!(created["created"], json!(true));
    assert_eq!(created["channel"]["isGroup"], json!(true));
    let ch = uuid_at(&created, "/channel/id");
    assert_eq!(created["channel"]["dmKey"], json!(format!("group:{ch}")));

    // Only humans are active members before consent; agent is NOT in memberIds or membership.
    let mut expected_humans: Vec<String> = vec![
        alice.id.to_string(),
        bob.id.to_string(),
        carol.id.to_string(),
    ];
    expected_humans.sort();
    assert_eq!(created["channel"]["memberIds"], json!(expected_humans));
    assert_eq!(w.active_member_count(ch).await, 3);
    assert_eq!(w.agent_seats(ws, ch, team_agent).await, 0);

    let reqs = created["agentRequests"].as_array().expect("agentRequests");
    assert_eq!(reqs.len(), 1, "{created}");
    let adm_id = uuid_at(&reqs[0], "/admissionId");
    assert_eq!(uuid_at(&reqs[0], "/agentMemberId"), team_agent);
    let approval_ids: Vec<Uuid> = reqs[0]["approvalIds"]
        .as_array()
        .expect("approvalIds")
        .iter()
        .map(|v| Uuid::parse_str(v.as_str().expect("uuid")).expect("valid uuid"))
        .collect();
    assert_eq!(
        approval_ids.len(),
        2,
        "1 card per other active human (bob, carol)"
    );
    assert!(reqs[0]["expiresAtMs"].as_i64().is_some());

    // Server-written `agent_invited` system line is the admission trigger.
    let (trigger_msg_id, trigger_type, trigger_body, trigger_props): (
        Uuid,
        String,
        Option<String>,
        Value,
    ) = sqlx::query_as(
        "SELECT m.id, m.type::text, m.body, m.props \
           FROM dm_agent_admission d \
           JOIN message m ON m.id = d.trigger_message_id \
          WHERE d.id = $1",
    )
    .bind(adm_id)
    .fetch_one(&w.su)
    .await
    .expect("trigger message");
    assert_eq!(trigger_type, "system");
    assert_eq!(
        trigger_props["kind"],
        json!(DM_SYSTEM_KIND_AGENT_INVITED),
        "must use DM_SYSTEM_KIND_AGENT_INVITED constant"
    );
    assert_eq!(
        trigger_body.as_deref(),
        Some("앨리스님이 팀봇을 이 대화에 부르고 싶어 해요")
    );

    // D12 push judgment: `group_created` & `agent_invited` push 0; each card pushes ONLY its pinned human.
    let notifier = momo_notifier_pool().await;
    let mut nconn = notifier.acquire().await.expect("notifier conn");
    momo_test_support::bind_workspace(&mut nconn, ws).await;
    let group_created_id: Uuid = sqlx::query_scalar(
        "SELECT id FROM message \
          WHERE channel_id = $1 AND type = 'system' AND props->>'kind' = 'group_created'",
    )
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .expect("group_created message");
    assert_eq!(
        judge_targets(&mut nconn, ws, group_created_id)
            .await
            .expect("judge group_created")
            .len(),
        0,
        "group_created system line must push 0"
    );
    assert_eq!(
        judge_targets(&mut nconn, ws, trigger_msg_id)
            .await
            .expect("judge agent_invited")
            .len(),
        0,
        "agent_invited system line must push 0"
    );

    let bob_card = w.card_for(ws, adm_id, bob.id).await;
    let carol_card = w.card_for(ws, adm_id, carol.id).await;
    for (card_id, target_human) in [(bob_card, bob.id), (carol_card, carol.id)] {
        let card_msg_id: Uuid =
            sqlx::query_scalar("SELECT request_message_id FROM approval WHERE id = $1")
                .bind(card_id)
                .fetch_one(&w.su)
                .await
                .expect("card message id");
        let targets = judge_targets(&mut nconn, ws, card_msg_id)
            .await
            .expect("judge card");
        assert_eq!(
            targets.len(),
            1,
            "card pushes pinned target only: {targets:?}"
        );
        assert_eq!(targets[0].member_id, target_human);
        assert_eq!(targets[0].reason, PushReason::ApprovalRequest);
        assert_eq!(targets[0].approval_id, Some(card_id));
    }

    // D8: approval cards are readable, so bob immediately sees the room in GET /dms and inbox approvalsPending.
    let (st_dms, bob_dms) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/dms"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_dms, 200, "{bob_dms}");
    assert!(
        bob_dms["channels"]
            .as_array()
            .expect("channels")
            .iter()
            .any(|c| c["id"] == json!(ch.to_string()) && c["isGroup"] == json!(true)),
        "invited human must see group DM with pending agent cards immediately: {bob_dms}"
    );
    let (st_inbox, bob_inbox) = w
        .call_json(
            Method::GET,
            &format!("/v1/workspaces/{ws}/inbox"),
            &bob.token,
            None,
        )
        .await;
    assert_eq!(st_inbox, 200, "{bob_inbox}");
    assert!(
        bob_inbox["approvalsPending"]
            .as_array()
            .expect("approvalsPending")
            .iter()
            .any(|a| a["id"] == json!(bob_card.to_string())),
        "bob inbox must carry his pending pre-admission card: {bob_inbox}"
    );

    // D6 ②: before consent, agent reads 0, cannot write (even superuser), 0 jobs, tenant RLS isolated.
    assert!(w.read_as_agent(ws, ch, team_agent).await.is_empty());
    let (st_agent_get, _) = w
        .call_raw(
            Method::GET,
            &format!("/v1/workspaces/{ws}/channels/{ch}/messages"),
            Some(&agent_bearer),
            None,
        )
        .await;
    assert_eq!(
        st_agent_get, 403,
        "unseated agent REST read must be refused"
    );

    let write_attempt = with_tenant_tx(&w.su, ws, move |conn| {
        Box::pin(async move {
            send_message_in_tx(conn, ws, NewMessage::text(ch, team_agent, "unseated write")).await
        })
    })
    .await;
    assert!(
        write_attempt.is_err(),
        "unseated agent INSERT must be blocked by DB guard"
    );
    assert_eq!(w.agent_job_count(ws).await, 0);

    // Tenant RLS isolation: foreign workspace sees 0 dm_agent_admission rows.
    let foreign_adm_count: i64 = with_tenant_tx(&w.app, ws_foreign, move |conn| {
        Box::pin(async move {
            Ok(sqlx::query_scalar(
                "SELECT count(*) FROM dm_agent_admission WHERE workspace_id = $1",
            )
            .bind(ws)
            .fetch_one(conn)
            .await?)
        })
    })
    .await
    .expect("foreign rls query");
    assert_eq!(foreign_adm_count, 0);

    // D6 ⑤: nobody except the pinned human may decide a card.
    assert_eq!(w.decide(ws, bob_card, &alice, true).await.0, 403);
    assert_eq!(w.decide(ws, bob_card, &carol, true).await.0, 403);
    assert_eq!(w.decide(ws, bob_card, &outside_admin, true).await.0, 404);
    let (st_agent_decide, _) = w
        .call_raw(
            Method::POST,
            &format!("/v1/workspaces/{ws}/approvals/{bob_card}/decision"),
            Some(&agent_bearer),
            Some(
                serde_json::to_vec(&json!({
                    "approvalId": bob_card,
                    "approve": true,
                    "clientDecisionId": Uuid::new_v4(),
                }))
                .unwrap(),
            ),
        )
        .await;
    assert_eq!(st_agent_decide, 403);
    assert_eq!(w.agent_seats(ws, ch, team_agent).await, 0);

    // D6 ③ & ⑥: creator sends her first secret message AND an @mention while waiting.
    // Waiting @mention merges into the pending admission: 0 new admissions, 0 new cards, 0 jobs.
    let (st_secret, _) = w
        .send_msg(ws, ch, &alice, "만든 사람의 첫 비밀 글", None)
        .await;
    assert_eq!(st_secret, 201);
    let (st_wait_mention, _) = w
        .send_msg(
            ws,
            ch,
            &alice,
            &format!("@{team_handle} 대기 중 멘션"),
            None,
        )
        .await;
    assert_eq!(st_wait_mention, 201);

    let adm_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dm_agent_admission WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let card_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM approval WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        adm_count, 1,
        "waiting @mention must not create a second admission"
    );
    assert_eq!(
        card_count, 2,
        "waiting @mention must not create duplicate cards"
    );
    assert_eq!(
        w.agent_job_count(ws).await,
        0,
        "waiting @mention must queue 0 jobs"
    );

    // D6 ⑦ (SABOTAGE TARGET: unanimous consent check): 1 of 2 approves -> STILL 0 seats!
    let (st_bob, res_bob) = w.decide(ws, bob_card, &bob, true).await;
    assert_eq!(st_bob, 200, "{res_bob}");
    assert_eq!(res_bob["status"], json!("approved"));
    assert_eq!(
        w.agent_seats(ws, ch, team_agent).await,
        0,
        "one of two required humans must NOT seat the agent"
    );
    assert_eq!(w.agent_job_count(ws).await, 0);

    // D6 ③ & ⑥ (SABOTAGE TARGET: admission_only skip): 2 of 2 approves -> seated, 0 jobs!
    let (st_carol, res_carol) = w.decide(ws, carol_card, &carol, true).await;
    assert_eq!(st_carol, 200, "{res_carol}");
    assert_eq!(res_carol["status"], json!("approved"));
    assert_eq!(w.agent_seats(ws, ch, team_agent).await, 1);
    assert_eq!(
        w.agent_job_count(ws).await,
        0,
        "pre-admission seating is admission-only and MUST enqueue 0 jobs"
    );

    let dm_key_after: String =
        sqlx::query_scalar("SELECT dm_key FROM channel WHERE workspace_id = $1 AND id = $2")
            .bind(ws)
            .bind(ch)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(dm_key_after, format!("admitted:{ch}"));

    // D6 ③: post-seating read floor — agent sees post-seating message + server system line ONLY,
    // NEVER creator's first message or the waiting @mention.
    let (st_after, after_msg) = w.send_msg(ws, ch, &alice, "착석 후 공개 글", None).await;
    assert_eq!(st_after, 201);
    assert_eq!(
        w.agent_job_count(ws).await,
        0,
        "plain human message in group DM must queue 0 jobs"
    );
    let after_msg_id = uuid_at(&after_msg, "/id");

    let visible = w.read_as_agent(ws, ch, team_agent).await;
    assert!(
        visible.iter().any(|b| b.contains("착석 후 공개 글")),
        "post-seating message must be visible: {visible:?}"
    );
    assert!(
        visible
            .iter()
            .any(|b| b == "앨리스님이 팀봇을 이 대화에 부르고 싶어 해요"),
        "server-written agent_invited system line is the sole pre-seating exception: {visible:?}"
    );
    assert!(
        !visible.iter().any(|b| b.contains("만든 사람의 첫 비밀 글")),
        "creator's first message before seating MUST stay hidden: {visible:?}"
    );
    assert!(
        !visible.iter().any(|b| b.contains("대기 중 멘션")),
        "waiting @mention before seating MUST stay hidden: {visible:?}"
    );

    let worker_window = with_tenant_tx(&w.su, ws, move |conn| {
        Box::pin(async move {
            agent_context_window_for_member_in_tx(conn, ch, after_msg_id, 200, Some(team_agent))
                .await
        })
    })
    .await
    .expect("context window");
    let window_str = serde_json::to_string(&worker_window).unwrap();
    assert!(window_str.contains("착석 후 공개 글"));
    assert!(!window_str.contains("만든 사람의 첫 비밀 글"));
    assert!(!window_str.contains("대기 중 멘션"));

    // Positive control: explicit @mention AFTER seating enqueues 1 job.
    let (st_post_mention, _) = w
        .send_msg(ws, ch, &alice, &format!("@{team_handle} 이제 답해줘"), None)
        .await;
    assert_eq!(st_post_mention, 201);
    assert_eq!(
        w.agent_job_count(ws).await,
        1,
        "explicit @mention after seating must enqueue 1 job"
    );

    // D6 ⑧: replaying the same clientRequestId returns 200 created=false, same agentRequests, 0 new rows.
    let (st_replay, replayed) = w
        .create_group(
            ws,
            &alice,
            &[carol.id, team_agent, bob.id],
            Some("사전입장 테스트"),
            "preadmit-req-1",
        )
        .await;
    assert_eq!(st_replay, 200, "{replayed}");
    assert_eq!(replayed["created"], json!(false));
    assert_eq!(uuid_at(&replayed, "/channel/id"), ch);
    assert_eq!(replayed["agentRequests"], created["agentRequests"]);
    let adm_count_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dm_agent_admission WHERE workspace_id = $1 AND channel_id = $2",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(adm_count_after, 1, "replay must create 0 new admissions");

    // Divergent agents with the same clientRequestId -> 409 group_dm_request_conflict.
    let (st_conflict, conflict_body) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, second_agent],
            Some("사전입장 테스트"),
            "preadmit-req-1",
        )
        .await;
    assert_eq!(st_conflict, 409, "{conflict_body}");
    assert_eq!(
        conflict_body["error"]["code"],
        json!("group_dm_request_conflict")
    );

    // D6 ①: multi-agent creation raises independent requests & cards = agents × other humans.
    let (st_multi, multi) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, team_agent, second_agent],
            None,
            "preadmit-req-multi",
        )
        .await;
    assert_eq!(st_multi, 201, "{multi}");
    let ch_multi = uuid_at(&multi, "/channel/id");
    assert_eq!(w.active_member_count(ch_multi).await, 3);
    assert_eq!(w.agent_seats(ws, ch_multi, team_agent).await, 0);
    assert_eq!(w.agent_seats(ws, ch_multi, second_agent).await, 0);
    let multi_reqs = multi["agentRequests"]
        .as_array()
        .expect("multi agentRequests");
    assert_eq!(multi_reqs.len(), 2);
    let total_cards: usize = multi_reqs
        .iter()
        .map(|r| r["approvalIds"].as_array().expect("ids").len())
        .sum();
    assert_eq!(total_cards, 4, "2 agents × 2 other humans = 4 cards");
}

// ---------------------------------------------------------------------------
// 2. D6 ④ · ⑨: Rejection & expiry seat 0 + sibling cancel; recreating the same
//    recipient set yields a brand-new room & fresh admission request
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_rejection_and_expiry_seat_zero_and_recreation_makes_new_room_and_request() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-recreate").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (agent, _) = w.seed_team_agent(ws, alice.id, "재생성봇").await;

    // --- A. Rejection path ---
    let (st1, r1) = w
        .create_group(ws, &alice, &[bob.id, carol.id, agent], None, "rej-1")
        .await;
    assert_eq!(st1, 201, "{r1}");
    let ch1 = uuid_at(&r1, "/channel/id");
    let adm1 = uuid_at(&r1, "/agentRequests/0/admissionId");
    let bob_card1 = w.card_for(ws, adm1, bob.id).await;
    let carol_card1 = w.card_for(ws, adm1, carol.id).await;

    // Bob rejects -> Carol's sibling card is cancelled, admission revoked, held run cancelled, 0 seats.
    let (st_rej, res_rej) = w.decide(ws, bob_card1, &bob, false).await;
    assert_eq!(st_rej, 200, "{res_rej}");
    assert_eq!(res_rej["status"], json!("rejected"));
    assert_eq!(w.agent_seats(ws, ch1, agent).await, 0);

    let carol_status1: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(carol_card1)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        carol_status1, "cancelled",
        "sibling card must cancel on rejection"
    );
    let adm1_revoked: bool = sqlx::query_scalar(
        "SELECT revoked_at IS NOT NULL AND admitted_at IS NULL FROM dm_agent_admission WHERE id = $1",
    )
    .bind(adm1)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(adm1_revoked);

    // Recreate same set with fresh clientRequestId -> brand-new room & fresh admission.
    let (st2, r2) = w
        .create_group(ws, &alice, &[bob.id, carol.id, agent], None, "rej-2")
        .await;
    assert_eq!(st2, 201, "{r2}");
    let ch2 = uuid_at(&r2, "/channel/id");
    let adm2 = uuid_at(&r2, "/agentRequests/0/admissionId");
    assert_ne!(ch2, ch1, "recreation after rejection must make a new room");
    assert_ne!(adm2, adm1, "recreation must raise a fresh admission");

    let bob_card2 = w.card_for(ws, adm2, bob.id).await;
    let carol_card2 = w.card_for(ws, adm2, carol.id).await;
    assert_eq!(w.decide(ws, bob_card2, &bob, true).await.0, 200);
    assert_eq!(w.decide(ws, carol_card2, &carol, true).await.0, 200);
    assert_eq!(w.agent_seats(ws, ch2, agent).await, 1);
    assert_eq!(
        w.agent_seats(ws, ch1, agent).await,
        0,
        "previous rejected room must stay humans-only"
    );

    // --- B. Expiry path ---
    let (st3, r3) = w
        .create_group(ws, &alice, &[bob.id, carol.id, agent], None, "exp-1")
        .await;
    assert_eq!(st3, 201, "{r3}");
    let ch3 = uuid_at(&r3, "/channel/id");
    let adm3 = uuid_at(&r3, "/agentRequests/0/admissionId");
    let bob_card3 = w.card_for(ws, adm3, bob.id).await;
    let carol_card3 = w.card_for(ws, adm3, carol.id).await;

    sqlx::query(
        "UPDATE dm_agent_admission SET expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .bind(adm3)
    .execute(&w.su)
    .await
    .unwrap();
    let (st_exp, res_exp) = w.decide(ws, bob_card3, &bob, true).await;
    assert_eq!(st_exp, 200, "{res_exp}");
    assert_eq!(res_exp["status"], json!("expired"));
    assert_eq!(w.agent_seats(ws, ch3, agent).await, 0);
    let carol_status3: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(carol_card3)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        carol_status3, "cancelled",
        "sibling card must cancel on expiry"
    );

    // Recreate same set after expiry -> brand-new room & fresh admission.
    let (st4, r4) = w
        .create_group(ws, &alice, &[bob.id, carol.id, agent], None, "exp-2")
        .await;
    assert_eq!(st4, 201, "{r4}");
    let ch4 = uuid_at(&r4, "/channel/id");
    let adm4 = uuid_at(&r4, "/agentRequests/0/admissionId");
    assert_ne!(ch4, ch3, "recreation after expiry must make a new room");
    assert_ne!(adm4, adm3);
    let bob_card4 = w.card_for(ws, adm4, bob.id).await;
    let carol_card4 = w.card_for(ws, adm4, carol.id).await;
    assert_eq!(w.decide(ws, bob_card4, &bob, true).await.0, 200);
    assert_eq!(w.decide(ws, carol_card4, &carol, true).await.0, 200);
    assert_eq!(w.agent_seats(ws, ch4, agent).await, 1);
    assert_eq!(w.agent_seats(ws, ch3, agent).await, 0);
}

// ---------------------------------------------------------------------------
// 3. D7 ①②③④⑥: Creation-time invocation proof & byte-identical uniform refusal
//    (SABOTAGE TARGET: removing creation-time invocation proof turns this RED)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_invocation_proof_and_byte_identical_uniform_refusal() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-d7").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let admin = w.human(ws, "admin", "관리자").await;

    let (valid_team, _) = w.seed_team_agent(ws, alice.id, "정상팀봇").await;

    // 1) Owner-only agent owned by Bob (classified personal, uses_owner_key=true so Bob can invoke).
    let (bobs_owner_only, _) = w
        .seed_agent(
            ws,
            bob.id,
            "밥전용봇",
            "owner_only",
            true,
            false,
            false,
            Some("personal"),
            "classified",
        )
        .await;
    // 2) Personal agent owned by Alice (not even Alice may pre-admit).
    let (alices_personal, _) = w
        .seed_agent(
            ws,
            alice.id,
            "앨리스개인봇",
            "owner_only",
            false,
            true,
            false,
            Some("personal"),
            "classified",
        )
        .await;
    // 3) Personal agent owned by Bob.
    let (bobs_personal, _) = w
        .seed_agent(
            ws,
            bob.id,
            "밥개인봇",
            "owner_only",
            false,
            true,
            false,
            Some("personal"),
            "classified",
        )
        .await;
    // 4) Paused team agent.
    let (paused_agent, _) = w
        .seed_agent(
            ws,
            alice.id,
            "멈춘봇",
            "workspace",
            false,
            false,
            true,
            Some("team"),
            "classified",
        )
        .await;
    // 5) Hosted agent with disconnected connection.
    let (disconnected_hosted, _) = w.seed_team_agent(ws, alice.id, "끊긴호스트봇").await;
    w.seed_hosted_connection(ws, disconnected_hosted, alice.id, false)
        .await;
    // 6) Hosted agent with active connection NOT confirmed by its owner (confirmed by admin instead).
    let (unconfirmed_hosted, _) = w.seed_team_agent(ws, alice.id, "미확인호스트봇").await;
    w.seed_hosted_connection(ws, unconfirmed_hosted, admin.id, true)
        .await;
    // 7) Owner-only agent owned by Alice whose classification is still `pending`.
    let (pending_class_agent, _) = w
        .seed_agent(
            ws,
            alice.id,
            "분류대기봇",
            "owner_only",
            true,
            false,
            false,
            None,
            "pending",
        )
        .await;
    // 8) Connector-owned agent owned by Bob (migration 139: connector_owner_human_id = owner_human_id).
    let (connector_agent, _) = w.seed_team_agent(ws, bob.id, "앱봇").await;
    sqlx::query("UPDATE agent SET connector_owner_human_id = $2 WHERE member_id = $1")
        .bind(connector_agent)
        .bind(bob.id)
        .execute(&w.su)
        .await
        .expect("set connector owner");

    let path = format!("/v1/workspaces/{ws}/dms/groups");
    let mut refusal_bodies = BTreeSet::new();
    let cases: Vec<(&str, &Person, Vec<Uuid>)> = vec![
        (
            "non-owner picking owner_only",
            &alice,
            vec![bob.id, bobs_owner_only],
        ),
        (
            "admin picking another's owner_only",
            &admin,
            vec![bob.id, bobs_owner_only],
        ),
        (
            "owner picking own personal_agent",
            &alice,
            vec![bob.id, alices_personal],
        ),
        (
            "non-owner picking personal_agent",
            &alice,
            vec![bob.id, bobs_personal],
        ),
        ("paused team agent", &alice, vec![bob.id, paused_agent]),
        (
            "disconnected hosted agent",
            &alice,
            vec![bob.id, disconnected_hosted],
        ),
        (
            "unconfirmed hosted agent",
            &alice,
            vec![bob.id, unconfirmed_hosted],
        ),
        (
            "pending classification owner_only",
            &alice,
            vec![bob.id, pending_class_agent],
        ),
        (
            "non-owner picking connector agent",
            &alice,
            vec![bob.id, connector_agent],
        ),
        (
            "mixed valid + uninvocable must roll back whole creation",
            &alice,
            vec![bob.id, valid_team, bobs_owner_only],
        ),
    ];

    for (label, caller, member_ids) in cases {
        let req_bytes = serde_json::to_vec(&json!({
            "memberIds": member_ids,
            "clientRequestId": format!("d7-{}", Uuid::new_v4().simple()),
        }))
        .unwrap();
        let (st, raw) = w
            .call_raw(Method::POST, &path, Some(&caller.token), Some(req_bytes))
            .await;
        assert_eq!(st, 400, "{label}: {raw}");
        refusal_bodies.insert(raw);
    }

    assert_eq!(
        refusal_bodies.len(),
        1,
        "D7 ③: every uninvocable agent refusal MUST be byte-identical: {refusal_bodies:?}"
    );
    let uniform_refusal: Value =
        serde_json::from_str(refusal_bodies.iter().next().expect("uniform refusal body"))
            .expect("valid json refusal");
    assert_eq!(
        uniform_refusal["error"]["code"],
        json!("group_dm_agent_not_callable"),
        "D7 ③: uniform refusal must carry error.code = group_dm_agent_not_callable: {uniform_refusal}"
    );
    assert_eq!(w.dm_count(ws).await, 0, "0 rooms on any invocation failure");
    let total_admissions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM dm_agent_admission WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    let total_approvals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(total_admissions, 0);
    assert_eq!(total_approvals, 0);

    // D7 ④ positive control: Bob (owner!) succeeds with the exact same `bobs_owner_only` agent.
    let (st_ok, ok_body) = w
        .create_group(
            ws,
            &bob,
            &[alice.id, carol.id, bobs_owner_only],
            None,
            "d7-owner-ok",
        )
        .await;
    assert_eq!(st_ok, 201, "{ok_body}");
    let ch_ok = uuid_at(&ok_body, "/channel/id");
    let adm_ok = uuid_at(&ok_body, "/agentRequests/0/admissionId");
    let alice_card = w.card_for(ws, adm_ok, alice.id).await;
    let carol_card = w.card_for(ws, adm_ok, carol.id).await;

    // D7 ⑥: admin cannot decide on behalf of alice (outside admin -> 404).
    assert_eq!(w.decide(ws, alice_card, &admin, true).await.0, 404);
    assert_eq!(w.decide(ws, alice_card, &bob, true).await.0, 403);
    assert_eq!(w.agent_seats(ws, ch_ok, bobs_owner_only).await, 0);

    assert_eq!(w.decide(ws, alice_card, &alice, true).await.0, 200);
    assert_eq!(w.decide(ws, carol_card, &carol, true).await.0, 200);
    assert_eq!(w.agent_seats(ws, ch_ok, bobs_owner_only).await, 1);
    assert_eq!(w.agent_job_count(ws).await, 0);
}

// ---------------------------------------------------------------------------
// 4. D6 ⑪ · D7 ⑤: Pre-admission card wording (reading scope + hosted delivery
//    row) and vote-time re-proof on pause / connection rotation
//    (SABOTAGE TARGET: removing `reprove_dm_admission_in_tx` turns this RED)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_card_wording_and_hosted_reproof_on_pause_or_connection_change() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-card-hosted").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;

    let (managed_agent, _) = w.seed_team_agent(ws, alice.id, "내장봇").await;
    let (hosted_agent, _) = w.seed_team_agent(ws, alice.id, "호스트봇").await;
    let (conn1, _) = w
        .seed_hosted_connection(ws, hosted_agent, alice.id, true)
        .await;

    // 1. Check managed vs hosted pre-admission card wording rows.
    let (st_m, rm) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, managed_agent],
            None,
            "wording-managed",
        )
        .await;
    assert_eq!(st_m, 201, "{rm}");
    let adm_m = uuid_at(&rm, "/agentRequests/0/admissionId");
    let bob_card_m = w.card_for(ws, adm_m, bob.id).await;
    let props_m: Value = sqlx::query_scalar(
        "SELECT m.props FROM message m JOIN approval a ON a.request_message_id = m.id \
          WHERE a.id = $1",
    )
    .bind(bob_card_m)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let rows_m = props_m["action"]["rows"].as_array().expect("managed rows");
    let rows_m_str = serde_json::to_string(rows_m).unwrap();
    assert!(
        rows_m_str.contains("들어온 뒤의 글만 봐요. 이전 대화는 보지 않아요"),
        "managed pre-admission reading scope: {rows_m_str}"
    );
    assert!(
        !rows_m_str.contains("부른 메시지 하나"),
        "pre-admission card must NOT mention trigger message: {rows_m_str}"
    );
    assert!(
        !rows_m_str.contains("외부 런타임으로 전달돼요"),
        "non-hosted agent card must NOT show hosted delivery warning: {rows_m_str}"
    );

    let (st_h, rh) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, hosted_agent],
            None,
            "wording-hosted",
        )
        .await;
    assert_eq!(st_h, 201, "{rh}");
    let ch_h = uuid_at(&rh, "/channel/id");
    let adm_h = uuid_at(&rh, "/agentRequests/0/admissionId");
    let bob_card_h = w.card_for(ws, adm_h, bob.id).await;
    let carol_card_h = w.card_for(ws, adm_h, carol.id).await;
    let props_h: Value = sqlx::query_scalar(
        "SELECT m.props FROM message m JOIN approval a ON a.request_message_id = m.id \
          WHERE a.id = $1",
    )
    .bind(bob_card_h)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let rows_h = props_h["action"]["rows"].as_array().expect("hosted rows");
    let rows_h_str = serde_json::to_string(rows_h).unwrap();
    assert!(
        rows_h_str.contains("들어온 뒤의 글만 봐요. 이전 대화는 보지 않아요"),
        "hosted pre-admission reading scope: {rows_h_str}"
    );
    assert!(
        rows_h_str.contains("이 대화의 글이 외부 런타임으로 전달돼요"),
        "hosted pre-admission card MUST include external runtime warning row: {rows_h_str}"
    );

    // 2. Hosted positive seating + inbox fan-out after seating (0 jobs at seating).
    assert_eq!(w.decide(ws, bob_card_h, &bob, true).await.0, 200);
    assert_eq!(w.decide(ws, carol_card_h, &carol, true).await.0, 200);
    assert_eq!(w.agent_seats(ws, ch_h, hosted_agent).await, 1);
    assert_eq!(w.agent_job_count(ws).await, 0);

    let covered: Vec<Uuid> = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar("SELECT hosted_connection_channel_ids($1, $2)")
                    .bind(ws)
                    .bind(conn1)
                    .fetch_one(conn)
                    .await?,
            )
        })
    })
    .await
    .expect("hosted_connection_channel_ids");
    assert!(
        covered.contains(&ch_h),
        "pinned connection covers admitted group DM"
    );

    assert_eq!(
        w.send_msg(ws, ch_h, &alice, "호스트 착석 후 대화", None)
            .await
            .0,
        201
    );
    let inbox_events: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM hosted_agent_inbox_event e \
           JOIN message m ON m.workspace_id = e.workspace_id AND m.id = e.source_message_id \
          WHERE e.workspace_id = $1 AND e.connection_id = $2 \
            AND e.event_kind = 'message' AND m.body = '호스트 착석 후 대화'",
    )
    .bind(ws)
    .bind(conn1)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        inbox_events > 0,
        "post-seating message must reach pinned hosted connection"
    );

    // 3. D7 ⑤ re-proof on pause AFTER invite (separate room, consent NOT consumed).
    let (hosted_pause, _) = w.seed_team_agent(ws, alice.id, "호스트멈춤봇").await;
    w.seed_hosted_connection(ws, hosted_pause, alice.id, true)
        .await;
    let (st_p, rp) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, hosted_pause],
            None,
            "reprove-pause",
        )
        .await;
    assert_eq!(st_p, 201, "{rp}");
    let ch_p = uuid_at(&rp, "/channel/id");
    let adm_p = uuid_at(&rp, "/agentRequests/0/admissionId");
    let bob_card_p = w.card_for(ws, adm_p, bob.id).await;
    let carol_card_p = w.card_for(ws, adm_p, carol.id).await;
    assert_eq!(w.decide(ws, bob_card_p, &bob, true).await.0, 200);

    sqlx::query(
        "UPDATE agent_profile SET paused = true WHERE workspace_id = $1 AND agent_member_id = $2",
    )
    .bind(ws)
    .bind(hosted_pause)
    .execute(&w.su)
    .await
    .unwrap();

    let (st_fail_p, res_fail_p) = w.decide(ws, carol_card_p, &carol, true).await;
    assert_eq!(
        st_fail_p, 403,
        "paused agent must fail vote-time re-proof: {res_fail_p}"
    );
    assert_eq!(w.agent_seats(ws, ch_p, hosted_pause).await, 0);
    let carol_p_status: String =
        sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
            .bind(carol_card_p)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        carol_p_status, "pending",
        "failed re-proof must not consume consent"
    );

    // 4. D7 ⑤ re-proof on hosted connection rotation AFTER invite: what people were asked about is gone, so the request ends
    //    for everybody and the consent is NOT consumed (ADR-0217 증보 2, #8126).
    let (hosted_rot, _) = w.seed_team_agent(ws, alice.id, "호스트교체봇").await;
    let (old_conn, _) = w
        .seed_hosted_connection(ws, hosted_rot, alice.id, true)
        .await;
    let (st_r, rr) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, hosted_rot],
            None,
            "reprove-rotate",
        )
        .await;
    assert_eq!(st_r, 201, "{rr}");
    let ch_r = uuid_at(&rr, "/channel/id");
    let adm_r = uuid_at(&rr, "/agentRequests/0/admissionId");
    let bob_card_r = w.card_for(ws, adm_r, bob.id).await;
    let carol_card_r = w.card_for(ws, adm_r, carol.id).await;
    assert_eq!(w.decide(ws, bob_card_r, &bob, true).await.0, 200);

    // Expire old_conn and activate a brand-new connection for hosted_rot.
    sqlx::query(
        "UPDATE hosted_agent_connection \
            SET status = 'expired', active_token_id = NULL \
          WHERE id = $1",
    )
    .bind(old_conn)
    .execute(&w.su)
    .await
    .unwrap();
    let (new_conn, _) = w
        .seed_hosted_connection(ws, hosted_rot, alice.id, true)
        .await;
    assert_ne!(new_conn, old_conn);

    let (st_fail_r, res_fail_r) = w.decide(ws, carol_card_r, &carol, true).await;
    assert_eq!(
        (st_fail_r, res_fail_r["status"].as_str()),
        (200, Some("cancelled")),
        "rotated hosted connection must fail vote-time re-proof: {res_fail_r}"
    );
    assert_eq!(w.agent_seats(ws, ch_r, hosted_rot).await, 0);
    let (carol_r_status, decided_by): (String, Option<Uuid>) =
        sqlx::query_as("SELECT status::text, decided_by FROM approval WHERE id = $1")
            .bind(carol_card_r)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        (carol_r_status.as_str(), decided_by),
        ("cancelled", None),
        "connection mismatch must not consume consent"
    );
}

// ---------------------------------------------------------------------------
// 5. D4 ② · ⑦ + #5391: Seating a pre-admitted agent re-checks the 10-member
//    cap (including suspended seats) cleanly with 409 and 0 writes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_seating_rechecks_10_member_cap_including_suspended_seats() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-cap").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let mut peers = Vec::new();
    for i in 0..8 {
        peers.push(w.human(ws, "member", &format!("참여자{i}")).await);
    }
    let (agent_pre, _) = w.seed_team_agent(ws, alice.id, "사전봇").await;
    let (agent_fill, fill_handle) = w.seed_team_agent(ws, alice.id, "선점봇").await;

    // 8 other humans + 1 pre-admitted agent = 9 recipients (9 active humans + 1 pending agent = 10).
    let mut recipients: Vec<Uuid> = peers.iter().map(|p| p.id).collect();
    recipients.push(agent_pre);
    let (st, created) = w
        .create_group(ws, &alice, &recipients, None, "cap-pre-1")
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = uuid_at(&created, "/channel/id");
    let adm_pre = uuid_at(&created, "/agentRequests/0/admissionId");
    assert_eq!(w.active_member_count(ch).await, 9);

    // Before agent_pre is seated, @-mention admits agent_fill to occupy seat #10.
    let (st_m, _) = w
        .send_msg(
            ws,
            ch,
            &alice,
            &format!("@{fill_handle} 10번 좌석 선점"),
            None,
        )
        .await;
    assert_eq!(st_m, 201);
    let adm_fill: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent_fill)
    .fetch_one(&w.su)
    .await
    .unwrap();
    for peer in &peers {
        let card = w.card_for(ws, adm_fill, peer.id).await;
        assert_eq!(w.decide(ws, card, peer, true).await.0, 200);
    }
    assert_eq!(w.active_member_count(ch).await, 10);
    assert_eq!(w.agent_seats(ws, ch, agent_fill).await, 1);

    // Subcase A: all 9 active humans + 1 seated agent_fill = 10 active seats.
    // Approving `agent_pre` hits `dm_room_at_member_cap_in_tx` -> deterministic 409
    // (0 writes, never 500 DB trigger error).
    let card_pre = w.card_for(ws, adm_pre, peers[1].id).await;
    let (st_cap, res_cap) = w.decide(ws, card_pre, &peers[1], true).await;
    assert_eq!(
        st_cap, 409,
        "pre-admission approval at 10-member cap must return 409: {res_cap}"
    );
    assert_eq!(res_cap["status"], json!("action_args_invalid"));
    assert_eq!(w.active_member_count(ch).await, 10);
    assert_eq!(w.agent_seats(ws, ch, agent_pre).await, 0);

    let decisions_written: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval_decision WHERE approval_id = $1")
            .bind(card_pre)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        decisions_written, 0,
        "cap refusal must write 0 decision rows"
    );

    // Subcase B (D4 ⑦): a suspended human seat still counts toward the 10-member cap.
    // Suspend peers[0] (their membership stays `left_at IS NULL`, so dm_active_member_count = 10),
    // then propose a fresh agent_third via @-mention (required_human_ids = the 7 remaining active
    // peers so audience check passes at vote time) -> vote still hits 409 cap, NOT 500 trigger.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(peers[0].id)
        .execute(&w.su)
        .await
        .unwrap();
    let (agent_third, third_handle) = w.seed_team_agent(ws, alice.id, "정지상한봇").await;
    let (st_m3, _) = w
        .send_msg(
            ws,
            ch,
            &alice,
            &format!("@{third_handle} 정지좌석 상한 확인"),
            None,
        )
        .await;
    assert_eq!(st_m3, 201);
    let adm_third: Uuid = sqlx::query_scalar(
        "SELECT id FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(ch)
    .bind(agent_third)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let card_third = w.card_for(ws, adm_third, peers[1].id).await;
    let (st_cap_susp, res_cap_susp) = w.decide(ws, card_third, &peers[1], true).await;
    assert_eq!(
        st_cap_susp, 409,
        "suspended seat must still count in dm_active_member_count (409, never 500): {res_cap_susp}"
    );
    assert_eq!(res_cap_susp["status"], json!("action_args_invalid"));
    assert_eq!(w.active_member_count(ch).await, 10);
    assert_eq!(w.agent_seats(ws, ch, agent_third).await, 0);
}

// ---------------------------------------------------------------------------
// 6. D6 ⑩ + #5391: Seated owner-only agent — non-owner thread reply delivers
//    0 jobs, while owner thread reply delivers 1 job (positive control)
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_owner_only_agent_thread_reply_by_non_owner_delivers_zero_jobs() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-thread-wake").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;

    let (owner_bot, owner_bot_handle) = w
        .seed_agent(
            ws,
            alice.id,
            "앨리스전용봇",
            "owner_only",
            true,
            false,
            false,
            Some("personal"),
            "classified",
        )
        .await;

    // Alice (owner) creates group DM with [bob, owner_bot]; Bob approves -> seated, 0 jobs.
    let (st, created) = w
        .create_group(ws, &alice, &[bob.id, owner_bot], None, "thread-wake-1")
        .await;
    assert_eq!(st, 201, "{created}");
    let ch = uuid_at(&created, "/channel/id");
    let adm = uuid_at(&created, "/agentRequests/0/admissionId");
    let bob_card = w.card_for(ws, adm, bob.id).await;
    assert_eq!(w.decide(ws, bob_card, &bob, true).await.0, 200);
    assert_eq!(w.agent_seats(ws, ch, owner_bot).await, 1);
    assert_eq!(w.agent_job_count(ws).await, 0);

    // Seated owner_bot opens a thread (top-level text message authored by owner_bot).
    let root_msg = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            send_message_in_tx(
                conn,
                ws,
                NewMessage::text(ch, owner_bot, "스레드 시작 안내"),
            )
            .await
        })
    })
    .await
    .expect("seated owner_bot posts thread root");
    let root_id = root_msg.message.id;

    // Negative control 1 (D6 ⑩): non-owner (Bob) replies in that thread -> 0 jobs, audited skip.
    let (st_bob_reply, bob_reply) = w
        .send_msg(
            ws,
            ch,
            &bob,
            "소유자 아닌 사람의 스레드 답글",
            Some(root_id),
        )
        .await;
    assert_eq!(st_bob_reply, 201, "{bob_reply}");
    assert_eq!(
        w.agent_job_count(ws).await,
        0,
        "non-owner thread reply to owner-only agent MUST deliver 0 jobs"
    );
    let skipped_reason: Option<String> = sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.thread_wake.skipped' \
            AND actor_member_id = $2 \
          ORDER BY created_at DESC LIMIT 1",
    )
    .bind(ws)
    .bind(bob.id)
    .fetch_optional(&w.su)
    .await
    .unwrap();
    assert_eq!(
        skipped_reason.as_deref(),
        Some("owner_only_non_owner"),
        "thread wake skip must record owner_only_non_owner"
    );

    // Negative control 2: non-owner explicit @mention of seated owner_bot -> still 0 jobs.
    let (st_bob_mention, _) = w
        .send_msg(
            ws,
            ch,
            &bob,
            &format!("@{owner_bot_handle} 직접 호출도 거절"),
            None,
        )
        .await;
    assert_eq!(st_bob_mention, 201);
    assert_eq!(
        w.agent_job_count(ws).await,
        0,
        "non-owner explicit mention of seated owner-only agent MUST deliver 0 jobs"
    );

    // Positive control: owner (Alice) replies in the same thread -> 1 job delivered!
    let (st_alice_reply, alice_reply) = w
        .send_msg(ws, ch, &alice, "소유자의 스레드 답글", Some(root_id))
        .await;
    assert_eq!(st_alice_reply, 201, "{alice_reply}");
    assert_eq!(
        w.agent_job_count(ws).await,
        1,
        "owner thread reply MUST wake owner-only agent (positive control)"
    );
    let queued_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'agent.thread_wake.queued' \
            AND actor_member_id = $2",
    )
    .bind(ws)
    .bind(alice.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(queued_count, 1);
}

// ---------------------------------------------------------------------------
// 7. #7098: a member's own (personal external) connection is offered into a group DM
//    only at its owner's request — never by another member, whether or not the owner is
//    in the room. Both offer paths (group creation pre-admission and the @-mention
//    proposal) and the vote-time re-proof read the same `dm_admission_invocable`.
// ---------------------------------------------------------------------------

/// Seed `owner`'s own external connection: active, confirmed by the owner, marked personal
/// external, in a workspace whose member registration switch (R87) is on.
async fn seed_personal_connection(w: &World, ws: Uuid, owner: Uuid) -> (Uuid, String) {
    let (agent, handle) = w.seed_team_agent(ws, owner, "개인연결").await;
    w.seed_hosted_connection(ws, agent, owner, true).await;
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                classification_pending_reason = NULL, invocation_scope = 'workspace', \
                personal_external_owner_id = owner_human_id \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(agent)
    .execute(&w.su)
    .await
    .expect("make the agent a personal external connection");
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(settings, \
           '{member_personal_hosted_connections}', 'true'::jsonb) WHERE id = $1",
    )
    .bind(ws)
    .execute(&w.su)
    .await
    .expect("allow personal connections");
    (agent, handle)
}

/// (requests for `agent` [in `channel`], approval cards, `dm.agent.admission_requested` rows)
async fn admission_rows(
    w: &World,
    ws: Uuid,
    agent: Uuid,
    channel: Option<Uuid>,
) -> (i64, i64, i64) {
    let requests: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM dm_agent_admission \
          WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND ($3::uuid IS NULL OR channel_id = $3)",
    )
    .bind(ws)
    .bind(agent)
    .bind(channel)
    .fetch_one(&w.su)
    .await
    .expect("count admissions");
    let approvals: i64 =
        sqlx::query_scalar("SELECT count(*) FROM approval WHERE workspace_id = $1")
            .bind(ws)
            .fetch_one(&w.su)
            .await
            .expect("count approvals");
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'dm.agent.admission_requested'",
    )
    .bind(ws)
    .fetch_one(&w.su)
    .await
    .expect("count admission audit rows");
    (requests, approvals, audits)
}

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_personal_connection_offer_by_owner_only_on_group_creation() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-7098-create").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (bobs_conn, _) = seed_personal_connection(&w, ws, bob.id).await;

    // ① Owner absent: Alice picks Bob's connection → uniform refusal, 0 rooms.
    let (st, body) = w
        .create_group(ws, &alice, &[carol.id, bobs_conn], None, "7098-absent")
        .await;
    assert_eq!(
        st, 400,
        "non-owner pre-admitting another's connection: {body}"
    );
    assert_eq!(body["error"]["code"], json!("group_dm_agent_not_callable"));
    // ② Owner present: still not Alice's to offer.
    let (st, body) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id, bobs_conn],
            None,
            "7098-present",
        )
        .await;
    assert_eq!(
        st, 400,
        "owner in the room does not make it Alice's offer: {body}"
    );
    assert_eq!(body["error"]["code"], json!("group_dm_agent_not_callable"));
    assert_eq!(w.dm_count(ws).await, 0);
    assert_eq!(admission_rows(&w, ws, bobs_conn, None).await, (0, 0, 0));

    // ③ Positive control, through the vote-time re-proof (requester = owner): Bob
    // pre-admits his own connection, both others consent → seated.
    let (st, body) = w
        .create_group(
            ws,
            &bob,
            &[alice.id, carol.id, bobs_conn],
            None,
            "7098-owner",
        )
        .await;
    assert_eq!(st, 201, "owner pre-admitting own connection: {body}");
    let ch = uuid_at(&body, "/channel/id");
    let adm = uuid_at(&body, "/agentRequests/0/admissionId");
    assert_eq!(admission_rows(&w, ws, bobs_conn, Some(ch)).await, (1, 2, 1));
    let alice_card = w.card_for(ws, adm, alice.id).await;
    let carol_card = w.card_for(ws, adm, carol.id).await;
    assert_eq!(w.decide(ws, alice_card, &alice, true).await.0, 200);
    assert_eq!(w.decide(ws, carol_card, &carol, true).await.0, 200);
    assert_eq!(w.agent_seats(ws, ch, bobs_conn).await, 1);
}

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_personal_connection_offer_by_owner_only_on_mention() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let ws = w.workspace("gdm-preadmit-7098-mention").await;

    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let dave = w.human(ws, "member", "데이브").await;
    let (bobs_conn, bobs_handle) = seed_personal_connection(&w, ws, bob.id).await;

    // ① Owner absent: Alice @-mentions Bob's connection in a group DM without Bob.
    let (st, body) = w
        .create_group(
            ws,
            &alice,
            &[carol.id, dave.id],
            None,
            "7098-mention-absent",
        )
        .await;
    assert_eq!(st, 201, "{body}");
    let ch_absent = uuid_at(&body, "/channel/id");
    let (st, _) = w
        .send_msg(
            ws,
            ch_absent,
            &alice,
            &format!("@{bobs_handle} 여기 들어와"),
            None,
        )
        .await;
    assert_eq!(st, 201);
    assert_eq!(admission_rows(&w, ws, bobs_conn, None).await, (0, 0, 0));
    assert_eq!(w.agent_seats(ws, ch_absent, bobs_conn).await, 0);

    // ② Owner present: Carol's mention is refused too.
    let (st, body) = w
        .create_group(
            ws,
            &alice,
            &[bob.id, carol.id],
            None,
            "7098-mention-present",
        )
        .await;
    assert_eq!(st, 201, "{body}");
    let ch_present = uuid_at(&body, "/channel/id");
    let (st, _) = w
        .send_msg(
            ws,
            ch_present,
            &carol,
            &format!("@{bobs_handle} 들어와"),
            None,
        )
        .await;
    assert_eq!(st, 201);
    assert_eq!(admission_rows(&w, ws, bobs_conn, None).await, (0, 0, 0));
    assert_eq!(w.agent_seats(ws, ch_present, bobs_conn).await, 0);

    // ③ Positive control: the owner asks → one request, two cards, one audit row.
    let (st, _) = w
        .send_msg(
            ws,
            ch_present,
            &bob,
            &format!("@{bobs_handle} 들어와 줘"),
            None,
        )
        .await;
    assert_eq!(st, 201);
    assert_eq!(
        admission_rows(&w, ws, bobs_conn, Some(ch_present)).await,
        (1, 2, 1)
    );
    assert_eq!(w.agent_seats(ws, ch_present, bobs_conn).await, 0);
}

// ---------------------------------------------------------------------------
// 8. #7128: an old pending request raised by a non-owner — while the connection was still
//    offerable to them — never seats the owner's own connection on its last consent: the
//    vote-time re-proof reads the stored requester, not the voter.
// ---------------------------------------------------------------------------

struct OldRequest {
    w: World,
    ws: Uuid,
    bob: Person,
    ch: Uuid,
    conn: Uuid,
    handle: String,
    adm: Uuid,
    last: Person,
    last_card: Uuid,
}

/// A half-consented @-mention request in a group DM {Alice, Bob, Carol} for Bob's connection,
/// raised by Bob (`by_owner`) or Alice while it was still a team agent. One participant has
/// consented; then the connection becomes Bob's own (the same switch as
/// `seed_personal_connection`), so the requester is the only condition that differs.
async fn old_request(hint: &str, by_owner: bool) -> OldRequest {
    let w = World::boot().await;
    let ws = w.workspace(hint).await;
    let alice = w.human(ws, "member", "앨리스").await;
    let bob = w.human(ws, "member", "밥").await;
    let carol = w.human(ws, "member", "캐롤").await;
    let (conn, handle) = w.seed_team_agent(ws, bob.id, "개인연결").await;
    w.seed_hosted_connection(ws, conn, bob.id, true).await;
    let (st, body) = w
        .create_group(ws, &alice, &[bob.id, carol.id], None, hint)
        .await;
    assert_eq!(st, 201, "{body}");
    let ch = uuid_at(&body, "/channel/id");
    let (requester, first, last) = if by_owner {
        (bob.clone(), alice, carol)
    } else {
        (alice, carol, bob.clone())
    };
    let (st, _) = w
        .send_msg(ws, ch, &requester, &format!("@{handle} 들어와"), None)
        .await;
    assert_eq!(st, 201);
    let (adm, requested_by): (Uuid, Uuid) = sqlx::query_as(
        "SELECT id, requested_by FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(ws)
    .bind(ch)
    .bind(conn)
    .fetch_one(&w.su)
    .await
    .expect("the old pending request");
    assert_eq!(requested_by, requester.id);
    let first_card = w.card_for(ws, adm, first.id).await;
    assert_eq!(w.decide(ws, first_card, &first, true).await.0, 200);
    sqlx::query(
        "UPDATE agent SET classification = 'personal', classification_status = 'classified', \
                classification_source = 'self_registration', classified_at = now(), \
                classification_pending_reason = NULL, invocation_scope = 'workspace', \
                personal_external_owner_id = owner_human_id \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(conn)
    .execute(&w.su)
    .await
    .expect("the connection becomes Bob's own");
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(settings, \
           '{member_personal_hosted_connections}', 'true'::jsonb) WHERE id = $1",
    )
    .bind(ws)
    .execute(&w.su)
    .await
    .expect("allow personal connections");
    let last_card = w.card_for(ws, adm, last.id).await;
    OldRequest {
        w,
        ws,
        bob,
        ch,
        conn,
        handle,
        adm,
        last,
        last_card,
    }
}

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_old_non_owner_request_last_consent_refused() {
    let _guard = test_lock().await;
    let o = old_request("gdm-preadmit-7128-old", false).await;
    let (w, ws) = (&o.w, o.ws);
    let jobs = w.agent_job_count(ws).await;
    assert_eq!(admission_rows(w, ws, o.conn, Some(o.ch)).await, (1, 2, 1));

    // Bob's own consent is the last one; Alice asked, so it stays refused.
    let (st, res) = w.decide(ws, o.last_card, &o.last, true).await;
    assert_eq!(
        st, 403,
        "old non-owner request must fail the vote re-proof: {res}"
    );
    assert_eq!(res["status"], json!("args_invalid"));
    assert_eq!(w.agent_seats(ws, o.ch, o.conn).await, 0);
    assert_eq!(w.agent_job_count(ws).await - jobs, 0);
    let card: String = sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
        .bind(o.last_card)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(card, "pending", "a refused re-proof spends no consent");

    // While the old request still waits, the owner's own mention adds no request.
    let mention = format!("@{} 들어와 줘", o.handle);
    assert_eq!(w.send_msg(ws, o.ch, &o.bob, &mention, None).await.0, 201);
    assert_eq!(admission_rows(w, ws, o.conn, Some(o.ch)).await, (1, 2, 1));
    // Once it has expired, the owner's mention raises one new request of his own.
    sqlx::query(
        "UPDATE dm_agent_admission SET expires_at = now() - interval '1 second' WHERE id = $1",
    )
    .bind(o.adm)
    .execute(&w.su)
    .await
    .unwrap();
    assert_eq!(w.send_msg(ws, o.ch, &o.bob, &mention, None).await.0, 201);
    assert_eq!(admission_rows(w, ws, o.conn, Some(o.ch)).await, (2, 4, 2));
    let newest: Uuid = sqlx::query_scalar(
        "SELECT requested_by FROM dm_agent_admission \
          WHERE workspace_id = $1 AND channel_id = $2 AND id <> $3",
    )
    .bind(ws)
    .bind(o.ch)
    .bind(o.adm)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(newest, o.bob.id);
    assert_eq!(w.agent_seats(ws, o.ch, o.conn).await, 0);
    assert_eq!(w.agent_job_count(ws).await - jobs, 0);
}

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn preadmission_old_owner_request_last_consent_seats_once() {
    let _guard = test_lock().await;
    let o = old_request("gdm-preadmit-7128-owner", true).await;
    let (w, ws) = (&o.w, o.ws);
    let jobs = w.agent_job_count(ws).await;
    let (st, res) = w.decide(ws, o.last_card, &o.last, true).await;
    assert_eq!(
        st, 200,
        "owner's own old request seats on the last consent: {res}"
    );
    assert_eq!(w.agent_seats(ws, o.ch, o.conn).await, 1);
    // The mention request is not admission-only: seating queues its trigger job.
    assert_eq!(w.agent_job_count(ws).await - jobs, 1);
}
