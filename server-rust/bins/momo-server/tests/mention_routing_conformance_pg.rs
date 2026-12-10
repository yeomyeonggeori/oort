//! DB-backed conformance for mention → run routing and the agent-invite surface
//! (B5.2).
//!
//! These are the orchestrator's docker-gate red tests. Each proves one property
//! with a **named assertion that goes red if the enforcement is reverted** (momo
//! red-test discipline). They are `#[ignore]` because they need a
//! `pgvector/pgvector:pg18` superuser DB plus the runtime roles:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:15432/momo \
//!   cargo test -p momo-server --test mention_routing_conformance_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! Harness contract, identical to `http_smoke_pg.rs`: `DATABASE_URL` connects as
//! a **superuser** (migrations + `infra/rust/sql/bootstrap_roles.sql`, fixtures bypass
//! RLS); the **server** runs on `momo_app` (NOBYPASSRLS) so every assertion is
//! made through the policies production uses; and the **worker** runs on
//! `momo_worker` (BYPASSRLS), which is the only faithful posture for a consumer
//! whose claim has no workspace predicate.
//!
//! ## The suite is a 티키타카, not four unit tests
//!
//! B5.1 shipped the consumer and B2.6 the run's state machine, but nothing
//! produced a `method='publish'` job — so until this batch the loop had no first
//! step. `b52_1` therefore drives the **whole** loop over HTTP and then runs one
//! real worker iteration in-process: a human sends `@hermes …`, and the test
//! passes only if an agent-authored message with a `seq` comes back out of the
//! channel. Nothing is stubbed between those two points.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `b52_1_a_mention_starts_a_run_the_worker_answers` | drop `route_agent_mentions_in_tx` from the send path, emit the job with the wrong `method`/`partition_key`, or enqueue it outside the send transaction |
//! | `b52_2_the_same_utterance_never_starts_two_runs` | route mentions on a deduped retry, or drop the `mention:<message>:<agent>` idempotency key |
//! | `b52_5_two_mentions_in_one_utterance_start_two_runs` | collapse `addressed_agents` to the first match, drop the agent segment from the idempotency key, or partition both jobs under one key |
//! | `b52_3_mentioning_a_human_starts_no_run` | widen the candidate query past `member.kind = 'agent'`, or route on the read-state mention list instead of the agent one |
//! | `b52_4_a_created_agent_joins_the_roster_and_becomes_mentionable` | create the agent without its `workspace_membership` row (it vanishes from the roster), or with `kind='human'` (it stops being a mention candidate) |

use std::net::SocketAddr;
use std::path::PathBuf;
use std::process::Command;
use std::sync::{Arc, Mutex};

use momo_agent_worker::provider::{ChatProvider, MockChatProvider};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::migrate::{default_migrations_dir, run_migrations, SeedMode};
use momo_db::sqlx;
use momo_db::sqlx::postgres::{PgConnectOptions, PgPoolOptions};
use momo_db::sqlx::Row;
use momo_db::PgPool;
use momo_messaging::{create_channel, ChannelKind, NewChannel};
use momo_server::{build_app, AppState};
use serde_json::{json, Value};
use uuid::Uuid;

// ---------------------------------------------------------------------------
// harness
// ---------------------------------------------------------------------------

const TEST_JWT_SECRET: &str = "b52-mention-conformance-secret";
const TEST_PASSWORD: &str = "b52-conformance-password";
const AGENT_MODEL: &str = "hermes-agent";
const HUMAN_DISPLAY: &str = "멤버 A";

fn database_url() -> String {
    std::env::var("DATABASE_URL").expect("set DATABASE_URL to a pgvector/pg18 superuser DB")
}

fn momo_app_password() -> String {
    std::env::var("MOMO_APP_PASSWORD").unwrap_or_else(|_| "momo_app_dev_pw".to_string())
}

fn momo_worker_password() -> String {
    std::env::var("MOMO_WORKER_PASSWORD").unwrap_or_else(|_| "momo_worker_dev_pw".to_string())
}

async fn superuser_pool() -> PgPool {
    PgPoolOptions::new()
        .max_connections(8)
        .connect(&database_url())
        .await
        .expect("connect to conformance DB as superuser")
}

async fn role_pool(username: &str, password: &str) -> PgPool {
    let options: PgConnectOptions = database_url()
        .parse()
        .expect("DATABASE_URL parses as a postgres connect string");
    PgPoolOptions::new()
        .max_connections(8)
        .connect_with(options.username(username).password(password))
        .await
        .unwrap_or_else(|error| panic!("connect as {username} (bootstrap_roles.sql?): {error}"))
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
    panic!("psql client not found on PATH or Homebrew libpq locations");
}

fn apply_bootstrap_roles() {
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
        .expect("spawn psql for bootstrap_roles.sql");
    assert!(status.success(), "bootstrap_roles.sql failed to apply");
}

fn ensure_schema_and_roles() {
    static READY: Mutex<bool> = Mutex::new(false);
    let mut ready = READY.lock().unwrap();
    if *ready {
        return;
    }
    run_migrations(&database_url(), &default_migrations_dir(), SeedMode::None)
        .expect("apply all migrations");
    apply_bootstrap_roles();
    *ready = true;
}

/// Retire every worker job this suite did not enqueue.
///
/// `claim_agent_job_batch` is a **global** claim — no workspace predicate, on a
/// pool that sets no tenant GUC — so a leftover row from another binary lands in
/// this suite's batch and inflates its `DrainStats`. Same sweep, same reason, as
/// `momo-agent-worker`'s own suite; every assertion below is additionally scoped
/// to this test's fresh `workspace_id`.
///
/// The sweep must name every method the claim takes — `WORKER_JOB_METHODS`, i.e.
/// `publish` **and** `resume_approval` — not just the one this suite enqueues:
/// `sec07_gateway_pg` leaves a pending `resume_approval` row behind, and a sweep
/// of `publish` alone let this suite's worker claim it (`claimed: 2` where the
/// test enqueued one job, #4618). Same shape as `momo-agent`'s `approval_pg`.
async fn settle_residual_worker_jobs(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND method = ANY($1) \
            AND status IN ('pending', 'processing')",
    )
    .bind(momo_outbox::WORKER_JOB_METHODS.map(str::to_string).to_vec())
    .execute(su)
    .await
    .expect("sweep residual worker agent_jobs");
}

async fn start_server(pool: PgPool) -> String {
    let state = AppState::new(
        pool,
        TEST_JWT_SECRET.to_string(),
        "ws://127.0.0.1:8000/connection/websocket".to_string(),
    );
    let app = build_app(state);
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind momo-server");
    let address: SocketAddr = listener.local_addr().expect("server address");
    tokio::spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    format!("http://{address}")
}

// ---------------------------------------------------------------------------
// fixtures (superuser → RLS bypassed)
// ---------------------------------------------------------------------------

struct Tenant {
    workspace: Uuid,
    human: Uuid,
    email: String,
    channel: Uuid,
}

async fn seed_tenant(su: &PgPool, app: &PgPool) -> Tenant {
    let workspace = Uuid::new_v4();
    let human = Uuid::new_v4();
    let email = format!("{human}@b52.test");

    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(su)
        .await
        .expect("seed workspace");
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', $3, $4)",
    )
    .bind(human)
    .bind(workspace)
    .bind(HUMAN_DISPLAY)
    .bind(human.to_string())
    .execute(su)
    .await
    .expect("seed human member");
    sqlx::query(
        "INSERT INTO human (member_id, workspace_id, email, password_hash) \
         VALUES ($1, $2, $3, momo_password_hash($4))",
    )
    .bind(human)
    .bind(workspace)
    .bind(&email)
    .bind(TEST_PASSWORD)
    .execute(su)
    .await
    .expect("seed human auth");
    // Owner, because `POST …/agents` is an admin surface.
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'owner')",
    )
    .bind(workspace)
    .bind(human)
    .execute(su)
    .await
    .expect("seed workspace membership");

    // `create_channel` also inserts the creator's `membership` row (as owner), so
    // the human is already in the channel — the send's membership gate passes
    // without a second insert, which `membership_uniq` would reject anyway.
    let channel = create_channel(
        app,
        workspace,
        NewChannel {
            kind: ChannelKind::Public,
            name: format!("b52-{}", &Uuid::new_v4().simple().to_string()[..8]),
            topic: None,
            created_by: human,
        },
    )
    .await
    .expect("create channel")
    .id;

    Tenant {
        workspace,
        human,
        email,
        channel,
    }
}

/// Seed an agent member directly (the paths that are not testing the create
/// surface). Mirrors what `POST …/agents` writes, plus the channel membership
/// that creation deliberately leaves to a separate decision.
async fn seed_agent(su: &PgPool, tenant: &Tenant, handle: &str, in_channel: bool) -> Uuid {
    let agent = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'agent', $3, $3)",
    )
    .bind(agent)
    .bind(tenant.workspace)
    .bind(handle)
    .execute(su)
    .await
    .expect("seed agent member");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, \
                            max_concurrent_runs, max_run_steps, owner_human_id) \
         VALUES ($1, $2, $3, 'https://gateway.invalid/v1', 4, 50, $4)",
    )
    .bind(agent)
    .bind(tenant.workspace)
    .bind(AGENT_MODEL)
    .bind(tenant.human)
    .execute(su)
    .await
    .expect("seed agent");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, 'member')",
    )
    .bind(tenant.workspace)
    .bind(agent)
    .execute(su)
    .await
    .expect("seed agent workspace membership");
    if in_channel {
        join_channel(su, tenant, agent).await;
    }
    agent
}

async fn join_channel(su: &PgPool, tenant: &Tenant, member: Uuid) {
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(tenant.workspace)
        .bind(tenant.channel)
        .bind(member)
        .execute(su)
        .await
        .expect("seed channel membership");
}

// ---------------------------------------------------------------------------
// HTTP helpers
// ---------------------------------------------------------------------------

async fn login(http: &reqwest::Client, base: &str, tenant: &Tenant) -> String {
    let response = http
        .post(format!("{base}/v1/auth/login"))
        .json(&json!({
            "email": tenant.email,
            "password": TEST_PASSWORD,
            "workspace": tenant.workspace.to_string(),
        }))
        .send()
        .await
        .expect("login");
    assert_eq!(response.status(), 200, "the seeded human logs in");
    let body: Value = response.json().await.expect("login body");
    body["accessToken"]
        .as_str()
        .expect("accessToken")
        .to_string()
}

async fn send_message(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    tenant: &Tenant,
    client_msg_id: Uuid,
    body: &str,
) -> Value {
    send_in_channel(
        http,
        base,
        token,
        tenant,
        tenant.channel,
        client_msg_id,
        body,
    )
    .await
}

/// The same send against an explicit channel — B13 needs it because the DM the
/// rule is about is not `tenant.channel`.
async fn send_in_channel(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    tenant: &Tenant,
    channel: Uuid,
    client_msg_id: Uuid,
    body: &str,
) -> Value {
    let response = http
        .post(format!(
            "{base}/v1/workspaces/{}/channels/{channel}/messages",
            tenant.workspace
        ))
        .bearer_auth(token)
        .json(&json!({"clientMsgId": client_msg_id, "body": body}))
        .send()
        .await
        .expect("send message");
    assert_eq!(response.status(), 201, "a send answers 201");
    response.json().await.expect("message body")
}

// ---------------------------------------------------------------------------
// readers
// ---------------------------------------------------------------------------

async fn runs_for(
    su: &PgPool,
    workspace: Uuid,
) -> Vec<(Uuid, Uuid, String, Value, Option<String>)> {
    sqlx::query(
        "SELECT id, agent_member_id, status::text AS status, input, idempotency_key \
           FROM agent_run WHERE workspace_id = $1 ORDER BY created_at",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("read agent runs")
    .into_iter()
    .map(|row| {
        (
            row.get("id"),
            row.get("agent_member_id"),
            row.get("status"),
            row.get("input"),
            row.get("idempotency_key"),
        )
    })
    .collect()
}

async fn agent_jobs_for(
    su: &PgPool,
    workspace: Uuid,
) -> Vec<(i64, String, String, Option<Uuid>, Value)> {
    sqlx::query(
        "SELECT id, status::text AS status, method, partition_key, payload \
           FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' ORDER BY id",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("read agent jobs")
    .into_iter()
    .map(|row| {
        (
            row.get("id"),
            row.get("status"),
            row.get("method"),
            row.get("partition_key"),
            row.get("payload"),
        )
    })
    .collect()
}

async fn messages_by(su: &PgPool, tenant: &Tenant, author: Uuid) -> Vec<(i64, String, Value)> {
    messages_by_in(su, tenant, tenant.channel, author).await
}

async fn messages_by_in(
    su: &PgPool,
    tenant: &Tenant,
    channel: Uuid,
    author: Uuid,
) -> Vec<(i64, String, Value)> {
    sqlx::query(
        "SELECT seq, COALESCE(body, '') AS body, props FROM message \
          WHERE workspace_id = $1 AND channel_id = $2 AND author_member_id = $3 \
          ORDER BY seq",
    )
    .bind(tenant.workspace)
    .bind(channel)
    .bind(author)
    .fetch_all(su)
    .await
    .expect("read messages")
    .into_iter()
    .map(|row| (row.get("seq"), row.get("body"), row.get("props")))
    .collect()
}

async fn audit_actions(su: &PgPool, workspace: Uuid) -> Vec<String> {
    sqlx::query_scalar("SELECT action FROM audit_log WHERE workspace_id = $1 ORDER BY created_at")
        .bind(workspace)
        .fetch_all(su)
        .await
        .expect("read audit actions")
}

async fn worker(provider: Arc<dyn ChatProvider>) -> AgentWorker {
    let pool = role_pool("momo_worker", &momo_worker_password()).await;
    AgentWorker::new(
        pool,
        provider,
        WorkerConfig::for_target(database_url()).with_env_bearer("sk-conformance-team-key"),
    )
}

/// A provider that actually streams, so the coalescing window has something to
/// coalesce (goal SRV-B3e).
///
/// `burst` slices go out back to back — that is a real provider's token cadence
/// — and then it sleeps past one window before emitting `tail`. So the shape of
/// the answer is deliberately "many slices, two windows", and the number of
/// frames the pump publishes is a statement about the WINDOW rather than about
/// the slice count. That is the whole property under test.
struct StreamingMockProvider {
    burst: Vec<String>,
    tail: String,
    gap: std::time::Duration,
}

#[async_trait::async_trait]
impl ChatProvider for StreamingMockProvider {
    async fn complete(
        &self,
        _endpoint: &momo_agent_worker::provider::ProviderEndpoint,
        _request: &momo_agent_worker::provider::ChatRequest,
    ) -> Result<
        momo_agent_worker::provider::ChatCompletion,
        momo_agent_worker::provider::ProviderError,
    > {
        unreachable!("this suite always drives the streaming seam")
    }

    async fn complete_streaming(
        &self,
        _endpoint: &momo_agent_worker::provider::ProviderEndpoint,
        _request: &momo_agent_worker::provider::ChatRequest,
        sink: &dyn momo_agent_worker::provider::DeltaSink,
    ) -> Result<
        momo_agent_worker::provider::ChatCompletion,
        momo_agent_worker::provider::ProviderError,
    > {
        for slice in &self.burst {
            sink.text_delta(slice);
        }
        tokio::time::sleep(self.gap).await;
        // The tail is emitted and the provider returns IMMEDIATELY — no beat for
        // the ticker. So the only thing that can publish it is the pump's final
        // flush, which is exactly what this suite has to be able to catch when
        // it is missing.
        sink.text_delta(&self.tail);
        let mut text = self.burst.concat();
        text.push_str(&self.tail);
        Ok(momo_agent_worker::provider::ChatCompletion {
            web_search_requests: 0,
            text,
            usage: None,
            tool_calls: Vec::new(),
        })
    }
}

/// **A streaming turn reports itself while it is happening — and does so a
/// bounded number of times** (goal SRV-B3e).
///
/// The provider emits 12 slices back to back and then, after a gap longer than
/// the window, one more. The turn therefore contains 13 deltas and **two**
/// windows, and the assertion is that the rail carries two partials — not
/// thirteen.
///
/// | revert | how it goes red |
/// |---|---|---|
/// | drop the sink from `complete_streaming` | no `agent.partial` at all |
/// | flush per delta instead of per window | 13 partials; the bound below names it |
/// | drop the final flush | the tail never arrives, count is 1 |
/// | emit the `streaming` phase without a partial (or vice versa) | the ordering assertion fails |
#[tokio::test]
#[ignore = "requires DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn b3e_a_streaming_turn_publishes_coalesced_partials() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", true).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 스트리밍 부탁해",
    )
    .await;

    let burst: Vec<String> = (0..12).map(|i| format!("조각{i} ")).collect();
    let window = momo_agent_worker::partial::PARTIAL_WINDOW;
    let provider = Arc::new(StreamingMockProvider {
        burst: burst.clone(),
        tail: "마지막 문장".to_string(),
        gap: window + std::time::Duration::from_millis(250),
    });
    let worker = worker(provider).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "{stats:?}");

    let rail = rail_frames(&su, tenant.workspace).await;
    let kinds: Vec<(String, String)> = rail
        .iter()
        .map(|frame| {
            let data = &frame["data"];
            (
                data["type"].as_str().unwrap_or_default().to_string(),
                data["payload"]["phase"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
            )
        })
        .collect();

    // ---- the sequence -------------------------------------------------------
    assert_eq!(
        kinds.first().map(|k| (k.0.as_str(), k.1.as_str())),
        Some(("agent.status", "queued")),
        "the turn opens: {kinds:?}"
    );
    assert_eq!(
        kinds.get(1).map(|k| (k.0.as_str(), k.1.as_str())),
        Some(("agent.status", "thinking")),
        "…then the worker picks it up: {kinds:?}"
    );
    assert_eq!(
        kinds.get(2).map(|k| (k.0.as_str(), k.1.as_str())),
        Some(("agent.status", "streaming")),
        "…and the phase turns to streaming in the SAME transaction as the first \
         slice, so the rail is never shown text while it believes the agent is \
         still thinking: {kinds:?}"
    );
    assert_eq!(
        kinds.get(3).map(|k| k.0.as_str()),
        Some("agent.partial"),
        "…which is immediately followed by that first slice: {kinds:?}"
    );
    assert_eq!(
        kinds.last().map(|k| (k.0.as_str(), k.1.as_str())),
        Some(("agent.status", "done")),
        "…and the turn ends by saying so: {kinds:?}"
    );

    // ---- the coalescing, which is the point ---------------------------------
    let partials: Vec<&Value> = rail
        .iter()
        .filter(|frame| frame["data"]["type"] == json!("agent.partial"))
        .collect();
    assert_eq!(
        partials.len(),
        2,
        "13 deltas across 2 windows must be 2 frames. One frame per DELTA is the \
         regression this bound exists to catch — it would put {} rows on the \
         outbox for one turn: {partials:?}",
        burst.len() + 1
    );

    // The text is sliced, never cumulative: frame 1 carries the burst, frame 2
    // carries only what came after it.
    let first = partials[0]["data"]["payload"]["text_delta"]
        .as_str()
        .expect("text_delta");
    let second = partials[1]["data"]["payload"]["text_delta"]
        .as_str()
        .expect("text_delta");
    assert_eq!(
        first,
        burst.concat(),
        "one window's slices, joined: {first}"
    );
    assert_eq!(second, "마지막 문장");
    assert!(
        !second.contains("조각0"),
        "a partial carries the NEW slice, never the answer so far — the client \
         appends: {second}"
    );
    // …and every frame names the same run on the same rail.
    let channels: std::collections::BTreeSet<&str> = rail
        .iter()
        .map(|frame| frame["channel"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(channels.len(), 1, "{channels:?}");

    // ---- the durable answer is still whole ----------------------------------
    let replies = messages_by(&su, &tenant, agent).await;
    assert_eq!(replies.len(), 1);
    assert!(
        replies[0].1.contains("조각0") && replies[0].1.contains("마지막 문장"),
        "the partials are a hint; the message is the record: {}",
        replies[0].1
    );
}

/// Every frame this turn put on the `agent:` rail, in outbox order.
async fn rail_frames(su: &PgPool, workspace: Uuid) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' IN ('agent.status', 'agent.partial') \
          ORDER BY id",
    )
    .bind(workspace)
    .fetch_all(su)
    .await
    .expect("read rail frames")
}

/// Turn tools on for an agent, the way `PUT …/agents/{a}/profile` does
/// (goal SRV-B3f).
async fn enable_tools(su: &PgPool, tenant: &Tenant, agent: Uuid, tools: &[&str]) {
    sqlx::query(
        "INSERT INTO agent_profile \
           (agent_member_id, workspace_id, instructions, enabled_tools, version, \
            updated_by, updated_at) \
         VALUES ($1, $2, '', $3, 1, $4, now()) \
         ON CONFLICT (agent_member_id) DO UPDATE \
            SET enabled_tools = EXCLUDED.enabled_tools, \
                version = agent_profile.version + 1",
    )
    .bind(agent)
    .bind(tenant.workspace)
    .bind(json!(tools))
    .bind(tenant.human)
    .execute(su)
    .await
    .expect("write the profile's enabled_tools");
}

/// A provider that asks for a tool **under the wire name**, the way the real
/// backend does (goal SRV-HOT1).
struct ToolCallingMockProvider;

#[async_trait::async_trait]
impl ChatProvider for ToolCallingMockProvider {
    async fn complete(
        &self,
        _endpoint: &momo_agent_worker::provider::ProviderEndpoint,
        _request: &momo_agent_worker::provider::ChatRequest,
    ) -> Result<
        momo_agent_worker::provider::ChatCompletion,
        momo_agent_worker::provider::ProviderError,
    > {
        Ok(momo_agent_worker::provider::ChatCompletion {
            web_search_requests: 0,
            text: String::new(),
            usage: None,
            tool_calls: vec![momo_agent_worker::provider::ProviderToolCall {
                id: "call_hot1".to_string(),
                // What the adapter hands up after mapping the wire's
                // `work_session_end` back. Spelled as momo's name here because
                // this mock stands in for the ADAPTER's output, and the mapping
                // itself is pinned by `responses.rs`'s own unit tests.
                name: "work.session.end".to_string(),
                arguments: r#"{"session_id":"019f0000-0000-7000-8000-000000000001"}"#.to_string(),
            }],
        })
    }
}

/// **A turn with a tool enabled completes, and its tool call lands in the
/// approval ledger under momo's own name** (goal SRV-HOT1).
///
/// #1018 shipped `work.session.end` verbatim onto the wire; the backend answers
/// a name outside `^[a-zA-Z0-9_-]+$` with a 400 that fails the WHOLE request, so
/// every turn of every agent with a tool switched on died — the answer along
/// with it. This test is the live shape: tool enabled, turn completes, approval
/// exists, and the name a human will be asked to authorise is momo's.
#[tokio::test]
#[ignore = "requires DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn hot1_a_tool_enabled_turn_completes_and_banks_the_momo_name() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", true).await;
    enable_tools(&su, &tenant, agent, &["work.session.end"]).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 세션 정리해줘",
    )
    .await;

    // ---- the name that goes OUT is wire-safe --------------------------------
    let probe = Arc::new(MockChatProvider::echo());
    let probe_worker = worker(probe.clone()).await;
    assert_eq!(
        probe_worker.drain_once().await.expect("drain").answered,
        1,
        "the turn completes rather than dying on a 400"
    );
    let offered = &probe.calls()[0].momo_tools;
    assert_eq!(offered, &vec!["work.session.end".to_string()]);
    for name in offered {
        let wire = momo_agent::tools::wire_tool_name(name);
        assert!(
            wire.chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-'),
            "{name} renders as {wire:?}, which the backend refuses with \
             `400 Invalid 'tools[0].name'` and takes the whole turn down with it"
        );
    }

    // ---- and a call that comes BACK banks momo's name -----------------------
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 그럼 정리 실행해줘",
    )
    .await;
    let calling_worker = worker(Arc::new(ToolCallingMockProvider)).await;
    calling_worker.drain_once().await.expect("drain");

    let banked: Vec<(String, Value)> = sqlx::query_as(
        "SELECT action_type, payload FROM approval WHERE workspace_id = $1 ORDER BY created_at",
    )
    .bind(tenant.workspace)
    .fetch_all(&su)
    .await
    .expect("read approvals");
    assert_eq!(
        banked.len(),
        1,
        "the tool call parked on a human: {banked:?}"
    );
    assert_eq!(banked[0].0, "tool_call");
    assert_eq!(
        banked[0].1["tool_call"]["name"],
        json!("work.session.end"),
        "the ledger — and the sentence a person is shown before authorising an \
         irreversible action — reads momo's name, never the wire's: {:?}",
        banked[0].1
    );
}

/// **A tool the profile turned on reaches the provider — and one it did not,
/// does not** (goal SRV-B3f).
///
/// `agent_profile.enabled_tools` was written and validated since B5.3a and read
/// by **nothing**: no query selected it, no payload carried it, no request was
/// shaped by it. So an operator could switch `work.session.end` on and the only
/// observable effect was a version bump — which is why the approval axis had no
/// real producer and the inbox stayed empty by construction.
///
/// | revert | how it goes red |
/// |---|---|---|
/// | drop `enabled_tools` from the candidate query or the payload | the offered list is empty |
/// | resolve names in the payload instead of the worker | unchanged here, but a stale build would offer what it cannot run |
/// | drop the `∩ CATALOG` filter | `web.search` below would be offered |
/// | offer the catalog regardless of the profile | the second agent's turn would carry a tool |
#[tokio::test]
#[ignore = "requires DATABASE_URL to a pgvector/pg18 superuser DB"]
async fn b3f_only_an_enabled_and_executable_tool_reaches_the_provider() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let armed = seed_agent(&su, &tenant, "hermes", true).await;

    // One real tool, and one the roadmap names but this build cannot run.
    enable_tools(&su, &tenant, armed, &["work.session.end", "web.search"]).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 세션 정리해줘",
    )
    .await;

    let provider = Arc::new(MockChatProvider::echo());
    let armed_worker = worker(provider.clone()).await;
    assert_eq!(armed_worker.drain_once().await.expect("drain").answered, 1);

    let calls = provider.calls();
    assert_eq!(calls.len(), 1, "one turn, one provider call");
    assert_eq!(
        calls[0].momo_tools,
        vec!["work.session.end".to_string()],
        "the enabled+executable tool is offered, and `web.search` — enabled but \
         NOT in this build's catalog — is dropped rather than advertised: {:?}",
        calls[0].momo_tools
    );

    // ---- and an agent whose profile enables nothing is offered nothing ------
    let bare = seed_agent(&su, &tenant, "second", true).await;
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@second 너도 정리해줘",
    )
    .await;
    let provider2 = Arc::new(MockChatProvider::echo());
    let bare_worker = worker(provider2.clone()).await;
    assert_eq!(bare_worker.drain_once().await.expect("drain").answered, 1);
    let calls2 = provider2.calls();
    assert_eq!(calls2.len(), 1);
    assert!(
        calls2[0].momo_tools.is_empty(),
        "CATALOG is what this server CAN run; the profile is what this agent MAY \
         ask for. Handing out the catalog by default would make every agent a \
         work-session terminator: {:?}",
        calls2[0].momo_tools
    );
    let _ = bare;
}

// ---------------------------------------------------------------------------
// 1 — the 티키타카
// ---------------------------------------------------------------------------

/// **@mention → run → one worker iteration → the agent's answer in the channel.**
///
/// This is the loop the packet calls 티키타카, and every hop is real: the message
/// goes in over HTTP against the `momo_app` (NOBYPASSRLS) pool, the job is
/// claimed by the shipped `claim_agent_job_batch` on the `momo_worker` pool, and
/// the answer comes back through `send_message_in_tx` — the same write path a
/// human uses, which is why it has a `seq` and a broadcast of its own.
///
/// Goes red if the routing is dropped from the send path, if the job is enqueued
/// with the gateway `method` (the worker's claim is `method = 'publish'`
/// **exactly**), or if `partition_key` stops being the agent (per-agent
/// serialization is that column).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b52_1_a_mention_starts_a_run_the_worker_answers() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", true).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    // ---- 1. the human speaks ------------------------------------------------
    let sent = send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 배포 상태 알려줘",
    )
    .await;
    let trigger_seq = sent["seq"].as_i64().expect("the send returns its seq");

    // ---- 2. the run and its job exist, in the send's commit ------------------
    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 1, "one mention, one run: {runs:?}");
    let (run_id, run_agent, status, input, idempotency_key) = runs[0].clone();
    assert_eq!(run_agent, agent, "the run belongs to the mentioned agent");
    assert_eq!(status, "queued", "a fresh mention run starts queued");
    assert_eq!(input["surface"], json!("mention"));
    assert_eq!(
        idempotency_key.as_deref(),
        Some(
            format!(
                "mention:{}:{}",
                sent["id"].as_str().unwrap().to_uppercase(),
                agent.to_string().to_uppercase()
            )
            .as_str()
        ),
        "the key is derived from the trigger, which is what makes a replay a no-op"
    );

    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert_eq!(jobs.len(), 1, "one run, one job: {jobs:?}");
    let (_, job_status, method, partition_key, payload) = jobs[0].clone();
    assert_eq!(job_status, "pending");
    assert_eq!(
        method, "publish",
        "the in-process worker claims `method = 'publish'` exactly; \
         'gateway' here would stall every mention silently"
    );
    assert_eq!(
        partition_key,
        Some(agent),
        "partition_key = agent_member_id is what serializes one agent's turns (L4 §3.5)"
    );
    assert_eq!(
        payload["run_id"],
        json!(run_id.to_string().to_uppercase()),
        "the job names the run, so the turn is attributable"
    );
    assert_eq!(payload["model"], json!(AGENT_MODEL), "ADR-0134 D4");
    assert_eq!(payload["trigger_message_seq"], json!(trigger_seq));
    assert!(
        payload["recent_messages"]
            .as_array()
            .is_some_and(|window| !window.is_empty()),
        "MOMO-302: the turn is a conversation, not an amnesiac single message: {payload}"
    );

    // ---- 3. one real worker iteration ---------------------------------------
    let provider = Arc::new(MockChatProvider::echo());
    let worker = worker(provider.clone()).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(
        (stats.claimed, stats.answered),
        (1, 1),
        "the shipped claim picked up the job this send enqueued: {stats:?}"
    );

    // ---- 4. the agent answered, as a member -------------------------------
    let replies = messages_by(&su, &tenant, agent).await;
    assert_eq!(replies.len(), 1, "exactly one answer: {replies:?}");
    let (reply_seq, reply_body, reply_props) = replies[0].clone();
    assert!(
        reply_seq > trigger_seq,
        "the answer went through the channel_seq spine, after the trigger"
    );
    assert!(
        reply_body.contains("배포 상태 알려줘"),
        "the mock echoes the user's turn, so the prompt reached the provider: {reply_body}"
    );
    assert_eq!(
        reply_props["run_id"],
        json!(run_id.to_string()),
        "the answer carries its run, so a client can attribute it"
    );

    // The envelope is `momo_messaging::build_broadcast_payload`'s
    // (`{channel, data:{type, seq, payload:{…}}, version, idempotency_key}`), so
    // the count is keyed on the JSON path rather than a substring: an agent's
    // reply must reach clients the same way a human's does (invariant #3, and
    // then invariant #2 — the relay publishes it, never this server).
    let broadcast: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'message.new' \
            AND (payload->'data'->>'seq')::bigint = $2",
    )
    .bind(tenant.workspace)
    .bind(reply_seq)
    .fetch_one(&su)
    .await
    .expect("count reply broadcasts");
    assert_eq!(
        broadcast, 1,
        "the agent's reply is published exactly once, like any other message"
    );

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs[0].2, "succeeded", "the run closed on the answer");

    // ---- 4b. …and the progress rail was TOLD it closed (goal SRV-B3c) -------
    //
    // The success case, on the path a default deployment actually takes
    // (`AGENT_GATEWAY_MODE=worker`). Before this goal the run reached
    // `succeeded` and the `agent:` namespace stayed silent — a subscription
    // every client is authorized for and nothing in this workspace ever
    // published to, so 작업 중 could only ever be cleared by a client-side
    // timeout. That is the frame 「작업 패널」 needs and the one Swift's own
    // projection folds away (`agentStatusProjection`: everything that is not
    // `streaming`/`cancelled` becomes `("thinking","running")`).
    let rail: Vec<Value> = sqlx::query_scalar(
        "SELECT payload FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'agent.status' \
          ORDER BY id",
    )
    .bind(tenant.workspace)
    .fetch_all(&su)
    .await
    .expect("read agent.status broadcasts");
    // goal SRV-B3d: the whole turn, in order. Before B3c/B3d this list was
    // EMPTY — `agent:` had a subscriber and no producer — so a badge could only
    // ever be cleared by a client-side timeout and could never show a clock.
    let phases: Vec<(String, String)> = rail
        .iter()
        .map(|frame| {
            (
                frame["data"]["payload"]["phase"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
                frame["data"]["payload"]["run_status"]
                    .as_str()
                    .unwrap_or_default()
                    .to_string(),
            )
        })
        .collect();
    assert_eq!(
        phases,
        vec![
            ("queued".to_string(), "queued".to_string()),
            ("thinking".to_string(), "running".to_string()),
            ("done".to_string(), "succeeded".to_string()),
        ],
        "여는 → 진행 → 종료, in the order the turn happened. The FIFO is the \
         channel partition key, shared with this turn's messages: {rail:?}"
    );
    // The opening frame is the only one that can start the client's clock
    // (`isRunOpening` reads `phase === "queued" || run_status === "queued"`).
    assert!(
        rail.iter()
            .any(|frame| frame["data"]["payload"]["phase"] == json!("queued")),
        "without an opening frame the badge renders with no elapsed time: {rail:?}"
    );
    // …and every frame is addressed to the same rail.
    let channels: std::collections::BTreeSet<&str> = rail
        .iter()
        .map(|frame| frame["channel"].as_str().unwrap_or_default())
        .collect();
    assert_eq!(channels.len(), 1, "one turn, one channel: {channels:?}");

    let frame = rail.last().expect("the terminal frame");
    assert_eq!(
        frame["channel"],
        json!(format!(
            "agent:ws{}.{}.{}",
            tenant.workspace.to_string().to_uppercase(),
            tenant.channel.to_string().to_uppercase(),
            agent.to_string().to_uppercase()
        )),
        "three uppercased segments — the name `centrifugoAgentChannelName` \
         builds and the namespace regex accepts: {frame}"
    );
    assert_eq!(
        (
            frame["data"]["payload"]["phase"].clone(),
            frame["data"]["payload"]["run_status"].clone()
        ),
        (json!("done"), json!("succeeded")),
        "phase done + run_status succeeded — a success that ANNOUNCES it ended: {frame}"
    );
    assert_eq!(
        frame["data"]["payload"]["run_id"],
        json!(run_id.to_string().to_uppercase()),
        "the frame names the run whose badge it clears"
    );
    assert!(
        frame.get("version").is_none(),
        "a status frame claims no place in the channel's seq: {frame}"
    );
    let ledger: i64 = sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE run_id = $1")
        .bind(run_id)
        .fetch_one(&su)
        .await
        .expect("count ledger rows");
    assert_eq!(ledger, 1, "the turn was billed exactly once");

    let actions = audit_actions(&su, tenant.workspace).await;
    assert!(
        actions
            .iter()
            .any(|action| action == "agent.mention.queued"),
        "the enqueue is auditable: {actions:?}"
    );
}

// ---------------------------------------------------------------------------
// 2 — idempotency
// ---------------------------------------------------------------------------

/// **The same utterance never starts two runs**, and there are two independent
/// reasons for it — this test breaks if either is removed.
///
/// 1. `message_client_idem_uniq` makes the retried send a no-op, and the routing
///    is guarded on `!sent.deduped` (Swift's `if didInsert`);
/// 2. `agent_run.idempotency_key = mention:<message>:<agent>` is UNIQUE, so even
///    a second routing pass over the same message inserts nothing.
///
/// A duplicate would not just be an extra row: it is a second provider call and
/// a second answer in the channel for one question.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b52_2_the_same_utterance_never_starts_two_runs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", true).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    let client_msg_id = Uuid::new_v4();
    let first = send_message(&http, &base, &token, &tenant, client_msg_id, "@hermes 안녕").await;
    let retry = send_message(&http, &base, &token, &tenant, client_msg_id, "@hermes 안녕").await;
    assert_eq!(
        first["id"], retry["id"],
        "the retry returned the original message (exactly-once effect)"
    );
    assert_eq!(first["seq"], retry["seq"], "and its original seq");

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 1, "a resent message starts ONE run: {runs:?}");
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert_eq!(jobs.len(), 1, "…and enqueues ONE job: {jobs:?}");

    let queued = audit_actions(&su, tenant.workspace)
        .await
        .into_iter()
        .filter(|action| action == "agent.mention.queued")
        .count();
    assert_eq!(queued, 1, "the audit trail records one enqueue, not two");

    // The worker answers once, which is the property a user can actually see.
    let worker = worker(Arc::new(MockChatProvider::echo())).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "{stats:?}");
    assert_eq!(
        messages_by(&su, &tenant, agent).await.len(),
        1,
        "one question, one answer"
    );

    // A genuinely NEW utterance with the same text is a different question and
    // does start its own run — the key is the message, not the words.
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 안녕",
    )
    .await;
    assert_eq!(
        runs_for(&su, tenant.workspace).await.len(),
        2,
        "a second utterance is not deduplicated by its body"
    );
}

// ---------------------------------------------------------------------------
// 2b — one utterance, several agents (#1113)
// ---------------------------------------------------------------------------

/// **Calling two agents in one sentence starts two runs, one per agent, each
/// under its own idempotency key.**
///
/// The fan-out is `addressed_agents` → the per-agent loop in
/// `routes::agent_mentions`, and until this test the suite only ever asserted on
/// the *singular* shapes: one mention (`b52_1`), the same mention twice
/// (`b52_2`), a human (`b52_3`), a DM (`b13_*`). "One mention, one run" and
/// "two mentions, two runs" are different statements, and a loop that answered
/// only its first match satisfied every assertion the suite had.
///
/// Three properties, each independently revertible:
///
/// 1. **the count** — two named agents, two runs, two jobs. A `break` after the
///    first candidate, or a `.first()` in `addressed_agents`, leaves one;
/// 2. **the key** — `mention:<message>:<agent>` carries the *agent* segment, so
///    the second INSERT is a different row. Drop that segment and the UNIQUE
///    index collapses the pair back into one run while every single-mention test
///    stays green (the key is still unique per message);
/// 3. **the partition** — each job's `partition_key` is its own agent, which is
///    what lets the two turns run at the same time. One shared key would
///    serialize the second agent behind the first for no reason (L4 §3.5).
///
/// The provider is scripted rather than echoing: an echo would put `@luna
/// @oort` back into the channel as an **agent-authored** message, and this test
/// would then be measuring the A2A delegation path instead of the fan-out
/// (`a2a_conformance_pg` owns that one).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b52_5_two_mentions_in_one_utterance_start_two_runs() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let luna = seed_agent(&su, &tenant, "luna", true).await;
    let oort = seed_agent(&su, &tenant, "oort", true).await;
    // A third agent, in the same channel and never named. Without it a routing
    // pass that woke *every* agent in the channel would also produce two runs.
    let bystander = seed_agent(&su, &tenant, "atlas", true).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    let client_msg_id = Uuid::new_v4();
    let sent = send_message(
        &http,
        &base,
        &token,
        &tenant,
        client_msg_id,
        "@luna @oort 배포 상태 같이 봐줘",
    )
    .await;
    let message_id = sent["id"].as_str().expect("the send returns its id");
    let trigger_seq = sent["seq"].as_i64().expect("the send returns its seq");

    // ---- 1. two runs, one per named agent -----------------------------------
    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(
        runs.len(),
        2,
        "one utterance that names two agents is two runs — one loop iteration \
         each, not one run for the first name: {runs:?}"
    );
    let agents: std::collections::BTreeSet<Uuid> = runs.iter().map(|run| run.1).collect();
    assert_eq!(
        agents,
        [luna, oort]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>(),
        "the two runs belong to the two agents that were named: {runs:?}"
    );
    assert!(
        !agents.contains(&bystander),
        "an agent in the channel that nobody named takes no run: {runs:?}"
    );

    for (_, agent, status, input, key) in &runs {
        assert_eq!(status, "queued", "a fresh mention run starts queued");
        assert_eq!(input["surface"], json!("mention"));
        assert_eq!(
            input["addressing"],
            json!("mention"),
            "both runs were addressed the same way — by a typed handle: {input}"
        );
        assert_eq!(
            input["trigger_message_id"],
            json!(message_id.to_uppercase()),
            "both runs answer the SAME utterance: {input}"
        );
        assert_eq!(
            input["agent_member_id"],
            json!(agent.to_string().to_uppercase()),
            "…and each names the agent whose turn it is: {input}"
        );
        assert_eq!(input["depth"], json!(0), "a human trigger is depth 0");
        // ---- 2. the key names the agent, which is what makes them two rows ---
        assert_eq!(
            key.as_deref(),
            Some(
                format!(
                    "mention:{}:{}",
                    message_id.to_uppercase(),
                    agent.to_string().to_uppercase()
                )
                .as_str()
            ),
            "`mention:<message>:<agent>` — without the agent segment the second \
             INSERT collides with the first and one of the two agents silently \
             never answers: {runs:?}"
        );
    }
    let keys: std::collections::BTreeSet<Option<String>> =
        runs.iter().map(|run| run.4.clone()).collect();
    assert_eq!(keys.len(), 2, "two runs, two distinct keys: {keys:?}");

    // ---- 3. two jobs, partitioned per agent ---------------------------------
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert_eq!(jobs.len(), 2, "two runs, two jobs: {jobs:?}");
    let partitions: std::collections::BTreeSet<Option<Uuid>> =
        jobs.iter().map(|job| job.3).collect();
    assert_eq!(
        partitions,
        [Some(luna), Some(oort)]
            .into_iter()
            .collect::<std::collections::BTreeSet<_>>(),
        "each turn is partitioned under its OWN agent, so the two answer in \
         parallel; one shared key would queue oort behind luna: {jobs:?}"
    );
    for (_, status, method, _, payload) in &jobs {
        assert_eq!(status, "pending");
        assert_eq!(method, "publish");
        assert_eq!(payload["trigger_message_seq"], json!(trigger_seq));
    }

    let queued = audit_actions(&su, tenant.workspace)
        .await
        .into_iter()
        .filter(|action| action == "agent.mention.queued")
        .count();
    assert_eq!(
        queued, 2,
        "one enqueue per agent is auditable, not one for the pair"
    );

    // ---- 4. the retry is still idempotent, per agent -------------------------
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        client_msg_id,
        "@luna @oort 배포 상태 같이 봐줘",
    )
    .await;
    assert_eq!(
        runs_for(&su, tenant.workspace).await.len(),
        2,
        "a resent multi-mention is still two runs, not four"
    );

    // ---- 5. and both agents actually answer ---------------------------------
    let provider = Arc::new(MockChatProvider::scripted([(
        "배포 상태",
        "배포는 어제 21시에 끝났습니다.",
    )]));
    let worker = worker(provider).await;
    let stats = worker.drain_once().await.expect("drain");
    assert!(
        stats.answered >= 2,
        "one claim batch carries both turns; a fan-out that produced one job \
         could never reach two answers: {stats:?}"
    );
    for (agent, handle) in [(luna, "luna"), (oort, "oort")] {
        assert_eq!(
            messages_by(&su, &tenant, agent).await.len(),
            1,
            "@{handle} answered exactly once"
        );
    }
    assert!(
        messages_by(&su, &tenant, bystander).await.is_empty(),
        "the agent nobody named stayed out of it"
    );
}

// ---------------------------------------------------------------------------
// 3 — a human mention is not an agent mention
// ---------------------------------------------------------------------------

/// **Mentioning a human raises a badge and starts nothing.**
///
/// The read-state mention ledger (B1.2) and the agent-run routing (B5.2) read the
/// same body and must reach different conclusions. Routing off the read-state
/// recipient list — the obvious "simplification" — would start a run for every
/// human mentioned, so this test exists to make that mistake loud.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b52_3_mentioning_a_human_starts_no_run() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    // An agent exists in the workspace and is in the channel — it simply is not
    // the one mentioned. Without it the test would pass on an empty workspace.
    let agent = seed_agent(&su, &tenant, "hermes", true).await;

    let teammate = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) \
         VALUES ($1, $2, 'human', '동료', 'dongryo')",
    )
    .bind(teammate)
    .bind(tenant.workspace)
    .execute(&su)
    .await
    .expect("seed teammate");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ($1, $2, 'member')",
    )
    .bind(tenant.workspace)
    .bind(teammate)
    .execute(&su)
    .await
    .expect("seed teammate workspace membership");
    join_channel(&su, &tenant, teammate).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    let sent = send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@dongryo 이거 봐줄래?",
    )
    .await;

    assert!(
        runs_for(&su, tenant.workspace).await.is_empty(),
        "a human mention starts no agent run"
    );
    assert!(
        agent_jobs_for(&su, tenant.workspace).await.is_empty(),
        "…and enqueues no agent_job"
    );

    // The human half of the same decision still happened, which is what makes
    // this a *discrimination* test rather than a "mentions are broken" test.
    assert_eq!(
        sent["props"]["mention_member_ids"],
        json!([teammate.to_string().to_uppercase()]),
        "B1.2 still recorded the human mention on the row: {sent}"
    );
    let badge: i32 = sqlx::query_scalar(
        "SELECT mention_count FROM read_state WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(tenant.channel)
    .bind(teammate)
    .fetch_one(&su)
    .await
    .expect("read the teammate's badge");
    assert_eq!(badge, 1, "the teammate was notified");

    // Run a worker pass anyway: the agent must still be silent AFTER one, which
    // is the difference between "nothing was queued" and "something was queued
    // and happened not to run yet". The claim is global, so the assertion is on
    // this workspace's messages rather than on `DrainStats` — another test
    // binary's job is allowed to be in that batch.
    let worker = worker(Arc::new(MockChatProvider::echo())).await;
    worker.drain_once().await.expect("drain");
    assert!(
        messages_by(&su, &tenant, agent).await.is_empty(),
        "the uninvolved agent said nothing"
    );
}

// ---------------------------------------------------------------------------
// 4 — 에이전트 초대 → roster → mentionable
// ---------------------------------------------------------------------------

/// **Create an agent over HTTP, find it in the roster as `kind=agent`, mention
/// it, get a run.**
///
/// This is the invite story end to end, and it also pins the two halves of
/// invariant #5 that are easy to break separately: the `workspace_membership`
/// row (without it the roster's `JOIN` drops the agent and every message stays
/// labelled with a uuid) and `member.kind='agent'` (without it the agent is not a
/// mention candidate at all).
///
/// The channel membership is seeded rather than posted because creation
/// deliberately stops at the workspace identity boundary — Swift's create adds no
/// channels either. B5.2 additionally had no route to post it with; B5.3a serves
/// `POST …/channels/{ch}/members`, and
/// `agent_ops_conformance_pg::b53a_1_a_channel_invite_is_what_makes_an_agent_answer`
/// drives that route instead. This test keeps the seed on purpose, so it stays a
/// proof about **creation → roster → mentionable** and does not start failing for
/// a membership reason.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b52_4_a_created_agent_joins_the_roster_and_becomes_mentionable() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    // ---- create ------------------------------------------------------------
    let response = http
        .post(format!("{base}/v1/workspaces/{}/agents", tenant.workspace))
        .bearer_auth(&token)
        .json(&json!({
            "displayName": "아틀라스",
            "handle": "atlas",
            "model": AGENT_MODEL,
            "baseUrl": "https://gateway.example.com/v1",
            "systemPrompt": "you are atlas",
            "config": {"max_output_tokens": 512},
            "profile": {
                "instructions": "한국어로 간결하게",
                "enabledTools": [],
            }
        }))
        .send()
        .await
        .expect("create agent");
    assert_eq!(response.status(), 201, "creation answers 201");
    let created: Value = response.json().await.expect("create body");
    let agent: Uuid = created["agent"]["id"]
        .as_str()
        .and_then(|id| Uuid::parse_str(id).ok())
        .expect("the created agent's id");
    assert_eq!(created["agent"]["handle"], json!("atlas"));

    // A credential-shaped field is refused even though every other key is valid.
    let refused = http
        .post(format!("{base}/v1/workspaces/{}/agents", tenant.workspace))
        .bearer_auth(&token)
        .json(&json!({
            "displayName": "leaky", "handle": "leaky", "model": AGENT_MODEL,
            "baseUrl": "https://gateway.example.com/v1",
            "config": {"provider": {"api_key": "sk-live-nope"}}
        }))
        .send()
        .await
        .expect("credential-shaped create");
    assert_eq!(
        refused.status(),
        400,
        "ADR-0004: a provider credential must not reach a momo row"
    );

    // ---- roster ------------------------------------------------------------
    let roster: Value = http
        .get(format!("{base}/v1/workspaces/{}/roster", tenant.workspace))
        .bearer_auth(&token)
        .send()
        .await
        .expect("roster")
        .json()
        .await
        .expect("roster body");
    let listed = roster["members"]
        .as_array()
        .expect("members")
        .iter()
        .find(|member| member["id"] == json!(agent.to_string()))
        .unwrap_or_else(|| panic!("the created agent must be in the roster: {roster}"));
    assert_eq!(
        listed["kind"],
        json!("agent"),
        "invariant #5: an agent is a member, listed beside the humans"
    );
    assert_eq!(listed["displayName"], json!("아틀라스"));
    assert_eq!(listed["agentModel"], json!(AGENT_MODEL));
    assert_eq!(
        roster["agentCount"],
        json!(1),
        "the roster counts it as an agent: {roster}"
    );

    // ---- profile read ------------------------------------------------------
    let profile: Value = http
        .get(format!(
            "{base}/v1/workspaces/{}/agents/{agent}/profile",
            tenant.workspace
        ))
        .bearer_auth(&token)
        .send()
        .await
        .expect("profile")
        .json()
        .await
        .expect("profile body");
    assert_eq!(
        profile["profile"]["instructions"],
        json!("한국어로 간결하게")
    );
    assert_eq!(
        profile["profile"]["triggers"]["mention"],
        json!(true),
        "the mention trigger is what makes the next step possible"
    );

    // ---- and now it can be mentioned ---------------------------------------
    join_channel(&su, &tenant, agent).await;
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@atlas 처음 뵙겠습니다",
    )
    .await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(
        runs.len(),
        1,
        "the newly created agent took the run: {runs:?}"
    );
    assert_eq!(runs[0].1, agent);

    let worker = worker(Arc::new(MockChatProvider::echo())).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!(stats.answered, 1, "{stats:?}");
    let replies = messages_by(&su, &tenant, agent).await;
    assert_eq!(
        replies.len(),
        1,
        "an agent invited five seconds ago is already talking"
    );

    let actions = audit_actions(&su, tenant.workspace).await;
    for expected in [
        "agent.created",
        "agent.profile.created",
        "agent.mention.queued",
    ] {
        assert!(
            actions.iter().any(|action| action == expected),
            "{expected} must be auditable: {actions:?}"
        );
    }
}

// ---------------------------------------------------------------------------
// #3147 — where an agent's model comes from
// ---------------------------------------------------------------------------
//
// | test | revert that makes it red |
// |---|---|
// | `m3147_1_the_model_source_is_chosen_at_create_edited_by_the_profile_and_rides_the_job` | drop `model_source` from the create insert, the profile PUT, or the mention job payload |
// | `m3147_2_098_backfills_the_placeholder_as_instance_default_and_everything_else_as_agent` | change the 098 backfill predicate or the column default |

async fn model_source_of_job(su: &PgPool, workspace: Uuid, agent: Uuid) -> Value {
    let jobs = agent_jobs_for(su, workspace).await;
    let job = jobs
        .iter()
        .rev()
        .find(|job| {
            job.4["agent_member_id"].as_str().map(str::to_lowercase) == Some(agent.to_string())
        })
        .unwrap_or_else(|| panic!("a job for {agent}: {jobs:?}"));
    job.4["model_source"].clone()
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn m3147_1_the_model_source_is_chosen_at_create_edited_by_the_profile_and_rides_the_job() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    let create = |handle: &'static str, extra: Value| {
        let mut body = json!({
            "displayName": handle, "handle": handle, "model": "stored-placeholder",
            "baseUrl": "https://gateway.example.com/v1",
            "profile": {"instructions": "", "enabledTools": []},
        });
        body.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        let http = http.clone();
        let url = format!("{base}/v1/workspaces/{}/agents", tenant.workspace);
        let token = token.clone();
        async move {
            let response = http
                .post(url)
                .bearer_auth(token)
                .json(&body)
                .send()
                .await
                .unwrap();
            let status = response.status();
            let value: Value = response.json().await.unwrap_or(Value::Null);
            (status.as_u16(), value)
        }
    };
    let id_of = |value: &Value| Uuid::parse_str(value["agent"]["id"].as_str().unwrap()).unwrap();
    let source_column = |agent: Uuid| {
        let su = su.clone();
        async move {
            sqlx::query_scalar::<_, String>("SELECT model_source FROM agent WHERE member_id = $1")
                .bind(agent)
                .fetch_one(&su)
                .await
                .unwrap()
        }
    };

    // Default: the model is the agent's own choice.
    let (status, own) = create("owna", json!({})).await;
    assert_eq!(status, 201);
    let own = id_of(&own);
    assert_eq!(source_column(own).await, "agent");
    // Opt in to following the instance default.
    let (status, follower) = create("follower", json!({"modelSource": "instance_default"})).await;
    assert_eq!(status, 201);
    let follower = id_of(&follower);
    assert_eq!(source_column(follower).await, "instance_default");
    // Anything outside the vocabulary is refused, not stored.
    let (status, _) = create("bogus", json!({"modelSource": "team"})).await;
    assert_eq!(status, 400);

    join_channel(&su, &tenant, own).await;
    join_channel(&su, &tenant, follower).await;
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@owna @follower 안녕",
    )
    .await;
    assert_eq!(
        model_source_of_job(&su, tenant.workspace, own).await,
        json!("agent")
    );
    assert_eq!(
        model_source_of_job(&su, tenant.workspace, follower).await,
        json!("instance_default"),
        "the follower's job says so — the worker never guesses from the name"
    );

    // Edit through the profile: the follower picks its own model, and the
    // profile read shows it. Omitting the key later leaves it unchanged.
    let put = |agent: Uuid, body: Value| {
        let http = http.clone();
        let url = format!(
            "{base}/v1/workspaces/{}/agents/{agent}/profile",
            tenant.workspace
        );
        let token = token.clone();
        async move {
            let response = http
                .put(url)
                .bearer_auth(token)
                .json(&body)
                .send()
                .await
                .unwrap();
            let status = response.status().as_u16();
            (
                status,
                response.json::<Value>().await.unwrap_or(Value::Null),
            )
        }
    };
    let (status, profile) = put(
        follower,
        json!({"instructions": "", "enabledTools": [], "modelSource": "agent"}),
    )
    .await;
    assert_eq!(status, 200, "{profile}");
    assert_eq!(profile["profile"]["modelSource"], json!("agent"));
    assert_eq!(source_column(follower).await, "agent");
    let (status, profile) = put(follower, json!({"instructions": "x", "enabledTools": []})).await;
    assert_eq!(status, 200);
    assert_eq!(
        profile["profile"]["modelSource"],
        json!("agent"),
        "absent = unchanged"
    );
    let (status, _) = put(
        follower,
        json!({"instructions": "", "enabledTools": [], "modelSource": "nope"}),
    )
    .await;
    assert_eq!(status, 400);
    let (status, profile) = put(
        follower,
        json!({"instructions": "", "enabledTools": [], "modelSource": "instance_default"}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(profile["profile"]["modelSource"], json!("instance_default"));
}

fn scratch_migrations_dir_below_098() -> PathBuf {
    let dir = std::env::temp_dir().join(format!("m3147-mig-{}", Uuid::new_v4()));
    std::fs::create_dir_all(&dir).unwrap();
    for entry in std::fs::read_dir(default_migrations_dir()).unwrap() {
        let path = entry.unwrap().path();
        let name = path.file_name().unwrap().to_string_lossy().to_string();
        if name.ends_with(".sql") && name.as_str() < "098" {
            std::fs::copy(&path, dir.join(&name)).unwrap();
        }
    }
    dir
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn m3147_2_098_backfills_the_placeholder_as_instance_default_and_everything_else_as_agent() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let scratch = format!("m3147_{}", Uuid::new_v4().simple());
    sqlx::query(&format!("CREATE DATABASE {scratch}"))
        .execute(&su)
        .await
        .unwrap();
    let (server, _) = database_url()
        .rsplit_once('/')
        .map(|(a, b)| (a.to_string(), b.to_string()))
        .unwrap();
    let scratch_url = format!("{server}/{scratch}");

    // Everything before 098, then agents exactly as a live instance has them.
    let below = scratch_migrations_dir_below_098();
    run_migrations(&scratch_url, &below, SeedMode::None).expect("apply migrations below 098");
    let pool = PgPoolOptions::new()
        .max_connections(2)
        .connect(&scratch_url)
        .await
        .unwrap();
    let workspace = Uuid::new_v4();
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace)
        .bind(workspace.to_string())
        .execute(&pool)
        .await
        .unwrap();
    let mut expected = Vec::new();
    for (model, want) in [
        ("hermes-agent", "instance_default"),
        ("gpt-5.6-sol", "agent"),
        ("Hermes-Agent", "agent"),
    ] {
        let agent = Uuid::new_v4();
        sqlx::query("INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ($1, $2, 'agent', $3, $3)")
            .bind(agent).bind(workspace).bind(agent.to_string()).execute(&pool).await.unwrap();
        sqlx::query("INSERT INTO agent (member_id, workspace_id, model, base_url) VALUES ($1, $2, $3, 'https://gateway.invalid/v1')")
            .bind(agent).bind(workspace).bind(model).execute(&pool).await.unwrap();
        expected.push((agent, want));
    }
    assert!(
        sqlx::query("SELECT model_source FROM agent LIMIT 1")
            .fetch_one(&pool)
            .await
            .is_err(),
        "the column does not exist before 098"
    );

    run_migrations(&scratch_url, &default_migrations_dir(), SeedMode::None).expect("apply 098");
    for (agent, want) in expected {
        let got: String = sqlx::query_scalar("SELECT model_source FROM agent WHERE member_id = $1")
            .bind(agent)
            .fetch_one(&pool)
            .await
            .unwrap();
        assert_eq!(got, want, "agent {agent}");
    }
    // The vocabulary is closed in the database as well.
    assert!(sqlx::query("UPDATE agent SET model_source = 'team'")
        .execute(&pool)
        .await
        .is_err());
    pool.close().await;
    sqlx::query(&format!("DROP DATABASE {scratch}"))
        .execute(&su)
        .await
        .unwrap();
    let _ = std::fs::remove_dir_all(below);
}

// ---------------------------------------------------------------------------
// B13 — implicit addressing in a 1:1 DM (QA H7)
// ---------------------------------------------------------------------------
//
// | test | revert that makes it red |
// |---|---|
// | `b13_1_a_dm_answers_without_a_mention` | drop the DM rule from `route_agent_mentions_in_tx`, or stop stamping `addressing` |
// | `b13_2_an_agent_never_auto_answers_another_agent_in_a_dm` | relax either half of the author gate (credential or roster) — the agent↔agent loop |
// | `b13_3_a_paused_agent_stays_silent_in_a_dm` | move the DM rule past the `agent.paused` branch |
// | `b13_4_a_mention_inside_the_dm_starts_exactly_one_run` | concatenate the two addressing paths instead of unioning them |
// | `b13_5_a_group_channel_without_a_mention_starts_nothing` | widen the rule past `channel.kind = 'dm'` |

/// Open the caller's DM with `target` through the surface a client uses.
async fn open_dm(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    tenant: &Tenant,
    target: Uuid,
) -> Uuid {
    let response = http
        .post(format!("{base}/v1/workspaces/{}/dms", tenant.workspace))
        .bearer_auth(token)
        .json(&json!({"memberId": target}))
        .send()
        .await
        .expect("open dm");
    assert!(
        response.status() == 200 || response.status() == 201,
        "opening a DM answers 200/201, got {}",
        response.status()
    );
    let body: Value = response.json().await.expect("dm body");
    assert_eq!(body["channel"]["kind"], json!("dm"), "{body}");
    Uuid::parse_str(body["channel"]["id"].as_str().expect("channel id")).expect("channel uuid")
}

/// A DM seeded directly, for the pair `POST /dms` will not open: it needs a
/// human on one end, and the agent↔agent room is the one this batch must prove
/// stays quiet.
async fn seed_dm(su: &PgPool, tenant: &Tenant, first: Uuid, second: Uuid) -> Uuid {
    let channel = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, topic, dm_key, created_by) \
         VALUES ($1, $2, 'dm', NULL, NULL, $3, $4)",
    )
    .bind(channel)
    .bind(tenant.workspace)
    .bind(channel.to_string())
    .bind(first)
    .execute(su)
    .await
    .expect("seed dm channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel)
        .bind(tenant.workspace)
        .execute(su)
        .await
        .expect("seed dm channel_seq");
    for member in [first, second] {
        sqlx::query(
            "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
        )
        .bind(tenant.workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("seed dm membership");
    }
    channel
}

/// Mint an agent bearer for `agent` — the credential an external/BYOA runtime
/// posts with, and the one the author gate has to refuse in a DM.
async fn agent_bearer(su: &PgPool, tenant: &Tenant, agent: Uuid) -> String {
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let token = format!("momo_agent_v1.{}.{secret}", tenant.workspace);
    sqlx::query(
        "INSERT INTO token (workspace_id, kind, actor_member_id, subject_member_id, \
                            token_hash, scopes, label) \
         VALUES ($1, 'agent_bearer', $2, NULL, digest($3::text, 'sha256'), \
                 ARRAY['messages:write'], 'b13-conformance')",
    )
    .bind(tenant.workspace)
    .bind(agent)
    .bind(&token)
    .execute(su)
    .await
    .expect("seed agent bearer");
    token
}

async fn pause_agent(
    http: &reqwest::Client,
    base: &str,
    token: &str,
    tenant: &Tenant,
    agent: Uuid,
) {
    let response = http
        .put(format!(
            "{base}/v1/workspaces/{}/agents/{agent}/pause",
            tenant.workspace
        ))
        .bearer_auth(token)
        .json(&json!({"paused": true}))
        .send()
        .await
        .expect("pause agent");
    assert_eq!(response.status(), 200, "the owner may pause its agent");
}

/// **(a) A human alone with one agent does not have to type a handle.**
///
/// The whole reason for the batch, driven end to end: the DM is opened through
/// `POST /dms`, the message carries no `@`, and one real worker iteration turns
/// the run into an answer in that DM. Goes red if the DM rule leaves
/// `route_agent_mentions_in_tx`.
///
/// It also pins the provenance: `input.addressing = "dm_implicit"` is how an
/// operator tells "nobody typed a mention" from "somebody did", and
/// `input.surface` stays `mention` because the run *is* a mention-shaped run —
/// the worker decodes one payload, not two.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b13_1_a_dm_answers_without_a_mention() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    let dm = open_dm(&http, &base, &token, &tenant, agent).await;

    send_in_channel(
        &http,
        &base,
        &token,
        &tenant,
        dm,
        Uuid::new_v4(),
        "배포 상태 알려줘",
    )
    .await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(
        runs.len(),
        1,
        "a bare utterance in the 1:1 DM addresses the agent: {runs:?}"
    );
    let (run_id, run_agent, status, input, _) = runs[0].clone();
    assert_eq!(run_agent, agent);
    assert_eq!(status, "queued");
    assert_eq!(
        input["addressing"],
        json!("dm_implicit"),
        "the provenance says nobody typed a mention: {input}"
    );
    assert_eq!(
        input["surface"],
        json!("mention"),
        "one run shape, one payload the worker decodes: {input}"
    );
    assert_eq!(input["depth"], json!(0), "a human trigger is depth 0");
    assert!(
        input.get("parent_run_id").is_none(),
        "no parent: this is not a delegation: {input}"
    );

    let worker = worker(Arc::new(MockChatProvider::echo())).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.answered), (1, 1), "{stats:?}");

    let replies = messages_by_in(&su, &tenant, dm, agent).await;
    assert_eq!(
        replies.len(),
        1,
        "the agent answered in the DM: {replies:?}"
    );
    assert_eq!(
        replies[0].2["run_id"],
        json!(run_id.to_string()),
        "the answer carries its run"
    );

    let actions = audit_actions(&su, tenant.workspace).await;
    assert!(
        actions
            .iter()
            .any(|action| action == "agent.mention.queued"),
        "the DM enqueue is auditable under the one mention schema: {actions:?}"
    );
}

/// **(b) An agent never auto-answers another agent in a DM.**
///
/// Two agents alone in a room, each auto-replying to the other, is a loop with
/// no human in it and no end: the A2A gates (G1/G2/G3, `a2a_depth`, the chain
/// budget) guard the *worker's* delegation path, and an HTTP send on an agent
/// bearer never reaches them. This test posts as a real agent bearer into a real
/// agent↔agent DM and asserts **zero** runs — twice:
///
/// * with no mention, which is the DM rule's own refusal (`AuthorIsNotHuman`);
/// * with an explicit `@atlas`, which is the older `a2a_source_run_unavailable`
///   refusal that must survive this batch untouched.
///
/// Goes red the moment either half of the author gate is relaxed.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b13_2_an_agent_never_auto_answers_another_agent_in_a_dm() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let hermes = seed_agent(&su, &tenant, "hermes", false).await;
    let atlas = seed_agent(&su, &tenant, "atlas", false).await;
    let dm = seed_dm(&su, &tenant, hermes, atlas).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let bearer = agent_bearer(&su, &tenant, hermes).await;

    // 1. no mention — the DM rule must not fire for an agent author.
    send_in_channel(
        &http,
        &base,
        &bearer,
        &tenant,
        dm,
        Uuid::new_v4(),
        "네 알겠습니다",
    )
    .await;
    let runs = runs_for(&su, tenant.workspace).await;
    assert!(
        runs.is_empty(),
        "an agent's utterance in an agent↔agent DM starts NOTHING — this is the \
         infinite-loop gate: {runs:?}"
    );

    // 2. an explicit mention — the pre-existing fail-closed refusal still holds.
    send_in_channel(
        &http,
        &base,
        &bearer,
        &tenant,
        dm,
        Uuid::new_v4(),
        "@atlas 이어서 해줘",
    )
    .await;
    let runs = runs_for(&su, tenant.workspace).await;
    assert!(
        runs.is_empty(),
        "an agent-authored mention has no source run to inherit depth from, so it \
         is still skipped: {runs:?}"
    );
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert!(jobs.is_empty(), "no run, no job: {jobs:?}");

    let actions = audit_actions(&su, tenant.workspace).await;
    assert!(
        actions
            .iter()
            .any(|action| action == "agent.mention.skipped"),
        "the refusal is audited rather than silent: {actions:?}"
    );
    assert!(
        !actions
            .iter()
            .any(|action| action == "agent.mention.queued"),
        "nothing was queued: {actions:?}"
    );
}

/// **(c) A paused agent stays silent in a DM too.**
///
/// The DM rule adds an addressee; it does not move the `agent.paused` branch it
/// then walks into. Goes red if the rule is applied after eligibility instead of
/// before it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b13_3_a_paused_agent_stays_silent_in_a_dm() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    let dm = open_dm(&http, &base, &token, &tenant, agent).await;
    pause_agent(&http, &base, &token, &tenant, agent).await;

    send_in_channel(
        &http,
        &base,
        &token,
        &tenant,
        dm,
        Uuid::new_v4(),
        "지금 되나요",
    )
    .await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert!(runs.is_empty(), "a paused agent takes no run: {runs:?}");
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert!(jobs.is_empty(), "…and no job: {jobs:?}");

    // The existing paused path is kept whole: the person still learns why.
    let lines = messages_by_in(&su, &tenant, dm, agent).await;
    assert_eq!(lines.len(), 1, "the pause is explained once: {lines:?}");
    assert_eq!(lines[0].2["kind"], json!("agent_paused"), "{:?}", lines[0]);

    let actions = audit_actions(&su, tenant.workspace).await;
    assert!(
        actions
            .iter()
            .any(|action| action == "agent.mention.paused"),
        "{actions:?}"
    );
}

/// **(d) A mention *inside* the DM is still exactly one run.**
///
/// Both addressing rules match the same agent at once; a concatenation would
/// enqueue two jobs before `mention:<message>:<agent>` collapsed them at the
/// INSERT — having already spent a second context-window read and a second audit
/// row. The label is the mention's, because that is what the human did.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b13_4_a_mention_inside_the_dm_starts_exactly_one_run() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    let dm = open_dm(&http, &base, &token, &tenant, agent).await;

    send_in_channel(
        &http,
        &base,
        &token,
        &tenant,
        dm,
        Uuid::new_v4(),
        "@hermes 배포 상태 알려줘",
    )
    .await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(
        runs.len(),
        1,
        "the mention path and the DM path are a UNION, not a sum: {runs:?}"
    );
    assert_eq!(
        runs[0].3["addressing"],
        json!("mention"),
        "the human typed the handle, so that is what is recorded: {:?}",
        runs[0].3
    );
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert_eq!(jobs.len(), 1, "one run, one job: {jobs:?}");

    let queued = audit_actions(&su, tenant.workspace)
        .await
        .into_iter()
        .filter(|action| action == "agent.mention.queued")
        .count();
    assert_eq!(queued, 1, "one utterance, one queued audit row");
}

/// **(e) The group-channel regression.**
///
/// Without a mention, a message in a channel an agent merely belongs to must
/// still start nothing — otherwise every message in every shared channel becomes
/// a provider call. Goes red if the rule is widened past `channel.kind = 'dm'`.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn b13_5_a_group_channel_without_a_mention_starts_nothing() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", true).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;

    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "오늘 배포 언제 하죠",
    )
    .await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert!(
        runs.is_empty(),
        "a public channel still requires an explicit mention: {runs:?}"
    );
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert!(jobs.is_empty(), "{jobs:?}");

    // …and the same agent in the same workspace still answers when it IS named,
    // so the assertion above is about the rule and not about a broken fixture.
    send_message(
        &http,
        &base,
        &token,
        &tenant,
        Uuid::new_v4(),
        "@hermes 오늘 배포 언제 하죠",
    )
    .await;
    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 1, "the mention path is untouched: {runs:?}");
    assert_eq!(runs[0].1, agent);
    assert_eq!(runs[0].3["addressing"], json!("mention"));
}

// ---------------------------------------------------------------------------
// #4017 — 「ㅎㅇ」 then 「반가」 in a 1:1 DM is one turn, not two
// ---------------------------------------------------------------------------

async fn audit_count(su: &PgPool, workspace: Uuid, action: &str) -> usize {
    audit_actions(su, workspace)
        .await
        .into_iter()
        .filter(|candidate| candidate == action)
        .count()
}

/// **A second bare DM message before pickup joins the waiting turn.**
///
/// Two quick bubbles are one utterance to the person. While the DM rule's turn
/// is still unclaimed, the second message must start no run and no job, write
/// one `agent.dm.coalesced` audit row, and ride in the waiting job's
/// `recent_messages` — so the single answer reads both. Once a consumer has
/// claimed the turn, the next message gets a turn of its own.
///
/// Goes red if the coalesce is removed (two runs), if it stops refreshing the
/// job snapshot (the second message is missing from `recent_messages`), or if
/// it ignores the claim (a message sent mid-turn is swallowed).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn s4017_1_a_second_dm_message_before_pickup_joins_the_waiting_turn() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    let dm = open_dm(&http, &base, &token, &tenant, agent).await;

    send_in_channel(&http, &base, &token, &tenant, dm, Uuid::new_v4(), "ㅎㅇ").await;
    send_in_channel(&http, &base, &token, &tenant, dm, Uuid::new_v4(), "반가").await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 1, "two bubbles, one turn: {runs:?}");
    assert_eq!(runs[0].3["addressing"], json!("dm_implicit"));
    let jobs = agent_jobs_for(&su, tenant.workspace).await;
    assert_eq!(jobs.len(), 1, "one run, one job: {jobs:?}");
    let recent = jobs[0].4["recent_messages"].to_string();
    assert!(
        recent.contains("ㅎㅇ") && recent.contains("반가"),
        "the waiting job reads both messages: {recent}"
    );
    assert_eq!(
        audit_count(&su, tenant.workspace, "agent.dm.coalesced").await,
        1,
        "the fold is auditable"
    );
    assert_eq!(
        audit_count(&su, tenant.workspace, "agent.mention.queued").await,
        1,
        "only the first message queued a turn"
    );

    // The turn is claimed and answered once…
    let worker = worker(Arc::new(MockChatProvider::echo())).await;
    let stats = worker.drain_once().await.expect("drain");
    assert_eq!((stats.claimed, stats.answered), (1, 1), "{stats:?}");
    assert_eq!(messages_by_in(&su, &tenant, dm, agent).await.len(), 1);

    // …and a message after the pickup is a new turn, not swallowed.
    send_in_channel(&http, &base, &token, &tenant, dm, Uuid::new_v4(), "또 있어").await;
    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 2, "after pickup a new turn starts: {runs:?}");
}

/// A claimed (leased) turn is underway: the next DM message must not be folded
/// into a job nobody will re-read. Separate from the test above because here
/// the claim is a gateway-style lease on a still-`pending` row — the shape a
/// hosted runtime leaves.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn s4017_2_a_leased_dm_turn_is_not_folded_into() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    let dm = open_dm(&http, &base, &token, &tenant, agent).await;

    send_in_channel(&http, &base, &token, &tenant, dm, Uuid::new_v4(), "ㅎㅇ").await;
    sqlx::query(
        "UPDATE outbox SET lease_owner = gen_random_uuid(), lease_acquired_at = now(), \
                lease_expires_at = now() + interval '5 minutes' \
          WHERE workspace_id = $1 AND kind = 'agent_job'",
    )
    .bind(tenant.workspace)
    .execute(&su)
    .await
    .expect("lease the job");
    send_in_channel(&http, &base, &token, &tenant, dm, Uuid::new_v4(), "반가").await;

    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 2, "a leased turn is underway: {runs:?}");
    assert_eq!(
        audit_count(&su, tenant.workspace, "agent.dm.coalesced").await,
        0
    );
}

/// An explicit `@mention` inside the DM is its own turn — it may carry routing
/// the queued turn never had — and a group DM or channel still needs a mention.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + bootstrap_roles.sql"]
async fn s4017_3_a_mention_is_never_folded_and_a_group_dm_needs_one() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    settle_residual_worker_jobs(&su).await;
    let app_pool = role_pool("momo_app", &momo_app_password()).await;
    let tenant = seed_tenant(&su, &app_pool).await;
    let agent = seed_agent(&su, &tenant, "hermes", false).await;
    let other = seed_agent(&su, &tenant, "atlas", false).await;

    let base = start_server(app_pool).await;
    let http = reqwest::Client::new();
    let token = login(&http, &base, &tenant).await;
    let dm = open_dm(&http, &base, &token, &tenant, agent).await;

    send_in_channel(&http, &base, &token, &tenant, dm, Uuid::new_v4(), "ㅎㅇ").await;
    send_in_channel(
        &http,
        &base,
        &token,
        &tenant,
        dm,
        Uuid::new_v4(),
        "@hermes 반가",
    )
    .await;
    let runs = runs_for(&su, tenant.workspace).await;
    assert_eq!(runs.len(), 2, "a named call keeps its own turn: {runs:?}");
    assert_eq!(runs[1].3["addressing"], json!("mention"));

    // A group DM (three members) starts nothing without a mention.
    let group = seed_dm(&su, &tenant, tenant.human, agent).await;
    join_channel_to(&su, &tenant, group, other).await;
    send_in_channel(
        &http,
        &base,
        &token,
        &tenant,
        group,
        Uuid::new_v4(),
        "다들 안녕",
    )
    .await;
    assert_eq!(
        runs_for(&su, tenant.workspace).await.len(),
        2,
        "a group DM still needs a mention"
    );
}

async fn join_channel_to(su: &PgPool, tenant: &Tenant, channel: Uuid, member: Uuid) {
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(tenant.workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("join channel");
}

#[path = "cases/dm_agent_admission.rs"]
mod dm_agent_admission;

#[path = "cases/awaiting_approval_rail.rs"]
mod awaiting_approval_rail;
