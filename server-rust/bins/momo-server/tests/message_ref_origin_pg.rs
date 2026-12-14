//! #6184 — the origin line of an agent's post elsewhere (ADR-0226 D1 · D2 · D3 · D9 · D10, R1).
//!
//! A hosted agent is mentioned by a person over REST, claims the job through the Agent Port, and then
//! posts with `oort_message_post` over real TCP against a real PG18, as the api's runtime role
//! (`momo_app`, no BYPASSRLS). Fixtures are seeded as the superuser. Every test measures **rows**
//! (messages, `message_ref`, `audit_log`, `agent_run`), not only the answer.
//!
//! ```text
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:PORT/DB \
//!   cargo test -p momo-server --test message_ref_origin_pg -- --ignored --test-threads=1
//! ```
//!
//! | test | acceptance | red when |
//! |---|---|---|
//! | `a_post_elsewhere_records_one_origin_and_one_audit_line` | D3 · I7 · D2 `message.run_id` | the same-place rule, the audit write, the dedupe skip, or `message.run_id` gets the run |
//! | `every_forged_or_stale_handle_refuses_the_whole_post` | D3 꾸밈 넷 · I4 첫 걸음 | a binding check, the lease check, the parked/settled check, or the closed input |
//! | `a_handle_opens_no_place_the_post_could_not_reach` | I6 | the place check is skipped or reordered when a handle is present |
//! | `a_sub_run_marks_the_root_runs_person_and_place` | D3 하위 run | the root walk stops at the posting run |
//! | `a_run_acts_for_the_human_author_of_the_message_that_woke_it` | D3 쓰는 규칙 · I9 | the author/kind rule, the parent rule, or a parent/person read from `message.run_id` |
//! | `one_run_marks_at_most_five_posts_then_the_whole_post_is_refused` | D10 | the count, its bound, or a refused post that keeps its message or audit line |
//! | `the_ref_table_keeps_its_rules_in_the_database` | D2 · I1 ① · RLS | a CHECK, the human guard, a same-workspace key, RLS, or a text column beside role/kind |
//! | `only_the_api_reads_and_appends_the_ref_table` | D2 append-only | a grant beyond momo_app SELECT/INSERT |
//! | `the_ref_lockdown_is_one_text_in_three_files` (no DB) | D2 | an edit to one copy of the block and not the others |
//! | `parent_run_id_is_written_from_one_place` (no DB) | I9 | a new code site gives a run a parent |
//! | `picked_refs_land_in_order_only_when_every_marker_pairs` | #7206 증보 E1 · E2 | the pairing check, the code rule, the cap, or the rows' order |
//! | `an_unreadable_pick_refuses_the_whole_post_with_one_answer` | #7206 D4 · I4 | the readability check, or one case answering differently |
//! | `the_write_switch_off_refuses_refs_as_the_closed_input` | #7206 증보 E2 스위치 | the switch is not read, or refuses a plain body |
//! | `an_agent_edit_keeps_its_markers_and_a_persons_writes_no_row` | #7206 증보 E2 고치기 | the edit check, or a person's edit writing a row |

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;

use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_mcp::{decode_lease_handle, encode_lease_handle, LeaseHandle};
use momo_server::config::AgentPortConfig;
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "message-ref-6184-pg-signing-secret";
const MODERN_VERSION: &str = "2026-07-28";
const PATH: &str = "/v1/mcp/agent-port";
const AUDIENCE: &str = "/v1/mcp/agent-port";
/// A body marker that must never reach an audit line (I7).
const BODY_MARKER: &str = "출처표식본문-7f3a";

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

async fn start_server(pool: PgPool, ref_picks: bool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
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
    })
    .with_message_ref_picks_enabled(ref_picks);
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

async fn exec(su: &PgPool, sql: &str, binds: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    query
        .execute(su)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"));
}

async fn count(su: &PgPool, sql: &str, binds: &[Uuid]) -> i64 {
    let mut query = sqlx::query_scalar::<_, i64>(sql);
    for bind in binds {
        query = query.bind(*bind);
    }
    query
        .fetch_one(su)
        .await
        .unwrap_or_else(|e| panic!("{sql}: {e}"))
}

async fn seed_hosted_agent(
    su: &PgPool,
    ws: Uuid,
    human: Uuid,
    approved: &[Uuid],
    name: &str,
) -> Agent {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) \
         VALUES($1,$2,'agent',$3,$4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("{name}-{}", &id.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("agent member");
    sqlx::query(
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
    )
    .bind(id)
    .bind(ws)
    .bind(human)
    .execute(su)
    .await
    .expect("agent row");
    exec(
        su,
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
        &[ws, id],
    )
    .await;
    exec(
        su,
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
        &[id, ws, human],
    )
    .await;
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
    .bind(human)
    .bind(approved.to_vec())
    .execute(su)
    .await
    .expect("connection");
    let bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let token: Uuid = sqlx::query_scalar(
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
    .bind(AUDIENCE)
    .bind(human)
    .fetch_one(su)
    .await
    .expect("token");
    exec(
        su,
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, \
           proved_at=now(), proved_by=$4 WHERE workspace_id=$1 AND id=$2",
        &[ws, connection, token, id],
    )
    .await;
    Agent { id, bearer, token }
}

// ---------------------------------------------------------------------------
// fixtures
// ---------------------------------------------------------------------------

struct Agent {
    id: Uuid,
    bearer: String,
    #[allow(dead_code)]
    token: Uuid,
}

struct World {
    su: PgPool,
    base: String,
    http: reqwest::Client,
    ws: Uuid,
    /// The person who asks.
    human: Uuid,
    human_jwt: String,
    /// A second person in the workspace.
    second: Uuid,
    agent: Agent,
    other: Agent,
    /// The run's channel.
    channel: Uuid,
    /// Another channel the agent's connection is approved for and it belongs to.
    side: Uuid,
    /// A channel the agent belongs to but the connection is not approved for.
    unapproved: Uuid,
    /// A channel the connection is approved for but the agent does not belong to.
    not_member: Uuid,
    /// Two people's DM the connection names but the agent was never seated in.
    unseated_dm: Uuid,
}

async fn new_channel(su: &PgPool, ws: Uuid, kind: &str) -> Uuid {
    let id = Uuid::new_v4();
    let dm_key = (kind == "dm").then(|| format!("test:{}", id.simple()));
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, dm_key, browse_listed) \
         VALUES($1,$2,$3::channel_kind,$4,$5,$6)",
    )
    .bind(id)
    .bind(ws)
    .bind(kind)
    .bind((kind != "dm").then(|| format!("c-{}", id.simple())))
    .bind(dm_key)
    .bind(kind == "public")
    .execute(su)
    .await
    .expect("channel");
    exec(
        su,
        "INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)",
        &[id, ws],
    )
    .await;
    id
}

async fn new_human(su: &PgPool, ws: Uuid, name: &str, role: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) VALUES($1,$2,'human',$3,$4)",
    )
    .bind(id)
    .bind(ws)
    .bind(name)
    .bind(format!("p-{}", &id.simple().to_string()[..10]))
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(id)
    .bind(ws)
    .bind(format!("{id}@ref6184.test"))
    .execute(su)
    .await
    .expect("human identity");
    sqlx::query("INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,$3::membership_role)")
        .bind(ws)
        .bind(id)
        .bind(role)
        .execute(su)
        .await
        .expect("workspace membership");
    id
}

async fn join(su: &PgPool, ws: Uuid, channel: Uuid, member: Uuid) {
    exec(
        su,
        "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)",
        &[ws, channel, member],
    )
    .await;
}

async fn new_workspace(su: &PgPool) -> Uuid {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(ws)
        .bind(format!("ref-{}", ws.simple()))
        .execute(su)
        .await
        .expect("workspace");
    ws
}

async fn world() -> World {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let ws = new_workspace(&su).await;
    let human = new_human(&su, ws, "김도현", "owner").await;
    let second = new_human(&su, ws, "이서윤", "member").await;
    let channel = new_channel(&su, ws, "public").await;
    let side = new_channel(&su, ws, "public").await;
    let unapproved = new_channel(&su, ws, "public").await;
    let not_member = new_channel(&su, ws, "public").await;
    let unseated_dm = new_channel(&su, ws, "dm").await;
    let agent = seed_hosted_agent(
        &su,
        ws,
        human,
        &[channel, side, not_member, unseated_dm],
        "courier",
    )
    .await;
    let other = seed_hosted_agent(&su, ws, human, &[channel, side], "bystander").await;
    for id in [channel, side] {
        for member in [human, second, agent.id, other.id] {
            join(&su, ws, id, member).await;
        }
    }
    for member in [human, agent.id] {
        join(&su, ws, unapproved, member).await;
    }
    join(&su, ws, not_member, human).await;
    for member in [human, second] {
        join(&su, ws, unseated_dm, member).await;
    }
    let human_jwt = momo_auth::sign_access(human, ws, &[], TEST_JWT_SECRET)
        .expect("sign")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'ref-6184')",
    )
    .bind(ws)
    .bind(human)
    .bind(&human_jwt)
    .execute(&su)
    .await
    .expect("session");
    let base = start_server(app_pool().await, true).await;
    World {
        su,
        base,
        http: reqwest::Client::new(),
        ws,
        human,
        human_jwt,
        second,
        agent,
        other,
        channel,
        side,
        unapproved,
        not_member,
        unseated_dm,
    }
}

/// A person's message in \`channel\` (optionally a reply in a thread).
async fn say(w: &World, channel: Uuid, body: &str, root: Option<Uuid>) -> Uuid {
    let mut request = json!({"clientMsgId": Uuid::new_v4(), "body": body});
    if let Some(root) = root {
        request["rootId"] = json!(root);
    }
    let sent: Value = w
        .http
        .post(format!(
            "{}/v1/workspaces/{}/channels/{channel}/messages",
            w.base, w.ws
        ))
        .bearer_auth(&w.human_jwt)
        .json(&request)
        .send()
        .await
        .expect("send")
        .json()
        .await
        .expect("send body");
    Uuid::parse_str(sent["id"].as_str().unwrap_or_else(|| panic!("{sent}"))).unwrap()
}

async fn handle_of(su: &PgPool, member: Uuid) -> String {
    sqlx::query_scalar("SELECT handle FROM member WHERE id=$1")
        .bind(member)
        .fetch_one(su)
        .await
        .unwrap()
}

/// A person mentions the agent in the run channel; the agent claims the job. (trigger, run, handle)
async fn mentioned_run(w: &World) -> (Uuid, Uuid, String) {
    let name = handle_of(&w.su, w.agent.id).await;
    let trigger = say(
        w,
        w.channel,
        &format!("@{name} 정리해서 옆 채널에 알려 주세요"),
        None,
    )
    .await;
    let run: Uuid = sqlx::query_scalar(
        "SELECT id FROM agent_run WHERE workspace_id=$1 AND trigger_message_id=$2",
    )
    .bind(w.ws)
    .bind(trigger)
    .fetch_one(&w.su)
    .await
    .expect("the mention raised a run");
    let handle = claim_handle(w, run).await;
    (trigger, run, handle)
}

/// Claim the agent's pending jobs and return the handle whose sealed run is \`run\`.
async fn claim_handle(w: &World, run: Uuid) -> String {
    let (status, claimed) = call(w, &w.agent.bearer, "oort_jobs_claim", json!({"limit": 10})).await;
    assert_eq!(status, 200, "{claimed}");
    claimed["result"]["structuredContent"]["jobs"]
        .as_array()
        .expect("jobs")
        .iter()
        .filter_map(|job| job["leaseHandle"].as_str())
        .find(|raw| {
            decode_lease_handle(raw, &envelope_secret())
                .map(|handle| handle.run_id == run)
                .unwrap_or(false)
        })
        .expect("a handle for the run")
        .to_string()
}

fn opened(raw: &str) -> LeaseHandle {
    decode_lease_handle(raw, &envelope_secret()).expect("the server's handle opens")
}

fn sealed(handle: LeaseHandle) -> String {
    encode_lease_handle(handle, &envelope_secret()).expect("seal")
}

/// \`oort_message_post\` as the agent. (refused?, answer)
async fn post(
    w: &World,
    bearer: &str,
    channel: Uuid,
    client_msg_id: Uuid,
    root: Option<Uuid>,
    handle: Option<&str>,
) -> (bool, Value) {
    let mut arguments = json!({
        "channelId": channel,
        "clientMsgId": client_msg_id,
        "body": format!("옆 채널 알림 {BODY_MARKER}"),
    });
    if let Some(root) = root {
        arguments["rootId"] = json!(root);
    }
    if let Some(handle) = handle {
        arguments["leaseHandle"] = json!(handle);
    }
    post_raw(w, bearer, arguments).await
}

async fn post_raw(w: &World, bearer: &str, arguments: Value) -> (bool, Value) {
    let (status, answer) = call(w, bearer, "oort_message_post", arguments).await;
    let refused = status != 200
        || answer.get("error").is_some()
        || answer["result"]["isError"].as_bool() == Some(true);
    (refused, answer)
}

/// The refusal part of an answer, without the request id (two refusals compared byte for byte).
fn refusal_shape(answer: &Value) -> Value {
    let mut shape = answer.clone();
    if let Some(map) = shape.as_object_mut() {
        map.remove("id");
    }
    shape
}

/// The contract code of a refusal: the JSON-RPC error code that names the check which refused
/// (-32602 closed input, -32003 a handle that is not this caller's, -32004 a target that is gone,
/// -32005 a lease or run state that refuses). An internal error (-32603) is not a refusal.
fn refusal_code(answer: &Value) -> i64 {
    answer["error"]["code"]
        .as_i64()
        .unwrap_or_else(|| panic!("a JSON-RPC error: {answer}"))
}

async fn messages_with(su: &PgPool, ws: Uuid, client_msg_id: Uuid) -> i64 {
    count(
        su,
        "SELECT count(*) FROM message WHERE workspace_id=$1 AND client_msg_id=$2",
        &[ws, client_msg_id],
    )
    .await
}

async fn refs_of_run(su: &PgPool, ws: Uuid, run: Uuid) -> i64 {
    count(
        su,
        "SELECT count(*) FROM message_ref WHERE workspace_id=$1 AND run_id=$2",
        &[ws, run],
    )
    .await
}

async fn origin_audits(su: &PgPool, ws: Uuid, run: Uuid) -> i64 {
    count(
        su,
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND run_id=$2 \
           AND action='message.posted_on_request'",
        &[ws, run],
    )
    .await
}

async fn message_id_of(su: &PgPool, ws: Uuid, client_msg_id: Uuid) -> Uuid {
    sqlx::query_scalar("SELECT id FROM message WHERE workspace_id=$1 AND client_msg_id=$2")
        .bind(ws)
        .bind(client_msg_id)
        .fetch_one(su)
        .await
        .expect("the message")
}

async fn auto_reply_streak(su: &PgPool, channel: Uuid, agent: Uuid) -> i32 {
    let mut conn = su.acquire().await.unwrap();
    momo_messaging::agent_auto_reply_streak_in_tx(&mut conn, channel, agent)
        .await
        .expect("streak")
}

fn body(method: &str, extra: Value) -> Value {
    let mut params = json!({
        "_meta": {
            "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {}
        }
    });
    for (key, value) in extra.as_object().expect("object") {
        params[key] = value.clone();
    }
    json!({"jsonrpc": "2.0", "id": Uuid::new_v4().to_string(), "method": method, "params": params})
}

async fn call(w: &World, bearer: &str, tool: &str, arguments: Value) -> (u16, Value) {
    let response = w
        .http
        .post(format!("{}{PATH}", w.base))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool)
        .bearer_auth(bearer)
        .json(&body(
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
        ))
        .send()
        .await
        .expect("tools/call");
    let status = response.status().as_u16();
    (status, response.json().await.expect("JSON-RPC body"))
}

// ---------------------------------------------------------------------------
// D3 · I7 · D2 — the one door, and what it writes
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_post_elsewhere_records_one_origin_and_one_audit_line() {
    let w = world().await;
    let (trigger, run, handle) = mentioned_run(&w).await;
    let on_behalf: Option<Uuid> =
        sqlx::query_scalar("SELECT on_behalf_of_member_id FROM agent_run WHERE id=$1")
            .bind(run)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        on_behalf,
        Some(w.human),
        "a person's mention: the run acts for that person"
    );

    // Another channel, with the handle: exactly one origin line.
    let elsewhere = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, elsewhere, None, Some(&handle)).await;
    assert!(!refused, "{answer}");
    let message = message_id_of(&w.su, w.ws, elsewhere).await;
    let row: (String, String, Uuid, Option<Uuid>, Option<Uuid>, i16) = sqlx::query_as(
        "SELECT role, kind, target_id, run_id, on_behalf_of_member_id, ordinal \
           FROM message_ref WHERE workspace_id=$1 AND message_id=$2",
    )
    .bind(w.ws)
    .bind(message)
    .fetch_one(&w.su)
    .await
    .expect("exactly one origin line");
    assert_eq!(
        row,
        (
            "origin".into(),
            "message".into(),
            trigger,
            Some(run),
            Some(w.human),
            0
        ),
        "target = the message that woke the root run, person = its person"
    );
    let run_column: Option<Uuid> = sqlx::query_scalar("SELECT run_id FROM message WHERE id=$1")
        .bind(message)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(
        run_column, None,
        "message.run_id is not the origin's column (D2)"
    );

    // The audit line: one, the person as subject, ids only.
    let audit: (
        Option<Uuid>,
        Option<Uuid>,
        Option<String>,
        Option<Uuid>,
        Value,
    ) = sqlx::query_as(
        "SELECT actor_member_id, subject_member_id, target_type, target_id, detail FROM audit_log \
          WHERE workspace_id=$1 AND run_id=$2 AND action='message.posted_on_request'",
    )
    .bind(w.ws)
    .bind(run)
    .fetch_one(&w.su)
    .await
    .expect("exactly one audit line");
    assert_eq!(audit.0, Some(w.agent.id));
    assert_eq!(audit.1, Some(w.human));
    assert_eq!(audit.2.as_deref(), Some("message"));
    assert_eq!(audit.3, Some(message));
    assert_eq!(
        audit.4,
        json!({"schema": "momo.message_ref.origin.v1",
               "from_channel_id": w.channel, "to_channel_id": w.side})
    );
    let leaked: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM audit_log WHERE workspace_id=$1 AND strpos(detail::text, $2) > 0",
    )
    .bind(w.ws)
    .bind(BODY_MARKER)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(leaked, 0, "no body text in any audit line (I7)");

    // A retry of the same post is the same message and writes nothing more.
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, elsewhere, None, Some(&handle)).await;
    assert!(!refused, "{answer}");
    assert_eq!(
        answer["result"]["structuredContent"]["deduplicated"],
        json!(true)
    );
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 1);
    assert_eq!(origin_audits(&w.su, w.ws, run).await, 1);

    // Another thread of the same channel is elsewhere too.
    let other_top = say(&w, w.channel, "다른 이야기", None).await;
    let (refused, answer) = post(
        &w,
        &w.agent.bearer,
        w.channel,
        Uuid::new_v4(),
        Some(other_top),
        Some(&handle),
    )
    .await;
    assert!(!refused, "{answer}");
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 2);

    // The request's own place (the thread under the mention): no line.
    let (refused, answer) = post(
        &w,
        &w.agent.bearer,
        w.channel,
        Uuid::new_v4(),
        Some(trigger),
        Some(&handle),
    )
    .await;
    assert!(!refused, "{answer}");
    // No handle: no line, exactly as before.
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, Uuid::new_v4(), None, None).await;
    assert!(!refused, "{answer}");
    assert_eq!(
        refs_of_run(&w.su, w.ws, run).await,
        2,
        "same place and no handle mark nothing"
    );
    assert_eq!(
        origin_audits(&w.su, w.ws, run).await,
        2,
        "one audit line per marked message"
    );
    assert_eq!(
        count(
            &w.su,
            "SELECT count(*) FROM message_ref WHERE workspace_id=$1",
            &[w.ws]
        )
        .await,
        2
    );

    // The auto-reply streak counts each marked post on its own, as it counts an unmarked one: two
    // more marked posts in the side channel move it by two (one run id in \`message.run_id\` would
    // fold them into one).
    let before = auto_reply_streak(&w.su, w.side, w.agent.id).await;
    for _ in 0..2 {
        let (refused, answer) = post(
            &w,
            &w.agent.bearer,
            w.side,
            Uuid::new_v4(),
            None,
            Some(&handle),
        )
        .await;
        assert!(!refused, "{answer}");
    }
    assert_eq!(
        auto_reply_streak(&w.su, w.side, w.agent.id).await,
        before + 2
    );
    assert_eq!(
        count(
            &w.su,
            "SELECT count(*) FROM message WHERE workspace_id=$1 AND author_member_id=$2 \
               AND run_id IS NOT NULL",
            &[w.ws, w.agent.id],
        )
        .await,
        0,
        "no agent post carries a run in message.run_id"
    );
}

// ---------------------------------------------------------------------------
// D3 — the four forgeries, each refusing the whole post
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn every_forged_or_stale_handle_refuses_the_whole_post() {
    let w = world().await;
    let (_trigger, run, handle) = mentioned_run(&w).await;
    let real = opened(&handle);

    // Body fields that would choose the origin (the closed input), and references the body has no
    // marker for (the pairing check, #7206): both refuse with the closed input's code.
    for (name, extra) in [
        ("origin field", json!({"origin": {"channelId": w.channel}})),
        ("on-behalf field", json!({"onBehalfOf": w.second})),
        (
            "refs",
            json!({"refs": [{"kind": "message", "id": Uuid::new_v4()}]}),
        ),
    ] {
        let id = Uuid::new_v4();
        let mut arguments = json!({
            "channelId": w.side, "clientMsgId": id, "body": "x", "leaseHandle": handle,
        });
        for (key, value) in extra.as_object().unwrap() {
            arguments[key] = value.clone();
        }
        let (refused, answer) = post_raw(&w, &w.agent.bearer, arguments).await;
        assert!(refused, "{name}: {answer}");
        assert_eq!(refusal_code(&answer), -32602, "{name}: {answer}");
        assert_eq!(
            messages_with(&w.su, w.ws, id).await,
            0,
            "{name}: no message"
        );
    }

    // Handles that do not belong to this caller: another agent's, another connection's.
    let foreign = [
        (
            "another agent's handle",
            sealed(LeaseHandle {
                agent_member_id: w.other.id,
                ..real
            }),
        ),
        (
            "another connection's handle",
            sealed(LeaseHandle {
                connection_id: Uuid::new_v4(),
                ..real
            }),
        ),
        (
            "a handle of another workspace",
            sealed(LeaseHandle {
                workspace_id: Uuid::new_v4(),
                ..real
            }),
        ),
        ("an unopenable handle", "momo_lease_v1.AAAA".to_string()),
    ];
    for (name, raw) in &foreign {
        let id = Uuid::new_v4();
        let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(raw)).await;
        assert!(refused, "{name}: {answer}");
        assert_eq!(refusal_code(&answer), -32003, "{name}: {answer}");
        assert_eq!(
            messages_with(&w.su, w.ws, id).await,
            0,
            "{name}: no message"
        );
    }
    // The other agent presenting this agent's real handle with its own bearer.
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.other.bearer, w.side, id, None, Some(&handle)).await;
    assert!(refused, "someone else's handle: {answer}");
    assert_eq!(
        refusal_code(&answer),
        -32003,
        "someone else's handle: {answer}"
    );
    assert_eq!(messages_with(&w.su, w.ws, id).await, 0);

    // Parked runs: awaiting approval, paused by a person.
    for status in ["awaiting_approval", "paused"] {
        sqlx::query("UPDATE agent_run SET status=$2::run_status WHERE id=$1")
            .bind(run)
            .bind(status)
            .execute(&w.su)
            .await
            .unwrap();
        let id = Uuid::new_v4();
        let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&handle)).await;
        assert!(refused, "{status}: {answer}");
        assert_eq!(refusal_code(&answer), -32005, "{status}: {answer}");
        assert_eq!(
            messages_with(&w.su, w.ws, id).await,
            0,
            "{status}: no message"
        );
    }
    sqlx::query("UPDATE agent_run SET status='running'::run_status WHERE id=$1")
        .bind(run)
        .execute(&w.su)
        .await
        .unwrap();
    // The live handle still posts (the cases above were refused for their own reason).
    let (refused, answer) = post(
        &w,
        &w.agent.bearer,
        w.side,
        Uuid::new_v4(),
        None,
        Some(&handle),
    )
    .await;
    assert!(!refused, "the live handle: {answer}");

    // Taken again: the lease expired and the job was claimed anew — the old handle is refused, the
    // new one posts.
    sqlx::query(
        "UPDATE outbox SET lease_acquired_at = now() - interval '2 minutes', \
                lease_expires_at = now() - interval '1 minute' \
          WHERE workspace_id=$1 AND kind='agent_job' AND lower(payload->>'run_id') = lower($2::text)",
    )
    .bind(w.ws)
    .bind(run)
    .execute(&w.su)
    .await
    .unwrap();
    let fresh = claim_handle(&w, run).await;
    assert_ne!(fresh, handle);
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&handle)).await;
    assert!(refused, "a re-claimed job's old handle: {answer}");
    assert_eq!(
        refusal_code(&answer),
        -32005,
        "a re-claimed job's old handle: {answer}"
    );
    assert_eq!(messages_with(&w.su, w.ws, id).await, 0);

    // Released: the job handed back.
    let (status, released) = call(
        &w,
        &w.agent.bearer,
        "oort_job_release",
        json!({"leaseHandle": fresh}),
    )
    .await;
    assert_eq!(status, 200, "{released}");
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&fresh)).await;
    assert!(refused, "a released job's handle: {answer}");
    assert_eq!(
        refusal_code(&answer),
        -32005,
        "a released job's handle: {answer}"
    );
    assert_eq!(messages_with(&w.su, w.ws, id).await, 0);

    // Settled: claimed again and completed.
    let last = claim_handle(&w, run).await;
    let (status, done) = call(
        &w,
        &w.agent.bearer,
        "oort_run_complete",
        json!({"leaseHandle": last, "status": "succeeded", "body": "끝났어요"}),
    )
    .await;
    assert_eq!(status, 200, "{done}");
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&last)).await;
    assert!(refused, "a settled run's handle: {answer}");
    assert_eq!(
        refusal_code(&answer),
        -32005,
        "a settled run's handle: {answer}"
    );
    assert_eq!(messages_with(&w.su, w.ws, id).await, 0);

    assert_eq!(
        refs_of_run(&w.su, w.ws, run).await,
        1,
        "only the live post was marked"
    );
    assert_eq!(origin_audits(&w.su, w.ws, run).await, 1);
}

/// D3 (security review M1) — the fourth binding: a lease taken while the run's channel was approved
/// stops authorizing the moment the person narrows the approval. The handle is refused and nothing is
/// written, while the same post without the handle still stands — the refusal is the handle's, not
/// the place's.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_narrowed_approval_of_the_runs_channel_refuses_the_handle() {
    let w = world().await;
    let (_trigger, run, handle) = mentioned_run(&w).await;
    exec(
        &w.su,
        "UPDATE hosted_agent_connection SET approved_channel_ids = array_remove(approved_channel_ids, $3) \
          WHERE workspace_id=$1 AND agent_member_id=$2",
        &[w.ws, w.agent.id, w.channel],
    )
    .await;
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&handle)).await;
    assert!(refused, "{answer}");
    assert_eq!(refusal_code(&answer), -32003, "{answer}");
    assert_eq!(messages_with(&w.su, w.ws, id).await, 0);
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 0);
    assert_eq!(origin_audits(&w.su, w.ws, run).await, 0);
    let bare = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, bare, None, None).await;
    assert!(
        !refused,
        "the side channel is still the agent's to post in: {answer}"
    );
    assert_eq!(messages_with(&w.su, w.ws, bare).await, 1);
}

/// Acceptance 2 (security review M2) — a run that acts for nobody marks nothing, even through a live
/// handle into another channel: the post stands, with no origin row and no audit line.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_run_for_nobody_marks_nothing_even_with_a_live_handle() {
    let w = world().await;
    let (_trigger, run, handle) = mentioned_run(&w).await;
    exec(
        &w.su,
        "UPDATE agent_run SET on_behalf_of_member_id = NULL WHERE workspace_id=$1 AND id=$2",
        &[w.ws, run],
    )
    .await;
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&handle)).await;
    assert!(!refused, "{answer}");
    assert_eq!(messages_with(&w.su, w.ws, id).await, 1);
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 0);
    assert_eq!(origin_audits(&w.su, w.ws, run).await, 0);
}

/// ADR-0226 I4, first step (security review M5) — a person's REST send has no field that could carry
/// a reference: each such field is the closed body's refusal (422, unknown field) and writes nothing,
/// while the same send without it stands.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_persons_send_cannot_carry_a_reference() {
    let w = world().await;
    let url = format!(
        "{}/v1/workspaces/{}/channels/{}/messages",
        w.base, w.ws, w.channel
    );
    let send = |request: Value| {
        let w = &w;
        let url = url.clone();
        async move {
            let response = w
                .http
                .post(url)
                .bearer_auth(&w.human_jwt)
                .json(&request)
                .send()
                .await
                .expect("send");
            let status = response.status().as_u16();
            (status, response.text().await.unwrap_or_default())
        }
    };
    let control = Uuid::new_v4();
    let (status, answer) = send(json!({"clientMsgId": control, "body": "참조 없이 보낸다"})).await;
    assert_eq!(status, 201, "{answer}");
    assert_eq!(messages_with(&w.su, w.ws, control).await, 1);
    for (name, extra) in [
        (
            "refs",
            json!({"refs": [{"kind": "message", "id": Uuid::new_v4()}]}),
        ),
        ("origin", json!({"origin": {"channelId": w.side}})),
        ("onBehalfOf", json!({"onBehalfOf": w.second})),
        ("leaseHandle", json!({"leaseHandle": "momo_lease_v1.AAAA"})),
    ] {
        let id = Uuid::new_v4();
        let mut request = json!({"clientMsgId": id, "body": "참조를 실어 본다"});
        for (key, value) in extra.as_object().unwrap() {
            request[key] = value.clone();
        }
        let (status, answer) = send(request).await;
        assert_eq!(status, 422, "{name}: {answer}");
        assert!(
            answer.contains(&format!("unknown field `{name}`")),
            "{name}: refused by the closed body, not another check: {answer}"
        );
        assert_eq!(messages_with(&w.su, w.ws, id).await, 0, "{name}");
    }
    assert_eq!(
        count(
            &w.su,
            "SELECT count(*) FROM message_ref WHERE workspace_id=$1",
            &[w.ws]
        )
        .await,
        0
    );
}

/// Owner decision 2026-12-03 — the one who asked is only someone who called the agent directly (a
/// mention, or a 1:1). A plain reply in a thread the agent opened still wakes it, but that run acts
/// for nobody, so its post elsewhere carries no origin row; the same person's mention run does.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn only_a_direct_call_makes_the_one_who_asked() {
    let w = world().await;
    let (refused, opened) = post_raw(
        &w,
        &w.agent.bearer,
        json!({"channelId": w.channel, "clientMsgId": Uuid::new_v4(), "body": "스레드를 열어요"}),
    )
    .await;
    assert!(!refused, "{opened}");
    let opened = Uuid::parse_str(
        opened["result"]["structuredContent"]["messageId"]
            .as_str()
            .unwrap_or_else(|| panic!("{opened}")),
    )
    .unwrap();
    let reply = say(&w, w.channel, "확인했어요", Some(opened)).await;
    let (woken, on_behalf_of): (Uuid, Option<Uuid>) = sqlx::query_as(
        "SELECT id, on_behalf_of_member_id FROM agent_run WHERE workspace_id=$1 AND trigger_message_id=$2",
    )
    .bind(w.ws)
    .bind(reply)
    .fetch_one(&w.su)
    .await
    .expect("the plain reply woke the agent");
    assert_eq!(
        on_behalf_of, None,
        "a plain thread reply names no one who asked"
    );
    let handle = claim_handle(&w, woken).await;
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&handle)).await;
    assert!(!refused, "{answer}");
    assert_eq!(messages_with(&w.su, w.ws, id).await, 1);
    assert_eq!(refs_of_run(&w.su, w.ws, woken).await, 0);
    assert_eq!(origin_audits(&w.su, w.ws, woken).await, 0);

    // The same person calling the agent directly: that run's post elsewhere is marked.
    let (_trigger, run, handle) = mentioned_run(&w).await;
    let (refused, answer) = post(
        &w,
        &w.agent.bearer,
        w.side,
        Uuid::new_v4(),
        None,
        Some(&handle),
    )
    .await;
    assert!(!refused, "{answer}");
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 1);
}

// ---------------------------------------------------------------------------
// I6 — 「대신」 is no new place
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_handle_opens_no_place_the_post_could_not_reach() {
    let w = world().await;
    let (_trigger, run, handle) = mentioned_run(&w).await;
    for (name, channel) in [
        ("an unapproved channel", w.unapproved),
        ("a channel the agent is not in", w.not_member),
        ("a DM the agent was never seated in", w.unseated_dm),
    ] {
        let bare = Uuid::new_v4();
        let (refused_bare, without) = post(&w, &w.agent.bearer, channel, bare, None, None).await;
        let marked = Uuid::new_v4();
        let (refused_marked, with) =
            post(&w, &w.agent.bearer, channel, marked, None, Some(&handle)).await;
        assert!(refused_bare && refused_marked, "{name}: {without} / {with}");
        assert_eq!(
            refusal_shape(&with),
            refusal_shape(&without),
            "{name}: the handle changes nothing about the refusal"
        );
        assert_eq!(messages_with(&w.su, w.ws, bare).await, 0, "{name}");
        assert_eq!(messages_with(&w.su, w.ws, marked).await, 0, "{name}");
    }
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 0);
}

// ---------------------------------------------------------------------------
// D3 — a delegated sub-run speaks for its root
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_sub_run_marks_the_root_runs_person_and_place() {
    let w = world().await;
    let (trigger, root, handle) = mentioned_run(&w).await;
    // A delegated child of the root, created the way the worker's delegated turn creates one: by
    // \`create_agent_run_in_tx\` with \`parent_run_id\`, triggered by an agent's message.
    let relay_msg: Uuid = sqlx::query_scalar(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 \
                     WHERE channel_id = $2 RETURNING last_seq) \
         INSERT INTO message(workspace_id, channel_id, author_member_id, type, body, seq, client_msg_id, hlc_ts) \
         SELECT $1, $2, $3, 'text', '맡김', s.last_seq, gen_random_uuid(), \
                (extract(epoch FROM clock_timestamp()) * 1000)::bigint FROM s RETURNING id",
    )
    .bind(w.ws)
    .bind(w.channel)
    .bind(w.other.id)
    .fetch_one(&w.su)
    .await
    .expect("the delegating message");
    let child = {
        let mut tx = w.su.begin().await.unwrap();
        let created = momo_agent::create_agent_run_in_tx(
            &mut tx,
            w.ws,
            momo_agent::NewAgentRun {
                channel_id: w.channel,
                trigger: momo_agent::RunTrigger::Mention {
                    message_id: relay_msg,
                    agent_member_id: w.agent.id,
                },
                parent_run_id: Some(root),
                max_steps: 10,
                depth: 1,
                input: json!({}),
            },
        )
        .await
        .expect("child run");
        tx.commit().await.unwrap();
        created.id
    };
    let inherited: Option<Uuid> =
        sqlx::query_scalar("SELECT on_behalf_of_member_id FROM agent_run WHERE id=$1")
            .bind(child)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        inherited,
        Some(w.human),
        "a child acts for its root's person"
    );
    // The child holds the claimed job: re-point it and seal a handle for the child.
    let real = opened(&handle);
    exec(
        &w.su,
        "UPDATE outbox SET payload = jsonb_set(payload, '{run_id}', to_jsonb($2::text)) \
          WHERE workspace_id=$1 AND id = (SELECT id FROM outbox WHERE workspace_id=$1 \
            AND kind='agent_job' AND lower(payload->>'run_id') = lower($3::text))",
        &[w.ws, child, root],
    )
    .await;
    let child_handle = sealed(LeaseHandle {
        run_id: child,
        ..real
    });
    let id = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, id, None, Some(&child_handle)).await;
    assert!(!refused, "{answer}");
    let message = message_id_of(&w.su, w.ws, id).await;
    let row: (Uuid, Option<Uuid>, Option<Uuid>) = sqlx::query_as(
        "SELECT target_id, run_id, on_behalf_of_member_id FROM message_ref \
          WHERE workspace_id=$1 AND message_id=$2",
    )
    .bind(w.ws)
    .bind(message)
    .fetch_one(&w.su)
    .await
    .expect("one origin line");
    assert_eq!(
        row,
        (trigger, Some(child), Some(w.human)),
        "the root's message and person, the child's run"
    );
}

// ---------------------------------------------------------------------------
// D3 쓰는 규칙 · I9 — who a new run acts for
// ---------------------------------------------------------------------------

/// (case, author, `sent_via`, `message.run_id`, expected on-behalf-of)
type WakeCase<'a> = (&'a str, Uuid, Option<&'a str>, Option<Uuid>, Option<Uuid>);

/// (message, ordinal, role, kind, target, run, person) of one `message_ref` insert.
type RefRow<'a> = (
    Uuid,
    i16,
    &'a str,
    &'a str,
    Uuid,
    Option<Uuid>,
    Option<Uuid>,
);

async fn message_by(w: &World, author: Uuid, sent_via: Option<&str>, run: Option<Uuid>) -> Uuid {
    sqlx::query_scalar(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 \
                     WHERE channel_id = $2 RETURNING last_seq) \
         INSERT INTO message(workspace_id, channel_id, author_member_id, type, body, seq, \
                             client_msg_id, sent_via, run_id, hlc_ts) \
         SELECT $1, $2, $3, 'text', '부탁', s.last_seq, gen_random_uuid(), $4, $5, \
                (extract(epoch FROM clock_timestamp()) * 1000)::bigint FROM s RETURNING id",
    )
    .bind(w.ws)
    .bind(w.channel)
    .bind(author)
    .bind(sent_via)
    .bind(run)
    .fetch_one(&w.su)
    .await
    .expect("message")
}

/// A run woken by \`message\`, created by \`create_agent_run_in_tx\` as the api's role in a tenant
/// transaction. (on_behalf_of, parent)
async fn woken_by(w: &World, app: &PgPool, message: Uuid) -> (Option<Uuid>, Option<Uuid>) {
    let (ws, channel, agent) = (w.ws, w.channel, w.agent.id);
    let run = momo_db::with_tenant_tx(app, ws, move |conn| {
        Box::pin(async move {
            Ok(momo_agent::create_agent_run_in_tx(
                conn,
                ws,
                momo_agent::NewAgentRun {
                    channel_id: channel,
                    trigger: momo_agent::RunTrigger::Mention {
                        message_id: message,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 10,
                    depth: 0,
                    input: json!({}),
                },
            )
            .await?
            .id)
        })
    })
    .await
    .expect("run");
    sqlx::query_as("SELECT on_behalf_of_member_id, parent_run_id FROM agent_run WHERE id=$1")
        .bind(run)
        .fetch_one(&w.su)
        .await
        .unwrap()
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_run_acts_for_the_human_author_of_the_message_that_woke_it() {
    let w = world().await;
    let app = app_pool().await;
    let (_trigger, old_run, _handle) = mentioned_run(&w).await;
    // A webhook's author is an agent-kind member with no agent row (momo-webhook's installation).
    let webhook_author = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, status, display_name, handle) \
         VALUES($1,$2,'agent','active','배포 알림',$3)",
    )
    .bind(webhook_author)
    .bind(w.ws)
    .bind(format!("webhook-{}", webhook_author.simple()))
    .execute(&w.su)
    .await
    .unwrap();
    join(&w.su, w.ws, w.channel, webhook_author).await;

    // (case, author, sent_via, message.run_id, expected on-behalf-of)
    let cases: [WakeCase; 5] = [
        (
            "a person's app message",
            w.second,
            None,
            None,
            Some(w.second),
        ),
        // A developer token, a scheduled send and a notification reply are the person's own sends:
        // the author is the person, and \`sent_via\` marks only the developer token.
        (
            "a person's developer-token message",
            w.second,
            Some("dev"),
            None,
            Some(w.second),
        ),
        ("a webhook's message", webhook_author, None, None, None),
        ("an agent's message", w.other.id, None, None, None),
        // The REST \`runId\` door binds an agent's message to a run it chose; that run's person must
        // not become the woken run's (I9).
        (
            "an agent's message bound to an old run",
            w.agent.id,
            None,
            Some(old_run),
            None,
        ),
    ];
    for (name, author, sent_via, run, expected) in cases {
        let message = message_by(&w, author, sent_via, run).await;
        let (on_behalf, parent) = woken_by(&w, &app, message).await;
        assert_eq!(on_behalf, expected, "{name}");
        assert_eq!(parent, None, "{name}: a woken run has no parent");
    }
    let old_person: Option<Uuid> =
        sqlx::query_scalar("SELECT on_behalf_of_member_id FROM agent_run WHERE id=$1")
            .bind(old_run)
            .fetch_one(&w.su)
            .await
            .unwrap();
    assert_eq!(
        old_person,
        Some(w.human),
        "the old run does have a person to leak"
    );
}

// ---------------------------------------------------------------------------
// D10 — five per run
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn one_run_marks_at_most_five_posts_then_the_whole_post_is_refused() {
    let w = world().await;
    let (_trigger, run, handle) = mentioned_run(&w).await;
    for n in 1..=5 {
        let (refused, answer) = post(
            &w,
            &w.agent.bearer,
            w.side,
            Uuid::new_v4(),
            None,
            Some(&handle),
        )
        .await;
        assert!(!refused, "post {n}: {answer}");
    }
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 5);
    let sixth = Uuid::new_v4();
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, sixth, None, Some(&handle)).await;
    assert!(refused, "the sixth marked post: {answer}");
    assert_eq!(
        messages_with(&w.su, w.ws, sixth).await,
        0,
        "refused whole: no message"
    );
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 5);
    assert_eq!(
        origin_audits(&w.su, w.ws, run).await,
        5,
        "a rolled-back post has no audit line"
    );
    // The same place and the unmarked door are not counted and still post.
    let (refused, answer) = post(&w, &w.agent.bearer, w.side, Uuid::new_v4(), None, None).await;
    assert!(!refused, "{answer}");
}

// ---------------------------------------------------------------------------
// #7206 — agent-picked references (ADR-0226 D4 · 증보 E1 · E2)
// ---------------------------------------------------------------------------

/// `oort_message_post` with `refs` and an optional handle. (refused?, answer, clientMsgId)
async fn post_refs(w: &World, channel: Uuid, body: &str, refs: Value) -> (bool, Value, Uuid) {
    let id = Uuid::new_v4();
    let arguments = json!({"channelId": channel, "clientMsgId": id, "body": body, "refs": refs});
    let (refused, answer) = post_raw(w, &w.agent.bearer, arguments).await;
    (refused, answer, id)
}

async fn ref_rows(su: &PgPool, ws: Uuid, client_msg_id: Uuid) -> Vec<(i16, String, Uuid)> {
    sqlx::query_as(
        "SELECT r.ordinal, r.role, r.target_id FROM message_ref r JOIN message m \
           ON m.workspace_id = r.workspace_id AND m.id = r.message_id \
          WHERE r.workspace_id=$1 AND m.client_msg_id=$2 ORDER BY r.ordinal",
    )
    .bind(ws)
    .bind(client_msg_id)
    .fetch_all(su)
    .await
    .expect("ref rows")
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn picked_refs_land_in_order_only_when_every_marker_pairs() {
    let w = world().await;
    let target = say(&w, w.channel, "가리킬 글", None).await;
    let two = json!([{"kind": "message", "id": target}, {"kind": "channel", "id": w.side}]);
    let (refused, answer, id) =
        post_refs(&w, w.side, "{{ref:2}}에서 {{ref:1}}을 봐요", two.clone()).await;
    assert!(!refused, "{answer}");
    let rows = ref_rows(&w.su, w.ws, id).await;
    let expected = vec![
        (1, "mention".to_string(), target),
        (2, "mention".to_string(), w.side),
    ];
    assert_eq!(rows, expected, "rows 1 ~ n in the order of refs");
    let one = json!([{"kind": "message", "id": target}]);
    let six = json!((0..6)
        .map(|_| json!({"kind": "channel", "id": w.side}))
        .collect::<Vec<_>>());
    for (name, body, refs) in [
        ("a marker with no ref", "{{ref:1}} {{ref:2}}", one.clone()),
        ("a ref with no marker", "{{ref:1}}", two.clone()),
        ("the same N twice", "{{ref:1}} {{ref:1}}", one.clone()),
        ("a marker only inside code", "`{{ref:1}}`", one.clone()),
        ("a marker without refs", "{{ref:1}}", Value::Null),
        ("six refs", "{{ref:1}}", six),
    ] {
        let (refused, answer, id) = post_refs(&w, w.side, body, refs).await;
        assert!(refused, "{name}: {answer}");
        assert_eq!(refusal_code(&answer), -32602, "{name}: {answer}");
        assert_eq!(
            messages_with(&w.su, w.ws, id).await,
            0,
            "{name}: no message"
        );
    }
    // With a handle, the origin row keeps ordinal 0 beside the picks.
    let (_trigger, run, handle) = mentioned_run(&w).await;
    let id = Uuid::new_v4();
    let arguments = json!({"channelId": w.side, "clientMsgId": id, "body": "{{ref:1}}",
        "refs": one, "leaseHandle": handle});
    let (refused, answer) = post_raw(&w, &w.agent.bearer, arguments).await;
    assert!(!refused, "{answer}");
    let ordinals: Vec<i16> = ref_rows(&w.su, w.ws, id)
        .await
        .iter()
        .map(|r| r.0)
        .collect();
    assert_eq!(ordinals, vec![0, 1]);
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 1);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn an_unreadable_pick_refuses_the_whole_post_with_one_answer() {
    let w = world().await;
    let foreign_ws = new_workspace(&w.su).await;
    let foreign = new_channel(&w.su, foreign_ws, "public").await;
    // A DM the agent is seated in after one message: what came before its seat is not its to read.
    let before = say(&w, w.unseated_dm, "착석 전", None).await;
    let trigger = say(&w, w.unseated_dm, "불러요", None).await;
    let seat: i64 = sqlx::query_scalar("SELECT seq FROM message WHERE id=$1")
        .bind(trigger)
        .fetch_one(&w.su)
        .await
        .unwrap();
    join(&w.su, w.ws, w.unseated_dm, w.agent.id).await;
    sqlx::query(
        "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, \
           trigger_message_id, required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         VALUES ($1, $2, $3, $4, $5, ARRAY[$4::uuid, $6::uuid], now() + interval '1 hour', now(), $7)",
    )
    .bind(w.ws)
    .bind(w.unseated_dm)
    .bind(w.agent.id)
    .bind(w.human)
    .bind(trigger)
    .bind(w.second)
    .bind(seat)
    .execute(&w.su)
    .await
    .expect("seat the agent");
    let after = say(&w, w.unseated_dm, "착석 뒤", None).await;
    let (refused, answer, _) = post_refs(
        &w,
        w.side,
        "{{ref:1}}",
        json!([{"kind": "message", "id": after}]),
    )
    .await;
    assert!(
        !refused,
        "a post-seat message is the agent's to read: {answer}"
    );

    let deleted = say(&w, w.channel, "지운 글", None).await;
    exec(
        &w.su,
        "UPDATE message SET state='deleted', deleted_at=now() WHERE id=$1",
        &[deleted],
    )
    .await;
    let mut shapes = Vec::new();
    for (name, kind, target) in [
        ("a deleted message", "message", deleted),
        ("an unapproved channel", "channel", w.unapproved),
        ("a channel it is not in", "channel", w.not_member),
        (
            "an unapproved channel's message",
            "message",
            say(&w, w.unapproved, "x", None).await,
        ),
        (
            "a channel it is not in",
            "message",
            say(&w, w.not_member, "x", None).await,
        ),
        ("a message that does not exist", "message", Uuid::new_v4()),
        ("another workspace's channel", "channel", foreign),
        ("a message before its seat", "message", before),
    ] {
        let (refused, answer, id) = post_refs(
            &w,
            w.side,
            "{{ref:1}}",
            json!([{"kind": kind, "id": target}]),
        )
        .await;
        assert!(refused, "{name}: {answer}");
        assert_eq!(
            messages_with(&w.su, w.ws, id).await,
            0,
            "{name}: no message"
        );
        assert!(ref_rows(&w.su, w.ws, id).await.is_empty(), "{name}: no row");
        shapes.push((name, refusal_shape(&answer)));
    }
    for (name, shape) in &shapes {
        assert_eq!(shape, &shapes[0].1, "{name} answers like {}", shapes[0].0);
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn the_write_switch_off_refuses_refs_as_the_closed_input() {
    let on = world().await;
    let target = say(&on, on.channel, "가리킬 글", None).await;
    let off = World {
        base: start_server(app_pool().await, false).await,
        ..on
    };
    let refs = json!([{"kind": "message", "id": target}]);
    let (refused, answer, id) = post_refs(&off, off.side, "{{ref:1}}", refs).await;
    assert!(refused, "{answer}");
    assert_eq!(refusal_code(&answer), -32602, "{answer}");
    assert_eq!(messages_with(&off.su, off.ws, id).await, 0);
    // Off, a body is taken as it always was, marker text and all, and no row is written.
    let (refused, answer, id) = post_refs(&off, off.side, "{{ref:1}} 글자", Value::Null).await;
    assert!(!refused, "{answer}");
    assert_eq!(messages_with(&off.su, off.ws, id).await, 1);
    assert!(ref_rows(&off.su, off.ws, id).await.is_empty());
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn an_agent_edit_keeps_its_markers_and_a_persons_writes_no_row() {
    let w = world().await;
    let target = say(&w, w.channel, "가리킬 글", None).await;
    let (refused, answer, id) = post_refs(
        &w,
        w.side,
        "{{ref:1}} 처음",
        json!([{"kind": "message", "id": target}]),
    )
    .await;
    assert!(!refused, "{answer}");
    let message = message_id_of(&w.su, w.ws, id).await;
    let bearer = format!(
        "momo_agent_v1.{}.{}{}",
        w.ws,
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['messages:write']::text[], 'ref-7206')",
    )
    .bind(w.ws)
    .bind(w.agent.id)
    .bind(&bearer)
    .execute(&w.su)
    .await
    .expect("agent bearer");
    let patch = |token: String, message: Uuid, request: Value| {
        let url = format!("{}/v1/workspaces/{}/messages/{message}", w.base, w.ws);
        let http = w.http.clone();
        async move {
            let response = http.patch(url).bearer_auth(token).json(&request).send();
            response.await.expect("patch").status().as_u16()
        }
    };
    for (name, request) in [
        ("drop the marker", json!({"body": "고침"})),
        ("add a marker", json!({"body": "{{ref:1}} {{ref:2}}"})),
        (
            "drop it in a streamed slice",
            json!({"body": "흘려 고침", "stream": {"rev": 1, "final": true}}),
        ),
    ] {
        assert_eq!(patch(bearer.clone(), message, request).await, 400, "{name}");
    }
    let kept: String = sqlx::query_scalar("SELECT body FROM message WHERE id=$1")
        .bind(message)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(kept, "{{ref:1}} 처음", "a refused edit changes nothing");
    let kept = json!({"body": "{{ref:1}} 고침"});
    assert_eq!(patch(bearer.clone(), message, kept).await, 200);
    // A person's message and edit: marker text is only text, and no row is written.
    let own = say(&w, w.channel, "{{ref:1}}", None).await;
    assert_eq!(
        patch(
            w.human_jwt.clone(),
            own,
            json!({"body": "{{ref:1}} {{ref:2}}"})
        )
        .await,
        200
    );
    let rows = count(
        &w.su,
        "SELECT count(*) FROM message_ref WHERE message_id=$1",
        &[own],
    )
    .await;
    assert_eq!(rows, 0);
}

/// ADR-0226 증보 E2 (#7232) — the doors where an agent writes a body without the pair check keep a
/// marker as plain text: the write stands, the body is stored as sent and no reference row is written.
/// Search reads the marker as 「[참조]」, so `ref:1` finds nothing (E4 · I12).
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn the_doors_without_the_pair_check_keep_a_marker_as_text() {
    let w = world().await;
    let (_, run, handle) = mentioned_run(&w).await;
    let (a, b) = (Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let rest = format!("momo_agent_v1.{}.{a}{b}", w.ws);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, digest($3::text, 'sha256'), ARRAY['messages:write']::text[], 'ref-7232')",
    )
    .bind(w.ws)
    .bind(w.agent.id)
    .bind(&rest)
    .execute(&w.su)
    .await
    .expect("agent bearer");
    let url = format!(
        "{}/v1/workspaces/{}/channels/{}/messages",
        w.base, w.ws, w.side
    );
    let sent = w.http.post(url).bearer_auth(&rest);
    let sent = sent.json(&json!({"clientMsgId": Uuid::new_v4(), "body": "{{ref:1}} 7232-rest"}));
    assert_eq!(
        sent.send().await.expect("send").status().as_u16(),
        201,
        "REST send"
    );
    let suggest = json!({"handle": handle, "clientMsgId": Uuid::new_v4(), "commandId": "ai.connect",
        "args": {"harness": "claude"}, "body": "{{ref:1}} 7232-card"});
    let (status, answer) = call(&w, &w.agent.bearer, "oort_card_suggest", suggest).await;
    assert_eq!(status, 200, "card suggestion: {answer}");
    let done =
        json!({"leaseHandle": handle, "status": "succeeded", "body": "{{ref:1}} 7232-final"});
    let (status, answer) = call(&w, &w.agent.bearer, "oort_run_complete", done).await;
    assert_eq!(status, 200, "run answer: {answer}");
    for door in ["rest", "card", "final"] {
        let body = format!("{{{{ref:1}}}} 7232-{door}");
        let rows: Vec<(Uuid, i64)> = sqlx::query_as(
            "SELECT m.id, (SELECT count(*) FROM message_ref r WHERE r.message_id = m.id) \
               FROM message m WHERE m.workspace_id=$1 AND m.author_member_id=$2 AND m.body=$3",
        )
        .bind(w.ws)
        .bind(w.agent.id)
        .bind(&body)
        .fetch_all(&w.su)
        .await
        .expect("door message");
        assert_eq!(rows.len(), 1, "{door}: one message, its body as sent");
        assert_eq!(rows[0].1, 0, "{door}: no reference row");
    }
    assert_eq!(refs_of_run(&w.su, w.ws, run).await, 0);
    let search = |q: &str| {
        let url = format!("{}/v1/workspaces/{}/search/messages", w.base, w.ws);
        let request = w.http.get(url).bearer_auth(&w.human_jwt).query(&[("q", q)]);
        async move {
            request
                .send()
                .await
                .expect("search")
                .json::<Value>()
                .await
                .expect("hits")
        }
    };
    let hits = search("7232-rest").await;
    assert_eq!(hits["hits"][0]["snippet"], "[참조] 7232-rest", "{hits}");
    // A paired marker is not resolved either: no word of its target reaches the snippet.
    let target = say(&w, w.channel, "7232-TARGET-본문", None).await;
    let picks = json!([{"kind": "message", "id": target}]);
    let (refused, answer, _) = post_refs(&w, w.side, "{{ref:1}} 7232-picked", picks).await;
    assert!(!refused, "{answer}");
    let hits = search("7232-picked").await;
    assert_eq!(hits["hits"][0]["snippet"], "[참조] 7232-picked", "{hits}");
    assert_eq!(
        search("ref:1").await["hits"],
        json!([]),
        "a marker is not searchable"
    );
}

// ---------------------------------------------------------------------------
// D2 · I1 ① · RLS — the table's own rules
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn the_ref_table_keeps_its_rules_in_the_database() {
    let w = world().await;
    let app = app_pool().await;
    let (trigger, run, _handle) = mentioned_run(&w).await;
    let host = say(&w, w.side, "여기에 단다", None).await;
    let host2 = say(&w, w.side, "여기에도", None).await;
    // Another workspace with a message of its own.
    let ws2 = new_workspace(&w.su).await;
    let stranger = new_human(&w.su, ws2, "박지민", "owner").await;
    let ch2 = new_channel(&w.su, ws2, "public").await;
    join(&w.su, ws2, ch2, stranger).await;
    let foreign_msg: Uuid = sqlx::query_scalar(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id=$2 RETURNING last_seq) \
         INSERT INTO message(workspace_id, channel_id, author_member_id, type, body, seq, client_msg_id, hlc_ts) \
         SELECT $1,$2,$3,'text','다른 곳',s.last_seq,gen_random_uuid(), \
                (extract(epoch FROM clock_timestamp()) * 1000)::bigint FROM s RETURNING id",
    )
    .bind(ws2)
    .bind(ch2)
    .bind(stranger)
    .fetch_one(&w.su)
    .await
    .unwrap();

    // One insert as momo_app in a tenant transaction: Ok, or the SQLSTATE it failed with.
    async fn insert(
        app: &PgPool,
        tenant: Uuid,
        row_ws: Uuid,
        values: (Uuid, i16, &str, &str, Uuid, Option<Uuid>, Option<Uuid>),
    ) -> Result<(), String> {
        let (message, ordinal, role, kind, target, run, person) = values;
        let role = role.to_string();
        let kind = kind.to_string();
        momo_db::with_tenant_tx(app, tenant, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "INSERT INTO message_ref (workspace_id, message_id, ordinal, role, kind, \
                       target_id, run_id, on_behalf_of_member_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
                )
                .bind(row_ws)
                .bind(message)
                .bind(ordinal)
                .bind(role)
                .bind(kind)
                .bind(target)
                .bind(run)
                .bind(person)
                .execute(&mut *conn)
                .await?;
                Ok(())
            })
        })
        .await
        .map_err(|error: momo_db::DbError| match &error {
            momo_db::DbError::Sqlx(sqlx::Error::Database(db)) => {
                db.code().map(|c| c.to_string()).unwrap_or_default()
            }
            other => format!("{other}"),
        })
    }
    let ws = w.ws;
    assert_eq!(
        insert(
            &app,
            ws,
            ws,
            (
                host,
                0,
                "origin",
                "message",
                trigger,
                Some(run),
                Some(w.human)
            )
        )
        .await,
        Ok(()),
        "the well-formed origin line"
    );
    let refused: [(&str, RefRow, &str); 8] = [
        (
            "a second origin on one message",
            (
                host,
                0,
                "origin",
                "message",
                trigger,
                Some(run),
                Some(w.human),
            ),
            "23505",
        ),
        (
            "an agent as the person",
            (
                host2,
                0,
                "origin",
                "message",
                trigger,
                Some(run),
                Some(w.agent.id),
            ),
            "23514",
        ),
        (
            "an origin without its run",
            (host2, 0, "origin", "message", trigger, None, Some(w.human)),
            "23514",
        ),
        (
            "a mention row with a person",
            (host2, 1, "mention", "message", trigger, None, Some(w.human)),
            "23514",
        ),
        (
            "a seventh line",
            (host2, 6, "mention", "message", trigger, None, None),
            "23514",
        ),
        (
            "an origin off ordinal 0",
            (
                host2,
                1,
                "origin",
                "message",
                trigger,
                Some(run),
                Some(w.human),
            ),
            "23514",
        ),
        (
            "a target message of another workspace",
            (
                host2,
                0,
                "origin",
                "message",
                foreign_msg,
                Some(run),
                Some(w.human),
            ),
            "23503",
        ),
        (
            "a target channel of another workspace",
            (host2, 0, "origin", "channel", ch2, Some(run), Some(w.human)),
            "23503",
        ),
    ];
    for (name, values, code) in refused {
        assert_eq!(
            insert(&app, ws, ws, values).await,
            Err(code.to_string()),
            "{name}"
        );
    }
    // A row naming another workspace under this tenant's transaction: RLS refuses it.
    assert_eq!(
        insert(
            &app,
            ws,
            ws2,
            (host2, 1, "mention", "message", trigger, None, None)
        )
        .await,
        Err("42501".to_string()),
        "RLS WITH CHECK"
    );
    // Under the other tenant, this workspace's line is invisible.
    let seen: i64 = momo_db::with_tenant_tx(&app, ws2, |conn| {
        Box::pin(async move {
            Ok(
                sqlx::query_scalar::<_, i64>("SELECT count(*) FROM message_ref")
                    .fetch_one(&mut *conn)
                    .await?,
            )
        })
    })
    .await
    .unwrap();
    assert_eq!(seen, 0, "another workspace reads no line");
    assert_eq!(
        count(
            &w.su,
            "SELECT count(*) FROM message_ref WHERE workspace_id=$1",
            &[ws]
        )
        .await,
        1
    );
    // No column that could hold a name, an excerpt or a time of the target (I1 ①): the only text
    // columns are the two closed words.
    let text_columns: Vec<String> = sqlx::query_scalar(
        "SELECT column_name::text FROM information_schema.columns \
          WHERE table_schema='public' AND table_name='message_ref' \
            AND data_type IN ('text','character varying','character','json','jsonb','bytea','ARRAY','USER-DEFINED') \
          ORDER BY 1",
    )
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(text_columns, vec!["kind".to_string(), "role".to_string()]);
    let time_columns: Vec<String> = sqlx::query_scalar(
        "SELECT column_name::text FROM information_schema.columns \
          WHERE table_schema='public' AND table_name='message_ref' \
            AND data_type LIKE 'timestamp%' ORDER BY 1",
    )
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(
        time_columns,
        vec!["created_at".to_string()],
        "the row's own time only"
    );
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn only_the_api_reads_and_appends_the_ref_table() {
    let w = world().await;
    let drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s has=%s', r.rolname, p.priv, has_table_privilege(r.rolname, 'public.message_ref', p.priv)) \
           FROM (VALUES ('momo_app'), ('momo_relay'), ('momo_worker'), ('momo_notifier')) AS r(rolname) \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE')) AS p(priv) \
          WHERE EXISTS (SELECT 1 FROM pg_roles WHERE rolname = r.rolname) \
            AND has_table_privilege(r.rolname, 'public.message_ref', p.priv) \
                IS DISTINCT FROM (r.rolname = 'momo_app' AND p.priv IN ('SELECT', 'INSERT')) \
          ORDER BY 1",
    )
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert!(
        drift.is_empty(),
        "privilege drift on message_ref: {drift:?}"
    );
}

/// Code review High 1 — each role file is one transaction. A stop injected after the ALL TABLES grant
/// and before the message_ref lockdown, applied the way momo-migrate applies the file (no
/// `--single-transaction`), leaves every privilege as it was. A file whose statements commit one by
/// one would leave the broad grant standing: `momo_worker` reading the table, `momo_app` updating it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_role_file_that_stops_midway_changes_no_privilege() {
    let w = world().await;
    let held = || async {
        sqlx::query_scalar::<_, String>(
            "SELECT format('%s:%s', r, p) \
               FROM (VALUES ('momo_app', 'UPDATE'), ('momo_app', 'DELETE'), ('momo_relay', 'SELECT'), \
                            ('momo_worker', 'SELECT'), ('momo_worker', 'INSERT'), \
                            ('momo_notifier', 'SELECT')) AS v(r, p) \
              WHERE has_table_privilege(r, 'public.message_ref', p) ORDER BY 1",
        )
        .fetch_all(&w.su)
        .await
        .unwrap()
    };
    assert_eq!(held().await, Vec::<String>::new(), "the locked-down start");
    let dev_password = |role: &str| format!("{role}_dev_pw");
    for relative in [
        "infra/rust/sql/bootstrap_roles.sql",
        "infra/rust/sql/bootstrap_runtime_roles.sql",
    ] {
        let text = repo_file(relative);
        let lockdown = text
            .find("-- BEGIN message-ref-lockdown")
            .expect("the lockdown block");
        assert!(
            text[..lockdown].contains("ON ALL TABLES IN SCHEMA public"),
            "{relative}: the stop lands after the broad grant"
        );
        let stopped = format!(
            "{}DO $$ BEGIN RAISE EXCEPTION 'injected stop before the lockdown'; END $$;\n{}",
            &text[..lockdown],
            &text[lockdown..]
        );
        let path = std::env::temp_dir().join(format!("momo-6184-role-stop-{}.sql", Uuid::new_v4()));
        std::fs::write(&path, stopped).expect("write the stopped copy");
        let output = Command::new(resolve_psql())
            .arg(database_url())
            .args(["-v", "ON_ERROR_STOP=1"])
            .arg("--no-psqlrc")
            .arg("--quiet")
            .arg("-f")
            .arg(&path)
            .env(
                "MOMO_APP_POSTGRES_PASSWORD",
                std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| dev_password("momo_app")),
            )
            .env("RELAY_POSTGRES_PASSWORD", dev_password("momo_relay"))
            .env("WORKER_POSTGRES_PASSWORD", dev_password("momo_worker"))
            .env("NOTIFIER_POSTGRES_PASSWORD", dev_password("momo_notifier"))
            .output()
            .expect("spawn psql");
        std::fs::remove_file(&path).expect("remove the stopped copy");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            !output.status.success() && stderr.contains("injected stop before the lockdown"),
            "{relative}: the file stops at the injected statement: {stderr}"
        );
        assert_eq!(
            held().await,
            Vec::<String>::new(),
            "{relative}: a stop midway left a privilege on message_ref"
        );
    }
}

/// #7331: roles are cluster-wide, so two role-file applications against different databases of one
/// cluster used to collide on the same role rows ("tuple concurrently updated"). Both files now take
/// SHARE ROW EXCLUSIVE on pg_authid first. A holder of that same lock stands in for "another
/// database's role file is mid-apply": each file must WAIT behind it (not run past it), then finish.
///
/// Sabotage: drop the `LOCK TABLE pg_catalog.pg_authid` statement from either role file and the
/// file's first wait is on an ALTER/CREATE ROLE instead of its own lock statement, so the
/// "waits in its own lock statement" assertion goes red.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (DATABASE_URL)"]
async fn a_role_file_waits_behind_another_cluster_wide_role_change() {
    let w = world().await;
    let dev_password = |role: &str| format!("{role}_dev_pw");
    for relative in [
        "infra/rust/sql/bootstrap_roles.sql",
        "infra/rust/sql/bootstrap_runtime_roles.sql",
    ] {
        let mut holder = w.su.begin().await.expect("begin the holder");
        sqlx::query("LOCK TABLE pg_catalog.pg_authid IN SHARE ROW EXCLUSIVE MODE")
            .execute(&mut *holder)
            .await
            .expect("the holder takes the role-file lock");
        let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("../..")
            .join("..")
            .join(relative);
        let app_name = format!("role-wait-7331-{}", Uuid::new_v4().simple());
        let mut child = Command::new(resolve_psql())
            .arg(database_url())
            .args(["-v", "ON_ERROR_STOP=1"])
            .arg("--no-psqlrc")
            .arg("--quiet")
            .arg("-f")
            .arg(&path)
            .env(
                "MOMO_APP_POSTGRES_PASSWORD",
                std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| dev_password("momo_app")),
            )
            .env("RELAY_POSTGRES_PASSWORD", dev_password("momo_relay"))
            .env("WORKER_POSTGRES_PASSWORD", dev_password("momo_worker"))
            .env("NOTIFIER_POSTGRES_PASSWORD", dev_password("momo_notifier"))
            // A name only this child carries: the security pack runs several targets at once, and
            // another target's role-file session must not be mistaken for ours.
            .env("PGAPPNAME", &app_name)
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("spawn psql");
        tokio::time::sleep(std::time::Duration::from_secs(3)).await;
        let finished_early = child.try_wait().expect("poll psql").is_some();
        // What the file is waiting ON matters: any ALTER ROLE would also queue behind the holder, so
        // only a wait inside the file's own first statement proves the file takes the lock itself.
        let waiting: Vec<String> = sqlx::query_scalar(
            "SELECT query FROM pg_stat_activity \
              WHERE wait_event_type = 'Lock' AND application_name = $1",
        )
        .bind(&app_name)
        .fetch_all(&w.su)
        .await
        .expect("list waiting sessions");
        holder.commit().await.expect("release the holder");
        if finished_early {
            panic!(
                "{relative}: ran to the end while another role change held the cluster-wide lock"
            );
        }
        assert!(
            waiting
                .iter()
                .any(|query| query.contains("LOCK TABLE pg_catalog.pg_authid")),
            "{relative}: the file did not wait in its own lock statement: {waiting:?}"
        );
        let status = child.wait().expect("wait for psql");
        assert!(
            status.success(),
            "{relative}: failed after the lock was released"
        );
    }
}

// ---------------------------------------------------------------------------
// static guards (no database)
// ---------------------------------------------------------------------------

fn repo_file(relative: &str) -> String {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../..")
        .join(relative);
    std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{path:?}: {error}"))
}

fn ref_migration_path() -> String {
    let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../../../server/Migrations");
    let name = std::fs::read_dir(&dir)
        .expect("migrations")
        .filter_map(|entry| entry.ok()?.file_name().into_string().ok())
        .find(|name| name.ends_with("_message_ref.sql"))
        .expect("the message_ref migration");
    format!("server/Migrations/{name}")
}

#[test]
fn the_ref_lockdown_is_one_text_in_three_files() {
    let block = |relative: &str| {
        let text = repo_file(relative);
        let begin = "-- BEGIN message-ref-lockdown";
        let end = "-- END message-ref-lockdown";
        assert_eq!(text.matches(begin).count(), 1, "{relative}: one BEGIN");
        assert_eq!(text.matches(end).count(), 1, "{relative}: one END");
        let from = text.find(begin).unwrap();
        let to = text.find(end).unwrap() + end.len();
        let copy = text[from..to].to_string();
        (from, text, copy)
    };
    let migration = ref_migration_path();
    let (_, _, canonical) = block(&migration);
    assert!(canonical.contains("WHEN r = 'momo_app' THEN ARRAY['SELECT', 'INSERT']"));
    assert_eq!(canonical.matches("THEN ARRAY[").count(), 1, "one grantee");
    for relative in [
        "infra/rust/sql/bootstrap_roles.sql",
        "infra/rust/sql/bootstrap_runtime_roles.sql",
    ] {
        let (from, text, copy) = block(relative);
        assert_eq!(
            copy, canonical,
            "{relative} drifted from the migration's block"
        );
        let grant = text
            .rfind("ON ALL TABLES IN SCHEMA public")
            .expect("an ALL TABLES grant");
        assert!(
            grant < from,
            "{relative}: the lockdown comes after every ALL TABLES grant"
        );
    }
}

/// Rust source with comments blanked and string / char literal contents blanked (offsets kept, so a
/// brace inside a literal or a comment never moves the matching), plus every string literal as
/// (offset, content) — the SQL lives there.
fn lex_rust(text: &str) -> (Vec<char>, Vec<(usize, String)>) {
    let src: Vec<char> = text.chars().collect();
    let mut code = src.clone();
    let mut strings = Vec::new();
    let blank = |code: &mut Vec<char>, from: usize, to: usize| {
        let to = to.min(code.len());
        for c in &mut code[from..to] {
            if *c != '\n' {
                *c = ' ';
            }
        }
    };
    let ident = |c: Option<&char>| c.is_some_and(|c| c.is_alphanumeric() || *c == '_');
    let mut i = 0;
    while i < src.len() {
        let next = src.get(i + 1).copied();
        match src[i] {
            '/' if next == Some('/') => {
                let end = src[i..]
                    .iter()
                    .position(|&c| c == '\n')
                    .map_or(src.len(), |p| i + p);
                blank(&mut code, i, end);
                i = end;
            }
            '/' if next == Some('*') => {
                let (mut depth, mut j) = (0, i);
                while j < src.len() {
                    if src[j] == '/' && src.get(j + 1) == Some(&'*') {
                        depth += 1;
                        j += 2;
                    } else if src[j] == '*' && src.get(j + 1) == Some(&'/') {
                        depth -= 1;
                        j += 2;
                        if depth == 0 {
                            break;
                        }
                    } else {
                        j += 1;
                    }
                }
                blank(&mut code, i, j);
                i = j;
            }
            'r' if matches!(next, Some('"') | Some('#'))
                && (!ident(i.checked_sub(1).and_then(|p| src.get(p)))
                    || (src[i - 1] == 'b'
                        && !ident(i.checked_sub(2).and_then(|p| src.get(p))))) =>
            {
                let mut j = i + 1;
                while src.get(j) == Some(&'#') {
                    j += 1;
                }
                if src.get(j) != Some(&'"') {
                    i += 1; // a raw identifier
                    continue;
                }
                let hashes = j - i - 1;
                let start = j + 1;
                let mut k = start;
                while k < src.len()
                    && !(src[k] == '"' && (1..=hashes).all(|h| src.get(k + h) == Some(&'#')))
                {
                    k += 1;
                }
                strings.push((i, src[start..k.min(src.len())].iter().collect()));
                blank(&mut code, start, k);
                i = k + 1 + hashes;
            }
            '"' => {
                let start = i + 1;
                let mut k = start;
                while k < src.len() && src[k] != '"' {
                    k += if src[k] == '\\' { 2 } else { 1 };
                }
                strings.push((i, src[start..k.min(src.len())].iter().collect()));
                blank(&mut code, start, k);
                i = k + 1;
            }
            '\'' if next == Some('\\') => {
                let mut k = i + 3;
                while k < src.len() && src[k] != '\'' {
                    k += 1;
                }
                blank(&mut code, i + 1, k);
                i = k + 1;
            }
            '\'' if src.get(i + 2) == Some(&'\'') => {
                blank(&mut code, i + 1, i + 2);
                i += 3;
            }
            _ => i += 1,
        }
    }
    (code, strings)
}

/// The end (exclusive) of the bracketed group that opens at `open`.
fn group_end(code: &[char], open: usize) -> usize {
    let mut depth = 0usize;
    for (at, c) in code.iter().enumerate().skip(open) {
        match c {
            '{' | '(' | '[' => depth += 1,
            '}' | ')' | ']' => {
                depth -= 1;
                if depth == 0 {
                    return at + 1;
                }
            }
            _ => {}
        }
    }
    code.len()
}

/// Every `#[cfg(test)]` item (a test module, a test-only function or import): fixtures, not product.
fn test_only_ranges(code: &[char]) -> Vec<(usize, usize)> {
    let marker: Vec<char> = "#[cfg(test)]".chars().collect();
    let mut ranges = Vec::new();
    for from in 0..code.len() {
        if code.get(from..from + marker.len()) != Some(&marker[..]) {
            continue;
        }
        let after = from + marker.len();
        let Some(stop) = code[after..]
            .iter()
            .position(|&c| c == '{' || c == ';')
            .map(|p| after + p)
        else {
            continue;
        };
        let to = if code[stop] == ';' {
            stop + 1
        } else {
            group_end(code, stop)
        };
        ranges.push((from, to));
    }
    ranges
}

/// What a source file gives a run as its parent: (each non-`None` parent a `NewAgentRun` literal names
/// — explicit `parent_run_id: x`, shorthand `parent_run_id`, or a struct update `..base` that copies
/// one — and each `.parent_run_id = x` assignment; the number of SQL statements that write
/// `agent_run.parent_run_id`). Comments, literals and `#[cfg(test)]` items are not product.
fn parent_sites(text: &str) -> (Vec<String>, usize) {
    let (code, strings) = lex_rust(text);
    let tests = test_only_ranges(&code);
    let product = |at: usize| !tests.iter().any(|&(from, to)| from <= at && at < to);
    let flat = |s: &[char]| {
        s.iter()
            .collect::<String>()
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
    };
    let is_ident = |c: Option<&char>| c.is_some_and(|c| c.is_alphanumeric() || *c == '_');
    let word_at = |word: &str, at: usize| {
        let w: Vec<char> = word.chars().collect();
        code.get(at..at + w.len()) == Some(&w[..])
            && !is_ident(at.checked_sub(1).and_then(|p| code.get(p)))
            && !is_ident(code.get(at + w.len()))
    };
    let mut parents = Vec::new();
    for at in 0..code.len() {
        if !product(at) {
            continue;
        }
        if word_at("NewAgentRun", at) {
            if flat(&code[at.saturating_sub(16)..at]).ends_with("struct") {
                continue; // the definition
            }
            let mut open = at + "NewAgentRun".len();
            while code.get(open).is_some_and(|c| c.is_whitespace()) {
                open += 1;
            }
            if code.get(open) != Some(&'{') {
                continue;
            }
            let end = group_end(&code, open);
            let (mut depth, mut field_from) = (0usize, open + 1);
            let mut fields = Vec::new();
            for (k, c) in code.iter().enumerate().take(end - 1).skip(open + 1) {
                match c {
                    '{' | '(' | '[' => depth += 1,
                    '}' | ')' | ']' => depth -= 1,
                    ',' if depth == 0 => {
                        fields.push(flat(&code[field_from..k]));
                        field_from = k + 1;
                    }
                    _ => {}
                }
            }
            fields.push(flat(&code[field_from..end - 1]));
            for field in fields {
                if let Some(base) = field.strip_prefix("..") {
                    parents.push(format!("..{}", base.trim()));
                } else if field == "parent_run_id" {
                    parents.push("parent_run_id (shorthand)".to_string());
                } else if let Some(value) = field
                    .strip_prefix("parent_run_id")
                    .and_then(|rest| rest.trim_start().strip_prefix(':'))
                {
                    if value.trim() != "None" {
                        parents.push(value.trim().to_string());
                    }
                }
            }
        } else if code[at] == '.' && word_at("parent_run_id", at + 1) {
            let from = at + 1 + "parent_run_id".len();
            let rest = flat(&code[from..(from + 200).min(code.len())]);
            if rest.starts_with('=') && !rest.starts_with("==") {
                let value = rest[1..].split(';').next().unwrap_or_default().trim();
                parents.push(format!(".parent_run_id = {value}"));
            }
        }
    }
    let mut writers = 0;
    for (at, literal) in &strings {
        if !product(*at) {
            continue;
        }
        let sql = literal
            .replace("\\\n", " ")
            .split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .to_lowercase();
        for verb in ["insert into ", "update "] {
            for (from, _) in sql.match_indices(verb) {
                let table = sql[from + verb.len()..].trim_start_matches("public.");
                let Some(after) = table.strip_prefix("agent_run") else {
                    continue;
                };
                if after.starts_with(|c: char| c.is_alphanumeric() || c == '_') {
                    continue; // agent_run_event and the like
                }
                if after
                    .split(';')
                    .next()
                    .unwrap_or_default()
                    .contains("parent_run_id")
                {
                    writers += 1;
                }
            }
        }
    }
    (parents, writers)
}

/// I9 — `parent_run_id` is written from exactly one code site: the worker's delegated turn. Every
/// other `NewAgentRun` names no parent, and no statement writes the column but the two creation
/// INSERTs in `momo-agent/src/run.rs`, which bind the struct's field. The scan reads every product
/// source whole (only `#[cfg(test)]` items are skipped) and every SQL statement to its end.
#[test]
fn parent_run_id_is_written_from_one_place() {
    let root = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("../..");
    let mut files = Vec::new();
    let mut stack = vec![root.join("bins"), root.join("crates")];
    while let Some(dir) = stack.pop() {
        for entry in std::fs::read_dir(&dir).expect("readable") {
            let path = entry.expect("entry").path();
            if path.is_dir() {
                let name = path.file_name().unwrap().to_string_lossy().to_string();
                if name != "tests" && name != "target" {
                    stack.push(path);
                }
            } else if path.extension().is_some_and(|ext| ext == "rs")
                && path.components().any(|c| c.as_os_str() == "src")
            {
                files.push(path);
            }
        }
    }
    let mut parents = Vec::new();
    let mut writers = Vec::new();
    for path in files {
        let text = std::fs::read_to_string(&path).unwrap();
        let relative = path
            .strip_prefix(&root)
            .unwrap()
            .to_string_lossy()
            .to_string();
        let (found, writes) = parent_sites(&text);
        parents.extend(
            found
                .into_iter()
                .map(|value| format!("{relative}: {value}")),
        );
        writers.extend(std::iter::repeat_n(relative, writes));
    }
    parents.sort();
    writers.sort();
    assert_eq!(
        parents,
        vec!["bins/momo-agent-worker/src/a2a.rs: Some(send.source_run_id)".to_string()],
        "the closed list of code sites that give a run a parent"
    );
    assert_eq!(
        writers,
        vec![
            "crates/momo-agent/src/run.rs".to_string(),
            "crates/momo-agent/src/run.rs".to_string()
        ],
        "only the two creation INSERTs write parent_run_id"
    );
}

/// The scan above in the repository's own negative control: each way of giving a run a parent is
/// seen (explicit, shorthand, a struct update, an assignment, an SQL write however long the
/// statement), and what is not product (a comment, a literal with a brace, a test module) is not —
/// while code after a test module still is.
#[test]
fn the_parent_site_scan_sees_every_spelling() {
    let spellings = r#"
fn a(p: Uuid) -> NewAgentRun { NewAgentRun { channel_id: c, parent_run_id: Some(p), depth: 1 } }
fn b(parent_run_id: Option<Uuid>) -> NewAgentRun { NewAgentRun { channel_id: c, parent_run_id, depth: 1 } }
fn c(base: NewAgentRun) -> NewAgentRun { NewAgentRun { channel_id: c, ..base } }
fn d(mut run: NewAgentRun, p: Uuid) { run.parent_run_id = Some(p); }
fn e() -> NewAgentRun { NewAgentRun { channel_id: c, parent_run_id: None, depth: 1 } }
"#;
    assert_eq!(
        parent_sites(spellings).0,
        vec![
            "Some(p)",
            "parent_run_id (shorthand)",
            "..base",
            ".parent_run_id = Some(p)"
        ]
    );
    let hidden = r#"
// NewAgentRun { parent_run_id: Some(x) }
const BRACE: &str = "{ NewAgentRun { parent_run_id: Some(s) }";
const OPEN: char = '{';
#[cfg(test)]
mod tests {
    fn t() -> NewAgentRun { NewAgentRun { parent_run_id: Some(y), depth: 0 } }
}
fn after() -> NewAgentRun { NewAgentRun { parent_run_id: Some(z), depth: 0 } }
"#;
    assert_eq!(parent_sites(hidden).0, vec!["Some(z)"]);
    let long = format!(
        "const Q: &str = \"UPDATE agent_run SET {} parent_run_id = $1 WHERE id = $2\";",
        "status = 'x', ".repeat(60)
    );
    assert_eq!(parent_sites(&long).1, 1);
    assert_eq!(
        parent_sites(
            "const Q: &str = \"INSERT INTO agent_run_event (parent_run_id) VALUES ($1)\";"
        )
        .1,
        0
    );
}
