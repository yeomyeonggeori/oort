//! #6366 — viewer-scoped resolution of structured message references & projection stubs
//! (ADR-0226 D5 · D6 · D10 · I1 ② · I2 · I3 · I8, R2).
//!
//! Runs over real TCP against a real PostgreSQL 18 as the non-bypass API role (`momo_app`, two
//! workspaces). Fixtures are seeded as the superuser.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:PORT/DB \
//!   cargo test -p momo-server --test message_ref_resolve_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | acceptance | red when |
//! |---|---|---|
//! | `unreadable_and_hidden_cases_answer_identically_and_enforce_every_predicate` | I2 · I8 · D5 | any predicate 1..=5, GUC closure, guest hiding, or permission-before-deletion ordering is weakened |
//! | `below_floor_source_message_resolves_to_empty_list` | I8 | source-message visibility is checked outside `visible_message` (e.g. `is_channel_member` alone) |
//! | `only_full_person_session_receives_resolved_refs_and_narrow_doors_are_refused` | I3 ①②③ | `FullPersonSession` check is removed or inverted to a negation (push-fetch leaks), or a narrow door opens resolve |
//! | `realtime_send_push_and_search_carry_zero_resolved_target_or_on_behalf` | I1 ② | target id, channel name, excerpt, or `onBehalfOfMemberId` enters realtime, send, push, or search |
//! | `resolve_batch_cap_closed_body_and_rate_limit_429` | D10 · I8 | batch cap > 50, `deny_unknown_fields`, or per-member 429 budget is removed |
//! | `display_switch_off_hides_stubs_and_resolved_refs_while_recording_continues` | D10 | off switch stops recording `message_ref`/`audit_log`, or still projects stubs / resolves refs |
//! | `non_rest_app_edit_path_carries_ref_stubs_and_respects_display_switch` | ADR-0226 addendum 2026-12-05 | a non-REST `momo_app` edit path drops `refs`, leaks resolved target/on-behalf fields, or ignores the display switch |
//! | `inbox_items_carry_ref_stubs_and_never_the_requester` | 증보 E6 (#7237) | the inbox item drops its stubs, carries the requester id, or gives stubs to a guest reader, a deleted message or a switched-off server |

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;

use base64::Engine as _;
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_mcp::decode_lease_handle;
use momo_messaging::{
    agent_context_window_for_member_in_tx, resolve_message_refs_in_tx, send_message_in_tx,
    MessageType, NewMessage, RefViewer, ResolvedMessageRefState, MAX_RESOLVE_MESSAGE_IDS,
};
use momo_push::{judge_targets, DispatchTarget, PushCategory, PushDispatch, PushReason};
use momo_server::config::{AgentPortConfig, RateLimitConfig};
use momo_server::{build_app, AppState};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "message-ref-6366-pg-signing-secret";
const TEST_PASSWORD: &str = "Correct-Horse-Battery-6366!";
const MODERN_VERSION: &str = "2026-07-28";
const AGENT_PORT_PATH: &str = "/v1/mcp/agent-port";
const AGENT_PORT_AUDIENCE: &str = "/v1/mcp/agent-port";
const SECRET_ORIGIN_CHANNEL_NAME: &str = "secret-origin-room-6366";
const SECRET_ORIGIN_EXCERPT: &str = "TOP-SECRET-ORIGIN-EXCERPT-6366-NEVER-LEAK";

fn envelope_secret() -> String {
    format!("oort/agent-port/envelope/v1|{TEST_JWT_SECRET}")
}

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to an isolated PostgreSQL 18 URL")
}

async fn superuser_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(8)
        .connect(&database_url())
        .await
        .expect("connect as superuser")
}

async fn app_pool() -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    PgPoolOptions::new()
        .max_connections(16)
        .connect_with(options.username("momo_app").password(
            &std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".into()),
        ))
        .await
        .expect("connect as momo_app after bootstrap_roles.sql")
}

fn resolve_psql() -> PathBuf {
    if let Some(paths) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&paths) {
            let candidate = dir.join("psql");
            if candidate.is_file() {
                return candidate;
            }
        }
    }
    for candidate in [
        "/opt/homebrew/opt/libpq/bin/psql",
        "/usr/local/opt/libpq/bin/psql",
    ] {
        let path = PathBuf::from(candidate);
        if path.is_file() {
            return path;
        }
    }
    panic!("psql client not found");
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().unwrap();
    if *ready {
        return;
    }
    run_migrations(&database_url(), &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations");
    let path = PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../../infra/rust/sql/bootstrap_roles.sql"
    ));
    let status = Command::new(resolve_psql())
        .arg(database_url())
        .args(["-v", "ON_ERROR_STOP=1"])
        .arg("--no-psqlrc")
        .arg("--quiet")
        .arg("--single-transaction")
        .arg("-f")
        .arg(path)
        .status()
        .expect("spawn psql");
    assert!(status.success(), "bootstrap_roles.sql failed");
    *ready = true;
}

async fn start_server(
    pool: PgPool,
    rate_limit: RateLimitConfig,
    message_refs_enabled: bool,
) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_rate_limit(rate_limit)
    .with_message_refs_enabled(message_refs_enabled)
    .with_agent_port(AgentPortConfig {
        external_origin: None,
        window_seconds: 60,
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        hosted_lease_seconds: momo_outbox::HOSTED_LEASE_SECONDS_DEFAULT,
        subscription_agents_enabled: true,
        claude_subscription_agents_enabled: true,
        oauth: Default::default(),
    });
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let address: SocketAddr = listener.local_addr().expect("address");
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            build_app(state).into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    format!("http://{address}")
}

struct Person {
    id: Uuid,
    jwt: String,
}

struct HostedAgent {
    id: Uuid,
    bearer: String,
    rest_bearer: String,
}

struct World {
    su: PgPool,
    app: PgPool,
    base: String,
    http: reqwest::Client,
}

impl World {
    async fn new(rate_limit: RateLimitConfig, message_refs_enabled: bool) -> Self {
        ensure_schema_and_roles();
        let su = superuser_pool().await;
        let app = app_pool().await;
        let base = start_server(app.clone(), rate_limit, message_refs_enabled).await;
        let http = reqwest::Client::new();
        World {
            su,
            app,
            base,
            http,
        }
    }

    async fn workspace(&self, tag: &str) -> Uuid {
        let ws = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
            .bind(ws)
            .bind(format!("{tag}-{}", &ws.simple().to_string()[..8]))
            .execute(&self.su)
            .await
            .expect("workspace");
        ws
    }

    async fn human(&self, ws: Uuid, label: &str, role: &str) -> Person {
        let id = Uuid::new_v4();
        let handle = format!("{label}-{}", &id.simple().to_string()[..8]);
        let email = format!("{id}@ref6366.test");
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'human',$3,$4)",
        )
        .bind(id)
        .bind(ws)
        .bind(label)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("member");
        sqlx::query(
            "INSERT INTO human(member_id, workspace_id, email, email_verified, password_hash) \
             VALUES($1,$2,$3,true,momo_password_hash($4))",
        )
        .bind(id)
        .bind(ws)
        .bind(&email)
        .bind(TEST_PASSWORD)
        .execute(&self.su)
        .await
        .expect("human");
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) \
             VALUES($1,$2,$3::membership_role)",
        )
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(&self.su)
        .await
        .expect("workspace membership");

        let resp = self
            .http
            .post(format!("{}/v1/auth/login", self.base))
            .json(&json!({ "email": email, "password": TEST_PASSWORD, "workspace": ws }))
            .send()
            .await
            .expect("login");
        assert_eq!(resp.status(), 200, "login succeeds");
        let body: Value = resp.json().await.expect("login json");
        let jwt = body["accessToken"]
            .as_str()
            .expect("accessToken")
            .to_string();
        Person { id, jwt }
    }

    async fn channel(&self, ws: Uuid, kind: &str, name: Option<&str>, browse_listed: bool) -> Uuid {
        let id = Uuid::new_v4();
        let dm_key = (kind == "dm").then(|| format!("dm6366:{}", id.simple()));
        let ch_name = if kind == "dm" {
            None
        } else {
            Some(
                name.map(str::to_string)
                    .unwrap_or_else(|| format!("ch-{}", &id.simple().to_string()[..8])),
            )
        };
        sqlx::query(
            "INSERT INTO channel(id, workspace_id, kind, name, dm_key, browse_listed) \
             VALUES($1,$2,$3::channel_kind,$4,$5,$6)",
        )
        .bind(id)
        .bind(ws)
        .bind(kind)
        .bind(ch_name)
        .bind(dm_key)
        .bind(browse_listed)
        .execute(&self.su)
        .await
        .expect("channel");
        sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
            .bind(id)
            .bind(ws)
            .execute(&self.su)
            .await
            .expect("channel_seq");
        id
    }

    async fn join(&self, ws: Uuid, ch: Uuid, member: Uuid) {
        sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
            .bind(ws)
            .bind(ch)
            .bind(member)
            .execute(&self.su)
            .await
            .expect("join");
    }

    async fn join_with_role(&self, ws: Uuid, ch: Uuid, member: Uuid, role: &str) {
        sqlx::query(
            "INSERT INTO membership(workspace_id, channel_id, member_id, role) \
             VALUES($1, $2, $3, $4::membership_role)",
        )
        .bind(ws)
        .bind(ch)
        .bind(member)
        .bind(role)
        .execute(&self.su)
        .await
        .expect("join with role");
    }

    async fn leave_channel(&self, ws: Uuid, ch: Uuid, member: Uuid) {
        sqlx::query(
            "UPDATE membership SET left_at = now() \
              WHERE workspace_id = $1 AND channel_id = $2 AND member_id = $3",
        )
        .bind(ws)
        .bind(ch)
        .bind(member)
        .execute(&self.su)
        .await
        .expect("leave channel");
    }

    async fn hosted_agent(
        &self,
        ws: Uuid,
        owner: Uuid,
        approved: &[Uuid],
        handle_prefix: &str,
    ) -> HostedAgent {
        let id = Uuid::new_v4();
        let handle = format!("{handle_prefix}-{}", &id.simple().to_string()[..8]);
        sqlx::query(
            "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
             VALUES($1,$2,'agent',$3,$4)",
        )
        .bind(id)
        .bind(ws)
        .bind(handle_prefix)
        .bind(&handle)
        .execute(&self.su)
        .await
        .expect("agent member");
        sqlx::query(
            "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
             VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                    '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("agent row");
        sqlx::query(
            "INSERT INTO workspace_membership(workspace_id, member_id, role) \
             VALUES($1,$2,'member')",
        )
        .bind(ws)
        .bind(id)
        .execute(&self.su)
        .await
        .expect("agent ws membership");
        sqlx::query(
            "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
             VALUES($1,$2,$3,false)",
        )
        .bind(id)
        .bind(ws)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("agent profile");
        let connection = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO hosted_agent_connection( \
               id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
               confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
             VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5, \
               ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write', \
                     'agent:jobs:read','agent:runs:callback']::text[],$4)",
        )
        .bind(connection)
        .bind(ws)
        .bind(id)
        .bind(owner)
        .bind(approved.to_vec())
        .execute(&self.su)
        .await
        .expect("hosted connection");
        let bearer = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        let token_id: Uuid = sqlx::query_scalar(
            "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                               credential_class, hosted_connection_id, audience, created_by) \
             VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'), \
                    ARRAY['agent:port:connect','agent:inbox:read','messages:read','messages:write', \
                          'agent:jobs:read','agent:runs:callback']::text[], \
                    'hosted agent port','hosted_active',$4,$5,$6) RETURNING id",
        )
        .bind(ws)
        .bind(id)
        .bind(&bearer)
        .bind(connection)
        .bind(AGENT_PORT_AUDIENCE)
        .bind(owner)
        .fetch_one(&self.su)
        .await
        .expect("hosted token");
        sqlx::query(
            "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
               proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
        )
        .bind(ws)
        .bind(connection)
        .bind(token_id)
        .bind(id)
        .execute(&self.su)
        .await
        .expect("activate hosted connection");

        // Second bearer without the Agent Port audience for REST agent reads (`GET …/messages`).
        let rest_bearer = format!(
            "momo_agent_v1.{ws}.{}{}",
            Uuid::new_v4().simple(),
            Uuid::new_v4().simple()
        );
        sqlx::query(
            "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, created_by) \
             VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'), \
                    ARRAY['messages:read','messages:write']::text[],'rest agent',$4)",
        )
        .bind(ws)
        .bind(id)
        .bind(&rest_bearer)
        .bind(owner)
        .execute(&self.su)
        .await
        .expect("rest agent token");

        HostedAgent {
            id,
            bearer,
            rest_bearer,
        }
    }

    async fn say(
        &self,
        bearer: &str,
        ws: Uuid,
        ch: Uuid,
        body: &str,
        root_id: Option<Uuid>,
    ) -> (Uuid, i64, Value) {
        let mut payload = json!({
            "clientMsgId": Uuid::new_v4(),
            "body": body,
        });
        if let Some(root) = root_id {
            payload["rootId"] = json!(root);
        }
        let resp = self
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/channels/{ch}/messages",
                self.base
            ))
            .bearer_auth(bearer)
            .json(&payload)
            .send()
            .await
            .expect("send message");
        assert_eq!(resp.status(), 201, "send must succeed");
        let val: Value = resp.json().await.expect("send json");
        let id = Uuid::parse_str(val["id"].as_str().expect("id")).expect("uuid");
        let seq = val["seq"].as_i64().expect("seq");
        (id, seq, val)
    }

    async fn delete_msg(&self, bearer: &str, ws: Uuid, msg_id: Uuid) {
        let resp = self
            .http
            .delete(format!(
                "{}/v1/workspaces/{ws}/messages/{msg_id}",
                self.base
            ))
            .bearer_auth(bearer)
            .send()
            .await
            .expect("delete message");
        assert_eq!(resp.status(), 200, "delete must succeed");
    }

    async fn edit_msg(&self, bearer: &str, ws: Uuid, msg_id: Uuid, body: &str) -> Value {
        let resp = self
            .http
            .patch(format!(
                "{}/v1/workspaces/{ws}/messages/{msg_id}",
                self.base
            ))
            .bearer_auth(bearer)
            .json(&json!({ "body": body }))
            .send()
            .await
            .expect("edit message");
        assert_eq!(resp.status(), 200, "edit must succeed");
        resp.json().await.expect("edit json")
    }

    async fn dm_leave(&self, bearer: &str, ws: Uuid, ch: Uuid, seen_seq: i64) {
        let resp = self
            .http
            .put(format!(
                "{}/v1/workspaces/{ws}/channels/{ch}/dm-leave",
                self.base
            ))
            .bearer_auth(bearer)
            .json(&json!({ "seenSeq": seen_seq }))
            .send()
            .await
            .expect("dm-leave");
        assert_eq!(resp.status(), 204, "dm-leave must succeed");
    }

    async fn mcp_tool(&self, path: &str, bearer: &str, name: &str, arguments: Value) -> Value {
        let resp = self
            .http
            .post(format!("{}{path}", self.base))
            .bearer_auth(bearer)
            .header("content-type", "application/json")
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", MODERN_VERSION)
            .header("mcp-method", "tools/call")
            .header("mcp-name", name)
            .json(&json!({
                "jsonrpc": "2.0",
                "id": Uuid::new_v4().to_string(),
                "method": "tools/call",
                "params": {
                    "_meta": {
                        "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
                        "io.modelcontextprotocol/clientCapabilities": {},
                    },
                    "name": name,
                    "arguments": arguments,
                },
            }))
            .send()
            .await
            .expect("mcp tool call");
        assert_eq!(resp.status(), 200, "mcp {path} {name} HTTP 200");
        let body: Value = resp.json().await.expect("mcp json");
        assert!(body.get("error").is_none(), "mcp {name} error: {body}");
        assert_ne!(
            body["result"]["isError"],
            json!(true),
            "tool {name} returned error: {body}"
        );
        body["result"]["structuredContent"].clone()
    }

    async fn agent_port_tool(&self, bearer: &str, name: &str, arguments: Value) -> Value {
        self.mcp_tool(AGENT_PORT_PATH, bearer, name, arguments)
            .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn mention_and_post_elsewhere(
        &self,
        ws: Uuid,
        asker: &Person,
        agent: &HostedAgent,
        origin_ch: Uuid,
        origin_body: &str,
        dest_ch: Uuid,
        dest_body: &str,
        dest_root: Option<Uuid>,
    ) -> (Uuid, Uuid, Value) {
        let handle: String =
            sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id=$1 AND id=$2")
                .bind(ws)
                .bind(agent.id)
                .fetch_one(&self.su)
                .await
                .expect("agent handle");
        let (trigger_id, _, _) = self
            .say(
                &asker.jwt,
                ws,
                origin_ch,
                &format!("@{handle} {origin_body}"),
                None,
            )
            .await;
        let run_id: Uuid = sqlx::query_scalar(
            "SELECT id FROM agent_run WHERE workspace_id=$1 AND trigger_message_id=$2",
        )
        .bind(ws)
        .bind(trigger_id)
        .fetch_one(&self.su)
        .await
        .expect("mention raised an agent_run");

        let claimed = self
            .agent_port_tool(&agent.bearer, "oort_jobs_claim", json!({ "limit": 10 }))
            .await;
        let lease_handle = claimed["jobs"]
            .as_array()
            .expect("jobs array")
            .iter()
            .filter_map(|job| job["leaseHandle"].as_str())
            .find(|raw| {
                decode_lease_handle(raw, &envelope_secret())
                    .map(|h| h.run_id == run_id)
                    .unwrap_or(false)
            })
            .expect("claimed job handle for trigger run")
            .to_string();

        let mut args = json!({
            "channelId": dest_ch,
            "clientMsgId": Uuid::new_v4(),
            "body": dest_body,
            "leaseHandle": lease_handle,
        });
        if let Some(root) = dest_root {
            args["rootId"] = json!(root);
        }
        let posted = self
            .agent_port_tool(&agent.bearer, "oort_message_post", args)
            .await;
        let posted_id =
            Uuid::parse_str(posted["messageId"].as_str().expect("messageId")).expect("uuid");
        (trigger_id, posted_id, posted)
    }

    async fn insert_origin_ref(
        &self,
        ws: Uuid,
        source_msg: Uuid,
        kind: &str,
        target_id: Uuid,
        run_id: Uuid,
        on_behalf_of: Uuid,
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO message_ref \
               (workspace_id, message_id, ordinal, role, kind, target_id, run_id, on_behalf_of_member_id) \
             VALUES ($1, $2, 0, 'origin', $3, $4, $5, $6) RETURNING id",
        )
        .bind(ws)
        .bind(source_msg)
        .bind(kind)
        .bind(target_id)
        .bind(run_id)
        .bind(on_behalf_of)
        .fetch_one(&self.su)
        .await
        .expect("insert message_ref")
    }

    async fn insert_mention_ref(
        &self,
        ws: Uuid,
        source_msg: Uuid,
        ordinal: i16,
        kind: &str,
        target_id: Uuid,
    ) -> Uuid {
        sqlx::query_scalar(
            "INSERT INTO message_ref \
               (workspace_id, message_id, ordinal, role, kind, target_id) \
             VALUES ($1, $2, $3, 'mention', $4, $5) RETURNING id",
        )
        .bind(ws)
        .bind(source_msg)
        .bind(ordinal)
        .bind(kind)
        .bind(target_id)
        .fetch_one(&self.su)
        .await
        .expect("insert mention message_ref")
    }

    async fn seed_parked_approval_card(
        &self,
        ws: Uuid,
        ch: Uuid,
        agent_id: Uuid,
        on_behalf_of: Uuid,
    ) -> (Uuid, Uuid, Uuid) {
        let run_id = Uuid::new_v4();
        let approval_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run \
               (id, workspace_id, channel_id, agent_member_id, status, on_behalf_of_member_id) \
             VALUES ($1, $2, $3, $4, 'awaiting_approval'::run_status, $5)",
        )
        .bind(run_id)
        .bind(ws)
        .bind(ch)
        .bind(agent_id)
        .bind(on_behalf_of)
        .execute(&self.su)
        .await
        .expect("seed awaiting_approval run");

        let card_id = momo_db::with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                let sent = send_message_in_tx(
                    conn,
                    ws,
                    NewMessage {
                        channel_id: ch,
                        author_member_id: agent_id,
                        message_type: MessageType::ApprovalRequest,
                        body: Some("승인이 필요해요".to_string()),
                        props: json!({
                            "status": "pending",
                            "approval_id": approval_id,
                        }),
                        root_id: None,
                        reply_to_id: None,
                        client_msg_id: Some(Uuid::new_v4()),
                        run_id: Some(run_id),
                        hlc_ts: None,
                        hlc_count: None,
                    },
                )
                .await?;
                Ok::<_, momo_db::DbError>(sent.message.id)
            })
        })
        .await
        .expect("seed approval_request card via send_message_in_tx");

        sqlx::query(
            "INSERT INTO approval \
               (id, workspace_id, run_id, channel_id, request_message_id, requested_by, \
                action_type, payload, status, expires_at) \
             VALUES ($1, $2, $3, $4, $5, $6, 'tool_call', $7, 'pending'::approval_status, \
                     now() + interval '1 hour')",
        )
        .bind(approval_id)
        .bind(ws)
        .bind(run_id)
        .bind(ch)
        .bind(card_id)
        .bind(agent_id)
        .bind(json!({
            "tool_call": {
                "call_id": format!("ref6366-{run_id}"),
                "name": "work.session.end",
                "arguments": {},
            }
        }))
        .execute(&self.su)
        .await
        .expect("seed pending approval");

        (run_id, approval_id, card_id)
    }

    async fn seed_run(&self, ws: Uuid, ch: Uuid, agent_id: Uuid, on_behalf: Uuid) -> Uuid {
        let run_id = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO agent_run \
               (id, workspace_id, channel_id, agent_member_id, status, on_behalf_of_member_id) \
             VALUES ($1, $2, $3, $4, 'succeeded'::run_status, $5)",
        )
        .bind(run_id)
        .bind(ws)
        .bind(ch)
        .bind(agent_id)
        .bind(on_behalf)
        .execute(&self.su)
        .await
        .expect("seed run");
        run_id
    }

    async fn seed_system_message(&self, ws: Uuid, ch: Uuid, author: Uuid, body: &str) -> Uuid {
        let seq: i64 = sqlx::query_scalar(
            "UPDATE channel_seq SET last_seq = last_seq + 1 \
              WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq",
        )
        .bind(ws)
        .bind(ch)
        .fetch_one(&self.su)
        .await
        .expect("bump seq");
        sqlx::query_scalar(
            "INSERT INTO message \
               (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body) \
             VALUES ($1, $2, $3, 1764900000000, 0, $4, 'system', $5) RETURNING id",
        )
        .bind(ws)
        .bind(ch)
        .bind(seq)
        .bind(author)
        .bind(body)
        .fetch_one(&self.su)
        .await
        .expect("seed system msg")
    }

    async fn resolve_post(&self, bearer: &str, ws: Uuid, body: Value) -> (u16, String) {
        let resp = self
            .http
            .post(format!(
                "{}/v1/workspaces/{ws}/message-refs/resolve",
                self.base
            ))
            .bearer_auth(bearer)
            .json(&body)
            .send()
            .await
            .expect("resolve post");
        let status = resp.status().as_u16();
        let text = resp.text().await.unwrap_or_default();
        (status, text)
    }

    async fn sent_post(&self, bearer: &str, ws: Uuid, body: Value) -> (u16, String) {
        let url = format!("{}/v1/workspaces/{ws}/message-refs/sent-places", self.base);
        let resp = self.http.post(url).bearer_auth(bearer).json(&body).send();
        let resp = resp.await.expect("sent-places post");
        let status = resp.status().as_u16();
        (status, resp.text().await.unwrap_or_default())
    }

    async fn mint_narrow_token(&self, bearer: &str, path: &str) -> String {
        let resp = self
            .http
            .post(format!("{}{path}", self.base))
            .bearer_auth(bearer)
            .send()
            .await
            .expect("mint narrow token");
        assert_eq!(resp.status(), 200, "mint {path} succeeds");
        let body: Value = resp.json().await.expect("mint json");
        body["token"].as_str().expect("token").to_string()
    }

    async fn issue_dev_token(
        &self,
        ws: Uuid,
        owner: Uuid,
        channel_ids: Option<Vec<Uuid>>,
    ) -> String {
        use momo_auth::dev_token::{
            issue_dev_card_in_tx, DevTool, NewDevCard, DEV_SCOPES, DEV_UNRESTRICTED_ONLY_SCOPES,
            FIXED_POLICY,
        };
        // A channel-restricted card may not hold the unrestricted-only scopes (#6817).
        let restricted = channel_ids.is_some();
        let card = NewDevCard {
            label: "ref-6366-dev".to_string(),
            tool: DevTool::Cli,
            scopes: DEV_SCOPES
                .iter()
                .filter(|s| !(restricted && DEV_UNRESTRICTED_ONLY_SCOPES.contains(s)))
                .map(|s| s.to_string())
                .collect(),
            channel_ids,
            expires_in_days: 30,
        };
        momo_db::with_tenant_tx(&self.app, ws, move |conn| {
            Box::pin(async move {
                issue_dev_card_in_tx(conn, ws, owner, &card, FIXED_POLICY)
                    .await
                    .map_err(momo_db::DbError::from)
            })
        })
        .await
        .expect("dev tx")
        .expect("dev card")
        .secret
    }
}

fn without_ref_id(entry: &Value) -> Value {
    let mut cloned = entry.clone();
    if let Some(obj) = cloned.as_object_mut() {
        obj.remove("id");
    }
    cloned
}

/// I2 · I8 · D5: every unreadable/absent/foreign/ref-less/deleted/below-floor source message
/// produces the identical empty list `[]`, every hidden target row (minus `id`) is byte-identical,
/// predicates 1..=5 + GUC closure + guest hiding + deleted-after-permission all hold.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn unreadable_and_hidden_cases_answer_identically_and_enforce_every_predicate() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws_a = w.workspace("r2a").await;
    let ws_b = w.workspace("r2b").await;

    let alice = w.human(ws_a, "person-a", "owner").await;
    let bob = w.human(ws_a, "person-b", "member").await;
    let guest = w.human(ws_a, "guest-c", "guest").await;
    let channel_guest = w.human(ws_a, "channel-guest-d", "member").await;
    let suspended = w.human(ws_a, "person-s", "member").await;
    let foreign_user = w.human(ws_b, "person-f", "owner").await;

    let shared = w.channel(ws_a, "public", Some("shared-6366"), true).await;
    let private_origin = w
        .channel(ws_a, "private", Some(SECRET_ORIGIN_CHANNEL_NAME), false)
        .await;
    let left_origin = w
        .channel(ws_a, "private", Some("left-origin-6366"), false)
        .await;
    let browse_only = w
        .channel(ws_a, "public", Some("browse-only-6366"), true)
        .await;
    let visible_origin = w
        .channel(ws_a, "public", Some("visible-origin-6366"), true)
        .await;
    let dm_ab = w.channel(ws_a, "dm", None, false).await;
    let foreign_ch = w.channel(ws_b, "public", Some("foreign-6366"), true).await;

    for m in [alice.id, bob.id, guest.id, suspended.id] {
        w.join(ws_a, shared, m).await;
    }
    w.join_with_role(ws_a, shared, channel_guest.id, "guest")
        .await;
    w.join(ws_a, private_origin, alice.id).await;
    w.join(ws_a, left_origin, alice.id).await;
    w.join(ws_a, left_origin, bob.id).await;
    w.leave_channel(ws_a, left_origin, bob.id).await;
    w.join(ws_a, browse_only, alice.id).await;
    for m in [alice.id, bob.id, guest.id, channel_guest.id] {
        w.join(ws_a, visible_origin, m).await;
    }
    w.join(ws_a, dm_ab, alice.id).await;
    w.join(ws_a, dm_ab, bob.id).await;
    w.join(ws_b, foreign_ch, foreign_user.id).await;

    let agent = w
        .hosted_agent(
            ws_a,
            alice.id,
            &[
                shared,
                visible_origin,
                private_origin,
                left_origin,
                browse_only,
            ],
            "bot-r2",
        )
        .await;
    for ch in [
        shared,
        visible_origin,
        private_origin,
        left_origin,
        browse_only,
    ] {
        w.join(ws_a, ch, agent.id).await;
    }
    let run_id = w.seed_run(ws_a, visible_origin, agent.id, alice.id).await;

    // Targets in each visibility category.
    let (t_priv_live, _, _) = w
        .say(
            &alice.jwt,
            ws_a,
            private_origin,
            SECRET_ORIGIN_EXCERPT,
            None,
        )
        .await;
    let (t_priv_del, _, _) = w
        .say(&alice.jwt, ws_a, private_origin, "deleted secret", None)
        .await;
    w.delete_msg(&alice.jwt, ws_a, t_priv_del).await;
    let (t_left_live, _, _) = w
        .say(&alice.jwt, ws_a, left_origin, "after bob left", None)
        .await;
    let (t_browse_live, _, _) = w
        .say(
            &alice.jwt,
            ws_a,
            browse_only,
            "browse-only public msg",
            None,
        )
        .await;
    let (t_dm_live, _, _) = w
        .say(&alice.jwt, ws_a, dm_ab, "dm before leave live", None)
        .await;
    let (t_dm_del, dm_del_seq, _) = w
        .say(&alice.jwt, ws_a, dm_ab, "dm before leave deleted", None)
        .await;
    w.delete_msg(&alice.jwt, ws_a, t_dm_del).await;
    // Bob leaves the 1:1 DM after both messages so both sit below his history floor.
    w.dm_leave(&bob.jwt, ws_a, dm_ab, dm_del_seq).await;

    // Visible targets: long 95-char text in a thread, deleted visible message, non-text system message.
    let (vis_root, _, _) = w
        .say(&alice.jwt, ws_a, visible_origin, "thread root", None)
        .await;
    let long_body = format!("  {}  \n  tail", "가".repeat(90));
    let (t_vis_long, t_vis_seq, _) = w
        .say(&alice.jwt, ws_a, visible_origin, &long_body, Some(vis_root))
        .await;
    let (t_vis_del, _, _) = w
        .say(
            &alice.jwt,
            ws_a,
            visible_origin,
            "visible then deleted",
            None,
        )
        .await;
    w.delete_msg(&alice.jwt, ws_a, t_vis_del).await;
    let t_vis_sys = w
        .seed_system_message(ws_a, visible_origin, alice.id, "system notice body")
        .await;

    // Source messages in `shared` carrying one origin ref each.
    let (src_priv_live, _, _) = w.say(&alice.jwt, ws_a, shared, "p1", None).await;
    let (src_priv_del, _, _) = w.say(&alice.jwt, ws_a, shared, "p2", None).await;
    let (src_left, _, _) = w.say(&alice.jwt, ws_a, shared, "p3", None).await;
    let (src_browse, _, _) = w.say(&alice.jwt, ws_a, shared, "p4", None).await;
    let (src_dm_live, _, _) = w.say(&alice.jwt, ws_a, shared, "p5", None).await;
    let (src_dm_del, _, _) = w.say(&alice.jwt, ws_a, shared, "p6", None).await;
    let (src_vis_long, _, _) = w.say(&alice.jwt, ws_a, shared, "p7", None).await;
    let (src_vis_del, _, _) = w.say(&alice.jwt, ws_a, shared, "p8", None).await;
    let (src_vis_sys, _, _) = w.say(&alice.jwt, ws_a, shared, "p9", None).await;
    let (src_vis_ch, _, _) = w.say(&alice.jwt, ws_a, shared, "p10", None).await;
    let (src_hid_ch, _, _) = w.say(&alice.jwt, ws_a, shared, "p11", None).await;

    w.insert_origin_ref(
        ws_a,
        src_priv_live,
        "message",
        t_priv_live,
        run_id,
        alice.id,
    )
    .await;
    w.insert_origin_ref(ws_a, src_priv_del, "message", t_priv_del, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_left, "message", t_left_live, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_browse, "message", t_browse_live, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_dm_live, "message", t_dm_live, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_dm_del, "message", t_dm_del, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_vis_long, "message", t_vis_long, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_vis_del, "message", t_vis_del, run_id, alice.id)
        .await;
    w.insert_origin_ref(ws_a, src_vis_sys, "message", t_vis_sys, run_id, alice.id)
        .await;
    w.insert_origin_ref(
        ws_a,
        src_vis_ch,
        "channel",
        visible_origin,
        run_id,
        alice.id,
    )
    .await;
    w.insert_origin_ref(
        ws_a,
        src_hid_ch,
        "channel",
        private_origin,
        run_id,
        alice.id,
    )
    .await;

    // Source messages that must all answer the identical empty list `[]` for bob:
    // unreadable channel, missing id, foreign workspace, ref-less, deleted source, below-floor deleted source.
    let (src_unreadable, _, _) = w
        .say(&alice.jwt, ws_a, private_origin, "hidden src", None)
        .await;
    w.insert_origin_ref(
        ws_a,
        src_unreadable,
        "message",
        t_vis_long,
        run_id,
        alice.id,
    )
    .await;
    let missing_id = Uuid::new_v4();
    let (foreign_msg, _, _) = w
        .say(&foreign_user.jwt, ws_b, foreign_ch, "ws b", None)
        .await;
    let (plain_msg, _, _) = w.say(&alice.jwt, ws_a, shared, "no refs", None).await;
    let (deleted_src, _, _) = w.say(&alice.jwt, ws_a, shared, "del src", None).await;
    w.insert_origin_ref(ws_a, deleted_src, "message", t_vis_long, run_id, alice.id)
        .await;
    w.delete_msg(&alice.jwt, ws_a, deleted_src).await;
    // Also attach a visible ref to `t_dm_del` (below bob's floor AND deleted).
    w.insert_origin_ref(ws_a, t_dm_del, "message", t_vis_long, run_id, alice.id)
        .await;

    // 1. All six empty-list cases produce byte-identical `"[]"` values for bob.
    let mut empty_answers = Vec::new();
    for (label, id) in [
        ("not a member", src_unreadable),
        ("missing", missing_id),
        ("foreign workspace", foreign_msg),
        ("ref-less", plain_msg),
        ("deleted source", deleted_src),
        ("below-floor deleted", t_dm_del),
    ] {
        let (status, text) = w
            .resolve_post(&bob.jwt, ws_a, json!({ "messageIds": [id] }))
            .await;
        assert_eq!(status, 200, "{label}: {text}");
        let body: Value = serde_json::from_str(&text).expect("json");
        let list = serde_json::to_string(&body["refs"][id.to_string()]).expect("list json");
        assert_eq!(list, "[]", "{label} must return empty list: {text}");
        empty_answers.push((label, list));
    }
    for (label, list) in &empty_answers {
        assert_eq!(list, &empty_answers[0].1, "{label} differed");
    }

    // 2. All hidden target cases (permission, left channel, browse-only non-member, deleted
    //    without permission, below-floor live, below-floor deleted) are byte-identical minus `id`.
    let hidden_srcs = [
        ("private non-member", src_priv_live),
        ("private deleted", src_priv_del),
        ("left channel", src_left),
        ("browse-only non-member", src_browse),
        ("below-floor live", src_dm_live),
        ("below-floor deleted", src_dm_del),
    ];
    let (status, text) = w
        .resolve_post(
            &bob.jwt,
            ws_a,
            json!({ "messageIds": hidden_srcs.iter().map(|(_, id)| *id).collect::<Vec<_>>() }),
        )
        .await;
    assert_eq!(status, 200, "{text}");
    let body: Value = serde_json::from_str(&text).expect("json");
    let expected_hidden = json!({
        "role": "origin",
        "kind": "message",
        "state": "hidden",
        "onBehalfOfMemberId": alice.id.to_string(),
    });
    for (label, src) in hidden_srcs {
        let items = body["refs"][src.to_string()].as_array().expect("array");
        assert_eq!(items.len(), 1, "{label}");
        assert_eq!(
            without_ref_id(&items[0]),
            expected_hidden,
            "{label} hidden payload drifted: {}",
            items[0]
        );
    }

    // 3. Ready / deleted / non-text / channel-target positive controls for bob.
    let (status, text) = w
        .resolve_post(
            &bob.jwt,
            ws_a,
            json!({ "messageIds": [src_vis_long, src_vis_del, src_vis_sys, src_vis_ch, src_hid_ch] }),
        )
        .await;
    assert_eq!(status, 200, "{text}");
    let body: Value = serde_json::from_str(&text).expect("json");

    let ready_long = &body["refs"][src_vis_long.to_string()][0];
    assert_eq!(ready_long["state"], "ready");
    assert_eq!(ready_long["channelId"], visible_origin.to_string());
    assert_eq!(ready_long["messageId"], t_vis_long.to_string());
    assert_eq!(ready_long["seq"], t_vis_seq);
    assert_eq!(ready_long["rootId"], vis_root.to_string());
    assert_eq!(ready_long["authorMemberId"], alice.id.to_string());
    assert_eq!(ready_long["messageType"], "text");
    assert_eq!(ready_long["excerpt"], "가".repeat(80));
    assert!(ready_long["createdAtMs"].as_i64().is_some());
    assert_eq!(ready_long["onBehalfOfMemberId"], alice.id.to_string());
    assert!(ready_long.get("url").is_none());

    let del_vis = &body["refs"][src_vis_del.to_string()][0];
    assert_eq!(
        without_ref_id(del_vis),
        json!({
            "role": "origin",
            "kind": "message",
            "state": "deleted",
            "onBehalfOfMemberId": alice.id.to_string(),
            "channelId": visible_origin.to_string(),
        })
    );

    let sys_vis = &body["refs"][src_vis_sys.to_string()][0];
    assert_eq!(sys_vis["state"], "ready");
    assert_eq!(sys_vis["messageType"], "system");
    assert!(
        sys_vis.get("excerpt").is_none(),
        "non-text carries type marker only"
    );

    let ch_vis = &body["refs"][src_vis_ch.to_string()][0];
    assert_eq!(
        without_ref_id(ch_vis),
        json!({
            "role": "origin",
            "kind": "channel",
            "state": "ready",
            "onBehalfOfMemberId": alice.id.to_string(),
            "channelId": visible_origin.to_string(),
        })
    );

    let ch_hid = &body["refs"][src_hid_ch.to_string()][0];
    assert_eq!(
        without_ref_id(ch_hid),
        json!({
            "role": "origin",
            "kind": "channel",
            "state": "hidden",
            "onBehalfOfMemberId": alice.id.to_string(),
        })
    );

    // 4. Guest never sees `onBehalfOfMemberId` (both ready and hidden).
    let (status, text) = w
        .resolve_post(
            &guest.jwt,
            ws_a,
            json!({ "messageIds": [src_vis_long, src_priv_live] }),
        )
        .await;
    assert_eq!(status, 200, "{text}");
    let g_body: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(
        g_body["refs"][src_vis_long.to_string()][0]["state"],
        "ready"
    );
    assert!(
        g_body["refs"][src_vis_long.to_string()][0]
            .get("onBehalfOfMemberId")
            .is_none(),
        "guest must not receive onBehalfOfMemberId on ready"
    );
    assert_eq!(
        g_body["refs"][src_priv_live.to_string()][0]["state"],
        "hidden"
    );
    assert!(
        g_body["refs"][src_priv_live.to_string()][0]
            .get("onBehalfOfMemberId")
            .is_none(),
        "guest must not receive onBehalfOfMemberId on hidden"
    );

    // 4b. Workspace member whose channel membership role is `guest` (drifted data) also never
    //     sees `onBehalfOfMemberId` on ready or hidden (removing `OR vc.is_channel_guest` turns
    //     this red).
    let (status, text) = w
        .resolve_post(
            &channel_guest.jwt,
            ws_a,
            json!({ "messageIds": [src_vis_long, src_priv_live] }),
        )
        .await;
    assert_eq!(status, 200, "{text}");
    let cg_body: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(
        cg_body["refs"][src_vis_long.to_string()][0]["state"],
        "ready"
    );
    assert!(
        cg_body["refs"][src_vis_long.to_string()][0]
            .get("onBehalfOfMemberId")
            .is_none(),
        "channel-role guest must not receive onBehalfOfMemberId on ready"
    );
    assert_eq!(
        cg_body["refs"][src_priv_live.to_string()][0]["state"],
        "hidden"
    );
    assert!(
        cg_body["refs"][src_priv_live.to_string()][0]
            .get("onBehalfOfMemberId")
            .is_none(),
        "channel-role guest must not receive onBehalfOfMemberId on hidden"
    );

    // 5. Predicate 2: suspended member with an existing token gets empty list `[]`.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE workspace_id = $1 AND id = $2")
        .bind(ws_a)
        .bind(suspended.id)
        .execute(&w.su)
        .await
        .expect("suspend member");
    let (status, text) = w
        .resolve_post(
            &suspended.jwt,
            ws_a,
            json!({ "messageIds": [src_vis_long] }),
        )
        .await;
    assert_eq!(status, 200, "{text}");
    let s_body: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(s_body["refs"][src_vis_long.to_string()], json!([]));

    // 6. Fail-closed when viewer GUC is unbound (D5 · I2), with bound positive control.
    let unbound = momo_db::with_tenant_tx(&w.app, ws_a, move |conn| {
        Box::pin(async move {
            resolve_message_refs_in_tx(
                conn,
                ws_a,
                RefViewer::Human {
                    member_id: alice.id,
                },
                &[src_vis_long],
            )
            .await
        })
    })
    .await
    .expect("unbound resolve");
    assert!(
        unbound[&src_vis_long].is_empty(),
        "unbound viewer GUC must fail closed"
    );

    let bound = momo_db::tenant::REQUEST_HUMAN_MEMBER
        .scope(
            alice.id,
            momo_db::with_tenant_tx(&w.app, ws_a, move |conn| {
                Box::pin(async move {
                    resolve_message_refs_in_tx(
                        conn,
                        ws_a,
                        RefViewer::Human {
                            member_id: alice.id,
                        },
                        &[src_vis_long],
                    )
                    .await
                })
            }),
        )
        .await
        .expect("bound resolve");
    assert_eq!(bound[&src_vis_long].len(), 1);
    assert_eq!(
        bound[&src_vis_long][0].state,
        ResolvedMessageRefState::Ready
    );

    // 7. Predicate 5 (agent approved channel list) + agent unbound GUC closure:
    //    agent is a member of `private_origin`, yet passing only `[shared, visible_origin]` hides
    //    `private_origin` targets; calling without `REQUEST_AGENT_MEMBER` fails closed to `[]`.
    let agent_unbound = momo_db::with_tenant_tx(&w.app, ws_a, move |conn| {
        Box::pin(async move {
            resolve_message_refs_in_tx(
                conn,
                ws_a,
                RefViewer::Agent {
                    member_id: agent.id,
                    approved_channel_ids: &[shared, visible_origin],
                },
                &[src_vis_long],
            )
            .await
        })
    })
    .await
    .expect("agent unbound resolve");
    assert!(
        agent_unbound[&src_vis_long].is_empty(),
        "unbound agent viewer GUC must fail closed"
    );

    let agent_view = momo_db::tenant::REQUEST_AGENT_MEMBER
        .scope(
            agent.id,
            momo_db::with_tenant_tx(&w.app, ws_a, move |conn| {
                Box::pin(async move {
                    resolve_message_refs_in_tx(
                        conn,
                        ws_a,
                        RefViewer::Agent {
                            member_id: agent.id,
                            approved_channel_ids: &[shared, visible_origin],
                        },
                        &[src_priv_live, src_vis_long],
                    )
                    .await
                })
            }),
        )
        .await
        .expect("agent resolve");
    assert_eq!(
        agent_view[&src_priv_live][0].state,
        ResolvedMessageRefState::Hidden,
        "unapproved channel must stay hidden for agent viewer"
    );
    assert_eq!(
        agent_view[&src_vis_long][0].state,
        ResolvedMessageRefState::Ready,
        "approved channel resolves for agent viewer"
    );
}

/// I8: a live source message in a 1:1 DM that sits below the viewer's leave floor resolves to `[]`
/// even when its referenced target sits in a channel the viewer CAN read.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn below_floor_source_message_resolves_to_empty_list() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws = w.workspace("r2floor").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let bob = w.human(ws, "person-b", "member").await;

    let shared = w.channel(ws, "public", Some("floor-shared"), true).await;
    let dm = w.channel(ws, "dm", None, false).await;
    for m in [alice.id, bob.id] {
        w.join(ws, shared, m).await;
        w.join(ws, dm, m).await;
    }
    let agent = w.hosted_agent(ws, alice.id, &[shared], "bot-floor").await;
    w.join(ws, shared, agent.id).await;
    let run_id = w.seed_run(ws, shared, agent.id, alice.id).await;

    let (target_in_shared, _, _) = w.say(&alice.jwt, ws, shared, "public target", None).await;
    let (dm_source, dm_seq, _) = w
        .say(&alice.jwt, ws, dm, "dm source before leave", None)
        .await;
    w.insert_origin_ref(ws, dm_source, "message", target_in_shared, run_id, alice.id)
        .await;

    // Bob leaves the 1:1 DM -> `dm_source` is now below bob's `history_from_seq`.
    w.dm_leave(&bob.jwt, ws, dm, dm_seq).await;

    // Positive control: alice (no floor) resolves `dm_source` -> 1 ready ref.
    let (status, alice_text) = w
        .resolve_post(&alice.jwt, ws, json!({ "messageIds": [dm_source] }))
        .await;
    assert_eq!(status, 200, "{alice_text}");
    let alice_body: Value = serde_json::from_str(&alice_text).expect("json");
    assert_eq!(
        alice_body["refs"][dm_source.to_string()]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        alice_body["refs"][dm_source.to_string()][0]["state"],
        "ready"
    );

    // Negative control: bob (below floor) gets `[]`, even though bob is still a DM member and can
    // read `shared`.
    let (status, bob_text) = w
        .resolve_post(&bob.jwt, ws, json!({ "messageIds": [dm_source] }))
        .await;
    assert_eq!(status, 200, "{bob_text}");
    let bob_body: Value = serde_json::from_str(&bob_text).expect("json");
    assert_eq!(bob_body["refs"][dm_source.to_string()], json!([]));

    // DM agent admission floor (`dm_agent_read_boundary`, ADR-0217): seat `agent` into a second
    // DM after `pre_admit_live` and `pre_admit_del`; both source and target below `admitted_after_seq`
    // must stay hidden / empty while a post-admission message resolves to `ready`.
    let dm_admit = w.channel(ws, "dm", None, false).await;
    for m in [alice.id, bob.id, agent.id] {
        w.join(ws, dm_admit, m).await;
    }
    let (pre_admit_live, _, _) = w
        .say(&alice.jwt, ws, dm_admit, "pre admission live", None)
        .await;
    let (pre_admit_del, _, _) = w
        .say(&alice.jwt, ws, dm_admit, "pre admission deleted", None)
        .await;
    w.delete_msg(&alice.jwt, ws, pre_admit_del).await;
    let (trigger_admit, admit_after_seq, _) =
        w.say(&alice.jwt, ws, dm_admit, "admit trigger", None).await;
    sqlx::query(
        "UPDATE message SET created_at = now() - interval '10 seconds' \
          WHERE workspace_id = $1 AND id = ANY($2::uuid[])",
    )
    .bind(ws)
    .bind(vec![pre_admit_live, pre_admit_del, trigger_admit])
    .execute(&w.su)
    .await
    .expect("backdate pre-admission messages");
    sqlx::query(
        "INSERT INTO dm_agent_admission \
           (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
            required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         VALUES ($1, $2, $3, $4, $5, ARRAY[$4::uuid, $6::uuid], \
                 now() + interval '1 hour', now() - interval '5 seconds', $7)",
    )
    .bind(ws)
    .bind(dm_admit)
    .bind(agent.id)
    .bind(alice.id)
    .bind(trigger_admit)
    .bind(bob.id)
    .bind(admit_after_seq)
    .execute(&w.su)
    .await
    .expect("seed dm_agent_admission");

    let (post_admit_live, _, _) = w
        .say(&alice.jwt, ws, dm_admit, "post admission live", None)
        .await;
    // Source refs inside `dm_admit` pointing to visible `target_in_shared`.
    w.insert_origin_ref(
        ws,
        pre_admit_live,
        "message",
        target_in_shared,
        run_id,
        alice.id,
    )
    .await;
    w.insert_origin_ref(
        ws,
        pre_admit_del,
        "message",
        target_in_shared,
        run_id,
        alice.id,
    )
    .await;
    w.insert_origin_ref(
        ws,
        post_admit_live,
        "message",
        target_in_shared,
        run_id,
        alice.id,
    )
    .await;
    // Source refs inside `shared` pointing to pre/post-admission targets in `dm_admit`.
    let (src_to_pre_live, _, _) = w.say(&alice.jwt, ws, shared, "to pre live", None).await;
    let (src_to_pre_del, _, _) = w.say(&alice.jwt, ws, shared, "to pre del", None).await;
    let (src_to_post_live, _, _) = w.say(&alice.jwt, ws, shared, "to post live", None).await;
    w.insert_origin_ref(
        ws,
        src_to_pre_live,
        "message",
        pre_admit_live,
        run_id,
        alice.id,
    )
    .await;
    w.insert_origin_ref(
        ws,
        src_to_pre_del,
        "message",
        pre_admit_del,
        run_id,
        alice.id,
    )
    .await;
    w.insert_origin_ref(
        ws,
        src_to_post_live,
        "message",
        post_admit_live,
        run_id,
        alice.id,
    )
    .await;

    let agent_admit_view = momo_db::tenant::REQUEST_AGENT_MEMBER
        .scope(
            agent.id,
            momo_db::with_tenant_tx(&w.app, ws, move |conn| {
                Box::pin(async move {
                    resolve_message_refs_in_tx(
                        conn,
                        ws,
                        RefViewer::Agent {
                            member_id: agent.id,
                            approved_channel_ids: &[shared, dm_admit],
                        },
                        &[
                            pre_admit_live,
                            pre_admit_del,
                            post_admit_live,
                            src_to_pre_live,
                            src_to_pre_del,
                            src_to_post_live,
                        ],
                    )
                    .await
                })
            }),
        )
        .await
        .expect("agent dm admission resolve");
    assert!(
        agent_admit_view[&pre_admit_live].is_empty(),
        "source below DM admission floor must return empty list"
    );
    assert!(
        agent_admit_view[&pre_admit_del].is_empty(),
        "deleted source below DM admission floor must return empty list"
    );
    assert_eq!(
        agent_admit_view[&post_admit_live][0].state,
        ResolvedMessageRefState::Ready,
        "positive control: source above DM admission floor resolves"
    );
    assert_eq!(
        agent_admit_view[&src_to_pre_live][0].state,
        ResolvedMessageRefState::Hidden,
        "target below DM admission floor must stay hidden"
    );
    assert_eq!(
        agent_admit_view[&src_to_pre_del][0].state,
        ResolvedMessageRefState::Hidden,
        "deleted target below DM admission floor must stay hidden (never deleted)"
    );
    assert_eq!(
        agent_admit_view[&src_to_post_live][0].state,
        ResolvedMessageRefState::Ready,
        "positive control: target above DM admission floor resolves"
    );
}

/// I3 ①②③: only a person's `FullPersonSession` receives resolved refs on history/replies and can
/// call `POST …/message-refs/resolve`. Agent doors, developer tokens (restricted & unrestricted,
/// REST & human MCP), push-fetch token, push-action token, and signed work hosts leak zero
/// resolved bytes and are refused on resolve.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn only_full_person_session_receives_resolved_refs_and_narrow_doors_are_refused() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws = w.workspace("r2doors").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let bob = w.human(ws, "person-b", "member").await;

    let secret_origin = w
        .channel(ws, "private", Some(SECRET_ORIGIN_CHANNEL_NAME), false)
        .await;
    let shared = w.channel(ws, "public", Some("doors-shared"), true).await;
    w.join(ws, secret_origin, alice.id).await;
    w.join(ws, shared, alice.id).await;
    w.join(ws, shared, bob.id).await;

    let agent = w
        .hosted_agent(ws, alice.id, &[secret_origin, shared], "bot-doors")
        .await;
    w.join(ws, secret_origin, agent.id).await;
    w.join(ws, shared, agent.id).await;

    // A second hosted agent that sits ONLY in `shared` (never in `secret_origin`):
    // `fan_out_message_reference_in_tx` skips the author (`agent`), so this observer actually
    // receives `posted_top` and `posted_reply` in `oort_inbox_read` while having zero native
    // visibility of `secret_origin` or its trigger messages.
    let observer_agent = w
        .hosted_agent(ws, alice.id, &[shared], "bot-observer")
        .await;
    w.join(ws, shared, observer_agent.id).await;

    let bob_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id=$1 AND id=$2")
            .bind(ws)
            .bind(bob.id)
            .fetch_one(&w.su)
            .await
            .expect("bob handle");

    // Top-level origin post + thread reply origin post in `shared`.
    let (trigger_top, posted_top, _) = w
        .mention_and_post_elsewhere(
            ws,
            &alice,
            &agent,
            secret_origin,
            SECRET_ORIGIN_EXCERPT,
            shared,
            &format!("@{bob_handle} top update"),
            None,
        )
        .await;
    let (thread_root, _, _) = w.say(&alice.jwt, ws, shared, "thread parent", None).await;
    let (trigger_reply, posted_reply, _) = w
        .mention_and_post_elsewhere(
            ws,
            &alice,
            &agent,
            secret_origin,
            SECRET_ORIGIN_EXCERPT,
            shared,
            &format!("@{bob_handle} reply update"),
            Some(thread_root),
        )
        .await;

    let forbidden = [
        secret_origin.to_string(),
        trigger_top.to_string(),
        trigger_reply.to_string(),
        SECRET_ORIGIN_CHANNEL_NAME.to_string(),
        SECRET_ORIGIN_EXCERPT.to_string(),
        "resolvedRefs".to_string(),
        "onBehalfOfMemberId".to_string(),
    ];
    let assert_clean = |label: &str, wire: &str| {
        for needle in &forbidden {
            assert!(!wire.contains(needle), "{label} leaked `{needle}`: {wire}");
        }
    };

    // Positive control: alice's full app session gets stubs + resolvedRefs on history and replies.
    let hist_url = format!("{}/v1/workspaces/{ws}/channels/{shared}/messages", w.base);
    let replies_url = format!(
        "{}/v1/workspaces/{ws}/channels/{shared}/messages/{thread_root}/replies",
        w.base
    );
    let hist_resp: Value = w
        .http
        .get(&hist_url)
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("alice history")
        .json()
        .await
        .expect("json");
    let top_row = hist_resp["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"].as_str() == Some(&posted_top.to_string()))
        .expect("posted_top in history");
    assert_eq!(top_row["refs"].as_array().unwrap().len(), 1);
    assert_eq!(top_row["resolvedRefs"][0]["state"], "ready");
    assert!(top_row["resolvedRefs"][0]["excerpt"]
        .as_str()
        .unwrap()
        .contains(SECRET_ORIGIN_EXCERPT));

    let rep_resp: Value = w
        .http
        .get(&replies_url)
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("alice replies")
        .json()
        .await
        .expect("json");
    let rep_row = rep_resp["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"].as_str() == Some(&posted_reply.to_string()))
        .expect("posted_reply in replies");
    assert_eq!(rep_row["refs"].as_array().unwrap().len(), 1);
    assert_eq!(rep_row["resolvedRefs"][0]["state"], "ready");

    // 1. Agent Port reads (`oort_conversation_read`, `oort_inbox_read`, `oort_job_start` recent
    //    conversation) -> zero resolved bytes.
    let ap_conv = w
        .agent_port_tool(
            &agent.bearer,
            "oort_conversation_read",
            json!({ "channelId": shared, "limit": 20 }),
        )
        .await;
    assert_clean("oort_conversation_read", &ap_conv.to_string());
    assert!(
        ap_conv.to_string().contains(&posted_top.to_string()),
        "positive control: oort_conversation_read returned the origin-marked post"
    );
    // Observer agent's inbox receives `posted_top` and `posted_reply` in `shared` without being
    // a member of `secret_origin`: proves zero target channel/message/name/excerpt/on-behalf leak.
    let observer_inbox = w
        .agent_port_tool(
            &observer_agent.bearer,
            "oort_inbox_read",
            json!({ "limit": 20 }),
        )
        .await;
    let observer_inbox_wire = observer_inbox.to_string();
    assert!(
        observer_inbox_wire.contains(&posted_top.to_string())
            && observer_inbox_wire.contains(&posted_reply.to_string()),
        "positive control: observer oort_inbox_read returned origin-marked posts: {observer_inbox_wire}"
    );
    assert_clean("oort_inbox_read (observer)", &observer_inbox_wire);

    // Author agent's own inbox legitimately lists its own `secret_origin` channel/message events
    // (unrelated to `message_ref`), and must still carry zero ref/resolved fields or target text.
    let ap_inbox = w
        .agent_port_tool(&agent.bearer, "oort_inbox_read", json!({ "limit": 20 }))
        .await;
    let ap_inbox_wire = ap_inbox.to_string();
    for needle in [
        SECRET_ORIGIN_CHANNEL_NAME,
        SECRET_ORIGIN_EXCERPT,
        "resolvedRefs",
        "onBehalfOfMemberId",
        "\"refs\"",
    ] {
        assert!(
            !ap_inbox_wire.contains(needle),
            "oort_inbox_read (origin member) leaked `{needle}`: {ap_inbox_wire}"
        );
    }

    // Trigger a fresh job in `shared` so `oort_job_start` returns recent conversation including
    // `posted_top` (which carries an origin ref to `secret_origin`).
    let agent_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id=$1 AND id=$2")
            .bind(ws)
            .bind(agent.id)
            .fetch_one(&w.su)
            .await
            .expect("agent handle");
    w.say(
        &alice.jwt,
        ws,
        shared,
        &format!("@{agent_handle} check recent conversation"),
        None,
    )
    .await;
    let ap_start = w
        .agent_port_tool(&agent.bearer, "oort_job_start", json!({}))
        .await;
    assert!(
        ap_start.to_string().contains(&posted_top.to_string()),
        "positive control: oort_job_start recent conversation includes posted_top"
    );
    assert_clean("oort_job_start", &ap_start.to_string());

    // 2. Agent REST reads (history & replies) -> stubs only, zero resolved bytes.
    let agent_hist = w
        .http
        .get(&hist_url)
        .bearer_auth(&agent.rest_bearer)
        .send()
        .await
        .expect("agent hist");
    assert_eq!(agent_hist.status(), 200);
    let agent_hist_text = agent_hist.text().await.unwrap();
    assert_clean("agent REST history", &agent_hist_text);
    assert!(agent_hist_text.contains("\"refs\""), "stub still present");

    let agent_rep = w
        .http
        .get(&replies_url)
        .bearer_auth(&agent.rest_bearer)
        .send()
        .await
        .expect("agent replies");
    assert_eq!(agent_rep.status(), 200);
    let agent_rep_text = agent_rep.text().await.unwrap();
    assert_clean("agent REST replies", &agent_rep_text);
    assert!(
        agent_rep_text.contains(&posted_reply.to_string()),
        "positive control: agent REST replies returned posted_reply"
    );

    // 3. Team AI read tools (`read_channel`, `read_thread`) + worker context window.
    use momo_workspace_actions::team_ai_tools::{
        execute_read_tool_in_tx, Audience, ReadScope, ToolOutcome,
    };
    let helper_scope = ReadScope {
        workspace_id: ws,
        requester: alice.id,
        reply_channel: shared,
        audience: Audience::RequesterView,
    };
    let (ta_ch, ta_th, ctx_win) = momo_db::with_tenant_tx(&w.app, ws, move |conn| {
        let helper_scope = helper_scope.clone();
        Box::pin(async move {
            let ch = execute_read_tool_in_tx(
                conn,
                &helper_scope,
                "read_channel",
                &json!({ "channel": "#doors-shared" }),
            )
            .await?;
            let th = execute_read_tool_in_tx(
                conn,
                &helper_scope,
                "read_thread",
                &json!({ "channel": "#doors-shared", "messageId": thread_root.to_string() }),
            )
            .await?;
            let win =
                agent_context_window_for_member_in_tx(conn, shared, posted_top, 20, None).await?;
            let ch_text = match ch {
                ToolOutcome::Data(s) => s,
                other => panic!("expected Data from read_channel, got {other:?}"),
            };
            let th_text = match th {
                ToolOutcome::Data(s) => s,
                other => panic!("expected Data from read_thread, got {other:?}"),
            };
            Ok((ch_text, th_text, json!(win).to_string()))
        })
    })
    .await
    .expect("team AI and context window");
    assert!(
        ta_ch.contains("top update"),
        "positive control: team_ai read_channel read posted_top"
    );
    assert!(
        ta_th.contains("reply update"),
        "positive control: team_ai read_thread read posted_reply"
    );
    assert_clean("team_ai read_channel", &ta_ch);
    assert_clean("team_ai read_thread", &ta_th);
    assert_clean("agent_context_window", &ctx_win);

    // 4. Developer tokens (both unrestricted and channel-restricted to `shared`) on history,
    //    replies, inbox, and human MCP (`POST /v1/mcp/me`).
    let dev_unrestricted = w.issue_dev_token(ws, alice.id, None).await;
    let dev_restricted = w.issue_dev_token(ws, alice.id, Some(vec![shared])).await;
    let inbox_url = format!("{}/v1/workspaces/{ws}/inbox", w.base);
    for (tag, token) in [
        ("dev unrestricted", &dev_unrestricted),
        ("dev restricted", &dev_restricted),
    ] {
        for (surf, url, expected_msg) in [
            ("history", &hist_url, posted_top),
            ("replies", &replies_url, posted_reply),
            ("inbox", &inbox_url, posted_reply),
        ] {
            let resp = w.http.get(url).bearer_auth(token).send().await.expect(surf);
            assert_eq!(resp.status(), 200, "{tag} {surf}");
            let body_text = resp.text().await.unwrap();
            assert!(
                body_text.contains(&expected_msg.to_string()),
                "positive control: {tag} {surf} returned {expected_msg}: {body_text}"
            );
            assert_clean(&format!("{tag} {surf}"), &body_text);
        }
        // Human MCP `oort_me_read` (channel & thread) + `oort_me_inbox`.
        let mcp_ch = w
            .mcp_tool(
                "/v1/mcp/me",
                token,
                "oort_me_read",
                json!({ "channelId": shared }),
            )
            .await;
        assert!(
            mcp_ch.to_string().contains(&posted_top.to_string()),
            "positive control: {tag} oort_me_read returned posted_top"
        );
        assert_clean(&format!("{tag} human mcp channel"), &mcp_ch.to_string());

        let mcp_th = w
            .mcp_tool(
                "/v1/mcp/me",
                token,
                "oort_me_read",
                json!({ "channelId": shared, "threadRootId": thread_root }),
            )
            .await;
        assert!(
            mcp_th.to_string().contains(&posted_reply.to_string()),
            "positive control: {tag} oort_me_read thread returned posted_reply"
        );
        assert_clean(&format!("{tag} human mcp thread"), &mcp_th.to_string());

        let mcp_inbox = w
            .mcp_tool("/v1/mcp/me", token, "oort_me_inbox", json!({}))
            .await;
        let mcp_inbox_wire = mcp_inbox.to_string();
        assert!(
            mcp_inbox_wire.contains(&posted_reply.to_string()),
            "positive control: {tag} oort_me_inbox returned posted_reply: {mcp_inbox_wire}"
        );
        assert_clean(&format!("{tag} human mcp inbox"), &mcp_inbox_wire);
    }

    // 5. Push-fetch token on channel history: 200 OK with stubs ONLY, zero resolved bytes.
    //    (Dropping `FullPersonSession` or inverting to `!agent && !dev` turns this RED!)
    let push_fetch = w
        .mint_narrow_token(&alice.jwt, "/v1/auth/push-fetch-token")
        .await;
    let push_action = w
        .mint_narrow_token(&alice.jwt, "/v1/auth/push-action-token")
        .await;
    let pf_resp = w
        .http
        .get(&hist_url)
        .bearer_auth(&push_fetch)
        .send()
        .await
        .expect("push fetch history");
    assert_eq!(pf_resp.status(), 200, "push-fetch reaches history");
    let pf_text = pf_resp.text().await.unwrap();
    assert_clean("push-fetch history", &pf_text);
    assert!(
        pf_text.contains("\"refs\""),
        "push-fetch still gets non-sensitive stub"
    );

    // 6. Every narrow credential is refused on `POST /v1/workspaces/{ws}/message-refs/resolve`.
    let resolve_body = json!({ "messageIds": [posted_top] });
    for (label, bearer) in [
        ("agent port bearer", &agent.bearer),
        ("agent rest bearer", &agent.rest_bearer),
        ("dev unrestricted", &dev_unrestricted),
        ("dev restricted", &dev_restricted),
        ("push-fetch token", &push_fetch),
        ("push-action token", &push_action),
    ] {
        let (status, text) = w.resolve_post(bearer, ws, resolve_body.clone()).await;
        assert_eq!(status, 403, "{label} must be 403 on resolve: {text}");
        let (status, text) = w.sent_post(bearer, ws, resolve_body.clone()).await;
        assert_eq!(status, 403, "{label} must be 403 on sent-places: {text}");
    }

    // Signed work host (`MomoHost`) -> 401 on resolve.
    let mut seed = [0u8; 32];
    seed[..16].copy_from_slice(Uuid::new_v4().as_bytes());
    seed[16..].copy_from_slice(Uuid::new_v4().as_bytes());
    let public = ed25519_dalek::SigningKey::from_bytes(&seed)
        .verifying_key()
        .to_bytes();
    let reg = w
        .http
        .post(format!("{}/v1/workspaces/{ws}/work-hosts", w.base))
        .bearer_auth(&alice.jwt)
        .json(&json!({
            "scope": "workspace",
            "type": "workd",
            "displayName": "ref-6366-host",
            "publicKey": base64::engine::general_purpose::STANDARD.encode(public),
            "capabilities": { "terminal_attach": false },
        }))
        .send()
        .await
        .expect("register host");
    assert_eq!(reg.status(), 201);
    let reg_body: Value = reg.json().await.unwrap();
    let host_id = Uuid::parse_str(reg_body["workHost"]["id"].as_str().unwrap()).unwrap();
    let resolve_path = format!("/v1/workspaces/{ws}/message-refs/resolve");
    let raw_body = resolve_body.to_string().into_bytes();
    let digest = momo_wire::signing::sha256_hex(&raw_body);
    let req_id = Uuid::new_v4();
    let sent_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let sig_payload = momo_wire::signing::request_payload(
        Method::POST.as_str(),
        &resolve_path,
        ws,
        host_id,
        sent_at_ms,
        &digest,
        req_id,
    );
    let sig = momo_wire::signing::sign_base64(&seed, &sig_payload).expect("sign");
    let host_resp = w
        .http
        .post(format!("{}{resolve_path}", w.base))
        .header("Authorization", format!("MomoHost {host_id}"))
        .header("X-Momo-Work-Host-Sent-At", sent_at_ms.to_string())
        .header("X-Momo-Work-Host-Signature", sig)
        .header("X-Momo-Work-Host-Request-ID", req_id.to_string())
        .header("Content-Type", "application/json")
        .body(raw_body)
        .send()
        .await
        .expect("signed host resolve");
    assert_eq!(
        host_resp.status(),
        401,
        "signed work host must be refused on resolve"
    );
}

/// I1 ②: realtime frames (`message.new` + `message.edited`), send responses, push payloads, and
/// search results carry zero bytes of target id, channel name, excerpt, or `onBehalfOfMemberId`.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn realtime_send_push_and_search_carry_zero_resolved_target_or_on_behalf() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws = w.workspace("r2leak").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let bob = w.human(ws, "person-b", "member").await;

    let origin = w
        .channel(ws, "private", Some(SECRET_ORIGIN_CHANNEL_NAME), false)
        .await;
    let dest = w.channel(ws, "public", Some("dest-6366"), true).await;
    w.join(ws, origin, alice.id).await;
    w.join(ws, dest, alice.id).await;
    w.join(ws, dest, bob.id).await;

    let agent = w
        .hosted_agent(ws, alice.id, &[origin, dest], "bot-leak")
        .await;
    w.join(ws, origin, agent.id).await;
    w.join(ws, dest, agent.id).await;

    let bob_handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id=$1 AND id=$2")
            .bind(ws)
            .bind(bob.id)
            .fetch_one(&w.su)
            .await
            .expect("bob handle");

    let dest_marker = "dest-body-marker-6366";
    let (trigger_id, posted_id, post_response) = w
        .mention_and_post_elsewhere(
            ws,
            &alice,
            &agent,
            origin,
            SECRET_ORIGIN_EXCERPT,
            dest,
            &format!("@{bob_handle} {dest_marker}"),
            None,
        )
        .await;

    let ref_id: Uuid =
        sqlx::query_scalar("SELECT id FROM message_ref WHERE workspace_id=$1 AND message_id=$2")
            .bind(ws)
            .bind(posted_id)
            .fetch_one(&w.su)
            .await
            .expect("origin ref row");

    // Edit the origin-marked message as the agent so `message.edited` is also emitted.
    let edit_response = w
        .edit_msg(
            &agent.rest_bearer,
            ws,
            posted_id,
            &format!("@{bob_handle} {dest_marker} edited"),
        )
        .await;

    // Also make a plain REST send to verify REST send echo.
    let (_, _, rest_send_response) = w.say(&alice.jwt, ws, dest, "plain rest send", None).await;

    let forbidden = [
        origin.to_string(),
        trigger_id.to_string(),
        alice.id.to_string(),
        SECRET_ORIGIN_CHANNEL_NAME.to_string(),
        SECRET_ORIGIN_EXCERPT.to_string(),
        "onBehalfOfMemberId".to_string(),
        "on_behalf_of_member_id".to_string(),
        "resolvedRefs".to_string(),
    ];
    let assert_zero = |label: &str, text: &str| {
        for needle in &forbidden {
            assert!(!text.contains(needle), "{label} leaked `{needle}`: {text}");
        }
    };

    // 1. Realtime frames (`message.new` and `message.edited` in `outbox`).
    let frames: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' IN ('message.new', 'message.edited') \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(ws)
    .bind(posted_id.to_string())
    .fetch_all(&w.su)
    .await
    .expect("outbox frames");
    assert_eq!(frames.len(), 2, "both message.new and message.edited exist");
    for frame in &frames {
        assert_eq!(
            frame["data"]["payload"]["refs"],
            json!([{"id": ref_id, "role": "origin", "kind": "message", "ordinal": 0}]),
            "realtime frame carries stub only: {frame}"
        );
        assert_zero("realtime frame", &frame.to_string());
    }

    // 2. Send responses (`oort_message_post`, `PATCH` edit response, REST send response).
    assert_zero("oort_message_post response", &post_response.to_string());
    assert_eq!(
        edit_response["refs"],
        json!([{"id": ref_id, "role": "origin", "kind": "message", "ordinal": 0}])
    );
    assert_zero("edit response", &edit_response.to_string());
    // REST send echo authored by alice carries alice's own authorMemberId, so check target/excerpt/ref keys.
    for needle in [
        origin.to_string(),
        trigger_id.to_string(),
        SECRET_ORIGIN_CHANNEL_NAME.to_string(),
        SECRET_ORIGIN_EXCERPT.to_string(),
        "onBehalfOfMemberId".to_string(),
        "resolvedRefs".to_string(),
    ] {
        assert!(!rest_send_response.to_string().contains(&needle));
    }

    // 3. Push judgment + push dispatch payload for `posted_id` (seed an active iOS token for bob
    //    so push judgment returns a real target as a positive control).
    let device_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO device (id, workspace_id, member_id, platform) \
         VALUES ($1, $2, $3, 'ios'::device_platform)",
    )
    .bind(device_id)
    .bind(ws)
    .bind(bob.id)
    .execute(&w.su)
    .await
    .expect("seed bob device");
    sqlx::query(
        "INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
         VALUES ($1, $2, $3, $4, 'sandbox'::push_env, 'com.oort.app')",
    )
    .bind(ws)
    .bind(device_id)
    .bind(bob.id)
    .bind(Uuid::new_v4().simple().to_string().repeat(2))
    .execute(&w.su)
    .await
    .expect("seed bob push token");

    let targets = momo_db::with_tenant_tx(&w.su, ws, move |conn| {
        Box::pin(async move { judge_targets(conn, ws, posted_id).await })
    })
    .await
    .expect("push judgment");
    assert!(
        !targets.is_empty(),
        "positive control: push judgment selected bob for the @mention post"
    );
    let push_dispatch = PushDispatch::new(&DispatchTarget {
        server_id: "srv-6366".into(),
        workspace_id: ws,
        device_id,
        device_platform: "ios".into(),
        apns_token: "apns-hex".into(),
        apns_env: "sandbox".into(),
        apns_topic: "com.oort.app".into(),
        collapse_id: posted_id.to_string(),
        badge: 1,
        reason: PushReason::Mention,
        thread_id: dest,
        category: PushCategory::Mention,
        approval_id: None,
        channel_id: dest,
        message_id: posted_id,
    });
    assert_zero("push judgment", &format!("{targets:?}"));
    assert_zero(
        "push dispatch payload",
        &serde_json::to_string(&push_dispatch).expect("push json"),
    );

    // 4. Search: searching for the origin excerpt returns 0 hits for bob, and searching for the
    //    dest body returns the hit with zero origin/target/on_behalf bytes.
    let secret_search: Value = w
        .http
        .get(format!(
            "{}/v1/workspaces/{ws}/search/messages?q={SECRET_ORIGIN_EXCERPT}",
            w.base
        ))
        .bearer_auth(&bob.jwt)
        .send()
        .await
        .expect("secret search")
        .json()
        .await
        .expect("json");
    assert_eq!(secret_search["hits"].as_array().unwrap().len(), 0);

    let dest_search: Value = w
        .http
        .get(format!(
            "{}/v1/workspaces/{ws}/search/messages?q={dest_marker}",
            w.base
        ))
        .bearer_auth(&bob.jwt)
        .send()
        .await
        .expect("dest search")
        .json()
        .await
        .expect("json");
    assert_eq!(dest_search["hits"].as_array().unwrap().len(), 1);
    assert_zero("search response", &dest_search.to_string());
}

/// D10 · I8: batch size > 50 refused (400), unknown fields refused (400), per-member limit -> 429.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn resolve_batch_cap_closed_body_and_rate_limit_429() {
    let w = World::new(
        RateLimitConfig {
            message_ref_resolve_per_member_limit: 2,
            ..RateLimitConfig::default()
        },
        true,
    )
    .await;
    let ws = w.workspace("r2limit").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let bob = w.human(ws, "person-b", "member").await;

    // 1. Over batch cap (51 ids) -> 400 (uses separate member `bob` so alice's 2-unit window is clean).
    let over: Vec<Uuid> = (0..=MAX_RESOLVE_MESSAGE_IDS)
        .map(|_| Uuid::new_v4())
        .collect();
    let (status, _) = w
        .resolve_post(&bob.jwt, ws, json!({ "messageIds": over }))
        .await;
    assert_eq!(status, 400, "51 messageIds must be 400");

    // 2. Unknown field (`targetIds`) -> 400.
    let (status, _) = w
        .resolve_post(
            &bob.jwt,
            ws,
            json!({ "messageIds": [], "targetIds": [Uuid::new_v4()] }),
        )
        .await;
    assert_eq!(status, 400, "targetIds must be 400");

    // 3. Per-member budget (limit = 2): 1st and 2nd -> 200, 3rd -> 429 + Retry-After.
    for attempt in 1..=2 {
        let (status, text) = w
            .resolve_post(&alice.jwt, ws, json!({ "messageIds": [Uuid::new_v4()] }))
            .await;
        assert_eq!(status, 200, "attempt {attempt}: {text}");
    }
    let third = w
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/message-refs/resolve",
            w.base
        ))
        .bearer_auth(&alice.jwt)
        .json(&json!({ "messageIds": [Uuid::new_v4()] }))
        .send()
        .await
        .expect("third request");
    assert_eq!(third.status(), 429, "third request must be 429");
    assert!(
        third.headers().get("retry-after").is_some(),
        "429 carries Retry-After"
    );
    // ADR-0226 증보 E5 (#7207): 「보낸 곳」 spends the same budget — spent by resolve, it is 429 too.
    let (status, text) = w
        .sent_post(&alice.jwt, ws, json!({ "messageIds": [Uuid::new_v4()] }))
        .await;
    assert_eq!(status, 429, "sent-places shares the resolve budget: {text}");
}

/// D10: turning `MOMO_MESSAGE_REFS_ENABLED` off hides stubs and resolved refs on realtime,
/// history, replies, and resolve (empty lists) while origin and audit recording continue; turning
/// it back on surfaces the already-recorded origin line.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn display_switch_off_hides_stubs_and_resolved_refs_while_recording_continues() {
    let w_off = World::new(RateLimitConfig::default(), false).await;
    let ws = w_off.workspace("r2switch").await;
    let alice = w_off.human(ws, "person-a", "owner").await;

    let origin = w_off.channel(ws, "public", Some("sw-origin"), true).await;
    let dest = w_off.channel(ws, "public", Some("sw-dest"), true).await;
    w_off.join(ws, origin, alice.id).await;
    w_off.join(ws, dest, alice.id).await;

    let agent = w_off
        .hosted_agent(ws, alice.id, &[origin, dest], "bot-sw")
        .await;
    w_off.join(ws, origin, agent.id).await;
    w_off.join(ws, dest, agent.id).await;

    let (_, posted_id, _) = w_off
        .mention_and_post_elsewhere(
            ws,
            &alice,
            &agent,
            origin,
            "switch off request",
            dest,
            "switch off post",
            None,
        )
        .await;

    // 1. Recording continued: 1 message_ref row + 1 audit_log row.
    let ref_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM message_ref WHERE workspace_id = $1 AND message_id = $2",
    )
    .bind(ws)
    .bind(posted_id)
    .fetch_one(&w_off.su)
    .await
    .expect("ref count");
    assert_eq!(
        ref_count, 1,
        "origin row must still be recorded when switch is off"
    );

    let audit_count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log \
          WHERE workspace_id = $1 AND action = 'message.posted_on_request' AND target_id = $2",
    )
    .bind(ws)
    .bind(posted_id)
    .fetch_one(&w_off.su)
    .await
    .expect("audit count");
    assert_eq!(
        audit_count, 1,
        "audit row must still be recorded when switch is off"
    );

    // 2. Realtime `message.new` frame has NO `refs` stub.
    let frame: Value = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'message.new' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(ws)
    .bind(posted_id.to_string())
    .fetch_one(&w_off.su)
    .await
    .expect("outbox frame");
    assert!(
        frame["data"]["payload"].get("refs").is_none(),
        "switch off suppresses realtime ref stubs: {frame}"
    );

    // 3. History has NO `refs` and NO `resolvedRefs`.
    let hist: Value = w_off
        .http
        .get(format!(
            "{}/v1/workspaces/{ws}/channels/{dest}/messages",
            w_off.base
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("history off")
        .json()
        .await
        .expect("json");
    let row = hist["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"].as_str() == Some(&posted_id.to_string()))
        .expect("posted message");
    assert!(row.get("refs").is_none(), "switch off omits refs: {row}");
    assert!(
        row.get("resolvedRefs").is_none(),
        "switch off omits resolvedRefs: {row}"
    );

    // 4. Batch resolve returns empty list `[]` for the recorded message.
    let (status, text) = w_off
        .resolve_post(&alice.jwt, ws, json!({ "messageIds": [posted_id] }))
        .await;
    assert_eq!(status, 200, "{text}");
    let body: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(body["refs"][posted_id.to_string()], json!([]));

    // 5. Turning the switch back ON surfaces the already-recorded ref on history and resolve.
    let base_on = start_server(w_off.app.clone(), RateLimitConfig::default(), true).await;
    let hist_on: Value = w_off
        .http
        .get(format!(
            "{base_on}/v1/workspaces/{ws}/channels/{dest}/messages"
        ))
        .bearer_auth(&alice.jwt)
        .send()
        .await
        .expect("history on")
        .json()
        .await
        .expect("json");
    let row_on = hist_on["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["id"].as_str() == Some(&posted_id.to_string()))
        .expect("posted message on");
    assert_eq!(row_on["refs"].as_array().unwrap().len(), 1);
    assert_eq!(row_on["resolvedRefs"][0]["state"], "ready");

    let resolve_on: Value = w_off
        .http
        .post(format!("{base_on}/v1/workspaces/{ws}/message-refs/resolve"))
        .bearer_auth(&alice.jwt)
        .json(&json!({ "messageIds": [posted_id] }))
        .send()
        .await
        .expect("resolve on")
        .json()
        .await
        .expect("json");
    assert_eq!(
        resolve_on["refs"][posted_id.to_string()][0]["state"],
        "ready"
    );
}

/// ADR-0226 addendum 2026-12-05 (#6366): a non-REST `momo_app` edit path (approval card
/// settlement via `POST …/approvals/{id}/decision` -> `settle_approval_card_in_tx` ->
/// `emit_message_edited_in_tx` -> `publish_message_edited_in_tx`) attaches all ref stubs on
/// `message.edited` with zero resolved target or on-behalf bytes when the switch is on, and omits
/// the `refs` key when the switch is off.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn non_rest_app_edit_path_carries_ref_stubs_and_respects_display_switch() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws = w.workspace("r2cardedit").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let bob = w.human(ws, "person-b", "member").await;

    let private_origin = w
        .channel(ws, "private", Some(SECRET_ORIGIN_CHANNEL_NAME), false)
        .await;
    let dest = w.channel(ws, "public", Some("card-dest-6366"), true).await;
    w.join(ws, private_origin, alice.id).await;
    w.join(ws, dest, alice.id).await;
    w.join(ws, dest, bob.id).await;

    let agent = w
        .hosted_agent(ws, alice.id, &[private_origin, dest], "bot-card")
        .await;
    w.join(ws, private_origin, agent.id).await;
    w.join(ws, dest, agent.id).await;

    let (trigger_id, _, _) = w
        .say(&alice.jwt, ws, private_origin, SECRET_ORIGIN_EXCERPT, None)
        .await;

    // 1. Switch ON: rejecting the approval card settles it via `settle_approval_card_in_tx` and
    //    emits a `message.edited` outbox row carrying both ref stubs in ordinal order and zero
    //    resolved target / on-behalf fields. (`bob` decides so `alice.id` is never in `decided_by`.)
    let (run_on, approval_on, card_on) = w
        .seed_parked_approval_card(ws, dest, agent.id, alice.id)
        .await;
    let ref_on_0 = w
        .insert_origin_ref(ws, card_on, "message", trigger_id, run_on, alice.id)
        .await;
    let ref_on_1 = w
        .insert_mention_ref(ws, card_on, 1, "channel", private_origin)
        .await;

    let decide_on = w
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/approvals/{approval_on}/decision",
            w.base
        ))
        .bearer_auth(&bob.jwt)
        .json(&json!({
            "approval_id": approval_on,
            "approve": false,
            "client_decision_id": Uuid::new_v4(),
        }))
        .send()
        .await
        .expect("decide on");
    assert_eq!(decide_on.status(), 200, "approval reject must succeed");

    let edited_on: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'message.edited' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(ws)
    .bind(card_on.to_string())
    .fetch_all(&w.su)
    .await
    .expect("read message.edited for card_on");
    assert_eq!(
        edited_on.len(),
        1,
        "settling card_on must emit one message.edited frame"
    );
    let frame_on = &edited_on[0];
    assert_eq!(
        frame_on["data"]["payload"]["refs"],
        json!([
            {"id": ref_on_0, "role": "origin", "kind": "message", "ordinal": 0},
            {"id": ref_on_1, "role": "mention", "kind": "channel", "ordinal": 1},
        ]),
        "non-REST momo_app edit frame must carry all stubs in ordinal order: {frame_on}"
    );
    let wire_on = frame_on.to_string();
    for forbidden in [
        private_origin.to_string(),
        trigger_id.to_string(),
        alice.id.to_string(),
        SECRET_ORIGIN_CHANNEL_NAME.to_string(),
        SECRET_ORIGIN_EXCERPT.to_string(),
        "onBehalfOfMemberId".to_string(),
        "on_behalf_of_member_id".to_string(),
        "resolvedRefs".to_string(),
        "targetId".to_string(),
        "target_id".to_string(),
    ] {
        assert!(
            !wire_on.contains(&forbidden),
            "non-REST edit frame leaked `{forbidden}`: {wire_on}"
        );
    }

    // 2. Switch OFF: the identical settlement path omits the `refs` key completely.
    let base_off = start_server(w.app.clone(), RateLimitConfig::default(), false).await;
    let (run_off, approval_off, card_off) = w
        .seed_parked_approval_card(ws, dest, agent.id, alice.id)
        .await;
    let _ = w
        .insert_origin_ref(ws, card_off, "message", trigger_id, run_off, alice.id)
        .await;
    let _ = w
        .insert_mention_ref(ws, card_off, 1, "channel", private_origin)
        .await;

    let decide_off = w
        .http
        .post(format!(
            "{base_off}/v1/workspaces/{ws}/approvals/{approval_off}/decision"
        ))
        .bearer_auth(&bob.jwt)
        .json(&json!({
            "approval_id": approval_off,
            "approve": false,
            "client_decision_id": Uuid::new_v4(),
        }))
        .send()
        .await
        .expect("decide off");
    assert_eq!(
        decide_off.status(),
        200,
        "approval reject (off) must succeed"
    );

    let edited_off: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'message.edited' \
            AND payload->'data'->'payload'->>'id' = $2",
    )
    .bind(ws)
    .bind(card_off.to_string())
    .fetch_all(&w.su)
    .await
    .expect("read message.edited for card_off");
    assert_eq!(
        edited_off.len(),
        1,
        "settling card_off must emit one message.edited frame"
    );
    assert!(
        edited_off[0]["data"]["payload"].get("refs").is_none(),
        "switch off must omit refs on non-REST edit frame: {}",
        edited_off[0]
    );
}

async fn insert_text(w: &World, ws: Uuid, ch: Uuid, author: Uuid, root: Option<Uuid>) -> Uuid {
    let seq: i64 = sqlx::query_scalar(
        "UPDATE channel_seq SET last_seq = last_seq + 1 \
          WHERE workspace_id = $1 AND channel_id = $2 RETURNING last_seq",
    )
    .bind(ws)
    .bind(ch)
    .fetch_one(&w.su)
    .await
    .expect("bump seq");
    sqlx::query_scalar(
        "INSERT INTO message \
           (workspace_id, channel_id, seq, hlc_ts, hlc_count, author_member_id, type, body, root_id) \
         VALUES ($1, $2, $3, 1764900000000, 0, $4, 'text', 'thread words', $5) RETURNING id",
    )
    .bind(ws)
    .bind(ch)
    .bind(seq)
    .bind(author)
    .bind(root)
    .fetch_one(&w.su)
    .await
    .expect("insert text")
}

fn inbox_item_for(page: &Value, message: Uuid) -> &Value {
    page["items"]
        .as_array()
        .expect("items")
        .iter()
        .find(|item| item["message"]["id"] == message.to_string())
        .expect("an inbox item for the message")
}

/// ADR-0226 증보 E6 (#7237): an inbox item carries its message's stubs (ordinal included) and never
/// the person the run acted for — the resolve read is where that id lives. A guest reader, a deleted
/// message and the display switch off carry none; a developer token reads the same stubs.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn inbox_items_carry_ref_stubs_and_never_the_requester() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws = w.workspace("r7237").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let guest = w.human(ws, "person-g", "guest").await;
    let carol = w.human(ws, "person-c", "member").await;
    let ch = w.channel(ws, "public", Some("inbox-refs"), true).await;
    let agent = w.hosted_agent(ws, alice.id, &[ch], "bot-inbox").await;
    for member in [alice.id, guest.id, carol.id, agent.id] {
        w.join(ws, ch, member).await;
    }
    let run = w.seed_run(ws, ch, agent.id, carol.id).await;
    // Real thread-reply items: the root's author and whoever already wrote in the thread.
    let root = insert_text(&w, ws, ch, alice.id, None).await;
    insert_text(&w, ws, ch, guest.id, Some(root)).await;
    let live = insert_text(&w, ws, ch, agent.id, Some(root)).await;
    let gone = insert_text(&w, ws, ch, agent.id, Some(root)).await;
    let origin = w
        .insert_origin_ref(ws, live, "channel", ch, run, carol.id)
        .await;
    let picked = w.insert_mention_ref(ws, live, 1, "channel", ch).await;
    w.insert_origin_ref(ws, gone, "channel", ch, run, carol.id)
        .await;
    sqlx::query("UPDATE message SET state = 'deleted', deleted_at = now() WHERE id = $1")
        .bind(gone)
        .execute(&w.su)
        .await
        .expect("delete gone");
    let read = |base: &str, bearer: &str| {
        let request = w
            .http
            .get(format!("{base}/v1/workspaces/{ws}/inbox"))
            .bearer_auth(bearer);
        async move {
            let response = request.send().await.expect("inbox");
            assert_eq!(response.status(), 200, "inbox read");
            response.text().await.expect("inbox text")
        }
    };
    let stubs = json!([
        {"id": origin.to_string(), "role": "origin", "kind": "channel", "ordinal": 0},
        {"id": picked.to_string(), "role": "mention", "kind": "channel", "ordinal": 1},
    ]);
    let carol_id = carol.id.to_string();

    // A person's app session and a developer token: stubs in order, exactly these keys, no requester.
    let dev = w.issue_dev_token(ws, alice.id, None).await;
    for (door, bearer) in [("app session", &alice.jwt), ("developer token", &dev)] {
        let text = read(&w.base, bearer).await;
        let page: Value = serde_json::from_str(&text).expect("inbox json");
        assert_eq!(inbox_item_for(&page, live)["refs"], stubs, "{door}: {text}");
        assert!(
            inbox_item_for(&page, gone).get("refs").is_none(),
            "{door}: a deleted message carries no stubs: {text}"
        );
        assert!(
            !text.contains(&carol_id),
            "{door} leaked the requester: {text}"
        );
        assert!(!text.contains("onBehalfOf"), "{door}: {text}");
        assert!(!text.contains("resolvedRefs"), "{door}: {text}");
    }
    // Positive control: the resolve read of the same message does name the requester.
    let (status, resolved) = w
        .resolve_post(&alice.jwt, ws, json!({ "messageIds": [live] }))
        .await;
    assert_eq!(status, 200, "{resolved}");
    assert!(
        resolved.contains(&carol_id),
        "resolve names the requester: {resolved}"
    );

    // A guest reader: the item is there, its stubs are not.
    let guest_page: Value = serde_json::from_str(&read(&w.base, &guest.jwt).await).unwrap();
    let guest_item = inbox_item_for(&guest_page, live);
    assert!(guest_item.get("refs").is_none(), "guest: {guest_item}");

    // The display switch off: the same database, no stubs.
    let base_off = start_server(w.app.clone(), RateLimitConfig::default(), false).await;
    let off_page: Value = serde_json::from_str(&read(&base_off, &alice.jwt).await).unwrap();
    let off_item = inbox_item_for(&off_page, live);
    assert!(off_item.get("refs").is_none(), "switch off: {off_item}");
}

/// ADR-0226 증보 E5 · I11 (#7207): 「보낸 곳」 answers one empty value for every asked message the
/// viewer cannot read — judged by resolve's own `visible_source`, so a live asked message below the
/// 1:1 leave floor stays empty — and for one nothing was sent from or only a `mention` row points
/// at. Each sent message is resolved for the viewer; a hidden place is the state word alone, sorts
/// after the visible ones, and still counts in `more`.
#[tokio::test]
#[ignore = "needs a dedicated real Postgres"]
async fn sent_places_answer_alike_resolve_for_the_viewer_and_read_origin_rows_only() {
    let w = World::new(RateLimitConfig::default(), true).await;
    let ws = w.workspace("e5sent").await;
    let ws_b = w.workspace("e5sentb").await;
    let alice = w.human(ws, "person-a", "owner").await;
    let bob = w.human(ws, "person-b", "member").await;
    let carol = w.human(ws_b, "person-c", "owner").await;
    let ask = w.channel(ws, "public", Some("e5-ask"), true).await;
    let open = w.channel(ws, "public", Some("e5-open"), true).await;
    let secret = w
        .channel(ws, "private", Some("e5-secret-room"), false)
        .await;
    let dm = w.channel(ws, "dm", None, false).await;
    let foreign = w.channel(ws_b, "public", None, true).await;
    for (ch, m) in [
        (ask, alice.id),
        (open, alice.id),
        (secret, alice.id),
        (dm, alice.id),
    ] {
        w.join(ws, ch, m).await;
    }
    for ch in [ask, open, dm] {
        w.join(ws, ch, bob.id).await;
    }
    w.join(ws_b, foreign, carol.id).await;
    let agent = w.hosted_agent(ws, alice.id, &[ask], "bot-e5").await;
    let run = w.seed_run(ws, ask, agent.id, alice.id).await;
    let (asked, _, _) = w.say(&alice.jwt, ws, ask, "please post", None).await;
    let (asked_two, _, _) = w.say(&alice.jwt, ws, ask, "post twice", None).await;
    let mut hidden_bytes = vec![secret.to_string(), "E5-SECRET-SENT".to_string()];
    let mut sent = Vec::new();
    for (ch, to, body) in [
        (secret, asked, "E5-SECRET-SENT one"),
        (open, asked, "보낸 글 하나"),
        (open, asked, "곧 지울 글"),
        (secret, asked_two, "E5-SECRET-SENT two"),
        (secret, asked, "E5-SECRET-SENT three"),
        (open, asked, "보낸 글 둘"),
        (open, asked_two, "보낸 글 셋"),
    ] {
        let (id, seq, _) = w.say(&alice.jwt, ws, ch, body, None).await;
        let ref_id = w
            .insert_origin_ref(ws, id, "message", to, run, alice.id)
            .await;
        if ch == secret {
            hidden_bytes.extend([id.to_string(), ref_id.to_string()]);
        }
        sent.push((id, seq));
    }
    w.delete_msg(&alice.jwt, ws, sent[2].0).await;

    // Bob: visible places by send time, then hidden ones; three shown, the rest in `more`.
    let (status, text) = w
        .sent_post(&bob.jwt, ws, json!({ "messageIds": [asked, asked_two] }))
        .await;
    assert_eq!(status, 200, "{text}");
    for needle in &hidden_bytes {
        assert!(
            !text.contains(needle.as_str()),
            "hidden place leaked {needle}: {text}"
        );
    }
    let body: Value = serde_json::from_str(&text).expect("json");
    let one = &body["sent"][asked.to_string()];
    assert_eq!(
        one["more"], 2,
        "two hidden places beyond the three shown: {one}"
    );
    assert_eq!(one["places"][0]["state"], "ready");
    assert_eq!(one["places"][0]["messageId"], sent[1].0.to_string());
    assert_eq!(one["places"][0]["seq"], sent[1].1);
    assert_eq!(one["places"][0]["channelId"], open.to_string());
    assert_eq!(one["places"][0]["authorMemberId"], alice.id.to_string());
    assert_eq!(one["places"][0]["excerpt"], "보낸 글 하나");
    assert!(one["places"][0]["createdAtMs"].as_i64().is_some());
    assert_eq!(
        one["places"][1],
        json!({ "state": "deleted", "channelId": open.to_string() })
    );
    assert_eq!(one["places"][2]["messageId"], sent[5].0.to_string());
    let two = &body["sent"][asked_two.to_string()];
    assert_eq!(
        two["places"][0]["messageId"],
        sent[6].0.to_string(),
        "{two}"
    );
    assert_eq!(
        two["places"][1],
        json!({ "state": "hidden" }),
        "hidden sorts last: {two}"
    );
    assert_eq!(two["more"], 0);

    // Positive control: alice can read the private room, so her first place is the earliest send.
    let (_, text) = w
        .sent_post(&alice.jwt, ws, json!({ "messageIds": [asked] }))
        .await;
    let mine: Value = serde_json::from_str(&text).expect("json");
    assert_eq!(
        mine["sent"][asked.to_string()]["places"][0]["messageId"],
        sent[0].0.to_string()
    );
    assert_eq!(mine["sent"][asked.to_string()]["more"], 2);

    // Asked messages bob cannot read, or that nothing was sent from, all answer the same bytes.
    let (in_secret, _, _) = w.say(&alice.jwt, ws, secret, "asked in secret", None).await;
    let (in_dm, dm_seq, _) = w.say(&alice.jwt, ws, dm, "asked in dm", None).await;
    let (deleted, _, _) = w.say(&alice.jwt, ws, ask, "asked then deleted", None).await;
    let (only_mention, _, _) = w.say(&alice.jwt, ws, ask, "only mentioned", None).await;
    let (never, _, _) = w.say(&alice.jwt, ws, ask, "nothing sent", None).await;
    let (in_foreign, _, _) = w
        .say(&carol.jwt, ws_b, foreign, "other workspace", None)
        .await;
    for to in [in_secret, in_dm, deleted] {
        let (id, _, _) = w.say(&alice.jwt, ws, open, "sent on request", None).await;
        w.insert_origin_ref(ws, id, "message", to, run, alice.id)
            .await;
    }
    w.insert_mention_ref(ws, sent[1].0, 1, "message", only_mention)
        .await;
    w.delete_msg(&alice.jwt, ws, deleted).await;
    w.dm_leave(&bob.jwt, ws, dm, dm_seq).await;
    let (_, text) = w
        .sent_post(&alice.jwt, ws, json!({ "messageIds": [in_dm] }))
        .await;
    assert!(
        text.contains("\"state\":\"ready\""),
        "alice has no floor in the dm: {text}"
    );
    for (label, id) in [
        ("not a member", in_secret),
        ("below the 1:1 leave floor", in_dm),
        ("deleted", deleted),
        ("mention row only", only_mention),
        ("nothing sent", never),
        ("other workspace", in_foreign),
        ("missing", Uuid::new_v4()),
    ] {
        let (status, text) = w
            .sent_post(&bob.jwt, ws, json!({ "messageIds": [id] }))
            .await;
        assert_eq!(status, 200, "{label}: {text}");
        let empty = format!("{{\"sent\":{{\"{id}\":{{\"places\":[],\"more\":0}}}}}}");
        assert_eq!(text, empty, "{label} must answer the same empty value");
    }
}
