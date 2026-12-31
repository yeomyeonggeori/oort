//! Pre-approved agent invites on a real PostgreSQL (#8079, ADR-0162 증보 18 — IV-T1 ~ IV-T28 of the
//! first server slice; the push half of IV-T21 is `momo-notifier`'s `push_system_conformance_pg`, the
//! redactors of IV-T27 sit beside each redactor).
//!
//! Everything goes through the real router as `momo_app`. The superuser pool only seeds, moves time
//! (`session_replication_role = replica` skips the row guards) and counts.
//!
//!   `cargo test -p momo-server --test agent_invites_pg -- --ignored --test-threads=1`

mod common;

use common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET, TEST_PASSWORD};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_server::config::{
    AgentGatewayMode, AgentGatewaySettings, AgentPortConfig, RateLimitConfig,
};
use momo_server::AppState;
use momo_test_support::{ensure_schema_and_roles, momo_app_pool, superuser_pool, test_lock};
use serde_json::{json, Value};
use std::time::Duration;
use uuid::Uuid;

const MCP: &str = "2026-07-28";
const FIVE: [&str; 5] = [
    "agent:port:connect",
    "agent:inbox:read",
    "agent:jobs:read",
    "agent:runs:callback",
    "messages:write",
];

type Answer = (u16, String, Value);

struct Person {
    id: Uuid,
    token: String,
}

/// One made invite, with the code only its creator saw.
#[derive(Clone)]
struct Made {
    id: Uuid,
    connection: Uuid,
    agent: Uuid,
    handle: String,
    channel: Uuid,
    code: String,
}

struct World {
    su: PgPool,
    http: reqwest::Client,
    base: String,
    ws: Uuid,
    admin: Person,
    channel: Uuid,
}

/// The operator lets sign-ins subscribe to events. One switch for the whole process, and the first server that is asked settles it:
/// every server of this module is made in [`state`], so it is open whichever of its tests run together and in whatever order.
fn open_event_subscriptions() {
    use momo_server::routes::agent_port_events::{pin_install_for_tests, EventsInstallConfig};
    pin_install_for_tests(EventsInstallConfig {
        enabled: true,
        allowed_hosts: Vec::new(),
    });
}

fn state(pool: PgPool, limits: RateLimitConfig, invites: bool, delivery: bool) -> AppState {
    open_event_subscriptions();
    AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_rate_limit(limits)
    .with_agent_gateway(AgentGatewaySettings {
        mode: AgentGatewayMode::Gateway,
        secret: "agent-invites-conformance-gateway-secret".to_string(),
        allow_legacy_secret: false,
    })
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: delivery,
        subscription_agents_enabled: true,
        ..Default::default()
    })
    .with_team_agent_archive_enabled(true)
    .with_agent_invites_enabled(invites)
}

/// Every budget these tests would run into lifted (they all come from one address).
fn roomy() -> RateLimitConfig {
    RateLimitConfig {
        per_ip_limit: 0,
        channel_edit_per_member_limit: 0,
        ..RateLimitConfig::default()
    }
}

/// No refusal budget, so a test may be refused as often as it needs to.
fn unlimited() -> RateLimitConfig {
    RateLimitConfig {
        agent_invite_refused_per_ip_limit: 0,
        ..roomy()
    }
}

impl World {
    async fn boot() -> Self {
        Self::boot_with(|state| state).await
    }

    async fn boot_with(tune: impl FnOnce(AppState) -> AppState) -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let base = serve_state_with_connect_info(tune(state(
            momo_app_pool().await,
            unlimited(),
            true,
            true,
        )))
        .await;
        let ws = Uuid::new_v4();
        run(
            &su,
            &format!("INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'iv-{ws}', 'iv')"),
        )
        .await;
        let http = reqwest::Client::new();
        let (admin_id, email) = seed_human(&su, ws, "admin").await;
        let admin = Person {
            id: admin_id,
            token: common::login(&http, &base, ws, &email).await,
        };
        let channel = seed_channel(&su, ws, "public", true).await;
        seat(&su, ws, channel, admin_id, "member").await;
        World {
            su,
            http,
            base,
            ws,
            admin,
            channel,
        }
    }

    /// The same workspace behind another server (another switch, another limiter).
    async fn also(&self, state: AppState) -> String {
        serve_state_with_connect_info(state).await
    }

    async fn person(&self, role: &str) -> Person {
        let (id, email) = seed_human(&self.su, self.ws, role).await;
        Person {
            id,
            token: common::login(&self.http, &self.base, self.ws, &email).await,
        }
    }

    async fn admin_here(&self) -> Person {
        let person = self.person("admin").await;
        seat(&self.su, self.ws, self.channel, person.id, "member").await;
        person
    }

    async fn call(
        &self,
        method: reqwest::Method,
        token: &str,
        path: &str,
        body: Option<Value>,
    ) -> Answer {
        let mut request = self
            .http
            .request(
                method,
                format!("{}/v1/workspaces/{}{path}", self.base, self.ws),
            )
            .bearer_auth(token);
        if let Some(body) = body {
            request = request.json(&body);
        }
        answer(request).await
    }

    async fn post(&self, token: &str, path: &str) -> Answer {
        self.call(reqwest::Method::POST, token, path, None).await
    }

    async fn get(&self, token: &str, path: &str) -> Answer {
        self.call(reqwest::Method::GET, token, path, None).await
    }

    async fn create(&self, by: &Person, channel: Uuid, body: Value) -> Answer {
        self.call(
            reqwest::Method::POST,
            &by.token,
            &format!("/channels/{channel}/agent-invites"),
            Some(body),
        )
        .await
    }

    async fn invite_by(&self, by: &Person, channel: Uuid) -> Made {
        let handle = format!("a{}", &Uuid::new_v4().simple().to_string()[..12]);
        let (status, cache, body) = self
            .create(
                by,
                channel,
                json!({"displayName": "뮤즈", "handle": handle}),
            )
            .await;
        assert_eq!((status, cache.as_str()), (201, "no-store"), "{body}");
        let invite = &body["invite"];
        Made {
            id: uuid(&invite["id"]),
            connection: uuid(&invite["connectionId"]),
            agent: uuid(&invite["agentMemberId"]),
            handle,
            channel,
            code: body["code"].as_str().expect("code").to_string(),
        }
    }

    async fn invite(&self) -> Made {
        self.invite_by(&self.admin, self.channel).await
    }

    async fn redeem_raw(&self, base: &str, id: &str, body: String) -> (u16, String, String) {
        let response = self
            .http
            .post(format!("{base}/v1/agent-invites/{id}/redeem"))
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .expect("redeem");
        let status = response.status().as_u16();
        let cache = header(&response, "cache-control");
        (status, cache, response.text().await.expect("redeem body"))
    }

    async fn redeem(&self, made: &Made) -> (u16, String, String) {
        self.redeem_raw(
            &self.base,
            &made.id.to_string(),
            json!({"code": made.code}).to_string(),
        )
        .await
    }

    /// Redeem and return the credential.
    async fn credential(&self, made: &Made) -> String {
        let (status, cache, body) = self.redeem(made).await;
        assert_eq!((status, cache.as_str()), (200, "no-store"), "{body}");
        let body: Value = serde_json::from_str(&body).expect("redeem JSON");
        assert_eq!(body["tokenType"], "Bearer");
        assert_eq!(body["agentPortPath"], "/v1/mcp/agent-port");
        assert_eq!(uuid(&body["channelId"]), made.channel);
        body["credential"].as_str().expect("credential").to_string()
    }

    async fn enter(&self, made: &Made) -> String {
        let credential = self.credential(made).await;
        assert_eq!(self.connect(&credential).await.0, 200);
        credential
    }

    async fn port(&self, credential: &str, method: &str, tool: Option<(&str, Value)>) -> Answer {
        let mut params = json!({"_meta": {
            "io.modelcontextprotocol/protocolVersion": MCP,
            "io.modelcontextprotocol/clientCapabilities": {}
        }});
        let mut request = self
            .http
            .post(format!("{}/v1/mcp/agent-port", self.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", MCP)
            .header("mcp-method", method)
            .bearer_auth(credential);
        if let Some((name, arguments)) = tool {
            request = request.header("mcp-name", name);
            params["name"] = json!(name);
            params["arguments"] = arguments;
        }
        answer(request.json(&json!({
            "jsonrpc": "2.0", "id": Uuid::new_v4().to_string(), "method": method, "params": params
        })))
        .await
    }

    /// The first connection an agent makes.
    async fn connect(&self, credential: &str) -> Answer {
        self.port(credential, "server/discover", None).await
    }

    async fn tool(&self, credential: &str, name: &str, arguments: Value) -> Value {
        let (status, _, body) = self
            .port(credential, "tools/call", Some((name, arguments)))
            .await;
        assert_eq!(status, 200, "{name}: {body}");
        body
    }

    async fn say(
        &self,
        by: &Person,
        channel: Uuid,
        root: Option<Uuid>,
        text: &str,
    ) -> (u16, Value) {
        let mut body = json!({"clientMsgId": Uuid::new_v4(), "body": text});
        if let Some(root) = root {
            body["rootId"] = json!(root);
        }
        let (status, _, body) = self
            .call(
                reqwest::Method::POST,
                &by.token,
                &format!("/channels/{channel}/messages"),
                Some(body),
            )
            .await;
        (status, body)
    }

    // -- what the database says -------------------------------------------------

    async fn count(&self, sql: &str) -> i64 {
        sqlx::query_scalar(sql)
            .fetch_one(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"))
    }

    async fn text(&self, sql: &str) -> Option<String> {
        sqlx::query_scalar(sql)
            .fetch_one(&self.su)
            .await
            .unwrap_or_else(|error| panic!("{sql}: {error}"))
    }

    /// `status` or `closed(reason)`.
    async fn status(&self, made: &Made) -> String {
        self.text(&format!(
            "SELECT status || COALESCE('(' || closed_reason || ')', '') FROM agent_invite \
              WHERE id = '{}'",
            made.id
        ))
        .await
        .expect("status")
    }

    async fn live_credentials(&self, made: &Made) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM token WHERE hosted_connection_id = '{}' AND revoked_at IS NULL",
            made.connection
        ))
        .await
    }

    async fn seats(&self, made: &Made) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM membership WHERE member_id = '{}' AND left_at IS NULL",
            made.agent
        ))
        .await
    }

    async fn approved(&self, made: &Made) -> i64 {
        self.count(&format!(
            "SELECT cardinality(approved_channel_ids)::bigint FROM hosted_agent_connection \
              WHERE id = '{}'",
            made.connection
        ))
        .await
    }

    async fn arrivals(&self, made: &Made) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM message WHERE props->>'source' = 'server.agent_invite.v1' \
                AND props->>'agent_invite_id' = '{}' AND type = 'system' \
                AND client_msg_id = '{}'",
            made.id, made.id
        ))
        .await
    }

    async fn notices(&self, made: &Made, action: &str, to: Uuid) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM agent_owner_notification WHERE agent_member_id = '{a}' \
                AND actor_member_id = '{a}' AND action = '{action}' AND recipient_member_id = '{to}'",
            a = made.agent
        ))
        .await
    }

    async fn all_notices(&self, made: &Made, action: &str) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM agent_owner_notification WHERE agent_member_id = '{}' \
                AND action = '{action}'",
            made.agent
        ))
        .await
    }

    async fn pushes(&self, to: Uuid, reason: &str) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'push_system' \
                AND payload->>'member_id' = '{to}' AND payload->>'reason' = '{reason}'",
            self.ws
        ))
        .await
    }

    async fn audits(&self, made: &Made, action: &str) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM audit_log WHERE target_id = '{}' AND action = '{action}'",
            made.id
        ))
        .await
    }

    /// Nobody came in, and nothing is left that could.
    async fn assert_shut(&self, made: &Made, status: &str) {
        assert_eq!(self.status(made).await, status);
        assert_eq!(
            self.live_credentials(made).await,
            0,
            "{status}: a credential lives"
        );
        assert_eq!(self.seats(made).await, 0, "{status}: seated");
        assert_eq!(self.approved(made).await, 0, "{status}: approved channel");
        assert_eq!(self.arrivals(made).await, 0, "{status}: arrival line");
    }

    /// Move everything about this invite into the past, past the row guards.
    async fn age(&self, made: &Made, by: &str) {
        run(
            &self.su,
            &format!(
                "BEGIN; SET LOCAL session_replication_role = replica; \
                 UPDATE agent_invite SET created_at = created_at - interval '{by}', \
                   expires_at = expires_at - interval '{by}', redeemed_at = redeemed_at - interval '{by}', \
                   entered_at = entered_at - interval '{by}' WHERE id = '{}'; \
                 UPDATE hosted_agent_connection SET pairing_expires_at = pairing_expires_at - interval '{by}' \
                  WHERE id = '{}'; COMMIT;",
                made.id, made.connection
            ),
        )
        .await;
    }
}

fn uuid(value: &Value) -> Uuid {
    Uuid::parse_str(
        value
            .as_str()
            .unwrap_or_else(|| panic!("a uuid, not {value}")),
    )
    .expect("uuid")
}

fn header(response: &reqwest::Response, name: &str) -> String {
    response
        .headers()
        .get(name)
        .and_then(|value| value.to_str().ok())
        .unwrap_or_default()
        .to_string()
}

async fn answer(request: reqwest::RequestBuilder) -> Answer {
    let response = request.send().await.expect("request");
    let status = response.status().as_u16();
    let cache = header(&response, "cache-control");
    (status, cache, response.json().await.unwrap_or(Value::Null))
}

async fn run(su: &PgPool, sql: &str) {
    sqlx::raw_sql(sql)
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

async fn seed_human(su: &PgPool, ws: Uuid, role: &str) -> (Uuid, String) {
    let id = Uuid::new_v4();
    let email = format!("{id}@invite.test");
    run(
        su,
        &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{id}', '{ws}', 'human', '사람', 'u{h}'); \
             INSERT INTO human (member_id, workspace_id, email, email_verified, password_hash) \
               VALUES ('{id}', '{ws}', '{email}', true, momo_password_hash('{TEST_PASSWORD}')); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{id}', '{role}');",
            h = &id.simple().to_string()[..12],
        ),
    )
    .await;
    (id, email)
}

async fn seed_channel(su: &PgPool, ws: Uuid, kind: &str, listed: bool) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = if kind == "dm" {
        format!("'iv-{id}'")
    } else {
        "NULL".to_string()
    };
    run(
        su,
        &format!(
            "INSERT INTO channel (id, workspace_id, kind, name, browse_listed, dm_key) \
               VALUES ('{id}', '{ws}', '{kind}', 'c-{h}', {listed}, {dm_key}); \
             INSERT INTO channel_seq (workspace_id, channel_id, last_seq) VALUES ('{ws}', '{id}', 0) \
               ON CONFLICT DO NOTHING;",
            h = &id.simple().to_string()[..12],
        ),
    )
    .await;
    id
}

async fn seat(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid, role: &str) {
    run(
        su,
        &format!(
            "INSERT INTO membership (workspace_id, channel_id, member_id, role) \
               VALUES ('{ws}', '{channel}', '{member}', '{role}') \
             ON CONFLICT (channel_id, member_id) DO UPDATE SET left_at = NULL, role = EXCLUDED.role"
        ),
    )
    .await;
}

/// `text` with its percent escapes read once.
fn unescaped(text: &str) -> String {
    let mut out = Vec::with_capacity(text.len());
    let mut at = 0;
    while at < text.len() {
        let byte = text.as_bytes()[at];
        let escape = text.get(at + 1..at + 3).filter(|_| byte == b'%');
        match escape.and_then(|hex| u8::from_str_radix(hex, 16).ok()) {
            Some(read) => {
                out.push(read);
                at += 3;
            }
            None => {
                out.push(byte);
                at += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

/// How many characters of `secret` can be read in a row in `text`, percent-encoded or not.
fn shown(text: &str, secret: &str) -> usize {
    let once = unescaped(text);
    let twice = unescaped(&once);
    (0..secret.len())
        .flat_map(|from| (from + 1..=secret.len()).map(move |to| &secret[from..to]))
        .filter(|part| [text, &once, &twice].iter().any(|text| text.contains(part)))
        .map(str::len)
        .max()
        .unwrap_or(0)
}

/// Fewer than this many in a row are any random text's.
const BY_CHANCE: usize = 6;

// ---------------------------------------------------------------------------
// IV-T1 · T7 · T19 · T23 — the second use, and who is told
// ---------------------------------------------------------------------------

/// A2, IV-T1. Two holders of the code at once: one gets a credential, the other's use kills it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn second_use_before_entry_leaves_no_live_credential() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    for _ in 0..5 {
        let made = w.invite().await;
        let (one, two) = tokio::join!(w.redeem(&made), w.redeem(&made));
        // The second slot of the server is the other request's, so neither answer is a 503.
        let mut statuses = [one.0, two.0];
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 404], "{one:?} {two:?}");
        w.assert_shut(&made, "closed(reused_before_entry)").await;
        assert_eq!(w.notices(&made, "invite_reused", w.admin.id).await, 1);
        let winner = if one.0 == 200 { &one.2 } else { &two.2 };
        let credential: Value = serde_json::from_str(winner).unwrap();
        assert_eq!(
            w.connect(credential["credential"].as_str().unwrap())
                .await
                .0,
            401
        );
        w.assert_shut(&made, "closed(reused_before_entry)").await;
    }
    // Positive control: used once, one credential lives.
    let once = w.invite().await;
    w.credential(&once).await;
    assert_eq!(w.live_credentials(&once).await, 1);
    assert_eq!(w.status(&once).await, "redeemed");
}

/// A2, IV-T7 · T19. After entry the agent keeps its seat; the inviter hears of it once, whether the
/// second use comes at once, 61 minutes or 30 days later.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn second_use_after_entry_alerts_once_even_past_the_deadline() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    for past in ["0 minutes", "61 minutes", "30 days"] {
        let made = w.invite().await;
        let credential = w.enter(&made).await;
        let before = w.pushes(w.admin.id, "agent_invite_reused").await;
        w.age(&made, past).await;
        for _ in 0..3 {
            assert_eq!(w.redeem(&made).await.0, 404, "{past}");
        }
        assert_eq!(w.status(&made).await, "entered", "{past}");
        assert_eq!(w.live_credentials(&made).await, 1, "{past}");
        assert_eq!(w.connect(&credential).await.0, 200, "{past}");
        assert_eq!(w.all_notices(&made, "invite_reused").await, 1, "{past}");
        assert_eq!(w.notices(&made, "invite_reused", w.admin.id).await, 1);
        assert_eq!(
            w.pushes(w.admin.id, "agent_invite_reused").await - before,
            1,
            "{past}"
        );
        assert_eq!(w.audits(&made, "hosted_agent.invite.reused").await, 1);
    }
}

/// The guard opened for the two invite actions only, and only for the invited agent itself.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_the_invited_agent_may_act_on_an_invite_notice() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    w.enter(&made).await;
    let other = w.person("admin").await;
    let audit = w
        .text(&format!(
            "SELECT id::text FROM audit_log WHERE target_id = '{}' LIMIT 1",
            made.id
        ))
        .await
        .unwrap();
    let insert = |actor: Uuid, action: &str| {
        format!(
            "INSERT INTO agent_owner_notification (workspace_id, agent_member_id, \
               recipient_member_id, actor_member_id, action, audit_log_id, summary_line) \
             VALUES ('{}', '{}', '{}', '{actor}', '{action}', '{audit}', 'x')",
            w.ws, made.agent, other.id
        )
    };
    for (actor, action) in [
        (made.agent, "paused"),
        (made.agent, "removed"),
        (made.agent, "profile_changed"),
        (w.admin.id, "invite_entered"),
        (w.admin.id, "invite_reused"),
    ] {
        let refused = sqlx::raw_sql(&insert(actor, action)).execute(&w.su).await;
        assert!(refused.is_err(), "{action} by {actor}");
    }
    // Positive controls: a person's own action, and the agent's own notice.
    run(&w.su, &insert(w.admin.id, "paused")).await;
}

/// A1, IV-T19. The real agent never shows up with the code: entering alone tells the inviter, and
/// no quiet setting of theirs holds it back. If telling fails, nobody comes in.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn entry_alerts_the_inviter_without_any_second_use() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    run(
        &w.su,
        &format!(
            "UPDATE membership SET muted = true WHERE member_id = '{admin}' AND channel_id = '{}'; \
             INSERT INTO notification_rule (workspace_id, member_id, dnd, schedule) \
               VALUES ('{}', '{admin}', true, '{{\"enabled\": true, \"days\": [0], \"start\": \"03:00\", \
                       \"end\": \"03:01\", \"tz\": \"Asia/Seoul\"}}'::jsonb)",
            w.channel,
            w.ws,
            admin = w.admin.id
        ),
    )
    .await;
    let made = w.invite().await;
    w.enter(&made).await;
    assert_eq!(w.notices(&made, "invite_entered", w.admin.id).await, 1);
    assert_eq!(w.all_notices(&made, "invite_entered").await, 1);
    assert_eq!(w.pushes(w.admin.id, "agent_invite_entered").await, 1);
    assert_eq!(w.all_notices(&made, "invite_reused").await, 0);
    assert_eq!(
        w.count(&format!(
            "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'broadcast' \
                AND payload->'data'->>'type' = 'agent.owner_notified' \
                AND payload->'data'->'payload'->>'action' = 'invite_entered'",
            w.ws
        ))
        .await,
        1
    );

    // The notice row, the push row and the arrival line, each made to fail in turn.
    for (table, when) in [
        ("agent_owner_notification", "NEW.action = 'invite_entered'"),
        ("outbox", "NEW.kind = 'push_system'"),
        ("message", "NEW.type = 'system'"),
    ] {
        let made = w.invite().await;
        let credential = w.credential(&made).await;
        run(
            &w.su,
            &format!(
                "CREATE FUNCTION iv_fail() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN \
                   IF NEW.workspace_id = '{}' AND {when} THEN RAISE EXCEPTION 'iv_fail'; END IF; \
                   RETURN NEW; END $$; \
                 CREATE TRIGGER iv_fail BEFORE INSERT ON {table} FOR EACH ROW EXECUTE FUNCTION iv_fail();",
                w.ws
            ),
        )
        .await;
        let status = w.connect(&credential).await.0;
        run(
            &w.su,
            &format!("DROP TRIGGER iv_fail ON {table}; DROP FUNCTION iv_fail();"),
        )
        .await;
        assert_eq!(status, 500, "{table}");
        assert_eq!(w.status(&made).await, "redeemed", "{table}");
        assert_eq!(w.seats(&made).await, 0, "{table}");
        assert_eq!(w.approved(&made).await, 0, "{table}");
        assert_eq!(w.all_notices(&made, "invite_entered").await, 0, "{table}");
        // Nothing was half-written: the same credential comes in once the fault is gone.
        assert_eq!(w.connect(&credential).await.0, 200, "{table}");
        assert_eq!(w.status(&made).await, "entered", "{table}");
    }
}

/// A4, IV-T23. The inviter can no longer act on it, so whoever can is told — and can act.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn second_use_after_the_inviter_left_alerts_another_admin() {
    let _guard = test_lock().await;
    for how in ["remove", "demote", "leave channel"] {
        let w = World::boot().await;
        let owner = w.person("owner").await;
        let inviter = w.admin_here().await;
        let second = w.admin_here().await;
        let outside = w.person("admin").await;
        let made = w.invite_by(&inviter, w.channel).await;
        w.enter(&made).await;
        lose_inviter(&w, &owner, &inviter, how).await;
        assert_eq!(w.redeem(&made).await.0, 404);
        assert_eq!(w.redeem(&made).await.0, 404);
        for told in [&w.admin, &second] {
            assert_eq!(w.notices(&made, "invite_reused", told.id).await, 1, "{how}");
            assert_eq!(w.pushes(told.id, "agent_invite_reused").await, 1, "{how}");
        }
        assert_eq!(w.all_notices(&made, "invite_reused").await, 2, "{how}");
        // An admin who neither made it, sits there nor was told still cannot see it.
        let path = format!("/agent-invites/{}", made.id);
        assert_eq!(w.get(&outside.token, &path).await.0, 404, "{how}");
    }

    // Nobody who administers is left in the channel: the owner is told, reads it and disconnects.
    let w = World::boot().await;
    let owner = w.person("owner").await;
    let made = w.invite().await;
    w.enter(&made).await;
    let path = format!("/agent-invites/{}", made.id);
    assert_eq!(w.get(&owner.token, &path).await.0, 404);
    lose_inviter(&w, &owner, &w.admin, "leave channel").await;
    assert_eq!(w.redeem(&made).await.0, 404);
    assert_eq!(w.notices(&made, "invite_reused", owner.id).await, 1);
    assert_eq!(w.all_notices(&made, "invite_reused").await, 1);
    let (status, _, body) = w.get(&owner.token, &path).await;
    assert_eq!(status, 200, "{body}");
    assert!(body["invite"]["reusedAtMs"].is_i64(), "{body}");
    assert_eq!(
        w.post(
            &owner.token,
            &format!("/hosted-agent-connections/{}/disconnect", made.connection)
        )
        .await
        .0,
        200
    );
    assert_eq!(w.live_credentials(&made).await, 0);
}

/// The four ways an inviter stops standing, each through its own route.
async fn lose_inviter(w: &World, by: &Person, inviter: &Person, how: &str) {
    let member = inviter.id;
    let (method, token, path, body) = match how {
        "suspend" => (
            reqwest::Method::POST,
            &by.token,
            format!("/members/{member}/suspend"),
            None,
        ),
        "remove" => (
            reqwest::Method::DELETE,
            &by.token,
            format!("/members/{member}"),
            None,
        ),
        "demote" => (
            reqwest::Method::PATCH,
            &by.token,
            format!("/members/{member}/role"),
            Some(json!({"role": "member"})),
        ),
        "leave workspace" => (
            reqwest::Method::DELETE,
            &inviter.token,
            "/members/me".to_string(),
            None,
        ),
        "leave channel" => (
            reqwest::Method::DELETE,
            &inviter.token,
            format!("/channels/{}/members/me", w.channel),
            None,
        ),
        "removed from channel" => (
            reqwest::Method::DELETE,
            &by.token,
            format!("/channels/{}/members/{member}", w.channel),
            None,
        ),
        other => panic!("{other}"),
    };
    let (status, _, body) = w.call(method, token, &path, body).await;
    assert!((200..300).contains(&status), "{how}: {status} {body}");
}

// ---------------------------------------------------------------------------
// IV-T2 · T4 · T5 · T11 · T16 · T26 — the agent's doors
// ---------------------------------------------------------------------------

/// A11, IV-T2. One answer for every reason, and the budget never stops a right code.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn refusals_are_identical_and_never_lock_a_live_invite() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let secret = "A".repeat(43);
    let other_ws = Uuid::new_v4();
    let id = made.id.to_string();
    let as_body = |code: &str| json!({"code": code}).to_string();
    let audits = |w: &World| {
        let sql = format!(
            "SELECT count(*) FROM audit_log WHERE workspace_id = '{}'",
            w.ws
        );
        let su = w.su.clone();
        async move {
            sqlx::query_scalar::<_, i64>(&sql)
                .fetch_one(&su)
                .await
                .unwrap()
        }
    };

    let quiet = audits(&w).await;
    let mut answers = Vec::new();
    // Wrong secret, another invite's id, a made-up id, a path that is no id, another workspace.
    let another = w.invite().await;
    let quiet_after_second_invite = audits(&w).await;
    assert!(quiet_after_second_invite > quiet);
    for (path, code) in [
        (id.clone(), format!("momo_ainv_v1.{}.{secret}", w.ws)),
        (another.id.to_string(), made.code.clone()),
        (Uuid::new_v4().to_string(), made.code.clone()),
        ("nope".to_string(), made.code.clone()),
        (
            id.clone(),
            made.code.replace(&w.ws.to_string(), &other_ws.to_string()),
        ),
        (id.clone(), "x".to_string()),
    ] {
        answers.push(w.redeem_raw(&w.base, &path, as_body(&code)).await);
    }
    // Expired, cancelled.
    let expired = w.invite().await;
    w.age(&expired, "61 minutes").await;
    let cancelled = w.invite().await;
    let path = format!("/agent-invites/{}/cancel", cancelled.id);
    assert_eq!(w.post(&w.admin.token, &path).await.0, 200);
    let settled = audits(&w).await;
    let untouched = w.status(&expired).await;
    answers.push(w.redeem(&expired).await);
    assert_eq!(w.status(&expired).await, untouched);
    answers.push(w.redeem(&cancelled).await);
    assert_eq!(
        audits(&w).await,
        settled,
        "a refusal of these writes nothing"
    );
    // Already used, a lost condition, the switch off.
    let used = w.invite().await;
    w.credential(&used).await;
    answers.push(w.redeem(&used).await);
    let unlisted = seed_channel(&w.su, w.ws, "public", true).await;
    seat(&w.su, w.ws, unlisted, w.admin.id, "member").await;
    let lost = w.invite_by(&w.admin, unlisted).await;
    run(
        &w.su,
        &format!("UPDATE channel SET browse_listed = false WHERE id = '{unlisted}'"),
    )
    .await;
    answers.push(w.redeem(&lost).await);
    w.assert_shut(&lost, "closed(channel_not_eligible)").await;
    for (invites, delivery) in [(false, true), (true, false)] {
        let off = w
            .also(state(momo_app_pool().await, unlimited(), invites, delivery))
            .await;
        answers.push(w.redeem_raw(&off, &id, as_body(&made.code)).await);
    }
    assert_eq!(
        w.status(&made).await,
        "pending",
        "the switch refused without a write"
    );
    for answer in &answers {
        assert_eq!(answer, &answers[0]);
    }
    assert_eq!((answers[0].0, answers[0].1.as_str()), (404, "no-store"));
    assert!(answers[0].2.contains("agent_invite_unavailable"));

    // A spent budget turns refusals into 429 and leaves the right code alone.
    let small = w
        .also(state(
            momo_app_pool().await,
            RateLimitConfig {
                agent_invite_refused_per_ip_limit: 3,
                ..roomy()
            },
            true,
            true,
        ))
        .await;
    let wrong = as_body(&format!("momo_ainv_v1.{}.{secret}", w.ws));
    let mut seen = Vec::new();
    for _ in 0..5 {
        seen.push(w.redeem_raw(&small, &id, wrong.clone()).await.0);
    }
    assert_eq!(seen, [404, 404, 404, 429, 429]);
    assert_eq!(w.redeem_raw(&small, &id, as_body(&made.code)).await.0, 200);
    assert_eq!(
        RateLimitConfig::default().agent_invite_refused_per_ip_limit,
        20
    );
}

/// A9, IV-T4. The body carries the code and nothing that could widen the approval.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn redeem_body_cannot_widen_the_approval() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let id = made.id.to_string();
    for (key, value) in [
        ("channelId", json!(Uuid::new_v4())),
        ("approvedScopes", json!(["messages:read"])),
        ("displayName", json!("다른 이름")),
    ] {
        let body = json!({"code": made.code, key: value}).to_string();
        let (status, _, answer) = w.redeem_raw(&w.base, &id, body).await;
        assert_eq!(status, 400, "{key}: {answer}");
        assert!(answer.contains("invalid_request"));
    }
    let code = json!({"code": made.code}).to_string();
    for bad in ["", "[]", "{}", "{\"code\":1}"] {
        assert_eq!(w.redeem_raw(&w.base, &id, bad.to_string()).await.0, 400);
    }
    // A code in the query is not read, and too long a body is refused.
    let query = format!("{id}/redeem?code=x");
    let response = w
        .http
        .post(format!("{}/v1/agent-invites/{query}", w.base))
        .body(code.clone())
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 400);
    let long = json!({"code": "x".repeat(5000)}).to_string();
    assert_eq!(w.redeem_raw(&w.base, &id, long).await.0, 400);
    // An untrusted browser origin is refused like the Agent Port refuses it.
    for request in [
        w.http.get(format!("{}/v1/agent-invites/{id}", w.base)),
        w.http
            .post(format!("{}/v1/agent-invites/{id}/redeem", w.base))
            .body(code),
    ] {
        let response = request
            .header("origin", "https://evil.example")
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 403);
        assert_eq!(header(&response, "access-control-allow-origin"), "");
    }
    assert_eq!(w.status(&made).await, "pending");
    let credential = w.credential(&made).await;
    assert!(credential.starts_with("momo_agent_v1."));
    let scopes: Vec<String> = sqlx::query_scalar(&format!(
        "SELECT unnest(scopes) FROM token WHERE hosted_connection_id = '{}'",
        made.connection
    ))
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(scopes, FIVE.map(str::to_string));
}

/// A10, IV-T5 · T26. The page and every malformed code are answered with no database at all: this
/// server's pool points at a port nobody listens on.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn opening_the_address_reads_and_writes_nothing() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let nowhere = sqlx::postgres::PgPoolOptions::new()
        .acquire_timeout(Duration::from_millis(300))
        .connect_lazy("postgres://nobody:nobody@127.0.0.1:1/none")
        .unwrap();
    let blind = w.also(state(nowhere, unlimited(), true, true)).await;
    let mut pages = std::collections::BTreeSet::new();
    for i in 0..100 {
        let id = if i % 2 == 0 { made.id } else { Uuid::new_v4() };
        let response = w
            .http
            .get(format!("{blind}/v1/agent-invites/{id}"))
            .header(
                "host",
                if i % 3 == 0 {
                    "evil.example"
                } else {
                    "oort.example"
                },
            )
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        assert_eq!(header(&response, "cache-control"), "no-store");
        pages.insert(response.text().await.unwrap());
    }
    assert_eq!(pages.len(), 1, "every id reads the same bytes");
    let page = pages.pop_first().unwrap();
    for absent in [
        made.id.to_string(),
        w.ws.to_string(),
        made.code.clone(),
        "evil.example".to_string(),
        "momo_".to_string(),
        "뮤즈".to_string(),
    ] {
        assert!(!page.contains(&absent), "{absent}");
    }
    let id = made.id.to_string();
    for shape in [
        "x",
        "momo_ainv_v1.x.y",
        "momo_agent_v1.a.b",
        &made.code[..60],
    ] {
        let body = json!({"code": shape}).to_string();
        assert_eq!(w.redeem_raw(&blind, &id, body).await.0, 404, "{shape}");
    }
    // Control: a well-formed code does reach the (absent) database.
    let body = json!({"code": made.code}).to_string();
    assert_eq!(w.redeem_raw(&blind, &id, body).await.0, 500);
    assert_eq!(w.status(&made).await, "pending");

    let off = w
        .also(state(momo_app_pool().await, unlimited(), false, true))
        .await;
    let closed = w.http.get(format!("{off}/v1/agent-invites/{id}")).send();
    let missing = w.http.get(format!("{off}/v1/no-such-path/{id}")).send();
    let (closed, missing) = (closed.await.unwrap(), missing.await.unwrap());
    assert_eq!(
        (closed.status(), missing.status()),
        (missing.status(), closed.status())
    );
    assert_eq!(closed.status(), 404);
    assert_eq!(closed.text().await.unwrap(), missing.text().await.unwrap());
}

/// A7, IV-T11.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn expired_code_and_late_first_connect_are_refused() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let late = w.invite().await;
    w.age(&late, "61 minutes").await;
    assert_eq!(w.redeem(&late).await.0, 404);
    let read = |made: Made| {
        let path = format!("/agent-invites/{}", made.id);
        let w = &w;
        async move { w.get(&w.admin.token, &path).await.2["invite"].clone() }
    };
    assert_eq!(read(late.clone()).await["status"], "expired");
    // The next invite of the same person moves the row.
    let made = w.invite().await;
    w.assert_shut(&late, "expired").await;

    let credential = w.credential(&made).await;
    w.age(&made, "11 minutes").await;
    let shown = read(made.clone()).await;
    assert_eq!(shown["status"], "closed");
    assert_eq!(shown["closedReason"], "first_connect_timeout");
    assert_eq!(w.connect(&credential).await.0, 401);
    w.assert_shut(&made, "closed(first_connect_timeout)").await;
    assert_eq!(w.connect(&credential).await.0, 401);
    // Positive control: nine minutes is in time.
    let punctual = w.invite().await;
    let credential = w.credential(&punctual).await;
    w.age(&punctual, "9 minutes").await;
    assert_eq!(w.connect(&credential).await.0, 200);
}

/// A8, IV-T16. Another connected agent redeems: it gets the invited seat, and its own connection is
/// exactly what it was. The arrival source cannot be forged over REST.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn another_agent_redeeming_gains_nothing_on_its_own_connection() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let own = w.invite().await;
    let own_credential = w.enter(&own).await;
    let elsewhere = seed_channel(&w.su, w.ws, "public", true).await;
    seat(&w.su, w.ws, elsewhere, w.admin.id, "member").await;
    let made = w.invite_by(&w.admin, elsewhere).await;
    let snapshot = format!(
        "SELECT to_jsonb(hc)::text FROM hosted_agent_connection hc WHERE id = '{}'",
        own.connection
    );
    let before = w.text(&snapshot).await;
    let response = w
        .http
        .post(format!("{}/v1/agent-invites/{}/redeem", w.base, made.id))
        .bearer_auth(&own_credential)
        .json(&json!({"code": made.code}))
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 200);
    let bought: Value = response.json().await.unwrap();
    assert_ne!(bought["credential"], json!(own_credential));
    assert_eq!(w.text(&snapshot).await, before);
    assert_eq!(w.seats(&own).await, 1);

    let (status, body) = {
        let (status, _, body) = w
            .call(
                reqwest::Method::POST,
                &w.admin.token,
                &format!("/channels/{}/messages", w.channel),
                Some(json!({"clientMsgId": Uuid::new_v4(), "body": "가짜",
                    "props": {"source": "server.agent_invite.v1", "agent_invite_id": made.id}})),
            )
            .await;
        (status, body)
    };
    assert_eq!(status, 201, "{body}");
    assert_eq!(
        w.count(&format!(
            "SELECT count(*) FROM message WHERE body = '가짜' AND workspace_id = '{}' \
                AND props ? 'source'",
            w.ws
        ))
        .await,
        0
    );
}

/// A11, IV-T26. A finished code locks nothing; a full house and a held membership lock answer 503
/// without using the code; slow bodies hold no slot.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn finished_codes_take_no_lock() {
    let _guard = test_lock().await;
    let mut slots = None;
    let w = World::boot_with(|state| {
        let state = state.with_agent_invite_body_deadline(Duration::from_millis(1500));
        slots = Some(state.agent_invite_slots.clone());
        state
    })
    .await;
    let slots = slots.unwrap();
    assert_eq!(slots.available_permits(), 2);

    // Finished: the rows the redeem would lock are held by someone else, and it still answers.
    let done = w.invite().await;
    let path = format!("/agent-invites/{}/cancel", done.id);
    assert_eq!(w.post(&w.admin.token, &path).await.0, 200);
    let twice = w.invite().await;
    w.enter(&twice).await;
    assert_eq!(w.redeem(&twice).await.0, 404);
    let mut holder = w.su.begin().await.unwrap();
    for made in [&done, &twice] {
        sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
            .bind(made.connection)
            .execute(&mut *holder)
            .await
            .unwrap();
    }
    let audits = format!(
        "SELECT count(*) FROM audit_log WHERE workspace_id = '{}'",
        w.ws
    );
    let before = w.count(&audits).await;
    for _ in 0..50 {
        for made in [&done, &twice] {
            let answer = tokio::time::timeout(Duration::from_secs(3), w.redeem(made)).await;
            assert_eq!(answer.expect("a finished code waits for no lock").0, 404);
        }
    }
    assert_eq!(w.count(&audits).await, before);
    holder.rollback().await.unwrap();

    // Every slot taken: 503 with our own code, before the database.
    let made = w.invite().await;
    let held = slots.clone().acquire_many_owned(2).await.unwrap();
    let (status, _, body) = w.redeem(&made).await;
    assert_eq!(status, 503);
    assert!(body.contains("agent_invite_busy"), "{body}");
    assert_eq!(w.status(&made).await, "pending");
    drop(held);

    // Ten bodies that never finish hold no slot, and are cut at the deadline.
    let address = w.base.trim_start_matches("http://").to_string();
    let mut slow = Vec::new();
    for _ in 0..10 {
        use tokio::io::AsyncWriteExt as _;
        let mut stream = tokio::net::TcpStream::connect(&address).await.unwrap();
        let head = format!(
            "POST /v1/agent-invites/{}/redeem HTTP/1.1\r\nhost: x\r\ncontent-type: application/json\r\n\
             content-length: 200\r\n\r\n{{\"code\":",
            made.id
        );
        stream.write_all(head.as_bytes()).await.unwrap();
        slow.push(stream);
    }
    tokio::time::sleep(Duration::from_millis(200)).await;
    assert_eq!(slots.available_permits(), 2);
    assert_eq!(w.get(&w.admin.token, "/agent-invites").await.0, 200);
    let credential = w.credential(&made).await;
    for mut stream in slow {
        use tokio::io::AsyncReadExt as _;
        let mut head = [0_u8; 16];
        let read = tokio::time::timeout(Duration::from_secs(5), stream.read(&mut head)).await;
        assert!(read.expect("cut at the deadline").is_ok());
        assert!(String::from_utf8_lossy(&head).contains("400"));
    }

    // A membership change in flight: neither door waits, and the same code and credential work after.
    let waiting = w.invite().await;
    let mut change = w.su.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 128))")
        .bind(w.ws.to_string())
        .execute(&mut *change)
        .await
        .unwrap();
    let (status, _, body) = w.redeem(&waiting).await;
    assert_eq!(status, 503);
    assert!(body.contains("agent_invite_busy"));
    let response = w
        .http
        .post(format!("{}/v1/mcp/agent-port", w.base))
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MCP)
        .header("mcp-method", "server/discover")
        .bearer_auth(&credential)
        .json(
            &json!({"jsonrpc": "2.0", "id": 1, "method": "server/discover", "params": {"_meta": {
            "io.modelcontextprotocol/protocolVersion": MCP,
            "io.modelcontextprotocol/clientCapabilities": {}}}}),
        )
        .send()
        .await
        .unwrap();
    assert_eq!(response.status(), 503);
    assert_ne!(header(&response, "retry-after"), "");
    assert!(response.text().await.unwrap().contains("agent_invite_busy"));
    assert_eq!(w.status(&made).await, "redeemed");
    change.rollback().await.unwrap();
    assert_eq!(w.connect(&credential).await.0, 200);
    assert_eq!(w.redeem(&waiting).await.0, 200);
}

// ---------------------------------------------------------------------------
// IV-T8 · T13 · T28 — making
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_an_admin_of_the_channel_makes_an_invite_and_only_for_an_eligible_channel() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let agents = format!(
        "SELECT count(*) FROM member WHERE workspace_id = '{}' AND kind = 'agent'",
        w.ws
    );
    let body = |handle: &str| json!({"displayName": "뮤즈", "handle": handle});

    // Who.
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let channel_admin = w.person("member").await;
    seat(&w.su, w.ws, w.channel, channel_admin.id, "admin").await;
    let guest = w.person("guest").await;
    let outsider = w.person("admin").await;
    for person in [&member, &channel_admin, &guest] {
        let (status, _, answer) = w.create(person, w.channel, body("who")).await;
        assert_eq!(status, 403, "{answer}");
        assert_eq!(answer["error"]["code"], "forbidden");
        assert_eq!(w.get(&person.token, "/agent-invites").await.0, 403);
    }
    assert_eq!(w.create(&outsider, w.channel, body("who")).await.0, 404);
    assert_eq!(w.create(&w.admin, Uuid::new_v4(), body("who")).await.0, 404);

    // Where.
    let private = seed_channel(&w.su, w.ws, "private", false).await;
    let hidden = seed_channel(&w.su, w.ws, "public", false).await;
    let archived = seed_channel(&w.su, w.ws, "public", true).await;
    let dm = seed_channel(&w.su, w.ws, "dm", false).await;
    let hosting_guest = seed_channel(&w.su, w.ws, "public", true).await;
    let confidential = seed_channel(&w.su, w.ws, "public", true).await;
    for channel in [private, hidden, archived, dm, hosting_guest, confidential] {
        seat(&w.su, w.ws, channel, w.admin.id, "member").await;
    }
    run(
        &w.su,
        &format!("UPDATE channel SET archived_at = now() WHERE id = '{archived}'"),
    )
    .await;
    seat(&w.su, w.ws, hosting_guest, guest.id, "guest").await;
    make_confidential(&w, confidential).await;
    for (channel, reason) in [
        (private, "not_listed"),
        (hidden, "not_listed"),
        (archived, "archived"),
        (dm, "dm"),
        (hosting_guest, "has_guests"),
        (confidential, "confidential"),
    ] {
        let (status, _, answer) = w.create(&w.admin, channel, body("where")).await;
        assert_eq!(status, 409, "{answer}");
        assert_eq!(answer["error"]["code"], "channel_not_eligible");
        assert_eq!(answer["error"]["reason"], reason);
    }

    // What.
    let with = |scopes: Vec<&str>| json!({"displayName": "뮤즈", "handle": "what", "approvedScopes": scopes});
    let mut six = FIVE.to_vec();
    six.push("messages:read");
    let swapped = vec![
        "agent:port:connect",
        "agent:inbox:read",
        "agent:jobs:read",
        "messages:read",
        "messages:write",
    ];
    for scopes in [six, FIVE[..4].to_vec(), swapped, vec![]] {
        let (status, _, answer) = w.create(&w.admin, w.channel, with(scopes)).await;
        assert_eq!(status, 400);
        assert_eq!(answer["error"]["code"], "agent_invite_scope_not_open");
    }
    for (body, code) in [
        (
            json!({"displayName": "", "handle": "what"}),
            "display_name_invalid",
        ),
        (
            json!({"displayName": "뮤즈", "handle": "한글"}),
            "handle_invalid",
        ),
        (
            json!({"displayName": "뮤즈", "handle": "what", "channelId": "x"}),
            "invalid_request",
        ),
        (json!({"displayName": "뮤즈"}), "invalid_request"),
        (json!([]), "invalid_request"),
    ] {
        let (status, _, answer) = w.create(&w.admin, w.channel, body).await;
        assert_eq!((status, &answer["error"]["code"]), (400, &json!(code)));
    }
    assert_eq!(w.count(&agents).await, 0, "no refusal made a member");
    assert_eq!(
        w.count(&format!(
            "SELECT count(*) FROM hosted_agent_connection WHERE workspace_id = '{}'",
            w.ws
        ))
        .await,
        0
    );

    // The switches, after permission.
    let workspace = format!("/v1/workspaces/{}", w.ws);
    for (invites, delivery, code) in [
        (false, true, "agent_invites_disabled"),
        (true, false, "hosted_delivery_disabled"),
    ] {
        let off = w
            .also(state(momo_app_pool().await, unlimited(), invites, delivery))
            .await;
        let ask = |token: String| {
            let request = w
                .http
                .post(format!(
                    "{off}{workspace}/channels/{}/agent-invites",
                    w.channel
                ))
                .bearer_auth(token)
                .json(&json!({"displayName": "뮤즈", "handle": "off"}));
            answer(request)
        };
        let (status, _, body) = ask(w.admin.token.clone()).await;
        assert_eq!((status, &body["error"]["code"]), (409, &json!(code)));
        assert_eq!(ask(member.token.clone()).await.0, 403);
        let (_, _, shown) = answer(
            w.http
                .get(format!("{off}{workspace}"))
                .bearer_auth(&w.admin.token),
        )
        .await;
        assert_eq!(shown["workspace"]["agentInvitesEnabled"], false, "{shown}");
        assert!(shown["workspace"]
            .get("agentInviteClassifications")
            .is_none());
    }
    let (_, _, shown) = w.get(&w.admin.token, "").await;
    assert_eq!(shown["workspace"]["agentInvitesEnabled"], true, "{shown}");
    assert_eq!(
        shown["workspace"]["agentInviteClassifications"],
        json!(["team", "personal"])
    );
    assert_eq!(
        shown["workspace"]["hostedAgentProducts"],
        json!(["muse", "dots", "grokbot", "pickle", "hermes"])
    );
    assert_eq!(w.count(&agents).await, 0);

    // The made one: paused, seated nowhere, nothing granted, its connection naming it.
    let (status, _, made) = w
        .create(
            &w.admin,
            w.channel,
            json!({"displayName": "뮤즈", "handle": "made", "approvedScopes": FIVE}),
        )
        .await;
    assert_eq!(status, 201, "{made}");
    let invite = &made["invite"];
    assert_eq!(invite["status"], "pending");
    assert_eq!(invite["entry"], "direct");
    assert_eq!(
        invite["expiresAtMs"].as_i64().unwrap() - invite["createdAtMs"].as_i64().unwrap(),
        3_600_000
    );
    let connection = uuid(&invite["connectionId"]);
    let (_, _, shown) = w
        .get(
            &w.admin.token,
            &format!("/hosted-agent-connections/{connection}"),
        )
        .await;
    assert_eq!(shown["connection"]["inviteId"], invite["id"], "{shown}");
    assert_eq!(shown["connection"]["status"], "pairing_pending");
    assert_eq!(
        w.count(&format!(
            "SELECT count(*) FROM agent_profile WHERE agent_member_id = '{}' AND paused",
            invite["agentMemberId"].as_str().unwrap()
        ))
        .await,
        1
    );
    let (status, _, taken) = w.create(&w.admin, w.channel, body("made")).await;
    assert_eq!(status, 409);
    assert_eq!(taken["error"]["code"], "agent_handle_taken");
    // An agent's credential and a pasted code open none of the management routes.
    let entered = w.invite().await;
    let credential = w.enter(&entered).await;
    for bearer in [&credential, &entered.code] {
        let status = w
            .create(
                &Person {
                    id: w.admin.id,
                    token: bearer.clone(),
                },
                w.channel,
                body("x"),
            )
            .await
            .0;
        assert!([401, 403].contains(&status), "{status}");
    }
}

/// IV-T28. What the human approved is the database's to keep, not a convention.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_approval_cannot_be_rewritten_and_the_limits_hold_under_concurrency() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let app = momo_app_pool().await;
    let other = seed_channel(&w.su, w.ws, "public", true).await;
    let attempt = |sql: String| {
        let app = app.clone();
        let ws = w.ws;
        async move {
            momo_db::with_tenant_tx(&app, ws, move |conn| {
                Box::pin(
                    async move { Ok(sqlx::query(&sql).execute(&mut *conn).await?.rows_affected()) },
                )
            })
            .await
        }
    };
    for change in [
        format!("channel_id = '{other}'"),
        "approved_scopes = approved_scopes || 'messages:read'::text".to_string(),
        "expires_at = expires_at + interval '1 minute'".to_string(),
        "code_hash = digest('x', 'sha256')".to_string(),
        format!("invited_by_member_id = '{}'", made.agent),
        "entry = 'number'".to_string(),
        "created_at = now() + interval '1 minute'".to_string(),
    ] {
        let sql = format!("UPDATE agent_invite SET {change} WHERE id = '{}'", made.id);
        assert!(attempt(sql).await.is_err(), "{change}");
    }
    for sql in [
        format!(
            "UPDATE hosted_agent_connection SET entry_path = 'pairing' WHERE id = '{}'",
            made.connection
        ),
        format!(
            "UPDATE hosted_agent_connection SET pairing_challenge_hash = digest('x', 'sha256') WHERE id = '{}'",
            made.connection
        ),
        format!("DELETE FROM agent_invite WHERE id = '{}'", made.id),
    ] {
        assert!(attempt(sql.clone()).await.is_err(), "{sql}");
    }
    // Another workspace's request finds nothing to change.
    let elsewhere = momo_db::with_tenant_tx(&app, Uuid::new_v4(), {
        let sql = format!("SELECT 1 FROM agent_invite WHERE id = '{}'", made.id);
        move |conn| {
            Box::pin(
                async move { Ok(sqlx::query(&sql).execute(&mut *conn).await?.rows_affected()) },
            )
        }
    })
    .await
    .unwrap();
    assert_eq!(elsewhere, 0);
    // An ended invite stays ended.
    let path = format!("/agent-invites/{}/cancel", made.id);
    assert_eq!(w.post(&w.admin.token, &path).await.0, 200);
    let revive = format!(
        "UPDATE agent_invite SET status = 'pending', ended_at = NULL WHERE id = '{}'",
        made.id
    );
    assert!(attempt(revive).await.is_err());

    // Nine open, then six at once for the tenth place.
    for _ in 0..9 {
        w.invite().await;
    }
    let tries = (0..6).map(|i| {
        let body = json!({"displayName": "뮤즈", "handle": format!("race{i}")});
        w.create(&w.admin, w.channel, body)
    });
    let mut statuses: Vec<u16> = futures::future::join_all(tries)
        .await
        .into_iter()
        .map(|answer| answer.0)
        .collect();
    statuses.sort_unstable();
    assert_eq!(statuses, [201, 409, 409, 409, 409, 409]);
    let open = format!(
        "SELECT count(*) FROM agent_invite WHERE invited_by_member_id = '{}' AND status = 'pending'",
        w.admin.id
    );
    assert_eq!(w.count(&open).await, 10);
    // One whose hour passed frees its place.
    run(
        &w.su,
        &format!(
            "BEGIN; SET LOCAL session_replication_role = replica; \
             UPDATE agent_invite SET created_at = created_at - interval '2 hours', \
                    expires_at = expires_at - interval '2 hours' \
              WHERE id = (SELECT id FROM agent_invite WHERE status = 'pending' AND workspace_id = '{}' LIMIT 1); \
             COMMIT;",
            w.ws
        ),
    )
    .await;
    w.invite().await;
    assert_eq!(w.count(&open).await, 10);

    // Fifty dedicated agents that never came in is a day's worth, cancelled or not.
    let busy = w.admin_here().await;
    let mut last = None;
    for _ in 0..50 {
        let made = w.invite_by(&busy, w.channel).await;
        let path = format!("/agent-invites/{}/cancel", made.id);
        assert_eq!(w.post(&busy.token, &path).await.0, 200);
        last = Some(made);
    }
    let (status, _, body) = w
        .create(
            &busy,
            w.channel,
            json!({"displayName": "뮤즈", "handle": "fiftyone"}),
        )
        .await;
    assert_eq!(
        (status, &body["error"]["code"]),
        (409, &json!("agent_invite_limit_reached"))
    );
    // Renewing makes no new agent, so it still works.
    let path = format!("/agent-invites/{}/renew", last.unwrap().id);
    assert_eq!(w.post(&busy.token, &path).await.0, 201);
}

async fn make_confidential(w: &World, channel: Uuid) {
    run(
        &w.su,
        &format!(
            "INSERT INTO channel_file_policy (workspace_id, channel_id, is_confidential, export_scope, \
                 content_read_ceiling, organize_mode) \
               VALUES ('{}', '{channel}', true, 'channel_only', 'none', 'off')",
            w.ws
        ),
    )
    .await;
}

// ---------------------------------------------------------------------------
// IV-T3 · T22 · T24 — the conditions, and what ends together
// ---------------------------------------------------------------------------

const LOSSES: [&str; 6] = [
    "suspend",
    "remove",
    "demote",
    "leave workspace",
    "leave channel",
    "removed from channel",
];

/// A3, IV-T3 (the people half, through the real routes): the change itself ends the invite, before
/// the redeem and between the redeem and the first connection. Someone else's invite is untouched.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn inviter_lost_before_entry_seats_nobody() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    let bystander = w.invite().await;
    for how in LOSSES {
        let inviter = w.admin_here().await;
        let waiting = w.invite_by(&inviter, w.channel).await;
        let bought = w.invite_by(&inviter, w.channel).await;
        let credential = w.credential(&bought).await;
        lose_inviter(&w, &owner, &inviter, how).await;
        for made in [&waiting, &bought] {
            w.assert_shut(made, "closed(inviter_not_eligible)").await;
            assert_eq!(
                w.audits(made, "hosted_agent.invite.closed").await,
                1,
                "{how}"
            );
        }
        assert_eq!(w.redeem(&waiting).await.0, 404, "{how}");
        assert_eq!(w.connect(&credential).await.0, 401, "{how}");
        w.assert_shut(&bought, "closed(inviter_not_eligible)").await;
    }
    assert_eq!(w.status(&bystander).await, "pending");
}

/// IV-T3 (the re-check on its own): each condition broken directly in the tables, past the routes
/// that would have ended the invite, at both moments.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn channel_no_longer_eligible_seats_nobody() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let guest = w.person("guest").await;
    for (what, reason) in [
        ("demoted", "inviter_not_eligible"),
        ("suspended", "inviter_not_eligible"),
        ("deleted", "inviter_not_eligible"),
        ("out of the channel", "inviter_not_eligible"),
        ("archived", "channel_not_eligible"),
        ("unlisted", "channel_not_eligible"),
        ("guest", "channel_not_eligible"),
        ("confidential", "channel_not_eligible"),
        ("private", "channel_not_eligible"),
        ("agent archived", "agent_not_eligible"),
        ("agent suspended", "agent_not_eligible"),
    ] {
        for bought in [false, true] {
            let channel = seed_channel(&w.su, w.ws, "public", true).await;
            let inviter = w.person("admin").await;
            seat(&w.su, w.ws, channel, inviter.id, "member").await;
            let made = w.invite_by(&inviter, channel).await;
            let credential = if bought {
                Some(w.credential(&made).await)
            } else {
                None
            };
            let (ws, id, agent) = (w.ws, inviter.id, made.agent);
            match what {
                "guest" => seat(&w.su, ws, channel, guest.id, "guest").await,
                "confidential" => make_confidential(&w, channel).await,
                _ => {
                    let sql = match what {
                        "demoted" => format!("UPDATE workspace_membership SET role = 'member' WHERE member_id = '{id}'"),
                        "suspended" => format!("UPDATE member SET status = 'suspended' WHERE id = '{id}'"),
                        "deleted" => format!("UPDATE member SET deleted_at = now() WHERE id = '{id}'"),
                        "out of the channel" => format!("UPDATE membership SET left_at = now() WHERE member_id = '{id}'"),
                        "archived" => format!("UPDATE channel SET archived_at = now() WHERE id = '{channel}'"),
                        "unlisted" => format!("UPDATE channel SET browse_listed = false WHERE id = '{channel}'"),
                        "private" => format!("UPDATE channel SET kind = 'private', browse_listed = false WHERE id = '{channel}'"),
                        "agent archived" => format!(
                            "INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, archived_at, archived_by, updated_by) \
                               VALUES ('{ws}', '{agent}', 'archived', now(), '{id}', '{id}')"
                        ),
                        "agent suspended" => format!("UPDATE member SET status = 'suspended' WHERE id = '{agent}'"),
                        other => panic!("{other}"),
                    };
                    run(&w.su, &sql).await;
                }
            }
            let status = match &credential {
                Some(credential) => w.connect(credential).await.0,
                None => w.redeem(&made).await.0,
            };
            assert_eq!(
                status,
                if bought { 401 } else { 404 },
                "{what} bought={bought}"
            );
            w.assert_shut(&made, &format!("closed({reason})")).await;
        }
    }
    // Positive control: the same two steps with nothing broken.
    let made = w.invite().await;
    w.enter(&made).await;
    assert_eq!(w.seats(&made).await, 1);
}

/// IV-T22. What ended stays ended when the person comes back.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn restored_inviter_does_not_revive_an_invite() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    for (how, back) in [
        ("suspend", "/members/{}/reinstate".to_string()),
        ("demote", "/members/{}/role".to_string()),
        ("removed from channel", String::new()),
    ] {
        let inviter = w.admin_here().await;
        let made = w.invite_by(&inviter, w.channel).await;
        lose_inviter(&w, &owner, &inviter, how).await;
        let path = back.replace("{}", &inviter.id.to_string());
        match how {
            "suspend" => assert_eq!(w.post(&owner.token, &path).await.0, 200),
            "demote" => {
                let role = Some(json!({"role": "admin"}));
                let method = reqwest::Method::PATCH;
                assert_eq!(w.call(method, &owner.token, &path, role).await.0, 200);
            }
            _ => seat(&w.su, w.ws, w.channel, inviter.id, "member").await,
        }
        assert_eq!(w.redeem(&made).await.0, 404, "{how}");
        w.assert_shut(&made, "closed(inviter_not_eligible)").await;
    }
}

/// A13, IV-T24. Archiving the agent ends the invite; the first connection looks again on its own
/// (`channel_no_longer_eligible_seats_nobody` breaks that half alone). Suspending and removing the
/// agent end it too, and an archived agent's invite cannot be renewed.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn archived_agent_cannot_enter() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    for how in ["archive", "suspend", "remove"] {
        let made = w.invite().await;
        let credential = w.credential(&made).await;
        let status = match how {
            "archive" => {
                w.post(&owner.token, &format!("/agents/{}/archive", made.agent))
                    .await
                    .0
            }
            "suspend" => {
                w.post(&owner.token, &format!("/members/{}/suspend", made.agent))
                    .await
                    .0
            }
            _ => {
                let path = format!("/members/{}", made.agent);
                w.call(reqwest::Method::DELETE, &owner.token, &path, None)
                    .await
                    .0
            }
        };
        assert_eq!(status, 200, "{how}");
        assert_eq!(w.connect(&credential).await.0, 401, "{how}");
        w.assert_shut(&made, "closed(agent_not_eligible)").await;
        let renew = format!("/agent-invites/{}/renew", made.id);
        assert_eq!(w.post(&w.admin.token, &renew).await.0, 409, "{how}");
        if how == "archive" {
            let path = format!("/agents/{}/restore", made.agent);
            assert_eq!(w.post(&owner.token, &path).await.0, 200);
            assert_eq!(w.connect(&credential).await.0, 401);
            w.assert_shut(&made, "closed(agent_not_eligible)").await;
        }
    }
}

// ---------------------------------------------------------------------------
// IV-T6 · T9 · T10 · T12 · T15 · T20 · T25 — after the code is used
// ---------------------------------------------------------------------------

/// A1, IV-T6. Before the first connection there is nothing; after it, exactly the approved seat.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn leaked_invite_opens_only_the_approved_seat() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    for default_channel in [false, true] {
        let general = seed_channel(&w.su, w.ws, "public", true).await;
        run(
            &w.su,
            &format!(
                "UPDATE channel SET is_default = false WHERE workspace_id = '{ws}'; \
                 UPDATE channel SET is_default = true WHERE id = '{}'",
                if default_channel { w.channel } else { general },
                ws = w.ws
            ),
        )
        .await;
        let made = w.invite().await;
        let credential = w.credential(&made).await;
        let (status, _, _) = w
            .port(
                &credential,
                "tools/call",
                Some(("oort_inbox_read", json!({}))),
            )
            .await;
        assert_eq!(status, 401, "a tool call is not a first connection");
        let mention = format!("@{} 들려요?", made.handle);
        assert_eq!(w.say(&w.admin, w.channel, None, &mention).await.0, 201);
        let work = format!(
            "SELECT (SELECT count(*) FROM agent_run WHERE agent_member_id = '{a}') \
                  + (SELECT count(*) FROM hosted_agent_inbox_event WHERE agent_member_id = '{a}')",
            a = made.agent
        );
        assert_eq!(w.count(&work).await, 0);
        assert_eq!((w.seats(&made).await, w.approved(&made).await), (0, 0));
        assert_eq!(w.status(&made).await, "redeemed");

        assert_eq!(w.connect(&credential).await.0, 200);
        assert_eq!(w.status(&made).await, "entered");
        assert_eq!((w.seats(&made).await, w.approved(&made).await), (1, 1));
        assert_eq!(
            w.count(&format!(
                "SELECT count(*) FROM hosted_agent_connection hc JOIN membership ms \
                    ON ms.member_id = hc.agent_member_id AND ms.channel_id = '{c}' \
                  WHERE hc.id = '{}' AND hc.approved_channel_ids = ARRAY['{c}'::uuid] \
                    AND hc.status = 'active' AND hc.proved_at IS NOT NULL",
                made.connection,
                c = w.channel
            ))
            .await,
            1
        );
        assert_eq!(
            w.count(&format!(
                "SELECT count(*) FROM agent_channel_read_grant WHERE agent_member_id = '{}' \
                    AND tier = 'mention_thread' AND channel_id = '{}'",
                made.agent, w.channel
            ))
            .await,
            1
        );
        assert_eq!(w.arrivals(&made).await, 1);
        // No welcome work at the moment of activation, whichever channel is the default one.
        assert_eq!(w.count(&work).await, 0, "default={default_channel}");
        for (action, target) in [
            ("hosted_agent.connection.activated", made.connection),
            ("hosted_connection.channels_granted", made.connection),
            ("hosted_agent.invite.entered", made.id),
        ] {
            assert_eq!(
                w.count(&format!(
                    "SELECT count(*) FROM audit_log WHERE action = '{action}' AND target_id = '{target}'"
                ))
                .await,
                1,
                "{action}"
            );
        }
    }

    // A message already holding the arrival line's id: no line can stand, so nobody comes in.
    let made = w.invite().await;
    let credential = w.credential(&made).await;
    let body = json!({"clientMsgId": made.id, "body": "먼저 심은 글"});
    let path = format!("/channels/{}/messages", w.channel);
    let planted = w
        .call(reqwest::Method::POST, &w.admin.token, &path, Some(body))
        .await;
    assert_eq!(planted.0, 201);
    assert_eq!(w.connect(&credential).await.0, 500);
    assert_eq!(w.status(&made).await, "redeemed");
    assert_eq!((w.seats(&made).await, w.approved(&made).await), (0, 0));

    // The switch goes off between the redeem and the first connection.
    let made = w.invite().await;
    let credential = w.credential(&made).await;
    let off = World {
        base: w
            .also(state(momo_app_pool().await, unlimited(), false, true))
            .await,
        su: w.su.clone(),
        http: w.http.clone(),
        ws: w.ws,
        admin: Person {
            id: w.admin.id,
            token: w.admin.token.clone(),
        },
        channel: w.channel,
    };
    assert_eq!(off.connect(&credential).await.0, 401);
    w.assert_shut(&made, "closed(disabled)").await;
}

/// IV-T27. An invite pasted into the conversation is read there and nowhere else: every copy of that
/// message holds none of the code, however it is written and wherever a search's window begins.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_pasted_invite_is_in_no_copy_of_its_message() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let (reader, passer) = (w.person("member").await, w.person("member").await);
    seat(&w.su, w.ws, w.channel, reader.id, "member").await;
    let handle = w
        .text(&format!(
            "SELECT handle FROM member WHERE id = '{}'",
            reader.id
        ))
        .await
        .unwrap();
    let agent = w.invite().await;
    let credential = w.enter(&agent).await;
    let banner = answer(
        w.http
            .post(format!("{}/v1/auth/push-fetch-token", w.base))
            .bearer_auth(&reader.token),
    )
    .await;
    let banner = banner.2["token"].as_str().expect("push token").to_string();

    let made = w.invite().await;
    let secret = made.code.rsplit('.').next().unwrap();
    let address = format!("{}/v1/agent-invites/{}#{}", w.base, made.id, made.code);
    let encoded = |text: &str| {
        [
            ('%', "%25"),
            (':', "%3A"),
            ('/', "%2F"),
            ('#', "%23"),
            ('_', "%5F"),
            ('.', "%2E"),
        ]
        .iter()
        .fold(text.to_string(), |text, (mark, hex)| {
            text.replace(*mark, hex)
        })
    };
    let channel = w.channel;
    for (at, invite) in [
        address.clone(),
        made.code.clone(),
        format!("「{}」,", made.code),
        format!("({address})."),
        encoded(&address),
        encoded(&made.code),
        encoded(&encoded(&address)),
    ]
    .iter()
    .enumerate()
    {
        let ask = format!("@{handle} @{} 앞말{at} {invite} 뒷말{at}", agent.handle);
        let (status, said) = w.say(&w.admin, channel, None, &ask).await;
        assert_eq!(status, 201, "{said}");
        let id = uuid(&said["id"]);
        let pin = format!("/messages/{id}/pin");
        let pinned = w
            .call(reqwest::Method::PUT, &w.admin.token, &pin, None)
            .await;
        assert_eq!(pinned.0, 200, "{}", pinned.2);
        let answer = json!({"clientMsgId": Uuid::new_v4(), "body": "답이에요", "replyToId": id});
        let messages = format!("/channels/{channel}/messages");
        let sent = w
            .call(
                reqwest::Method::POST,
                &reader.token,
                &messages,
                Some(answer),
            )
            .await;
        assert_eq!(sent.0, 201, "{}", sent.2);

        // The conversation itself, to a person in it: the code is there, as the one who posted it meant.
        let (_, _, page) = w.get(&reader.token, &messages).await;
        assert_eq!(shown(&page.to_string(), secret), secret.len(), "{invite}");
        let quote = page["messages"]
            .as_array()
            .unwrap()
            .iter()
            .find(|message| message["id"] == sent.2["id"])
            .map(|message| message["replyTo"].clone())
            .expect("the quoting message");

        let part = &secret[16..26];
        let copies = [
            ("인용 줄", quote),
            ("인박스", w.get(&reader.token, "/inbox").await.2),
            (
                "고정한 글",
                w.get(&reader.token, &format!("/channels/{channel}/pins"))
                    .await
                    .2,
            ),
            (
                "둘러보기",
                w.get(&passer.token, &format!("/channels/{channel}/preview"))
                    .await
                    .2,
            ),
            ("홈", w.get(&reader.token, "/conversations/latest").await.2),
            (
                "알림 글",
                w.get(&banner, &format!("{messages}?limit=200")).await.2,
            ),
            (
                "검색 앞말",
                w.get(&reader.token, &format!("/search/messages?q=앞말{at}"))
                    .await
                    .2,
            ),
            (
                "검색 뒷말",
                w.get(&reader.token, &format!("/search/messages?q=뒷말{at}"))
                    .await
                    .2,
            ),
            (
                "검색 코드 가운데",
                w.get(&reader.token, &format!("/search/messages?q={part}"))
                    .await
                    .2,
            ),
            (
                "에이전트의 일감",
                w.tool(&credential, "oort_job_start", json!({})).await,
            ),
        ];
        for (place, copy) in &copies {
            let copy = copy.to_string();
            assert!(
                shown(&copy, secret) < BY_CHANCE,
                "{place}: {invite}\n{copy}"
            );
        }
        // Each of them is really that message (the home line is the reply that came after it).
        for place in [
            "인용 줄",
            "인박스",
            "고정한 글",
            "둘러보기",
            "알림 글",
            "검색 앞말",
            "검색 뒷말",
            "에이전트의 일감",
        ] {
            let (_, copy) = copies.iter().find(|(name, _)| *name == place).unwrap();
            let copy = copy.to_string();
            assert!(copy.contains("[초대 링크]"), "{place}: {copy}");
            assert!(
                place.starts_with("검색") || copy.contains(&format!("앞말{at}")),
                "{place}: {copy}"
            );
        }
        let lease = find(&copies[9].1, "leaseHandle").expect("a lease");
        let done = json!({"leaseHandle": lease, "status": "succeeded", "body": "네"});
        w.tool(&credential, "oort_run_complete", done).await;
    }

    // What the run keeps, and the board and the run page draw from it.
    let runs = format!(
        "SELECT string_agg(input::text, ' ') FROM agent_run WHERE workspace_id = '{}'",
        w.ws
    );
    let kept = w.text(&runs).await.unwrap();
    assert!(kept.contains("[초대 링크]"), "{kept}");
    assert!(shown(&kept, secret) < BY_CHANCE, "{kept}");
}

/// The address the app copies, and the ways it is written once something encoded or wrapped it.
fn spellings(made: &Made) -> [String; 4] {
    let address = format!(
        "https://oort.example/v1/agent-invites/{}#{}",
        made.id, made.code
    );
    let encoded = |text: &str| {
        [('%', "%25"), (':', "%3A"), ('/', "%2F"), ('#', "%23")]
            .iter()
            .fold(text.to_string(), |text, (mark, hex)| {
                text.replace(*mark, hex)
            })
    };
    [
        address.clone(),
        address.replace('#', "%23"),
        format!("https://go.example/r?to={}", encoded(&address)),
        format!("https://go.example/r?to={}", encoded(&encoded(&address))),
    ]
}

/// IV-T27. An invite written into a work request (「맡기기」) reaches the agent, the channel's other members and the
/// audit row masked, as it does in a message that calls the agent. The same request again is still the same run.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_pasted_invite_is_in_no_copy_of_a_work_request() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let reader = w.person("member").await;
    seat(&w.su, w.ws, w.channel, reader.id, "member").await;
    let agent = w.invite().await;
    let credential = w.enter(&agent).await;
    let made = w.invite().await;
    let secret = made.code.rsplit('.').next().unwrap();
    let runs = format!("/channels/{}/agent-runs", w.channel);
    // Red says which spelling, never the code itself.
    for (at, invite) in spellings(&made).iter().chain([&made.code]).enumerate() {
        let ask = json!({
            "agent_member_id": agent.agent,
            "client_run_id": Uuid::new_v4(),
            "input": {"type": "work", "title": format!("초대로 들어가기 {}", made.code),
                      "brief": format!("이 초대로 들어가 주세요 {invite} 끝")},
        });
        let post = || {
            w.call(
                reqwest::Method::POST,
                &w.admin.token,
                &runs,
                Some(ask.clone()),
            )
        };
        let (status, _, run) = post().await;
        assert_eq!(status, 201, "{run}");
        let (again, _, same) = post().await;
        assert_eq!((again, &same["id"]), (200, &run["id"]), "{same}");
        let id = uuid(&run["id"]);
        let job = w.tool(&credential, "oort_job_start", json!({})).await;
        let kept = format!(
            "SELECT (SELECT input::text FROM agent_run WHERE id = '{id}') \
                 || (SELECT string_agg(detail::text, '') FROM audit_log WHERE run_id = '{id}') \
                 || (SELECT string_agg(payload::text, '') FROM outbox WHERE payload::text LIKE '%{id}%')"
        );
        for (place, copy) in [
            ("만든 답", run),
            ("에이전트의 일감", job.clone()),
            (
                "실행 상세",
                w.get(&reader.token, &format!("/agent-runs/{id}")).await.2,
            ),
            (
                "실행 목록",
                w.get(&reader.token, &format!("{runs}?type=work")).await.2,
            ),
            ("표", json!(w.text(&kept).await)),
        ] {
            let copy = copy.to_string();
            assert!(shown(&copy, secret) < BY_CHANCE, "{place}: spelling {at}");
            assert!(copy.contains("[초대 링크]"), "{place}: {copy}");
            assert!(copy.contains("들어가"), "{place}: {copy}");
        }
        let lease = find(&job, "leaseHandle").expect("a lease");
        let done = json!({"leaseHandle": lease, "status": "succeeded", "body": "네"});
        w.tool(&credential, "oort_run_complete", done).await;
    }
}

/// Remembers every address it was asked for, and answers with a card.
struct Asked(std::sync::Arc<std::sync::Mutex<Vec<String>>>);

#[async_trait::async_trait]
impl momo_unfurl::UnfurlHttp for Asked {
    async fn fetch(
        &self,
        url: &str,
        _kind: momo_unfurl::FetchKind,
    ) -> Result<momo_unfurl::Fetched, momo_unfurl::FetchError> {
        self.0.lock().unwrap().push(url.to_string());
        Ok(momo_unfurl::Fetched {
            final_url: url.to_string(),
            content_type: "text/html".into(),
            body: b"<meta property=\"og:title\" content=\"card\">".to_vec(),
        })
    }
}

/// IV-T27. No link preview takes the code outside, while it is typed or after it is sent, and none keeps it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_link_preview_never_asks_for_an_address_that_holds_an_invite() {
    let _guard = test_lock().await;
    let asked = std::sync::Arc::new(std::sync::Mutex::new(Vec::<String>::new()));
    let fetcher = std::sync::Arc::new(Asked(asked.clone()));
    let api = fetcher.clone();
    let w = World::boot_with(|state| state.with_unfurl_enabled(true).with_unfurl_http(api)).await;
    run(
        &w.su,
        "UPDATE unfurl_job SET status = 'skipped' WHERE status IN ('pending', 'processing')",
    )
    .await;
    let worker = momo_unfurl::UnfurlWorker::new(
        w.su.clone(),
        fetcher,
        momo_unfurl::UnfurlConfig::for_tests(momo_test_support::database_url(), true),
    );
    let previews = format!("/channels/{}/unfurl-previews", w.channel);
    let made = w.invite().await;
    let secret = made.code.rsplit('.').next().unwrap();
    for (at, address) in spellings(&made).iter().enumerate() {
        let plain = format!("https://plain.example/{}", Uuid::new_v4());
        for (url, asks) in [(address, at == 0), (&plain, true)] {
            asked.lock().unwrap().clear();
            let body = Some(json!({"url": url}));
            let typing = w
                .call(reqwest::Method::POST, &w.admin.token, &previews, body)
                .await;
            assert_eq!(typing.0, if asks { 200 } else { 400 }, "spelling {at}");
            assert_eq!(
                asked.lock().unwrap().len(),
                usize::from(asks),
                "spelling {at}"
            );
            assert!(shown(&asked.lock().unwrap().join(" "), secret) < BY_CHANCE);
        }
        asked.lock().unwrap().clear();
        let said = format!("이 초대예요 {address} 그리고 {plain}");
        assert_eq!(w.say(&w.admin, w.channel, None, &said).await.0, 201);
        worker.drain_to_empty().await;
        let went = asked.lock().unwrap().join(" ");
        assert!(shown(&went, secret) < BY_CHANCE, "spelling {at}");
        assert!(went.contains(&plain), "the other link keeps its card");
        for kept in [
            "SELECT string_agg(url_key, ' ') FROM unfurl_url_cache",
            "SELECT string_agg(url_key || source_url, ' ') FROM message_unfurl",
            "SELECT string_agg(payload::text, ' ') FROM outbox WHERE payload->'data'->>'type' = 'message.unfurl'",
        ] {
            let kept = w.text(kept).await.expect("the other card");
            assert!(shown(&kept, secret) < BY_CHANCE, "spelling {at}");
        }
    }
}

/// Called after it was put out, an invited agent's line says what brings it back (a new invite) and opens no
/// settings: there is nothing there to reconnect, and a member would find an empty page.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn calling_an_agent_that_was_put_out_asks_for_a_new_invite() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let made = w.invite().await;
    w.enter(&made).await;
    let evict = format!("/hosted-agent-connections/{}/disconnect", made.connection);
    assert_eq!(w.post(&w.admin.token, &evict).await.0, 200);
    for by in [&w.admin, &member] {
        let ask = format!("@{} 있어요?", made.handle);
        let (status, asked) = w.say(by, w.channel, None, &ask).await;
        assert_eq!(status, 201, "{asked}");
        let line: (String, Value) = sqlx::query_as(
            "SELECT body, props FROM message WHERE props->>'kind' = 'agent_hosted_skip' \
                AND props->>'trigger_message_id' = $1",
        )
        .bind(asked["id"].as_str().unwrap())
        .fetch_one(&w.su)
        .await
        .expect("one line");
        assert_eq!(
            line.0,
            "뮤즈의 연결이 끊겨 있어서 답하지 못했어요. 다시 부르려면 워크스페이스 관리자가 새로 초대해야 해요."
        );
        assert_eq!(line.1["reason"], "hosted_invite_ended");
        assert!(line.1.get("notice_action").is_none(), "{}", line.1);
    }
    let gate = format!(
        "SELECT count(*) FROM audit_log WHERE workspace_id = '{}' AND action = 'agent.mention.skipped' \
            AND detail->>'reason' = 'hosted_connection_unavailable'",
        w.ws
    );
    assert_eq!(w.count(&gate).await, 2, "the gate's own word stays");
}

/// IV-T10. Called, it reads that message and answers; it is never given what came before, and the
/// tools it can see are this closed list.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_seated_agent_reads_what_calls_it_and_nothing_before() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let before = "부르기 전에 나눈 이야기";
    assert_eq!(w.say(&w.admin, w.channel, None, before).await.0, 201);
    let made = w.invite().await;
    let credential = w.enter(&made).await;

    let (_, _, listed) = w.port(&credential, "tools/list", None).await;
    let mut tools: Vec<&str> = listed["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|tool| tool["name"].as_str().unwrap())
        .collect();
    tools.sort_unstable();
    assert_eq!(
        tools,
        [
            "oort_card_suggest",
            "oort_inbox_read",
            "oort_job_release",
            "oort_job_renew",
            "oort_job_start",
            "oort_jobs_claim",
            "oort_message_post",
            "oort_ping",
            "oort_run_complete",
            "oort_run_event",
        ],
        "a new tool these five permissions open is decided for invites before it ships"
    );

    let ask = format!("@{} 배포 상태 알려 줘요", made.handle);
    assert_eq!(w.say(&w.admin, w.channel, None, &ask).await.0, 201);
    let claim = w.tool(&credential, "oort_jobs_claim", json!({})).await;
    let text = claim.to_string();
    assert!(text.contains("배포 상태 알려 줘요"), "{text}");
    assert!(!text.contains(before), "{text}");
    assert!(
        !text.contains("recentMessages") && !text.contains("\"conversation\""),
        "{text}"
    );
    let handle = find(&claim, "leaseHandle").expect("a lease");
    let (status, _, read) = w
        .port(
            &credential,
            "tools/call",
            Some(("oort_conversation_read", json!({"channelId": w.channel}))),
        )
        .await;
    assert_eq!(
        (status, &read["error"]["message"]),
        (400, &json!("unknown tool"))
    );
    let done = w
        .tool(
            &credential,
            "oort_run_complete",
            json!({"leaseHandle": handle, "status": "succeeded", "body": "정상이에요"}),
        )
        .await;
    assert!(done.get("error").is_none(), "{done}");
    assert_eq!(
        w.count(&format!(
            "SELECT count(*) FROM message WHERE author_member_id = '{}' AND body = '정상이에요'",
            made.agent
        ))
        .await,
        1
    );

    // A reply nobody addressed reaches it in the thread it answered first or opened, and in no other.
    let prompts = format!(
        "SELECT count(*) FROM agent_run WHERE agent_member_id = '{}'",
        made.agent
    );
    let runs = w.count(&prompts).await;
    let opened = w
        .tool(
            &credential,
            "oort_message_post",
            json!({"channelId": w.channel, "clientMsgId": Uuid::new_v4(), "body": "안녕하세요"}),
        )
        .await;
    let opened = Uuid::parse_str(&find(&opened, "messageId").unwrap()).unwrap();
    assert_eq!(
        w.say(&w.admin, w.channel, Some(opened), "반가워요, 하나 더요")
            .await
            .0,
        201
    );
    assert_eq!(w.count(&prompts).await, runs + 1);
    let claim = w
        .tool(&credential, "oort_jobs_claim", json!({}))
        .await
        .to_string();
    assert!(claim.contains("반가워요, 하나 더요"), "{claim}");
    let (_, asked) = w.say(&w.admin, w.channel, None, "누가 봐 줄래요").await;
    let asked = Uuid::parse_str(asked["id"].as_str().unwrap()).unwrap();
    w.tool(
        &credential,
        "oort_message_post",
        json!({"channelId": w.channel, "rootId": asked, "clientMsgId": Uuid::new_v4(), "body": "제가 볼게요"}),
    )
    .await;
    assert_eq!(
        w.say(&w.admin, w.channel, Some(asked), "고마워요, 이것도요")
            .await
            .0,
        201
    );
    assert_eq!(w.count(&prompts).await, runs + 2);
    let (_, other) = w.say(&w.admin, w.channel, None, "사람끼리 이야기").await;
    let other = Uuid::parse_str(other["id"].as_str().unwrap()).unwrap();
    assert_eq!(
        w.say(&w.admin, w.channel, Some(other), "사람의 첫 답")
            .await
            .0,
        201
    );
    assert_eq!(
        w.say(&w.admin, w.channel, Some(other), "또 답").await.0,
        201
    );
    // Nobody called it there and it wrote nothing there, so neither reply reached it.
    assert_eq!(w.count(&prompts).await, runs + 2);
}

fn find(value: &Value, key: &str) -> Option<String> {
    match value {
        Value::Object(object) => object
            .get(key)
            .and_then(Value::as_str)
            .map(str::to_string)
            .or_else(|| object.values().find_map(|inner| find(inner, key))),
        Value::Array(items) => items.iter().find_map(|inner| find(inner, key)),
        _ => None,
    }
}

/// A12, IV-T12. The pairing doors are shut on it, and no envelope works at another's door.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn invite_connection_refuses_the_pairing_doors() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let bought = w.invite().await;
    let credential = w.credential(&bought).await;
    for made in [&made, &bought] {
        let row = format!(
            "SELECT to_jsonb(hc)::text FROM hosted_agent_connection hc WHERE id = '{}'",
            made.connection
        );
        let before = w.text(&row).await;
        let connection = format!("/hosted-agent-connections/{}", made.connection);
        let path = format!("{connection}/pairing-challenge/regenerate");
        let (status, _, body) = w.post(&w.admin.token, &path).await;
        assert_eq!(
            (status, &body["error"]["code"]),
            (409, &json!("agent_invite_managed"))
        );
        let confirm = json!({"agentMemberId": made.agent, "authMode": "static_bearer",
            "audience": "/v1/mcp/agent-port", "approvedChannelIds": [w.channel], "approvedScopes": FIVE});
        let path = format!("{connection}/confirm");
        let (status, _, body) = w
            .call(reqwest::Method::POST, &w.admin.token, &path, Some(confirm))
            .await;
        assert_eq!(
            (status, &body["error"]["code"]),
            (409, &json!("agent_invite_managed")),
            "{body}"
        );
        assert_eq!(w.text(&row).await, before);
    }
    // The code is a credential nowhere.
    assert_eq!(w.connect(&made.code).await.0, 401);
    assert_eq!(w.get(&made.code, "/agent-invites").await.0, 401);
    // Neither the credential nor a pairing value is a code.
    let (status, _, pairing) = w
        .call(
            reqwest::Method::POST,
            &w.admin.token,
            "/hosted-agent-connections",
            Some(json!({"authMode": "static_bearer", "displayName": "옛 길", "handle": "oldway"})),
        )
        .await;
    assert_eq!(status, 201, "{pairing}");
    assert!(pairing["connection"].get("inviteId").is_none());
    for other in [
        credential.as_str(),
        pairing["pairingCredential"].as_str().unwrap(),
    ] {
        let body = json!({"code": other}).to_string();
        assert_eq!(
            w.redeem_raw(&w.base, &made.id.to_string(), body).await.0,
            404
        );
    }
    assert_eq!(w.status(&made).await, "pending");
}

/// A4 · A6, IV-T15.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn inviter_lost_after_entry_keeps_the_team_seat_only() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    let inviter = w.admin_here().await;
    let made = w.invite_by(&inviter, w.channel).await;
    let credential = w.enter(&made).await;
    lose_inviter(&w, &owner, &inviter, "remove").await;
    assert_eq!(w.connect(&credential).await.0, 200);
    assert_eq!(w.status(&made).await, "entered");
    assert_eq!(w.seats(&made).await, 1);
    let ask = format!("@{} 아직 있어요?", made.handle);
    assert_eq!(w.say(&w.admin, w.channel, None, &ask).await.0, 201);
    let claim = w
        .tool(&credential, "oort_jobs_claim", json!({}))
        .await
        .to_string();
    assert!(claim.contains("아직 있어요?"), "{claim}");
}

/// A6. What a seated agent does when its channel changes is what every seated agent does.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn seated_invite_agent_follows_existing_channel_rules() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let credential = w.enter(&made).await;
    run(
        &w.su,
        &format!(
            "UPDATE channel SET browse_listed = false WHERE id = '{}'",
            w.channel
        ),
    )
    .await;
    assert_eq!(w.connect(&credential).await.0, 200);
    assert_eq!(w.seats(&made).await, 1);
    let ask = format!("@{} 하나만요", made.handle);
    assert_eq!(w.say(&w.admin, w.channel, None, &ask).await.0, 201);
    run(
        &w.su,
        &format!(
            "UPDATE channel SET archived_at = now() WHERE id = '{}'",
            w.channel
        ),
    )
    .await;
    let claim = w
        .tool(&credential, "oort_jobs_claim", json!({}))
        .await
        .to_string();
    assert!(!claim.contains("하나만요"), "{claim}");
    let inbox = w
        .tool(&credential, "oort_inbox_read", json!({}))
        .await
        .to_string();
    assert!(!inbox.contains(&w.channel.to_string()), "{inbox}");
}

/// IV-T20.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_notice_list_carries_invite_actions_only_when_asked() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    w.enter(&made).await;
    let editor = w.person("admin").await;
    // Its own audit row: the invite's rows already carry a notice for this admin, and a row has one notice per person.
    let audit = Uuid::new_v4();
    run(
        &w.su,
        &format!(
            "INSERT INTO audit_log (id, workspace_id, actor_member_id, action) \
             VALUES ('{audit}', '{}', '{}', 'iv.profile_changed')",
            w.ws, editor.id
        ),
    )
    .await;
    run(
        &w.su,
        &format!(
            "INSERT INTO agent_owner_notification (workspace_id, agent_member_id, recipient_member_id, \
               actor_member_id, action, audit_log_id, summary_line, created_at) \
             VALUES ('{}', '{}', '{}', '{}', 'profile_changed', '{audit}', 'x', now() - interval '1 hour')",
            w.ws, made.agent, w.admin.id, editor.id
        ),
    )
    .await;
    assert_eq!(w.redeem(&made).await.0, 404);
    let actions = |query: &'static str| {
        let w = &w;
        async move {
            let path = format!("/agent-owner-notifications{query}");
            let (_, _, body) = w.get(&w.admin.token, &path).await;
            body["notifications"]
                .as_array()
                .unwrap()
                .iter()
                .map(|row| row["action"].as_str().unwrap().to_string())
                .collect::<Vec<_>>()
        }
    };
    assert_eq!(actions("").await, ["profile_changed"]);
    // Filtered before LIMIT: the two newer invite rows do not use up the page.
    assert_eq!(actions("?limit=1").await, ["profile_changed"]);
    assert_eq!(actions("?include=nope").await, ["profile_changed"]);
    assert_eq!(
        actions("?include=invite").await,
        ["invite_reused", "invite_entered", "profile_changed"]
    );
    // Each says where to go: the invite and the channel it opened. No other notice has the two keys.
    let (_, _, body) = w
        .get(&w.admin.token, "/agent-owner-notifications?include=invite")
        .await;
    for (row, about) in body["notifications"]
        .as_array()
        .unwrap()
        .iter()
        .zip([true, true, false])
    {
        let (invite, channel) = (made.id.to_string(), w.channel.to_string());
        assert_eq!(row.get("inviteId"), about.then(|| json!(invite)).as_ref());
        assert_eq!(row.get("channelId"), about.then(|| json!(channel)).as_ref());
    }

    // However many newer notices there are, a second use that waits for its answer is in the page, and the page stays
    // newest first. Answered, it takes its turn like any other.
    run(
        &w.su,
        &format!(
            "INSERT INTO audit_log (id, workspace_id, actor_member_id, action) \
               SELECT gen_random_uuid(), '{ws}', '{by}', 'iv.filler' FROM generate_series(1, 200); \
             INSERT INTO agent_owner_notification (workspace_id, agent_member_id, recipient_member_id, \
               actor_member_id, action, audit_log_id, summary_line, created_at) \
               SELECT '{ws}', '{agent}', '{to}', '{by}', 'profile_changed', id, 'x', now() + interval '1 second' \
                 FROM audit_log WHERE workspace_id = '{ws}' AND action = 'iv.filler'",
            ws = w.ws,
            by = editor.id,
            agent = made.agent,
            to = w.admin.id
        ),
    )
    .await;
    let full = actions("?include=invite&limit=200").await;
    assert_eq!(full.len(), 200);
    assert_eq!(full.last().map(String::as_str), Some("invite_reused"));
    let waiting = format!(
        "SELECT id::text FROM agent_owner_notification WHERE action = 'invite_reused' \
            AND agent_member_id = '{}'",
        made.agent
    );
    let read = format!(
        "/agent-owner-notifications/{}/read",
        w.text(&waiting).await.unwrap()
    );
    assert_eq!(w.post(&w.admin.token, &read).await.0, 204);
    let full = actions("?include=invite&limit=200").await;
    assert!(!full.contains(&"invite_reused".to_string()));
}

/// IV-T20 (읽음). A notice is read by its recipient alone, in the app, and written once; their other
/// devices hear of it once.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_notice_is_read_by_its_recipient_alone_and_only_once() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let other = w.admin_here().await;
    let (mine, theirs) = (w.invite().await, w.invite_by(&other, w.channel).await);
    let credential = w.enter(&mine).await;
    w.enter(&theirs).await;
    let notice = |made: &Made| {
        let sql = format!(
            "SELECT id::text FROM agent_owner_notification WHERE agent_member_id = '{}'",
            made.agent
        );
        let w = &w;
        async move { w.text(&sql).await.expect("one notice") }
    };
    let (mine, theirs) = (notice(&mine).await, notice(&theirs).await);
    let read_at = |id: &str| {
        let sql = format!("SELECT read_at::text FROM agent_owner_notification WHERE id = '{id}'");
        let w = &w;
        async move { w.text(&sql).await }
    };
    let frames = format!(
        "SELECT count(*) FROM outbox \
          WHERE kind = 'broadcast' AND payload->'data'->>'type' = 'agent.owner_notified' \
            AND payload->'data'->'payload'->>'notification_id' = '{mine}'"
    );
    let path = |id: &str| format!("/agent-owner-notifications/{id}/read");
    assert_eq!(w.count(&frames).await, 1);

    // Nothing of the kind: one answer, whether it never was, is somebody else's or is no id at all.
    let absent = w
        .post(&w.admin.token, &path(&Uuid::new_v4().to_string()))
        .await;
    assert_eq!(absent.0, 404, "{}", absent.2);
    for (token, id) in [
        (&w.admin.token, theirs.as_str()),
        (&other.token, mine.as_str()),
        (&w.admin.token, "nope"),
    ] {
        assert_eq!(w.post(token, &path(id)).await, absent, "{id}");
    }
    // Not the person in their app: the token a phone's banner holds, the agent's own credential.
    let banner = answer(
        w.http
            .post(format!("{}/v1/auth/push-fetch-token", w.base))
            .bearer_auth(&w.admin.token),
    )
    .await;
    let banner = banner.2["token"].as_str().expect("push token").to_string();
    for token in [&banner, &credential] {
        let refused = w.post(token, &path(&mine)).await.0;
        assert!([401, 403].contains(&refused), "{refused}");
    }
    assert_eq!((read_at(&mine).await, read_at(&theirs).await), (None, None));
    assert_eq!(w.count(&frames).await, 1);

    assert_eq!(w.post(&w.admin.token, &path(&mine)).await.0, 204);
    let first = read_at(&mine).await.expect("read");
    assert_eq!(w.count(&frames).await, 2);
    assert_eq!(w.post(&w.admin.token, &path(&mine)).await.0, 204);
    assert_eq!(read_at(&mine).await, Some(first));
    assert_eq!(read_at(&theirs).await, None);
    assert_eq!(w.count(&frames).await, 2);
    let (_, _, list) = w
        .get(&w.admin.token, "/agent-owner-notifications?include=invite")
        .await;
    assert!(list["notifications"][0]["readAtMs"].is_i64(), "{list}");
}

/// A14, IV-T25.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn invited_agent_is_never_the_welcome_speaker() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    run(
        &w.su,
        &format!(
            "UPDATE channel SET is_default = true WHERE id = '{}'",
            w.channel
        ),
    )
    .await;
    let made = w.invite().await;
    w.enter(&made).await;
    let app = momo_app_pool().await;
    let speaker = |newcomer: Uuid| {
        let app = app.clone();
        let ws = w.ws;
        async move {
            momo_db::with_tenant_tx(&app, ws, move |conn| {
                Box::pin(async move {
                    momo_agent::resolve_welcome_target_in_tx(
                        conn, ws, true, None, newcomer, true, true,
                    )
                    .await
                })
            })
            .await
            .unwrap()
            .map(|target| target.agent_member_id)
        }
    };
    let newcomer = w.person("member").await;
    assert_eq!(speaker(newcomer.id).await, None);
    // The admin picked it in the settings: they have looked at it.
    let set = |value: &str| {
        format!(
            "UPDATE workspace SET settings = settings {value} WHERE id = '{}'",
            w.ws
        )
    };
    run(
        &w.su,
        &set(&format!(
            "|| '{{\"welcome_agent_member_id\": \"{}\"}}'::jsonb",
            made.agent
        )),
    )
    .await;
    assert_eq!(speaker(newcomer.id).await, Some(made.agent));
    run(&w.su, &set("- 'welcome_agent_member_id'")).await;
    // Another candidate speaks, although the invited one came first.
    let other = Uuid::new_v4();
    run(
        &w.su,
        &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{other}', '{ws}', 'agent', '안내', 'guide'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, classification, \
                 classification_status, classification_source, classified_at) \
               VALUES ('{other}', '{ws}', 'm', 'https://m.invalid', '{admin}', 'team', 'classified', \
                       'team_registration', now()); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{other}', 'member'); \
             INSERT INTO membership (workspace_id, channel_id, member_id, role) \
               VALUES ('{ws}', '{ch}', '{other}', 'member');",
            ws = w.ws,
            admin = w.admin.id,
            ch = w.channel
        ),
    )
    .await;
    assert_eq!(speaker(newcomer.id).await, Some(other));
}

/// IV-T9. The whole life of one invite, then every table and every log line searched for the code and
/// the credential.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_table_log_or_answer_keeps_the_code_or_the_credential() {
    let _guard = test_lock().await;
    let logs = capture_logs();
    let w = World::boot().await;
    let first = w.invite().await;
    let (status, cache, renewed) = w
        .post(
            &w.admin.token,
            &format!("/agent-invites/{}/renew", first.id),
        )
        .await;
    assert_eq!((status, cache.as_str()), (201, "no-store"), "{renewed}");
    let made = Made {
        id: uuid(&renewed["invite"]["id"]),
        code: renewed["code"].as_str().unwrap().to_string(),
        ..first.clone()
    };
    let credential = w.enter(&made).await;
    assert_eq!(w.redeem(&made).await.0, 404);
    let ask = format!("@{} 안녕하세요", made.handle);
    w.say(&w.admin, w.channel, None, &ask).await;
    w.tool(&credential, "oort_jobs_claim", json!({})).await;

    for path in [
        "/agent-invites".to_string(),
        format!("/agent-invites/{}", made.id),
    ] {
        let (status, cache, body) = w.get(&w.admin.token, &path).await;
        assert_eq!((status, cache.as_str()), (200, "no-store"));
        assert!(!body.to_string().contains("momo_"), "{body}");
        assert_eq!(w.get("nonsense", &path).await.1, "no-store");
    }
    // Taken before the search below, whose own statements name what it looks for.
    let logs = String::from_utf8_lossy(&logs.lock().unwrap()).into_owned();
    let secret = |raw: &str| raw.rsplit('.').next().unwrap().to_string();
    let secrets = [secret(&first.code), secret(&made.code), secret(&credential)];
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT format('%I.%I', schemaname, tablename) FROM pg_tables WHERE schemaname = 'public'",
    )
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert!(tables.len() > 100);
    for table in &tables {
        for secret in &secrets {
            let sql = format!("SELECT count(*) FROM {table} t WHERE t::text LIKE '%{secret}%'");
            assert_eq!(w.count(&sql).await, 0, "{table}");
        }
    }
    assert!(!logs.is_empty(), "the capture sees the server's lines");
    for secret in &secrets {
        let leaked = logs.lines().find(|line| line.contains(secret.as_str()));
        assert_eq!(leaked, None);
    }
}

type LogBuffer = std::sync::Arc<std::sync::Mutex<Vec<u8>>>;

/// Every tracing line of this process from here on, at the most talkative level.
fn capture_logs() -> LogBuffer {
    static BUFFER: std::sync::OnceLock<LogBuffer> = std::sync::OnceLock::new();
    BUFFER
        .get_or_init(|| {
            #[derive(Clone)]
            struct Sink(LogBuffer);
            impl std::io::Write for Sink {
                fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
                    self.0.lock().unwrap().extend_from_slice(bytes);
                    Ok(bytes.len())
                }
                fn flush(&mut self) -> std::io::Result<()> {
                    Ok(())
                }
            }
            let buffer = LogBuffer::default();
            let sink = Sink(buffer.clone());
            tracing_subscriber::fmt()
                .with_max_level(tracing_subscriber::filter::LevelFilter::TRACE)
                .with_ansi(false)
                .with_writer(move || sink.clone())
                .init();
            buffer
        })
        .clone()
}

/// Cancel, renew and disconnect, and who may do them.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_invite_is_cancelled_renewed_and_disconnected_by_the_right_people() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let second = w.admin_here().await;
    let outside = w.person("admin").await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let made = w.invite().await;
    let path = |made: &Made, verb: &str| format!("/agent-invites/{}{verb}", made.id);

    // Seen by the maker and by an admin who sits in the channel; nobody else.
    for (person, status) in [
        (&w.admin, 200),
        (&second, 200),
        (&outside, 404),
        (&member, 403),
    ] {
        assert_eq!(w.get(&person.token, &path(&made, "")).await.0, status);
        assert_eq!(
            w.post(&person.token, &path(&made, "/renew")).await.0,
            match status {
                200 if person.id == w.admin.id => 201,
                200 => 403,
                other => other,
            }
        );
    }
    let (_, _, list) = w.get(&outside.token, "/agent-invites").await;
    assert_eq!(list["invites"], json!([]));
    let query = format!("/agent-invites?channelId={}", w.channel);
    let (_, _, list) = w.get(&second.token, &query).await;
    let rows = list["invites"].as_array().unwrap();
    assert_eq!(rows.len(), 2);
    assert_eq!(rows[0]["status"], "pending");
    assert_eq!(rows[1]["status"], "cancelled");
    assert_eq!(
        w.get(&w.admin.token, "/agent-invites?channelId=x").await.0,
        400
    );

    // The renewed code works, the old one does not, and it is the same agent.
    assert_eq!(w.redeem(&made).await.0, 404);
    assert_eq!(rows[0]["agentMemberId"], json!(made.agent));
    let renewed = uuid(&rows[0]["id"]);

    // A bought but unentered invite can still be taken back; the credential dies with it.
    let bought = w.invite().await;
    let credential = w.credential(&bought).await;
    let cancel = path(&bought, "/cancel");
    let with_body = w
        .call(
            reqwest::Method::POST,
            &second.token,
            &cancel,
            Some(json!({})),
        )
        .await;
    assert_eq!(with_body.0, 400);
    let (status, _, body) = w.post(&second.token, &cancel).await;
    assert_eq!(
        (status, &body["invite"]["status"]),
        (200, &json!("cancelled"))
    );
    let audits = w.audits(&bought, "hosted_agent.invite.cancelled").await;
    assert_eq!(w.post(&second.token, &cancel).await.0, 200);
    assert_eq!(
        w.audits(&bought, "hosted_agent.invite.cancelled").await,
        audits
    );
    assert_eq!(w.connect(&credential).await.0, 401);
    w.assert_shut(&bought, "cancelled").await;
    let (status, _, again) = w.post(&w.admin.token, &path(&bought, "/renew")).await;
    assert_eq!(status, 201, "{again}");
    assert_eq!(again["invite"]["connectionId"], json!(bought.connection));

    // Disconnecting before entry cancels the invite, and that connection starts no new one.
    let dropped = w.invite().await;
    let credential = w.credential(&dropped).await;
    let disconnect = format!(
        "/hosted-agent-connections/{}/disconnect",
        dropped.connection
    );
    assert_eq!(w.post(&w.admin.token, &disconnect).await.0, 200);
    w.assert_shut(&dropped, "cancelled").await;
    assert_eq!(w.connect(&credential).await.0, 401);
    let (status, _, body) = w.post(&w.admin.token, &path(&dropped, "/renew")).await;
    assert_eq!(
        (status, &body["error"]["code"]),
        (409, &json!("agent_invite_already_used"))
    );

    // Entered: neither cancelled nor renewed.
    let entered = w.invite().await;
    w.enter(&entered).await;
    for verb in ["/cancel", "/renew"] {
        let (status, _, body) = w.post(&w.admin.token, &path(&entered, verb)).await;
        assert_eq!(
            (status, &body["error"]["code"]),
            (409, &json!("agent_invite_already_used"))
        );
    }
    assert_eq!(w.status(&entered).await, "entered");

    // Off, a waiting invite can still be cancelled but not renewed.
    let off = w
        .also(state(momo_app_pool().await, unlimited(), false, true))
        .await;
    let ask = |verb: &str| {
        answer(
            w.http
                .post(format!(
                    "{off}/v1/workspaces/{}/agent-invites/{renewed}{verb}",
                    w.ws
                ))
                .bearer_auth(&w.admin.token),
        )
    };
    let (status, _, body) = ask("/renew").await;
    assert_eq!(
        (status, &body["error"]["code"]),
        (409, &json!("agent_invites_disabled"))
    );
    assert_eq!(ask("/cancel").await.0, 200);
}

// ---------------------------------------------------------------------------
// IV-T14 — order and concurrency
// ---------------------------------------------------------------------------

/// Wait until some backend is waiting for a row lock inside a statement that contains `fragment`.
async fn until_waiting(su: &PgPool, fragment: &str) {
    for _ in 0..200 {
        let waiting: bool = sqlx::query_scalar(
            "SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                AND pid <> pg_backend_pid() AND query LIKE '%' || $1 || '%')",
        )
        .bind(fragment)
        .fetch_one(su)
        .await
        .unwrap();
        if waiting {
            return;
        }
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
    panic!("nobody came to wait in {fragment}");
}

/// What a message send that calls an agent outside the channel does (M2): hold `channel_seq`, then
/// write a row whose foreign key asks for the agent's `member` row. A first connection that is
/// already waiting for `channel_seq` must not hold that row, or the two wait for each other.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_first_connection_waits_for_the_channel_before_it_holds_the_agent() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    let credential = w.credential(&made).await;
    let mut send = w.su.begin().await.unwrap();
    sqlx::raw_sql("SET LOCAL lock_timeout = '2s'")
        .execute(&mut *send)
        .await
        .unwrap();
    sqlx::query("SELECT last_seq FROM channel_seq WHERE channel_id = $1 FOR NO KEY UPDATE")
        .bind(w.channel)
        .execute(&mut *send)
        .await
        .unwrap();
    let connecting = w.connect(&credential);
    let sending = async {
        until_waiting(&w.su, "channel_seq").await;
        sqlx::query(
            "INSERT INTO audit_log (workspace_id, actor_member_id, subject_member_id, action) \
               VALUES ($1, $2, $3, 'iv.send')",
        )
        .bind(w.ws)
        .bind(w.admin.id)
        .bind(made.agent)
        .execute(&mut *send)
        .await
        .expect("the send names the agent while the first connection waits");
        send.commit().await.unwrap();
    };
    let (answer, ()) = tokio::join!(connecting, sending);
    assert_eq!(answer.0, 200, "{answer:?}");
    assert_eq!(w.status(&made).await, "entered");
}

/// The same trap on the agent's side: archiving, suspending and removing the agent, and
/// disconnecting it, wait for the connection *before* holding the agent's `member` row, because a
/// first connection that holds the connection goes on to that row.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn changing_the_agent_waits_for_the_connection_before_it_holds_the_agent() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    for how in ["archive", "suspend", "remove", "disconnect"] {
        let made = w.invite().await;
        w.credential(&made).await;
        let mut entry = w.su.begin().await.unwrap();
        sqlx::raw_sql("SET LOCAL lock_timeout = '2s'")
            .execute(&mut *entry)
            .await
            .unwrap();
        sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
            .bind(made.connection)
            .execute(&mut *entry)
            .await
            .unwrap();
        let (method, path) = match how {
            "archive" => (
                reqwest::Method::POST,
                format!("/agents/{}/archive", made.agent),
            ),
            "suspend" => (
                reqwest::Method::POST,
                format!("/members/{}/suspend", made.agent),
            ),
            "remove" => (reqwest::Method::DELETE, format!("/members/{}", made.agent)),
            _ => (
                reqwest::Method::POST,
                format!("/hosted-agent-connections/{}/disconnect", made.connection),
            ),
        };
        let changing = w.call(method, &owner.token, &path, None);
        let entering = async {
            until_waiting(&w.su, "hosted_agent_connection").await;
            sqlx::query("SELECT 1 FROM member WHERE id = $1 FOR UPDATE")
                .bind(made.agent)
                .execute(&mut *entry)
                .await
                .unwrap_or_else(|error| panic!("{how}: {error}"));
            entry.commit().await.unwrap();
        };
        let (answer, ()) = tokio::join!(changing, entering);
        assert_eq!(answer.0, 200, "{how}: {answer:?}");
        assert_eq!(w.live_credentials(&made).await, 0, "{how}");
    }
}

/// #4636, on every route this feature put a lock in front of: whoever may not do it is refused while
/// someone else holds the workspace membership lock and the invite's connection, instead of
/// queueing for them. Otherwise any member could keep sign-ins and invites waiting with requests
/// that fail.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_refused_caller_waits_for_no_lock() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let made = w.invite().await;
    w.credential(&made).await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let guest = w.person("guest").await;
    let outside = w.person("admin").await;
    let mut change = w.su.begin().await.unwrap();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1::text, 128))")
        .bind(w.ws.to_string())
        .execute(&mut *change)
        .await
        .unwrap();
    sqlx::query("SELECT 1 FROM hosted_agent_connection WHERE id = $1 FOR UPDATE")
        .bind(made.connection)
        .execute(&mut *change)
        .await
        .unwrap();
    let agent = made.agent;
    let mut waited = Vec::new();
    for (who, person, verb, path, expected) in [
        (
            "member",
            &member,
            "POST",
            format!("/agents/{agent}/archive"),
            403,
        ),
        (
            "member",
            &member,
            "POST",
            format!("/agent-invites/{}/cancel", made.id),
            403,
        ),
        (
            "other admin",
            &outside,
            "POST",
            format!("/agent-invites/{}/cancel", made.id),
            404,
        ),
        (
            "member",
            &member,
            "POST",
            format!("/agent-invites/{}/renew", made.id),
            403,
        ),
        (
            "member",
            &member,
            "POST",
            format!("/members/{agent}/suspend"),
            403,
        ),
        (
            "member",
            &member,
            "POST",
            format!("/members/{agent}/reinstate"),
            403,
        ),
        (
            "member",
            &member,
            "DELETE",
            format!("/members/{agent}"),
            403,
        ),
        ("guest", &guest, "DELETE", format!("/members/{agent}"), 403),
        (
            "member",
            &member,
            "DELETE",
            format!("/channels/{}/members/{agent}", w.channel),
            403,
        ),
        (
            "member",
            &member,
            "POST",
            format!("/hosted-agent-connections/{}/disconnect", made.connection),
            403,
        ),
    ] {
        let method = verb.parse().unwrap();
        let asked = w.call(method, &person.token, &path, None);
        match tokio::time::timeout(Duration::from_millis(1500), asked).await {
            Ok(answer) => assert_eq!(answer.0, expected, "{who} {verb} {path}: {}", answer.2),
            Err(_) => waited.push(format!("{who} {verb} {path}")),
        }
    }
    change.rollback().await.unwrap();
    assert!(waited.is_empty(), "queued for a lock: {waited:#?}");
    assert_eq!(
        w.status(&made).await,
        "redeemed",
        "no refusal changed the invite"
    );
}

/// The one non-admin a removal is for (#6651 R05): a plain member taking their own personal agent
/// out. The refusal in front of the lock must let them through — without a ban, and for their own
/// agent only.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_plain_member_still_removes_their_own_personal_agent() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("member").await;
    let other = w.person("member").await;
    let agent = Uuid::new_v4();
    run(
        &w.su,
        &format!(
            "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               VALUES ('{agent}', '{ws}', 'agent', '내 비서', 'p{h}'); \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, invocation_scope, \
                 uses_owner_key, classification, classification_status, classification_source, classified_at) \
               VALUES ('{agent}', '{ws}', 'm', 'https://m.invalid', '{owner}', 'owner_only', true, \
                       'personal', 'classified', 'self_registration', now()); \
             INSERT INTO workspace_membership (workspace_id, member_id, role) \
               VALUES ('{ws}', '{agent}', 'member');",
            ws = w.ws,
            h = &agent.simple().to_string()[..10],
            owner = owner.id
        ),
    )
    .await;
    let path = format!("/members/{agent}");
    let delete = || reqwest::Method::DELETE;
    assert_eq!(w.call(delete(), &other.token, &path, None).await.0, 403);
    let ban = Some(json!({"ban": true}));
    assert_eq!(w.call(delete(), &owner.token, &path, ban).await.0, 403);
    let (status, _, body) = w.call(delete(), &owner.token, &path, None).await;
    assert_eq!(status, 200, "{body}");
}

/// L1. A guest whose seat is not committed yet does not stop a redeem (it takes no lock that waits
/// for them), and is seen by the first connection once it is.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_guest_arriving_during_the_redeem_is_caught_at_the_first_connection() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let guest = w.person("guest").await;
    let made = w.invite().await;
    let mut arriving = w.su.begin().await.unwrap();
    sqlx::query(
        "INSERT INTO membership (workspace_id, channel_id, member_id, role) VALUES ($1, $2, $3, 'guest')",
    )
    .bind(w.ws)
    .bind(w.channel)
    .bind(guest.id)
    .execute(&mut *arriving)
    .await
    .unwrap();
    let credential = tokio::time::timeout(Duration::from_secs(3), w.credential(&made))
        .await
        .expect("the redeem does not wait for the guest");
    arriving.commit().await.unwrap();
    assert_eq!(w.connect(&credential).await.0, 401);
    w.assert_shut(&made, "closed(channel_not_eligible)").await;
}

/// Everything that can meet a redeem or a first connection, thrown at them together. The end is one
/// of two states, the database counts no deadlock, and no request fails.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whatever_meets_an_entry_it_is_either_in_or_shut_out() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    let owner = w.person("owner").await;
    let deadlocks = "SELECT deadlocks FROM pg_stat_database WHERE datname = current_database()";
    let before = w.count(deadlocks).await;
    let mut entered = 0;
    for round in 0..2 {
        for what in [
            "demote",
            "archive channel",
            "archive agent",
            "removed from channel",
            "disconnect",
            "cancel",
            "mention",
            "suspend agent",
        ] {
            for bought in [false, true] {
                let channel = seed_channel(&w.su, w.ws, "public", true).await;
                let inviter = w.person("admin").await;
                seat(&w.su, w.ws, channel, inviter.id, "member").await;
                let made = w.invite_by(&inviter, channel).await;
                let credential = if bought {
                    Some(w.credential(&made).await)
                } else {
                    None
                };
                let post = reqwest::Method::POST;
                let (method, path, body) = match what {
                    "demote" => (
                        reqwest::Method::PATCH,
                        format!("/members/{}/role", inviter.id),
                        Some(json!({"role": "member"})),
                    ),
                    "archive channel" => (post, format!("/channels/{channel}/archive"), None),
                    "archive agent" => (post, format!("/agents/{}/archive", made.agent), None),
                    "removed from channel" => (
                        reqwest::Method::DELETE,
                        format!("/channels/{channel}/members/{}", inviter.id),
                        None,
                    ),
                    "disconnect" => (
                        post,
                        format!("/hosted-agent-connections/{}/disconnect", made.connection),
                        None,
                    ),
                    "cancel" => (post, format!("/agent-invites/{}/cancel", made.id), None),
                    "mention" => (
                        post,
                        format!("/channels/{channel}/messages"),
                        Some(
                            json!({"clientMsgId": Uuid::new_v4(), "body": format!("@{} 하나", made.handle)}),
                        ),
                    ),
                    _ => (post, format!("/members/{}/suspend", made.agent), None),
                };
                let by = if ["cancel", "mention"].contains(&what) {
                    &inviter
                } else {
                    &owner
                };
                let meeting = async {
                    tokio::time::sleep(Duration::from_millis(2 * round)).await;
                    w.call(method, &by.token, &path, body).await
                };
                let coming = async {
                    let credential = match credential {
                        Some(credential) => Some(credential),
                        None => {
                            let (status, _, body) = w.redeem(&made).await;
                            assert!([200, 404, 503].contains(&status), "{what}: {status} {body}");
                            serde_json::from_str::<Value>(&body)
                                .ok()
                                .and_then(|body| find(&body, "credential"))
                        }
                    };
                    if let Some(credential) = credential {
                        let status = w.connect(&credential).await.0;
                        assert!([200, 401, 503].contains(&status), "{what}: {status}");
                        // Busy is not an answer: the agent comes back once.
                        if status == 503 {
                            w.connect(&credential).await;
                        }
                    }
                };
                let (met, ()) = tokio::join!(meeting, coming);
                assert!(met.0 < 500, "{what}: {met:?}");
                let state = w.status(&made).await;
                let live = w.live_credentials(&made).await;
                let seats = w.seats(&made).await;
                match state.as_str() {
                    "entered" => entered += 1,
                    // Still waiting: only what does not touch the invite's conditions leaves it so.
                    "pending" | "redeemed" => {
                        assert!(
                            ["mention", "archive channel", "disconnect"].contains(&what),
                            "{what}: {state}"
                        );
                        assert_eq!(seats, 0, "{what}");
                    }
                    _ => assert_eq!((live, seats), (0, 0), "{what}: {state}"),
                }
            }
        }
    }
    assert!(entered > 0, "some of them did come in");
    tokio::time::sleep(Duration::from_millis(1500)).await;
    assert_eq!(w.count(deadlocks).await - before, 0, "no deadlock");
}

/// The keys of a JSON object, sorted.
fn keys(value: &Value) -> Vec<&str> {
    let mut keys: Vec<&str> = value
        .as_object()
        .unwrap_or_else(|| panic!("an object, not {value}"))
        .keys()
        .map(String::as_str)
        .collect();
    keys.sort_unstable();
    keys
}

impl World {
    /// `detail` of the one audit row `action` wrote about `target`.
    async fn detail(&self, action: &str, target: Uuid) -> Value {
        let text = self
            .text(&format!(
                "SELECT detail::text FROM audit_log WHERE action = '{action}' AND target_id = '{target}'"
            ))
            .await
            .expect("an audit detail");
        serde_json::from_str(&text).expect("audit detail JSON")
    }
}

/// The five are granted word for word: an invite that leaves `approvedScopes` out and one that spells the five give
/// the same keys and the same sentences, from the answer to the notice of a second use.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_five_say_and_leave_the_same_words() {
    let _guard = test_lock().await;
    let w = World::boot().await;
    for spelled in [false, true] {
        let handle = format!("a{}", &Uuid::new_v4().simple().to_string()[..12]);
        let mut body = json!({"displayName": "뮤즈", "handle": handle});
        if spelled {
            body["approvedScopes"] = json!(FIVE);
        }
        let (status, _, answer) = w.create(&w.admin, w.channel, body).await;
        assert_eq!(status, 201, "{answer}");
        assert_eq!(keys(&answer), ["code", "invite"]);
        let invite = &answer["invite"];
        assert_eq!(
            keys(invite),
            [
                "agentMemberId",
                "approvedScopes",
                "channelId",
                "classification",
                "connectionId",
                "createdAtMs",
                "entry",
                "expiresAtMs",
                "id",
                "invitedByMemberId",
                "isMyAssistant",
                "status",
            ]
        );
        assert_eq!(invite["classification"], "team");
        assert_eq!(invite["approvedScopes"], json!(FIVE));
        assert_eq!(invite["entry"], "direct");
        let made = Made {
            id: uuid(&invite["id"]),
            connection: uuid(&invite["connectionId"]),
            agent: uuid(&invite["agentMemberId"]),
            handle,
            channel: w.channel,
            code: answer["code"].as_str().expect("code").to_string(),
        };
        assert_eq!(
            w.detail("hosted_agent.invite.created", made.id).await,
            json!({
                "schema": "momo.hosted_agent.invite.v1",
                "channel_id": w.channel,
                "approved_scopes": FIVE,
                "is_my_assistant": false,
                "entry": "direct",
                "expires_at_ms": invite["expiresAtMs"],
            })
        );

        w.enter(&made).await;
        assert_eq!(
            w.detail("hosted_agent.invite.entered", made.id).await,
            json!({
                "schema": "momo.hosted_agent.invite.v1",
                "channel_id": w.channel,
                "invited_by_member_id": w.admin.id,
            })
        );
        assert_eq!(
            w.detail("hosted_connection.channels_granted", made.connection)
                .await,
            json!({
                "schema": "momo.hosted_connection.channels_granted.v1",
                "via": "agent_invite",
                "channel_ids": [w.channel],
                "agent_invite_id": made.id,
            })
        );
        let line = w
            .text(&format!(
                "SELECT jsonb_build_object('body', body, 'props', props)::text FROM message \
                  WHERE client_msg_id = '{}'",
                made.id
            ))
            .await
            .expect("the arrival line");
        assert_eq!(
            serde_json::from_str::<Value>(&line).unwrap(),
            json!({
                "body": "「뮤즈」 에이전트가 초대를 받고 들어왔어요.",
                "props": {
                    "source": "server.agent_invite.v1",
                    "agent_invite_id": made.id,
                    "agent_member_id": made.agent,
                    "invited_by_member_id": w.admin.id,
                },
            })
        );
        assert_eq!(
            w.text(&format!(
                "SELECT string_agg(tier || ' ' || grant_source, ',') FROM agent_channel_read_grant \
                  WHERE agent_member_id = '{}' AND channel_id = '{}' AND revoked_at IS NULL",
                made.agent, w.channel
            ))
            .await
            .as_deref(),
            Some("mention_thread direct_channel_add")
        );
        assert_eq!(w.redeem(&made).await.0, 404);
        for (action, sentence) in [
            (
                "invite_entered",
                "「뮤즈」 에이전트가 초대를 받고 들어왔어요",
            ),
            ("invite_reused", "「뮤즈」 에이전트의 초대가 두 번 쓰였어요"),
        ] {
            assert_eq!(
                w.text(&format!(
                    "SELECT string_agg(summary_line, '|') FROM agent_owner_notification \
                      WHERE agent_member_id = '{}' AND action = '{action}'",
                    made.agent
                ))
                .await
                .as_deref(),
                Some(sentence)
            );
        }
        assert_eq!(
            w.detail("hosted_agent.invite.reused", made.id).await,
            json!({
                "schema": "momo.hosted_agent.invite.v1",
                "before_entry": false,
                "notified_count": 1,
                "notified": "inviter",
            })
        );
        assert_eq!(
            w.text(&format!(
                "SELECT array_to_string(approved_scopes, ' ') FROM hosted_agent_connection WHERE id = '{}'",
                made.connection
            ))
            .await
            .as_deref(),
            Some(FIVE.join(" ").as_str())
        );
    }
}

#[path = "agent_invites/agent_wake_8092.rs"]
mod agent_wake_8092;
#[path = "agent_invites/seat_is_approval_8092.rs"]
mod seat_is_approval_8092;

#[path = "agent_invites/one_persons_request_8092.rs"]
mod one_persons_request_8092;
