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
//! | the other member's message: runs · jobs · forward requests · approvals +0, and one `agent.teammate_call` row `closed`, with no value and no reason, for that room | `teammate_route` (`momo-agent` `teammate_call.rs`): no channel value reads as 「주인만」 → `Closed(OwnerOnly)`, recorded by `route_agent_mentions_in_tx` |
//! | the other member's work request: 403 `personal_external_non_owner`, +0 | the owner check in `agent_runs::create` (#6760 PX1) |
//! | the owner's message and work request: +1 run · +1 job each, the job's caller `owner` | `teammate_route` = `Owner`, and the owner's 1:1 in `hosted_connection_channel_ids` (B2) |
//!
//! #7196 adds the approved case (PX-T3a): once the owner approves the other member's 1:1 (B3),
//! a call there is a teammate's job the claim takes; before, after the revoke, in an unapproved
//! 1:1, for a guest and in another workspace it stays closed.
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
             AND detail->>'outcome' = 'closed' AND detail->'value' = 'null'::jsonb)]";
        self.counts(sql, room).await
    }

    /// [`agent.teammate_call` rows in `room` with this outcome (PX6)]
    async fn calls(&self, room: Uuid, outcome: &str) -> Vec<i64> {
        let sql = format!(
            "SELECT ARRAY[(SELECT count(*) FROM audit_log WHERE workspace_id = $1 \
             AND action = 'agent.teammate_call' AND target_id = $2 \
             AND detail->>'outcome' = '{outcome}')]"
        );
        self.counts(&sql, room).await
    }

    async fn guest(&self, name: &str) -> Person {
        let guest = self.human(name).await;
        sqlx::query("UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2")
            .bind(self.ws)
            .bind(guest.id)
            .execute(&self.su)
            .await
            .expect("make a guest");
        guest
    }

    async fn open_dm(&self, who: &Person, agent: Uuid) -> Uuid {
        let (status, body) = self
            .post(who, "/dms".into(), json!({ "memberId": agent }))
            .await;
        assert_eq!(status, 201, "{body}");
        Uuid::parse_str(body["channel"]["id"].as_str().expect("room id")).expect("room uuid")
    }

    /// The owner's per-DM approval (B3) through the real route: PUT opens, DELETE closes.
    async fn approval(&self, who: &Person, agent: Uuid, room: Uuid, open: bool) -> u16 {
        let conn: Uuid = sqlx::query_scalar(
            "SELECT id FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2",
        )
        .bind(self.ws)
        .bind(agent)
        .fetch_one(&self.su)
        .await
        .expect("connection id");
        let url = format!(
            "{}/v1/workspaces/{}/hosted-agent-connections/{conn}/dm-approvals/{room}",
            self.base, self.ws
        );
        let req = if open {
            self.http.put(url)
        } else {
            self.http.delete(url)
        };
        let resp = req.bearer_auth(&who.token).send().await.expect("http send");
        resp.status().as_u16()
    }

    /// What the room's reader is told about the connection (`GET …/teammate-calls`, R96):
    /// (value, canCall) of the one entry.
    async fn told(&self, who: &Person, room: Uuid) -> (Value, Value) {
        let url = format!(
            "{}/v1/workspaces/{}/channels/{room}/teammate-calls",
            self.base, self.ws
        );
        let resp = self.http.get(url).bearer_auth(&who.token).send().await;
        let body: Value = resp.expect("http send").json().await.expect("json");
        let entry = &body["agents"][0];
        (entry["value"].clone(), entry["canCall"].clone())
    }

    /// A fresh Agent Port credential for the connection (the seeded one has no parseable form).
    async fn bearer(&self, agent: Uuid) -> String {
        let raw = format!(
            "momo_agent_v1.{}.{}{}",
            self.ws,
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        sqlx::query(
            "UPDATE token SET token_hash = digest($3::text, 'sha256') \
              WHERE workspace_id = $1 AND actor_member_id = $2 AND kind = 'agent_bearer'",
        )
        .bind(self.ws)
        .bind(agent)
        .bind(&raw)
        .execute(&self.su)
        .await
        .expect("rotate the seeded credential");
        raw
    }

    /// One Agent Port tool call (`tools/call`), as the connection.
    async fn port(&self, bearer: &str, tool: &str, arguments: Value) -> (u16, Value) {
        let body = json!({
            "jsonrpc": "2.0",
            "id": Uuid::new_v4().to_string(),
            "method": "tools/call",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
                    "io.modelcontextprotocol/clientCapabilities": {}
                },
                "name": tool,
                "arguments": arguments,
            },
        });
        let resp = self
            .http
            .post(format!("{}/v1/mcp/agent-port", self.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2026-07-28")
            .header("mcp-method", "tools/call")
            .header("mcp-name", tool)
            .bearer_auth(bearer)
            .json(&body)
            .send()
            .await
            .expect("tools/call responds");
        let status = resp.status().as_u16();
        (status, resp.json().await.unwrap_or(Value::Null))
    }

    /// The agent's claim (the gateway predicate, read live): the claimed jobs' callers.
    async fn claim(&self, agent: Uuid) -> Vec<String> {
        let conn: Uuid = sqlx::query_scalar(
            "SELECT id FROM hosted_agent_connection WHERE workspace_id = $1 AND agent_member_id = $2",
        )
        .bind(self.ws)
        .bind(agent)
        .fetch_one(&self.su)
        .await
        .expect("connection id");
        let mut c = self.su.acquire().await.expect("connection");
        let jobs =
            momo_outbox::claim_hosted_gateway_jobs_in_tx(&mut c, self.ws, agent, conn, 10, 60)
                .await
                .expect("claim");
        jobs.iter()
            .map(|job| {
                job.payload["invoker_relation"]
                    .as_str()
                    .unwrap_or("-")
                    .to_string()
            })
            .collect()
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

/// #7196 (owner decision 2026-12-13, question Q1 「열기」 · ADR-0162 증보 13 PX-T3): once the owner
/// approves another member's 1:1 (B3), that member is a teammate there — with no channel value
/// stored, the approved 1:1 reads as 「팀원도」. Before the approval, after it is taken back, in an
/// unapproved 1:1, for a guest and in another workspace it stays 「주인만」 (or closed).
#[tokio::test]
#[ignore = "needs isolated pgvector/pg18 DB"]
async fn an_approved_1_to_1_lets_the_other_member_call_the_connection_as_a_teammate() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.human("owner").await;
    let other = w.human("other").await;
    let third = w.human("third").await;
    let guest = w.guest("guest").await;
    let agent = w.personal_connection(owner.id).await;
    let other_dm = w.open_dm(&other, agent).await;
    let third_dm = w.open_dm(&third, agent).await;
    // ADR-0229 R12: a guest must already share a room with the connection to see it.
    let before_open = w.rooms(agent).await;
    let (status, body) = w
        .post(&guest, "/dms".into(), json!({"memberId": agent}))
        .await;
    assert_eq!(status, 404, "{body}");
    assert_eq!(w.rooms(agent).await, before_open);
    sqlx::query(
        "WITH room AS (INSERT INTO channel (workspace_id, kind, name) \
            VALUES ($1, 'private', 'shared') RETURNING id) \
         INSERT INTO membership (workspace_id, channel_id, member_id) \
         SELECT $1, room.id, m.id FROM room CROSS JOIN unnest($2::uuid[]) AS m(id)",
    )
    .bind(w.ws)
    .bind([guest.id, agent])
    .execute(&w.su)
    .await
    .expect("share a room with the guest");
    let guest_dm = w.open_dm(&guest, agent).await;
    let plus = |base: &[i64], n: i64| vec![base[0] + n, base[1] + n, base[2], base[3]];

    // Before the approval: 「주인만」, nothing runs.
    let before = w.work(agent).await;
    assert_eq!(w.message(&other, other_dm).await.0, 201);
    assert_eq!(w.work(agent).await, before, "before the approval");
    assert_eq!(w.closed_calls(other_dm).await, [1]);

    // Not seated yet, so the room's reader is told of no connection at all.
    let closed_told = (Value::Null, Value::Null);
    assert_eq!(w.told(&other, other_dm).await, closed_told, "R96 before");

    // The owner approves the other member's 1:1 and the guest's (B3, the real route).
    assert_eq!(w.approval(&owner, agent, other_dm, true).await, 200);
    assert_eq!(w.approval(&owner, agent, guest_dm, true).await, 200);
    let open_told = (json!("teammates"), json!(true));
    assert_eq!(w.told(&other, other_dm).await, open_told, "R96 after");
    assert_eq!(
        w.told(&third, third_dm).await,
        closed_told,
        "R96 unapproved"
    );

    // Positive: the other member's call is one run and one job with the caller `teammate`,
    // one `job_created` audit row, and the agent's claim takes it (not closed at claim).
    let (status, body) = w.message(&other, other_dm).await;
    assert_eq!(status, 201, "{body}");
    assert_eq!(w.work(agent).await, plus(&before, 1), "after the approval");
    assert_eq!(w.calls(other_dm, "job_created").await, [1]);
    assert_eq!(w.closed_calls(other_dm).await, [1], "no new 「주인만」 row");
    // The connection takes it through the real Agent Port (app role): a teammate's job whose
    // handle reads the called 1:1, answers in its main flow, and is refused elsewhere (PX5).
    let bearer = w.bearer(agent).await;
    let (status, started) = w.port(&bearer, "oort_job_start", json!({})).await;
    assert_eq!(status, 200, "{started}");
    let job = &started["result"]["structuredContent"]["job"];
    assert_eq!(job["work"]["invokerRelation"], "teammate", "{started}");
    let handle = job["leaseHandle"]
        .as_str()
        .expect("lease handle")
        .to_string();
    let read = json!({"channelId": other_dm, "leaseHandle": handle});
    let (status, read) = w.port(&bearer, "oort_conversation_read", read).await;
    assert_eq!(status, 200, "{read}");
    assert!(read.to_string().contains("이 일 좀 맡아 줘"), "{read}");
    let elsewhere = json!({"channelId": third_dm, "leaseHandle": handle});
    let (_, elsewhere) = w.port(&bearer, "oort_conversation_read", elsewhere).await;
    assert_eq!(
        elsewhere["error"]["code"], -32004,
        "another 1:1: {elsewhere}"
    );
    let answer = json!({"channelId": other_dm, "clientMsgId": Uuid::new_v4(),
                        "body": "맡았어요", "leaseHandle": handle});
    let (status, answer) = w.port(&bearer, "oort_message_post", answer).await;
    assert_eq!(status, 200, "{answer}");
    assert!(
        answer.get("error").is_none(),
        "the answer in the 1:1: {answer}"
    );
    // A work request stays the owner's (PX1) — the approval opens calls, not work requests.
    let (status, body) = w.work_request(&other, other_dm, agent).await;
    assert_eq!(status, 403, "{body}");
    let after_call = w.work(agent).await;
    assert_eq!(after_call, plus(&before, 1));

    // Negative: an unapproved 1:1 of the same connection, and an approved guest 1:1.
    assert_eq!(w.message(&third, third_dm).await.0, 201);
    assert_eq!(w.closed_calls(third_dm).await, [1], "unapproved 1:1");
    assert_eq!(w.message(&guest, guest_dm).await.0, 201);
    assert_eq!(w.calls(guest_dm, "closed").await, [1], "a guest");
    assert_eq!(w.work(agent).await, after_call);

    // A call queued while approved, then the approval is taken back: the claim refuses it and
    // later calls are 「주인만」 again.
    assert_eq!(w.message(&other, other_dm).await.0, 201);
    let queued = w.work(agent).await;
    assert_eq!(queued, plus(&after_call, 1), "a second call while approved");
    assert_eq!(w.approval(&owner, agent, other_dm, false).await, 200);
    assert_eq!(
        w.claim(agent).await,
        Vec::<String>::new(),
        "after the revoke"
    );
    let closed = "SELECT ARRAY[(SELECT count(*) FROM outbox WHERE workspace_id = $1 \
         AND kind = 'agent_job' AND partition_key = $2 \
         AND last_error = 'teammate call closed; job closed')]";
    assert_eq!(
        w.counts(closed, agent).await,
        [1],
        "closed at the claim, not held"
    );
    assert_eq!(w.message(&other, other_dm).await.0, 201);
    assert_eq!(w.work(agent).await, queued, "after the revoke");
    assert_eq!(w.closed_calls(other_dm).await, [2]);
    assert_eq!(w.calls(other_dm, "job_created").await, [2]);

    // A stored value wins over the approval's default: the owner's 「주인만」 row closes it.
    assert_eq!(w.approval(&owner, agent, other_dm, true).await, 200);
    sqlx::query(
        "INSERT INTO hosted_channel_call_policy \
           (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
         VALUES ($1, $2, $3, 'owner_only', $4)",
    )
    .bind(w.ws)
    .bind(agent)
    .bind(other_dm)
    .bind(owner.id)
    .execute(&w.su)
    .await
    .expect("the owner's stored value");
    assert_eq!(w.message(&other, other_dm).await.0, 201);
    assert_eq!(w.work(agent).await, queued, "a stored 「주인만」");
    assert_eq!(w.closed_calls(other_dm).await, [3]);

    // Another workspace: the same shape there, unapproved, stays 「주인만」.
    let w2 = World::boot().await;
    let (owner2, other2) = (w2.human("owner").await, w2.human("other").await);
    let agent2 = w2.personal_connection(owner2.id).await;
    let dm2 = w2.open_dm(&other2, agent2).await;
    let before2 = w2.work(agent2).await;
    assert_eq!(w2.message(&other2, dm2).await.0, 201);
    assert_eq!(w2.work(agent2).await, before2, "another workspace");
    assert_eq!(w2.closed_calls(dm2).await, [1]);
}
