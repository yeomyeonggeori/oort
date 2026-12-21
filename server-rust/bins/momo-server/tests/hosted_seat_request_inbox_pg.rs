//! #7526 (AI-E2, ADR-0162 증보 13 PX2 · ADR-0229 R92) — isolated-PG conformance
//! tests for surfacing decidable pending personal hosted-agent channel seat
//! requests in `GET /v1/workspaces/{ws}/inbox`.
//!
//! Run with isolated PG18 + migrated schema:
//!   `cargo test -p momo-server --test hosted_seat_request_inbox_pg -- --ignored --test-threads=1`

mod common;

use std::collections::HashSet;
use std::time::Duration;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_auth::{
    derive_preview_key_hkdf_sha256, issue_dev_card_in_tx, DevTool, NewDevCard, DEV_FIXED_POLICY,
    HOSTED_AGENT_PORT_AUDIENCE,
};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, DbError, PgPool};
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::routes::hosted_team_quick_add::{
    CODE_CONNECTION_NOT_READY, CODE_READ_TIER_UNRESOLVABLE, CODE_SCOPE_COMBINATION_NOT_ELIGIBLE,
};
use momo_server::routes::inbox::INBOX_HOSTED_SEAT_REQUEST_KIND;
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use uuid::Uuid;

const AGENT_PORT_PATH: &str = "/v1/mcp/agent-port";
const AGENT_PORT_PROTOCOL_VERSION: &str = "2026-07-28";

const PERSONAL_READ_SCOPES: &[&str] = &[
    "agent:port:connect",
    "agent:inbox:read",
    "messages:read",
    "messages:write",
];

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
struct PersonalConnSeed {
    agent_id: Uuid,
    connection_id: Uuid,
    token_id: Uuid,
    handle: String,
    bearer: String,
}

impl World {
    async fn boot(access_layer_enabled: bool) -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = momo_app_pool().await;
        let base = Self::serve(&app, access_layer_enabled).await;
        let ws = Self::seed_workspace(&su).await;
        World {
            su,
            app,
            http: reqwest::Client::new(),
            base,
            ws,
        }
    }

    async fn serve(app: &PgPool, access_layer_enabled: bool) -> String {
        let state = AppState::new(
            app.clone(),
            TEST_JWT_SECRET.to_string(),
            DEFAULT_REALTIME_URL.to_string(),
        )
        .with_rate_limit(RateLimitConfig::default())
        .with_agent_port(AgentPortConfig {
            per_token_limit: 0,
            per_agent_limit: 0,
            per_ip_limit: 0,
            hosted_delivery_enabled: true,
            subscription_agents_enabled: true,
            ..Default::default()
        })
        .with_channel_access_layer_enabled(access_layer_enabled)
        .with_hosted_quick_add_enabled(true)
        .with_hosted_quick_add_preview_key(derive_preview_key_hkdf_sha256(
            TEST_JWT_SECRET.as_bytes(),
        ));
        serve_state_with_connect_info(state).await
    }

    async fn seed_workspace(su: &PgPool) -> Uuid {
        let ws = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO workspace (id, slug, name, settings) VALUES ('{ws}', 'sr-{ws}', 'sr', \
               '{{\"member_personal_hosted_connections\": true}}'::jsonb)"
        ))
        .execute(su)
        .await
        .expect("seed workspace");
        ws
    }

    async fn human_in(&self, ws: Uuid, name: &str, ws_role: &str) -> Person {
        let id = Uuid::new_v4();
        let email = format!("{id}@seat-inbox.test");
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

    async fn channel_in(&self, ws: Uuid, name: &str, kind: &str, browse_listed: bool) -> Uuid {
        let ch = Uuid::new_v4();
        sqlx::raw_sql(&format!(
            "INSERT INTO channel (id, workspace_id, kind, name, browse_listed) \
               VALUES ('{ch}', '{ws}', '{kind}', '{name}', {browse_listed}); \
             INSERT INTO channel_seq (workspace_id, channel_id, last_seq) \
               VALUES ('{ws}', '{ch}', 0);"
        ))
        .execute(&self.su)
        .await
        .expect("seed channel");
        ch
    }

    async fn channel(&self, name: &str, kind: &str, browse_listed: bool) -> Uuid {
        self.channel_in(self.ws, name, kind, browse_listed).await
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

    async fn personal_connection_in(
        &self,
        ws: Uuid,
        owner: Uuid,
        name: &str,
        scopes: &[&str],
    ) -> PersonalConnSeed {
        let (agent, conn, tok) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
        let handle = format!("p{}", &agent.simple().to_string()[..10]);
        let bearer = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let scopes_sql = format!(
            "ARRAY[{}]::text[]",
            scopes
                .iter()
                .map(|s| format!("'{s}'"))
                .collect::<Vec<_>>()
                .join(",")
        );
        sqlx::raw_sql(&format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', '{name}', '{handle}'); \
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
                       '{owner}', now(), ARRAY[]::uuid[], {scopes_sql}, '{owner}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                                credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{tok}', '{ws}', 'agent_bearer', '{agent}', digest('{bearer}', 'sha256'), \
                       {scopes_sql}, 'hosted agent port', 'hosted_active', '{conn}', \
                       '{HOSTED_AGENT_PORT_AUDIENCE}', '{owner}'); \
             UPDATE hosted_agent_connection SET status = 'active', proved_at = now(), \
                    proved_by = '{agent}', active_token_id = '{tok}' \
              WHERE workspace_id = '{ws}' AND id = '{conn}';"
        ))
        .execute(&self.su)
        .await
        .expect("seed personal hosted connection");
        PersonalConnSeed {
            agent_id: agent,
            connection_id: conn,
            token_id: tok,
            handle,
            bearer,
        }
    }

    async fn personal_connection(
        &self,
        owner: Uuid,
        name: &str,
        scopes: &[&str],
    ) -> PersonalConnSeed {
        self.personal_connection_in(self.ws, owner, name, scopes)
            .await
    }

    async fn request_seat(
        &self,
        ws: Uuid,
        owner_token: &str,
        conn_id: Uuid,
        channel_id: Uuid,
    ) -> (u16, Value) {
        let resp = self
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/hosted-agent-connections/{conn_id}/seat-requests",
                self.base
            ))
            .bearer_auth(owner_token)
            .json(&json!({"channelId": channel_id}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    }

    async fn decide_seat(
        &self,
        ws: Uuid,
        actor_token: &str,
        seat_request_id: &str,
        approve: bool,
    ) -> (u16, Value) {
        let resp = self
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/hosted-seat-requests/{seat_request_id}/decision",
                self.base
            ))
            .bearer_auth(actor_token)
            .json(&json!({"approve": approve}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    }

    async fn inbox(&self, ws: Uuid, token: &str, query: &str) -> (u16, Value) {
        let resp = self
            .http
            .get(format!("{}/v1/workspaces/{ws}/inbox{query}", self.base))
            .bearer_auth(token)
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    }

    async fn seed_channel_message(
        &self,
        channel_id: Uuid,
        author_id: Uuid,
        body: &str,
        age_seconds: i64,
        root_id: Option<Uuid>,
        mention_agent: Option<Uuid>,
    ) -> Uuid {
        let props = match mention_agent {
            Some(agent_id) => {
                json!({"mention_member_ids": [agent_id.to_string().to_uppercase()]})
            }
            None => json!({}),
        };
        let msg_id: Uuid = sqlx::query_scalar(
            "INSERT INTO message (workspace_id, channel_id, author_member_id, seq, body, \
                 client_msg_id, hlc_ts, hlc_count, created_at, root_id, props) \
              SELECT $1, $2, $3, COALESCE(max(seq), 0) + 1, $4, gen_random_uuid(), 1, 0, \
                     now() - make_interval(secs => $5::double precision), $6, $7 \
                FROM message WHERE channel_id = $2 \
              RETURNING id",
        )
        .bind(self.ws)
        .bind(channel_id)
        .bind(author_id)
        .bind(body)
        .bind(age_seconds as f64)
        .bind(root_id)
        .bind(props)
        .fetch_one(&self.su)
        .await
        .expect("seed channel message");
        sqlx::query(
            "UPDATE channel_seq SET last_seq = GREATEST(last_seq, \
                (SELECT COALESCE(max(seq), 0) FROM message m WHERE m.channel_id = channel_seq.channel_id)) \
              WHERE workspace_id = $1 AND channel_id = $2",
        )
        .bind(self.ws)
        .bind(channel_id)
        .execute(&self.su)
        .await
        .expect("sync channel_seq");
        msg_id
    }

    async fn agent_port_conversation_read(&self, bearer: &str, channel_id: Uuid) -> HashSet<Uuid> {
        let body = json!({
            "jsonrpc": "2.0",
            "id": Uuid::new_v4().to_string(),
            "method": "tools/call",
            "params": {
                "_meta": {
                    "io.modelcontextprotocol/protocolVersion": AGENT_PORT_PROTOCOL_VERSION,
                    "io.modelcontextprotocol/clientCapabilities": {}
                },
                "name": "oort_conversation_read",
                "arguments": { "channelId": channel_id, "limit": 100 }
            }
        });
        let resp = self
            .http
            .post(format!("{}{AGENT_PORT_PATH}", self.base))
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", AGENT_PORT_PROTOCOL_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", "oort_conversation_read")
            .bearer_auth(bearer)
            .json(&body)
            .send()
            .await
            .expect("oort_conversation_read responds");
        assert_eq!(resp.status().as_u16(), 200);
        let value: Value = resp.json().await.expect("JSON-RPC body");
        assert!(value["error"].is_null(), "{value}");
        value["result"]["structuredContent"]["messages"]
            .as_array()
            .unwrap_or_else(|| panic!("expected messages array: {value}"))
            .iter()
            .map(|m| Uuid::parse_str(m["id"].as_str().unwrap()).unwrap())
            .collect()
    }

    async fn wait_for_lock_waiter(&self, blocker_pid: i32) {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(5);
        loop {
            let waiting: bool = sqlx::query_scalar(
                "SELECT EXISTS ( \
                   SELECT 1 \
                     FROM pg_stat_activity \
                    WHERE wait_event_type = 'Lock' \
                      AND $1 = ANY(pg_blocking_pids(pid)) \
                 )",
            )
            .bind(blocker_pid)
            .fetch_one(&self.su)
            .await
            .unwrap();
            if waiting {
                return;
            }
            assert!(
                tokio::time::Instant::now() < deadline,
                "decision query never blocked on lock held by backend pid {blocker_pid}"
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    async fn seed_dev_token(&self, ws: Uuid, owner_id: Uuid) -> String {
        let card = NewDevCard {
            label: "seat-inbox-dev".to_string(),
            tool: DevTool::Cli,
            scopes: vec!["dev:identity".to_string(), "dev:inbox:read".to_string()],
            channel_ids: None,
            expires_in_days: 7,
        };
        let issued = with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                Ok::<_, DbError>(
                    issue_dev_card_in_tx(conn, ws, owner_id, &card, DEV_FIXED_POLICY).await?,
                )
            })
        })
        .await
        .expect("dev card tx")
        .expect("issue dev card");
        issued.secret
    }

    async fn assert_seat_not_granted(
        &self,
        ws: Uuid,
        connection_id: Uuid,
        agent_id: Uuid,
        channel_id: Uuid,
        seat_request_id: &str,
    ) {
        let approved_channels: Vec<Uuid> = sqlx::query_scalar(
            "SELECT approved_channel_ids FROM hosted_agent_connection \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(connection_id)
        .fetch_one(&self.su)
        .await
        .unwrap();
        assert!(
            !approved_channels.contains(&channel_id),
            "refused decision must not append channel to approved_channel_ids: {approved_channels:?}"
        );

        let active_membership: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM membership \
              WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 \
                AND left_at IS NULL",
        )
        .bind(ws)
        .bind(channel_id)
        .bind(agent_id)
        .fetch_one(&self.su)
        .await
        .unwrap();
        assert_eq!(
            active_membership, 0,
            "refused decision must not create active channel membership"
        );

        let req_status: String = sqlx::query_scalar(
            "SELECT status FROM hosted_seat_request WHERE workspace_id = $1 AND id = $2",
        )
        .bind(ws)
        .bind(Uuid::parse_str(seat_request_id).unwrap())
        .fetch_one(&self.su)
        .await
        .unwrap();
        assert_eq!(
            req_status, "pending",
            "refused decision must preserve pending seat request"
        );

        let audit_rows: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_log \
              WHERE workspace_id = $1 AND action = 'hosted_agent.seat.approved' \
                AND detail->>'seat_request_id' = $2",
        )
        .bind(ws)
        .bind(seat_request_id)
        .fetch_one(&self.su)
        .await
        .unwrap();
        assert_eq!(
            audit_rows, 0,
            "refused decision must write zero approval audit rows"
        );
    }
}

/// AC 1 & AC 2: exact decider visibility, product/permission/guest/confidential
/// payload, requester-vs-admin cross-check (AI-U2), zero connection/token
/// leakage, and fail-closed on unconfirmable permissions (both inbox & decision).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn ac1_ac2_visibility_payload_guests_unresolvable_and_zero_secrets() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    // Requester is ALSO a workspace owner — still must see 0 rows & 0 count (self-approval 0).
    let requester = w.human("Requester Owner", "owner").await;
    let admin_in = w.human("Admin In", "admin").await;
    let admin_out = w.human("Admin Out", "admin").await;
    let ch_admin_only = w.human("Channel Admin Only", "member").await;
    let member_in = w.human("Member In", "member").await;
    let guest_in = w.human("Guest In", "guest").await;

    let ch_plain = w.channel("plain-room", "public", true).await;
    let ch_guests = w.channel("guest-room", "public", true).await;
    for ch in [ch_plain, ch_guests] {
        w.seat(ch, requester.id, "member").await;
        w.seat(ch, admin_in.id, "member").await;
        w.seat(ch, ch_admin_only.id, "admin").await;
        w.seat(ch, member_in.id, "member").await;
    }
    w.seat(ch_guests, guest_in.id, "guest").await;

    let personal = w
        .personal_connection(requester.id, "My Personal Agent", PERSONAL_READ_SCOPES)
        .await;

    let (st1, req_plain) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch_plain)
        .await;
    assert_eq!(st1, 201, "{req_plain}");
    let req_plain_id = req_plain["seatRequestId"].as_str().unwrap().to_string();

    let (st2, req_guests) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch_guests)
        .await;
    assert_eq!(st2, 201, "{req_guests}");
    let req_guests_id = req_guests["seatRequestId"].as_str().unwrap().to_string();

    // Positive control: admin_in sees both pending requests with full verified payload.
    let (st, admin_page) = w.inbox(w.ws, &admin_in.token, "").await;
    assert_eq!(st, 200, "{admin_page}");
    assert_eq!(admin_page["todoCount"], 2, "{admin_page}");
    assert_eq!(admin_page["approvalsPending"].as_array().unwrap().len(), 0);
    let rows = admin_page["hostedSeatRequestsPending"].as_array().unwrap();
    assert_eq!(rows.len(), 2, "{admin_page}");

    let plain_row = rows
        .iter()
        .find(|r| r["seatRequestId"] == req_plain_id)
        .expect("plain row");
    assert_eq!(plain_row["kind"], INBOX_HOSTED_SEAT_REQUEST_KIND);
    assert!(plain_row["requestedAt"].is_string());
    assert_eq!(plain_row["requester"]["memberId"], requester.id.to_string());
    assert_eq!(plain_row["requester"]["displayName"], "Requester Owner");
    assert_eq!(
        plain_row["agent"]["memberId"],
        personal.agent_id.to_string()
    );
    assert_eq!(plain_row["agent"]["displayName"], "My Personal Agent");
    assert_eq!(plain_row["agent"]["handle"], personal.handle);
    assert_eq!(plain_row["agent"]["classification"], "personal");
    assert_eq!(plain_row["agent"]["executionPlace"], "external_connection");
    assert!(plain_row["agent"]["verifiedBrandBadge"].is_null());
    assert_eq!(plain_row["channel"]["id"], ch_plain.to_string());
    assert_eq!(plain_row["channel"]["name"], "plain-room");
    assert_eq!(plain_row["channel"]["kind"], "public");
    assert_eq!(plain_row["channel"]["hasGuests"], false);
    assert_eq!(plain_row["channel"]["isConfidential"], false);
    assert_eq!(plain_row["effectiveReadTier"], "mention_thread");
    assert_eq!(plain_row["canWriteMessages"], true);
    assert_eq!(plain_row["canReceiveInbox"], true);
    assert_eq!(plain_row["callableAudience"], "owner_only");

    let guest_row = rows
        .iter()
        .find(|r| r["seatRequestId"] == req_guests_id)
        .expect("guest row");
    assert_eq!(guest_row["channel"]["hasGuests"], true);
    assert_eq!(guest_row["channel"]["isConfidential"], false);

    // Zero connection values, IDs, tokens, or clientInfo anywhere in the response.
    let wire_text = admin_page.to_string();
    assert!(!wire_text.contains(&personal.connection_id.to_string()));
    assert!(!wire_text.contains(&personal.token_id.to_string()));
    for forbidden in [
        "connectionId",
        "activeTokenId",
        "tokenHash",
        "bearer",
        "doorbell",
        "pairing",
        "clientInfo",
    ] {
        assert!(!wire_text.contains(forbidden), "leaked {forbidden}");
    }

    // AI-U2 parity check: requester reads own seat-requests -> same seatRequestId & pending status,
    // while requester's own inbox has 0 rows and 0 todoCount.
    let own_resp = w
        .http
        .get(format!(
            "{}/v1/workspaces/{}/hosted-agent-connections/{}/seat-requests",
            w.base, w.ws, personal.connection_id
        ))
        .bearer_auth(&requester.token)
        .send()
        .await
        .unwrap();
    assert_eq!(own_resp.status().as_u16(), 200);
    let own_body: Value = own_resp.json().await.unwrap();
    let own_ids: Vec<&str> = own_body["seatRequests"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["seatRequestId"].as_str().unwrap())
        .collect();
    assert!(own_ids.contains(&req_plain_id.as_str()));
    assert!(own_ids.contains(&req_guests_id.as_str()));

    // Negative controls: requester/owner, outside admin, channel-admin-only, regular member,
    // guest, and admin_in's developer token ALL get 0 rows and 0 todoCount.
    let dev_tok = w.seed_dev_token(w.ws, admin_in.id).await;
    for (label, tok) in [
        ("requester/owner", requester.token.as_str()),
        ("admin_out", admin_out.token.as_str()),
        ("channel_admin_only", ch_admin_only.token.as_str()),
        ("member_in", member_in.token.as_str()),
        ("guest_in", guest_in.token.as_str()),
        ("dev_token_of_admin_in", dev_tok.as_str()),
    ] {
        let (st, page) = w.inbox(w.ws, tok, "").await;
        assert_eq!(st, 200, "{label}: {page}");
        assert_eq!(
            page["hostedSeatRequestsPending"].as_array().unwrap().len(),
            0,
            "{label} must see 0 seat requests: {page}"
        );
        assert_eq!(page["todoCount"], 0, "{label} must see 0 todoCount: {page}");
    }

    // AC 2 fail-closed: corrupt/unresolvable channel read grant on ch_plain ->
    // inbox hides ch_plain (only ch_guests stays visible, todoCount == 1) AND
    // POST decision(approve: true) fails closed with 409 read_tier_unresolvable (0 writes).
    // Shadow only this test connection's grant table. Never drop the real tier
    // check or silently skip the assertions if the fixture cannot be created.
    let corrupt_pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(1)
        .connect_with((*w.app.connect_options()).clone())
        .await
        .unwrap();
    sqlx::query("CREATE TEMP TABLE agent_channel_read_grant (LIKE public.agent_channel_read_grant INCLUDING DEFAULTS)")
        .execute(&corrupt_pool)
        .await
        .unwrap();
    sqlx::query(
        "INSERT INTO pg_temp.agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'unknown_corrupt_tier', 'direct_channel_add', $4)",
    )
    .bind(w.ws)
    .bind(ch_plain)
    .bind(personal.agent_id)
    .bind(admin_in.id)
    .execute(&corrupt_pool)
    .await
    .unwrap();
    let corrupt = World {
        base: World::serve(&corrupt_pool, true).await,
        app: corrupt_pool,
        su: w.su.clone(),
        http: w.http.clone(),
        ws: w.ws,
    };
    let (status, page) = corrupt.inbox(w.ws, &admin_in.token, "").await;
    assert_eq!(status, 200, "{page}");
    assert_eq!(
        page["hostedSeatRequestsPending"].as_array().unwrap().len(),
        1,
        "unresolvable read tier must hide ch_plain: {page}"
    );
    assert_eq!(
        page["hostedSeatRequestsPending"][0]["seatRequestId"],
        req_guests_id
    );
    assert_eq!(page["todoCount"], 1);
    let (dst, dbody) = corrupt
        .decide_seat(w.ws, &admin_in.token, &req_plain_id, true)
        .await;
    assert_eq!(dst, 409, "{dbody}");
    assert_eq!(dbody["error"]["code"], CODE_READ_TIER_UNRESOLVABLE);
    w.assert_seat_not_granted(
        w.ws,
        personal.connection_id,
        personal.agent_id,
        ch_plain,
        &req_plain_id,
    )
    .await;
    corrupt.app.close().await;

    // Revoking the connection's active token makes actual permissions unconfirmable ->
    // 0 rows, 0 todoCount, and decision(approve: true) returns 409 connection_not_ready.
    sqlx::query("UPDATE token SET revoked_at = now() WHERE workspace_id = $1 AND id = $2")
        .bind(w.ws)
        .bind(personal.token_id)
        .execute(&w.su)
        .await
        .unwrap();
    let (_, revoked_page) = w.inbox(w.ws, &admin_in.token, "").await;
    assert_eq!(
        revoked_page["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "revoked active token must not open approvals: {revoked_page}"
    );
    assert_eq!(revoked_page["todoCount"], 0);
    let (dst, dbody) = w
        .decide_seat(w.ws, &admin_in.token, &req_plain_id, true)
        .await;
    assert_eq!(dst, 409, "{dbody}");
    assert_eq!(dbody["error"]["code"], CODE_CONNECTION_NOT_READY);
    w.assert_seat_not_granted(
        w.ws,
        personal.connection_id,
        personal.agent_id,
        ch_plain,
        &req_plain_id,
    )
    .await;
}

/// AC 3: 1 row per request ID across list/filter/todoCount, 0 duplicates on
/// pagination & refresh & repeated request, 0 addition from mentionRenotify.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn ac3_filters_pagination_refresh_and_mention_renotify_zero_addition() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Requester", "member").await;
    let admin = w.human("Admin", "admin").await;
    let ch = w.channel("work", "public", true).await;
    w.seat(ch, requester.id, "member").await;
    w.seat(ch, admin.id, "member").await;

    let personal = w
        .personal_connection(requester.id, "Personal Bot", PERSONAL_READ_SCOPES)
        .await;
    let (st, req) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch)
        .await;
    assert_eq!(st, 201, "{req}");
    let req_id = req["seatRequestId"].as_str().unwrap().to_string();

    // Repeating POST seat-requests returns 200 AlreadyPending with the same ID (0 extra rows).
    let (st_dup, req_dup) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch)
        .await;
    assert_eq!(st_dup, 200, "{req_dup}");
    assert_eq!(req_dup["seatRequestId"], req_id);

    // Seed 1 pending approval so approvalsPending and hostedSeatRequestsPending coexist distinctly.
    let run_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id) \
         VALUES ($1, $2, $3, $4)",
    )
    .bind(run_id)
    .bind(w.ws)
    .bind(personal.agent_id)
    .bind(ch)
    .execute(&w.su)
    .await
    .unwrap();
    sqlx::query(
        "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type, payload) \
         VALUES ($1, $2, $3, $4, 'tool_call', '{}'::jsonb)",
    )
    .bind(w.ws)
    .bind(run_id)
    .bind(ch)
    .bind(personal.agent_id)
    .execute(&w.su)
    .await
    .unwrap();

    // Seed 2 mention messages (one > 24h old for mention_renotify) so inbox has 2 pages at limit=1.
    let m1 = Uuid::new_v4();
    let m2 = Uuid::new_v4();
    let mention_props = json!({"mention_member_ids": [admin.id.to_string().to_uppercase()]});
    // Membership changes may already have emitted a system message.
    sqlx::query(
        "WITH reserved AS ( \
           UPDATE channel_seq SET last_seq = last_seq + 2 \
            WHERE workspace_id = $2 AND channel_id = $3 RETURNING last_seq \
         ) \
         INSERT INTO message (id, workspace_id, channel_id, seq, hlc_ts, author_member_id, type, body, props, created_at) \
         SELECT m.id, $2, $3, reserved.last_seq - m.offset_seq, \
                (extract(epoch FROM m.sent_at) * 1000)::bigint, $4, 'text', m.body, $5, m.sent_at \
           FROM reserved CROSS JOIN (VALUES \
             ($1::uuid, 1, 'ping 1', now() - interval '30 hours'), \
             ($6::uuid, 0, 'ping 2', now() - interval '1 hour') \
           ) AS m(id, offset_seq, body, sent_at)",
    )
    .bind(m1)
    .bind(w.ws)
    .bind(ch)
    .bind(requester.id)
    .bind(&mention_props)
    .bind(m2)
    .execute(&w.su)
    .await
    .unwrap();
    // Seed a live mention_renotify_request targeting admin on m1 -> mentionRenotify surfaces,
    // and MUST add 0 to todoCount and 0 to hostedSeatRequestsPending.
    sqlx::query(
        "INSERT INTO mention_renotify_request \
           (workspace_id, channel_id, message_id, requester_member_id, target_member_id, \
            client_request_id, created_at, expires_at, retain_until) \
         VALUES ($1, $2, $3, $4, $5, $6, now(), now() + interval '24 hours', now() + interval '7 days')",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(m1)
    .bind(requester.id)
    .bind(admin.id)
    .bind(Uuid::new_v4())
    .execute(&w.su)
    .await
    .unwrap();

    // Page 1 (filter=all, limit=1): 1 approval + 1 seat request -> todoCount == 2 (mentionRenotify adds 0).
    let (st, p1) = w.inbox(w.ws, &admin.token, "?filter=all&limit=1").await;
    assert_eq!(st, 200, "{p1}");
    assert_eq!(p1["approvalsPending"].as_array().unwrap().len(), 1);
    assert_eq!(p1["hostedSeatRequestsPending"].as_array().unwrap().len(), 1);
    assert_eq!(p1["hostedSeatRequestsPending"][0]["seatRequestId"], req_id);
    assert!(p1["hostedSeatRequestsNextCursor"].is_null());
    assert!(
        p1.get("mentionRenotify").is_some(),
        "mentionRenotify must be active in this test: {p1}"
    );
    assert_eq!(
        p1["todoCount"], 2,
        "todoCount = 1 approval + 1 seat request; 0 from mentionRenotify: {p1}"
    );
    let cursor = p1["nextCursor"].as_str().expect("nextCursor").to_string();

    // Continuation page (?cursor=...): 0 seat requests, 0 approvals (0 duplicates), stable todoCount == 2.
    let (st, p2) = w
        .inbox(
            w.ws,
            &admin.token,
            &format!("?filter=all&limit=1&cursor={cursor}"),
        )
        .await;
    assert_eq!(st, 200, "{p2}");
    assert_eq!(p2["hostedSeatRequestsPending"].as_array().unwrap().len(), 0);
    assert!(p2["hostedSeatRequestsNextCursor"].is_null());
    assert_eq!(p2["approvalsPending"].as_array().unwrap().len(), 0);
    assert!(p2.get("mentionRenotify").is_none());
    assert_eq!(p2["todoCount"], 2);

    // Filter `unread` includes seat request; filters `mention`/`reply`/`dm`/`thread` return [].
    let (_, unread_p) = w.inbox(w.ws, &admin.token, "?filter=unread").await;
    assert_eq!(
        unread_p["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(unread_p["todoCount"], 2);
    for non_todo in ["mention", "reply", "dm", "thread"] {
        let (_, fp) = w
            .inbox(w.ws, &admin.token, &format!("?filter={non_todo}"))
            .await;
        assert_eq!(
            fp["hostedSeatRequestsPending"].as_array().unwrap().len(),
            0,
            "filter={non_todo} must not include seat requests: {fp}"
        );
        assert_eq!(fp["todoCount"], 2);
    }

    // Refresh produces identical 1 row and todoCount == 2 (0 duplicates).
    let (_, refreshed) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        refreshed["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(refreshed["todoCount"], 2);
}

/// AC 4: approved / declined / withdrawn / cancelled / permission loss -> 0 rows;
/// 0 approvers preserves pending row and surfaces once an eligible admin appears;
/// existing decision path re-checks final authority.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn ac4_terminal_states_permission_loss_and_zero_approvers_preserved() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Owner", "member").await;
    let admin = w.human("Admin", "admin").await;
    let ch1 = w.channel("zero-approver-room", "public", true).await;
    let ch2 = w.channel("decline-room", "public", true).await;
    let ch3 = w.channel("withdraw-room", "public", true).await;
    let ch4 = w.channel("cancel-room", "public", true).await;

    // Initially, ch1 has ZERO eligible approvers (only requester).
    w.seat(ch1, requester.id, "member").await;
    for ch in [ch2, ch3, ch4] {
        w.seat(ch, requester.id, "member").await;
        w.seat(ch, admin.id, "member").await;
    }

    let personal = w
        .personal_connection(requester.id, "Personal", PERSONAL_READ_SCOPES)
        .await;
    let (st, r1) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch1)
        .await;
    assert_eq!(st, 201, "{r1}");
    let r1_id = r1["seatRequestId"].as_str().unwrap().to_string();

    // While 0 approvers exist in ch1: pending row is preserved in DB, admin sees 0.
    let (_, before_join) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        before_join["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    let stored_status: String = sqlx::query_scalar(
        "SELECT status FROM hosted_seat_request WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(Uuid::parse_str(&r1_id).unwrap())
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(stored_status, "pending");

    // Once admin joins ch1, the preserved pending request appears immediately.
    w.seat(ch1, admin.id, "member").await;
    let (_, after_join) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        after_join["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(after_join["todoCount"], 1);

    // Permission loss #1: admin leaves ch1 -> 0 rows & existing decision returns 404.
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(w.ws)
    .bind(ch1)
    .bind(admin.id)
    .execute(&w.su)
    .await
    .unwrap();
    let (_, after_leave) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        after_leave["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(after_leave["todoCount"], 0);
    let (dst, _) = w.decide_seat(w.ws, &admin.token, &r1_id, true).await;
    assert_eq!(dst, 404, "outside-channel admin refused on final decision");

    // Re-join ch1 -> visible again; demote workspace role to member (even with channel admin role) ->
    // 0 rows & existing decision returns 403.
    w.seat(ch1, admin.id, "admin").await;
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(admin.id)
    .execute(&w.su)
    .await
    .unwrap();
    let (_, after_demote) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        after_demote["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(after_demote["todoCount"], 0);
    let (dst, _) = w.decide_seat(w.ws, &admin.token, &r1_id, true).await;
    assert_eq!(dst, 403, "demoted workspace role refused on final decision");

    // Restore admin role -> approve r1 -> 0 rows.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'admin' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(admin.id)
    .execute(&w.su)
    .await
    .unwrap();
    let (dst, _) = w.decide_seat(w.ws, &admin.token, &r1_id, true).await;
    assert_eq!(dst, 200);
    let (_, after_approve) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        after_approve["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(after_approve["todoCount"], 0);

    // Declined, withdrawn, cancelled -> each disappears immediately (0 rows).
    let (_, r2) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch2)
        .await;
    let r2_id = r2["seatRequestId"].as_str().unwrap().to_string();
    let (_, r3) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch3)
        .await;
    let r3_id = r3["seatRequestId"].as_str().unwrap().to_string();
    let (_, r4) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch4)
        .await;
    let r4_id = r4["seatRequestId"].as_str().unwrap().to_string();

    let (_, all_three) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        all_three["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        3
    );

    // Decline r2
    let (dst, _) = w.decide_seat(w.ws, &admin.token, &r2_id, false).await;
    assert_eq!(dst, 200);
    // Withdraw r3
    sqlx::query(
        "UPDATE hosted_seat_request SET status = 'withdrawn', decided_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(Uuid::parse_str(&r3_id).unwrap())
    .execute(&w.su)
    .await
    .unwrap();
    // Cancel r4
    sqlx::query(
        "UPDATE hosted_seat_request SET status = 'cancelled', decided_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(Uuid::parse_str(&r4_id).unwrap())
    .execute(&w.su)
    .await
    .unwrap();

    let (_, after_all) = w.inbox(w.ws, &admin.token, "").await;
    assert_eq!(
        after_all["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0
    );
    assert_eq!(after_all["todoCount"], 0);
}

/// AC 5: 2 workspaces + 2 admins cross-tenant isolation, FORCE RLS verification,
/// concurrent 2-admin decisions (max 1 approval effect & 1 audit), and ADR-0231
/// confidential-column schema guard.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn ac5_two_workspaces_rls_force_and_concurrent_two_admin_decision() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;
    let ws1 = w.ws;
    let ws2 = World::seed_workspace(&w.su).await;

    // Verify FORCE RLS is active on hosted_seat_request in the live catalog.
    let (rls_enabled, rls_forced): (bool, bool) = sqlx::query_as(
        "SELECT relrowsecurity, relforcerowsecurity FROM pg_class \
          WHERE relnamespace = 'public'::regnamespace AND relname = 'hosted_seat_request'",
    )
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        rls_enabled && rls_forced,
        "hosted_seat_request must have FORCE RLS"
    );

    // ADR-0231 schema guard: if a confidential column lands on `channel`, fail so
    // `hosted_team_quick_add::channel_is_confidential` is wired to the real column.
    let has_confidential_col: bool = sqlx::query_scalar(
        "SELECT EXISTS ( \
           SELECT 1 FROM information_schema.columns \
            WHERE table_schema = 'public' AND table_name = 'channel' \
              AND column_name LIKE '%confidential%' \
         )",
    )
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        !has_confidential_col,
        "channel confidential column landed; wire channel_is_confidential to the real column"
    );

    // Seed Workspace 1: requester + 2 admins in ch1.
    let ws1_req = w.human_in(ws1, "WS1 Requester", "member").await;
    let ws1_admin1 = w.human_in(ws1, "WS1 Admin 1", "owner").await;
    let ws1_admin2 = w.human_in(ws1, "WS1 Admin 2", "admin").await;
    let ch1 = w.channel_in(ws1, "ws1-room", "public", true).await;
    for m in [ws1_req.id, ws1_admin1.id, ws1_admin2.id] {
        w.seat_in(ws1, ch1, m, "member").await;
    }
    let conn1 = w
        .personal_connection_in(ws1, ws1_req.id, "WS1 Personal", PERSONAL_READ_SCOPES)
        .await;
    let (st1, body1) = w
        .request_seat(ws1, &ws1_req.token, conn1.connection_id, ch1)
        .await;
    assert_eq!(st1, 201, "{body1}");
    let req1_id = body1["seatRequestId"].as_str().unwrap().to_string();

    // Seed Workspace 2: requester + 2 admins in ch2.
    let ws2_req = w.human_in(ws2, "WS2 Requester", "member").await;
    let ws2_admin1 = w.human_in(ws2, "WS2 Admin 1", "owner").await;
    let ws2_admin2 = w.human_in(ws2, "WS2 Admin 2", "admin").await;
    let ch2 = w.channel_in(ws2, "ws2-room", "public", true).await;
    for m in [ws2_req.id, ws2_admin1.id, ws2_admin2.id] {
        w.seat_in(ws2, ch2, m, "member").await;
    }
    let conn2 = w
        .personal_connection_in(ws2, ws2_req.id, "WS2 Personal", PERSONAL_READ_SCOPES)
        .await;
    let (st2, body2) = w
        .request_seat(ws2, &ws2_req.token, conn2.connection_id, ch2)
        .await;
    assert_eq!(st2, 201, "{body2}");
    let req2_id = body2["seatRequestId"].as_str().unwrap().to_string();

    // Cross-workspace isolation: ws1 admins see only req1; ws2 admins see only req2;
    // cross-workspace HTTP calls are 403.
    let (_, ws1_a1) = w.inbox(ws1, &ws1_admin1.token, "").await;
    let (_, ws1_a2) = w.inbox(ws1, &ws1_admin2.token, "").await;
    for p in [&ws1_a1, &ws1_a2] {
        let arr = p["hostedSeatRequestsPending"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["seatRequestId"], req1_id);
        assert_eq!(p["todoCount"], 1);
    }
    let (_, ws2_a1) = w.inbox(ws2, &ws2_admin1.token, "").await;
    let (_, ws2_a2) = w.inbox(ws2, &ws2_admin2.token, "").await;
    for p in [&ws2_a1, &ws2_a2] {
        let arr = p["hostedSeatRequestsPending"].as_array().unwrap();
        assert_eq!(arr.len(), 1);
        assert_eq!(arr[0]["seatRequestId"], req2_id);
        assert_eq!(p["todoCount"], 1);
    }
    let (cross_st, _) = w.inbox(ws1, &ws2_admin1.token, "").await;
    assert_eq!(cross_st, 403);
    let (cross_dec, _) = w.decide_seat(ws1, &ws2_admin1.token, &req1_id, true).await;
    assert_eq!(cross_dec, 403);

    // Concurrent 2-admin approval in ws1: exactly one 200 approved, one 404, max 1 effect & 1 audit.
    let (res1, res2) = tokio::join!(
        w.decide_seat(ws1, &ws1_admin1.token, &req1_id, true),
        w.decide_seat(ws1, &ws1_admin2.token, &req1_id, true),
    );
    let mut statuses = [res1.0, res2.0];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 404], "res1={res1:?} res2={res2:?}");

    let approved_channels: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws1)
    .bind(conn1.connection_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        approved_channels.iter().filter(|id| **id == ch1).count(),
        1,
        "channel must be seated at most once: {approved_channels:?}"
    );
    let audit_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'hosted_agent.seat.approved' \
            AND detail->>'seat_request_id' = $2",
    )
    .bind(ws1)
    .bind(&req1_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(audit_rows, 1, "approval audit must be written at most once");

    // Both ws1 admins re-read inbox -> 0 rows, 0 todoCount; ws2 still unaffected (1 row).
    for tok in [&ws1_admin1.token, &ws1_admin2.token] {
        let (_, p) = w.inbox(ws1, tok, "").await;
        assert_eq!(p["hostedSeatRequestsPending"].as_array().unwrap().len(), 0);
        assert_eq!(p["todoCount"], 0);
    }
    let (_, ws2_still) = w.inbox(ws2, &ws2_admin1.token, "").await;
    assert_eq!(
        ws2_still["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(ws2_still["todoCount"], 1);
}

/// High 1 (ADR-0162 N2 · 증보 13 PX2): when the channel access layer is OFF
/// (the default), a brand-new (`NeverTiered`) personal seat request carrying
/// `messages:read` cannot guarantee tier ① (`mention_thread`) and would expose
/// full channel history. It MUST be excluded from inbox list/count and refused
/// before any write (`409 scope_combination_not_eligible`), while a request
/// without `messages:read` (contrast) and the same request once the access
/// layer is ON (positive control) succeed cleanly.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn high1_access_layer_off_blocks_never_tiered_personal_read_seat_and_preserves_state() {
    let _guard = test_lock().await;
    let w_off = World::boot(false).await;

    let requester = w_off.human("Requester", "member").await;
    let admin = w_off.human("Admin", "admin").await;
    let ch_read = w_off.channel("read-room", "public", true).await;
    let ch_write_only = w_off.channel("write-only-room", "public", true).await;
    for ch in [ch_read, ch_write_only] {
        w_off.seat(ch, requester.id, "member").await;
        w_off.seat(ch, admin.id, "member").await;
    }

    let personal_read = w_off
        .personal_connection(requester.id, "Personal Reader", PERSONAL_READ_SCOPES)
        .await;
    let personal_no_read = w_off
        .personal_connection(
            requester.id,
            "Personal Writer",
            &["agent:port:connect", "agent:inbox:read", "messages:write"],
        )
        .await;

    let (st1, req_read) = w_off
        .request_seat(
            w_off.ws,
            &requester.token,
            personal_read.connection_id,
            ch_read,
        )
        .await;
    assert_eq!(st1, 201, "{req_read}");
    let req_read_id = req_read["seatRequestId"].as_str().unwrap().to_string();

    let (st2, req_no_read) = w_off
        .request_seat(
            w_off.ws,
            &requester.token,
            personal_no_read.connection_id,
            ch_write_only,
        )
        .await;
    assert_eq!(st2, 201, "{req_no_read}");
    let req_no_read_id = req_no_read["seatRequestId"].as_str().unwrap().to_string();

    // Negative control (access layer OFF): `personal_read` is hidden from list & count;
    // contrast control (`personal_no_read`, no `messages:read`) stays visible with tier `none`.
    let (st, page_off) = w_off.inbox(w_off.ws, &admin.token, "").await;
    assert_eq!(st, 200, "{page_off}");
    let rows_off = page_off["hostedSeatRequestsPending"].as_array().unwrap();
    assert_eq!(rows_off.len(), 1, "{page_off}");
    assert_eq!(rows_off[0]["seatRequestId"], req_no_read_id);
    assert_eq!(rows_off[0]["effectiveReadTier"], "none");
    assert_eq!(page_off["todoCount"], 1, "{page_off}");

    // Decision on `req_read_id` while access layer is OFF -> 409 + 0 writes.
    let (dst, dbody) = w_off
        .decide_seat(w_off.ws, &admin.token, &req_read_id, true)
        .await;
    assert_eq!(dst, 409, "{dbody}");
    assert_eq!(dbody["error"]["code"], CODE_SCOPE_COMBINATION_NOT_ELIGIBLE);
    w_off
        .assert_seat_not_granted(
            w_off.ws,
            personal_read.connection_id,
            personal_read.agent_id,
            ch_read,
            &req_read_id,
        )
        .await;
    let grants_after_refusal: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(w_off.ws)
    .bind(ch_read)
    .bind(personal_read.agent_id)
    .fetch_one(&w_off.su)
    .await
    .unwrap();
    assert_eq!(
        grants_after_refusal, 0,
        "refused approval must write zero agent_channel_read_grant rows"
    );

    // Contrast control: `req_no_read_id` (no `messages:read`) approves cleanly even with layer OFF.
    let (dst_no_read, body_no_read) = w_off
        .decide_seat(w_off.ws, &admin.token, &req_no_read_id, true)
        .await;
    assert_eq!(dst_no_read, 200, "{body_no_read}");

    // Positive control: boot server with channel access layer ON -> `req_read_id` appears
    // with `effectiveReadTier == "mention_thread"` and approves cleanly with 1 audit row.
    let w_on = World {
        base: World::serve(&w_off.app, true).await,
        app: w_off.app.clone(),
        su: w_off.su.clone(),
        http: w_off.http.clone(),
        ws: w_off.ws,
    };
    let (st_on, page_on) = w_on.inbox(w_on.ws, &admin.token, "").await;
    assert_eq!(st_on, 200, "{page_on}");
    let rows_on = page_on["hostedSeatRequestsPending"].as_array().unwrap();
    assert_eq!(rows_on.len(), 1, "{page_on}");
    assert_eq!(rows_on[0]["seatRequestId"], req_read_id);
    assert_eq!(rows_on[0]["effectiveReadTier"], "mention_thread");
    assert_eq!(page_on["todoCount"], 1, "{page_on}");

    let (dst_on, body_on) = w_on
        .decide_seat(w_on.ws, &admin.token, &req_read_id, true)
        .await;
    assert_eq!(dst_on, 200, "{body_on}");
    let approved_channels: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w_on.ws)
    .bind(personal_read.connection_id)
    .fetch_one(&w_on.su)
    .await
    .unwrap();
    assert!(approved_channels.contains(&ch_read));
    let audit_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'hosted_agent.seat.approved' \
            AND detail->>'seat_request_id' = $2",
    )
    .bind(w_on.ws)
    .bind(&req_read_id)
    .fetch_one(&w_on.su)
    .await
    .unwrap();
    assert_eq!(audit_rows, 1);

    // High 1 (r2): approval MUST have persisted tier ① (`mention_thread`) in the same
    // transaction so turning the channel access layer OFF afterwards still restricts
    // real Agent Port `oort_conversation_read` to the calling message and its thread.
    let persisted_tier: Option<(String, Option<Uuid>)> = sqlx::query_as(
        "SELECT tier, approved_by_member_id FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(w_on.ws)
    .bind(ch_read)
    .bind(personal_read.agent_id)
    .fetch_optional(&w_on.su)
    .await
    .unwrap();
    assert_eq!(
        persisted_tier,
        Some(("mention_thread".to_string(), Some(admin.id))),
        "personal seat approval must persist tier ① (`mention_thread`) in the same transaction"
    );

    // Seed unrelated past messages and one calling thread in `ch_read`.
    let past_plain = w_on
        .seed_channel_message(
            ch_read,
            requester.id,
            "unrelated past message",
            300,
            None,
            None,
        )
        .await;
    let past_other_reply = w_on
        .seed_channel_message(
            ch_read,
            admin.id,
            "unrelated past thread reply",
            240,
            Some(past_plain),
            None,
        )
        .await;
    let called_msg = w_on
        .seed_channel_message(
            ch_read,
            requester.id,
            &format!("@{} please help here", personal_read.handle),
            120,
            None,
            Some(personal_read.agent_id),
        )
        .await;
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, status) \
         VALUES ($1, $2, $3, $4, 'succeeded')",
    )
    .bind(w_on.ws)
    .bind(personal_read.agent_id)
    .bind(ch_read)
    .bind(called_msg)
    .execute(&w_on.su)
    .await
    .unwrap();
    let called_reply = w_on
        .seed_channel_message(
            ch_read,
            admin.id,
            "follow-up in called thread",
            60,
            Some(called_msg),
            None,
        )
        .await;

    // Turn the access layer BACK OFF on the same DB and perform a real Agent Port conversation read.
    // On the old code (no persisted ① row), `oort_conversation_read` returns all 4 messages.
    let visible_when_off = w_off
        .agent_port_conversation_read(&personal_read.bearer, ch_read)
        .await;
    assert_eq!(
        visible_when_off,
        HashSet::from([called_msg, called_reply]),
        "turning access layer off after approval must keep ①: called thread only, zero past history (leaked: past_plain={past_plain}, past_other_reply={past_other_reply})"
    );
    assert!(!visible_when_off.contains(&past_plain));
    assert!(!visible_when_off.contains(&past_other_reply));

    // Contrast 1: existing separate approval (② `since_approved`) is preserved untouched.
    let ch_existing_tier2 = w_on.channel("existing-tier2", "public", true).await;
    w_on.seat(ch_existing_tier2, requester.id, "member").await;
    w_on.seat(ch_existing_tier2, admin.id, "member").await;
    let existing_grant_id: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'since_approved', 'direct_channel_add', $4) \
         RETURNING id",
    )
    .bind(w_on.ws)
    .bind(ch_existing_tier2)
    .bind(personal_read.agent_id)
    .bind(admin.id)
    .fetch_one(&w_on.su)
    .await
    .unwrap();
    let (st_t2, req_t2) = w_on
        .request_seat(
            w_on.ws,
            &requester.token,
            personal_read.connection_id,
            ch_existing_tier2,
        )
        .await;
    assert_eq!(st_t2, 201, "{req_t2}");
    let req_t2_id = req_t2["seatRequestId"].as_str().unwrap().to_string();
    let (dst_t2, body_t2) = w_on
        .decide_seat(w_on.ws, &admin.token, &req_t2_id, true)
        .await;
    assert_eq!(dst_t2, 200, "{body_t2}");
    let preserved_grant: (Uuid, String) = sqlx::query_as(
        "SELECT id, tier FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(w_on.ws)
    .bind(ch_existing_tier2)
    .bind(personal_read.agent_id)
    .fetch_one(&w_on.su)
    .await
    .unwrap();
    assert_eq!(
        preserved_grant,
        (existing_grant_id, "since_approved".to_string()),
        "existing separate read grant must be preserved on seat approval"
    );

    // Contrast 2: existing revocation (`RevokedOnly`) is preserved (0 new live rows) and
    // keeps enforcing ① even when the access layer is off.
    let ch_revoked = w_on.channel("existing-revoked", "public", true).await;
    w_on.seat(ch_revoked, requester.id, "member").await;
    w_on.seat(ch_revoked, admin.id, "member").await;
    sqlx::query(
        "INSERT INTO agent_channel_read_grant \
           (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
         VALUES ($1, $2, $3, 'history', 'direct_channel_add', $4)",
    )
    .bind(w_on.ws)
    .bind(ch_revoked)
    .bind(personal_read.agent_id)
    .bind(admin.id)
    .execute(&w_on.su)
    .await
    .unwrap();
    sqlx::query(
        "UPDATE agent_channel_read_grant \
            SET revoked_at = GREATEST(clock_timestamp(), approved_at), \
                revoked_by_member_id = $4 \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(w_on.ws)
    .bind(ch_revoked)
    .bind(personal_read.agent_id)
    .bind(admin.id)
    .execute(&w_on.su)
    .await
    .unwrap();
    let (st_rev, req_rev) = w_on
        .request_seat(
            w_on.ws,
            &requester.token,
            personal_read.connection_id,
            ch_revoked,
        )
        .await;
    assert_eq!(st_rev, 201, "{req_rev}");
    let req_rev_id = req_rev["seatRequestId"].as_str().unwrap().to_string();
    let (dst_rev, body_rev) = w_on
        .decide_seat(w_on.ws, &admin.token, &req_rev_id, true)
        .await;
    assert_eq!(dst_rev, 200, "{body_rev}");
    let live_rows_after_revoked_approve: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(w_on.ws)
    .bind(ch_revoked)
    .bind(personal_read.agent_id)
    .fetch_one(&w_on.su)
    .await
    .unwrap();
    assert_eq!(
        live_rows_after_revoked_approve, 0,
        "existing revocation must be preserved with zero new live rows"
    );
    let rev_past = w_on
        .seed_channel_message(
            ch_revoked,
            requester.id,
            "revoked room past",
            200,
            None,
            None,
        )
        .await;
    let rev_call = w_on
        .seed_channel_message(
            ch_revoked,
            requester.id,
            &format!("@{} in revoked room", personal_read.handle),
            60,
            None,
            Some(personal_read.agent_id),
        )
        .await;
    sqlx::query(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, status) \
         VALUES ($1, $2, $3, $4, 'succeeded')",
    )
    .bind(w_on.ws)
    .bind(personal_read.agent_id)
    .bind(ch_revoked)
    .bind(rev_call)
    .execute(&w_on.su)
    .await
    .unwrap();
    let visible_revoked_off = w_off
        .agent_port_conversation_read(&personal_read.bearer, ch_revoked)
        .await;
    assert_eq!(
        visible_revoked_off,
        HashSet::from([rev_call]),
        "revoked seat keeps ① floor even with access layer off (must not leak {rev_past})"
    );
}

/// High 2 (ADR-0162 증보 13 PX2 · AC 4): if the decider's workspace admin role
/// or channel membership is revoked concurrently in an in-flight transaction
/// that commits first, the approval MUST block on the decider's locked rows,
/// re-evaluate against the committed revocation, fail (`403`/`404`), and leave
/// zero approval effects (approved_channel_ids, membership, seat request, audit).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn high2_concurrent_demotion_or_channel_leave_blocks_approval_with_zero_effects() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Owner", "member").await;
    let admin = w.human("Admin", "admin").await;
    let ch = w.channel("race-room", "public", true).await;
    w.seat(ch, requester.id, "member").await;
    w.seat(ch, admin.id, "member").await;

    let personal = w
        .personal_connection(requester.id, "Race Personal", PERSONAL_READ_SCOPES)
        .await;
    let (st, req) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch)
        .await;
    assert_eq!(st, 201, "{req}");
    let req_id = req["seatRequestId"].as_str().unwrap().to_string();

    // Case A: Concurrent workspace role demotion holds lock on `workspace_membership`.
    let mut tx_demote = w.su.begin().await.unwrap();
    let demote_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_demote)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE workspace_membership SET role = 'member' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(admin.id)
    .execute(&mut *tx_demote)
    .await
    .unwrap();

    let base_a = w.base.clone();
    let http_a = w.http.clone();
    let token_a = admin.token.clone();
    let ws_a = w.ws;
    let req_id_a = req_id.clone();
    let mut decide_a = tokio::spawn(async move {
        let resp = http_a
            .post(format!(
                "{base_a}/v1/workspaces/{ws_a}/hosted-seat-requests/{req_id_a}/decision"
            ))
            .bearer_auth(&token_a)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(demote_pid) => {}
        finished = &mut decide_a => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on locked workspace_membership row");
        }
    }
    tx_demote.commit().await.unwrap();
    let (st_a, body_a) = decide_a.await.unwrap();
    assert_eq!(
        st_a, 403,
        "committed demotion must refuse approval: {body_a}"
    );
    w.assert_seat_not_granted(w.ws, personal.connection_id, personal.agent_id, ch, &req_id)
        .await;

    // Restore admin role for Case B: Concurrent channel departure holds lock on `membership`.
    sqlx::query(
        "UPDATE workspace_membership SET role = 'admin' \
          WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.ws)
    .bind(admin.id)
    .execute(&w.su)
    .await
    .unwrap();

    let mut tx_leave = w.su.begin().await.unwrap();
    let leave_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_leave)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE membership SET left_at = now() \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(admin.id)
    .execute(&mut *tx_leave)
    .await
    .unwrap();

    let base_b = w.base.clone();
    let http_b = w.http.clone();
    let token_b = admin.token.clone();
    let ws_b = w.ws;
    let req_id_b = req_id.clone();
    let mut decide_b = tokio::spawn(async move {
        let resp = http_b
            .post(format!(
                "{base_b}/v1/workspaces/{ws_b}/hosted-seat-requests/{req_id_b}/decision"
            ))
            .bearer_auth(&token_b)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(leave_pid) => {}
        finished = &mut decide_b => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on locked channel membership row");
        }
    }
    tx_leave.commit().await.unwrap();
    let (st_b, body_b) = decide_b.await.unwrap();
    assert_eq!(
        st_b, 404,
        "committed channel leave must refuse approval with 404: {body_b}"
    );
    w.assert_seat_not_granted(w.ws, personal.connection_id, personal.agent_id, ch, &req_id)
        .await;

    // Positive control: once admin is back in the channel with admin role, approval succeeds.
    w.seat(ch, admin.id, "member").await;
    let (st_ok, body_ok) = w.decide_seat(w.ws, &admin.token, &req_id, true).await;
    assert_eq!(st_ok, 200, "{body_ok}");
}

/// Medium (AC 3): when an admin has more than 50 decidable personal seat
/// requests (55 here), `hostedSeatRequestsNextCursor` + `seatRequestsCursor`
/// reaches every request with zero omissions and zero duplicates, `todoCount`
/// stays exact across pages/filters, and an invalid cursor is rejected with 400.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn medium_fifty_one_seat_requests_paginate_without_omission_or_duplicates() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Requester", "member").await;
    let admin = w.human("Admin", "admin").await;
    let personal = w
        .personal_connection(requester.id, "Many Channels Bot", PERSONAL_READ_SCOPES)
        .await;

    let total_requests: usize = 55;
    let mut created_ids: HashSet<String> = HashSet::with_capacity(total_requests);
    for idx in 0..total_requests {
        let ch = w.channel(&format!("room-{idx:02}"), "public", true).await;
        w.seat(ch, requester.id, "member").await;
        w.seat(ch, admin.id, "member").await;
        let (st, body) = w
            .request_seat(w.ws, &requester.token, personal.connection_id, ch)
            .await;
        assert_eq!(st, 201, "idx={idx}: {body}");
        assert!(created_ids.insert(body["seatRequestId"].as_str().unwrap().to_string()));
    }
    assert_eq!(created_ids.len(), total_requests);

    // Page 1: 50 rows, non-null hostedSeatRequestsNextCursor, todoCount == 55.
    let (st1, p1) = w.inbox(w.ws, &admin.token, "?filter=all").await;
    assert_eq!(st1, 200, "{p1}");
    let rows1 = p1["hostedSeatRequestsPending"].as_array().unwrap();
    assert_eq!(rows1.len(), 50, "{p1}");
    assert_eq!(p1["todoCount"], total_requests as i64);
    let next_cursor = p1["hostedSeatRequestsNextCursor"]
        .as_str()
        .expect("page 1 must emit hostedSeatRequestsNextCursor for >50 requests")
        .to_string();

    // Page 2: remaining 5 rows, null cursor, todoCount == 55.
    let (st2, p2) = w
        .inbox(
            w.ws,
            &admin.token,
            &format!("?filter=all&seatRequestsCursor={next_cursor}"),
        )
        .await;
    assert_eq!(st2, 200, "{p2}");
    let rows2 = p2["hostedSeatRequestsPending"].as_array().unwrap();
    assert_eq!(rows2.len(), 5, "{p2}");
    assert_eq!(p2["todoCount"], total_requests as i64);
    assert!(
        p2["hostedSeatRequestsNextCursor"].is_null(),
        "last page must return null cursor: {p2}"
    );

    let ids1: HashSet<String> = rows1
        .iter()
        .map(|r| r["seatRequestId"].as_str().unwrap().to_string())
        .collect();
    let ids2: HashSet<String> = rows2
        .iter()
        .map(|r| r["seatRequestId"].as_str().unwrap().to_string())
        .collect();
    assert_eq!(ids1.len(), 50);
    assert_eq!(ids2.len(), 5);
    assert!(
        ids1.is_disjoint(&ids2),
        "continuation page must contain zero duplicates"
    );
    let all_seen: HashSet<String> = ids1.union(&ids2).cloned().collect();
    assert_eq!(
        all_seen, created_ids,
        "paginating seat requests must reach all 55 without omission"
    );

    // Non-todo filter still returns [] + null cursor while preserving todoCount == 55.
    let (st_m, pm) = w
        .inbox(
            w.ws,
            &admin.token,
            &format!("?filter=mention&seatRequestsCursor={next_cursor}"),
        )
        .await;
    assert_eq!(st_m, 200, "{pm}");
    assert_eq!(pm["hostedSeatRequestsPending"].as_array().unwrap().len(), 0);
    assert!(pm["hostedSeatRequestsNextCursor"].is_null());
    assert_eq!(pm["todoCount"], total_requests as i64);

    // Invalid seatRequestsCursor is rejected strictly with 400.
    let (st_bad, _) = w
        .inbox(w.ws, &admin.token, "?seatRequestsCursor=!!!not-base64!!!")
        .await;
    assert_eq!(st_bad, 400);
}

/// r3 High 1 (ADR-0229 D1-8 · R24): if a channel archive commits first in an
/// in-flight transaction (explicit admin archive holding `FOR UPDATE OF c` OR
/// auto-archive / direct update holding `FOR NO KEY UPDATE`), a concurrent
/// personal seat approval MUST block on the locked `channel` row, re-evaluate
/// `archived_at` after waiting, refuse with `409 channel_archived` before any
/// write, leave the seat request pending with zero approval effects
/// (`approved_channel_ids`, `membership`, `agent_channel_read_grant`, approval
/// `audit_log`), and succeed once the channel is unarchived.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn high1_r3_concurrent_channel_archive_blocks_approval_with_zero_effects() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Owner", "member").await;
    let admin = w.human("Approver Admin", "admin").await;
    let archiver = w.human("Archiver Admin", "admin").await;

    let ch = w.channel("archive-race-room", "public", true).await;
    w.seat(ch, requester.id, "member").await;
    w.seat(ch, admin.id, "member").await;
    w.seat(ch, archiver.id, "member").await;

    let personal = w
        .personal_connection(requester.id, "Archive Race Personal", PERSONAL_READ_SCOPES)
        .await;
    let (st, req) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch)
        .await;
    assert_eq!(st, 201, "{req}");
    let req_id = req["seatRequestId"].as_str().unwrap().to_string();

    // Case A: Concurrent real admin archive (`lock_channel_archive_target_in_tx`
    // + `archive_channel_in_tx`, holding `FOR UPDATE OF c`) commits first.
    let mut tx_archive = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx_archive)
        .await
        .unwrap();
    let archive_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_archive)
        .await
        .unwrap();
    let momo_messaging::ChannelArchiveLockOutcome::Authorized(target) =
        momo_messaging::lock_channel_archive_target_in_tx(&mut tx_archive, w.ws, ch, archiver.id)
            .await
            .expect("lock archive target")
    else {
        panic!("archiver admin must be authorized to archive public channel");
    };
    let archived_out = momo_messaging::archive_channel_in_tx(&mut tx_archive, &target)
        .await
        .expect("archive channel in tx");
    assert!(
        matches!(
            archived_out,
            momo_messaging::ChannelArchiveOutcome::Archived { .. }
        ),
        "expected Archived outcome: {archived_out:?}"
    );

    let base_a = w.base.clone();
    let http_a = w.http.clone();
    let token_a = admin.token.clone();
    let ws_a = w.ws;
    let req_id_a = req_id.clone();
    let mut decide_a = tokio::spawn(async move {
        let resp = http_a
            .post(format!(
                "{base_a}/v1/workspaces/{ws_a}/hosted-seat-requests/{req_id_a}/decision"
            ))
            .bearer_auth(&token_a)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(archive_pid) => {}
        finished = &mut decide_a => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on locked channel row");
        }
    }
    tx_archive.commit().await.unwrap();
    let (st_a, body_a) = decide_a.await.unwrap();
    assert_eq!(
        st_a, 409,
        "committed channel archive must refuse seat approval with 409: {body_a}"
    );
    assert_eq!(
        body_a["error"]["code"].as_str(),
        Some(momo_messaging::CHANNEL_ARCHIVED_CODE),
        "refusal code must be channel_archived: {body_a}"
    );
    w.assert_seat_not_granted(w.ws, personal.connection_id, personal.agent_id, ch, &req_id)
        .await;
    let read_grant_rows_a: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        read_grant_rows_a, 0,
        "refused decision on archived channel must write zero agent_channel_read_grant rows"
    );

    // Archived channel's pending seat request stays hidden from inbox while archived.
    let (st_inbox_archived, inbox_archived) = w.inbox(w.ws, &admin.token, "?filter=all").await;
    assert_eq!(st_inbox_archived, 200, "{inbox_archived}");
    assert_eq!(
        inbox_archived["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "archived channel request must stay excluded from inbox: {inbox_archived}"
    );
    assert_eq!(inbox_archived["todoCount"], 0);

    // Positive control: unarchive the channel -> request reappears and same approval succeeds.
    let mut tx_unarchive = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx_unarchive)
        .await
        .unwrap();
    let momo_messaging::ChannelArchiveLockOutcome::Authorized(unarchive_target) =
        momo_messaging::lock_channel_archive_target_in_tx(&mut tx_unarchive, w.ws, ch, archiver.id)
            .await
            .expect("lock unarchive target")
    else {
        panic!("archiver admin must be authorized to unarchive public channel");
    };
    let unarchived_out =
        momo_messaging::unarchive_channel_in_tx(&mut tx_unarchive, &unarchive_target, None)
            .await
            .expect("unarchive channel in tx");
    assert!(
        matches!(
            unarchived_out,
            momo_messaging::ChannelUnarchiveOutcome::Unarchived { .. }
        ),
        "expected Unarchived outcome: {unarchived_out:?}"
    );
    tx_unarchive.commit().await.unwrap();

    let (st_inbox_restored, inbox_restored) = w.inbox(w.ws, &admin.token, "?filter=all").await;
    assert_eq!(st_inbox_restored, 200, "{inbox_restored}");
    assert_eq!(
        inbox_restored["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "unarchived channel request must reappear in inbox: {inbox_restored}"
    );
    let (st_ok, body_ok) = w.decide_seat(w.ws, &admin.token, &req_id, true).await;
    assert_eq!(
        st_ok, 200,
        "restored channel approval must succeed: {body_ok}"
    );
    assert_eq!(body_ok["status"], "approved");

    let approved_after: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(personal.connection_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        approved_after.contains(&ch),
        "restored approval must append channel to approved_channel_ids: {approved_after:?}"
    );
    let active_membership_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 AND left_at IS NULL",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(active_membership_after, 1);
    let persisted_tier_after: Option<String> = sqlx::query_scalar(
        "SELECT tier::text FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(w.ws)
    .bind(ch)
    .bind(personal.agent_id)
    .fetch_optional(&w.su)
    .await
    .unwrap();
    assert_eq!(
        persisted_tier_after.as_deref(),
        Some("mention_thread"),
        "restored approval must persist initial tier ① floor"
    );

    // Case B: Concurrent non-key `UPDATE channel SET archived_at = now()` (acquires
    // `FOR NO KEY UPDATE`, matching last-member private-channel auto-archive) MUST also
    // block `decide_seat_request` (proving `FOR SHARE` rather than `FOR KEY SHARE`) and
    // refuse with zero effects once committed.
    let ch_auto = w.channel("archive-race-auto", "public", true).await;
    w.seat(ch_auto, requester.id, "member").await;
    w.seat(ch_auto, admin.id, "member").await;
    let (st_req2, req2) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch_auto)
        .await;
    assert_eq!(st_req2, 201, "{req2}");
    let req2_id = req2["seatRequestId"].as_str().unwrap().to_string();

    let mut tx_auto = w.su.begin().await.unwrap();
    let auto_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_auto)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE channel SET archived_at = now(), updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(ch_auto)
    .execute(&mut *tx_auto)
    .await
    .unwrap();

    let base_b = w.base.clone();
    let http_b = w.http.clone();
    let token_b = admin.token.clone();
    let ws_b = w.ws;
    let req_id_b = req2_id.clone();
    let mut decide_b = tokio::spawn(async move {
        let resp = http_b
            .post(format!(
                "{base_b}/v1/workspaces/{ws_b}/hosted-seat-requests/{req_id_b}/decision"
            ))
            .bearer_auth(&token_b)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(auto_pid) => {}
        finished = &mut decide_b => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on FOR NO KEY UPDATE channel archive");
        }
    }
    tx_auto.commit().await.unwrap();
    let (st_b, body_b) = decide_b.await.unwrap();
    assert_eq!(
        st_b, 409,
        "committed non-key channel archive update must refuse approval with 409: {body_b}"
    );
    assert_eq!(
        body_b["error"]["code"].as_str(),
        Some(momo_messaging::CHANNEL_ARCHIVED_CODE),
        "refusal code must be channel_archived: {body_b}"
    );
    w.assert_seat_not_granted(
        w.ws,
        personal.connection_id,
        personal.agent_id,
        ch_auto,
        &req2_id,
    )
    .await;
    let read_grant_rows_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(w.ws)
    .bind(ch_auto)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(read_grant_rows_b, 0);

    // Restore ch_auto -> retry succeeds.
    sqlx::query("UPDATE channel SET archived_at = NULL WHERE workspace_id = $1 AND id = $2")
        .bind(w.ws)
        .bind(ch_auto)
        .execute(&w.su)
        .await
        .unwrap();
    let (st_ok2, body_ok2) = w.decide_seat(w.ws, &admin.token, &req2_id, true).await;
    assert_eq!(st_ok2, 200, "{body_ok2}");
}

/// r3 High 1 Case B standalone (ADR-0229 D1-8 · R24): concurrent non-key
/// `UPDATE channel SET archived_at = now()` (`FOR NO KEY UPDATE`, matching
/// auto-archive without `L0` advisory lock) MUST block `decide_seat_request` on
/// `channel` `FOR SHARE`, refuse with `409 channel_archived` and zero effects,
/// and succeed once restored. Isolated from Case A so Case B can be verified
/// independently against pre-fix code.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn high1_r3_case_b_concurrent_non_key_channel_archive_blocks_approval() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Owner", "member").await;
    let admin = w.human("Approver Admin", "admin").await;

    let ch_auto = w.channel("archive-race-auto-solo", "public", true).await;
    w.seat(ch_auto, requester.id, "member").await;
    w.seat(ch_auto, admin.id, "member").await;

    let personal = w
        .personal_connection(requester.id, "Auto Archive Personal", PERSONAL_READ_SCOPES)
        .await;
    let (st_req, req) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch_auto)
        .await;
    assert_eq!(st_req, 201, "{req}");
    let req_id = req["seatRequestId"].as_str().unwrap().to_string();

    let mut tx_auto = w.su.begin().await.unwrap();
    let auto_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_auto)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE channel SET archived_at = now(), updated_at = now() \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(ch_auto)
    .execute(&mut *tx_auto)
    .await
    .unwrap();

    let base_b = w.base.clone();
    let http_b = w.http.clone();
    let token_b = admin.token.clone();
    let ws_b = w.ws;
    let req_id_b = req_id.clone();
    let mut decide_b = tokio::spawn(async move {
        let resp = http_b
            .post(format!(
                "{base_b}/v1/workspaces/{ws_b}/hosted-seat-requests/{req_id_b}/decision"
            ))
            .bearer_auth(&token_b)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(auto_pid) => {}
        finished = &mut decide_b => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on FOR NO KEY UPDATE channel archive");
        }
    }
    tx_auto.commit().await.unwrap();

    let (st_b, body_b) = decide_b.await.unwrap();
    assert_eq!(
        st_b, 409,
        "committed non-key channel archive update must refuse approval with 409: {body_b}"
    );
    assert_eq!(
        body_b["error"]["code"].as_str(),
        Some(momo_messaging::CHANNEL_ARCHIVED_CODE),
        "refusal code must be channel_archived: {body_b}"
    );
    w.assert_seat_not_granted(
        w.ws,
        personal.connection_id,
        personal.agent_id,
        ch_auto,
        &req_id,
    )
    .await;
    let read_grant_rows_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(w.ws)
    .bind(ch_auto)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(read_grant_rows_b, 0);

    sqlx::query("UPDATE channel SET archived_at = NULL WHERE workspace_id = $1 AND id = $2")
        .bind(w.ws)
        .bind(ch_auto)
        .execute(&w.su)
        .await
        .unwrap();
    let (st_ok, body_ok) = w.decide_seat(w.ws, &admin.token, &req_id, true).await;
    assert_eq!(st_ok, 200, "{body_ok}");
}

/// r4 High 1 (ADR-0224 D13 · ADR-0229): in a private channel where an agent is
/// already an active member, if an admin removes the agent from the channel
/// concurrently (`lock_membership_mutation` + `remove_channel_member_in_tx`) and
/// commits first, a concurrent personal seat approval MUST block until the
/// removal commits, re-evaluate active membership, refuse with `409`, keep
/// `membership.left_at IS NOT NULL` (never resurrecting the kicked membership),
/// write zero approval effects (`approved_channel_ids`, `agent_channel_read_grant`,
/// `audit_log`, request stays `pending`), and succeed once the agent is re-added.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn high1_r4_concurrent_agent_removal_in_private_channel_blocks_approval() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Owner", "member").await;
    let admin = w.human("Approver Admin", "admin").await;

    let ch_priv = w.channel("priv-kick-race", "private", false).await;
    w.seat(ch_priv, requester.id, "member").await;
    w.seat(ch_priv, admin.id, "member").await;

    let personal = w
        .personal_connection(requester.id, "Priv Kick Personal", PERSONAL_READ_SCOPES)
        .await;
    // Admin seats the agent's channel membership first (without connection approval or read grant).
    w.seat(ch_priv, personal.agent_id, "member").await;

    let (st, req) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch_priv)
        .await;
    assert_eq!(st, 201, "{req}");
    let req_id = req["seatRequestId"].as_str().unwrap().to_string();

    // Pending seat request is visible in approver's inbox while agent is an active member.
    let (st_in_before, in_before) = w.inbox(w.ws, &admin.token, "?filter=all").await;
    assert_eq!(st_in_before, 200, "{in_before}");
    assert_eq!(
        in_before["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "{in_before}"
    );

    // Concurrent real admin removal path (`lock_membership_mutation` + `remove_channel_member_in_tx`).
    let mut tx_kick = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx_kick)
        .await
        .unwrap();
    let kick_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_kick)
        .await
        .unwrap();
    momo_settings::lock_membership_mutation(&mut tx_kick, w.ws)
        .await
        .expect("take L0 membership mutation lock");
    let removed =
        momo_messaging::remove_channel_member_in_tx(&mut tx_kick, w.ws, ch_priv, personal.agent_id)
            .await
            .expect("remove_channel_member_in_tx succeeds");
    assert!(
        removed.is_some(),
        "agent must have an active membership to remove"
    );

    let base_a = w.base.clone();
    let http_a = w.http.clone();
    let token_a = admin.token.clone();
    let ws_a = w.ws;
    let req_id_a = req_id.clone();
    let mut decide_a = tokio::spawn(async move {
        let resp = http_a
            .post(format!(
                "{base_a}/v1/workspaces/{ws_a}/hosted-seat-requests/{req_id_a}/decision"
            ))
            .bearer_auth(&token_a)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(kick_pid) => {}
        finished = &mut decide_a => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on concurrent agent removal");
        }
    }
    tx_kick.commit().await.unwrap();

    let (st_a, body_a) = decide_a.await.unwrap();
    assert_eq!(
        st_a, 409,
        "committed agent removal in private channel must refuse seat approval with 409: {body_a}"
    );
    w.assert_seat_not_granted(
        w.ws,
        personal.connection_id,
        personal.agent_id,
        ch_priv,
        &req_id,
    )
    .await;
    let departed_membership: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 \
            AND left_at IS NOT NULL",
    )
    .bind(w.ws)
    .bind(ch_priv)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        departed_membership, 1,
        "removed agent membership must remain departed (left_at IS NOT NULL), never resurrected"
    );
    let read_grant_rows_a: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(w.ws)
    .bind(ch_priv)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        read_grant_rows_a, 0,
        "refused approval after agent removal must write zero agent_channel_read_grant rows"
    );

    // While removed, pending request is excluded from inbox.
    let (st_in_removed, in_removed) = w.inbox(w.ws, &admin.token, "?filter=all").await;
    assert_eq!(st_in_removed, 200, "{in_removed}");
    assert_eq!(
        in_removed["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        0,
        "{in_removed}"
    );
    assert_eq!(in_removed["todoCount"], 0);

    // Positive control: admin re-adds agent to private channel -> same request succeeds.
    w.seat(ch_priv, personal.agent_id, "member").await;
    let (st_in_readded, in_readded) = w.inbox(w.ws, &admin.token, "?filter=all").await;
    assert_eq!(st_in_readded, 200, "{in_readded}");
    assert_eq!(
        in_readded["hostedSeatRequestsPending"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "{in_readded}"
    );
    let (st_ok, body_ok) = w.decide_seat(w.ws, &admin.token, &req_id, true).await;
    assert_eq!(
        st_ok, 200,
        "approval after re-adding agent to private channel must succeed: {body_ok}"
    );
    assert_eq!(body_ok["status"], "approved");
    let approved_after: Vec<Uuid> = sqlx::query_scalar(
        "SELECT approved_channel_ids FROM hosted_agent_connection \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(w.ws)
    .bind(personal.connection_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(approved_after.contains(&ch_priv));
    let persisted_tier_after: Option<String> = sqlx::query_scalar(
        "SELECT tier::text FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3 \
            AND revoked_at IS NULL",
    )
    .bind(w.ws)
    .bind(ch_priv)
    .bind(personal.agent_id)
    .fetch_optional(&w.su)
    .await
    .unwrap();
    assert_eq!(
        persisted_tier_after.as_deref(),
        Some("mention_thread"),
        "approval after re-adding agent must persist initial tier ① floor"
    );
}

/// r4 High 1 (defense-in-depth inside `grant_hosted_channels_in_tx`): in an
/// unlisted public channel (`browse_listed = false`), even if a concurrent
/// removal holds ONLY the row lock on `membership` (direct
/// `remove_channel_member_in_tx` without workspace advisory `L0`),
/// `grant_hosted_channels_in_tx` MUST lock the target agent's `membership` row,
/// re-evaluate `left_at IS NULL` after waiting, refuse with `409` before any
/// write (never resurrecting `left_at = NULL`), and succeed once re-added.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a migrated pg18 DB"]
async fn high1_r4_concurrent_direct_agent_removal_in_unlisted_channel_blocks_approval() {
    let _guard = test_lock().await;
    let w = World::boot(true).await;

    let requester = w.human("Owner", "member").await;
    let admin = w.human("Approver Admin", "admin").await;

    let ch_unlisted = w.channel("unlisted-kick-race", "public", false).await;
    w.seat(ch_unlisted, requester.id, "member").await;
    w.seat(ch_unlisted, admin.id, "member").await;

    let personal = w
        .personal_connection(requester.id, "Unlisted Kick Personal", PERSONAL_READ_SCOPES)
        .await;
    w.seat(ch_unlisted, personal.agent_id, "member").await;

    let (st, req) = w
        .request_seat(w.ws, &requester.token, personal.connection_id, ch_unlisted)
        .await;
    assert_eq!(st, 201, "{req}");
    let req_id = req["seatRequestId"].as_str().unwrap().to_string();

    // Direct removal holding ONLY the row lock on `membership` (no `L0` advisory lock).
    let mut tx_kick = w.app.begin().await.unwrap();
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(w.ws.to_string())
        .execute(&mut *tx_kick)
        .await
        .unwrap();
    let kick_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *tx_kick)
        .await
        .unwrap();
    let removed = momo_messaging::remove_channel_member_in_tx(
        &mut tx_kick,
        w.ws,
        ch_unlisted,
        personal.agent_id,
    )
    .await
    .expect("direct remove_channel_member_in_tx succeeds");
    assert!(removed.is_some());

    let base_b = w.base.clone();
    let http_b = w.http.clone();
    let token_b = admin.token.clone();
    let ws_b = w.ws;
    let req_id_b = req_id.clone();
    let mut decide_b = tokio::spawn(async move {
        let resp = http_b
            .post(format!(
                "{base_b}/v1/workspaces/{ws_b}/hosted-seat-requests/{req_id_b}/decision"
            ))
            .bearer_auth(&token_b)
            .json(&json!({"approve": true}))
            .send()
            .await
            .unwrap();
        let status = resp.status().as_u16();
        let body: Value = resp.json().await.unwrap();
        (status, body)
    });

    tokio::select! {
        _ = w.wait_for_lock_waiter(kick_pid) => {}
        finished = &mut decide_b => {
            let (st, body) = finished.unwrap();
            panic!("decision returned {st} ({body}) without waiting on locked target membership row");
        }
    }
    tx_kick.commit().await.unwrap();

    let (st_b, body_b) = decide_b.await.unwrap();
    assert_eq!(
        st_b, 409,
        "committed direct agent removal in unlisted channel must refuse seat approval with 409: {body_b}"
    );
    w.assert_seat_not_granted(
        w.ws,
        personal.connection_id,
        personal.agent_id,
        ch_unlisted,
        &req_id,
    )
    .await;
    let departed_membership: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM membership \
          WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3 \
            AND left_at IS NOT NULL",
    )
    .bind(w.ws)
    .bind(ch_unlisted)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        departed_membership, 1,
        "removed agent membership in unlisted channel must remain departed (left_at IS NOT NULL)"
    );
    let read_grant_rows_b: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_channel_read_grant \
          WHERE workspace_id = $1 AND channel_id = $2 AND agent_member_id = $3",
    )
    .bind(w.ws)
    .bind(ch_unlisted)
    .bind(personal.agent_id)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(read_grant_rows_b, 0);

    // Positive control: admin re-adds agent to unlisted channel -> same request succeeds.
    w.seat(ch_unlisted, personal.agent_id, "member").await;
    let (st_ok, body_ok) = w.decide_seat(w.ws, &admin.token, &req_id, true).await;
    assert_eq!(
        st_ok, 200,
        "approval after re-adding agent to unlisted channel must succeed: {body_ok}"
    );
    assert_eq!(body_ok["status"], "approved");
}
