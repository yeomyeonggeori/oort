//! #7140 — a member's own (personal external) connection in a 1:1 DM: the owner check holds
//! at both steps (ADR-0162 증보 2 B2 · B3, 증보 13 PX1 · PX2 · PX-T3, ADR-0193 D19 증보 T1).
//!
//! One workspace with the member registration switch (R87) on, the connection's owner and one
//! other non-guest member. The two steps are measured apart:
//! 1. **Opening** a 1:1 DM with the connection through the real `POST …/dms` path. Room creation
//!    gets no new rule here; the response code and the room / seat increments are pinned per
//!    request.
//! 2. **Handing it work** in the opened room: one plain message (the 1:1 DM rule addresses the
//!    connection) and one work request (`POST …/channels/{ch}/agent-runs`).
//!
//! | Assertion | Guarded product line |
//! |---|---|
//! | the other member's message: runs · jobs · forward requests · approvals +0, and one `agent.teammate_call` row `owner_only_zero` for that room | `teammate_route` (`momo-agent` `teammate_call.rs`): no channel value reads as 「주인만」 → `Closed(OwnerOnly)`, recorded by `route_agent_mentions_in_tx` |
//! | the other member's work request: 403 `personal_external_non_owner`, +0 | the owner check in `agent_runs::create` (#6760 PX1) |
//! | the owner's message and work request: +1 run · +1 job each, the job's caller `owner` | `teammate_route` = `Owner`, and the owner's 1:1 in `hosted_connection_channel_ids` (B2) |
//!
//! The other member's job count is held by two layers (the route above, and B3: that room is not
//! covered without the owner's per-DM approval), so the audit row pins the first one.

mod common;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::teammate_call::SKIP_PERSONAL_EXTERNAL_NON_OWNER;
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

const SCOPES: &str = "ARRAY['agent:port:connect','messages:read','messages:write',\
                      'agent:inbox:read','agent:jobs:read','agent:runs:callback']::text[]";

struct World {
    su: PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
}

struct Person {
    id: Uuid,
    token: String,
}

impl World {
    async fn boot() -> World {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let state = AppState::new(
            momo_app_pool().await,
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_rate_limit(RateLimitConfig::default())
        .with_agent_port(AgentPortConfig {
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            ..Default::default()
        });
        let base = serve_state_with_connect_info(state).await;
        let ws = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO workspace (id, slug, name, settings) VALUES ('{ws}', 'pd-{ws}', 'pd', \
               '{{\"member_personal_hosted_connections\": true}}'::jsonb)"
        ))
        .execute(&su)
        .await
        .expect("seed workspace with registration on");
        let http = reqwest::Client::new();
        World { su, http, base, ws }
    }

    async fn human(&self, name: &str) -> Person {
        let (ws, id) = (self.ws, Uuid::new_v4());
        let email = format!("{id}@personal-direct.test");
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'human', '{name}', 'u{handle}'); \
             INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
               VALUES ('{id}', '{ws}', '{email}', true, momo_password_hash('{TEST_PASSWORD}')); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{id}', 'member');",
            handle = &id.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed human");
        let token = common::login(&self.http, &self.base, ws, &email).await;
        Person { id, token }
    }

    /// The owner's own connection: active, proved, confirmed by the owner, no channel approved
    /// (PX2 — a personal connection's confirm writes none).
    async fn personal_connection(&self, owner: Uuid) -> Uuid {
        let (ws, agent, conn) = (self.ws, Uuid::new_v4(), Uuid::new_v4());
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', 'Mine', 'pd{handle}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                classification, classification_status, classification_source, \
                                classified_at, personal_external_owner_id, max_concurrent_runs) \
               VALUES ('{agent}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                       '{owner}', '{{\"execution_mode\":\"hosted_dial_in\"}}'::jsonb, 'personal', \
                       'classified', 'self_registration', now(), '{owner}', 2); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{agent}', 'member'); \
             INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
               VALUES ('{agent}', '{ws}', '{owner}', false); \
             INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, \
                 pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
                 approved_scopes, created_by) \
               VALUES ('{conn}', '{ws}', '{agent}', 'detected', now(), now(), '{owner}', \
                       '{owner}', now(), {SCOPES}, '{owner}'); \
             INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{ws}', 'agent_bearer', '{agent}', digest('{conn}-pd', 'sha256'), \
                       {SCOPES}, 'hosted agent port', 'hosted_active', '{conn}', \
                       '/v1/mcp/agent-port', '{owner}'); \
             UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
                    proved_by = '{agent}', \
                    active_token_id = (SELECT id FROM token WHERE hosted_connection_id = '{conn}') \
              WHERE workspace_id = '{ws}' AND id = '{conn}';",
            handle = &agent.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed the owner's personal external connection");
        agent
    }

    async fn post(&self, who: &Person, path: String, body: Value) -> (u16, Value) {
        let url = format!("{}/v1/workspaces/{}{path}", self.base, self.ws);
        let resp = self.http.post(url).bearer_auth(&who.token).json(&body);
        let resp = resp.send().await.expect("http send");
        let status = resp.status().as_u16();
        (status, resp.json().await.unwrap_or(Value::Null))
    }

    async fn message(&self, who: &Person, room: Uuid) -> (u16, Value) {
        let body = json!({ "clientMsgId": Uuid::new_v4(), "body": "이 일 좀 맡아 줘" });
        self.post(who, format!("/channels/{room}/messages"), body)
            .await
    }

    async fn work_request(&self, who: &Person, room: Uuid, agent: Uuid) -> (u16, Value) {
        let body = json!({
            "agent_member_id": agent,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": "정리", "brief": "열린 일을 정리해 주세요"},
        });
        self.post(who, format!("/channels/{room}/agent-runs"), body)
            .await
    }

    /// One row of counts (`SELECT ARRAY[…]`): `$1` = this workspace, `$2` = one id.
    async fn counts(&self, sql: &str, id: Uuid) -> Vec<i64> {
        sqlx::query_scalar(sql)
            .bind(self.ws)
            .bind(id)
            .fetch_one(&self.su)
            .await
            .unwrap_or_else(|e| panic!("{sql}: {e}"))
    }

    /// [1:1 DM rooms, active seats in them, the connection's active seats]
    async fn rooms(&self, agent: Uuid) -> Vec<i64> {
        let sql = "SELECT ARRAY[ \
             (SELECT count(*) FROM channel WHERE workspace_id = $1 AND kind = 'dm'), \
             (SELECT count(*) FROM membership ms JOIN channel c ON c.id = ms.channel_id \
               WHERE c.workspace_id = $1 AND c.kind = 'dm' AND ms.left_at IS NULL), \
             (SELECT count(*) FROM membership \
               WHERE workspace_id = $1 AND member_id = $2 AND left_at IS NULL)]";
        self.counts(sql, agent).await
    }

    /// [runs, jobs, 「확인 뒤 전달」 requests, approval cards] — whatever runs or waits for
    /// someone's approval.
    async fn work(&self, agent: Uuid) -> Vec<i64> {
        let sql = "SELECT ARRAY[ \
             (SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND agent_member_id = $2), \
             (SELECT count(*) FROM outbox \
               WHERE workspace_id = $1 AND kind = 'agent_job' AND partition_key = $2), \
             (SELECT count(*) FROM hosted_teammate_forward \
               WHERE workspace_id = $1 AND agent_member_id = $2), \
             (SELECT count(*) FROM approval WHERE workspace_id = $1)]";
        self.counts(sql, agent).await
    }

    /// [`agent.teammate_call` rows refusing a call in `room` as 「주인만」 (PX6)]
    async fn closed_calls(&self, room: Uuid) -> Vec<i64> {
        let sql = "SELECT ARRAY[(SELECT count(*) FROM audit_log WHERE workspace_id = $1 \
             AND action = 'agent.teammate_call' AND target_id = $2 \
             AND detail->>'outcome' = 'owner_only_zero')]";
        self.counts(sql, room).await
    }
}

#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn personal_connection_1_to_1_opens_for_both_and_takes_work_from_its_owner_only() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.human("owner").await;
    let other = w.human("other").await;
    let agent = w.personal_connection(owner.id).await;

    // ① Opening, the other member first. Recorded per request, not ruled on (out of scope):
    // each makes one room with two seats, one of them the connection's.
    let mut rooms = Vec::new();
    for (who, label) in [(&other, "other"), (&owner, "owner")] {
        let before = w.rooms(agent).await;
        let open = json!({ "memberId": agent });
        let (status, body) = w.post(who, "/dms".into(), open).await;
        let after = w.rooms(agent).await;
        assert_eq!(
            (status, &body["created"]),
            (201, &json!(true)),
            "{label}: {body}"
        );
        let delta: Vec<i64> = after.iter().zip(&before).map(|(a, b)| a - b).collect();
        assert_eq!(
            delta,
            [1, 2, 1],
            "{label}: rooms, seats, the connection's seats"
        );
        let room = body["channel"]["id"].as_str().expect("room id");
        rooms.push(Uuid::parse_str(room).expect("room uuid"));
    }
    let (other_dm, owner_dm) = (rooms[0], rooms[1]);

    // ② Handing it work, the other member first: nothing runs, nothing waits for approval.
    let before = w.work(agent).await;
    let (status, body) = w.message(&other, other_dm).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(w.work(agent).await, before, "the other member's message");
    assert_eq!(w.closed_calls(other_dm).await, [1], "refused as 「주인만」");
    let (status, body) = w.work_request(&other, other_dm, agent).await;
    assert_eq!(status, 403, "the other member's work request: {body}");
    let code = json!(SKIP_PERSONAL_EXTERNAL_NON_OWNER);
    assert_eq!(body["error"]["code"], code, "{body}");
    assert_eq!(
        w.work(agent).await,
        before,
        "the other member's work request"
    );

    // Positive control — the owner's own 1:1 is open without approval (B2): one run and one
    // job for the message, the job's caller is the owner, and the same for the work request.
    let plus = |n: i64| vec![before[0] + n, before[1] + n, before[2], before[3]];
    let (status, body) = w.message(&owner, owner_dm).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(w.work(agent).await, plus(1), "the owner's message");
    let caller = "SELECT ARRAY[(SELECT count(*) FROM outbox WHERE workspace_id = $1 \
         AND kind = 'agent_job' AND partition_key = $2 \
         AND payload->>'invoker_relation' = 'owner')]";
    assert_eq!(w.counts(caller, agent).await, [1], "the job's caller (PX3)");
    let (status, body) = w.work_request(&owner, owner_dm, agent).await;
    assert_eq!(status, 201, "the owner's work request: {body}");
    assert_eq!(w.work(agent).await, plus(2), "the owner's work request");
    assert_eq!(w.closed_calls(owner_dm).await, [0]);
}
