//! #8175 (ADR-0241) — one workspace behind a running server, for the tests of reports and of the desk that handles them.
//! `#[path]`-included by the test binaries that use it.
#![allow(dead_code)]

use std::collections::BTreeSet;
use std::io;
use std::net::TcpListener;
use std::process::{Child, Command};
use std::sync::{Arc, Mutex};

use momo_db::sqlx::{self, postgres::PgConnectOptions};
use momo_db::tenant::REQUEST_HUMAN_MEMBER;
use momo_db::{with_tenant_tx, PgPool};
use momo_server::config::{AgentGatewayMode, AgentGatewaySettings, AgentPortConfig};
use momo_server::AppState;
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_password, momo_app_pool_with_max,
    superuser_pool_with_max,
};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

use crate::common::{serve_state_with_connect_info, DEFAULT_REALTIME_URL, TEST_JWT_SECRET};

pub const CONTACT: &str = "mailto:operator@example.com";
pub const MCP: &str = "/v1/mcp/agent-port";
pub const PORT_SCOPES: &str =
    "ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write',\
                                 'agent:jobs:read','agent:runs:callback']::text[]";

// ---- a workspace -------------------------------------------------------------------------------------------------

pub struct Person {
    pub id: Uuid,
    pub jwt: String,
}

pub struct Bot {
    pub id: Uuid,
    pub handle: String,
    pub bearer: String,
}

/// One workspace behind a running server. Everybody sits in `room`.
pub struct World {
    pub su: PgPool,
    pub app: PgPool,
    pub http: reqwest::Client,
    pub base: String,
    pub ws: Uuid,
    pub owner: Person,
    pub admin: Person,
    pub other_admin: Person,
    pub member: Person,
    pub other_member: Person,
    pub guest: Person,
    /// A team agent somebody runs outside, connected for `room` and `group`.
    pub bot: Bot,
    /// A team agent that writes over REST with a credential of its own.
    pub script: Bot,
    pub room: Uuid,
    /// Public. The two members, the guest and `script` are not in it, and `bot` may not read or write here yet.
    pub hall: Uuid,
    /// Private: the owner and `admin`.
    pub closed: Uuid,
    /// A group conversation of `member`, `admin` and `bot`.
    pub group: Uuid,
}

pub struct Reply {
    pub status: u16,
    /// The body as it was sent, so that two answers can be compared letter by letter.
    pub text: String,
    pub body: Value,
}

pub async fn exec(pool: &PgPool, sql: &str) {
    sqlx::raw_sql(sql)
        .execute(pool)
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"));
}

pub async fn one<T>(pool: &PgPool, sql: &str) -> T
where
    T: Send + Unpin + for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
{
    sqlx::query_scalar(sql)
        .fetch_one(pool)
        .await
        .unwrap_or_else(|e| panic!("{e}: {sql}"))
}

pub fn message(id: Uuid) -> Value {
    json!({"kind": "message", "id": id})
}

pub fn member(id: Uuid) -> Value {
    json!({"kind": "member", "id": id})
}

pub async fn seat_person(su: &PgPool, ws: Uuid, name: &str, role: &str) -> Person {
    let id = Uuid::new_v4();
    let tag = &id.simple().to_string()[..10];
    let jwt = momo_auth::sign_access(id, ws, &[], TEST_JWT_SECRET)
        .expect("sign an access token")
        .token;
    exec(su, &format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{id}', '{ws}', 'human', '{name}', '{name}-{tag}'); \
         INSERT INTO human (member_id, workspace_id, email, email_verified) VALUES ('{id}', '{ws}', '{id}@report.test', true); \
         INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', '{role}'); \
         INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
           VALUES ('{ws}', 'session', '{id}', digest('{jwt}', 'sha256'), ARRAY[]::text[], 'report-test');"
    ))
    .await;
    Person { id, jwt }
}

pub async fn seat_agent(su: &PgPool, ws: Uuid, owner: Uuid, name: &str, hosted: bool) -> Bot {
    let id = Uuid::new_v4();
    let handle = format!("{name}{}", &id.simple().to_string()[..8]);
    let bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    // An agent that runs outside is told by exactly these three (`hosted_agent_connection`'s own guard).
    let (model, base_url, config) = if hosted {
        (
            "hosted-agent",
            "https://hosted-agent.invalid/disabled",
            r#"{"execution_mode":"hosted_dial_in"}"#,
        )
    } else {
        ("m", "https://agent.invalid", "{}")
    };
    exec(su, &format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{id}', '{ws}', 'agent', '{name}', '{handle}'); \
         INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, config, classification, \
                            classification_status, classification_source, classified_at) \
           VALUES ('{id}', '{ws}', '{model}', '{base_url}', '{owner}', '{config}', 'team', 'classified', 'team_registration', now()); \
         INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{id}', 'member'); \
         INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) VALUES ('{id}', '{ws}', '{owner}', false);"
    ))
    .await;
    if !hosted {
        exec(su, &format!(
            "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
               VALUES ('{ws}', 'agent_bearer', '{id}', digest('{bearer}', 'sha256'), ARRAY['messages:write','messages:read']::text[], 'report-test');"
        ))
        .await;
    }
    Bot { id, handle, bearer }
}

pub async fn channel(su: &PgPool, ws: Uuid, kind: &str, people: &[Uuid]) -> Uuid {
    let id = Uuid::new_v4();
    let (name, key) = match kind {
        "dm" => ("NULL".to_string(), format!("'test:{}'", id.simple())),
        _ => (format!("'c-{}'", id.simple()), "NULL".to_string()),
    };
    exec(su, &format!(
        "INSERT INTO channel (id, workspace_id, kind, name, dm_key, browse_listed) VALUES ('{id}', '{ws}', '{kind}', {name}, {key}, '{kind}' = 'public'); \
         INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ('{id}', '{ws}', 0);"
    ))
    .await;
    for person in people {
        seat(su, ws, id, *person).await;
    }
    id
}

pub async fn seat(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid) {
    exec(su, &format!(
        "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{channel}', '{member}')"
    ))
    .await;
}

pub fn state_over(app: &PgPool, contact: Option<&str>) -> AppState {
    AppState::new(
        app.clone(),
        TEST_JWT_SECRET.to_string(),
        DEFAULT_REALTIME_URL.to_string(),
    )
    .with_group_dm_enabled(true)
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_operator_contact_url(contact.map(str::to_string))
}

impl World {
    pub async fn new() -> World {
        Self::with_contact(Some(CONTACT)).await
    }

    pub async fn with_contact(contact: Option<&str>) -> World {
        ensure_schema_and_roles();
        let su = superuser_pool_with_max(6).await;
        let app = momo_app_pool_with_max(20).await;
        let ws = Uuid::new_v4();
        exec(
            &su,
            &format!(
                "INSERT INTO workspace (id, slug, name) VALUES ('{ws}', 'rep-{}', 'report')",
                ws.simple()
            ),
        )
        .await;
        let owner = seat_person(&su, ws, "owner", "owner").await;
        let admin = seat_person(&su, ws, "admin", "admin").await;
        let other_admin = seat_person(&su, ws, "other-admin", "admin").await;
        let member = seat_person(&su, ws, "member", "member").await;
        let other_member = seat_person(&su, ws, "other-member", "member").await;
        let guest = seat_person(&su, ws, "guest", "guest").await;
        let bot = seat_agent(&su, ws, owner.id, "bot", true).await;
        let script = seat_agent(&su, ws, owner.id, "script", false).await;
        let room = channel(
            &su,
            ws,
            "public",
            &[
                owner.id,
                admin.id,
                other_admin.id,
                member.id,
                other_member.id,
                guest.id,
                bot.id,
                script.id,
            ],
        )
        .await;
        let hall = channel(
            &su,
            ws,
            "public",
            &[owner.id, admin.id, other_admin.id, bot.id],
        )
        .await;
        let closed = channel(&su, ws, "private", &[owner.id, admin.id]).await;
        let group = channel(&su, ws, "dm", &[member.id, admin.id, bot.id]).await;
        let (link, token, by, id) = (Uuid::new_v4(), Uuid::new_v4(), owner.id, bot.id);
        exec(&su, &format!(
            "INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, detected_by, \
                                                  confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
               VALUES ('{link}', '{ws}', '{id}', 'detected', now(), now(), '{by}', '{by}', now(), ARRAY['{room}','{group}']::uuid[], {PORT_SCOPES}, '{by}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{token}', '{ws}', 'agent_bearer', '{id}', digest('{}', 'sha256'), {PORT_SCOPES}, 'report-test', 'hosted_active', '{link}', '{MCP}', '{by}'); \
             UPDATE hosted_agent_connection SET status = 'active', active_token_id = '{token}', proved_at = now(), proved_by = '{id}' WHERE id = '{link}';",
            bot.bearer
        ))
        .await;
        let world = World {
            base: serve_state_with_connect_info(state_over(&app, contact)).await,
            http: reqwest::Client::new(),
            su,
            app,
            ws,
            owner,
            admin,
            other_admin,
            member,
            other_member,
            guest,
            bot,
            script,
            room,
            hall,
            closed,
            group,
        };
        // The agent was asked into the group, and both people in it said yes.
        let asked = world.say(&world.member.jwt, group, None, "come in").await;
        exec(&world.su, &format!(
            "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, required_human_ids, \
                                             expires_at, admitted_at, admitted_after_seq) \
             VALUES ('{ws}', '{group}', '{id}', '{0}', '{asked}', ARRAY['{0}','{1}']::uuid[], now() + interval '1 day', now(), 1)",
            world.member.id, world.admin.id
        ))
        .await;
        world
    }

    /// The same workspace behind a server whose jobs an app takes and finishes (`AGENT_GATEWAY_MODE=gateway`).
    pub async fn behind_a_gateway(mut self) -> World {
        let state = state_over(&self.app, Some(CONTACT)).with_agent_gateway(AgentGatewaySettings {
            mode: AgentGatewayMode::Gateway,
            ..AgentGatewaySettings::default()
        });
        self.base = serve_state_with_connect_info(state).await;
        self
    }

    // ---- requests ------------------------------------------------------------------------------------------------

    /// Every answer about reports is kept by nobody on the way. The files of a case say so in their own words.
    pub async fn call(
        &self,
        token: &str,
        method: Method,
        path: &str,
        body: Option<Value>,
    ) -> Reply {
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
        let response = request.send().await.expect("an answer");
        let status = response.status().as_u16();
        if path.starts_with("/moderation/") {
            let stored = response.headers().get("cache-control");
            let stored = stored.and_then(|v| v.to_str().ok());
            let a_file = path.contains("/files/") && status == 200;
            assert!(
                stored == Some("no-store")
                    || a_file && stored == Some("private, no-store, no-transform"),
                "{status} {path}: {stored:?}"
            );
        }
        let text = response.text().await.expect("a body");
        let body = serde_json::from_str(&text).unwrap_or(Value::Null);
        Reply { status, text, body }
    }

    /// A developer token of this person's own.
    pub async fn developer_of(&self, who: Uuid) -> String {
        let ws = self.ws;
        with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let card = momo_auth::NewDevCard {
                    label: "report-test".to_string(),
                    tool: momo_auth::DevTool::Cli,
                    scopes: ["dev:channels:read", "dev:messages:read", "dev:inbox:read"]
                        .map(String::from)
                        .to_vec(),
                    channel_ids: None,
                    expires_in_days: 7,
                };
                let policy = momo_auth::WorkspaceDevAccessPolicy::default_unconfigured();
                let card =
                    momo_auth::issue_dev_card_with_policy_in_tx(conn, ws, who, &card, &policy)
                        .await?;
                Ok(card.unwrap_or_else(|refusal| panic!("{refusal:?}")).secret)
            })
        })
        .await
        .expect("a developer token")
    }

    pub async fn check(&self, who: &Person, target: &Value) -> Reply {
        let body = json!({"target": target});
        self.call(
            &who.jwt,
            Method::POST,
            "/moderation/reports/check",
            Some(body),
        )
        .await
    }

    pub async fn try_report(
        &self,
        who: &Person,
        target: &Value,
        reason: &str,
        note: Option<&str>,
    ) -> Reply {
        let mut body = json!({"target": target, "reason": reason});
        if let Some(note) = note {
            body["note"] = json!(note);
        }
        self.call(&who.jwt, Method::POST, "/moderation/reports", Some(body))
            .await
    }

    /// A report that somebody can see.
    pub async fn report(&self, who: &Person, target: &Value) -> Value {
        let reply = self.try_report(who, target, "spam", None).await;
        assert_eq!(
            (reply.status, &reply.body["sent"]),
            (200, &json!(true)),
            "{}",
            reply.text
        );
        reply.body
    }

    pub async fn mine(&self, who: &Person) -> Reply {
        let reply = self
            .call(&who.jwt, Method::GET, "/moderation/reports/mine", None)
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply
    }

    pub async fn say(&self, token: &str, channel: Uuid, root: Option<Uuid>, body: &str) -> Uuid {
        let mut request = json!({"clientMsgId": Uuid::new_v4(), "body": body});
        if let Some(root) = root {
            request["rootId"] = json!(root);
        }
        self.post(token, channel, request).await
    }

    pub async fn post(&self, token: &str, channel: Uuid, request: Value) -> Uuid {
        let reply = self
            .call(
                token,
                Method::POST,
                &format!("/channels/{channel}/messages"),
                Some(request),
            )
            .await;
        assert_eq!(reply.status, 201, "{}", reply.text);
        serde_json::from_value(reply.body["id"].clone()).expect("a message id")
    }

    /// `script` writes a line of its own again, the way it writes a growing answer.
    pub async fn stream(&self, message: Uuid, body: &str) {
        let slice = json!({"body": body, "stream": {"rev": 1, "final": true}});
        let path = format!("/messages/{message}");
        let reply = self
            .call(&self.script.bearer, Method::PATCH, &path, Some(slice))
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
    }

    /// One tool call of the agent that runs outside.
    pub async fn tool(&self, name: &str, arguments: Value) -> Value {
        let answer = self.try_tool(name, arguments).await;
        assert!(
            answer.get("error").is_none() && answer["result"]["isError"] != json!(true),
            "{name}: {answer}"
        );
        answer["result"]["structuredContent"].clone()
    }

    /// The whole answer, a refusal too.
    pub async fn try_tool(&self, name: &str, arguments: Value) -> Value {
        let version = "2026-07-28";
        self.http
            .post(format!("{}{MCP}", self.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", version)
            .header("mcp-method", "tools/call")
            .header("mcp-name", name)
            .bearer_auth(&self.bot.bearer)
            .json(&json!({
                "jsonrpc": "2.0", "id": "1", "method": "tools/call",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": version,
                        "io.modelcontextprotocol/clientCapabilities": {}
                    },
                    "name": name, "arguments": arguments,
                }
            }))
            .send()
            .await
            .expect("tools/call")
            .json()
            .await
            .expect("a JSON-RPC body")
    }

    /// The outside agent posts by itself: nothing says who asked.
    pub async fn bot_posts(&self, channel: Uuid, body: &str, lease: Option<&str>) -> Uuid {
        let mut arguments =
            json!({"channelId": channel, "clientMsgId": Uuid::new_v4(), "body": body});
        if let Some(lease) = lease {
            arguments["leaseHandle"] = json!(lease);
        }
        let posted = self.tool("oort_message_post", arguments).await;
        serde_json::from_value(posted["messageId"].clone()).expect("a message id")
    }

    /// Take the one job that waits.
    pub async fn claim(&self) -> String {
        let claimed = self.tool("oort_jobs_claim", json!({"limit": 10})).await;
        let jobs = claimed["jobs"].as_array().expect("jobs");
        assert_eq!(jobs.len(), 1, "one job waits: {claimed}");
        jobs[0]["leaseHandle"]
            .as_str()
            .expect("a lease")
            .to_string()
    }

    /// Finish it. The answer is written by the server, for the lease it gave out.
    pub async fn finish(&self, lease: &str) -> Uuid {
        let body = format!("answer {}", Uuid::new_v4().simple());
        self.tool(
            "oort_run_complete",
            json!({"leaseHandle": lease, "status": "succeeded", "body": body}),
        )
        .await;
        one(
            &self.su,
            &format!("SELECT id FROM message WHERE body = '{body}'"),
        )
        .await
    }

    /// `who` calls the outside agent in `room` and gets this answer.
    pub async fn answer_to(&self, who: &Person) -> Uuid {
        self.say(
            &who.jwt,
            self.room,
            None,
            &format!("@{} help", self.bot.handle),
        )
        .await;
        let lease = self.claim().await;
        self.finish(&lease).await
    }

    // ---- what the server's other processes write -------------------------------------------------------------------

    /// A line as it is stored, by whoever and with whatever it carries.
    pub async fn stored(
        &self,
        author: Uuid,
        run: Option<Uuid>,
        props: Value,
        sent_via: Option<&str>,
    ) -> Uuid {
        sqlx::query_scalar(
            "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $2 RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, run_id, props, sent_via) \
             SELECT $1, $2, $3, 'a stored line', s.last_seq, 0, $4, $5, $6 FROM s RETURNING id",
        )
        .bind(self.ws)
        .bind(self.room)
        .bind(author)
        .bind(run)
        .bind(props)
        .bind(sent_via)
        .fetch_one(&self.su)
        .await
        .expect("store a line")
    }

    /// A run of `agent` whose key says what started it.
    pub async fn run(
        &self,
        agent: Uuid,
        key: &str,
        trigger: Option<Uuid>,
        parent: Option<Uuid>,
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, idempotency_key, trigger_message_id, parent_run_id, \
                                    depth, status, finished_at) \
             VALUES ($1, $2, $3, $4, $5, $6, CASE WHEN $6 IS NULL THEN 0 ELSE 1 END, 'succeeded', now()) RETURNING id",
        )
        .bind(self.ws)
        .bind(agent)
        .bind(self.room)
        .bind(key)
        .bind(trigger)
        .bind(parent)
        .fetch_one(&self.su)
        .await
        .expect("store a run")
    }

    /// The worker's answer to a run, marked as the worker marks it.
    pub async fn worked(&self, agent: Uuid, run: Uuid) -> Uuid {
        self.stored(
            agent,
            Some(run),
            json!({"source": "agent_worker.final_text.v0"}),
            None,
        )
        .await
    }

    // ---- what is left behind ---------------------------------------------------------------------------------------

    /// `sql` as momo_app, with this person bound as the server binds them.
    pub async fn read_as(&self, who: Uuid, sql: String) -> Vec<String> {
        let read = with_tenant_tx(&self.app, self.ws, move |conn| {
            Box::pin(async move { Ok(sqlx::query_scalar(&sql).fetch_all(&mut *conn).await?) })
        });
        REQUEST_HUMAN_MEMBER
            .scope(who, read)
            .await
            .expect("read as momo_app")
    }

    /// The cases about `target` this person can see. `true`: with the reporter's name.
    pub async fn sees(&self, who: &Person, target: Uuid) -> Vec<bool> {
        self.read_as(who.id, format!(
            "SELECT names_shown::text FROM moderation_case WHERE target_id = '{target}' ORDER BY names_shown DESC"
        ))
        .await
        .into_iter()
        .map(|shown| shown == "true")
        .collect()
    }

    /// Who is kept out of the cases about `target`.
    pub async fn kept_out(&self, target: Uuid) -> BTreeSet<Uuid> {
        let people: Vec<Uuid> = sqlx::query_scalar(
            "SELECT DISTINCT unnest(hidden_from) FROM moderation_case WHERE target_id = $1",
        )
        .bind(target)
        .fetch_all(&self.su)
        .await
        .expect("hidden_from");
        people.into_iter().collect()
    }

    /// Cases, reports and reporter lines about `target`.
    pub async fn rows_about(&self, target: Uuid) -> String {
        one(&self.su, &format!(
            "SELECT concat_ws(' ', (SELECT count(*) FROM moderation_case WHERE target_id = '{target}'), \
                                   (SELECT count(*) FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{target}'), \
                                   (SELECT count(*) FROM moderation_reporter WHERE target_id = '{target}'))"
        ))
        .await
    }

    pub async fn role(&self, who: &Person, role: &str) {
        exec(
            &self.su,
            &format!(
                "UPDATE workspace_membership SET role = '{role}' WHERE member_id = '{}'",
                who.id
            ),
        )
        .await;
    }

    /// `check` and then a report with a note, which must agree: is the name hidden?
    pub async fn name_hidden(&self, who: &Person, target: &Value) -> bool {
        let asked = self.check(who, target).await;
        assert_eq!(asked.status, 200, "{}", asked.text);
        let hidden = asked.body["nameHidden"].as_bool().expect("nameHidden");
        assert_eq!(
            asked.body,
            json!({"nameHidden": hidden}),
            "nothing else is said"
        );
        let sent = self
            .try_report(who, target, "other", Some("a line that could name me"))
            .await;
        assert_eq!(
            sent.body,
            json!({"sent": true, "nameHidden": hidden, "noteDropped": hidden}),
            "what was asked and what happened"
        );
        hidden
    }
}

/// A text in which every id is the name it has here, or `id`, and every number of thirteen digits is a time.
pub fn without_ids_and_times(text: &str, names: &[(Uuid, &str)]) -> String {
    let of_an_id = |c: char| c.is_ascii_hexdigit() || c == '-';
    let (mut plain, mut rest) = (String::new(), text);
    while !rest.is_empty() {
        let end = rest.find(|c| !of_an_id(c)).unwrap_or(rest.len());
        let (word, after) = rest.split_at(end);
        // A channel of these tests is called after a number of its own.
        match Uuid::parse_str(word.strip_prefix("c-").unwrap_or(word)) {
            Ok(id) if word.len() >= 32 => plain.push_str(
                names
                    .iter()
                    .find(|(known, _)| *known == id)
                    .map_or("id", |found| found.1),
            ),
            _ if word.len() == 13 && word.parse::<i64>().is_ok() => plain.push_str("time"),
            _ => plain.push_str(word),
        }
        let next = after.chars().next().map_or(0, char::len_utf8);
        plain.push_str(&after[..next]);
        rest = &after[next..];
    }
    plain
}

pub fn people<const N: usize>(ids: [&Person; N]) -> BTreeSet<Uuid> {
    ids.iter().map(|person| person.id).collect()
}

impl World {
    /// Somebody who has not reported anything today.
    pub async fn reader(&self) -> Person {
        let person = seat_person(&self.su, self.ws, "reader", "member").await;
        seat(&self.su, self.ws, self.room, person.id).await;
        person
    }
}

// ---- the desk ----------------------------------------------------------------------------------------------------

impl World {
    pub async fn get(&self, who: &Person, path: &str) -> Reply {
        self.call(&who.jwt, Method::GET, path, None).await
    }

    /// The numbers of the cases in one half of the desk, and how many are open.
    pub async fn desk(&self, who: &Person, half: &str) -> (Vec<Uuid>, i64) {
        let page = self
            .get(who, &format!("/moderation/cases?list={half}"))
            .await;
        assert_eq!(page.status, 200, "{}", page.text);
        let cases = page.body["cases"].as_array().expect("cases").iter();
        let ids = cases.map(|case| serde_json::from_value(case["id"].clone()).expect("an id"));
        (ids.collect(), page.body["openCount"].as_i64().expect("n"))
    }

    pub async fn cases_about(&self, target: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT id FROM moderation_case WHERE target_id = $1 ORDER BY opened_at, id",
        )
        .bind(target)
        .fetch_all(&self.su)
        .await
        .expect("cases")
    }

    /// The one case about `target` as this person reads it.
    pub async fn opens(&self, who: &Person, target: Uuid) -> Value {
        let cases = self.cases_about(target).await;
        assert_eq!(cases.len(), 1, "one case");
        let reply = self
            .get(who, &format!("/moderation/cases/{}", cases[0]))
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        reply.body
    }

    /// The reasons of the pushes that wait for this person, or were sent, and how many frames say 「다시 읽어요」 to them.
    pub async fn told(&self, who: Uuid) -> (i64, i64) {
        sqlx::query_as(
            "SELECT count(*) FILTER (WHERE kind = 'push_system' AND payload ->> 'reason' = 'moderation_report' \
                                       AND (payload ->> 'member_id')::uuid = $1), \
                    count(*) FILTER (WHERE kind = 'broadcast' AND payload #>> '{data,type}' = 'moderation.changed' \
                                       AND payload ->> 'channel' = $2) \
               FROM outbox WHERE workspace_id = $3",
        )
        .bind(who)
        .bind(momo_messaging::read_state_channel(who))
        .bind(self.ws)
        .fetch_one(&self.su)
        .await
        .expect("outbox")
    }

    /// Whatever they ask for, a case about `target` is to them like one that never was, letter by letter.
    pub async fn is_kept_from(&self, who: &Person, target: Uuid) {
        let cases = self.cases_about(target).await;
        assert!(!cases.is_empty(), "there is something to keep from them");
        for half in ["open", "ended"] {
            let (listed, open) = self.desk(who, half).await;
            let shared = listed.iter().filter(|case| cases.contains(case)).count();
            assert_eq!(shared, 0, "{half}");
            if half == "open" {
                assert_eq!(open, listed.len() as i64, "the number says it neither");
            }
        }
        for case in cases {
            // A report's own number is what its picture is asked for by.
            let (file, held): (Uuid, Vec<Uuid>) = sqlx::query_as(
                "SELECT id, attachment_ids || array_remove(ARRAY[avatar_media_id], NULL) FROM moderation_report WHERE case_id = $1 LIMIT 1",
            )
            .bind(case)
            .fetch_one(&self.su)
            .await
            .expect("a report");
            let (nothing, button) = (Uuid::new_v4(), json!({"action": "keep", "seen": "open"}));
            let mut paths = vec![(Method::GET, String::new(), None)];
            paths.push((Method::POST, "/actions".to_string(), Some(button)));
            for file in held.into_iter().chain([file]) {
                paths.push((Method::GET, format!("/files/{file}"), None));
            }
            for (method, rest, body) in paths {
                let [theirs, missing] = [case, nothing].map(|case| {
                    let path = format!("/moderation/cases/{case}{rest}");
                    let (method, body) = (method.clone(), body.clone());
                    async move { self.call(&who.jwt, method, &path, body).await }
                });
                let (theirs, missing) = (theirs.await, missing.await);
                assert_eq!(theirs.status, 404, "{rest}: {}", theirs.text);
                assert_eq!(theirs.text, missing.text, "{rest}");
            }
            let opened: i64 = one(&self.su, &format!(
                "SELECT count(*) FROM audit_log WHERE target_id = '{case}' AND actor_member_id = '{}'", who.id
            ))
            .await;
            assert_eq!(opened, 0, "they opened nothing");
        }
    }
}

// ---- what is left behind -----------------------------------------------------------------------------------------

#[derive(Clone, Default)]
pub struct Log(pub Arc<Mutex<Vec<u8>>>);

impl io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

/// How many rows of every table mention a text, in any column.
pub async fn mentions(su: &PgPool, text: &str) -> Vec<(String, i64)> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT c.oid::regclass::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
          WHERE c.relkind IN ('r', 'p') AND n.nspname NOT IN ('pg_catalog', 'information_schema') AND n.nspname NOT LIKE 'pg\\_%' ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .expect("tables");
    assert!(
        tables.len() > 150,
        "every table is looked at: {}",
        tables.len()
    );
    let mut found = Vec::new();
    for table in tables {
        let n: i64 = one(
            su,
            &format!("SELECT count(*) FROM {table} AS t WHERE t::text ILIKE '%{text}%'"),
        )
        .await;
        if n > 0 {
            found.push((table, n));
        }
    }
    found
}

/// What was gained between two looks.
pub fn gained(before: &[(String, i64)], after: Vec<(String, i64)>) -> Vec<(String, i64)> {
    let old = |table: &str| {
        before
            .iter()
            .find(|(name, _)| name == table)
            .map_or(0, |(_, n)| *n)
    };
    after
        .into_iter()
        .map(|(table, n)| (table.clone(), n - old(&table)))
        .filter(|(_, n)| *n != 0)
        .collect()
}

impl World {
    /// A team expression with its three pictures.
    pub async fn emoji(&self, by: Uuid, proposer: Option<Uuid>, approval: Option<Uuid>) -> Uuid {
        let (id, ws) = (Uuid::new_v4(), self.ws);
        let name = &id.simple().to_string()[..20];
        let or_null = |id: Option<Uuid>| id.map_or("NULL".to_string(), |id| format!("'{id}'"));
        let (proposer, approval) = (or_null(proposer), or_null(approval));
        exec(&self.su, &format!(
            "INSERT INTO expression (workspace_id, id, name, display_name, tags, origin, created_by, proposed_by, approval_id, version) \
               VALUES ('{ws}', '{id}', '{name}', 'a face', '[]', '{{\"kind\":\"upload\"}}', '{by}', {proposer}, {approval}, 1); \
             INSERT INTO expression_image (workspace_id, expression_id, variant, mime, bytes, sha256, width, height, frame_count, duration_ms) \
               SELECT '{ws}', '{id}', v, 'image/png', b, encode(sha256(b), 'hex'), 8, 8, 1, 0 \
                 FROM (VALUES ('small', 'small picture'::bytea), ('large', 'large picture'::bytea), ('thumb', 'thumb'::bytea)) AS p(v, b);"
        ))
        .await;
        id
    }

    pub async fn report_emoji(&self, who: &Person, emoji: Uuid, reason: &str) -> Reply {
        let body = json!({"reason": reason, "detail": "seen on another site"});
        self.call(
            &who.jwt,
            Method::POST,
            &format!("/expressions/{emoji}/report"),
            Some(body),
        )
        .await
    }
}

/// How many rows there are, table by table.
pub async fn sizes(su: &PgPool) -> Vec<String> {
    let tables: Vec<String> = sqlx::query_scalar(
        "SELECT c.oid::regclass::text FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE c.relkind = 'r' AND n.nspname = 'public' ORDER BY 1",
    )
    .fetch_all(su)
    .await
    .expect("tables");
    let mut sizes = Vec::new();
    for table in tables {
        let n: i64 = one(su, &format!("SELECT count(*) FROM {table}")).await;
        sizes.push(format!("{table} {n}"));
    }
    sizes
}

// ---- the real server -----------------------------------------------------------------------------------------------

/// Kills the server it started, and no other, however the test ends.
pub struct Running(pub Child);

impl Drop for Running {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

/// The real server with nothing in its environment but what is named here, and where it will listen.
pub fn server_with(contact: &str) -> (Command, String) {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL");
    let database = format!(
        "postgres://momo_app:{}@{}:{}/{}",
        momo_app_password(),
        options.get_host(),
        options.get_port(),
        options.get_database().expect("a database")
    );
    let probe = TcpListener::bind("127.0.0.1:0").expect("a free port");
    let port = probe.local_addr().expect("its number").port();
    let mut command = Command::new(env!("CARGO_BIN_EXE_momo-server"));
    command
        .env_clear()
        .envs([
            ("HOST", "127.0.0.1"),
            ("DATABASE_URL", &database),
            ("JWT_HMAC", TEST_JWT_SECRET),
            (
                "WEBHOOK_INGRESS_MASTER_KEY",
                "report-test-ingress-0123456789abcdef",
            ),
            (
                "OUTBOUND_WEBHOOK_MASTER_KEY",
                "report-test-outbound-0123456789abcdef",
            ),
            ("MOMO_ENV", "local"),
            ("MOMO_SCHEDULER_ENABLED", "0"),
            ("MOMO_OPERATOR_CONTACT_URL", contact),
        ])
        .env("PORT", port.to_string());
    (command, format!("http://127.0.0.1:{port}"))
}
