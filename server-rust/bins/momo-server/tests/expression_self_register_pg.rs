//! #6069 — an agent a person approved once registers its own team expressions without a card (ADR-0218
//! 증보 13 §19), end to end: the grant routes on a person's session, the Agent Port tool
//! `oort_expression_register` over real TCP, a real PG18 and the real isolated decoder child.
//!
//! ```text
//! cargo build -p momo-expressions --bins            # the decoder child sits next to the test exe
//! DATABASE_URL=postgres://postgres:postgres@127.0.0.1:PORT/DB \
//!   cargo test -p momo-server --test expression_self_register_pg -- --ignored --test-threads=1
//! ```
//!
//! The server runs as `momo_app` (no BYPASSRLS); fixtures are seeded as the superuser. Every test holds
//! one global mutex (the decoder counters are process-wide) and reads counter deltas. Every approving press
//! is also held to the `canDecide` its person had just read (#8126).
//!
//! | test | acceptance (§19 Y7) | revert that makes it red |
//! |---|---|---|
//! | `a_granted_agent_registers_once_and_the_row_says_who` | YA1 · YA4 · YA9 · YA13 · YA14 | drop the grant clause of `standing_in_tx`; write `created_by` = the agent; drop the replay read in `begin_in_tx` |
//! | `every_closed_door_closes_the_next_call` | YA3 · YA18 | drop any one clause of `standing_in_tx`; drop `agent_keys` in the list route |
//! | `the_ceilings_are_judged_before_the_decoder_and_again_after` | YA2 · YA12 · YA16 · YA19 | drop a count in `counts_in_tx` or move `ceiling(…, true)` after the decode |
//! | `only_a_persons_session_reaches_the_grant` | YA5 · YA8 · YA20 | drop `require_human` / the `FullPersonSession` check; let a member give a grant |
//! | `a_picture_that_is_not_generated_is_an_argument_error` | YA6 · YA7 | widen the tool schema; skip the name rule |
//! | `a_self_registered_expression_is_not_an_agents_reaction` | YA21 (ADR-0162 증보 8 RA4 · RA8) | drop `grant_id IS NULL` from `AGENT_USABLE_EXPRESSION` |
//! | `the_big_body_is_read_only_through_an_open_door` | Y2.2 「큰 본문을 읽기 전에」 · `MAX_REGISTER_REQUEST_BYTES` | read 2 MiB for any propose-scoped agent (drop `register_door_open` in `agent_port.rs`); drop the register branch of the MCP budget |
//! | `only_the_api_holds_the_grant_tables` | Y2.1 「쓰기 권한」 | a grant to any other role in `expression-agent-grant-lockdown` |
//! | `the_unasked_door_counts_its_attempts_with_the_register_door` | YA16 · #6145 Y3 증보 · 같은 이름 중복 디코드 앞 · 동시 두 문 합산(S-L3) | move the attempt check or `find_blocker_in_tx` after the decode; drop the unasked door from `counts_in_tx`; drop `lock_agent_initiative_in_tx` |
//! | `the_call_record_keeps_the_two_doors_apart` | #6145 Y3 증보 「지킬 줄 셋」 | drop `expression_agent_call_registered_grant_ck`; drop `door = 'register'` from `begin_in_tx` replay; drop `sweep_in_tx` from `Pass::Check` |
//! | `a_person_uploads_while_two_agents_send_pictures_the_decoder_refuses` | #6145 중심 불변식(에이전트 둘 실패 반복 중 사람 올리기 성공률) | drop the attempt ceiling on `Pass::Check` |
//! | `keep_allowing_works_on_a_human_triggered_run_card` | #6145 M2 · L1 · L2(사람이 부른 run 카드의 「계속 허용」, 옛 연결 위 살아 있는 승인 · 재전송 멱등) | drop `card_hosted_connection`'s `hostedConnection` arm or `keep_allowing_stands_in_tx`'s admin/switch check |

mod common;
#[path = "common/expression_children.rs"]
mod expression_children;

use std::io::Cursor;
use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::Mutex;

use base64::Engine as _;
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::PgPool;
use momo_expressions::media;
use momo_server::config::AgentPortConfig;
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

const TEST_JWT_SECRET: &str = "expression-self-register-pg-signing-secret";
const MODERN_VERSION: &str = "2026-07-28";
const MCP_PATH: &str = "/v1/mcp/agent-port";
const AUDIENCE: &str = "/v1/mcp/agent-port";
const TOOL: &str = "oort_expression_register";
const PROMPT_MARK: &str = "PROMPT-MARK-6069";
const NAME_MARK: &str = "name-mark";

static GATE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a disposable PG18 superuser DB")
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

fn require_decoder() {
    if std::env::var_os("OORT_EXPRESSION_DECODER").is_some() {
        return;
    }
    let path = expression_children::ready("momo-expression-decoder");
    assert!(
        path.is_ok(),
        "build the decoder first: cargo build -p momo-expressions --bins ({path:?})"
    );
}

async fn pool_as(role: &str, password_env: &str, fallback: &str, max: u32) -> PgPool {
    let options: PgConnectOptions = database_url().parse().expect("DATABASE_URL parses");
    let password = std::env::var(password_env).unwrap_or_else(|_| fallback.to_string());
    PgPoolOptions::new()
        .max_connections(max)
        .connect_with(options.username(role).password(&password))
        .await
        .unwrap_or_else(|error| panic!("connect as {role}: {error}"))
}

struct World {
    base: String,
    addr: SocketAddr,
    su: PgPool,
}

async fn boot(table: media::RenditionTable) -> World {
    require_decoder();
    ensure_schema_and_roles();
    let su = PgPoolOptions::new()
        .max_connections(8)
        .connect(&database_url())
        .await
        .expect("superuser pool");
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw", 8).await;
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind");
    let addr: SocketAddr = listener.local_addr().unwrap();
    let state = AppState::new(
        app,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    )
    .with_agent_port(AgentPortConfig {
        per_token_limit: 0,
        per_agent_limit: 0,
        per_ip_limit: 0,
        hosted_delivery_enabled: true,
        ..AgentPortConfig::default()
    })
    .with_expression_rendition_table(table);
    let router = build_app(state);
    tokio::spawn(async move {
        let _ = axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await;
    });
    World {
        base: format!("http://{addr}"),
        addr,
        su,
    }
}

// --- the fixture --------------------------------------------------------------

#[derive(Debug, Clone)]
struct Agent {
    member: Uuid,
    connection: Uuid,
    bearer: String,
}

#[derive(Debug, Clone)]
struct Person {
    member: Uuid,
    jwt: String,
}

#[derive(Debug, Clone)]
struct Tenant {
    ws: Uuid,
    /// The owner (an administrator) and the agents' owner.
    admin: Person,
    /// A plain member.
    member: Person,
    a: Agent,
}

async fn exec(su: &PgPool, sql: &str, ids: &[Uuid]) {
    let mut query = sqlx::query(sql);
    for id in ids {
        query = query.bind(*id);
    }
    query
        .execute(su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"));
}

// `workspace:initiate` (#6137) for unasked emoticons and `agent:jobs:read` (#6145) to claim human-triggered
// runs for the `oort_action_propose` + `keepAllowing` test.
const SCOPES: &str = "ARRAY['agent:port:connect','agent:inbox:read','agent:jobs:read','messages:read','messages:write','workspace:propose','workspace:initiate']::text[]";

async fn seed_connection(
    su: &PgPool,
    ws: Uuid,
    agent: Uuid,
    owner: Uuid,
    channel: Uuid,
) -> (Uuid, String) {
    let connection = Uuid::new_v4();
    sqlx::query(&format!(
        "INSERT INTO hosted_agent_connection( \
           id,workspace_id,agent_member_id,status,pairing_consumed_at,detected_at,detected_by, \
           confirmed_by,confirmed_at,approved_channel_ids,approved_scopes,created_by) \
         VALUES($1,$2,$3,'detected',now(),now(),$4,$4,now(),$5,{SCOPES},$4)"
    ))
    .bind(connection)
    .bind(ws)
    .bind(agent)
    .bind(owner)
    .bind(vec![channel])
    .execute(su)
    .await
    .expect("hosted connection");
    let bearer = format!(
        "momo_agent_v1.{ws}.{}{}",
        Uuid::new_v4().simple(),
        Uuid::new_v4().simple()
    );
    let token_id: Uuid = sqlx::query_scalar(&format!(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label, \
                           credential_class, hosted_connection_id, audience, created_by) \
         VALUES($1,'agent_bearer',$2,digest($3::text,'sha256'),{SCOPES}, \
                'hosted agent port','hosted_active',$4,$5,$6) RETURNING id"
    ))
    .bind(ws)
    .bind(agent)
    .bind(&bearer)
    .bind(connection)
    .bind(AUDIENCE)
    .bind(owner)
    .fetch_one(su)
    .await
    .expect("hosted bearer");
    exec(
        su,
        "UPDATE hosted_agent_connection SET status='active', active_token_id=$3, proved_at=now(), \
           proved_by=$4 WHERE workspace_id=$1 AND id=$2",
        &[ws, connection, token_id, agent],
    )
    .await;
    (connection, bearer)
}

async fn seed_agent(su: &PgPool, ws: Uuid, owner: Uuid, channel: Uuid) -> Agent {
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) VALUES($1,$2,'agent','그림 도우미',$3)",
    )
    .bind(member)
    .bind(ws)
    .bind(format!("agent-{}", member.simple()))
    .execute(su)
    .await
    .expect("agent member");
    exec(
        su,
        "INSERT INTO agent(member_id, workspace_id, model, base_url, owner_human_id, config) \
         VALUES($1,$2,'hosted-agent','https://hosted-agent.invalid/disabled',$3, \
                '{\"execution_mode\":\"hosted_dial_in\"}'::jsonb)",
        &[member, ws, owner],
    )
    .await;
    exec(
        su,
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'member')",
        &[ws, member],
    )
    .await;
    exec(
        su,
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) VALUES($1,$2,$3,false)",
        &[member, ws, owner],
    )
    .await;
    exec(
        su,
        "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)",
        &[ws, channel, member],
    )
    .await;
    let (connection, bearer) = seed_connection(su, ws, member, owner, channel).await;
    Agent {
        member,
        connection,
        bearer,
    }
}

async fn seed_person(su: &PgPool, ws: Uuid, role: &str, name: &str) -> Person {
    let member = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member(id, workspace_id, kind, display_name, handle) VALUES($1,$2,'human',$3,$4)",
    )
    .bind(member)
    .bind(ws)
    .bind(name)
    .bind(format!("human-{}", member.simple()))
    .execute(su)
    .await
    .expect("human");
    sqlx::query(
        "INSERT INTO human(member_id, workspace_id, email, email_verified) VALUES($1,$2,$3,true)",
    )
    .bind(member)
    .bind(ws)
    .bind(format!("{member}@self-expression.test"))
    .execute(su)
    .await
    .expect("human identity");
    sqlx::query(&format!(
        "INSERT INTO workspace_membership(workspace_id, member_id, role) VALUES($1,$2,'{role}')"
    ))
    .bind(ws)
    .bind(member)
    .execute(su)
    .await
    .expect("membership");
    let jwt = momo_auth::sign_access(member, ws, &[], TEST_JWT_SECRET)
        .expect("sign a human App JWT")
        .token;
    sqlx::query(
        "INSERT INTO token(workspace_id, kind, actor_member_id, token_hash, scopes, label) \
         VALUES($1,'session',$2,digest($3::text,'sha256'),ARRAY[]::text[],'self-expression')",
    )
    .bind(ws)
    .bind(member)
    .bind(&jwt)
    .execute(su)
    .await
    .expect("human session");
    Person { member, jwt }
}

async fn seed(su: &PgPool) -> Tenant {
    let ws = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace(id, slug, name) VALUES($1,$2,$2)")
        .bind(ws)
        .bind(format!("self-{}", ws.simple()))
        .execute(su)
        .await
        .expect("workspace");
    let admin = seed_person(su, ws, "owner", "김도현").await;
    let member = seed_person(su, ws, "member", "이서연").await;
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, name, browse_listed) VALUES($1,$2,'public',$3,true)",
    )
    .bind(channel)
    .bind(ws)
    .bind(format!("qa-{}", channel.simple()))
    .execute(su)
    .await
    .expect("channel");
    exec(
        su,
        "INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)",
        &[channel, ws],
    )
    .await;
    for person in [admin.member, member.member] {
        exec(
            su,
            "INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)",
            &[ws, channel, person],
        )
        .await;
    }
    let a = seed_agent(su, ws, admin.member, channel).await;
    Tenant {
        ws,
        admin,
        member,
        a,
    }
}

// --- the wire -----------------------------------------------------------------

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .expect("client")
}

fn modern_body(method: &str, extra: Value) -> Value {
    let mut params = json!({
        "_meta": {
            "io.modelcontextprotocol/protocolVersion": MODERN_VERSION,
            "io.modelcontextprotocol/clientCapabilities": {}
        }
    });
    for (key, value) in extra.as_object().expect("an object") {
        params[key] = value.clone();
    }
    json!({"jsonrpc": "2.0", "id": Uuid::new_v4().to_string(), "method": method, "params": params})
}

async fn call(w: &World, bearer: &str, arguments: Value) -> (u16, Value) {
    call_tool(w, bearer, TOOL, arguments).await
}

async fn call_tool(w: &World, bearer: &str, tool: &str, arguments: Value) -> (u16, Value) {
    let response = client()
        .post(format!("{}{MCP_PATH}", w.base))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool)
        .bearer_auth(bearer)
        .json(&modern_body(
            "tools/call",
            json!({"name": tool, "arguments": arguments}),
        ))
        .send()
        .await
        .expect("tools/call");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

async fn listed(w: &World, bearer: &str) -> bool {
    let response = client()
        .post(format!("{}{MCP_PATH}", w.base))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/list")
        .bearer_auth(bearer)
        .json(&modern_body("tools/list", json!({})))
        .send()
        .await
        .expect("tools/list");
    assert_eq!(response.status().as_u16(), 200);
    let value: Value = response.json().await.expect("body");
    value["result"]["tools"]
        .as_array()
        .expect("tools")
        .iter()
        .any(|tool| tool["name"] == TOOL)
}

async fn rest(w: &World, method: reqwest::Method, bearer: &str, path: &str) -> (u16, Value) {
    let response = client()
        .request(method, format!("{}{path}", w.base))
        .bearer_auth(bearer)
        .send()
        .await
        .expect("rest");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

fn grant_path(t: &Tenant) -> String {
    format!(
        "/v1/workspaces/{}/agents/{}/expression-grant",
        t.ws, t.a.member
    )
}

async fn give(w: &World, t: &Tenant) {
    let (status, body) = rest(w, reqwest::Method::PUT, &t.admin.jwt, &grant_path(t)).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(body["granted"], json!(true));
}

fn png(w: u32, h: u32) -> Vec<u8> {
    let image = image::RgbaImage::from_fn(w, h, |x, y| image::Rgba([x as u8, y as u8, 90, 255]));
    let mut out = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

fn args(name: &str) -> Value {
    json!({
        "clientRequestId": Uuid::new_v4(),
        "name": name,
        "displayName": "웃는 별",
        "tags": ["별"],
        "image": {
            "source": "generated",
            "mime": "image/png",
            "dataBase64": base64::engine::general_purpose::STANDARD.encode(png(96, 96)),
            "prompt": format!("{PROMPT_MARK} 웃는 별"),
        }
    })
}

fn code(body: &Value) -> Option<String> {
    body["error"]["data"]["code"].as_str().map(str::to_string)
}

async fn count(w: &World, sql: &str, ids: &[Uuid]) -> i64 {
    let mut query = sqlx::query_scalar::<_, i64>(sql);
    for id in ids {
        query = query.bind(*id);
    }
    query
        .fetch_one(&w.su)
        .await
        .unwrap_or_else(|error| panic!("{sql}: {error}"))
}

async fn expressions(w: &World, t: &Tenant) -> i64 {
    count(
        w,
        "SELECT count(*) FROM expression WHERE workspace_id = $1",
        &[t.ws],
    )
    .await
}

async fn images(w: &World, t: &Tenant) -> i64 {
    count(
        w,
        "SELECT count(*) FROM expression_image WHERE workspace_id = $1",
        &[t.ws],
    )
    .await
}

async fn audit_reasons(w: &World, t: &Tenant) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT detail->>'reason' FROM audit_log WHERE workspace_id = $1 \
            AND action = 'expression.self.refused' ORDER BY created_at",
    )
    .bind(t.ws)
    .fetch_all(&w.su)
    .await
    .expect("audit")
}

/// Seed `n` call rows for the agent with a past `created_at`, as the superuser (the window boundaries
/// are measured without `n` decodes).
async fn seed_calls(w: &World, t: &Tenant, n: usize, outcome: &str, age: &str) {
    let grant: Uuid = sqlx::query_scalar(
        "SELECT id FROM expression_agent_grant WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .expect("a live grant");
    for _ in 0..n {
        let expression = (outcome == "registered").then(Uuid::new_v4);
        sqlx::query(&format!(
            "INSERT INTO expression_agent_call(workspace_id, agent_member_id, grant_id, client_request_id, \
                 created_at, decoded, outcome, reason, expression_id, settled_at) \
             VALUES($1, $2, $3, $4, clock_timestamp() - interval '{age}', true, $5, \
                    CASE WHEN $5 = 'refused' THEN 'media_invalid' END, $6, clock_timestamp())"
        ))
        .bind(t.ws)
        .bind(t.a.member)
        .bind(grant)
        .bind(Uuid::new_v4())
        .bind(outcome)
        .bind(expression)
        .execute(&w.su)
        .await
        .expect("seed call");
    }
}

/// Move the agent's call rows back in time (the record is immutable to the api; the superuser lifts the
/// guard for the fixture only).
async fn age_calls(w: &World, t: &Tenant, to: &str) {
    exec(
        &w.su,
        "ALTER TABLE expression_agent_call DISABLE TRIGGER expression_agent_call_guard",
        &[],
    )
    .await;
    exec(
        &w.su,
        &format!("UPDATE expression_agent_call SET created_at = {to} WHERE workspace_id = $1"),
        &[t.ws],
    )
    .await;
    exec(
        &w.su,
        "ALTER TABLE expression_agent_call ENABLE TRIGGER expression_agent_call_guard",
        &[],
    )
    .await;
}

// --- tests --------------------------------------------------------------------

/// YA1 · YA4 · YA9 · YA13 · YA14: no grant, no tool and no row; one grant, one row that says the person
/// approved and the agent proposed; the same request id again is the first answer; no message, no seq;
/// the audit and the call record hold no name, prompt or bytes.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn a_granted_agent_registers_once_and_the_row_says_who() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;

    // YA1: before any grant — not listed, one closed answer, nothing written.
    assert!(!listed(&w, &t.a.bearer).await);
    let (status, body) = call(&w, &t.a.bearer, args("star-one")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (403, Some("not_allowed")),
        "{body}"
    );
    assert_eq!(expressions(&w, &t).await, 0);
    assert_eq!(images(&w, &t).await, 0);
    assert_eq!(audit_reasons(&w, &t).await, ["no_grant"]);

    give(&w, &t).await;
    assert!(listed(&w, &t.a.bearer).await);
    let seq_before = count(
        &w,
        "SELECT last_seq FROM channel_seq WHERE workspace_id = $1",
        &[t.ws],
    )
    .await;
    let messages_before = count(
        &w,
        "SELECT count(*) FROM message WHERE workspace_id = $1",
        &[t.ws],
    )
    .await;
    let children = media::decoder_children_started();
    let request = args("star-one");
    let (status, body) = call(&w, &t.a.bearer, request.clone()).await;
    assert_eq!(status, 200, "{body}");
    assert!(
        media::decoder_children_started() > children,
        "the picture went through the decoder"
    );
    let id: Uuid = body["result"]["structuredContent"]["expressionId"]
        .as_str()
        .expect("an id")
        .parse()
        .unwrap();
    // YA4: the row
    let row = sqlx::query(
        "SELECT created_by, proposed_by, grant_id IS NOT NULL AS granted, approval_id IS NULL AS no_card FROM expression \
          WHERE workspace_id = $1 AND id = $2",
    )
    .bind(t.ws)
    .bind(id)
    .fetch_one(&w.su)
    .await
    .expect("the row");
    use momo_db::sqlx::Row;
    assert_eq!(row.get::<Uuid, _>("created_by"), t.admin.member);
    assert_eq!(row.get::<Uuid, _>("proposed_by"), t.a.member);
    assert!(row.get::<bool, _>("granted"));
    assert!(row.get::<bool, _>("no_card"));
    // YA4: the list carries the two keys while the setting is on
    let (status, list) = rest(
        &w,
        reqwest::Method::GET,
        &t.member.jwt,
        &format!("/v1/workspaces/{}/expressions", t.ws),
    )
    .await;
    assert_eq!(status, 200, "{list}");
    let item = list["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["id"] == json!(id))
        .expect("listed")
        .clone();
    assert_eq!(item["proposedBy"], json!(t.a.member));
    assert_eq!(item["selfRegistered"], json!(true));
    assert_eq!(item["createdBy"], json!(t.admin.member));
    // YA9: the same request id again
    let (status, again) = call(&w, &t.a.bearer, request).await;
    assert_eq!(status, 200, "{again}");
    assert_eq!(
        again["result"]["structuredContent"]["expressionId"],
        json!(id)
    );
    assert_eq!(expressions(&w, &t).await, 1);
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        1
    );
    // YA13: no message, no seq
    assert_eq!(
        count(
            &w,
            "SELECT last_seq FROM channel_seq WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        seq_before
    );
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM message WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        messages_before
    );
    // YA14: no name, prompt or bytes in the audit or the call record
    let audit: Vec<String> = sqlx::query_scalar(
        "SELECT detail::text FROM audit_log WHERE workspace_id = $1 AND action LIKE 'expression.%'",
    )
    .bind(t.ws)
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert!(audit.len() >= 3, "{audit:?}");
    for detail in &audit {
        assert!(
            !detail.contains(PROMPT_MARK)
                && !detail.contains("star-one")
                && !detail.contains("iVBOR"),
            "{detail}"
        );
    }
    let record: String = sqlx::query_scalar(
        "SELECT to_jsonb(c)::text FROM expression_agent_call c WHERE workspace_id = $1",
    )
    .bind(t.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert!(
        !record.contains(PROMPT_MARK) && !record.contains("star-one"),
        "{record}"
    );
}

/// YA3 · YA18: each way of closing the door closes the next call (nothing written), and with the server
/// setting off the door is closed, the tool is unlisted and the answers carry neither key.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn every_closed_door_closes_the_next_call() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;

    type Close = fn(&Tenant) -> (String, Vec<Uuid>);
    let cases: [(&str, Close); 5] = [
        ("switch_off", |t| {
            ("UPDATE workspace SET settings = settings || '{\"agent_self_expressions\": false}'::jsonb WHERE id = $1".into(), vec![t.ws])
        }),
        ("no_grant", |t| {
            ("UPDATE expression_agent_grant SET revoked_by = $2, revoked_at = clock_timestamp() WHERE workspace_id = $1 AND revoked_at IS NULL".into(), vec![t.ws, t.admin.member])
        }),
        ("agent_paused", |t| {
            ("UPDATE agent_profile SET paused = true WHERE workspace_id = $1 AND agent_member_id = $2".into(), vec![t.ws, t.a.member])
        }),
        ("connection_mismatch", |t| {
            (
                "UPDATE expression_agent_grant SET connection_id = $2 WHERE workspace_id = $1"
                    .into(),
                vec![t.ws, Uuid::new_v4()],
            )
        }),
        ("granter_invalid", |t| {
            ("UPDATE workspace_membership SET role = 'member' WHERE workspace_id = $1 AND member_id = $2".into(), vec![t.ws, t.admin.member])
        }),
    ];
    for (reason, close) in cases {
        let t = seed(&w.su).await;
        give(&w, &t).await;
        let (status, body) = call(&w, &t.a.bearer, args("first-one")).await;
        assert_eq!(status, 200, "{reason}: {body}");
        let (sql, ids) = close(&t);
        if reason == "connection_mismatch" {
            // the grant row is immutable to the api; the superuser bypasses the trigger for the fixture
            exec(
                &w.su,
                "ALTER TABLE expression_agent_grant DISABLE TRIGGER expression_agent_grant_guard",
                &[],
            )
            .await;
            exec(&w.su, &sql, &ids).await;
            exec(
                &w.su,
                "ALTER TABLE expression_agent_grant ENABLE TRIGGER expression_agent_grant_guard",
                &[],
            )
            .await;
        } else {
            exec(&w.su, &sql, &ids).await;
        }
        let before = expressions(&w, &t).await;
        let (status, body) = call(&w, &t.a.bearer, args("second-one")).await;
        if reason == "agent_paused" {
            // a paused agent has no live connection at all: every tool is gone
            assert_ne!(status, 200, "{reason}: {body}");
        } else {
            assert_eq!(
                (status, code(&body).as_deref()),
                (403, Some("not_allowed")),
                "{reason}: {body}"
            );
            assert!(
                audit_reasons(&w, &t).await.contains(&reason.to_string()),
                "{reason}"
            );
            assert!(!listed(&w, &t.a.bearer).await, "{reason}: still listed");
        }
        assert_eq!(
            expressions(&w, &t).await,
            before,
            "{reason}: a row was written"
        );
    }

    // YA18: the server setting off (the old table) — the same grant, no door, no keys.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let (status, _) = call(&w, &t.a.bearer, args("while-on")).await;
    assert_eq!(status, 200);
    let off = boot(media::RenditionTable::Legacy).await;
    assert!(!listed(&off, &t.a.bearer).await);
    let (status, body) = call(&off, &t.a.bearer, args("while-off")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (403, Some("not_allowed")),
        "{body}"
    );
    assert!(audit_reasons(&w, &t)
        .await
        .contains(&"server_setting_off".to_string()));
    assert_eq!(expressions(&w, &t).await, 1);
    let (_, list) = rest(
        &off,
        reqwest::Method::GET,
        &t.member.jwt,
        &format!("/v1/workspaces/{}/expressions", t.ws),
    )
    .await;
    let text = list.to_string();
    assert!(
        !text.contains("proposedBy") && !text.contains("selfRegistered"),
        "{text}"
    );
    let (_, list) = rest(
        &w,
        reqwest::Method::GET,
        &t.member.jwt,
        &format!("/v1/workspaces/{}/expressions", t.ws),
    )
    .await;
    assert!(list.to_string().contains("selfRegistered"));
}

/// YA2 · YA12 · YA16 · YA19: the day's two, the day's six attempts (the seventh never reaches the
/// decoder), the 30 days' twenty (deleted ones still count, an old one does not) and the store of fifty.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_ceilings_are_judged_before_the_decoder_and_again_after() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;

    // YA2: two pass, the third is daily_cap and writes nothing.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    for name in ["day-one", "day-two"] {
        let (status, body) = call(&w, &t.a.bearer, args(name)).await;
        assert_eq!(status, 200, "{body}");
    }
    let (status, body) = call(&w, &t.a.bearer, args("day-three")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("daily_cap")),
        "{body}"
    );
    assert_eq!(expressions(&w, &t).await, 2);
    // a day later the window has moved (the two registrations are now 25 hours old)
    age_calls(&w, &t, "created_at - interval '25 hours'").await;
    let (status, body) = call(&w, &t.a.bearer, args("day-four")).await;
    assert_eq!(status, 200, "{body}");

    // YA16: six attempts reached the decoder today (all refused pictures) — the seventh is attempt_cap
    // and starts no decoder child.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    seed_calls(&w, &t, 5, "refused", "1 hour").await;
    let children = media::decoder_children_started();
    let (status, body) = call(&w, &t.a.bearer, args("sixth-try")).await;
    assert_eq!(status, 200, "the sixth attempt reaches the decoder: {body}");
    assert!(media::decoder_children_started() > children);
    let children = media::decoder_children_started();
    let (status, body) = call(&w, &t.a.bearer, args("seventh-try")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("attempt_cap")),
        "{body}"
    );
    assert_eq!(
        media::decoder_children_started(),
        children,
        "the seventh never reached the decoder"
    );

    // YA19: twenty in the last 30 days (two days old, so the day's cap is not what refuses), all deleted
    // or not — the twenty-first is period_cap; once they are 31 days old it passes.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    seed_calls(&w, &t, 20, "registered", "2 days").await;
    let (status, body) = call(&w, &t.a.bearer, args("period-21")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("period_cap")),
        "{body}"
    );
    age_calls(&w, &t, "clock_timestamp() - interval '31 days'").await;
    let (status, body) = call(&w, &t.a.bearer, args("period-ok")).await;
    assert_eq!(status, 200, "{body}");

    // YA12 (#6145 review L5): 49 self-registered expressions of this agent (active or hidden) — the 50th
    // passes, and the 51st is store_cap.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let grant: Uuid =
        sqlx::query_scalar("SELECT id FROM expression_agent_grant WHERE workspace_id = $1")
            .bind(t.ws)
            .fetch_one(&w.su)
            .await
            .unwrap();
    for n in 0..49 {
        sqlx::query(
            "INSERT INTO expression(workspace_id, name, display_name, tags, origin, created_by, proposed_by, grant_id, version, kind, status) \
             VALUES($1, $2, '별', '[]'::jsonb, '{\"kind\":\"generated\",\"sourceUrl\":null,\"prompt\":null}'::jsonb, $3, $4, $5, $6, 'emoji', \
                    CASE WHEN $6 % 2 = 0 THEN 'active' ELSE 'hidden' END)",
        )
        .bind(t.ws)
        .bind(format!("seeded-{n}"))
        .bind(t.admin.member)
        .bind(t.a.member)
        .bind(grant)
        .bind(n as i64 + 1)
        .execute(&w.su)
        .await
        .expect("seed expression");
    }
    let (status, body) = call(&w, &t.a.bearer, args("store-50")).await;
    assert_eq!(status, 200, "the 50th passes: {body}");
    assert_eq!(expressions(&w, &t).await, 50);
    let (status, body) = call(&w, &t.a.bearer, args("store-51")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("store_cap")),
        "{body}"
    );
    assert_eq!(expressions(&w, &t).await, 50);
}

/// YA5 · YA8 · YA20: the grant routes refuse an agent bearer and a plain member; the owner reads its own
/// agent; deleting a self-registered expression is the approving person's or an administrator's.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn only_a_persons_session_reaches_the_grant() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    let path = grant_path(&t);
    let list_path = format!("/v1/workspaces/{}/expression-grants", t.ws);
    for method in [
        reqwest::Method::PUT,
        reqwest::Method::GET,
        reqwest::Method::DELETE,
    ] {
        let (status, _) = rest(&w, method.clone(), &t.a.bearer, &path).await;
        assert_eq!(status, 403, "agent bearer {method}");
    }
    let (status, _) = rest(&w, reqwest::Method::GET, &t.a.bearer, &list_path).await;
    assert_eq!(status, 403);
    // a plain member who owns no agent
    let (status, _) = rest(&w, reqwest::Method::PUT, &t.member.jwt, &path).await;
    assert_eq!(status, 403);
    let (status, _) = rest(&w, reqwest::Method::GET, &t.member.jwt, &path).await;
    assert_eq!(status, 403);
    let (status, _) = rest(&w, reqwest::Method::GET, &t.member.jwt, &list_path).await;
    assert_eq!(status, 403);
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_grant WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        0
    );

    give(&w, &t).await;
    let (status, read) = rest(&w, reqwest::Method::GET, &t.admin.jwt, &path).await;
    assert_eq!(status, 200, "{read}");
    assert_eq!(read["remaining"], json!({"today": 2, "period": 20}));
    let (status, all) = rest(&w, reqwest::Method::GET, &t.admin.jwt, &list_path).await;
    assert_eq!(
        (status, all["items"].as_array().map(Vec::len)),
        (200, Some(1))
    );

    // YA8: delete — the agent and a plain member 403, the approving person 200
    let (status, body) = call(&w, &t.a.bearer, args("to-delete")).await;
    assert_eq!(status, 200, "{body}");
    let id = body["result"]["structuredContent"]["expressionId"]
        .as_str()
        .unwrap()
        .to_string();
    let delete = format!("/v1/workspaces/{}/expressions/{id}", t.ws);
    assert_eq!(
        rest(&w, reqwest::Method::DELETE, &t.a.bearer, &delete)
            .await
            .0,
        403
    );
    assert_eq!(
        rest(&w, reqwest::Method::DELETE, &t.member.jwt, &delete)
            .await
            .0,
        403
    );
    assert_eq!(
        rest(&w, reqwest::Method::DELETE, &t.admin.jwt, &delete)
            .await
            .0,
        200
    );

    // revoking: the plain member may not, the owner (here the admin) may; the row stays as a record
    let (status, _) = rest(&w, reqwest::Method::DELETE, &t.member.jwt, &path).await;
    assert_eq!(status, 403);
    let (status, after) = rest(&w, reqwest::Method::DELETE, &t.admin.jwt, &path).await;
    assert_eq!((status, &after["granted"]), (200, &json!(false)));
    assert_eq!(count(&w, "SELECT count(*) FROM expression_agent_grant WHERE workspace_id = $1 AND revoked_at IS NOT NULL", &[t.ws]).await, 1);
    // the DB refuses a grant given by a plain member even past the app
    let refused = sqlx::query(
        "INSERT INTO expression_agent_grant(workspace_id, agent_member_id, granted_by, connection_id, granted_via) VALUES($1,$2,$3,$4,'settings')",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .bind(t.member.member)
    .bind(t.a.connection)
    .execute(&w.su)
    .await;
    assert!(
        refused.is_err(),
        "the trigger refuses a non-administrator's grant"
    );
}

/// YA6 · YA7: a picture that is not `generated`, a face, a source attachment, a bad name — argument errors,
/// nothing counted, nothing written; a reserved standard name is the library's own refusal.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn a_picture_that_is_not_generated_is_an_argument_error() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let mut cases = Vec::new();
    let mut url = args("by-url");
    url["image"] = json!({"source": "url", "url": "https://example.test/a.png"});
    cases.push(("url", url));
    let mut attachment = args("by-attachment");
    attachment["image"] = json!({"source": "attachment", "attachmentId": Uuid::new_v4()});
    cases.push(("attachment", attachment));
    let mut face = args("with-face");
    face["subjectMemberId"] = json!(t.admin.member);
    cases.push(("subjectMemberId", face));
    let mut source = args("with-source");
    source["image"]["sourceAttachmentId"] = json!(Uuid::new_v4());
    cases.push(("sourceAttachmentId", source));
    cases.push(("bad name", args("Bad Name")));
    for (what, arguments) in cases {
        let (status, body) = call(&w, &t.a.bearer, arguments).await;
        assert_eq!(status, 400, "{what}: {body}");
    }
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        0
    );
    let mut not_a_picture = args("not-picture");
    not_a_picture["image"]["dataBase64"] =
        json!(base64::engine::general_purpose::STANDARD.encode(b"<html>not a picture</html>"));
    let (status, body) = call(&w, &t.a.bearer, not_a_picture).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (400, Some("expression_media_invalid")),
        "{body}"
    );
    let (status, body) = call(&w, &t.a.bearer, args("smile")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("expression_name_reserved")),
        "{body}"
    );
    assert_eq!(expressions(&w, &t).await, 0);
    let _ = NAME_MARK;
}

/// Y2.1 「쓰기 권한은 사람 세션이 쓰는 역할에만」: after the bootstrap, only `momo_app` holds anything on the
/// two tables (grants without DELETE).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn only_the_api_holds_the_grant_tables() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Legacy).await;
    let drift: Vec<String> = sqlx::query_scalar(
        "SELECT format('%s:%s:%s has=%s', r.rolname, c.relname, p.priv, has_table_privilege(r.rolname, c.oid, p.priv)) \
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace \
           CROSS JOIN (SELECT rolname FROM pg_roles WHERE rolname IN ('momo_app', 'momo_relay', 'momo_worker', \
                       'momo_notifier', 'momo_platform_admin', 'momo_helper_read', 'momo_memory')) AS r \
           CROSS JOIN (VALUES ('SELECT'), ('INSERT'), ('UPDATE'), ('DELETE'), ('TRUNCATE'), ('REFERENCES'), ('TRIGGER')) AS p(priv) \
          WHERE n.nspname = 'public' AND c.relname IN ('expression_agent_grant', 'expression_agent_call') \
            AND has_table_privilege(r.rolname, c.oid, p.priv) IS DISTINCT FROM ( \
                r.rolname = 'momo_app' AND (p.priv IN ('SELECT', 'INSERT', 'UPDATE') \
                  OR (p.priv = 'DELETE' AND c.relname = 'expression_agent_call'))) \
          ORDER BY 1",
    )
    .fetch_all(&w.su)
    .await
    .expect("privilege scan");
    let tables: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM pg_class WHERE relname IN ('expression_agent_grant', 'expression_agent_call')",
    )
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(tables, 2, "the scan must see both tables");
    assert!(drift.is_empty(), "{drift:?}");
}

/// YA21 (ADR-0162 증보 8 RA8 · R6 3): an expression registered without a card is not in the names an agent
/// may react with; the same workspace's card-less-free registration is.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn a_self_registered_expression_is_not_an_agents_reaction() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let (status, body) = call(&w, &t.a.bearer, args("self-made")).await;
    assert_eq!(status, 200, "{body}");
    sqlx::query(
        "INSERT INTO expression(workspace_id, name, display_name, tags, origin, created_by, version, kind) \
         VALUES($1, 'person-made', '별', '[]'::jsonb, '{\"kind\":\"upload\",\"sourceUrl\":null,\"prompt\":null}'::jsonb, $2, 99, 'emoji')",
    )
    .bind(t.ws)
    .bind(t.admin.member)
    .execute(&w.su)
    .await
    .expect("a person's expression");
    let app = pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw", 2).await;
    let ws = t.ws;
    let (names, _) = momo_db::with_tenant_tx(&app, ws, move |conn| {
        Box::pin(async move {
            momo_messaging::agent_reaction::agent_expression_names_in_tx(conn, ws).await
        })
    })
    .await
    .expect("names");
    assert!(names.iter().any(|name| name == "person-made"), "{names:?}");
    assert!(!names.iter().any(|name| name == "self-made"), "{names:?}");
}

/// A noise PNG: incompressible, so its base64 is well past the 64 KiB ceiling and under 1 MiB decoded.
fn noise_png(side: u32) -> Vec<u8> {
    let mut seed: u32 = 0x6069_2026;
    let image = image::RgbaImage::from_fn(side, side, |_, _| {
        seed ^= seed << 13;
        seed ^= seed >> 17;
        seed ^= seed << 5;
        let [a, b, c, _] = seed.to_le_bytes();
        image::Rgba([a, b, c, 255])
    });
    let mut out = Cursor::new(Vec::new());
    image::DynamicImage::ImageRgba8(image)
        .write_to(&mut out, image::ImageFormat::Png)
        .unwrap();
    out.into_inner()
}

/// A `tools/call` head of `oort_expression_register` announcing `declared` bytes, then only `sent` of them,
/// reading the answer meanwhile. `None`: no answer within `patience` — the server is waiting for the rest.
async fn register_head_then_part(
    addr: SocketAddr,
    bearer: &str,
    declared: usize,
    sent: usize,
    patience: std::time::Duration,
) -> Option<u16> {
    use tokio::io::{AsyncReadExt, AsyncWriteExt};
    let socket = tokio::net::TcpStream::connect(addr).await.expect("connect");
    let (mut reader, mut writer) = socket.into_split();
    let head = format!(
        "POST {MCP_PATH} HTTP/1.1\r\nHost: {addr}\r\nContent-Type: application/json\r\n\
         Accept: application/json, text/event-stream\r\nMCP-Protocol-Version: {MODERN_VERSION}\r\n\
         Mcp-Method: tools/call\r\nMcp-Name: {TOOL}\r\nAuthorization: Bearer {bearer}\r\n\
         Content-Length: {declared}\r\n\r\n"
    );
    let sender = tokio::spawn(async move {
        if writer.write_all(head.as_bytes()).await.is_err() {
            return;
        }
        let _ = writer.write_all(&vec![b' '; sent]).await;
        std::future::pending::<()>().await;
    });
    let mut received = Vec::new();
    let _ = tokio::time::timeout(patience, async {
        let mut buffer = [0u8; 4096];
        loop {
            let n = reader.read(&mut buffer).await.unwrap_or(0);
            if n == 0 {
                break;
            }
            received.extend_from_slice(&buffer[..n]);
            if received.windows(4).any(|window| window == b"\r\n\r\n") {
                break;
            }
        }
    })
    .await;
    sender.abort();
    let line = String::from_utf8_lossy(&received)
        .lines()
        .next()?
        .to_string();
    line.split_whitespace().nth(1)?.parse().ok()
}

/// Y2.2 「인증 · scope · 승인 기록을 큰 본문을 읽기 전에」: a real picture past 64 KiB registers through an open
/// door (200), the same body to a closed door is 413 with nothing written, and a closed door answers while
/// only 100 KiB of an announced 1.5 MiB has arrived — the rest is never waited for — where an open door
/// waits for the body it is allowed to read.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_big_body_is_read_only_through_an_open_door() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let open = seed(&w.su).await;
    give(&w, &open).await;
    let closed = seed(&w.su).await;

    let picture = noise_png(300);
    let mut big = args("big-one");
    big["image"]["dataBase64"] = json!(base64::engine::general_purpose::STANDARD.encode(&picture));
    let body = serde_json::to_vec(&modern_body(
        "tools/call",
        json!({"name": TOOL, "arguments": big.clone()}),
    ))
    .unwrap();
    assert!(
        body.len() > 64 * 1024 && picture.len() <= 1024 * 1024,
        "the case is past the standard ceiling and within the picture limit: body {} picture {}",
        body.len(),
        picture.len()
    );

    let (status, value) = call(&w, &open.a.bearer, big.clone()).await;
    assert_eq!(status, 200, "{value}");
    assert_eq!(expressions(&w, &open).await, 1);

    let (status, value) = call(&w, &closed.a.bearer, big).await;
    assert_eq!(status, 413, "{value}");
    assert_eq!(expressions(&w, &closed).await, 0);
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1",
            &[closed.ws]
        )
        .await,
        0
    );

    let declared = 1536 * 1024;
    let sent = 100 * 1024;
    let answered = register_head_then_part(
        w.addr,
        &closed.a.bearer,
        declared,
        sent,
        std::time::Duration::from_secs(5),
    )
    .await;
    assert_eq!(
        answered,
        Some(413),
        "a closed door answers before the body has arrived"
    );
    let waited = register_head_then_part(
        w.addr,
        &open.a.bearer,
        declared,
        sent,
        std::time::Duration::from_secs(3),
    )
    .await;
    assert_eq!(waited, None, "an open door waits for the body it may read");
}

// --- #6137: the unasked emoticon (door 가), 「계속 허용」 and the review's merge conditions ------------

const INITIATE: &str = "oort_action_initiate";

fn emoticon_args(name: &str) -> Value {
    json!({
        "clientRequestId": Uuid::new_v4(),
        "actionId": "expression.create",
        "args": {"candidates": [{
            "name": name,
            "displayName": "웃는 별",
            "tags": ["별"],
            "subjectMemberId": null,
            "image": {
                "source": "generated",
                "mime": "image/png",
                "dataBase64": base64::engine::general_purpose::STANDARD.encode(png(96, 96)),
                "prompt": format!("{PROMPT_MARK} 웃는 별"),
            }
        }]}
    })
}

async fn initiate(w: &World, bearer: &str, arguments: Value) -> (u16, Value) {
    call_tool(w, bearer, INITIATE, arguments).await
}

fn approval_of(body: &Value) -> Uuid {
    body["result"]["structuredContent"]["approvalId"]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
        .unwrap_or_else(|| panic!("an approval id: {body}"))
}

async fn card_props(w: &World, approval: Uuid) -> Value {
    sqlx::query_scalar(
        "SELECT m.props FROM message m JOIN approval a ON a.request_message_id = m.id WHERE a.id = $1",
    )
    .bind(approval)
    .fetch_one(&w.su)
    .await
    .expect("the card")
}

fn choice_of(props: &Value) -> Value {
    let draft = &props["action"]["expression"]["candidates"][0];
    json!({"draftId": draft["draftId"], "revision": draft["revision"], "sha256": draft["media"]["large"]["sha256"]})
}

async fn decide(
    w: &World,
    t: &Tenant,
    jwt: &str,
    approval: Uuid,
    approve: bool,
    choice: Option<Value>,
    keep_allowing: Option<bool>,
) -> (u16, Value) {
    decide_with_id(
        w,
        t,
        jwt,
        approval,
        Uuid::new_v4(),
        approve,
        choice,
        keep_allowing,
    )
    .await
}

#[allow(clippy::too_many_arguments)]
async fn decide_with_id(
    w: &World,
    t: &Tenant,
    jwt: &str,
    approval: Uuid,
    client_decision_id: Uuid,
    approve: bool,
    choice: Option<Value>,
    keep_allowing: Option<bool>,
) -> (u16, Value) {
    let mut body = json!({
        "approvalId": approval,
        "approve": approve,
        "clientDecisionId": client_decision_id,
    });
    if let Some(choice) = choice {
        body["expressionChoice"] = choice;
    }
    if let Some(keep) = keep_allowing {
        body["keepAllowing"] = json!(keep);
    }
    let told = common::before_press(&client(), &w.base, t.ws, jwt, approval).await;
    let response = client()
        .post(format!(
            "{}/v1/workspaces/{}/approvals/{approval}/decision",
            w.base, t.ws
        ))
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("decision");
    let status = response.status().as_u16();
    let answer = response.json().await.unwrap_or(Value::Null);
    // 「계속 허용」 is a wish beside the yes and judged as one: whoever may decide may still be refused it.
    if approve {
        common::assert_as_told(approval, told, status, &answer).await;
    }
    (status, answer)
}

async fn approval_status(w: &World, approval: Uuid) -> String {
    sqlx::query_scalar("SELECT status::text FROM approval WHERE id = $1")
        .bind(approval)
        .fetch_one(&w.su)
        .await
        .expect("approval")
}

async fn live_grants(w: &World, t: &Tenant, agent: Uuid) -> i64 {
    count(
        w,
        "SELECT count(*) FROM expression_agent_grant WHERE workspace_id = $1 AND agent_member_id = $2 \
            AND revoked_at IS NULL",
        &[t.ws, agent],
    )
    .await
}

async fn set_self_switch(w: &World, t: &Tenant, on: bool) {
    sqlx::query(
        "UPDATE workspace SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{agent_self_expressions}', to_jsonb($2)) \
          WHERE id = $1",
    )
    .bind(t.ws)
    .bind(on)
    .execute(&w.su)
    .await
    .expect("switch");
}

/// YA10 (ADR-0186 v9 X9-2): the closed list holds five and an unasked emoticon is ONE picture the agent
/// made, with nobody's face. The card stands in the owner's direct message with the stored picture, its
/// stored arguments are the one draft and nothing is registered before a person approves. A link, two
/// candidates, a face, an attachment and a set id are each refused with no card.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn an_unasked_emoticon_is_one_generated_picture_a_person_still_looks_at() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;

    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("unasked-star")).await;
    assert_eq!(status, 200, "{body}");
    let approval = approval_of(&body);
    assert_eq!(
        expressions(&w, &t).await,
        0,
        "nothing before a person approves"
    );
    let payload: Value = sqlx::query_scalar("SELECT payload FROM approval WHERE id = $1")
        .bind(approval)
        .fetch_one(&w.su)
        .await
        .unwrap();
    assert_eq!(payload["origin"], json!("agent_initiated"));
    let drafts = payload["action"]["args"]["drafts"]
        .as_array()
        .expect("drafts");
    assert_eq!(drafts.len(), 1, "{payload}");
    assert!(
        !payload.to_string().contains(PROMPT_MARK),
        "the stored arguments hold no prompt or bytes"
    );
    let props = card_props(&w, approval).await;
    assert_eq!(props["origin"], json!("agent_initiated"));
    assert_eq!(
        props["action"]["expression"]["candidates"]
            .as_array()
            .map(Vec::len),
        Some(1),
        "{props}"
    );
    let dm_kind: String = sqlx::query_scalar(
        "SELECT c.kind::text FROM approval a JOIN channel c ON c.id = a.channel_id WHERE a.id = $1",
    )
    .bind(approval)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(
        dm_kind, "dm",
        "the card stands in the owner's direct message"
    );

    let approvals_before = count(
        &w,
        "SELECT count(*) FROM approval WHERE workspace_id = $1",
        &[t.ws],
    )
    .await;
    let mut two = emoticon_args("two-pictures");
    let first = two["args"]["candidates"][0].clone();
    two["args"]["candidates"] = json!([first.clone(), first.clone()]);
    let mut link = emoticon_args("a-link");
    link["args"]["candidates"][0]["image"] =
        json!({"source": "url", "url": "https://example.com/a.png"});
    let mut face = emoticon_args("a-face");
    face["args"]["candidates"][0]["subjectMemberId"] = json!(t.admin.member);
    let mut attachment = emoticon_args("an-attachment");
    attachment["args"]["candidates"][0]["image"] =
        json!({"source": "attachment", "attachmentId": Uuid::new_v4()});
    let set =
        json!({"clientRequestId": Uuid::new_v4(), "actionId": "expression.set.create", "args": {}});
    for refused in [two, link, face, attachment, set] {
        let (status, body) = initiate(&w, &t.a.bearer, refused.clone()).await;
        assert_ne!(status, 200, "{refused}: {body}");
        assert!(
            body["result"]["structuredContent"]["approvalId"].is_null(),
            "{body}"
        );
    }
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM approval WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        approvals_before,
        "no card for any of them"
    );

    // The person looks at the stored picture and approves (「이번만」 — no field): one registration,
    // proposed by the agent, decided by the person, and no standing grant (YA11's second half).
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (created_by, proposed_by, grant): (Uuid, Option<Uuid>, Option<Uuid>) = sqlx::query_as(
        "SELECT created_by, proposed_by, grant_id FROM expression WHERE workspace_id = $1 AND name = 'unasked-star'",
    )
    .bind(t.ws)
    .fetch_one(&w.su)
    .await
    .expect("registered");
    assert_eq!(
        (created_by, proposed_by, grant),
        (t.admin.member, Some(t.a.member), None)
    );
    assert_eq!(
        live_grants(&w, &t, t.a.member).await,
        0,
        "이번만 writes no grant"
    );
}

/// YA11: 「계속 허용」 — only \`keepAllowing: true\` from an administrator writes the grant (with the
/// registration, pinned to the card's connection); a non-administrator decider who sends it is refused and
/// the approval stays pending (the same person's 「이번만」 then registers, with no grant); the field on a
/// rejection or on another action is a 400 that spends nothing.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn keep_allowing_gives_the_grant_only_when_an_admin_asks_for_it() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;

    // An administrator's 「승인하고 계속 허용」.
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("keep-one")).await;
    assert_eq!(status, 200, "{body}");
    let approval = approval_of(&body);
    let props = card_props(&w, approval).await;
    // On a rejection the field means nothing: 400, nothing spent.
    let (status, body) = decide(&w, &t, &t.admin.jwt, approval, false, None, Some(true)).await;
    assert_eq!(
        (status, body["status"].as_str()),
        (400, Some("keep_allowing_not_supported")),
        "{body}"
    );
    assert_eq!(approval_status(&w, approval).await, "pending");
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        Some(true),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(expressions(&w, &t).await, 1);
    let (granted_by, connection, via): (Uuid, Uuid, String) = sqlx::query_as(
        "SELECT granted_by, connection_id, granted_via FROM expression_agent_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .expect("one live grant");
    assert_eq!(
        (granted_by, connection, via.as_str()),
        (t.admin.member, t.a.connection, "card")
    );
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'expression.grant.given' \
                AND detail->>'via' = 'card'",
            &[t.ws]
        )
        .await,
        1
    );
    // The grant opens 문 나 for that agent (its next registration needs no card).
    let (status, body) = call(&w, &t.a.bearer, args("after-keep")).await;
    assert_eq!(status, 200, "{body}");

    // A non-administrator owner: the field is refused, nothing is registered, the card stays pending.
    let channel: Uuid = sqlx::query_scalar(
        "SELECT channel_id FROM membership WHERE workspace_id = $1 AND member_id = $2 LIMIT 1",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let b = seed_agent(&w.su, t.ws, t.member.member, channel).await;
    let (status, body) = initiate(&w, &b.bearer, emoticon_args("member-owned")).await;
    assert_eq!(status, 200, "{body}");
    let approval = approval_of(&body);
    let props = card_props(&w, approval).await;
    let before = expressions(&w, &t).await;
    let (status, body) = decide(
        &w,
        &t,
        &t.member.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        Some(true),
    )
    .await;
    assert_eq!(
        (status, body["status"].as_str()),
        (403, Some("keep_allowing_requires_admin")),
        "{body}"
    );
    assert_eq!(approval_status(&w, approval).await, "pending");
    assert_eq!(expressions(&w, &t).await, before);
    assert_eq!(live_grants(&w, &t, b.member).await, 0);
    let (status, body) = decide(
        &w,
        &t,
        &t.member.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        None,
    )
    .await;
    assert_eq!(status, 200, "「이번만」 still works: {body}");
    assert_eq!(expressions(&w, &t).await, before + 1);
    assert_eq!(live_grants(&w, &t, b.member).await, 0);
}

/// YA17 and the switch at both halves (Y3): with \`agent_self_expressions\` off, an unasked emoticon is
/// refused at the call (no card) and a card already standing is not run when approved (the approval stays
/// pending, nothing is registered, no grant); a rejection still goes through. Turned back on, the card runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_switch_closes_the_unasked_emoticon_at_the_call_and_at_the_decision() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;

    set_self_switch(&w, &t, false).await;
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("switched-off")).await;
    assert_ne!(status, 200, "{body}");
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM approval WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        0
    );
    let children = media::decoder_children_started();
    let (status, _) = initiate(&w, &t.a.bearer, emoticon_args("switched-off-2")).await;
    assert_ne!(status, 200);
    assert_eq!(
        media::decoder_children_started(),
        children,
        "a closed door never reaches the decoder"
    );

    set_self_switch(&w, &t, true).await;
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("standing-card")).await;
    assert_eq!(status, 200, "{body}");
    let approval = approval_of(&body);
    let props = card_props(&w, approval).await;
    set_self_switch(&w, &t, false).await;
    for keep in [None, Some(true)] {
        let (status, body) = decide(
            &w,
            &t,
            &t.admin.jwt,
            approval,
            true,
            Some(choice_of(&props)),
            keep,
        )
        .await;
        assert_eq!(status, 409, "{keep:?}: {body}");
        assert_eq!(approval_status(&w, approval).await, "pending");
    }
    assert_eq!(expressions(&w, &t).await, 0);
    assert_eq!(live_grants(&w, &t, t.a.member).await, 0);
    set_self_switch(&w, &t, true).await;
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        None,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(expressions(&w, &t).await, 1);

    // A rejection always goes through, switch or not.
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("to-reject")).await;
    assert_eq!(status, 200, "{body}");
    let approval = approval_of(&body);
    set_self_switch(&w, &t, false).await;
    let (status, body) = decide(&w, &t, &t.admin.jwt, approval, false, None, None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(approval_status(&w, approval).await, "rejected");
}

/// YA2 「먼저 제안 이모티콘 카드와 합쳐 센다」 (review M4): the day's two are shared by the two doors — one
/// registration and one unasked card fill it, and then both doors refuse (the register door's
/// \`daily_cap\`, the card door's conflict), with nothing written.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_days_two_are_counted_over_both_doors() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let (status, body) = call(&w, &t.a.bearer, args("door-na")).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("door-ga")).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = call(&w, &t.a.bearer, args("door-na-2")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("daily_cap")),
        "the card counts on the register door's day: {body}"
    );
    let approvals = count(
        &w,
        "SELECT count(*) FROM approval WHERE workspace_id = $1",
        &[t.ws],
    )
    .await;
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("door-ga-2")).await;
    assert_eq!(
        status, 409,
        "the registration counts on the card door's day: {body}"
    );
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM approval WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        approvals
    );
    assert_eq!(expressions(&w, &t).await, 1);
}

/// Review M2 (Y2.4 5): the credential is proved again in the registering transaction. The call passes its
/// first transaction, waits for a decoder slot the test holds, the credential is revoked meanwhile — and
/// the registration that follows is refused, with nothing registered and the reason for the operator.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn a_credential_revoked_during_the_decode_registers_nothing() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let held = media::decoder_slots()
        .acquire_many_owned(2)
        .await
        .expect("both decoder slots");
    let base = w.base.clone();
    let bearer = t.a.bearer.clone();
    let call_task = tokio::spawn(async move {
        let probe = World {
            base,
            addr: "127.0.0.1:0".parse().unwrap(),
            su: PgPoolOptions::new()
                .max_connections(1)
                .connect(&database_url())
                .await
                .unwrap(),
        };
        call(&probe, &bearer, args("cut-mid-decode")).await
    });
    // The first transaction has committed (its pending row is there) and the call waits for a slot.
    let mut pending = 0;
    for _ in 0..200 {
        pending = count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1 AND outcome = 'pending'",
            &[t.ws],
        )
        .await;
        if pending == 1 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(
        pending, 1,
        "the call passed its first transaction and is waiting to decode"
    );
    exec(
        &w.su,
        "UPDATE token SET revoked_at = now() WHERE workspace_id = $1 AND hosted_connection_id = $2",
        &[t.ws, t.a.connection],
    )
    .await;
    drop(held);
    let (status, body) = call_task.await.expect("the call");
    assert_eq!(
        (status, code(&body).as_deref()),
        (403, Some("not_allowed")),
        "{body}"
    );
    assert_eq!(expressions(&w, &t).await, 0);
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1 AND outcome = 'refused' \
                AND reason = 'not_allowed'",
            &[t.ws]
        )
        .await,
        1
    );
    assert!(audit_reasons(&w, &t)
        .await
        .contains(&"connection_mismatch".to_string()));
}

/// Review M3 (Y3 합계 200): two agents finishing together at 199 cannot both register. Both wait on the
/// catalogue lock the test holds, so with the total counted before that lock both would read 199; counted
/// under it, exactly one registers and the other is \`store_cap\`.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn two_agents_finishing_together_never_pass_the_workspace_total() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let channel: Uuid = sqlx::query_scalar(
        "SELECT channel_id FROM membership WHERE workspace_id = $1 AND member_id = $2 LIMIT 1",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let c = seed_agent(&w.su, t.ws, t.admin.member, channel).await;
    let (status, body) = rest(
        &w,
        reqwest::Method::PUT,
        &t.admin.jwt,
        &format!(
            "/v1/workspaces/{}/agents/{}/expression-grant",
            t.ws, c.member
        ),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    // 199 self-registered expressions of a third agent (its own store cap is not what is measured).
    let filler = seed_agent(&w.su, t.ws, t.admin.member, channel).await;
    let filler_grant: Uuid = sqlx::query_scalar(
        "INSERT INTO expression_agent_grant(workspace_id, agent_member_id, granted_by, connection_id, granted_via) \
         VALUES($1, $2, $3, $4, 'settings') RETURNING id",
    )
    .bind(t.ws)
    .bind(filler.member)
    .bind(t.admin.member)
    .bind(filler.connection)
    .fetch_one(&w.su)
    .await
    .expect("filler grant");
    for n in 0..199 {
        sqlx::query(
            "INSERT INTO expression(workspace_id, name, display_name, tags, origin, created_by, proposed_by, grant_id, version, kind, status) \
             VALUES($1, $2, '별', '[]'::jsonb, '{\"kind\":\"generated\",\"sourceUrl\":null,\"prompt\":null}'::jsonb, $3, $4, $5, $6, 'emoji', 'active')",
        )
        .bind(t.ws)
        .bind(format!("filler-{n}"))
        .bind(t.admin.member)
        .bind(filler.member)
        .bind(filler_grant)
        .bind(n as i64 + 1)
        .execute(&w.su)
        .await
        .expect("seed expression");
    }
    // Hold the catalogue row; both registrations will queue on it.
    exec(
        &w.su,
        "INSERT INTO expression_catalog(workspace_id) VALUES ($1) ON CONFLICT DO NOTHING",
        &[t.ws],
    )
    .await;
    let mut holder = w.su.begin().await.expect("holder");
    sqlx::query("SELECT 1 FROM expression_catalog WHERE workspace_id = $1 FOR UPDATE")
        .bind(t.ws)
        .execute(&mut *holder)
        .await
        .expect("hold the catalogue");
    let spawn_call = |bearer: String, name: &'static str| {
        let base = w.base.clone();
        tokio::spawn(async move {
            let probe = World {
                base,
                addr: "127.0.0.1:0".parse().unwrap(),
                su: PgPoolOptions::new()
                    .max_connections(1)
                    .connect(&database_url())
                    .await
                    .unwrap(),
            };
            call(&probe, &bearer, args(name)).await
        })
    };
    let first = spawn_call(t.a.bearer.clone(), "race-a");
    let second = spawn_call(c.bearer.clone(), "race-c");
    // Both are waiting on the held row before it is released.
    let mut waiting = 0;
    for _ in 0..400 {
        waiting = count(
            &w,
            "SELECT count(*) FROM pg_stat_activity WHERE wait_event_type = 'Lock' \
                AND query LIKE '%expression_catalog%FOR UPDATE%'",
            &[],
        )
        .await;
        if waiting >= 2 {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(waiting, 2, "both registrations queue on the catalogue lock");
    holder.commit().await.expect("release");
    let outcomes = [first.await.expect("a"), second.await.expect("c")];
    let passed = outcomes.iter().filter(|(status, _)| *status == 200).count();
    let capped = outcomes
        .iter()
        .filter(|(status, body)| *status == 409 && code(body).as_deref() == Some("store_cap"))
        .count();
    assert_eq!((passed, capped), (1, 1), "{outcomes:?}");
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression WHERE workspace_id = $1 AND grant_id IS NOT NULL \
                AND status IN ('active', 'hidden')",
            &[t.ws]
        )
        .await,
        200
    );
}

/// Review L1 · L6: a call that died between its two transactions keeps counting as the attempt it was
/// while the attempt window lasts (its id answers \`in_flight\`), and once the window is over its row is
/// gone and the id can be used again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn a_dead_pending_call_is_cleared_once_its_window_is_over() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let grant: Uuid = sqlx::query_scalar(
        "SELECT id FROM expression_agent_grant WHERE workspace_id = $1 AND revoked_at IS NULL",
    )
    .bind(t.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let request = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO expression_agent_call(workspace_id, agent_member_id, grant_id, client_request_id, created_at, decoded) \
         VALUES($1, $2, $3, $4, clock_timestamp() - interval '2 hours', true)",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .bind(grant)
    .bind(request)
    .execute(&w.su)
    .await
    .expect("a dead pending row");
    let mut again = args("revived");
    again["clientRequestId"] = json!(request);
    let (status, body) = call(&w, &t.a.bearer, again.clone()).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("in_flight")),
        "inside the window: {body}"
    );
    age_calls(&w, &t, "clock_timestamp() - interval '25 hours'").await;
    let (status, body) = call(&w, &t.a.bearer, again).await;
    assert_eq!(status, 200, "the id is free again: {body}");
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1 AND outcome = 'pending'",
            &[t.ws]
        )
        .await,
        0
    );
}

/// Review M1 (YA5 · YA20): the handler's own checks, reached directly — past every outer door — with each
/// credential the routes must refuse: an agent bearer (\`require_human\`), and a person's credential that is
/// not a full app session (a developer token, the two push tokens, the human MCP all arrive without the
/// marker). Each refusal is the handler's own answer, so dropping the check turns it red; the full app
/// session of the same administrator is the control that passes. The switch over agents' own expressions
/// is held the same way on the settings route.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_grant_handlers_refuse_every_credential_but_a_persons_app_session() {
    use axum::extract::{Path, Query, State};
    use axum::response::IntoResponse;
    use axum::{Extension, Json};
    use momo_auth::{Principal, PrincipalKind};
    use momo_server::auth::FullPersonSession;
    use momo_server::routes::{expression_grants, workspace_settings};

    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    let state = AppState::new(
        pool_as("momo_app", "MOMO_APP_PASSWORD", "momo_app_dev_pw", 4).await,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    let person = Principal {
        member_id: t.admin.member,
        workspace_id: t.ws,
        token_id: None,
        scopes: Vec::new(),
        kind: PrincipalKind::Human,
    };
    let agent = Principal {
        member_id: t.a.member,
        workspace_id: t.ws,
        token_id: None,
        scopes: vec!["workspace:propose".into()],
        kind: PrincipalKind::Agent,
    };
    async fn answer(result: Result<Json<Value>, momo_server::error::ApiError>) -> (u16, String) {
        let response = match result {
            Ok(json) => json.into_response(),
            Err(error) => error.into_response(),
        };
        let status = response.status().as_u16();
        let body = axum::body::to_bytes(response.into_body(), 1 << 20)
            .await
            .unwrap_or_default();
        (status, String::from_utf8_lossy(&body).into_owned())
    }
    let ws = t.ws.to_string();
    let target = t.a.member.to_string();
    const HUMAN_ONLY: &str = "a person's app session";
    // Two handler-layer inputs (#6145 review L4 — honest labels): an agent principal (even if marked)
    // and a human principal without `FullPersonSession`. That developer tokens, push fetch/action
    // tokens and human MCP never reach these routes with `FullPersonSession` is proven by the outer
    // door suites (`dev_token_door_conformance_pg`, `push_fetch_token_conformance_pg`,
    // `push_action_token_conformance_pg`, `human_mcp_conformance_pg`).
    let cases: [(&str, &Principal, bool); 2] = [
        ("agent principal", &agent, true),
        ("human principal without FullPersonSession", &person, false),
    ];
    for (credential, principal, marked) in cases {
        let full = || marked.then_some(Extension(FullPersonSession));
        let outcomes = [
            (
                "PUT",
                answer(
                    expression_grants::put(
                        State(state.clone()),
                        Extension(principal.clone()),
                        full(),
                        Path((ws.clone(), target.clone())),
                    )
                    .await,
                )
                .await,
            ),
            (
                "DELETE",
                answer(
                    expression_grants::delete(
                        State(state.clone()),
                        Extension(principal.clone()),
                        full(),
                        Path((ws.clone(), target.clone())),
                    )
                    .await,
                )
                .await,
            ),
            (
                "GET",
                answer(
                    expression_grants::get(
                        State(state.clone()),
                        Extension(principal.clone()),
                        full(),
                        Path((ws.clone(), target.clone())),
                    )
                    .await,
                )
                .await,
            ),
            (
                "LIST",
                answer(
                    expression_grants::list(
                        State(state.clone()),
                        Extension(principal.clone()),
                        full(),
                        Path(ws.clone()),
                    )
                    .await,
                )
                .await,
            ),
        ];
        for (route, (status, body)) in outcomes {
            assert_eq!(status, 403, "{credential} {route}: {body}");
            assert!(
                body.contains(HUMAN_ONLY),
                "{credential} {route}: the handler's own refusal, not a later one: {body}"
            );
        }
        assert_eq!(live_grants(&w, &t, t.a.member).await, 0, "{credential}");
        // The settings switch (Y3): only a person's full app session moves it. An agent principal is
        // refused by the route's own `require_human`, a person without the marker by the switch's check.
        if principal.kind == PrincipalKind::Agent {
            let (status, body) = answer(
                workspace_settings::patch(
                    State(state.clone()),
                    Extension(principal.clone()),
                    full(),
                    Path(ws.clone()),
                    Query(serde_json::from_value(json!({})).unwrap()),
                    Json(json!({"agent_self_expressions": false})),
                )
                .await,
            )
            .await;
            assert_eq!(status, 403, "{credential} settings: {body}");
        }
        if principal.kind == PrincipalKind::Human {
            let (status, body) = answer(
                workspace_settings::patch(
                    State(state.clone()),
                    Extension(principal.clone()),
                    full(),
                    Path(ws.clone()),
                    Query(serde_json::from_value(json!({})).unwrap()),
                    Json(json!({"agent_self_expressions": false})),
                )
                .await,
            )
            .await;
            assert_eq!(status, 403, "{credential} settings: {body}");
            assert!(body.contains("agent_self_expressions"), "{body}");
        }
    }
    let switch: Option<Value> = sqlx::query_scalar(
        "SELECT settings->'agent_self_expressions' FROM workspace WHERE id = $1",
    )
    .bind(t.ws)
    .fetch_one(&w.su)
    .await
    .unwrap();
    assert_eq!(switch, None, "the switch never moved");

    // The control: the same administrator's full app session passes both.
    let (status, body) = answer(
        expression_grants::put(
            State(state.clone()),
            Extension(person.clone()),
            Some(Extension(FullPersonSession)),
            Path((ws.clone(), target.clone())),
        )
        .await,
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = answer(
        workspace_settings::patch(
            State(state.clone()),
            Extension(person.clone()),
            Some(Extension(FullPersonSession)),
            Path(ws.clone()),
            Query(serde_json::from_value(json!({})).unwrap()),
            Json(json!({"agent_self_expressions": false})),
        )
        .await,
    )
    .await;
    assert_eq!(status, 200, "{body}");

    // YA20's missing rows: the agent's owner who is not an administrator reads and revokes its own
    // agent's grant; an administrator of another workspace reaches nothing of this one.
    let channel: Uuid = sqlx::query_scalar(
        "SELECT channel_id FROM membership WHERE workspace_id = $1 AND member_id = $2 LIMIT 1",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .unwrap();
    let owned = seed_agent(&w.su, t.ws, t.member.member, channel).await;
    let owned_path = format!(
        "/v1/workspaces/{}/agents/{}/expression-grant",
        t.ws, owned.member
    );
    let (status, body) = rest(&w, reqwest::Method::PUT, &t.admin.jwt, &owned_path).await;
    assert_eq!(status, 200, "{body}");
    let (status, body) = rest(&w, reqwest::Method::GET, &t.member.jwt, &owned_path).await;
    assert_eq!((status, &body["granted"]), (200, &json!(true)), "{body}");
    let (status, body) = rest(
        &w,
        reqwest::Method::GET,
        &t.member.jwt,
        &format!("/v1/workspaces/{}/expression-grants", t.ws),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    let listed: Vec<String> = body["items"]
        .as_array()
        .expect("items")
        .iter()
        .map(|item| {
            item["agentMemberId"]
                .as_str()
                .unwrap_or_default()
                .to_string()
        })
        .collect();
    assert_eq!(
        listed,
        vec![owned.member.to_string()],
        "the owner's own agents only"
    );
    let (status, body) = rest(&w, reqwest::Method::DELETE, &t.member.jwt, &owned_path).await;
    assert_eq!((status, &body["granted"]), (200, &json!(false)), "{body}");
    let other = seed(&w.su).await;
    for method in [
        reqwest::Method::GET,
        reqwest::Method::PUT,
        reqwest::Method::DELETE,
    ] {
        let (status, body) = rest(&w, method.clone(), &other.admin.jwt, &grant_path(&t)).await;
        assert!(
            status == 403 || status == 404,
            "another workspace's admin {method}: {status} {body}"
        );
    }
    assert_eq!(
        live_grants(&w, &t, t.a.member).await,
        1,
        "untouched by the other workspace"
    );
}

async fn post_raw(w: &World, bearer: &str, tool: &str, body: Vec<u8>) -> u16 {
    client()
        .post(format!("{}{MCP_PATH}", w.base))
        .header("content-type", "application/json")
        .header("accept", "application/json, text/event-stream")
        .header("mcp-protocol-version", MODERN_VERSION)
        .header("mcp-method", "tools/call")
        .header("mcp-name", tool)
        .bearer_auth(bearer)
        .body(body)
        .send()
        .await
        .expect("tools/call")
        .status()
        .as_u16()
}

/// Y2.2 · X9-2 「2 MiB」 for door 가: a real picture past 64 KiB raises its card through an open door; the
/// same body is 413 with no card while the switch over agents' own expressions is off, and for a
/// credential without \`workspace:initiate\`; a body past 2 MiB is 413 even through an open door (the
/// proposal's 6 MiB is not this door's).
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_unasked_emoticons_big_body_is_read_only_through_its_open_door() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    let picture = noise_png(300);
    let big = |name: &str| {
        let mut arguments = emoticon_args(name);
        arguments["args"]["candidates"][0]["image"]["dataBase64"] =
            json!(base64::engine::general_purpose::STANDARD.encode(&picture));
        serde_json::to_vec(&modern_body(
            "tools/call",
            json!({"name": INITIATE, "arguments": arguments}),
        ))
        .unwrap()
    };
    let approvals = |w: &World| {
        let su = w.su.clone();
        let ws = t.ws;
        async move {
            sqlx::query_scalar::<_, i64>("SELECT count(*) FROM approval WHERE workspace_id = $1")
                .bind(ws)
                .fetch_one(&su)
                .await
                .unwrap()
        }
    };
    let body = big("big-unasked");
    assert!(
        body.len() > 64 * 1024 && body.len() < 2 * 1024 * 1024,
        "{}",
        body.len()
    );
    assert_eq!(post_raw(&w, &t.a.bearer, INITIATE, body).await, 200);
    assert_eq!(approvals(&w).await, 1, "the card stands");

    set_self_switch(&w, &t, false).await;
    assert_eq!(
        post_raw(&w, &t.a.bearer, INITIATE, big("big-off")).await,
        413
    );
    assert_eq!(approvals(&w).await, 1, "no card through a closed door");
    set_self_switch(&w, &t, true).await;

    let mut over = big("big-over");
    over.extend(vec![b' '; 2 * 1024 * 1024 + 16 - over.len()]);
    assert_eq!(post_raw(&w, &t.a.bearer, INITIATE, over).await, 413);
    assert_eq!(approvals(&w).await, 1, "past 2 MiB is not this door's");

    exec(
        &w.su,
        "UPDATE token SET scopes = array_remove(scopes, 'workspace:initiate') \
          WHERE workspace_id = $1 AND hosted_connection_id = $2",
        &[t.ws, t.a.connection],
    )
    .await;
    assert_eq!(
        post_raw(&w, &t.a.bearer, INITIATE, big("big-unscoped")).await,
        413
    );
    assert_eq!(approvals(&w).await, 1);
}

/// 「같은 에이전트 잠금」 (#6137): the register tool queues behind the agent's advisory key — the one the
/// unasked-card door and a person's proposal take first — before it reads or writes anything; released, it
/// goes on.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_register_tool_queues_behind_the_agents_own_lock() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let mut holder = w.su.begin().await.expect("holder");
    let lock_key = momo_agent::initiative::initiative_lock_key(t.ws, t.a.member);
    let (holder_pid, key_hash): (i32, i64) =
        sqlx::query_as("SELECT pg_backend_pid(), hashtextextended($1::text, 0)")
            .bind(&lock_key)
            .fetch_one(&mut *holder)
            .await
            .expect("holder pid and advisory key");
    sqlx::query("SELECT pg_advisory_xact_lock($1)")
        .bind(key_hash)
        .execute(&mut *holder)
        .await
        .expect("hold the agent's key");
    let key_high = (key_hash >> 32) & 0xFFFF_FFFF;
    let key_low = key_hash & 0xFFFF_FFFF;
    let base = w.base.clone();
    let bearer = t.a.bearer.clone();
    let task = tokio::spawn(async move {
        let probe = World {
            base,
            addr: "127.0.0.1:0".parse().unwrap(),
            su: PgPoolOptions::new()
                .max_connections(1)
                .connect(&database_url())
                .await
                .unwrap(),
        };
        call(&probe, &bearer, args("behind-the-lock")).await
    });
    // `pg_locks` is cluster-wide, so parallel security-pack targets on sibling databases show up
    // unless we narrow to this database, this agent's 64-bit advisory key (`classid`/`objid`,
    // `objsubid = 1`), the `momo_app` backend role, and our `holder` backend (#6345).
    let mut waiting = 0;
    for _ in 0..400 {
        waiting = sqlx::query_scalar::<_, i64>(
            "SELECT count(*)::bigint \
              FROM pg_locks l \
              JOIN pg_stat_activity a ON a.pid = l.pid \
             WHERE l.locktype = 'advisory' \
               AND l.objsubid = 1 \
               AND l.mode = 'ExclusiveLock' \
               AND NOT l.granted \
               AND l.database = (SELECT oid FROM pg_database WHERE datname = current_database()) \
               AND l.classid::bigint = $1 \
               AND l.objid::bigint = $2 \
               AND a.datname = current_database() \
               AND a.usename = 'momo_app' \
               AND $3 = ANY(pg_blocking_pids(l.pid))",
        )
        .bind(key_high)
        .bind(key_low)
        .bind(holder_pid)
        .fetch_one(&w.su)
        .await
        .expect("count waiters on the agent's advisory key");
        if waiting >= 1 || task.is_finished() {
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert_eq!(waiting, 1, "the call waits on the agent's key");
    assert!(
        !task.is_finished(),
        "the call must not finish while the agent's lock is held"
    );
    tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        0,
        "nothing is read or written past the lock"
    );
    holder.commit().await.expect("release");
    let (status, body) = task.await.expect("the call");
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        expressions(&w, &t).await,
        1,
        "the call writes once the lock is released"
    );
}

/// X9-2 at the decision: the stored draft is proved again — a draft whose origin is no longer the agent's
/// own picture (tampered as the superuser) is not registered; the approval stays pending.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_decision_proves_the_unasked_draft_is_still_one_generated_picture() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("tampered")).await;
    assert_eq!(status, 200, "{body}");
    let approval = approval_of(&body);
    let props = card_props(&w, approval).await;
    let mut tamper = w.su.begin().await.unwrap();
    sqlx::query("SET LOCAL session_replication_role = replica")
        .execute(&mut *tamper)
        .await
        .unwrap();
    sqlx::query(
        "UPDATE expression_draft SET origin = jsonb_set(origin, '{kind}', '\"attachment\"') \
          WHERE workspace_id = $1 AND approval_id = $2",
    )
    .bind(t.ws)
    .bind(approval)
    .execute(&mut *tamper)
    .await
    .expect("tamper");
    tamper.commit().await.unwrap();
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        None,
    )
    .await;
    assert_eq!(status, 409, "{body}");
    assert_eq!(approval_status(&w, approval).await, "pending");
    assert_eq!(expressions(&w, &t).await, 0);
}

// --- #6145: the day's six attempts over both doors (ADR-0218 §19 Y3 증보 2026-11-30) --------------

/// A picture that starts like a PNG (so it passes the early sniff and reaches the decoder) and that the
/// decoder refuses: the first half of a real one.
fn broken_png() -> Vec<u8> {
    let mut bytes = png(96, 96);
    bytes.truncate(bytes.len() / 2);
    bytes
}

fn broken_emoticon_args(name: &str, request: Uuid) -> Value {
    let mut value = emoticon_args(name);
    value["clientRequestId"] = json!(request);
    value["args"]["candidates"][0]["image"]["dataBase64"] =
        json!(base64::engine::general_purpose::STANDARD.encode(broken_png()));
    value
}

fn broken_args(name: &str) -> Value {
    let mut value = args(name);
    value["image"]["dataBase64"] =
        json!(base64::engine::general_purpose::STANDARD.encode(broken_png()));
    value
}

fn rpc_code(body: &Value) -> Option<i64> {
    body["error"]["code"].as_i64()
}

async fn door_rows(w: &World, t: &Tenant, agent: Uuid, door: &str) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1 AND agent_member_id = $2 AND door = $3",
    )
    .bind(t.ws)
    .bind(agent)
    .bind(door)
    .fetch_one(&w.su)
    .await
    .expect("door rows")
}

/// The same server, for a task of its own.
fn probe(w: &World) -> World {
    World {
        base: w.base.clone(),
        addr: w.addr,
        su: w.su.clone(),
    }
}

/// A person's own upload of one picture (`POST …/expressions/uploads`, which never waits for a decoder
/// slot) followed by activating the draft (`POST …/expressions`, freeing the `LIVE_DRAFTS = 4` slot so a
/// burst of uploads tests the decoder rather than the live-draft cap). Returns `true` when both succeed.
async fn person_upload(w: &World, t: &Tenant, name: &str) -> bool {
    let meta =
        json!({"name": name, "displayName": "올린 그림", "tags": [], "subjectMemberId": null});
    let mut body = Vec::new();
    body.extend_from_slice(format!("--oort-6145\r\nContent-Disposition: form-data; name=\"metadata\"\r\nContent-Type: application/json\r\n\r\n{meta}\r\n").as_bytes());
    body.extend_from_slice(b"--oort-6145\r\nContent-Disposition: form-data; name=\"file\"; filename=\"image.png\"\r\nContent-Type: application/octet-stream\r\n\r\n");
    body.extend_from_slice(&png(64, 64));
    body.extend_from_slice(b"\r\n--oort-6145--\r\n");
    let uploaded = client()
        .post(format!(
            "{}/v1/workspaces/{}/expressions/uploads",
            w.base, t.ws
        ))
        .bearer_auth(&t.admin.jwt)
        .header("content-type", "multipart/form-data; boundary=oort-6145")
        .body(body)
        .send()
        .await
        .expect("upload");
    if uploaded.status().as_u16() != 201 {
        return false;
    }
    let draft: Value = uploaded.json().await.expect("draft json");
    let activated = client()
        .post(format!("{}/v1/workspaces/{}/expressions", w.base, t.ws))
        .bearer_auth(&t.admin.jwt)
        .json(&json!({
            "draftId": draft["draftId"],
            "revision": draft["revision"],
            "sha256": draft["media"]["large"]["sha256"],
        }))
        .send()
        .await
        .expect("activate");
    activated.status().as_u16() == 201
}

async fn public_channel(w: &World, t: &Tenant) -> Uuid {
    sqlx::query_scalar("SELECT id FROM channel WHERE workspace_id = $1 AND kind = 'public'")
        .bind(t.ws)
        .fetch_one(&w.su)
        .await
        .expect("the channel")
}

/// Mention the agent in the workspace's public channel as `t.admin`, claim the resulting run through
/// `oort_jobs_claim`, and propose a one-candidate `expression.create` card through `oort_action_propose`.
async fn propose_run_emoticon(w: &World, t: &Tenant, name: &str) -> Uuid {
    let channel = public_channel(w, t).await;
    let handle: String =
        sqlx::query_scalar("SELECT handle FROM member WHERE workspace_id = $1 AND id = $2")
            .bind(t.ws)
            .bind(t.a.member)
            .fetch_one(&w.su)
            .await
            .expect("agent handle");
    let sent = client()
        .post(format!(
            "{}/v1/workspaces/{}/channels/{channel}/messages",
            w.base, t.ws
        ))
        .bearer_auth(&t.admin.jwt)
        .json(&json!({
            "clientMsgId": Uuid::new_v4(),
            "body": format!("@{handle} 이모티콘 만들어 줘"),
        }))
        .send()
        .await
        .expect("mention message");
    assert!(
        sent.status().is_success(),
        "mention message failed: {}",
        sent.status()
    );
    let (status, claimed) =
        call_tool(w, &t.a.bearer, "oort_jobs_claim", json!({"limit": 10})).await;
    assert_eq!(status, 200, "jobs claim: {claimed}");
    let lease_handle = claimed["result"]["structuredContent"]["jobs"][0]["leaseHandle"]
        .as_str()
        .unwrap_or_else(|| panic!("no leaseHandle in {claimed}"))
        .to_string();
    let (status, proposed) = call_tool(
        w,
        &t.a.bearer,
        "oort_action_propose",
        json!({
            "handle": lease_handle,
            "actionId": "expression.create",
            "args": {
                "candidates": [{
                    "name": name,
                    "displayName": "만든 별",
                    "tags": ["별"],
                    "subjectMemberId": null,
                    "image": {
                        "source": "generated",
                        "mime": "image/png",
                        "dataBase64": base64::engine::general_purpose::STANDARD.encode(png(96, 96)),
                        "prompt": format!("{PROMPT_MARK} 웃는 별"),
                    }
                }]
            }
        }),
    )
    .await;
    assert_eq!(status, 200, "action propose: {proposed}");
    approval_of(&proposed)
}

/// Y3 증보 수용 기준: six pictures the decoder refuses at the unasked door (two of them under one request
/// id — each call is an attempt) and the seventh call never reaches the decoder; same-name pending
/// duplicate and 24-hour rejection cooldown both stop before the decoder without spending an attempt;
/// three at each door and the seventh at either door never reaches it; concurrent calls across both doors
/// at 5/6 admit only one; a call the busy decoder turned away is not counted; the operator reads one
/// `invalid_arguments` row for the hour, with no bytes, name or prompt.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_unasked_door_counts_its_attempts_with_the_register_door() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;

    let t = seed(&w.su).await;
    let reused = Uuid::new_v4();
    for n in 0..6 {
        let request = if n < 2 { reused } else { Uuid::new_v4() };
        let before = media::decoder_children_started();
        let (status, body) = initiate(
            &w,
            &t.a.bearer,
            broken_emoticon_args(&format!("{NAME_MARK}-{n}"), request),
        )
        .await;
        assert_eq!((status, rpc_code(&body)), (400, Some(-32602)), "{body}");
        assert!(
            media::decoder_children_started() > before,
            "attempt {n} reached the decoder"
        );
    }
    assert_eq!(door_rows(&w, &t, t.a.member, "initiate").await, 6);
    let details: Vec<Value> = sqlx::query_scalar(
        "SELECT detail FROM audit_log WHERE workspace_id = $1 AND action = 'agent.initiative.refused'",
    )
    .bind(t.ws)
    .fetch_all(&w.su)
    .await
    .unwrap();
    assert_eq!(
        details.len(),
        1,
        "one operator row for the hour: {details:?}"
    );
    assert_eq!(details[0]["reason"], json!("invalid_arguments"));
    let text = details[0].to_string();
    for mark in [PROMPT_MARK, NAME_MARK, "iVBOR", "dataBase64"] {
        assert!(
            !text.contains(mark),
            "the operator row carries {mark}: {text}"
        );
    }
    let before = media::decoder_children_started();
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("seventh")).await;
    assert_eq!((status, rpc_code(&body)), (409, Some(-32005)), "{body}");
    assert_eq!(
        media::decoder_children_started(),
        before,
        "the seventh never reached the decoder"
    );
    assert_eq!(door_rows(&w, &t, t.a.member, "initiate").await, 6);
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM approval WHERE workspace_id = $1",
            &[t.ws]
        )
        .await,
        0
    );

    // Same name already pending, then rejected (24h cooldown): both stop BEFORE the decoder and spend
    // no attempt (#6145).
    let t = seed(&w.su).await;
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("dup-before-decode")).await;
    assert_eq!(status, 200, "{body}");
    let pending_approval = approval_of(&body);
    assert_eq!(door_rows(&w, &t, t.a.member, "initiate").await, 1);
    let before = media::decoder_children_started();
    let (status, body) = initiate(
        &w,
        &t.a.bearer,
        broken_emoticon_args("dup-before-decode", Uuid::new_v4()),
    )
    .await;
    assert_eq!((status, rpc_code(&body)), (409, Some(-32005)), "{body}");
    assert_eq!(
        media::decoder_children_started(),
        before,
        "pending duplicate never reached the decoder"
    );
    assert_eq!(
        door_rows(&w, &t, t.a.member, "initiate").await,
        1,
        "pending duplicate spent no attempt"
    );
    let (status, body) = decide(&w, &t, &t.admin.jwt, pending_approval, false, None, None).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(approval_status(&w, pending_approval).await, "rejected");
    let before = media::decoder_children_started();
    let (status, body) = initiate(
        &w,
        &t.a.bearer,
        broken_emoticon_args("dup-before-decode", Uuid::new_v4()),
    )
    .await;
    assert_eq!((status, rpc_code(&body)), (409, Some(-32005)), "{body}");
    assert_eq!(
        media::decoder_children_started(),
        before,
        "rejected-name cooldown never reached the decoder"
    );
    assert_eq!(
        door_rows(&w, &t, t.a.member, "initiate").await,
        1,
        "rejected-name cooldown spent no attempt"
    );

    // Three at each door: the seventh, at either door, never reaches the decoder.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    for n in 0..3 {
        let (status, body) = initiate(
            &w,
            &t.a.bearer,
            broken_emoticon_args(&format!("ga-{n}"), Uuid::new_v4()),
        )
        .await;
        assert_eq!(status, 400, "{body}");
        let (_, body) = call(&w, &t.a.bearer, broken_args(&format!("na-{n}"))).await;
        assert_eq!(
            code(&body).as_deref(),
            Some("expression_media_invalid"),
            "{body}"
        );
    }
    let before = media::decoder_children_started();
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("seventh-ga")).await;
    assert_eq!((status, rpc_code(&body)), (409, Some(-32005)), "{body}");
    let (status, body) = call(&w, &t.a.bearer, args("seventh-na")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (409, Some("attempt_cap")),
        "{body}"
    );
    assert_eq!(
        media::decoder_children_started(),
        before,
        "neither door reached the decoder"
    );

    // Concurrent calls across both doors at 5/6 (ADR review S-L3): the shared advisory lock admits
    // exactly one into the decoder and turns the other away at the ceiling.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    for n in 0..3 {
        let (status, body) = initiate(
            &w,
            &t.a.bearer,
            broken_emoticon_args(&format!("race-ga-{n}"), Uuid::new_v4()),
        )
        .await;
        assert_eq!(status, 400, "{body}");
    }
    for n in 0..2 {
        let (_, body) = call(&w, &t.a.bearer, broken_args(&format!("race-na-{n}"))).await;
        assert_eq!(
            code(&body).as_deref(),
            Some("expression_media_invalid"),
            "{body}"
        );
    }
    let before = media::decoder_children_started();
    let ((ga_status, ga_body), (na_status, na_body)) = tokio::join!(
        initiate(
            &w,
            &t.a.bearer,
            broken_emoticon_args("race-sixth-ga", Uuid::new_v4()),
        ),
        call(&w, &t.a.bearer, broken_args("race-sixth-na")),
    );
    assert_eq!(
        media::decoder_children_started() - before,
        1,
        "concurrent race across both doors starts one decoder child at most: ga=({ga_status},{ga_body}) na=({na_status},{na_body})"
    );
    match (ga_status, na_status) {
        (400, 409) => assert_eq!(code(&na_body).as_deref(), Some("attempt_cap"), "{na_body}"),
        (409, 400) => assert_eq!(rpc_code(&ga_body), Some(-32005), "{ga_body}"),
        other => panic!("expected one 400 and one 409, got {other:?}: ga={ga_body} na={na_body}"),
    }
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1 AND agent_member_id = $2 AND decoded",
            &[t.ws, t.a.member],
        )
        .await,
        6,
        "six attempts total across both doors"
    );

    // Both decoder slots taken: the call is turned away and takes its attempt back.
    let t = seed(&w.su).await;
    let held = media::decoder_slots()
        .acquire_many_owned(2)
        .await
        .expect("both decoder slots");
    let before = media::decoder_children_started();
    let (status, body) = initiate(&w, &t.a.bearer, emoticon_args("busy")).await;
    drop(held);
    assert_eq!((status, rpc_code(&body)), (409, Some(-32004)), "{body}");
    assert_eq!(media::decoder_children_started(), before);
    assert_eq!(
        door_rows(&w, &t, t.a.member, "initiate").await,
        0,
        "a call the busy decoder turned away is not an attempt"
    );
}

/// Y3 증보 「지킬 줄 셋」, one each: the database refuses a registered row with no grant; a request id used
/// at the unasked door does not replay at the register door; the 45-day sweep reaches the unasked door's
/// rows of an agent that has no grant.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn the_call_record_keeps_the_two_doors_apart() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;

    // 1. no grant, never registered — whichever door the row claims.
    for door in ["register", "initiate"] {
        let refused = sqlx::query(
            "INSERT INTO expression_agent_call(workspace_id, agent_member_id, grant_id, client_request_id, door, \
                 decoded, outcome, expression_id, settled_at) \
             VALUES($1, $2, NULL, $3, $4, true, 'registered', $5, clock_timestamp())",
        )
        .bind(t.ws)
        .bind(t.a.member)
        .bind(Uuid::new_v4())
        .bind(door)
        .bind(Uuid::new_v4())
        .execute(&w.su)
        .await
        .expect_err("a registered row with no grant");
        let state = match &refused {
            sqlx::Error::Database(error) => error.code().map(|c| c.to_string()),
            _ => None,
        };
        assert_eq!(state.as_deref(), Some("23514"), "{door}: {refused}");
    }

    // 3. an agent with no grant that only ever uses the unasked door: its 46-day-old row is swept.
    sqlx::query(
        "INSERT INTO expression_agent_call(workspace_id, agent_member_id, client_request_id, door, decoded, \
             outcome, settled_at, created_at) \
         VALUES($1, $2, $3, 'initiate', true, 'attempted', clock_timestamp() - interval '46 days', \
                clock_timestamp() - interval '46 days')",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .bind(Uuid::new_v4())
    .execute(&w.su)
    .await
    .expect("an old row");
    let request = Uuid::new_v4();
    let mut raised = emoticon_args("both-doors");
    raised["clientRequestId"] = json!(request);
    let (status, body) = initiate(&w, &t.a.bearer, raised).await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM expression_agent_call WHERE workspace_id = $1 \
                AND created_at < clock_timestamp() - interval '45 days'",
            &[t.ws]
        )
        .await,
        0,
        "the sweep reaches the unasked door's rows"
    );
    assert_eq!(door_rows(&w, &t, t.a.member, "initiate").await, 1);

    // 2. the unasked door's request id, at the register door: registered, not a replay of that row.
    give(&w, &t).await;
    let mut same = args("same-request");
    same["clientRequestId"] = json!(request);
    let (status, body) = call(&w, &t.a.bearer, same).await;
    assert_eq!(status, 200, "{body}");
    assert!(
        body["result"]["structuredContent"]["replayed"].is_null(),
        "{body}"
    );
    assert_eq!(expressions(&w, &t).await, 1);
}

/// The centre of #6145 (Y3 증보): two agents keep sending pictures the decoder refuses while a person
/// uploads. Each agent reaches the decoder six times at most, however many calls it makes; the person's
/// uploads all go through.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn a_person_uploads_while_two_agents_send_pictures_the_decoder_refuses() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;
    let t = seed(&w.su).await;
    let channel = public_channel(&w, &t).await;
    let b = seed_agent(&w.su, t.ws, t.admin.member, channel).await;
    let start = media::decoder_children_started();
    for agent in [&t.a, &b] {
        for n in 0..6 {
            let (status, body) = initiate(
                &w,
                &agent.bearer,
                broken_emoticon_args(&format!("spent-{n}"), Uuid::new_v4()),
            )
            .await;
            assert_eq!(status, 400, "{body}");
        }
    }
    let spent = media::decoder_children_started() - start;
    let after_six = media::decoder_children_started();
    const CALLS: usize = 10;
    let spam = |agent: Agent, w: World| {
        tokio::spawn(async move {
            let mut turned_away = 0;
            for n in 0..CALLS {
                let (status, body) = initiate(
                    &w,
                    &agent.bearer,
                    broken_emoticon_args(&format!("more-{n}"), Uuid::new_v4()),
                )
                .await;
                if (status, rpc_code(&body)) == (409, Some(-32005)) {
                    turned_away += 1;
                }
            }
            turned_away
        })
    };
    let a_task = spam(t.a.clone(), probe(&w));
    let b_task = spam(b.clone(), probe(&w));
    let mut created = 0;
    for n in 0..CALLS {
        if person_upload(&w, &t, &format!("person-{n}")).await {
            created += 1;
        }
    }
    let turned_away = a_task.await.unwrap() + b_task.await.unwrap();
    let agents_after_six = media::decoder_children_started() - after_six - created as u64;
    eprintln!(
        "[6145] person uploads {created}/{CALLS} · agents' decoder starts {spent} then {agents_after_six} · agents' calls turned away {turned_away}/{}",
        2 * CALLS
    );
    assert_eq!(spent, 12, "six each reached the decoder");
    assert_eq!(created, CALLS, "every upload of the person went through");
    assert_eq!(turned_away, 2 * CALLS);
    assert_eq!(
        agents_after_six, 0,
        "past their six, the agents never reached the decoder"
    );
}

/// #6145 M2 · L1 · L2: `keepAllowing: true` on a human-triggered run's `expression.create` card
/// (`oort_action_propose`, pinned via `action.pins.hostedConnection`) follows the same gates as an
/// unasked card; a live grant pinned to an older connection stays untouched on 200 (fail-closed until
/// revoked and re-pinned, read through `GET …/expression-grant`); replaying an already-committed "once"
/// decision with `keepAllowing: true` replays the original receipt and writes no grant.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
#[ignore = "needs DATABASE_URL to a disposable PG18"]
async fn keep_allowing_works_on_a_human_triggered_run_card() {
    let _gate = GATE.lock().await;
    let w = boot(media::RenditionTable::Wide).await;

    // 1. Human-triggered run card (M2): mention -> oort_jobs_claim -> oort_action_propose.
    let t = seed(&w.su).await;
    let approval = propose_run_emoticon(&w, &t, "run-keep-one").await;
    let payload: Value =
        sqlx::query_scalar("SELECT payload FROM approval WHERE workspace_id = $1 AND id = $2")
            .bind(t.ws)
            .bind(approval)
            .fetch_one(&w.su)
            .await
            .expect("approval payload");
    assert!(
        payload.get("initiative").is_none(),
        "must be a human-triggered run card, not an unasked card: {payload}"
    );
    assert_eq!(
        payload
            .pointer("/action/pins/hostedConnection")
            .and_then(Value::as_str),
        Some(t.a.connection.to_string().as_str()),
        "the server pins the card to the proposing connection: {payload}"
    );
    let props = card_props(&w, approval).await;
    let choice = choice_of(&props);

    // Non-administrator member cannot keep-allow: 403, card stays pending, 0 expressions, 0 grants.
    let (status, body) = decide(
        &w,
        &t,
        &t.member.jwt,
        approval,
        true,
        Some(choice.clone()),
        Some(true),
    )
    .await;
    assert_eq!(
        (status, body["status"].as_str()),
        (403, Some("keep_allowing_requires_admin")),
        "{body}"
    );
    assert_eq!(approval_status(&w, approval).await, "pending");
    assert_eq!(expressions(&w, &t).await, 0);
    assert_eq!(live_grants(&w, &t, t.a.member).await, 0);

    // Workspace switch off: admin keepAllowing is 409 keep_allowing_unavailable, nothing spent.
    set_self_switch(&w, &t, false).await;
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice.clone()),
        Some(true),
    )
    .await;
    assert_eq!(
        (status, body["status"].as_str()),
        (409, Some("keep_allowing_unavailable")),
        "{body}"
    );
    assert_eq!(approval_status(&w, approval).await, "pending");
    assert_eq!(expressions(&w, &t).await, 0);
    assert_eq!(live_grants(&w, &t, t.a.member).await, 0);

    // Switch back on: admin keepAllowing registers the picture and pins the grant to the card's connection.
    set_self_switch(&w, &t, true).await;
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice),
        Some(true),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(expressions(&w, &t).await, 1);
    let (granted_by, connection, via): (Uuid, Uuid, String) = sqlx::query_as(
        "SELECT granted_by, connection_id, granted_via FROM expression_agent_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .expect("one live grant");
    assert_eq!(
        (granted_by, connection, via.as_str()),
        (t.admin.member, t.a.connection, "card")
    );
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'expression.grant.given' \
                AND detail->>'via' = 'card'",
            &[t.ws]
        )
        .await,
        1
    );
    let (status, body) = call(&w, &t.a.bearer, args("after-run-keep")).await;
    assert_eq!(status, 200, "the grant opens the register door: {body}");
    assert_eq!(expressions(&w, &t).await, 2);

    // 2. Torn-down connection before approval (M2): 409, approval stays pending, 0 expressions, 0 grants.
    let t = seed(&w.su).await;
    let approval = propose_run_emoticon(&w, &t, "run-keep-cut").await;
    let props = card_props(&w, approval).await;
    exec(
        &w.su,
        "UPDATE token SET revoked_at = now() WHERE workspace_id = $1 AND hosted_connection_id = $2 AND revoked_at IS NULL",
        &[t.ws, t.a.connection],
    )
    .await;
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        Some(true),
    )
    .await;
    assert_eq!(
        (status, body["status"].as_str()),
        (409, Some("action_args_invalid")),
        "{body}"
    );
    assert_eq!(approval_status(&w, approval).await, "pending");
    assert_eq!(expressions(&w, &t).await, 0);
    assert_eq!(live_grants(&w, &t, t.a.member).await, 0);

    // 3. Existing live grant pinned to an older connection (L1): keepAllowing returns 200 and registers
    // the picture without overwriting the existing grant; the register door stays closed until revoked
    // and re-pinned, and `GET …/expression-grant` shows the existing grant as it is.
    let t = seed(&w.su).await;
    give(&w, &t).await;
    let old_connection = Uuid::new_v4();
    exec(
        &w.su,
        "ALTER TABLE expression_agent_grant DISABLE TRIGGER expression_agent_grant_guard",
        &[],
    )
    .await;
    exec(
        &w.su,
        "UPDATE expression_agent_grant SET connection_id = $2 WHERE workspace_id = $1 AND revoked_at IS NULL",
        &[t.ws, old_connection],
    )
    .await;
    exec(
        &w.su,
        "ALTER TABLE expression_agent_grant ENABLE TRIGGER expression_agent_grant_guard",
        &[],
    )
    .await;
    let (status, body) = call(&w, &t.a.bearer, args("before-keep-l1")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (403, Some("not_allowed")),
        "{body}"
    );
    let approval = propose_run_emoticon(&w, &t, "run-on-new-conn").await;
    let props = card_props(&w, approval).await;
    let (status, body) = decide(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        true,
        Some(choice_of(&props)),
        Some(true),
    )
    .await;
    assert_eq!(status, 200, "{body}");
    assert_eq!(expressions(&w, &t).await, 1);
    assert_eq!(live_grants(&w, &t, t.a.member).await, 1);
    let (pinned, via): (Uuid, String) = sqlx::query_as(
        "SELECT connection_id, granted_via FROM expression_agent_grant \
          WHERE workspace_id = $1 AND agent_member_id = $2 AND revoked_at IS NULL",
    )
    .bind(t.ws)
    .bind(t.a.member)
    .fetch_one(&w.su)
    .await
    .expect("existing live grant untouched");
    assert_eq!((pinned, via.as_str()), (old_connection, "settings"));
    assert_eq!(
        count(
            &w,
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'expression.grant.given'",
            &[t.ws]
        )
        .await,
        1,
        "no second grant audit row was written"
    );
    let (status, body) = call(&w, &t.a.bearer, args("still-closed-l1")).await;
    assert_eq!(
        (status, code(&body).as_deref()),
        (403, Some("not_allowed")),
        "the register door stays closed until the old grant is revoked: {body}"
    );
    let (status, grant_view) = rest(&w, reqwest::Method::GET, &t.admin.jwt, &grant_path(&t)).await;
    assert_eq!(status, 200, "{grant_view}");
    assert_eq!(grant_view["granted"], json!(true));
    assert_eq!(grant_view["grantedVia"], json!("settings"));
    let (status, _) = rest(&w, reqwest::Method::DELETE, &t.admin.jwt, &grant_path(&t)).await;
    assert_eq!(status, 200);
    give(&w, &t).await;
    let (status, body) = call(&w, &t.a.bearer, args("after-repin-l1")).await;
    assert_eq!(status, 200, "{body}");

    // 4. Replaying an already-committed "once" decision with the same clientDecisionId and
    // `keepAllowing: true` (L2): answers the original 200 receipt and writes no grant.
    let t = seed(&w.su).await;
    let approval = propose_run_emoticon(&w, &t, "run-once-replay").await;
    let props = card_props(&w, approval).await;
    let choice = choice_of(&props);
    let decision_id = Uuid::new_v4();
    let (status, first) = decide_with_id(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        decision_id,
        true,
        Some(choice.clone()),
        None,
    )
    .await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(live_grants(&w, &t, t.a.member).await, 0);
    let (status, replay) = decide_with_id(
        &w,
        &t,
        &t.admin.jwt,
        approval,
        decision_id,
        true,
        Some(choice),
        Some(true),
    )
    .await;
    assert_eq!(status, 200, "{replay}");
    assert_eq!(
        replay, first,
        "replay returns the original receipt verbatim"
    );
    assert_eq!(
        live_grants(&w, &t, t.a.member).await,
        0,
        "replay with keepAllowing:true writes no grant"
    );
}
