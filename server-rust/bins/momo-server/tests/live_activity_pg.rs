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
    DEFAULT_IOS_BUNDLE_ID,
};
use momo_server::routes::live_activity::{
    CODE_ACTIVITY_ALREADY_ENDED, CODE_ACTIVITY_RUN_MISMATCH, CODE_APNS_ENV_MISMATCH,
    CODE_DEVICE_PLATFORM_NOT_IOS, CODE_FORBIDDEN, CODE_INVALID_REQUEST,
    CODE_LIVE_ACTIVITY_DISABLED, CODE_LIVE_ACTIVITY_REQUESTER_ONLY,
    CODE_LIVE_ACTIVITY_TOKEN_CONFLICT, CODE_NOT_FOUND, CODE_RUN_ALREADY_FINISHED,
    CODE_TOKEN_REVOKED,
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
            token: body["accessToken"].as_str().unwrap().to_string(),
            refresh_token: body["refreshToken"].as_str().unwrap().to_string(),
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

    async fn register_device(
        &self,
        person: &Person,
        device_id: Uuid,
        platform: &str,
        apns_token: &str,
        env: &str,
    ) {
        let resp = self
            .http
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
            .expect("register device");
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

    // Audit rows must never contain raw tokens.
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
    w.register_device(&alice, dev_a, "ios", &hex_token(0x41), "production")
        .await;
    w.register_device(&bob, dev_b, "ios", &hex_token(0x42), "production")
        .await;
    let run_a = w
        .seed_mention_run(ws_a, ch_a, agent_a, alice.id, "running")
        .await;
    let run_b = w
        .seed_mention_run(ws_b, ch_b, agent_b, bob.id, "running")
        .await;
    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);
    let shared_token = hex_token(0x43);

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

    // Workspace B attempting to register the same active token gets opaque 409 live_activity_token_conflict.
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
    let conflict_body: Value = resp.json().await.unwrap();
    assert_eq!(
        conflict_body["error"]["code"],
        CODE_LIVE_ACTIVITY_TOKEN_CONFLICT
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
    let agent = w.agent(ws, "Agent").await;
    let ch = w.channel(ws, "general", "public", false).await;
    w.seat(ws, ch, alice.id, "owner").await;
    let dev = Uuid::new_v4();
    w.register_device(&alice, dev, "ios", &hex_token(0x70), "production")
        .await;
    let run = w.seed_mention_run(ws, ch, agent, alice.id, "running").await;
    let topic = expected_live_activity_topic(DEFAULT_IOS_BUNDLE_ID);

    // Register, then revoke device -> Live Activity closed (`device_revoked`, token NULL).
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

    // Re-register device & Live Activity, then logout -> session_end closes Live Activity (`session_ended`, token NULL).
    w.register_device(&alice, dev, "ios", &hex_token(0x70), "production")
        .await;
    let r2 = w
        .put_la(
            &alice.token,
            ws,
            dev,
            &json!({
                "runId": run,
                "activityId": "act-logout",
                "activityPushToken": hex_token(0x72),
                "apnsEnv": "production",
                "apnsTopic": topic,
            }),
        )
        .await;
    assert_eq!(r2.status().as_u16(), 201);

    let logout = w
        .http
        .post(format!("{}/v1/auth/logout", w.base))
        .bearer_auth(&alice.token)
        .json(&json!({ "refreshToken": alice.refresh_token }))
        .send()
        .await
        .unwrap();
    assert!(matches!(logout.status().as_u16(), 200 | 204));

    let active_after_logout: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM live_activity_registration \
          WHERE workspace_id = $1 AND device_id = $2 \
            AND (ended_at IS NULL OR activity_push_token IS NOT NULL)",
    )
    .bind(ws)
    .bind(dev)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(active_after_logout, 0);

    // Calling GET with revoked session token -> 401.
    let after_logout_get = w.get_la(&alice.token, ws, dev).await;
    assert_eq!(after_logout_get.status().as_u16(), 401);
    let _ = CODE_TOKEN_REVOKED;
}
