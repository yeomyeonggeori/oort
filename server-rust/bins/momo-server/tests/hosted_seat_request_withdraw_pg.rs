//! #7527 (AI-E3) — isolated-PG conformance tests for withdrawing one of the
//! requester's own still-pending personal hosted seat requests.
//!
//! Run with isolated PG18 + migrated schema:
//!   `cargo test -p momo-server --test hosted_seat_request_withdraw_pg -- --ignored --test-threads=1`

mod common;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_agent::teammate_call::{
    withdraw_own_seat_request_in_tx, WithdrawSeatRequestOutcome, CODE_SEAT_REQUEST_ALREADY_DECIDED,
    SEAT_REQUEST_STATUS_APPROVED, SEAT_REQUEST_STATUS_PENDING, SEAT_REQUEST_STATUS_WITHDRAWN,
};
use momo_auth::dev_token::{
    issue_dev_card_in_tx, DevTool, NewDevCard, DEV_READ_ONLY_SCOPES, FIXED_POLICY,
};
use momo_db::sqlx::{self, Row};
use momo_db::{with_tenant_tx, with_tenant_tx_prelude, DbError, PgPool};
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::routes::hosted_agent_connections::SEAT_REQUEST_CARD_SOURCE;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

struct World {
    su: PgPool,
    app: PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
}

#[derive(Clone)]
struct Person {
    id: Uuid,
    token: String,
}

#[derive(Clone)]
struct HostedSeed {
    agent_id: Uuid,
    connection_id: Uuid,
    agent_bearer: String,
}

impl World {
    async fn boot() -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let state = AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_rate_limit(RateLimitConfig::default())
        .with_agent_port(AgentPortConfig {
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            ..Default::default()
        })
        .with_channel_access_layer_enabled(true);
        let base = serve_state_with_connect_info(state).await;
        let ws = Self::seed_workspace(&su).await;
        World {
            su,
            app,
            http: reqwest::Client::new(),
            base,
            ws,
        }
    }

    async fn seed_workspace(su: &PgPool) -> Uuid {
        let ws = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO workspace (id, slug, name, settings) VALUES ('{ws}', 'wd-{ws}', 'wd', \
               '{{\"member_personal_hosted_connections\": true}}'::jsonb)"
        ))
        .execute(su)
        .await
        .expect("seed workspace");
        ws
    }

    async fn human_in(&self, ws: Uuid, name: &str, ws_role: &str) -> Person {
        let id = Uuid::new_v4();
        let email = format!("{id}@withdraw.test");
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
        let token = common::login(&self.http, &self.base, ws, &email).await;
        Person { id, token }
    }

    async fn human(&self, name: &str, ws_role: &str) -> Person {
        self.human_in(self.ws, name, ws_role).await
    }

    async fn channel_in(&self, ws: Uuid, name: &str) -> Uuid {
        let ch = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO channel (id, workspace_id, kind, name, browse_listed) \
               VALUES ('{ch}', '{ws}', 'public', '{name}', true); \
             INSERT INTO channel_seq (workspace_id, channel_id, last_seq) \
               VALUES ('{ws}', '{ch}', 0);"
        ))
        .execute(&self.su)
        .await
        .expect("seed channel");
        ch
    }

    async fn channel(&self, name: &str) -> Uuid {
        self.channel_in(self.ws, name).await
    }

    async fn seat_in(&self, ws: Uuid, channel_id: Uuid, member_id: Uuid, role: &str) {
        sqlx::raw_sql(&format!(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
               VALUES ('{ws}', '{channel_id}', '{member_id}', '{role}') \
             ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL, role = EXCLUDED.role;"
        ))
        .execute(&self.su)
        .await
        .expect("seat member");
    }

    async fn seat(&self, channel_id: Uuid, member_id: Uuid, role: &str) {
        self.seat_in(self.ws, channel_id, member_id, role).await;
    }

    async fn personal_connection(
        &self,
        ws: Uuid,
        owner: Uuid,
        name: &str,
        approved_channels: &[Uuid],
    ) -> HostedSeed {
        let (agent, conn, tok) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let raw_bearer = momo_auth::mint_agent_bearer(ws).expect("mint agent bearer");
        assert_eq!(
            momo_auth::agent_bearer_workspace_id(&raw_bearer),
            Some(ws),
            "seeded personal hosted agent bearer must parse as a momo_agent_v1 envelope"
        );
        let chs_sql = if approved_channels.is_empty() {
            "ARRAY[]::uuid[]".to_string()
        } else {
            format!(
                "ARRAY[{}]::uuid[]",
                approved_channels
                    .iter()
                    .map(|id| format!("'{id}'"))
                    .collect::<Vec<_>>()
                    .join(",")
            )
        };
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', '{name}', 'p{h}'); \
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
                 approved_channel_ids, approved_scopes, created_by) \
               VALUES ('{conn}', '{ws}', '{agent}', 'detected', now(), now(), '{owner}', \
                       '{owner}', now(), {chs_sql}, \
                       ARRAY['agent:port:connect','agent:inbox:read','messages:write']::text[], '{owner}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{tok}', '{ws}', 'agent_bearer', '{agent}', digest('{raw_bearer}', 'sha256'), \
                       ARRAY['agent:port:connect','agent:inbox:read','messages:write']::text[], \
                       'hosted agent port', 'hosted_active', '{conn}', '/v1/mcp/agent-port', '{owner}'); \
             UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
                    proved_by = '{agent}', active_token_id = '{tok}' \
              WHERE workspace_id = '{ws}' AND id = '{conn}';",
            h = &agent.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed personal hosted connection");
        for ch in approved_channels {
            self.seat_in(ws, *ch, agent, "member").await;
        }
        HostedSeed {
            agent_id: agent,
            connection_id: conn,
            agent_bearer: raw_bearer,
        }
    }

    async fn team_connection(&self, ws: Uuid, creator: Uuid, name: &str) -> HostedSeed {
        let (agent, conn, tok) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let raw_bearer = momo_auth::mint_agent_bearer(ws).expect("mint agent bearer");
        assert_eq!(
            momo_auth::agent_bearer_workspace_id(&raw_bearer),
            Some(ws),
            "seeded team hosted agent bearer must parse as a momo_agent_v1 envelope"
        );
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', '{name}', 't{h}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, \
                                classification, classification_status, classification_source, \
                                classified_at, max_concurrent_runs) \
               VALUES ('{agent}', '{ws}', 'hosted-agent', 'https://hosted-agent.invalid/disabled', \
                       '{creator}', '{{\"execution_mode\":\"hosted_dial_in\"}}'::jsonb, 'team', \
                       'classified', 'team_registration', now(), 2); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{agent}', 'member'); \
             INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) \
               VALUES ('{agent}', '{ws}', '{creator}', false); \
             INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, \
                 pairing_consumed_at, detected_at, detected_by, confirmed_by, confirmed_at, \
                 approved_channel_ids, approved_scopes, created_by) \
               VALUES ('{conn}', '{ws}', '{agent}', 'detected', now(), now(), '{creator}', \
                       '{creator}', now(), ARRAY[]::uuid[], \
                       ARRAY['agent:port:connect','agent:inbox:read','messages:write']::text[], '{creator}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{tok}', '{ws}', 'agent_bearer', '{agent}', digest('{raw_bearer}', 'sha256'), \
                       ARRAY['agent:port:connect','agent:inbox:read','messages:write']::text[], \
                       'hosted agent port', 'hosted_active', '{conn}', '/v1/mcp/agent-port', '{creator}'); \
             UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
                    proved_by = '{agent}', active_token_id = '{tok}' \
              WHERE workspace_id = '{ws}' AND id = '{conn}';",
            h = &agent.simple().to_string()[..10],
        ))
        .execute(&self.su)
        .await
        .expect("seed team hosted connection");
        HostedSeed {
            agent_id: agent,
            connection_id: conn,
            agent_bearer: raw_bearer,
        }
    }

    async fn issue_dev_token(&self, ws: Uuid, member_id: Uuid) -> String {
        let card = NewDevCard {
            label: "withdraw-dev-fixture".to_string(),
            tool: DevTool::Cli,
            scopes: DEV_READ_ONLY_SCOPES
                .iter()
                .map(|s| (*s).to_string())
                .collect(),
            channel_ids: None,
            expires_in_days: 7,
        };
        let issued = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, member_id, &card, FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("dev card tx")
        .expect("issue dev card");
        issued.secret
    }

    async fn request_seat(
        &self,
        ws: Uuid,
        bearer: &str,
        conn_id: Uuid,
        ch_id: Uuid,
    ) -> (u16, Value) {
        let url = format!(
            "{}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/seat-requests",
            self.base
        );
        let resp = self
            .http
            .post(&url)
            .bearer_auth(bearer)
            .json(&json!({ "channelId": ch_id }))
            .send()
            .await
            .expect("request seat");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.expect("seat request json");
        (status, body)
    }

    async fn list_own_seat_requests(&self, ws: Uuid, bearer: &str, conn_id: Uuid) -> (u16, Value) {
        let url = format!(
            "{}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/seat-requests",
            self.base
        );
        let resp = self
            .http
            .get(&url)
            .bearer_auth(bearer)
            .send()
            .await
            .expect("list own seat requests");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.expect("list json");
        (status, body)
    }

    async fn withdraw_raw(
        &self,
        ws: Uuid,
        bearer: Option<&str>,
        conn_id: Uuid,
        req_id: Uuid,
        body: Option<Value>,
    ) -> (u16, Option<String>, Value) {
        let url = format!(
            "{}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/seat-requests/{req_id}/withdraw",
            self.base
        );
        let mut req = self.http.post(&url);
        if let Some(tok) = bearer {
            req = req.bearer_auth(tok);
        }
        if let Some(json_body) = body {
            req = req.json(&json_body);
        }
        let resp = req.send().await.expect("withdraw seat request");
        let status = resp.status().as_u16();
        let cache_control = resp
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok())
            .map(str::to_string);
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        (status, cache_control, body)
    }

    async fn decide_seat(
        &self,
        ws: Uuid,
        bearer: &str,
        req_id: Uuid,
        approve: bool,
    ) -> (u16, Value) {
        let url = format!(
            "{}/v1/workspaces/{ws}/hosted-seat-requests/{req_id}/decision",
            self.base
        );
        let resp = self
            .http
            .post(&url)
            .bearer_auth(bearer)
            .json(&json!({ "approve": approve }))
            .send()
            .await
            .expect("decide seat request");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        (status, body)
    }

    async fn channel_messages(&self, ws: Uuid, bearer: &str, ch_id: Uuid) -> (u16, Value) {
        let url = format!(
            "{}/v1/workspaces/{ws}/channels/{ch_id}/messages?limit=50",
            self.base
        );
        let resp = self
            .http
            .get(&url)
            .bearer_auth(bearer)
            .send()
            .await
            .expect("channel messages");
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap_or(Value::Null);
        (status, body)
    }

    async fn seat_row(&self, req_id: Uuid) -> (String, Option<Uuid>, Option<String>) {
        let row = sqlx::query(
            "SELECT status, decided_by_member_id, \
                    to_char(decided_at AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"') AS decided_at \
               FROM hosted_seat_request WHERE id = $1",
        )
        .bind(req_id)
        .fetch_one(&self.su)
        .await
        .expect("fetch seat_row");
        (
            row.get("status"),
            row.get("decided_by_member_id"),
            row.get("decided_at"),
        )
    }

    async fn approved_channels(&self, conn_id: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar("SELECT approved_channel_ids FROM hosted_agent_connection WHERE id = $1")
            .bind(conn_id)
            .fetch_one(&self.su)
            .await
            .expect("approved_channel_ids")
    }

    async fn count_sql(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(&self.su)
            .await
            .expect("count_sql")
    }
}

/// AC1: Full human session, workspace, current active non-guest connection owner,
/// requester id, connection id, and request id are all checked. Zero withdrawals by
/// another person, another team, another connection, team connection, or non-full session.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn ac1_session_workspace_owner_requester_connection_and_request_id_boundaries() {
    let _guard = test_lock();
    let w = World::boot().await;
    let ws_a = w.ws;
    let ws_b = World::seed_workspace(&w.su).await;

    let owner_a = w.human("Owner A", "owner").await;
    let admin_a = w.human("Admin A", "admin").await;
    let member_a = w.human("Member A", "member").await;
    let guest_a = w.human("Guest A", "guest").await;
    let owner_b = w.human_in(ws_b, "Owner B", "owner").await;

    let ch_a1 = w.channel("ch-a1").await;
    for p in [&owner_a, &admin_a, &member_a, &guest_a] {
        w.seat(ch_a1, p.id, "member").await;
    }

    let conn_a1 = w.personal_connection(ws_a, owner_a.id, "P1", &[]).await;
    let conn_a2 = w.personal_connection(ws_a, owner_a.id, "P2", &[]).await;
    let team_a = w.team_connection(ws_a, admin_a.id, "T1").await;
    let dev_tok = w.issue_dev_token(ws_a, owner_a.id).await;

    let (st, created) = w
        .request_seat(ws_a, &owner_a.token, conn_a1.connection_id, ch_a1)
        .await;
    assert_eq!(st, 201, "{created}");
    let req_1 = Uuid::parse_str(created["seatRequestId"].as_str().unwrap()).unwrap();

    // Negative controls:
    // 1. Unauthenticated -> 401 + no-store
    let (st, cc, _) = w
        .withdraw_raw(ws_a, None, conn_a1.connection_id, req_1, None)
        .await;
    assert_eq!(st, 401);
    assert_eq!(cc.as_deref(), Some("no-store"));

    // 2. Agent credential -> 403
    let (st, cc, _) = w
        .withdraw_raw(
            ws_a,
            Some(&conn_a1.agent_bearer),
            conn_a1.connection_id,
            req_1,
            None,
        )
        .await;
    assert_eq!(st, 403);
    assert_eq!(cc.as_deref(), Some("no-store"));

    // 3. Developer token (refused by closed dev-route table before handler) -> 403 dev_route_not_allowed
    let (st, cc, body) = w
        .withdraw_raw(ws_a, Some(&dev_tok), conn_a1.connection_id, req_1, None)
        .await;
    assert_eq!(st, 403, "{body}");
    assert_eq!(cc.as_deref(), Some("no-store"));
    assert_eq!(body["error"]["code"], "dev_route_not_allowed");

    // 4. Another workspace (ws_b caller hitting ws_a -> 403; hitting ws_b with ws_a ids -> 404)
    let (st, _, _) = w
        .withdraw_raw(
            ws_a,
            Some(&owner_b.token),
            conn_a1.connection_id,
            req_1,
            None,
        )
        .await;
    assert_eq!(st, 403);
    let (st, _, _) = w
        .withdraw_raw(
            ws_b,
            Some(&owner_b.token),
            conn_a1.connection_id,
            req_1,
            None,
        )
        .await;
    assert_eq!(st, 404);

    // 5. Other people in same workspace (admin, member, guest) -> identical 404 as missing id
    let (missing_st, _, missing_body) = w
        .withdraw_raw(
            ws_a,
            Some(&member_a.token),
            conn_a1.connection_id,
            Uuid::new_v4(),
            None,
        )
        .await;
    assert_eq!(missing_st, 404);
    for other in [&admin_a, &member_a, &guest_a] {
        let (st, cc, body) = w
            .withdraw_raw(ws_a, Some(&other.token), conn_a1.connection_id, req_1, None)
            .await;
        assert_eq!((st, &body), (missing_st, &missing_body));
        assert_eq!(cc.as_deref(), Some("no-store"));
    }

    // 6. Same owner, WRONG connection id (another personal connection or a team connection) -> 404
    for wrong_conn in [conn_a2.connection_id, team_a.connection_id] {
        let (st, _, body) = w
            .withdraw_raw(ws_a, Some(&owner_a.token), wrong_conn, req_1, None)
            .await;
        assert_eq!(st, 404, "{body}");
    }

    // 7. Extra body field (e.g. batch attempt) -> 400 invalid_request
    let (st, _, body) = w
        .withdraw_raw(
            ws_a,
            Some(&owner_a.token),
            conn_a1.connection_id,
            req_1,
            Some(json!({ "requestIds": [req_1] })),
        )
        .await;
    assert_eq!(st, 400, "{body}");
    assert_eq!(body["error"]["code"], "invalid_request");

    // 8. Owner demoted to guest loses standing -> 404 (then restore role)
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws_a)
    .bind(owner_a.id)
    .execute(&w.su)
    .await
    .unwrap();
    let (st, _, _) = w
        .withdraw_raw(
            ws_a,
            Some(&owner_a.token),
            conn_a1.connection_id,
            req_1,
            None,
        )
        .await;
    assert_eq!(st, 404, "demoted guest owner must not withdraw");
    sqlx::query(
        "UPDATE workspace_membership SET role = 'owner' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws_a)
    .bind(owner_a.id)
    .execute(&w.su)
    .await
    .unwrap();

    // After every negative control, the row is still untouched `pending`.
    let (row_status, decider, decided_at) = w.seat_row(req_1).await;
    assert_eq!(row_status, SEAT_REQUEST_STATUS_PENDING);
    assert!(decider.is_none());
    assert!(decided_at.is_none());

    // Positive control: full person session of owner/requester on exact (ws, conn, req) -> 200.
    let (st, cc, body) = w
        .withdraw_raw(
            ws_a,
            Some(&owner_a.token),
            conn_a1.connection_id,
            req_1,
            Some(json!({})),
        )
        .await;
    assert_eq!(st, 200, "{body}");
    assert_eq!(cc.as_deref(), Some("no-store"));
    assert_eq!(body["seatRequestId"], json!(req_1));
    assert_eq!(body["channelId"], json!(ch_a1));
    assert_eq!(body["status"], json!(SEAT_REQUEST_STATUS_WITHDRAWN));
    assert!(body["decidedAt"].as_str().is_some());
    assert!(body.get("decidedBy").is_none());
}

/// AC2: Locks the pending row, transitions only pending -> withdrawn with decided_at set
/// and decided_by_member_id = NULL. Repeating withdraw (sequential or concurrent) mutates
/// state and writes audit/card edit at most once.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn ac2_locks_pending_once_null_decider_and_idempotent_double_withdraw() {
    let _guard = test_lock();
    let w = World::boot().await;
    let owner = w.human("Owner", "member").await;
    let ch1 = w.channel("wd-seq").await;
    let ch2 = w.channel("wd-race").await;
    w.seat(ch1, owner.id, "member").await;
    w.seat(ch2, owner.id, "member").await;
    let conn = w.personal_connection(w.ws, owner.id, "P", &[]).await;

    let (st, created1) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch1)
        .await;
    assert_eq!(st, 201);
    let req1 = Uuid::parse_str(created1["seatRequestId"].as_str().unwrap()).unwrap();

    // First withdraw
    let (st1, _, b1) = w
        .withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req1, None)
        .await;
    assert_eq!(st1, 200, "{b1}");
    let (row_status, decider, decided_at) = w.seat_row(req1).await;
    assert_eq!(row_status, SEAT_REQUEST_STATUS_WITHDRAWN);
    assert!(
        decider.is_none(),
        "requester must never be recorded as decider"
    );
    assert!(decided_at.is_some(), "decided_at must be stamped");

    let audits_after_first = w
        .count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' \
               AND action = 'hosted_agent.seat.withdrawn' \
               AND detail->>'seat_request_id' = '{req1}'",
            w.ws
        ))
        .await;
    assert_eq!(audits_after_first, 1);
    let edits_after_first = w
        .count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' \
               AND payload->'data'->>'type' = 'message.edited'",
            w.ws
        ))
        .await;
    assert_eq!(edits_after_first, 1);

    // Second withdraw of the same request: idempotent 200, same decidedAt, 0 extra writes/audits.
    let (st2, _, b2) = w
        .withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req1, None)
        .await;
    assert_eq!(st2, 200, "{b2}");
    assert_eq!(b2["decidedAt"], b1["decidedAt"]);
    let audits_after_second = w
        .count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' \
               AND action = 'hosted_agent.seat.withdrawn' \
               AND detail->>'seat_request_id' = '{req1}'",
            w.ws
        ))
        .await;
    assert_eq!(audits_after_second, 1);
    let edits_after_second = w
        .count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' \
               AND payload->'data'->>'type' = 'message.edited'",
            w.ws
        ))
        .await;
    assert_eq!(edits_after_second, 1);

    // Concurrent double withdraw via tokio::join!
    let (st, created2) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch2)
        .await;
    assert_eq!(st, 201);
    let req2 = Uuid::parse_str(created2["seatRequestId"].as_str().unwrap()).unwrap();
    let ((sa, _, ba), (sb, _, bb)) = tokio::join!(
        w.withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req2, None),
        w.withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req2, None),
    );
    assert_eq!(sa, 200, "{ba}");
    assert_eq!(sb, 200, "{bb}");
    assert_eq!(ba["decidedAt"], bb["decidedAt"]);
    let audits_req2 = w
        .count_sql(&format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' \
               AND action = 'hosted_agent.seat.withdrawn' \
               AND detail->>'seat_request_id' = '{req2}'",
            w.ws
        ))
        .await;
    assert_eq!(audits_req2, 1);
}

/// AC3: Decision vs withdraw race settles to exactly one winner; earlier decision is
/// preserved; earlier withdraw yields zero subsequent approval effect; a new request in
/// the same channel gets a fresh UUID distinct from the withdrawn id.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn ac3_decision_vs_withdraw_race_and_fresh_id_for_new_request() {
    let _guard = test_lock();
    let w = World::boot().await;
    let owner = w.human("Owner", "member").await;
    let admin = w.human("Admin", "admin").await;
    let ch_w = w.channel("ch-withdraw-first").await;
    let ch_d = w.channel("ch-decide-first").await;
    let ch_race = w.channel("ch-race").await;
    for ch in [ch_w, ch_d, ch_race] {
        w.seat(ch, owner.id, "member").await;
        w.seat(ch, admin.id, "member").await;
    }
    let conn = w.personal_connection(w.ws, owner.id, "P", &[]).await;

    // A) Withdraw first -> subsequent admin approve returns 404 and seats nothing.
    let (st, c_w) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch_w)
        .await;
    assert_eq!(st, 201);
    let req_w = Uuid::parse_str(c_w["seatRequestId"].as_str().unwrap()).unwrap();
    let (st, _, _) = w
        .withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req_w, None)
        .await;
    assert_eq!(st, 200);
    let (dec_st, dec_body) = w.decide_seat(w.ws, &admin.token, req_w, true).await;
    assert_eq!(dec_st, 404, "{dec_body}");
    assert!(!w
        .approved_channels(conn.connection_id)
        .await
        .contains(&ch_w));
    let agent_seated_w = w
        .count_sql(&format!(
            "SELECT count(*) FROM membership WHERE workspace_id = '{}' \
               AND channel_id = '{ch_w}' AND member_id = '{}' AND left_at IS NULL",
            w.ws, conn.agent_id
        ))
        .await;
    assert_eq!(agent_seated_w, 0);

    // Same channel new request after withdraw gets a NEW id (old withdrawn row untouched).
    let (st, c_w2) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch_w)
        .await;
    assert_eq!(st, 201, "{c_w2}");
    let req_w2 = Uuid::parse_str(c_w2["seatRequestId"].as_str().unwrap()).unwrap();
    assert_ne!(req_w2, req_w, "new request must not reuse withdrawn id");
    let (old_st, old_decider, old_decided_at) = w.seat_row(req_w).await;
    assert_eq!(old_st, SEAT_REQUEST_STATUS_WITHDRAWN);
    assert!(old_decider.is_none());
    assert!(old_decided_at.is_some());
    let (new_st, _, new_decided_at) = w.seat_row(req_w2).await;
    assert_eq!(new_st, SEAT_REQUEST_STATUS_PENDING);
    assert!(new_decided_at.is_none());

    // B) Admin decides first -> subsequent owner withdraw returns 409 and preserves approval.
    let (st, c_d) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch_d)
        .await;
    assert_eq!(st, 201);
    let req_d = Uuid::parse_str(c_d["seatRequestId"].as_str().unwrap()).unwrap();
    let (dec_st, _) = w.decide_seat(w.ws, &admin.token, req_d, true).await;
    assert_eq!(dec_st, 200);
    let (wd_st, _, wd_body) = w
        .withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req_d, None)
        .await;
    assert_eq!(wd_st, 409, "{wd_body}");
    assert_eq!(wd_body["error"]["code"], CODE_SEAT_REQUEST_ALREADY_DECIDED);
    let (row_st, decider, _) = w.seat_row(req_d).await;
    assert_eq!(row_st, SEAT_REQUEST_STATUS_APPROVED);
    assert_eq!(decider, Some(admin.id));
    assert!(w
        .approved_channels(conn.connection_id)
        .await
        .contains(&ch_d));

    // C) True concurrent race: decide(approve: true) vs withdraw via tokio::join!
    let (st, c_r) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch_race)
        .await;
    assert_eq!(st, 201);
    let req_r = Uuid::parse_str(c_r["seatRequestId"].as_str().unwrap()).unwrap();
    let ((d_st, d_body), (w_st, _, w_body)) = tokio::join!(
        w.decide_seat(w.ws, &admin.token, req_r, true),
        w.withdraw_raw(w.ws, Some(&owner.token), conn.connection_id, req_r, None),
    );
    let (final_st, final_decider, _) = w.seat_row(req_r).await;
    let seated = w
        .approved_channels(conn.connection_id)
        .await
        .contains(&ch_race);
    match (d_st, w_st) {
        (200, 409) => {
            assert_eq!(final_st, SEAT_REQUEST_STATUS_APPROVED);
            assert_eq!(final_decider, Some(admin.id));
            assert!(seated);
        }
        (404, 200) => {
            assert_eq!(final_st, SEAT_REQUEST_STATUS_WITHDRAWN);
            assert!(final_decider.is_none());
            assert!(!seated);
        }
        other => panic!("unexpected race outcome {other:?} decide={d_body} withdraw={w_body}"),
    }
    // Own read and in-channel card point to the exact same settled status.
    let (list_st, list_body) = w
        .list_own_seat_requests(w.ws, &owner.token, conn.connection_id)
        .await;
    assert_eq!(list_st, 200);
    let own_entry = list_body["seatRequests"]
        .as_array()
        .unwrap()
        .iter()
        .find(|e| e["seatRequestId"] == json!(req_r))
        .expect("race request present in own list");
    assert_eq!(own_entry["status"], json!(final_st));
    let (msg_st, msg_body) = w.channel_messages(w.ws, &owner.token, ch_race).await;
    assert_eq!(msg_st, 200);
    let card = msg_body["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| {
            m["props"]["source"] == json!(SEAT_REQUEST_CARD_SOURCE)
                && m["props"]["seat_request_id"] == json!(req_r)
        })
        .expect("race card in channel");
    assert_eq!(card["props"]["status"], json!(final_st));
    assert_eq!(card["props"]["decided_at"], own_entry["decidedAt"]);
}

/// AC4: Own read and channel card show the same status; request drops from admin pending
/// list (`status = 'pending'`); zero cancellation of other requests, zero membership/permission
/// revocation, zero jobs/runs, zero extra notifications or new messages.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn ac4_parity_and_zero_collateral_effects() {
    let _guard = test_lock();
    let w = World::boot().await;
    let owner = w.human("Owner", "member").await;
    let admin = w.human("Admin", "admin").await;
    let ch_seated = w.channel("ch-already-seated").await;
    let ch_target = w.channel("ch-target").await;
    let ch_other = w.channel("ch-other-pending").await;
    for ch in [ch_seated, ch_target, ch_other] {
        w.seat(ch, owner.id, "member").await;
        w.seat(ch, admin.id, "member").await;
    }
    let conn = w
        .personal_connection(w.ws, owner.id, "P", &[ch_seated])
        .await;

    let (st, r_target) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch_target)
        .await;
    assert_eq!(st, 201);
    let req_target = Uuid::parse_str(r_target["seatRequestId"].as_str().unwrap()).unwrap();

    let (st, r_other) = w
        .request_seat(w.ws, &owner.token, conn.connection_id, ch_other)
        .await;
    assert_eq!(st, 201);
    let req_other = Uuid::parse_str(r_other["seatRequestId"].as_str().unwrap()).unwrap();

    let inbox_before = w
        .count_sql(&format!(
            "SELECT count(*) FROM inbox_item WHERE workspace_id = '{}'",
            w.ws
        ))
        .await;
    let push_before = w
        .count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'push_candidate'",
            w.ws
        ))
        .await;
    let msgs_before = w
        .count_sql(&format!(
            "SELECT count(*) FROM message WHERE workspace_id = '{}' AND channel_id = '{ch_target}'",
            w.ws
        ))
        .await;
    let seq_before = w
        .count_sql(&format!(
            "SELECT last_seq FROM channel_seq WHERE workspace_id = '{}' AND channel_id = '{ch_target}'",
            w.ws
        ))
        .await;

    // Withdraw ONLY req_target.
    let (st, _, wd) = w
        .withdraw_raw(
            w.ws,
            Some(&owner.token),
            conn.connection_id,
            req_target,
            None,
        )
        .await;
    assert_eq!(st, 200, "{wd}");

    // 1. Own read shows req_target=withdrawn and req_other=pending.
    let (st, list) = w
        .list_own_seat_requests(w.ws, &owner.token, conn.connection_id)
        .await;
    assert_eq!(st, 200);
    let rows = list["seatRequests"].as_array().unwrap();
    let target_row = rows
        .iter()
        .find(|r| r["seatRequestId"] == json!(req_target))
        .expect("target in own list");
    let other_row = rows
        .iter()
        .find(|r| r["seatRequestId"] == json!(req_other))
        .expect("other in own list");
    assert_eq!(target_row["status"], json!(SEAT_REQUEST_STATUS_WITHDRAWN));
    assert_eq!(target_row["decidedAt"], wd["decidedAt"]);
    assert_eq!(other_row["status"], json!(SEAT_REQUEST_STATUS_PENDING));
    assert!(other_row["decidedAt"].is_null());

    // 2. In-channel cards match own read.
    let (_, msgs_target) = w.channel_messages(w.ws, &owner.token, ch_target).await;
    let card_target = msgs_target["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["props"]["seat_request_id"] == json!(req_target))
        .expect("target card");
    assert_eq!(
        card_target["props"]["status"],
        json!(SEAT_REQUEST_STATUS_WITHDRAWN)
    );
    assert_eq!(card_target["props"]["decided_at"], target_row["decidedAt"]);

    let (_, msgs_other) = w.channel_messages(w.ws, &owner.token, ch_other).await;
    let card_other = msgs_other["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["props"]["seat_request_id"] == json!(req_other))
        .expect("other card");
    assert_eq!(
        card_other["props"]["status"],
        json!(SEAT_REQUEST_STATUS_PENDING)
    );

    // 3. Dropped from admin pending predicate (`r.status = 'pending'`), while req_other stays.
    let pending_target = w
        .count_sql(&format!(
            "SELECT count(*) FROM hosted_seat_request WHERE workspace_id = '{}' \
               AND id = '{req_target}' AND status = 'pending'",
            w.ws
        ))
        .await;
    let pending_other = w
        .count_sql(&format!(
            "SELECT count(*) FROM hosted_seat_request WHERE workspace_id = '{}' \
               AND id = '{req_other}' AND status = 'pending'",
            w.ws
        ))
        .await;
    assert_eq!(pending_target, 0);
    assert_eq!(pending_other, 1);

    // 4. Existing approved channel & membership untouched.
    assert_eq!(
        w.approved_channels(conn.connection_id).await,
        vec![ch_seated]
    );
    let seated_still_member = w
        .count_sql(&format!(
            "SELECT count(*) FROM membership WHERE workspace_id = '{}' \
               AND channel_id = '{ch_seated}' AND member_id = '{}' AND left_at IS NULL",
            w.ws, conn.agent_id
        ))
        .await;
    assert_eq!(seated_still_member, 1);

    // 5. Zero jobs/runs/hosted_agent_inbox_event, zero extra notifications/messages/seq bump.
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM agent_run WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        0
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'agent_job'",
            w.ws
        ))
        .await,
        0
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM hosted_agent_inbox_event WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        0
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM inbox_item WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        inbox_before
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'push_candidate'",
            w.ws
        ))
        .await,
        push_before
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM message WHERE workspace_id = '{}' AND channel_id = '{ch_target}'",
            w.ws
        ))
        .await,
        msgs_before
    );
    assert_eq!(
        w.count_sql(&format!(
            "SELECT last_seq FROM channel_seq WHERE workspace_id = '{}' AND channel_id = '{ch_target}'",
            w.ws
        ))
        .await,
        seq_before
    );
}

/// AC5: Two workspaces, pg_class FORCE RLS verification, SET LOCAL app.workspace_id isolation
/// under `momo_app`, and full transaction rollback when a write fails mid-transaction.
#[tokio::test]
#[ignore = "needs verifier-owned isolated PostgreSQL 18"]
async fn ac5_two_workspaces_rls_force_and_failure_rollback() {
    let _guard = test_lock();
    let w = World::boot().await;
    let ws_a = w.ws;
    let ws_b = World::seed_workspace(&w.su).await;

    // Verify ENABLE + FORCE RLS on `hosted_seat_request` in pg_class.
    let (rls_enabled, rls_forced): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity \
           FROM pg_class \
          WHERE relnamespace = 'public'::regnamespace AND relname = 'hosted_seat_request'",
    )
    .fetch_one(&w.su)
    .await
    .expect("pg_class check");
    assert!(
        rls_enabled && rls_forced,
        "hosted_seat_request must have FORCE RLS"
    );

    let owner_a = w.human("Owner A", "owner").await;
    let ch_a = w.channel("ch-rls-a").await;
    w.seat(ch_a, owner_a.id, "member").await;
    let conn_a = w.personal_connection(ws_a, owner_a.id, "PA", &[]).await;

    let (st, created) = w
        .request_seat(ws_a, &owner_a.token, conn_a.connection_id, ch_a)
        .await;
    assert_eq!(st, 201);
    let req_a = Uuid::parse_str(created["seatRequestId"].as_str().unwrap()).unwrap();

    // Under `momo_app` with `SET LOCAL app.workspace_id = ws_b`, ws_a's row is invisible
    // and cannot be withdrawn even if the caller passes ws_a's ids.
    let cross_outcome = with_tenant_tx(&w.app, ws_b, move |conn| {
        Box::pin(async move {
            withdraw_own_seat_request_in_tx(conn, ws_a, conn_a.connection_id, req_a, owner_a.id)
                .await
        })
    })
    .await
    .expect("cross-workspace tx");
    assert_eq!(cross_outcome, WithdrawSeatRequestOutcome::NotFound);

    // Failure rollback: if the tenant transaction fails after updating `hosted_seat_request`
    // and patching the in-channel card, PostgreSQL rolls back BOTH writes atomically.
    let failed: Result<(), DbError> = with_tenant_tx_prelude(
        &w.app,
        ws_a,
        |_conn| Box::pin(async move { Ok(()) }),
        |_conn| Box::pin(async move { Ok(()) }),
        move |conn| {
            Box::pin(async move {
                let outcome = withdraw_own_seat_request_in_tx(
                    conn,
                    ws_a,
                    conn_a.connection_id,
                    req_a,
                    owner_a.id,
                )
                .await?;
                let WithdrawSeatRequestOutcome::Withdrawn(row) = outcome else {
                    panic!("expected Withdrawn before simulated failure");
                };
                momo_messaging::settle_hosted_seat_request_card_in_tx(
                    conn,
                    ws_a,
                    row.channel_id,
                    row.id,
                    SEAT_REQUEST_STATUS_WITHDRAWN,
                    row.decided_at,
                    Some("simulated rollback"),
                    momo_messaging::EditedFrameRefs::IncludeIfEnabled(true),
                )
                .await?;
                // Simulate mid-transaction failure (e.g. audit write failure) -> must roll back!
                Err(DbError::from(sqlx::Error::RowNotFound))
            })
        },
    )
    .await;
    assert!(failed.is_err());

    // Both `hosted_seat_request` and the in-channel card must be completely rolled back to pending.
    let (row_st, decider, decided_at) = w.seat_row(req_a).await;
    assert_eq!(row_st, SEAT_REQUEST_STATUS_PENDING);
    assert!(decider.is_none());
    assert!(decided_at.is_none());

    let (_, msgs) = w.channel_messages(ws_a, &owner_a.token, ch_a).await;
    let card = msgs["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["props"]["seat_request_id"] == json!(req_a))
        .expect("card after rollback");
    assert_eq!(card["props"]["status"], json!(SEAT_REQUEST_STATUS_PENDING));
    assert!(card["props"]["decided_at"].is_null());
    assert_eq!(
        w.count_sql(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{ws_a}' \
               AND payload->'data'->>'type' = 'message.edited'"
        ))
        .await,
        0
    );
}
