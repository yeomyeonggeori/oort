//! #7520 (ADR-0204 증보 8, LA-E1) — isolated-PG conformance tests for Live Activity
//! token registration, FORCE RLS workspace isolation, single active replacement,
//! late old-activity protection, single status reduction (with approval authority
//! masking), and session/device/channel revocation hooks.
//!
//! Run against isolated PG18 with the `live_activity_registration` migration applied:
//!   `cargo test -p momo-server --test live_activity_pg -- --ignored --test-threads=1`

mod common;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_push::{
    expected_live_activity_topic, AUDIT_LIVE_ACTIVITY_REGISTERED, AUDIT_LIVE_ACTIVITY_UNREGISTERED,
    DEFAULT_IOS_BUNDLE_ID, LIVE_ACTIVITY_PUT_RATE_LIMIT,
};
use momo_server::routes::live_activity::{
    CODE_ACTIVITY_ALREADY_ENDED, CODE_ACTIVITY_RUN_MISMATCH, CODE_APNS_ENV_MISMATCH,
    CODE_DEVICE_PLATFORM_NOT_IOS, CODE_FORBIDDEN, CODE_INVALID_REQUEST,
    CODE_LIVE_ACTIVITY_DISABLED, CODE_LIVE_ACTIVITY_REQUESTER_ONLY,
    CODE_LIVE_ACTIVITY_TOKEN_CONFLICT, CODE_NOT_FOUND, CODE_RATE_LIMITED,
    CODE_RUN_ALREADY_FINISHED, CODE_TOKEN_REVOKED,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

struct World {
    su: PgPool,
    app_pool: PgPool,
    http: reqwest::Client,
    base: String,
}

#[derive(Clone)]
struct Person {
    ws: Uuid,
    id: Uuid,
    email: String,
    token: String,
    refresh_token: String,
}

impl World {
    async fn boot(live_activity_enabled: bool, apns_env: Option<String>) -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app_pool = momo_app_pool().await;
        let state = AppState::new(
            app_pool.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_live_activity_enabled(live_activity_enabled)
        .with_apns_ios_bundle_id(DEFAULT_IOS_BUNDLE_ID)
        .with_apns_env(apns_env)
        .with_channel_archive_enabled(true);
        let base = serve_state_with_connect_info(state).await;
        World {
            su,
            app_pool,
            http: reqwest::Client::new(),
            base,
        }
    }

    async fn workspace(&self, slug_prefix: &str) -> Uuid {
        let ws = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', '{slug_prefix}-{ws}', '{slug_prefix}');"
        ))
        .execute(&self.su)
        .await
        .expect("seed workspace");
        ws
    }

    async fn human(&self, ws: Uuid, name: &str, ws_role: &str) -> Person {
        let id = Uuid::new_v4();
        let email = format!("{id}@live-activity.test");
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'human', '{name}', 'u{h}'); \
             INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
               VALUES ('{id}', '{ws}', '{email}', true, momo_password_hash('{TEST_PASSWORD}')); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{id}', '{ws_role}');",
            h = &id.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed human");

        let resp = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({
                "workspace": ws.to_string(),
                "email": email,
                "password": TEST_PASSWORD,
            }))
            .send()
            .await
            .expect("login");
        assert_eq!(resp.status().as_u16(), 200, "login must succeed");
        let body: Value = resp.json().await.expect("login json");
        Person {
            ws,
            id,
            email,
            token: body["accessToken"].as_str().unwrap().to_string(),
            refresh_token: body["refreshToken"].as_str().unwrap().to_string(),
        }
    }

    async fn login_new_session(&self, person: &Person) -> Person {
        let resp = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({
                "workspace": person.ws.to_string(),
                "email": person.email,
                "password": TEST_PASSWORD,
            }))
            .send()
            .await
            .expect("second login");
        assert_eq!(resp.status().as_u16(), 200, "second login must succeed");
        let body: Value = resp.json().await.expect("second login json");
        Person {
            token: body["accessToken"].as_str().unwrap().to_string(),
            refresh_token: body["refreshToken"].as_str().unwrap().to_string(),
            ..person.clone()
        }
    }

    async fn refresh_session(&self, person: &Person) -> Person {
        let resp = self
            .http
            .post(format!("{}/v1/auth/refresh", self.base))
            .json(&json!({ "refreshToken": person.refresh_token }))
            .send()
            .await
            .expect("refresh");
        assert_eq!(resp.status().as_u16(), 200, "refresh must succeed");
        let body: Value = resp.json().await.expect("refresh json");
        Person {
            token: body["accessToken"].as_str().unwrap().to_string(),
            refresh_token: body["refreshToken"].as_str().unwrap().to_string(),
            ..person.clone()
        }
    }

    async fn agent(&self, ws: Uuid, name: &str) -> Uuid {
        let id = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'agent', '{name}', 'a{h}');",
            h = &id.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed agent");
        id
    }

    async fn channel(&self, ws: Uuid, name: &str, kind: &str, archived: bool) -> Uuid {
        let ch = Uuid::new_v4();
        let archived_expr = if archived { "now()" } else { "NULL" };
        sqlx::raw_sql(&format!(
            "INSERT INTO channel (id, workspace_id, kind, name, archived_at) \
               VALUES ('{ch}', '{ws}', '{kind}', '{name}', {archived_expr}); \
             INSERT INTO channel_seq (workspace_id, channel_id, last_seq) \
               VALUES ('{ws}', '{ch}', 0);"
        ))
        .execute(&self.su)
        .await
        .expect("seed channel");
        ch
    }

    async fn seat(&self, ws: Uuid, channel_id: Uuid, member_id: Uuid, role: &str) {
        sqlx::raw_sql(&format!(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
               VALUES ('{ws}', '{channel_id}', '{member_id}', '{role}') \
             ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL, role = EXCLUDED.role;"
        ))
        .execute(&self.su)
        .await
        .expect("seat member");
    }

    async fn try_register_device(
        &self,
        person: &Person,
        device_id: Uuid,
        platform: &str,
        apns_token: &str,
        env: &str,
    ) -> reqwest::Response {
        self.http
            .post(format!("{}/v1/workspaces/{}/devices", self.base, person.ws))
            .bearer_auth(&person.token)
            .json(&json!({
                "deviceId": device_id.to_string(),
                "platform": platform,
                "apnsToken": apns_token,
                "env": env,
                "topic": DEFAULT_IOS_BUNDLE_ID,
            }))
            .send()
            .await
            .expect("register device")
    }

    async fn register_device(
        &self,
        person: &Person,
        device_id: Uuid,
        platform: &str,
        apns_token: &str,
        env: &str,
    ) {
        let resp = self
            .try_register_device(person, device_id, platform, apns_token, env)
            .await;
        assert!(
            matches!(resp.status().as_u16(), 200 | 201),
            "device register failed: {}",
            resp.status()
        );
    }

    async fn seed_mention_run(
        &self,
        ws: Uuid,
        channel_id: Uuid,
        agent_id: Uuid,
        requester_id: Uuid,
        status: &str,
    ) -> Uuid {
        let msg_id = Uuid::new_v4();
        let run_id = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "WITH next_seq AS ( \
               UPDATE channel_seq SET last_seq = last_seq + 1 \
                WHERE workspace_id = '{ws}' AND channel_id = '{channel_id}' \
               RETURNING last_seq \
             ) \
             INSERT INTO message \
               (id, workspace_id, channel_id, seq, author_member_id, hlc_ts, body, client_msg_id) \
             SELECT '{msg_id}', '{ws}', '{channel_id}', last_seq, '{requester_id}', last_seq, 'hello', '{msg_id}' \
               FROM next_seq; \
             INSERT INTO agent_run \
               (id, workspace_id, channel_id, agent_member_id, trigger_message_id, \
                idempotency_key, status, input) \
             VALUES ('{run_id}', '{ws}', '{channel_id}', '{agent_id}', '{msg_id}', \
                     'mention:{msg_id}:{agent_id}', '{status}'::run_status, '{{}}'::jsonb);"
        ))
        .execute(&self.su)
        .await
        .expect("seed mention run");
        run_id
    }

    async fn seed_work_run(
        &self,
        ws: Uuid,
        channel_id: Uuid,
        agent_id: Uuid,
        requester_id: Uuid,
        status: &str,
    ) -> Uuid {
        let run_id = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO agent_run \
               (id, workspace_id, channel_id, agent_member_id, trigger_message_id, \
                idempotency_key, status, input) \
             VALUES ('{run_id}', '{ws}', '{channel_id}', '{agent_id}', NULL, \
                     'work:{channel_id}:{requester_id}:{agent_id}:{run_id}', '{status}'::run_status, \
                     '{{\"type\":\"work\"}}'::jsonb); \
             INSERT INTO audit_log \
               (workspace_id, actor_member_id, action, target_type, target_id, run_id, detail) \
             VALUES ('{ws}', '{requester_id}', 'agent.work.queued', 'agent_run', '{run_id}', \
                     '{run_id}', '{{}}'::jsonb);"
        ))
        .execute(&self.su)
        .await
        .expect("seed work run");
        run_id
    }

    async fn seed_pending_approval(
        &self,
        ws: Uuid,
        channel_id: Uuid,
        run_id: Uuid,
        agent_id: Uuid,
        action_type: &str,
        payload: &Value,
    ) -> Uuid {
        let approval_id = Uuid::new_v4();
        let msg_id = Uuid::new_v4();
        let payload_str = serde_json::to_string(payload).unwrap().replace('\'', "''");
        sqlx::raw_sql(&format!(
            "WITH next_seq AS ( \
               UPDATE channel_seq SET last_seq = last_seq + 1 \
                WHERE workspace_id = '{ws}' AND channel_id = '{channel_id}' \
               RETURNING last_seq \
             ) \
             INSERT INTO message \
               (id, workspace_id, channel_id, seq, author_member_id, hlc_ts, \
                type, body, run_id, client_msg_id) \
             SELECT '{msg_id}', '{ws}', '{channel_id}', last_seq, '{agent_id}', last_seq, \
                    'approval_request', 'approval', '{run_id}', '{msg_id}' \
               FROM next_seq; \
             INSERT INTO approval \
               (id, workspace_id, channel_id, run_id, requested_by, request_message_id, \
                action_type, status, payload, expires_at) \
             VALUES ('{approval_id}', '{ws}', '{channel_id}', '{run_id}', '{agent_id}', \
                     '{msg_id}', '{action_type}', 'pending', '{payload_str}'::jsonb, \
                     now() + interval '10 minutes');"
        ))
        .execute(&self.su)
        .await
        .expect("seed approval");
        approval_id
    }

    async fn put_la(
        &self,
        token: &str,
        ws: Uuid,
        device_id: Uuid,
        body: &Value,
    ) -> reqwest::Response {
        self.http
            .put(format!(
                "{}/v1/workspaces/{ws}/devices/{device_id}/live-activity",
                self.base
            ))
            .bearer_auth(token)
            .json(body)
            .send()
            .await
            .expect("PUT live-activity")
    }

    async fn get_la(&self, token: &str, ws: Uuid, device_id: Uuid) -> reqwest::Response {
        self.http
            .get(format!(
                "{}/v1/workspaces/{ws}/devices/{device_id}/live-activity",
                self.base
            ))
            .bearer_auth(token)
            .send()
            .await
            .expect("GET live-activity")
    }

    async fn delete_la(
        &self,
        token: &str,
        ws: Uuid,
        device_id: Uuid,
        activity_id: Option<&str>,
    ) -> reqwest::Response {
        let mut url = format!(
            "{}/v1/workspaces/{ws}/devices/{device_id}/live-activity",
            self.base
        );
        if let Some(id) = activity_id {
            url.push_str(&format!("?activityId={id}"));
        }
        self.http
            .delete(url)
            .bearer_auth(token)
            .send()
            .await
            .expect("DELETE live-activity")
    }
}

fn hex_token(tag: u8) -> String {
    // Stable within a run, distinct from active tokens left by earlier PG runs.
    static PREFIX: std::sync::OnceLock<Uuid> = std::sync::OnceLock::new();
    let prefix = PREFIX.get_or_init(Uuid::new_v4).simple();
    format!("{prefix}{tag:032x}")
}

#[tokio::test]
#[ignore = "needs isolated PG18 with live_activity_registration migration"]
async fn la_t1_auth_device_workspace_requester_and_regular_push_token_rejection() {
    let _guard = test_lock().await;

    // 0. Switch OFF -> 503 live_activity_disabled with Cache-Control: no-store.
    let disabled = World::boot(false, None).await;
    let ws0 = disabled.workspace("la-off").await;
    let p0 = disabled.human(ws0, "Alice", "owner").await;
    let resp = disabled.get_la(&p0.token, ws0, Uuid::new_v4()).await;
    assert_eq!(resp.status().as_u16(), 503);
    assert_eq!(resp.headers()["cache-control"], "no-store");
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["error"]["code"], CODE_LIVE_ACTIVITY_DISABLED);

    // 1. Switch ON: verify full subject, device, workspace, regular-token, and requester checks.
    let w = World::boot(true, None).await;
    let ws_a = w.workspace("la-a").await;
    let ws_b = w.workspace("la-b").await;
    let alice = w.human(ws_a, "Alice", "owner").await;
    let bob = w.human(ws_a, "Bob", "member").await;
    let eve = w.human(ws_b, "Eve", "owner").await;
    let agent_a = w.agent(ws_a, "Helper").await;
    let ch_a = w.channel(ws_a, "general", "public", false).await;
    let ch_private = w.channel(ws_a, "secret", "private", false).await;
    let ch_archived = w.channel(ws_a, "old", "public", true).await;
    w.seat(ws_a, ch_a, alice.id, "owner").await;
    w.seat(ws_a, ch_a, bob.id, "member").await;
    w.seat(ws_a, ch_private, bob.id, "member").await;
    w.seat(ws_a, ch_archived, alice.id, "owner").await;

    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);
    let alice_ios = Uuid::new_v4();
    let alice_mac = Uuid::new_v4();
    let bob_ios = Uuid::new_v4();
    let eve_ios = Uuid::new_v4();
    let alice_alert_token = hex_token(0x11);
    w.register_device(&alice, alice_ios, "ios", &alice_alert_token, "production")
        .await;
    w.register_device(&alice, alice_mac, "macos", &hex_token(0x12), "production")
        .await;
    w.register_device(&bob, bob_ios, "ios", &hex_token(0x13), "production")
        .await;
    w.register_device(&eve, eve_ios, "ios", &hex_token(0x14), "production")
        .await;

    let alice_mention_run = w
        .seed_mention_run(ws_a, ch_a, agent_a, alice.id, "running")
        .await;
    let alice_work_run = w
        .seed_work_run(ws_a, ch_a, agent_a, alice.id, "queued")
        .await;
    let bob_run = w
        .seed_mention_run(ws_a, ch_a, agent_a, bob.id, "running")
        .await;
    let private_run = w
        .seed_mention_run(ws_a, ch_private, agent_a, bob.id, "running")
        .await;
    let archived_run = w
        .seed_mention_run(ws_a, ch_archived, agent_a, alice.id, "running")
        .await;
    let finished_run = w
        .seed_mention_run(ws_a, ch_a, agent_a, alice.id, "succeeded")
        .await;

    // Cross-workspace path -> 403 forbidden
    let resp = w
        .put_la(
            &eve.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-cross-ws",
                "activityPushToken": hex_token(0x20),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 403);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_FORBIDDEN
    );

    // Other workspace device in caller's workspace -> 404 not_found (RLS hides it)
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            eve_ios,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-foreign-dev",
                "activityPushToken": hex_token(0x21),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 404);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_NOT_FOUND
    );

    // Same-workspace another member active device -> 403 forbidden
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            bob_ios,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-bob-dev",
                "activityPushToken": hex_token(0x22),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 403);

    // macOS device -> 409 device_platform_not_ios
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_mac,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-mac",
                "activityPushToken": hex_token(0x23),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 409);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_DEVICE_PLATFORM_NOT_IOS
    );

    // Regular alert topic (`app.momo.ios`) -> 400 invalid_request
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-bad-topic",
                "activityPushToken": hex_token(0x24),
                "apnsEnv": "production",
                "apnsTopic": DEFAULT_IOS_BUNDLE_ID,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 400);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_INVALID_REQUEST
    );

    // Regular alert push_token value submitted as activityPushToken -> 409 live_activity_token_conflict (0 rows!)
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-regular-token",
                "activityPushToken": alice_alert_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 409);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT
    );

    // Teammate's run in same channel -> 403 live_activity_requester_only
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": bob_run,
                "activityId": "act-teammate-run",
                "activityPushToken": hex_token(0x25),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 403);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_LIVE_ACTIVITY_REQUESTER_ONLY
    );

    // Non-member private channel run & archived channel run -> 404 not_found
    for run in [private_run, archived_run] {
        let resp = w
            .put_la(
                &alice.token,
                ws_a,
                alice_ios,
                &json!({
                    "runId": run,
                    "activityId": format!("act-hidden-{run}"),
                    "activityPushToken": hex_token(0x26),
                    "apnsEnv": "production",
                    "apnsTopic": topic,
                }),
            )
            .await;
        assert_eq!(resp.status().as_u16(), 404);
        assert_eq!(
            resp.json::<Value>().await.unwrap()["error"]["code"],
            CODE_NOT_FOUND
        );
    }

    // Already finished run (R6) -> 409 run_already_finished
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": finished_run,
                "activityId": "act-finished",
                "activityPushToken": hex_token(0x27),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 409);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_RUN_ALREADY_FINISHED
    );

    // Positive: Alice registers her own mention run -> 201 Created, no-store, zero raw token leak.
    let good_token = hex_token(0x31);
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": alice_mention_run,
                "activityId": "act-alice-mention",
                "activityPushToken": good_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 201);
    assert_eq!(resp.headers()["cache-control"], "no-store");
    let text = resp.text().await.unwrap();
    assert!(
        !text.contains(&good_token),
        "response must never contain raw token"
    );
    let body: Value = serde_json::from_str(&text).unwrap();
    assert_eq!(body["liveActivity"]["status"], "running");
    assert_eq!(body["liveActivity"]["tokenSuffix"], "00000031");
    assert_eq!(body["liveActivity"]["replacedPrevious"], false);

    // Positive: Alice replaces with her own work run -> 201 Created, replacedPrevious=true.
    let work_token = hex_token(0x32);
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            alice_ios,
            &json!({
                "runId": alice_work_run,
                "activityId": "act-alice-work",
                "activityPushToken": work_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 201);
    let body: Value = resp.json().await.unwrap();
    assert_eq!(body["liveActivity"]["status"], "queued");
    assert_eq!(body["liveActivity"]["replacedPrevious"], true);

    // Audit rows must actually exist AND never contain raw tokens (Medium 4).
    let total_audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 \
            AND action IN ($2, $3)",
    )
    .bind(ws_a)
    .bind(AUDIT_LIVE_ACTIVITY_REGISTERED)
    .bind(AUDIT_LIVE_ACTIVITY_UNREGISTERED)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        total_audit >= 2,
        "expected at least 2 live activity audit rows, got {total_audit}"
    );

    let leaked_audit: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 \
            AND action IN ($2, $3) \
            AND (detail::text LIKE '%' || $4 || '%' OR detail::text LIKE '%' || $5 || '%')",
    )
    .bind(ws_a)
    .bind(AUDIT_LIVE_ACTIVITY_REGISTERED)
    .bind(AUDIT_LIVE_ACTIVITY_UNREGISTERED)
    .bind(&good_token)
    .bind(&work_token)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(leaked_audit, 0, "audit_log must never contain raw tokens");
}

#[tokio::test]
#[ignore = "needs isolated PG18 with live_activity_registration migration"]
async fn la_t2_rls_force_cross_workspace_isolation_and_opaque_token_conflict() {
    let _guard = test_lock().await;
    let w = World::boot(true, None).await;
    let ws_a = w.workspace("rls-a").await;
    let ws_b = w.workspace("rls-b").await;
    let alice = w.human(ws_a, "Alice", "owner").await;
    let bob = w.human(ws_b, "Bob", "owner").await;
    let agent_a = w.agent(ws_a, "AgentA").await;
    let agent_b = w.agent(ws_b, "AgentB").await;
    let ch_a = w.channel(ws_a, "ch-a", "public", false).await;
    let ch_b = w.channel(ws_b, "ch-b", "public", false).await;
    w.seat(ws_a, ch_a, alice.id, "owner").await;
    w.seat(ws_b, ch_b, bob.id, "owner").await;

    let dev_a = Uuid::new_v4();
    let dev_b = Uuid::new_v4();
    let alert_token_a = hex_token(0x41);
    let alert_token_b = hex_token(0x42);
    w.register_device(&alice, dev_a, "ios", &alert_token_a, "production")
        .await;
    w.register_device(&bob, dev_b, "ios", &alert_token_b, "production")
        .await;
    let run_a = w
        .seed_mention_run(ws_a, ch_a, agent_a, alice.id, "running")
        .await;
    let run_b = w
        .seed_mention_run(ws_b, ch_b, agent_b, bob.id, "running")
        .await;
    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);
    let shared_token = hex_token(0x43);
    let bob_valid_token = hex_token(0x44);

    // Workspace A registers `shared_token`.
    let resp = w
        .put_la(
            &alice.token,
            ws_a,
            dev_a,
            &json!({
                "runId": run_a,
                "activityId": "act-rls-a",
                "activityPushToken": shared_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 201);

    // Workspace B registers its own valid activity token -> 201 Created.
    let resp_b_ok = w
        .put_la(
            &bob.token,
            ws_b,
            dev_b,
            &json!({
                "runId": run_b,
                "activityId": "act-rls-b-live",
                "activityPushToken": bob_valid_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp_b_ok.status().as_u16(), 201);

    // Workspace B attempting to register Workspace A's active activity token gets opaque 409,
    // leaks zero raw token, and preserves Bob's existing active Live Activity.
    let resp = w
        .put_la(
            &bob.token,
            ws_b,
            dev_b,
            &json!({
                "runId": run_b,
                "activityId": "act-rls-b",
                "activityPushToken": shared_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 409);
    let conflict_text = resp.text().await.unwrap();
    assert!(!conflict_text.contains(&shared_token));
    let conflict_body: Value = serde_json::from_str(&conflict_text).unwrap();
    assert_eq!(
        conflict_body["error"]["code"],
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT
    );

    // High 2: Workspace B attempting to register Workspace A's REGULAR alert push_token as a
    // Live Activity token must fail with the EXACT same opaque 409 response and preserve Bob's
    // existing active Live Activity!
    let cross_alert_resp = w
        .put_la(
            &bob.token,
            ws_b,
            dev_b,
            &json!({
                "runId": run_b,
                "activityId": "act-rls-b-cross-alert",
                "activityPushToken": alert_token_a,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(cross_alert_resp.status().as_u16(), 409);
    let cross_alert_text = cross_alert_resp.text().await.unwrap();
    assert!(!cross_alert_text.contains(&alert_token_a));
    let cross_alert_body: Value = serde_json::from_str(&cross_alert_text).unwrap();
    assert_eq!(
        cross_alert_body["error"]["code"],
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT
    );
    assert_eq!(
        cross_alert_body["error"]["message"], conflict_body["error"]["message"],
        "cross-workspace alert conflict must be indistinguishable from activity conflict"
    );

    // Bob's existing active Live Activity must remain untouched after both rejected conflicts.
    let bob_after_conflicts: Value = w
        .get_la(&bob.token, ws_b, dev_b)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(
        bob_after_conflicts["liveActivity"]["activityId"],
        "act-rls-b-live"
    );

    // High 2 (r2): simulate an OLD server (rolling upgrade or rollback binary) inserting a
    // regular alert push_token in Workspace A directly via `momo_app` WITHOUT calling
    // `claim_apns_token_purpose_in_tx`. The DB INVOKER trigger (`push_token_sync_apns_purpose_trg`)
    // must atomically populate `apns_token_purpose`, blocking cross-workspace Live Activity
    // registration AND rotation in Workspace B while preserving Bob's active activity,
    // Alice's regular re-registration, and Bob's separate valid Live Activity token.
    let legacy_dev_a = Uuid::new_v4();
    let legacy_alert_token_a = hex_token(0x47);
    let bob_rotated_token = hex_token(0x48);
    {
        let mut legacy_tx = w.app_pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws_a.to_string())
            .execute(&mut *legacy_tx)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO device (id, workspace_id, member_id, platform) \
             VALUES ($1, $2, $3, 'ios'::device_platform)",
        )
        .bind(legacy_dev_a)
        .bind(ws_a)
        .bind(alice.id)
        .execute(&mut *legacy_tx)
        .await
        .unwrap();
        let inserted_legacy: Option<Uuid> = sqlx::query_scalar(
            "INSERT INTO push_token \
               (workspace_id, device_id, member_id, apns_token, env, topic) \
             VALUES ($1, $2, $3, $4, 'production'::push_env, $5) \
             ON CONFLICT (apns_token, env) DO NOTHING \
             RETURNING id",
        )
        .bind(ws_a)
        .bind(legacy_dev_a)
        .bind(alice.id)
        .bind(&legacy_alert_token_a)
        .bind(DEFAULT_IOS_BUNDLE_ID)
        .fetch_optional(&mut *legacy_tx)
        .await
        .unwrap();
        assert!(
            inserted_legacy.is_some(),
            "old-path regular push_token insert in workspace A must succeed"
        );
        legacy_tx.commit().await.unwrap();
    }

    // Cross-workspace NEW Live Activity registration with the old-path regular token -> opaque 409.
    let legacy_new_resp = w
        .put_la(
            &bob.token,
            ws_b,
            dev_b,
            &json!({
                "runId": run_b,
                "activityId": "act-rls-b-legacy-new",
                "activityPushToken": legacy_alert_token_a,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(legacy_new_resp.status().as_u16(), 409);
    let legacy_new_text = legacy_new_resp.text().await.unwrap();
    assert!(!legacy_new_text.contains(&legacy_alert_token_a));
    let legacy_new_body: Value = serde_json::from_str(&legacy_new_text).unwrap();
    assert_eq!(
        legacy_new_body["error"]["code"],
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT
    );
    assert_eq!(
        legacy_new_body["error"]["message"],
        conflict_body["error"]["message"]
    );

    // Cross-workspace ROTATION of Bob's existing active activity onto the old-path regular token -> opaque 409.
    let legacy_rot_resp = w
        .put_la(
            &bob.token,
            ws_b,
            dev_b,
            &json!({
                "runId": run_b,
                "activityId": "act-rls-b-live",
                "activityPushToken": legacy_alert_token_a,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(legacy_rot_resp.status().as_u16(), 409);
    let legacy_rot_text = legacy_rot_resp.text().await.unwrap();
    assert!(!legacy_rot_text.contains(&legacy_alert_token_a));
    let legacy_rot_body: Value = serde_json::from_str(&legacy_rot_text).unwrap();
    assert_eq!(
        legacy_rot_body["error"]["code"],
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT
    );
    assert_eq!(
        legacy_rot_body["error"]["message"],
        conflict_body["error"]["message"]
    );

    // Bob's existing active Live Activity and its original tokenSuffix must remain untouched.
    let bob_after_legacy: Value = w
        .get_la(&bob.token, ws_b, dev_b)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(
        bob_after_legacy["liveActivity"]["activityId"],
        "act-rls-b-live"
    );
    assert_eq!(bob_after_legacy["liveActivity"]["tokenSuffix"], "00000044");

    // Workspace A's own regular push_token re-registration still succeeds (unpolluted by ws_b).
    let alice_rereg_legacy = w
        .try_register_device(
            &alice,
            legacy_dev_a,
            "ios",
            &legacy_alert_token_a,
            "production",
        )
        .await;
    assert_eq!(
        alice_rereg_legacy.status().as_u16(),
        200,
        "original workspace regular re-registration must still succeed"
    );

    // Workspace B can still rotate its Live Activity with a separate valid activity token.
    let bob_valid_rot = w
        .put_la(
            &bob.token,
            ws_b,
            dev_b,
            &json!({
                "runId": run_b,
                "activityId": "act-rls-b-live",
                "activityPushToken": bob_rotated_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(bob_valid_rot.status().as_u16(), 200);
    let bob_valid_rot_body: Value = bob_valid_rot.json().await.unwrap();
    assert_eq!(
        bob_valid_rot_body["liveActivity"]["tokenSuffix"],
        "00000048"
    );

    // Reverse old-server path: inserting Workspace A's active Live Activity token directly into
    // `push_token` in Workspace B (without `claim_apns_token_purpose_in_tx`) must fail with 23505.
    {
        let mut rev_legacy_tx = w.app_pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws_b.to_string())
            .execute(&mut *rev_legacy_tx)
            .await
            .unwrap();
        let rev_dev_b = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO device (id, workspace_id, member_id, platform) \
             VALUES ($1, $2, $3, 'ios'::device_platform)",
        )
        .bind(rev_dev_b)
        .bind(ws_b)
        .bind(bob.id)
        .execute(&mut *rev_legacy_tx)
        .await
        .unwrap();
        let rev_err = sqlx::query(
            "INSERT INTO push_token \
               (workspace_id, device_id, member_id, apns_token, env, topic) \
             VALUES ($1, $2, $3, $4, 'production'::push_env, $5)",
        )
        .bind(ws_b)
        .bind(rev_dev_b)
        .bind(bob.id)
        .bind(&shared_token)
        .bind(DEFAULT_IOS_BUNDLE_ID)
        .execute(&mut *rev_legacy_tx)
        .await
        .expect_err("old-path push_token insert of another workspace's activity token must fail");
        let code = rev_err
            .as_database_error()
            .and_then(|d| d.code())
            .map(|c| c.into_owned());
        assert_eq!(code.as_deref(), Some("23505"));
        rev_legacy_tx.rollback().await.unwrap();
    }

    // Immutability guard: mutating `push_token.apns_token` cannot bypass the INSERT trigger.
    {
        let mut mut_tx = w.app_pool.begin().await.unwrap();
        sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
            .bind(ws_a.to_string())
            .execute(&mut *mut_tx)
            .await
            .unwrap();
        let mut_err = sqlx::query(
            "UPDATE push_token SET apns_token = $1 WHERE workspace_id = $2 AND device_id = $3",
        )
        .bind(hex_token(0x49))
        .bind(ws_a)
        .bind(legacy_dev_a)
        .execute(&mut *mut_tx)
        .await
        .expect_err("mutating push_token.apns_token must be blocked");
        let code = mut_err
            .as_database_error()
            .and_then(|d| d.code())
            .map(|c| c.into_owned());
        assert_eq!(code.as_deref(), Some("23514"));
        mut_tx.rollback().await.unwrap();
    }

    // High 2 reverse direction: submitting Workspace A's Live Activity token as a regular alert
    // push_token (in Workspace B or Workspace A) must fail with 409 and preserve Alice's activity.
    let rev_cross = w
        .try_register_device(&bob, Uuid::new_v4(), "ios", &shared_token, "production")
        .await;
    assert_eq!(rev_cross.status().as_u16(), 409);
    let rev_same = w
        .try_register_device(&alice, Uuid::new_v4(), "ios", &shared_token, "production")
        .await;
    assert_eq!(rev_same.status().as_u16(), 409);
    let alice_still_live: Value = w
        .get_la(&alice.token, ws_a, dev_a)
        .await
        .json()
        .await
        .unwrap();
    assert_eq!(alice_still_live["liveActivity"]["activityId"], "act-rls-a");

    // High 2 concurrency: racing regular POST /devices and PUT /live-activity with the SAME
    // token across workspaces (and within one workspace) must never let both succeed.
    let race_cross_token = hex_token(0x45);
    let race_dev_b = Uuid::new_v4();
    let race_cross_body = json!({
        "runId": run_a,
        "activityId": "act-race-cross",
        "activityPushToken": race_cross_token,
        "apnsEnv": "production",
        "apnsTopic": topic,
    });
    let (r_dev_cross, r_la_cross) = tokio::join!(
        w.try_register_device(&bob, race_dev_b, "ios", &race_cross_token, "production"),
        w.put_la(&alice.token, ws_a, dev_a, &race_cross_body)
    );
    let s1 = r_dev_cross.status().as_u16();
    let s2 = r_la_cross.status().as_u16();
    let ok_cross = usize::from(matches!(s1, 200 | 201)) + usize::from(matches!(s2, 200 | 201));
    assert_eq!(
        ok_cross, 1,
        "exactly one side may win cross-workspace alert vs activity race (got dev={s1}, la={s2})"
    );
    assert!(
        s1 == 409 || s2 == 409,
        "the losing side of alert vs activity race must get 409 (got dev={s1}, la={s2})"
    );

    let race_same_token = hex_token(0x46);
    let race_dev_a = Uuid::new_v4();
    let race_same_body = json!({
        "runId": run_a,
        "activityId": "act-race-same",
        "activityPushToken": race_same_token,
        "apnsEnv": "production",
        "apnsTopic": topic,
    });
    let (r_dev_same, r_la_same) = tokio::join!(
        w.try_register_device(&alice, race_dev_a, "ios", &race_same_token, "production"),
        w.put_la(&alice.token, ws_a, dev_a, &race_same_body)
    );
    let s3 = r_dev_same.status().as_u16();
    let s4 = r_la_same.status().as_u16();
    let ok_same = usize::from(matches!(s3, 200 | 201)) + usize::from(matches!(s4, 200 | 201));
    assert_eq!(
        ok_same, 1,
        "exactly one side may win same-workspace alert vs activity race (got dev={s3}, la={s4})"
    );
    assert!(
        s3 == 409 || s4 == 409,
        "the losing side of same-workspace race must get 409 (got dev={s3}, la={s4})"
    );

    // Cross-workspace GET / DELETE via API: 0 successes.
    assert_eq!(
        w.get_la(&bob.token, ws_b, dev_a).await.status().as_u16(),
        404
    );
    assert_eq!(
        w.delete_la(&bob.token, ws_b, dev_a, None)
            .await
            .status()
            .as_u16(),
        404
    );

    // Direct momo_app RLS check: under SET LOCAL app.workspace_id = ws_b, zero rows of ws_a visible/modifiable.
    let mut tx = w.app_pool.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws_b.to_string())
        .execute(&mut *tx)
        .await
        .unwrap();
    let seen_from_b: i64 =
        sqlx::query_scalar("SELECT count(*) FROM live_activity_registration WHERE device_id = $1")
            .bind(dev_a)
            .fetch_one(&mut *tx)
            .await
            .unwrap();
    assert_eq!(
        seen_from_b, 0,
        "RLS must hide workspace A rows from workspace B"
    );
    let updated_from_b = sqlx::query(
        "UPDATE live_activity_registration SET ended_at = now(), end_reason = 'stopped_by_user' WHERE device_id = $1",
    )
    .bind(dev_a)
    .execute(&mut *tx)
    .await
    .unwrap()
    .rows_affected();
    assert_eq!(updated_from_b, 0, "RLS must block cross-workspace UPDATE");
    let deleted_from_b = sqlx::query("DELETE FROM live_activity_registration WHERE device_id = $1")
        .bind(dev_a)
        .execute(&mut *tx)
        .await
        .unwrap()
        .rows_affected();
    assert_eq!(deleted_from_b, 0, "RLS must block cross-workspace DELETE");
    tx.commit().await.unwrap();
}

#[tokio::test]
#[ignore = "needs isolated PG18 with live_activity_registration migration"]
async fn la_t3_idempotency_rotation_replacement_late_old_activity_and_repeated_delete() {
    let _guard = test_lock().await;
    let w = World::boot(true, None).await;
    let ws = w.workspace("la-life").await;
    let alice = w.human(ws, "Alice", "owner").await;
    let agent = w.agent(ws, "Agent").await;
    let ch = w.channel(ws, "general", "public", false).await;
    w.seat(ws, ch, alice.id, "owner").await;

    let dev = Uuid::new_v4();
    w.register_device(&alice, dev, "ios", &hex_token(0x50), "production")
        .await;
    let run_a = w.seed_mention_run(ws, ch, agent, alice.id, "running").await;
    let run_b = w.seed_mention_run(ws, ch, agent, alice.id, "paused").await;
    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);

    // APNs env mismatch (sandbox vs device's active production push_token) -> 409 apns_env_mismatch.
    let resp = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_a,
                "activityId": "act-A",
                "activityPushToken": hex_token(0x51),
                "apnsEnv": "sandbox",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(resp.status().as_u16(), 409);
    assert_eq!(
        resp.json::<Value>().await.unwrap()["error"]["code"],
        CODE_APNS_ENV_MISMATCH
    );

    // 1. First PUT(A) -> 201 Created.
    let body_a1 = json!({
        "runId": run_a,
        "activityId": "act-A",
        "activityPushToken": hex_token(0x51),
        "apnsEnv": "production",
        "apnsTopic": topic,
    });
    let r1 = w.put_la(&alice.token, ws, dev, &body_a1).await;
    assert_eq!(r1.status().as_u16(), 201);
    let v1: Value = r1.json().await.unwrap();
    let selected_at_1 = v1["liveActivity"]["selectedAtMs"].as_i64().unwrap();
    let expires_at_1 = v1["liveActivity"]["expiresAtMs"].as_i64().unwrap();

    // 2. Duplicate PUT(A) -> 200 OK, active count remains 1.
    let r2 = w.put_la(&alice.token, ws, dev, &body_a1).await;
    assert_eq!(r2.status().as_u16(), 200);
    let v2: Value = r2.json().await.unwrap();
    assert_eq!(
        v2["liveActivity"]["selectedAtMs"].as_i64().unwrap(),
        selected_at_1
    );
    assert_eq!(
        v2["liveActivity"]["expiresAtMs"].as_i64().unwrap(),
        expires_at_1
    );

    // 3. Token rotation on same activity A -> 200 OK, suffix updated, selectedAt/expiresAt unchanged.
    let r_rot = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_a,
                "activityId": "act-A",
                "activityPushToken": hex_token(0x52),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_rot.status().as_u16(), 200);
    let v_rot: Value = r_rot.json().await.unwrap();
    assert_eq!(v_rot["liveActivity"]["tokenSuffix"], "00000052");
    assert_eq!(
        v_rot["liveActivity"]["selectedAtMs"].as_i64().unwrap(),
        selected_at_1
    );
    assert_eq!(
        v_rot["liveActivity"]["expiresAtMs"].as_i64().unwrap(),
        expires_at_1
    );

    // 4. Same activityId bound to a different runId -> 409 activity_run_mismatch.
    let r_mismatch = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_b,
                "activityId": "act-A",
                "activityPushToken": hex_token(0x53),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_mismatch.status().as_u16(), 409);
    assert_eq!(
        r_mismatch.json::<Value>().await.unwrap()["error"]["code"],
        CODE_ACTIVITY_RUN_MISMATCH
    );

    // 5. Replace A with B -> 201 Created, replacedPrevious=true, active count = 1, A token cleared.
    let r_b = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_b,
                "activityId": "act-B",
                "activityPushToken": hex_token(0x54),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_b.status().as_u16(), 201);
    let v_b: Value = r_b.json().await.unwrap();
    assert_eq!(v_b["liveActivity"]["activityId"], "act-B");
    assert_eq!(v_b["liveActivity"]["status"], "paused");
    assert_eq!(v_b["liveActivity"]["replacedPrevious"], true);

    // 6. Late PUT(A) after replacement -> 409 activity_already_ended, B untouched.
    let r_late_put = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_a,
                "activityId": "act-A",
                "activityPushToken": hex_token(0x55),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_late_put.status().as_u16(), 409);
    assert_eq!(
        r_late_put.json::<Value>().await.unwrap()["error"]["code"],
        CODE_ACTIVITY_ALREADY_ENDED
    );

    // 7. Late DELETE?activityId=act-A -> 200 {ended: false, reason: "already_ended_or_replaced"}, B untouched.
    let r_late_del = w.delete_la(&alice.token, ws, dev, Some("act-A")).await;
    assert_eq!(r_late_del.status().as_u16(), 200);
    let v_late_del: Value = r_late_del.json().await.unwrap();
    assert_eq!(v_late_del["ended"], false);
    assert_eq!(v_late_del["reason"], "already_ended_or_replaced");

    let g_still_b: Value = w.get_la(&alice.token, ws, dev).await.json().await.unwrap();
    assert_eq!(g_still_b["liveActivity"]["activityId"], "act-B");

    // 8. DELETE?activityId=act-B -> 200 {ended: true}, repeated DELETE -> 200 {ended: false}, 0 active tokens.
    let r_del_b = w.delete_la(&alice.token, ws, dev, Some("act-B")).await;
    assert_eq!(r_del_b.status().as_u16(), 200);
    let v_del_b: Value = r_del_b.json().await.unwrap();
    assert_eq!(v_del_b["ended"], true);
    assert_eq!(v_del_b["activityId"], "act-B");
    assert_eq!(v_del_b["endReason"], "stopped_by_user");

    let r_del_repeat = w.delete_la(&alice.token, ws, dev, None).await;
    assert_eq!(r_del_repeat.status().as_u16(), 200);
    let v_del_repeat: Value = r_del_repeat.json().await.unwrap();
    assert_eq!(v_del_repeat["ended"], false);

    let g_after: Value = w.get_la(&alice.token, ws, dev).await.json().await.unwrap();
    assert!(g_after["liveActivity"].is_null());

    let remaining_tokens: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND device_id = $2 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL)",
    )
    .bind(ws)
    .bind(dev)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        remaining_tokens, 0,
        "after repeated DELETE there must be 0 active rows and 0 lingering raw tokens"
    );

    // 9. Medium 2: expired (> 8h TTL) activity cannot be renewed even before sweep runs, and
    //    its raw token + hash are scrubbed (`ttl_expired`, new token never stored).
    let exp_init_token = hex_token(0x56);
    let exp_rot_before = hex_token(0x57);
    let exp_rot_after = hex_token(0x58);
    let r_exp_new = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_a,
                "activityId": "act-ttl",
                "activityPushToken": exp_init_token,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_exp_new.status().as_u16(), 201);

    // Before expiry: rotation succeeds (200 OK).
    let r_before = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_a,
                "activityId": "act-ttl",
                "activityPushToken": exp_rot_before,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_before.status().as_u16(), 200);

    // Simulate > 8h elapsed before notifier sweep runs while keeping `expires_at > selected_at`
    // (preserving the 8-hour TTL interval even when setup finishes in under 1 second).
    sqlx::query(
        "UPDATE live_activity_registration \
            SET selected_at = now() - interval '8 hours 1 minute', \
                last_confirmed_at = now() - interval '8 hours 1 minute', \
                expires_at = now() - interval '1 minute' \
          WHERE workspace_id = $1 AND device_id = $2 AND activity_id = 'act-ttl'",
    )
    .bind(ws)
    .bind(dev)
    .execute(&w.su)
    .await
    .unwrap();

    // GET hides expired row.
    let g_exp: Value = w.get_la(&alice.token, ws, dev).await.json().await.unwrap();
    assert!(g_exp["liveActivity"].is_null());

    // PUT on expired activity is rejected with 409 activity_already_ended, scrubs old token,
    // and never stores `exp_rot_after`.
    let r_after = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run_a,
                "activityId": "act-ttl",
                "activityPushToken": exp_rot_after,
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_after.status().as_u16(), 409);
    assert_eq!(
        r_after.json::<Value>().await.unwrap()["error"]["code"],
        CODE_ACTIVITY_ALREADY_ENDED
    );

    let (end_reason, raw_tok, tok_hash): (Option<String>, Option<String>, Option<Vec<u8>>) =
        sqlx::query_as(
            "SELECT end_reason, activity_push_token, token_hash \
               FROM live_activity_registration \
              WHERE workspace_id = $1 AND device_id = $2 AND activity_id = 'act-ttl'",
        )
        .bind(ws)
        .bind(dev)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(end_reason.as_deref(), Some("ttl_expired"));
    assert!(
        raw_tok.is_none(),
        "expired row must scrub activity_push_token"
    );
    assert!(tok_hash.is_none(), "expired row must scrub token_hash");
}

#[tokio::test]
#[ignore = "needs isolated PG18 with live_activity_registration migration"]
async fn la_t4_status_reduction_and_approval_permission_masking() {
    let _guard = test_lock().await;
    let w = World::boot(true, None).await;
    let ws = w.workspace("la-status").await;
    let admin = w.human(ws, "Admin", "admin").await;
    let member = w.human(ws, "Member", "member").await;
    let agent = w.agent(ws, "Agent").await;
    let ch = w.channel(ws, "general", "public", false).await;
    w.seat(ws, ch, admin.id, "owner").await;
    w.seat(ws, ch, member.id, "member").await;

    let admin_dev = Uuid::new_v4();
    let member_dev = Uuid::new_v4();
    w.register_device(&admin, admin_dev, "ios", &hex_token(0x60), "production")
        .await;
    w.register_device(&member, member_dev, "ios", &hex_token(0x61), "production")
        .await;
    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);

    // 1. Member requests a run that becomes awaiting_approval on an admin-only workspace_action (`invite.create`).
    let member_run = w
        .seed_mention_run(ws, ch, agent, member.id, "awaiting_approval")
        .await;
    w.seed_pending_approval(
        ws,
        ch,
        member_run,
        agent,
        "workspace_action",
        &json!({ "action": { "id": "invite.create", "args": {} } }),
    )
    .await;

    // Non-admin member CANNOT approve `invite.create` -> masked as "running"!
    let r = w
        .put_la(
            &member.token,
            ws,
            member_dev,
            &json!({
                "runId": member_run,
                "activityId": "act-mask",
                "activityPushToken": hex_token(0x62),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r.status().as_u16(), 201);
    let v: Value = r.json().await.unwrap();
    assert_eq!(
        v["liveActivity"]["status"], "running",
        "non-approver must see awaiting_approval masked as running"
    );

    // 2. Admin requests a run that becomes awaiting_approval on `invite.create` -> CAN approve -> "awaiting_approval"!
    let admin_run = w
        .seed_mention_run(ws, ch, agent, admin.id, "awaiting_approval")
        .await;
    w.seed_pending_approval(
        ws,
        ch,
        admin_run,
        agent,
        "workspace_action",
        &json!({ "action": { "id": "invite.create", "args": {} } }),
    )
    .await;
    let r = w
        .put_la(
            &admin.token,
            ws,
            admin_dev,
            &json!({
                "runId": admin_run,
                "activityId": "act-approve",
                "activityPushToken": hex_token(0x63),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r.status().as_u16(), 201);
    let v: Value = r.json().await.unwrap();
    assert_eq!(
        v["liveActivity"]["status"], "awaiting_approval",
        "authorized admin approver must see awaiting_approval"
    );

    // 3. Tool-call approval: channel member CAN approve -> "awaiting_approval"!
    let tool_run = w
        .seed_mention_run(ws, ch, agent, member.id, "awaiting_approval")
        .await;
    w.seed_pending_approval(
        ws,
        ch,
        tool_run,
        agent,
        "tool_call",
        &json!({ "tool_call": { "name": "shell" } }),
    )
    .await;
    let r = w
        .put_la(
            &member.token,
            ws,
            member_dev,
            &json!({
                "runId": tool_run,
                "activityId": "act-tool-approve",
                "activityPushToken": hex_token(0x64),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r.status().as_u16(), 201);
    assert_eq!(
        r.json::<Value>().await.unwrap()["liveActivity"]["status"],
        "awaiting_approval"
    );

    // 4. Transition run through terminal states and verify GET reports exact terminal status codes.
    for terminal in ["succeeded", "failed", "timed_out", "cancelled"] {
        sqlx::query("UPDATE agent_run SET status = $2::run_status WHERE id = $1")
            .bind(admin_run)
            .bind(terminal)
            .execute(&w.su)
            .await
            .unwrap();
        let g: Value = w
            .get_la(&admin.token, ws, admin_dev)
            .await
            .json()
            .await
            .unwrap();
        assert_eq!(g["liveActivity"]["status"], terminal);
    }
}

#[tokio::test]
#[ignore = "needs isolated PG18 with live_activity_registration migration"]
async fn la_t5_session_device_and_channel_revocation_hooks() {
    let _guard = test_lock().await;
    let w = World::boot(true, None).await;
    let ws = w.workspace("la-revoke").await;
    let alice = w.human(ws, "Alice", "owner").await;
    let bob = w.human(ws, "Bob", "member").await;
    let agent = w.agent(ws, "Agent").await;
    let ch = w.channel(ws, "general", "public", false).await;
    let ch_leave = w.channel(ws, "leave-room", "public", false).await;
    let ch_kick = w.channel(ws, "kick-room", "public", false).await;
    let ch_archive = w.channel(ws, "archive-room", "public", false).await;
    let ch_dm = w.channel(ws, "dm-room", "dm", false).await;
    for c in [ch, ch_leave, ch_kick, ch_archive, ch_dm] {
        w.seat(ws, c, alice.id, "owner").await;
        w.seat(ws, c, bob.id, "member").await;
    }
    let dev = Uuid::new_v4();
    let bob_dev = Uuid::new_v4();
    w.register_device(&alice, dev, "ios", &hex_token(0x70), "production")
        .await;
    w.register_device(&bob, bob_dev, "ios", &hex_token(0x7a), "production")
        .await;
    let run = w.seed_mention_run(ws, ch, agent, alice.id, "running").await;
    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);

    // 1. Register, then revoke device -> Live Activity closed (`device_revoked`, token NULL).
    let r = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run,
                "activityId": "act-dev-revoke",
                "activityPushToken": hex_token(0x71),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r.status().as_u16(), 201);

    let rev = w
        .http
        .delete(format!("{}/v1/workspaces/{ws}/devices/{dev}", w.base))
        .bearer_auth(&alice.token)
        .send()
        .await
        .unwrap();
    assert_eq!(rev.status().as_u16(), 200);
    let g: Value = w.get_la(&alice.token, ws, dev).await.json().await.unwrap();
    assert!(g["liveActivity"].is_null());

    // High 1 (R5): BEFORE re-registering the revoked device, a brand-new unseen activityId
    // MUST be rejected (404 not_found) with 0 active rows in DB.
    let pending_body = json!({
        "runId": run,
        "activityId": "act-after-revoke",
        "activityPushToken": hex_token(0x72),
        "apnsEnv": "production",
        "apnsTopic": topic,
    });
    let r_while_revoked = w.put_la(&alice.token, ws, dev, &pending_body).await;
    assert_eq!(
        r_while_revoked.status().as_u16(),
        404,
        "PUT on a revoked device before re-registration must be rejected"
    );
    assert_eq!(
        r_while_revoked.json::<Value>().await.unwrap()["error"]["code"],
        CODE_NOT_FOUND
    );
    let active_while_revoked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND device_id = $2 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL)",
    )
    .bind(ws)
    .bind(dev)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        active_while_revoked, 0,
        "revoked device must hold 0 active rows and 0 raw tokens"
    );

    // High 1 contrast: AFTER re-registering the device, the EXACT same request succeeds (201)!
    w.register_device(&alice, dev, "ios", &hex_token(0x70), "production")
        .await;
    let r2 = w.put_la(&alice.token, ws, dev, &pending_body).await;
    assert_eq!(r2.status().as_u16(), 201);

    // 2. High 3: Session lineage preservation across rotation & logout.
    let original_session_id: Uuid = sqlx::query_scalar(
        "SELECT session_id FROM live_activity_registration \
          WHERE workspace_id = $1 AND device_id = $2 AND activity_id = 'act-after-revoke'",
    )
    .bind(ws)
    .bind(dev)
    .fetch_one(&w.su)
    .await
    .unwrap();

    // Same lineage after token refresh -> rotation succeeds (200 OK), session_id preserved.
    let alice_refreshed = w.refresh_session(&alice).await;
    let rot_same = w
        .put_la(
            &alice_refreshed.token,
            ws,
            dev,
            &json!({
                "runId": run,
                "activityId": "act-after-revoke",
                "activityPushToken": hex_token(0x73),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(rot_same.status().as_u16(), 200);
    assert_eq!(
        rot_same.json::<Value>().await.unwrap()["liveActivity"]["tokenSuffix"],
        "00000073"
    );

    // Different login lineage of the SAME human -> rotation rejected (403 forbidden), zero DB change!
    let alice_other_session = w.login_new_session(&alice).await;
    let rot_other = w
        .put_la(
            &alice_other_session.token,
            ws,
            dev,
            &json!({
                "runId": run,
                "activityId": "act-after-revoke",
                "activityPushToken": hex_token(0x74),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(
        rot_other.status().as_u16(),
        403,
        "rotation from a different session lineage must be rejected"
    );
    assert_eq!(
        rot_other.json::<Value>().await.unwrap()["error"]["code"],
        CODE_FORBIDDEN
    );
    let (sess_after_attempt, suffix_after_attempt): (Uuid, String) = sqlx::query_as(
        "SELECT session_id, token_suffix FROM live_activity_registration \
          WHERE workspace_id = $1 AND device_id = $2 AND activity_id = 'act-after-revoke'",
    )
    .bind(ws)
    .bind(dev)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        sess_after_attempt, original_session_id,
        "rejected cross-session rotation must not overwrite session_id"
    );
    assert_eq!(
        suffix_after_attempt, "00000073",
        "rejected cross-session rotation must not overwrite token"
    );

    // Logout original lineage -> session_end closes Live Activity (`session_ended`, token & hash NULL).
    let logout = w
        .http
        .post(format!("{}/v1/auth/logout", w.base))
        .bearer_auth(&alice_refreshed.token)
        .json(&json!({ "refreshToken": alice_refreshed.refresh_token }))
        .send()
        .await
        .unwrap();
    assert!(matches!(logout.status().as_u16(), 200 | 204));

    let active_after_logout: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND device_id = $2 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL OR token_hash IS NOT NULL)",
    )
    .bind(ws)
    .bind(dev)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(active_after_logout, 0);

    // Calling GET with revoked session token -> 401.
    let after_logout_get = w.get_la(&alice_refreshed.token, ws, dev).await;
    assert_eq!(after_logout_get.status().as_u16(), 401);
    let _ = CODE_TOKEN_REVOKED;

    // 3. Medium 3: Bob exhausting rate limit against Alice's device must NOT block Alice!
    //    Re-register Alice's device under her still-live second session first.
    w.register_device(
        &alice_other_session,
        dev,
        "ios",
        &hex_token(0x70),
        "production",
    )
    .await;
    for i in 0..(LIVE_ACTIVITY_PUT_RATE_LIMIT + 2) {
        let resp = w
            .put_la(
                &bob.token,
                ws,
                dev,
                &json!({
                    "runId": run,
                    "activityId": format!("act-bob-spam-{i}"),
                    "activityPushToken": hex_token(0x80),
                    "apnsEnv": "production",
                    "apnsTopic": topic,
                }),
            )
            .await;
        if i < LIVE_ACTIVITY_PUT_RATE_LIMIT {
            assert_eq!(resp.status().as_u16(), 403);
        } else {
            assert_eq!(resp.status().as_u16(), 429);
            assert_eq!(
                resp.json::<Value>().await.unwrap()["error"]["code"],
                CODE_RATE_LIMITED
            );
        }
    }
    let alice_after_bob_spam = w
        .put_la(
            &alice_other_session.token,
            ws,
            dev,
            &json!({
                "runId": run,
                "activityId": "act-alice-unblocked",
                "activityPushToken": hex_token(0x75),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(
        alice_after_bob_spam.status().as_u16(),
        201,
        "owner's PUT must succeed immediately after another member's rejected spam"
    );

    // 4. Medium 4: Channel leave, member removal, channel archive, and DM leave revocation hooks.
    // 4a. Channel leave (`DELETE .../channels/{ch_leave}/members/me`) by Bob.
    let bob_leave_run = w
        .seed_mention_run(ws, ch_leave, agent, bob.id, "running")
        .await;
    let r_leave_reg = w
        .put_la(
            &bob.token,
            ws,
            bob_dev,
            &json!({
                "runId": bob_leave_run,
                "activityId": "act-ch-leave",
                "activityPushToken": hex_token(0x76),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_leave_reg.status().as_u16(), 201);
    let leave_resp = w
        .http
        .delete(format!(
            "{}/v1/workspaces/{ws}/channels/{ch_leave}/members/me",
            w.base
        ))
        .bearer_auth(&bob.token)
        .send()
        .await
        .unwrap();
    assert!(matches!(leave_resp.status().as_u16(), 200 | 204));
    let left_remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL OR token_hash IS NOT NULL)",
    )
    .bind(ws)
    .bind(ch_leave)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(left_remaining, 0, "channel leave must close and scrub LA");

    // 4b. Member removal (`DELETE .../channels/{ch_kick}/members/{bob}`) by Alice.
    let bob_kick_run = w
        .seed_mention_run(ws, ch_kick, agent, bob.id, "running")
        .await;
    let r_kick_reg = w
        .put_la(
            &bob.token,
            ws,
            bob_dev,
            &json!({
                "runId": bob_kick_run,
                "activityId": "act-ch-kick",
                "activityPushToken": hex_token(0x77),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_kick_reg.status().as_u16(), 201);
    let kick_resp = w
        .http
        .delete(format!(
            "{}/v1/workspaces/{ws}/channels/{ch_kick}/members/{}",
            w.base, bob.id
        ))
        .bearer_auth(&alice_other_session.token)
        .send()
        .await
        .unwrap();
    assert!(matches!(kick_resp.status().as_u16(), 200 | 204));
    let kicked_remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL OR token_hash IS NOT NULL)",
    )
    .bind(ws)
    .bind(ch_kick)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        kicked_remaining, 0,
        "member removal must close and scrub LA"
    );

    // 4c. Channel archive (`POST .../channels/{ch_archive}/archive`) by Alice.
    let bob_arch_run = w
        .seed_mention_run(ws, ch_archive, agent, bob.id, "running")
        .await;
    let r_arch_reg = w
        .put_la(
            &bob.token,
            ws,
            bob_dev,
            &json!({
                "runId": bob_arch_run,
                "activityId": "act-ch-archive",
                "activityPushToken": hex_token(0x78),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_arch_reg.status().as_u16(), 201);
    let arch_resp = w
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/channels/{ch_archive}/archive",
            w.base
        ))
        .bearer_auth(&alice_other_session.token)
        .send()
        .await
        .unwrap();
    assert!(matches!(arch_resp.status().as_u16(), 200 | 204));
    let arch_remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND channel_id = $2 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL OR token_hash IS NOT NULL)",
    )
    .bind(ws)
    .bind(ch_archive)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(arch_remaining, 0, "channel archive must close and scrub LA");

    // 4d. DM leave (`PUT .../channels/{ch_dm}/dm-leave`): raises `history_from_seq`,
    //     closes active DM Live Activity, and blocks re-registering the hidden pre-leave run.
    let bob_dm_run = w
        .seed_mention_run(ws, ch_dm, agent, bob.id, "running")
        .await;
    let r_dm_reg = w
        .put_la(
            &bob.token,
            ws,
            bob_dev,
            &json!({
                "runId": bob_dm_run,
                "activityId": "act-dm-leave",
                "activityPushToken": hex_token(0x79),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r_dm_reg.status().as_u16(), 201);
    let dm_leave_resp = w
        .http
        .put(format!(
            "{}/v1/workspaces/{ws}/channels/{ch_dm}/dm-leave",
            w.base
        ))
        .bearer_auth(&bob.token)
        .json(&json!({ "seenSeq": 10 }))
        .send()
        .await
        .unwrap();
    assert_eq!(dm_leave_resp.status().as_u16(), 204);
    let dm_remaining: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL OR token_hash IS NOT NULL)",
    )
    .bind(ws)
    .bind(ch_dm)
    .bind(bob.id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(dm_remaining, 0, "DM leave must close and scrub LA");

    // Attempting to re-register the pre-leave DM run after DM leave must fail (404 not_found).
    let r_dm_rereg = w
        .put_la(
            &bob.token,
            ws,
            bob_dev,
            &json!({
                "runId": bob_dm_run,
                "activityId": "act-dm-after-leave",
                "activityPushToken": hex_token(0x7b),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(
        r_dm_rereg.status().as_u16(),
        404,
        "pre-leave DM run hidden by history_from_seq must be rejected on PUT"
    );
}
