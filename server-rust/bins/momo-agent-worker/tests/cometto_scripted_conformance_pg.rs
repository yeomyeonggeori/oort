//! #6773 — Cometto's 「정해진 말」 against a real Postgres: a sleeping default identity speaks
//! from the closed list, in its own name, with the mark, and calls no model.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@localhost:<port>/momo \
//!   cargo test -p momo-agent-worker --test momo_agent_worker_integration cometto_scripted_conformance_pg:: \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! The provider is a counting script: 「model calls 0」 is the number of requests it saw, not the
//! fact that it is a fake. The default identity is seated the way the seating (#6772) leaves it: the
//! team AI switched on by the shipped function, given the handle `cometto` and the name 「코메토」,
//! and named by the server-written key `team_ai::SETTINGS_DEFAULT_IDENTITY_KEY`. Only the key
//! decides (`cometto_scripted::is_default_identity_in_tx` → `cometto_persona`'s settings-key rule);
//! the handle and the name are seated too so the other tests read like a real workspace.
//!
//! | test | acceptance | revert that makes it red |
//! |---|---|---|
//! | `a_keyless_workspace_greets_twice_answers_three_threads_and_calls_no_model` | 2 · 3 · 4 · 8 · 11 | drop the welcome or call branch (`is_default_identity_in_tx` → false), or the mark in `scripted_props` |
//! | `the_same_person_in_the_same_thread_is_answered_once_per_ten_minutes` | 5 | `SCRIPTED_THROTTLE_SECONDS` = 0, drop the person or the thread from the key |
//! | `doors_follow_the_callers_role_and_the_sentence_does_not` | 6 | drop `open_to` (every door for everyone) |
//! | `an_unreachable_ai_is_a4_and_no_other_model_answers` | 7 | pass `None` from `settle_default_ai_unresolved` |
//! | `a_stored_key_that_cannot_be_opened_is_a4_and_a_wrong_master_key_reads_as_no_ai` | 7 | answer `VAULT_CLOSED_SOURCE` with A3 in `sleeping_line_for_source` |
//! | `other_agents_and_agent_authors_get_no_cometto_line` | 9 · 10 | drop the person check in `settle_scripted_turn_in_tx` (the agent-author half), or widen `is_default_identity_in_tx` to every team AI (the old-helper half). The 「another agent called」 half rests on the send route queuing a job for the called agent only — it is a regression check, not a guard of this change |
//! | `a_model_answer_carries_no_mark` | 4 (model side) | put the mark on a model answer |
//! | `a_team_ai_that_only_holds_the_handle_does_not_speak_from_the_list` | KM-V1 (#6772) | judge the default identity by the handle `cometto` instead of the settings keys, or by the team AI key alone |
//! | `a_renamed_default_identity_still_speaks_from_the_list` | KM-V1 (#6772) | judge the default identity by the handle `cometto` instead of the settings keys |
use std::collections::VecDeque;
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use chrono::{Duration as ChronoDuration, Utc};
use momo_agent::{
    create_agent_run_in_tx, resolve_welcome_target_in_tx, welcome_job_payload, NewAgentRun,
    RunTrigger, WelcomeKind, MENTION_JOB_METHOD_WORKER, PROVIDER_REQUIRED_BODY,
};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint, ProviderError,
};
use momo_agent_worker::{AgentWorker, DrainStats, ScriptedClock, WorkerConfig};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{
    redacted_endpoint_label, replace_chain, seal_bearer, upsert_default_ai, upsert_link,
    DefaultAiRole,
};
use momo_test_support::{
    database_url, ensure_schema_and_roles, momo_app_pool, momo_worker_pool, superuser_pool,
};
use momo_workspace_actions::cometto_scripted::{
    scripted_body, ScriptedLine, SlotValues, COMETTO_SCRIPTED_SOURCE, SCRIPTED_SKIPPED_ACTION,
    SCRIPTED_THROTTLED_ACTION, SLOT_VALUE_MAX_CHARS,
};
use momo_workspace_actions::team_ai::{
    self, DEFAULT_IDENTITY_HANDLE, SETTINGS_DEFAULT_IDENTITY_KEY, SETTINGS_MEMBER_KEY,
};
use serde_json::{json, Value};
use uuid::Uuid;

const MASTER_KEY: &str = "conformance-6773-master";
const HEAD_URL: &str = "https://team-gw.example/v1";
const HEAD_BEARER: &str = "sk-head-6773-a1b2c3";
const HOP_URL: &str = "https://hop-gw.example/v1";
const HOP_BEARER: &str = "sk-hop-6773-d4e5f6";

// --- harness -----------------------------------------------------------------

async fn reset_instance(su: &PgPool) {
    // The read-failure test takes the worker's read of the team link away for a while; whatever
    // happened to it, every test starts with the read in place.
    sqlx::query("GRANT SELECT ON provider_link TO momo_worker")
        .execute(su)
        .await
        .expect("worker reads provider_link");
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep residual agent_jobs");
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty instance table");
    }
}

struct Tenant {
    workspace_id: Uuid,
    owner_id: Uuid,
    admin_id: Uuid,
    member_id: Uuid,
    guest_id: Uuid,
    /// The default identity.
    agent_id: Uuid,
    channel_id: Uuid,
}

async fn insert_member(
    su: &PgPool,
    workspace: Uuid,
    id: Uuid,
    display: &str,
    role: &str,
    created_offset_secs: i64,
) {
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle, created_at) \
         VALUES ($1, $2, 'human', 'active', $3, $4, now() + make_interval(secs => $5))",
    )
    .bind(id)
    .bind(workspace)
    .bind(display)
    .bind(format!("h{}", &id.simple().to_string()[..8]))
    .bind(created_offset_secs as f64)
    .execute(su)
    .await
    .expect("member");
    sqlx::query(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) \
         VALUES ($1, $2, $3::membership_role)",
    )
    .bind(workspace)
    .bind(id)
    .bind(role)
    .execute(su)
    .await
    .expect("workspace_membership");
}

async fn join(su: &PgPool, workspace: Uuid, channel: Uuid, member: Uuid) {
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(workspace)
        .bind(channel)
        .bind(member)
        .execute(su)
        .await
        .expect("membership");
}

/// A workspace with an owner, an admin, a plain member, a guest, and the team AI switched on by the
/// shipped function — then seated as the default identity when `seat_default` (handle `cometto`,
/// name 「코메토」, and the server-written default-identity key naming it).
/// One public **default** channel (found by its mark, as the welcome finds it) with everyone in it.
async fn seed(su: &PgPool, pool: &PgPool, seat_default: bool) -> Tenant {
    let workspace_id = Uuid::new_v4();
    let (owner_id, admin_id, member_id, guest_id) = (
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
        Uuid::new_v4(),
    );
    sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
        .bind(workspace_id)
        .bind(workspace_id.to_string())
        .execute(su)
        .await
        .expect("workspace");
    insert_member(su, workspace_id, owner_id, "첫주인", "owner", 0).await;
    insert_member(su, workspace_id, admin_id, "관리자", "admin", 1).await;
    insert_member(su, workspace_id, member_id, "민수", "member", 2).await;
    insert_member(su, workspace_id, guest_id, "손님", "guest", 3).await;
    let agent_id = with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move { team_ai::enable_in_tx(conn, workspace_id, owner_id).await })
    })
    .await
    .expect("enable the team AI");
    if seat_default {
        sqlx::query(
            "UPDATE member SET handle = $3, display_name = '코메토' \
              WHERE workspace_id = $1 AND id = $2",
        )
        .bind(workspace_id)
        .bind(agent_id)
        .bind(DEFAULT_IDENTITY_HANDLE)
        .execute(su)
        .await
        .expect("seat the default identity");
        sqlx::query(
            "UPDATE workspace SET settings = settings || jsonb_build_object($2::text, $3::text) \
              WHERE id = $1",
        )
        .bind(workspace_id)
        .bind(SETTINGS_DEFAULT_IDENTITY_KEY)
        .bind(agent_id.to_string())
        .execute(su)
        .await
        .expect("the server-written default-identity key");
    }
    let channel_id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel (id, workspace_id, kind, name, browse_listed, is_default) \
         VALUES ($1, $2, 'public', $3, true, true)",
    )
    .bind(channel_id)
    .bind(workspace_id)
    .bind(format!("c6773-{}", &channel_id.simple().to_string()[..8]))
    .execute(su)
    .await
    .expect("channel");
    sqlx::query("INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)")
        .bind(channel_id)
        .bind(workspace_id)
        .execute(su)
        .await
        .expect("channel_seq");
    for member in [owner_id, admin_id, member_id, guest_id, agent_id] {
        join(su, workspace_id, channel_id, member).await;
    }
    Tenant {
        workspace_id,
        owner_id,
        admin_id,
        member_id,
        guest_id,
        agent_id,
        channel_id,
    }
}

/// The welcome job for `member`, built the way the server builds it: the shipped resolver picks the
/// speaker (it must be the team AI in the default channel) and the shipped payload builder writes it.
async fn welcome(pool: &PgPool, t: &Tenant, member: Uuid) {
    enqueue_welcome(pool, t, member, true).await;
}

async fn enqueue_welcome(pool: &PgPool, t: &Tenant, member: Uuid, audited: bool) {
    let (workspace_id, agent) = (t.workspace_id, t.agent_id);
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let target =
                resolve_welcome_target_in_tx(conn, workspace_id, false, None, member, false, false)
                    .await?
                    .expect("the welcome has a speaker");
            assert_eq!(target.agent_member_id, agent, "the team AI is the speaker");
            let payload = welcome_job_payload(
                workspace_id,
                member,
                &target,
                WelcomeKind::Opener,
                MENTION_JOB_METHOD_WORKER,
                Utc::now().timestamp_millis(),
                None,
            );
            let job = emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                MENTION_JOB_METHOD_WORKER,
                &payload,
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            if !audited {
                return Ok(());
            }
            // Same independent server record as routes/welcome.rs, in the enqueue transaction.
            momo_db::audit::write_audit(
                conn,
                &momo_db::audit::AuditEntry::new(workspace_id, momo_agent::WELCOME_AUDIT_QUEUED)
                    .by(member)
                    .about(agent)
                    .with_schema(
                        momo_agent::WELCOME_AUDIT_SCHEMA,
                        json!({
                            "kind": "opener", "channel_id": target.channel_id,
                            "agent_member_id": agent, "job_outbox_id": job,
                        }),
                    ),
            )
            .await?;
            Ok(())
        })
    })
    .await
    .expect("enqueue welcome");
}

/// A person's plain message at the channel's top level — a thread root to call inside.
async fn post_root(pool: &PgPool, t: &Tenant, author: Uuid, text: &str) -> Uuid {
    let (workspace_id, channel_id) = (t.workspace_id, t.channel_id);
    let text = text.to_string();
    with_tenant_tx(pool, workspace_id, move |conn| {
        let text = text.clone();
        Box::pin(async move {
            Ok(send_message_in_tx(
                conn,
                workspace_id,
                NewMessage::text(channel_id, author, text),
            )
            .await?
            .message
            .id)
        })
    })
    .await
    .expect("post root")
}

/// A mention of `agent` by `author`, as the send route freezes it — at the top level, or inside
/// the thread `root`. Returns (trigger message, run).
async fn mention(
    pool: &PgPool,
    t: &Tenant,
    agent: Uuid,
    author: Uuid,
    root: Option<Uuid>,
) -> (Uuid, Uuid) {
    let (workspace_id, channel_id) = (t.workspace_id, t.channel_id);
    with_tenant_tx(pool, workspace_id, move |conn| {
        Box::pin(async move {
            let text = "@cometto 이거 좀 봐 줄래?".to_string();
            let sent = send_message_in_tx(
                conn,
                workspace_id,
                NewMessage {
                    root_id: root,
                    ..NewMessage::text(channel_id, author, text.clone())
                },
            )
            .await?;
            let created = create_agent_run_in_tx(
                conn,
                workspace_id,
                NewAgentRun {
                    channel_id,
                    trigger: RunTrigger::Mention {
                        message_id: sent.message.id,
                        agent_member_id: agent,
                    },
                    parent_run_id: None,
                    max_steps: 50,
                    depth: 0,
                    input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention",
                                  "prompt": text, "depth": 0}),
                },
            )
            .await?;
            emit_outbox(
                &mut *conn,
                workspace_id,
                OutboxKind::AgentJob,
                "publish",
                &json!({
                    "run_id": created.id,
                    "workspace_id": workspace_id,
                    "channel_id": channel_id,
                    "agent_member_id": agent,
                    "author_member_id": author,
                    "trigger_message_id": sent.message.id,
                    "trigger_message_seq": sent.message.seq,
                    "model": "team-ai-default",
                    "model_source": "instance_default",
                    "prompt": text,
                    "recent_messages": [],
                    "enabled_tools": ["workspace_action_propose"],
                    "max_output_tokens": 256,
                    "depth": 0,
                    "delivery": "worker",
                    "created_from": "server.message_send.agent_mention.v0",
                }),
                Some(agent),
            )
            .await
            .map_err(momo_db::DbError::from)?;
            Ok((sent.message.id, created.id))
        })
    })
    .await
    .expect("enqueue mention")
}

/// Answers from a queue and **counts every request** — the measure of 「model calls 0」.
struct Script {
    replies: Mutex<VecDeque<ChatCompletion>>,
    seen: Mutex<Vec<ChatRequest>>,
}

impl Script {
    fn new(replies: Vec<ChatCompletion>) -> Arc<Script> {
        Arc::new(Script {
            replies: Mutex::new(replies.into()),
            seen: Mutex::new(Vec::new()),
        })
    }
    fn calls(&self) -> usize {
        self.seen.lock().unwrap().len()
    }
}

#[async_trait]
impl ChatProvider for Script {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        self.seen.lock().unwrap().push(request.clone());
        Ok(self
            .replies
            .lock()
            .unwrap()
            .pop_front()
            .unwrap_or_else(|| text("기본 답이에요.")))
    }
}

fn text(body: &str) -> ChatCompletion {
    ChatCompletion {
        text: body.to_string(),
        usage: Some(ChatUsage {
            prompt_tokens: 100,
            completion_tokens: 20,
            cached_tokens: 0,
            reasoning_tokens: 0,
        }),
        tool_calls: Vec::new(),
        web_search_requests: 0,
    }
}

/// A clock the test moves: the wall clock plus an offset.
#[derive(Clone)]
struct TestClock(Arc<Mutex<ChronoDuration>>);

impl TestClock {
    fn new() -> TestClock {
        TestClock(Arc::new(Mutex::new(ChronoDuration::zero())))
    }
    fn set_minutes(&self, minutes: i64) {
        *self.0.lock().unwrap() = ChronoDuration::minutes(minutes);
    }
    fn seam(&self) -> ScriptedClock {
        let offset = self.0.clone();
        Arc::new(move || Utc::now() + *offset.lock().unwrap())
    }
}

async fn worker_with(provider: Arc<dyn ChatProvider>, clock: &TestClock) -> AgentWorker {
    worker_keyed(provider, clock, MASTER_KEY).await
}

async fn worker_keyed(
    provider: Arc<dyn ChatProvider>,
    clock: &TestClock,
    master_key: &str,
) -> AgentWorker {
    let mut config = WorkerConfig::for_target(database_url());
    config.claim_batch_size = 10;
    config.provider_link_master_key = Some(master_key.to_string());
    AgentWorker::new(momo_worker_pool().await, provider, config).with_scripted_clock(clock.seam())
}

async fn drain(worker: &AgentWorker) -> DrainStats {
    let mut total = DrainStats::default();
    for _ in 0..8 {
        let stats = worker.drain_once().await.expect("drain");
        total.claimed += stats.claimed;
        if stats.claimed == 0 {
            break;
        }
    }
    total
}

/// One message as the tests read it back.
#[derive(Debug)]
struct Line {
    id: Uuid,
    kind: String,
    body: Option<String>,
    props: Value,
    root_id: Option<Uuid>,
    seq: i64,
}

/// A `message` row as `messages_by` selects it.
type LineRow = (Uuid, String, Option<String>, Value, Option<Uuid>, i64);

async fn messages_by(su: &PgPool, workspace: Uuid, author: Uuid) -> Vec<Line> {
    let rows: Vec<LineRow> = sqlx::query_as(
        "SELECT id, type::text, body, props, root_id, seq FROM message \
          WHERE workspace_id = $1 AND author_member_id = $2 ORDER BY created_at, seq",
    )
    .bind(workspace)
    .bind(author)
    .fetch_all(su)
    .await
    .unwrap();
    rows.into_iter()
        .map(|(id, kind, body, props, root_id, seq)| Line {
            id,
            kind,
            body,
            props,
            root_id,
            seq,
        })
        .collect()
}

fn is_marked(line: &Line) -> bool {
    line.props["source"] == json!(COMETTO_SCRIPTED_SOURCE) && line.props["scripted"].is_object()
}

fn door_kinds(line: &Line) -> Vec<String> {
    line.props["scripted"]["doors"]
        .as_array()
        .map(|doors| {
            doors
                .iter()
                .filter_map(|door| door["kind"].as_str().map(str::to_string))
                .collect()
        })
        .unwrap_or_default()
}

async fn ledger_rows(su: &PgPool, workspace: Uuid) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM usage_ledger WHERE workspace_id = $1")
        .bind(workspace)
        .fetch_one(su)
        .await
        .unwrap()
}

async fn audit_count(su: &PgPool, workspace: Uuid, action: &str) -> i64 {
    sqlx::query_scalar("SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = $2")
        .bind(workspace)
        .bind(action)
        .fetch_one(su)
        .await
        .unwrap()
}

/// Every `agent.status` frame this agent's runs published, by phase.
async fn status_phases(su: &PgPool, workspace: Uuid, agent: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT payload->'data'->'payload'->>'phase' FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->>'type' = 'agent.status' \
            AND upper(payload->'data'->'payload'->>'agent_member_id') = upper($2::text) \
          ORDER BY id",
    )
    .bind(workspace)
    .bind(agent.to_string())
    .fetch_all(su)
    .await
    .unwrap()
}

async fn broadcasts_of(su: &PgPool, workspace: Uuid, message: Uuid) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM outbox \
          WHERE workspace_id = $1 AND kind = 'broadcast' \
            AND payload->'data'->'payload'->>'id' = $2::text",
    )
    .bind(workspace)
    .bind(message.to_string())
    .fetch_one(su)
    .await
    .unwrap()
}

/// Messages by `author` as the RLS-bound app role sees them inside `scope`'s tenant transaction.
async fn visible_to_app(app: &PgPool, scope: Uuid, author: Uuid) -> i64 {
    with_tenant_tx(app, scope, move |conn| {
        Box::pin(async move {
            let count: i64 =
                sqlx::query_scalar("SELECT count(*) FROM message WHERE author_member_id = $1")
                    .bind(author)
                    .fetch_one(&mut *conn)
                    .await?;
            Ok(count)
        })
    })
    .await
    .expect("app-role read")
}

async fn run_state(su: &PgPool, run_id: Uuid) -> (String, Value) {
    let row: (String, Option<Value>) =
        sqlx::query_as("SELECT status::text, error FROM agent_run WHERE id = $1")
            .bind(run_id)
            .fetch_one(su)
            .await
            .unwrap();
    (row.0, row.1.unwrap_or(Value::Null))
}

// --- behaviour ---------------------------------------------------------------

/// Acceptance 2 · 3 · 4 · 8 · 11 — no team key: the first owner arrives, one person joins by
/// invitation, the default identity is called in three different threads. Five scripted messages
/// (A1 · A2 · A3 × 3) in its own name, every one marked, the provider asked **0** times, the ledger
/// **0** rows, no thinking or streaming frame; each through the one write path, and invisible from
/// another workspace's scope.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_keyless_workspace_greets_twice_answers_three_threads_and_calls_no_model() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    welcome(&pool, &t, t.member_id).await;
    drain(&w).await;
    // Three calls, each inside its own thread (so "three answers" holds whatever the window keys on).
    let mut roots = Vec::new();
    let mut triggers = Vec::new();
    for i in 0..3 {
        let root = post_root(&pool, &t, t.owner_id, &format!("스레드 {i}")).await;
        roots.push(root);
        triggers.push(mention(&pool, &t, t.agent_id, t.member_id, Some(root)).await);
        drain(&w).await;
    }

    assert_eq!(
        script.calls(),
        0,
        "no team key → no model call, on any path"
    );
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 0, "no usage row");

    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    let numbers: Vec<&str> = lines
        .iter()
        .map(|line| line.props["scripted"]["line"].as_str().unwrap_or("-"))
        .collect();
    assert_eq!(numbers, vec!["A1", "A2", "A3", "A3", "A3"], "{lines:#?}");
    // The mark on every one of them (N of N), each the agent's own text line — never a system line.
    assert_eq!(
        lines.iter().filter(|line| is_marked(line)).count(),
        lines.len()
    );
    for line in &lines {
        assert_eq!(line.kind, "text", "{line:?}");
        let key = line.props["scripted"]["key"].as_str().unwrap();
        let scripted = ScriptedLine::from_key(key).expect("a key from the list");
        let params = &line.props["scripted"]["params"];
        let slots = SlotValues::new(params["self"].as_str(), params["name"].as_str(), None);
        assert_eq!(
            line.body.as_deref(),
            Some(scripted_body(scripted, &slots).as_str()),
            "the body is the list's sentence"
        );
        assert_eq!(
            broadcasts_of(&su, t.workspace_id, line.id).await,
            1,
            "the one write path"
        );
    }
    // A2 carries the person's name as a place value, apart from the key; both greetings carry the
    // default identity's own name.
    assert_eq!(lines[1].props["scripted"]["params"]["name"], json!("민수"));
    assert!(lines[1].body.as_deref().unwrap().starts_with("민수 님,"));
    for line in &lines[..2] {
        assert_eq!(line.props["scripted"]["params"]["self"], json!("코메토"));
    }
    // Doors: the first owner may attach the AI; a plain member cannot invite but may attach (the
    // screen shows them their own road) or use a personal agent.
    assert_eq!(door_kinds(&lines[0]), vec!["attach_ai"]);
    assert!(door_kinds(&lines[1]).is_empty());
    for line in &lines[2..] {
        assert_eq!(door_kinds(line), vec!["attach_ai", "local_agent"]);
    }
    // Three threads, three answers — each in the thread it was called in.
    for ((line, root), (trigger, run)) in lines[2..].iter().zip(&roots).zip(&triggers) {
        assert_eq!(line.root_id, Some(*root));
        assert_eq!(line.props["trigger_message_id"], json!(trigger));
        let (status, error) = run_state(&su, *run).await;
        assert_eq!(status, "failed");
        assert_eq!(error["code"], "provider_required");
    }
    // The welcome greetings do not consume the opener marker.
    for line in &lines[..2] {
        assert_eq!(line.props["welcome_kind"], json!("provider-required"));
    }
    // No pretending to think: the only rail frames are the three call runs' endings (the reader is
    // not empty, so the absence below is measured), no thinking or streaming frame, no stream.
    let phases = status_phases(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(
        phases.len(),
        3,
        "one terminal frame per call run: {phases:?}"
    );
    assert!(
        !phases
            .iter()
            .any(|phase| phase == "thinking" || phase == "streaming" || phase == "queued"),
        "{phases:?}"
    );
    assert!(lines.iter().all(|line| line.props.get("stream").is_none()));
    // channel_seq moved with the messages (one transaction each).
    let last_seq: i64 =
        sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
            .bind(t.channel_id)
            .fetch_one(&su)
            .await
            .unwrap();
    let max_seq: i64 = sqlx::query_scalar("SELECT max(seq) FROM message WHERE channel_id = $1")
        .bind(t.channel_id)
        .fetch_one(&su)
        .await
        .unwrap();
    assert_eq!(last_seq, max_seq);
    assert!(lines.iter().all(|line| line.seq > 0));

    // Tenant boundary through the RLS-bound app role: 5 in its own scope, 0 from another.
    let app = momo_app_pool().await;
    let other = seed(&su, &pool, false).await;
    assert_eq!(visible_to_app(&app, t.workspace_id, t.agent_id).await, 5);
    assert_eq!(
        visible_to_app(&app, other.workspace_id, t.agent_id).await,
        0
    );
}

/// Acceptance 5 — same person, same thread, same line: a second call five minutes later adds
/// **0**; one eleven minutes later adds **1** (the clock is the worker's injected seam). Inside a
/// thread the window is that thread; at the channel's top level it is the channel (the main
/// timeline is one conversation), so a second top-level call five minutes later adds 0 too — and a
/// different person is a different window.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_same_person_in_the_same_thread_is_answered_once_per_ten_minutes() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;
    let count = || async { messages_by(&su, t.workspace_id, t.agent_id).await.len() };

    // minute 0: one call inside a thread, one at the top level → two lines (two windows).
    let root = post_root(&pool, &t, t.owner_id, "스레드").await;
    mention(&pool, &t, t.agent_id, t.member_id, Some(root)).await;
    drain(&w).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;
    assert_eq!(count().await, 2);

    // minute 5: the same person again in both places → nothing new; the runs still close.
    clock.set_minutes(5);
    let (_, run) = mention(&pool, &t, t.agent_id, t.member_id, Some(root)).await;
    drain(&w).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;
    assert_eq!(count().await, 2, "inside the window: no second line");
    assert_eq!(
        run_state(&su, run).await.0,
        "failed",
        "the run still closes"
    );
    assert_eq!(
        audit_count(&su, t.workspace_id, SCRIPTED_THROTTLED_ACTION).await,
        2
    );
    // ...but another person is another window (anti-vacuity for the person in the key).
    mention(&pool, &t, t.agent_id, t.admin_id, Some(root)).await;
    drain(&w).await;
    assert_eq!(count().await, 3, "a different person is answered");

    // minute 11: the window has passed → one more in each place for the first person.
    clock.set_minutes(11);
    mention(&pool, &t, t.agent_id, t.member_id, Some(root)).await;
    drain(&w).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 5, "after the window: one more in each place");
    assert_eq!(
        lines
            .iter()
            .filter(|line| line.root_id == Some(root))
            .count(),
        3,
        "the thread's lines stand in the thread"
    );
    assert_eq!(script.calls(), 0);
}

/// Acceptance 6 — the doors are the caller's: owner and admin get all three, a plain member every
/// door but 「팀원 초대」, a guest none. The sentence is the same for all four.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn doors_follow_the_callers_role_and_the_sentence_does_not() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    for caller in [t.owner_id, t.admin_id, t.member_id, t.guest_id] {
        mention(&pool, &t, t.agent_id, caller, None).await;
        drain(&w).await;
    }
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 4);
    let all = vec!["attach_ai", "invite_teammates", "local_agent"];
    assert_eq!(door_kinds(&lines[0]), all, "owner");
    assert_eq!(door_kinds(&lines[1]), all, "admin");
    assert_eq!(
        door_kinds(&lines[2]),
        vec!["attach_ai", "local_agent"],
        "member: cannot invite"
    );
    assert!(door_kinds(&lines[3]).is_empty(), "guest: no door");
    for line in &lines {
        assert_eq!(line.body.as_deref(), Some(ScriptedLine::NoAi.template()));
        assert!(is_marked(line));
    }
    assert_eq!(script.calls(), 0);
}

/// Acceptance 7 — an AI is attached but the 「기본 AI」 row no longer resolves: no other model
/// answers instead (calls 0), the default identity says A4; only an admin gets 「AI 열기」.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_unreachable_ai_is_a4_and_no_other_model_answers() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    {
        let mut conn = su.acquire().await.unwrap();
        let head = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
        upsert_link(&mut conn, HEAD_URL, &head, "external-hermes", t.owner_id)
            .await
            .expect("head link");
        let hop = seal_bearer(HOP_BEARER, MASTER_KEY).unwrap();
        replace_chain(
            &mut conn,
            &[(
                1,
                HOP_URL.to_string(),
                hop.clone(),
                "external-hermes".to_string(),
                true,
            )],
            t.owner_id,
        )
        .await
        .expect("hop");
        upsert_default_ai(
            &mut conn,
            DefaultAiRole::TeamAgent,
            1,
            &redacted_endpoint_label(HOP_URL),
            Some("hop-model"),
            t.owner_id,
        )
        .await
        .expect("row on the hop");
        // The operator re-saved the chain with another host at the same position.
        replace_chain(
            &mut conn,
            &[(
                1,
                "https://other-gw.example/v1".to_string(),
                hop,
                "external-hermes".to_string(),
                true,
            )],
            t.owner_id,
        )
        .await
        .expect("re-saved hop");
    }
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    let (_, run) = mention(&pool, &t, t.agent_id, t.admin_id, None).await;
    drain(&w).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;

    assert_eq!(script.calls(), 0, "no other model answers instead");
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 0);
    assert_eq!(run_state(&su, run).await.1["code"], "default_ai_unresolved");
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 2, "{lines:#?}");
    for line in &lines {
        assert_eq!(line.kind, "text");
        assert!(is_marked(line));
        assert_eq!(line.props["scripted"]["line"], "A4");
        assert_eq!(
            line.body.as_deref(),
            Some(ScriptedLine::AiUnreachable.template())
        );
    }
    assert_eq!(door_kinds(&lines[0]), vec!["open_ai"], "admin");
    assert!(door_kinds(&lines[1]).is_empty(), "member");
    reset_instance(&su).await;
}

/// Acceptance 7 (「키가 사라짐」) — a team link is stored but its key cannot be opened (an unknown
/// sealed-box version): the worker closes without falling back (calls 0) and the default identity
/// says A4. A legacy row read with the wrong master key falls back to the operator env today, which
/// has no key either: that reads as **no AI** (A3) — pinned here so the edge is visible.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_stored_key_that_cannot_be_opened_is_a4_and_a_wrong_master_key_reads_as_no_ai() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    {
        let mut conn = su.acquire().await.unwrap();
        let head = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
        upsert_link(&mut conn, HEAD_URL, &head, "external-hermes", t.owner_id)
            .await
            .expect("team link");
    }
    let script = Script::new(vec![]);
    let clock = TestClock::new();

    // A wrong master key on a legacy row: env fallback, no env key → A3.
    let w = worker_keyed(script.clone(), &clock, "not-the-master-key").await;
    let root = post_root(&pool, &t, t.owner_id, "열쇠").await;
    mention(&pool, &t, t.agent_id, t.admin_id, Some(root)).await;
    drain(&w).await;

    // The stored key's sealed box carries a version this server does not know: closed → A4.
    sqlx::query("UPDATE provider_link SET bearer_ciphertext = set_byte(bearer_ciphertext, 0, 9)")
        .execute(&su)
        .await
        .expect("seal the stored key shut");
    let w = worker_with(script.clone(), &clock).await;
    let other = post_root(&pool, &t, t.owner_id, "잠긴 열쇠").await;
    let (_, run) = mention(&pool, &t, t.agent_id, t.admin_id, Some(other)).await;
    drain(&w).await;

    assert_eq!(script.calls(), 0, "no model on either path");
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 0);
    assert_eq!(run_state(&su, run).await.1["code"], "provider_required");
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 2, "{lines:#?}");
    assert!(lines.iter().all(is_marked));
    assert_eq!(lines[0].props["scripted"]["line"], "A3", "wrong master key");
    assert_eq!(lines[1].props["scripted"]["line"], "A4", "sealed shut");
    assert_eq!(door_kinds(&lines[1]), vec!["open_ai"], "admin");
    reset_instance(&su).await;
}

/// Acceptance 9 · 10 — a call to another agent gets no line from the default identity, and an
/// agent's own message to the default identity is not answered. Another agent's line, and the
/// helper of a workspace that keeps `oort-helper`, are unchanged (sentence and shape).
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn other_agents_and_agent_authors_get_no_cometto_line() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    // An ordinary agent in the same channel, made by the shipped provisioning.
    let (workspace_id, owner_id) = (t.workspace_id, t.owner_id);
    let luna = with_tenant_tx(&pool, workspace_id, move |conn| {
        Box::pin(async move {
            let created = momo_agent::provisioning::create_agent_identity_in_tx(
                conn,
                workspace_id,
                &momo_agent::provisioning::NewAgentMember {
                    display_name: "루나".to_string(),
                    handle: "luna-6773".to_string(),
                    model: "team-ai-default".to_string(),
                    model_source: momo_agent::provisioning::ModelSource::InstanceDefault,
                    base_url: "https://team-ai.invalid/v1".to_string(),
                    system_prompt: None,
                    config: json!({}),
                    owner_human_id: owner_id,
                    registration: momo_agent::AgentRegistrationMetadata::team(
                        owner_id,
                        Some(owner_id),
                    ),
                },
            )
            .await?;
            match created {
                momo_agent::provisioning::AgentCreation::Created(member) => Ok(member.id),
                other => panic!("agent not created: {other:?}"),
            }
        })
    })
    .await
    .expect("ordinary agent");
    join(&su, t.workspace_id, t.channel_id, luna).await;
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    // A person calls the other agent: its own line, unchanged; nothing from the default identity.
    mention(&pool, &t, luna, t.member_id, None).await;
    drain(&w).await;
    // The other agent calls the default identity: no answer.
    let (luna_call, run) = mention(&pool, &t, t.agent_id, luna, None).await;
    drain(&w).await;

    assert!(messages_by(&su, t.workspace_id, t.agent_id)
        .await
        .is_empty());
    assert_eq!(run_state(&su, run).await.0, "failed");
    assert_eq!(
        audit_count(&su, t.workspace_id, SCRIPTED_SKIPPED_ACTION).await,
        1
    );
    // Its lines, not counting the call it wrote itself.
    let luna_lines: Vec<Line> = messages_by(&su, t.workspace_id, luna)
        .await
        .into_iter()
        .filter(|line| line.id != luna_call)
        .collect();
    assert_eq!(luna_lines.len(), 1, "{luna_lines:#?}");
    assert_eq!(luna_lines[0].kind, "system");
    assert_eq!(
        luna_lines[0].body.as_deref(),
        Some(
            momo_agent::hosted_skip_notice_body(
                momo_agent::HostedSkipReason::ProviderRequired,
                "루나"
            )
            .as_str()
        )
    );
    assert!(!is_marked(&luna_lines[0]));

    // A workspace that keeps the old helper: its sentences and their shapes do not move.
    let old = seed(&su, &pool, false).await;
    welcome(&pool, &old, old.owner_id).await;
    drain(&w).await;
    mention(&pool, &old, old.agent_id, old.member_id, None).await;
    drain(&w).await;
    let old_lines = messages_by(&su, old.workspace_id, old.agent_id).await;
    assert_eq!(old_lines.len(), 2, "{old_lines:#?}");
    assert_eq!(old_lines[0].kind, "text");
    assert_eq!(old_lines[0].body.as_deref(), Some(PROVIDER_REQUIRED_BODY));
    assert_eq!(
        old_lines[0].props["source"],
        json!("agent_worker.welcome.provider_required.v1")
    );
    assert_eq!(old_lines[1].kind, "system");
    assert_eq!(old_lines[1].body.as_deref(), Some(team_ai::NO_KEY_SENTENCE));
    assert!(old_lines.iter().all(|line| !is_marked(line)));
    assert_eq!(script.calls(), 0);
}

/// Acceptance 4 (model side) — with a key the same member answers through the model, and that
/// answer carries **no** mark.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_model_answer_carries_no_mark() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    {
        let mut conn = su.acquire().await.unwrap();
        let head = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
        upsert_link(&mut conn, HEAD_URL, &head, "external-hermes", t.owner_id)
            .await
            .expect("team link");
    }
    let script = Script::new(vec![text("모델이 쓴 답이에요.")]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;
    assert_eq!(script.calls(), 1);
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 1, "{lines:#?}");
    assert_eq!(lines[0].body.as_deref(), Some("모델이 쓴 답이에요."));
    assert!(!is_marked(&lines[0]));
    assert!(lines[0].props.get("scripted").is_none());
    reset_instance(&su).await;
}

async fn connect_ai(su: &PgPool, t: &Tenant) {
    let mut conn = su.acquire().await.unwrap();
    let head = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
    upsert_link(&mut conn, HEAD_URL, &head, "external-hermes", t.owner_id)
        .await
        .unwrap();
    for (role, model) in [
        (DefaultAiRole::Summary, "summary-model"),
        (DefaultAiRole::TeamAgent, "team-model"),
    ] {
        upsert_default_ai(
            &mut conn,
            role,
            0,
            &redacted_endpoint_label(HEAD_URL),
            Some(model),
            t.owner_id,
        )
        .await
        .unwrap();
    }
}

async fn keyed_welcome(first_owner: bool) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    connect_ai(&su, &t).await;
    let person = if first_owner { t.owner_id } else { t.member_id };
    let script = Script::new(vec![text("모델이 쓴 첫 인사예요.")]);
    let w = worker_with(script.clone(), &TestClock::new()).await;
    welcome(&pool, &t, person).await;
    welcome(&pool, &t, person).await;
    drain(&w).await;
    let key = momo_agent::welcome_opener_idempotency_key(t.workspace_id, person);
    let run: Uuid =
        sqlx::query_scalar("SELECT id FROM agent_run WHERE workspace_id=$1 AND idempotency_key=$2")
            .bind(t.workspace_id)
            .bind(key)
            .fetch_one(&su)
            .await
            .unwrap();
    assert_eq!(run_state(&su, run).await, ("succeeded".into(), Value::Null));
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 1, "{lines:#?}");
    assert_eq!(lines[0].body.as_deref(), Some("모델이 쓴 첫 인사예요."));
    assert_eq!(lines[0].props["welcome_kind"], "opener");
    assert_eq!(lines[0].props["author_member_id"], json!(person));
    assert!(lines[0].props.get("scripted").is_none());
    assert!(lines[0].root_id.is_none());
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 1);
    assert_eq!(
        status_phases(&su, t.workspace_id, t.agent_id)
            .await
            .last()
            .unwrap(),
        "done"
    );
    assert!(
        with_tenant_tx(&pool, t.workspace_id, move |conn| Box::pin(
            momo_agent::welcome_opener_already_queued_in_tx(conn, t.workspace_id, person)
        ))
        .await
        .unwrap(),
        "the delivered opener also blocks another kickoff"
    );
    // Losing the key after a successful opener must not add A1/A2 on a replay.
    sqlx::query("DELETE FROM provider_link")
        .execute(&su)
        .await
        .unwrap();
    welcome(&pool, &t, person).await;
    drain(&w).await;
    assert_eq!(messages_by(&su, t.workspace_id, t.agent_id).await.len(), 1);
    let seen = script.seen.lock().unwrap();
    assert_eq!(seen.len(), 1);
    let request = &seen[0];
    assert_eq!(request.model, "summary-model");
    assert!(request.tools.is_empty() && request.momo_tools.is_empty());
    let words: Vec<_> = request
        .messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| m.content.as_str())
        .collect();
    // The line of ADR-0181 D8 is for the person. Where a person's words stand, a model answers it.
    assert_eq!(words, ["첫 인사를 써 줘."]);
    let told: Vec<_> = request
        .messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect();
    let told = told.join("\n");
    for part in [
        "네 이름: 코메토",
        &format!("인사에 담을 말: {}", momo_agent::DEFAULT_WELCOME_PROMPT),
    ] {
        assert!(told.contains(part), "{part}: {told}");
    }
    assert!(!told.contains("깨어나"), "nobody was asleep: {told}");
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18"]
async fn keyed_welcome_first_owner() {
    keyed_welcome(true).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18"]
async fn keyed_welcome_invitee() {
    keyed_welcome(false).await;
}

/// 첫 인사 차례의 상태 ② (ADR-0201 증보 2026-12-10) — the key opens but the 「기본 AI」 row the
/// welcome speaks on no longer resolves. The default identity greets from the closed list (A1 for
/// the first owner, A2 for anyone else), never with the line for a call (A4); no model is called,
/// and the opener marker stays unspent so the awakening can still use it.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_welcome_whose_ai_row_does_not_resolve_is_a1_a2_not_a4() {
    // Without a summary row the welcome speaks on the team agent's (#8097): broken is broken there too.
    for role in [DefaultAiRole::Summary, DefaultAiRole::TeamAgent] {
        a_welcome_on_a_row_that_does_not_resolve(role).await;
    }
}

async fn a_welcome_on_a_row_that_does_not_resolve(role: DefaultAiRole) {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    {
        let mut conn = su.acquire().await.unwrap();
        let head = seal_bearer(HEAD_BEARER, MASTER_KEY).unwrap();
        upsert_link(&mut conn, HEAD_URL, &head, "external-hermes", t.owner_id)
            .await
            .expect("head link");
        let hop = seal_bearer(HOP_BEARER, MASTER_KEY).unwrap();
        replace_chain(
            &mut conn,
            &[(
                1,
                HOP_URL.to_string(),
                hop.clone(),
                "external-hermes".to_string(),
                true,
            )],
            t.owner_id,
        )
        .await
        .expect("hop");
        upsert_default_ai(
            &mut conn,
            role,
            1,
            &redacted_endpoint_label(HOP_URL),
            Some("hop-model"),
            t.owner_id,
        )
        .await
        .expect("the row on the hop");
        // The operator re-saved the chain with another host at the same position.
        replace_chain(
            &mut conn,
            &[(
                1,
                "https://other-gw.example/v1".to_string(),
                hop,
                "external-hermes".to_string(),
                true,
            )],
            t.owner_id,
        )
        .await
        .expect("re-saved hop");
    }
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    welcome(&pool, &t, t.member_id).await;
    drain(&w).await;

    assert_eq!(script.calls(), 0, "no model on the welcome");
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 0);
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    let numbers: Vec<&str> = lines
        .iter()
        .map(|line| line.props["scripted"]["line"].as_str().unwrap_or("-"))
        .collect();
    assert_eq!(numbers, vec!["A1", "A2"], "{lines:#?}");
    assert!(lines.iter().all(is_marked));
    assert!(lines.iter().all(|line| line.kind == "text"));
    for line in &lines {
        assert_eq!(line.props["welcome_kind"], json!("provider-required"));
    }
    // The opener key is not spent: the awakening can still speak once the row resolves.
    let (workspace_id, owner_id, member_id) = (t.workspace_id, t.owner_id, t.member_id);
    let spent = with_tenant_tx(&pool, workspace_id, move |conn| {
        Box::pin(async move {
            Ok((
                momo_agent::welcome_opener_already_queued_in_tx(conn, workspace_id, owner_id)
                    .await?,
                momo_agent::welcome_opener_already_queued_in_tx(conn, workspace_id, member_id)
                    .await?,
            ))
        })
    })
    .await
    .expect("opener marker");
    assert_eq!(spent, (false, false));
    reset_instance(&su).await;
}

/// A `provider_link` read that fails is not 「no AI」: the default identity says nothing on a guess.
/// The call and the welcome go back through the ordinary retry (no line, no model), and once the
/// read works again they are answered from what is really stored (nothing here: A1 and A3).
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_failed_link_read_is_retried_and_not_answered_as_a4() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    // The worker cannot read the team link for a while (a cold read: no decision cached).
    sqlx::query("REVOKE SELECT ON provider_link FROM momo_worker")
        .execute(&su)
        .await
        .expect("revoke");
    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    let (_, run) = mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;
    let during = messages_by(&su, t.workspace_id, t.agent_id).await;
    let waiting: Vec<(String, Option<String>)> = sqlx::query_as(
        "SELECT status::text, last_error FROM outbox \
          WHERE workspace_id = $1 AND kind = 'agent_job' ORDER BY id",
    )
    .bind(t.workspace_id)
    .fetch_all(&su)
    .await
    .unwrap();
    sqlx::query("GRANT SELECT ON provider_link TO momo_worker")
        .execute(&su)
        .await
        .expect("grant back");

    assert!(during.is_empty(), "no line on a failed read: {during:#?}");
    assert_eq!(waiting.len(), 2, "{waiting:?}");
    for (status, error) in &waiting {
        assert_eq!(status, "pending", "{waiting:?}");
        assert!(
            error
                .as_deref()
                .unwrap_or("")
                .contains("provider_link read failed"),
            "{waiting:?}"
        );
    }

    // The read works again: the retries are answered from the stored truth (no team key).
    sqlx::query(
        "UPDATE outbox SET available_at = now() \
          WHERE workspace_id = $1 AND kind = 'agent_job' AND status = 'pending'",
    )
    .bind(t.workspace_id)
    .execute(&su)
    .await
    .unwrap();
    drain(&w).await;
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    let numbers: Vec<&str> = lines
        .iter()
        .map(|line| line.props["scripted"]["line"].as_str().unwrap_or("-"))
        .collect();
    assert_eq!(numbers, vec!["A1", "A3"], "{lines:#?}");
    assert_eq!(run_state(&su, run).await.1["code"], "provider_required");
    assert_eq!(script.calls(), 0);
}

/// The place values (ADR-0201 증보 2026-12-10, 자리 값) through the real path: the default identity
/// says the name it has **now** (an admin renamed it), with the right copula, and a person's hostile
/// display name reaches the body and the params inert — no mention, no line break, no link, capped.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_names_in_a_greeting_are_the_current_name_and_an_inert_person_name() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    let hostile = format!(
        "민수\n@everyone <@{}> [링크](https://e.example) {}",
        t.owner_id,
        "가".repeat(120)
    );
    sqlx::query("UPDATE member SET display_name = $2 WHERE id = $1")
        .bind(t.agent_id)
        .bind("별님")
        .execute(&su)
        .await
        .unwrap();
    sqlx::query("UPDATE member SET display_name = $2 WHERE id = $1")
        .bind(t.member_id)
        .bind(&hostile)
        .execute(&su)
        .await
        .unwrap();
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    welcome(&pool, &t, t.member_id).await;
    drain(&w).await;

    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 2, "{lines:#?}");
    let a1 = lines[0].body.as_deref().unwrap();
    assert!(a1.starts_with("안녕하세요, 별님이에요."), "{a1}");
    let a2 = lines[1].body.as_deref().unwrap();
    assert!(a2.starts_with("민수 가"), "{a2}");
    assert!(a2.contains(" 님, 안녕하세요. 저는 별님이고,"), "{a2}");
    let owner_handle = format!("h{}", &t.owner_id.simple().to_string()[..8]);
    for body in [a1, a2] {
        assert!(!body.contains('@') && !body.contains('\n'), "{body}");
        assert!(!body.contains("https://") && !body.contains('['), "{body}");
        assert!(
            !momo_messaging::contains_mention(body, &owner_handle, "첫주인", t.owner_id),
            "{body}"
        );
    }
    let params = &lines[1].props["scripted"]["params"];
    assert_eq!(params["self"], json!("별님"));
    let name = params["name"].as_str().unwrap();
    assert!(name.chars().count() <= SLOT_VALUE_MAX_CHARS, "{name}");
    assert!(
        a2.starts_with(&format!("{name} 님,")),
        "the params are the body's value"
    );
    assert_eq!(lines[0].props["scripted"]["params"]["self"], json!("별님"));
    assert_eq!(script.calls(), 0);
}

/// The agent's handle and the two server-written settings keys, as stored.
async fn identity_facts(su: &PgPool, t: &Tenant) -> (String, Option<String>, Option<String>) {
    sqlx::query_as(
        "SELECT m.handle, w.settings ->> $3::text, w.settings ->> $4::text \
           FROM member m JOIN workspace w ON w.id = m.workspace_id \
          WHERE m.workspace_id = $1 AND m.id = $2",
    )
    .bind(t.workspace_id)
    .bind(t.agent_id)
    .bind(SETTINGS_MEMBER_KEY)
    .bind(SETTINGS_DEFAULT_IDENTITY_KEY)
    .fetch_one(su)
    .await
    .expect("identity facts")
}

async fn set_agent_handle(su: &PgPool, t: &Tenant, handle: &str, display: &str) {
    let changed = sqlx::query(
        "UPDATE member SET handle = $3, display_name = $4 WHERE workspace_id = $1 AND id = $2",
    )
    .bind(t.workspace_id)
    .bind(t.agent_id)
    .bind(handle)
    .bind(display)
    .execute(su)
    .await
    .expect("set the agent's handle")
    .rows_affected();
    assert_eq!(changed, 1, "exactly the agent's row");
}

/// KM-V1 (#6772) — the team AI of a workspace whose default-identity key does not name it keeps the
/// old helper's sentences, even when it holds the handle `cometto` and the name 「코메토」: the handle
/// is not the judgement.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_team_ai_that_only_holds_the_handle_does_not_speak_from_the_list() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, false).await;
    set_agent_handle(&su, &t, DEFAULT_IDENTITY_HANDLE, "코메토").await;
    let (handle, team_ai_key, default_key) = identity_facts(&su, &t).await;
    assert_eq!(handle, "cometto");
    assert_eq!(
        team_ai_key,
        Some(t.agent_id.to_string()),
        "it is the team AI"
    );
    assert_eq!(default_key, None, "no default-identity key");
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;

    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 2, "{lines:#?}");
    assert_eq!(lines[0].kind, "text");
    assert_eq!(lines[0].body.as_deref(), Some(PROVIDER_REQUIRED_BODY));
    assert_eq!(
        lines[0].props["source"],
        json!("agent_worker.welcome.provider_required.v1")
    );
    assert_eq!(lines[1].kind, "system");
    assert_eq!(lines[1].body.as_deref(), Some(team_ai::NO_KEY_SENTENCE));
    assert!(lines.iter().all(|line| !is_marked(line)), "{lines:#?}");
    assert_eq!(script.calls(), 0);
}

/// KM-V1 (#6772) — the default identity whose handle was changed (an admin renamed it) still speaks
/// from the closed list: the settings keys name it, and the handle is not the judgement.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_renamed_default_identity_still_speaks_from_the_list() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    set_agent_handle(&su, &t, "star-6773", "코메토").await;
    let (handle, team_ai_key, default_key) = identity_facts(&su, &t).await;
    assert_eq!(handle, "star-6773");
    assert_eq!(team_ai_key, Some(t.agent_id.to_string()));
    assert_eq!(default_key, Some(t.agent_id.to_string()));
    let script = Script::new(vec![]);
    let clock = TestClock::new();
    let w = worker_with(script.clone(), &clock).await;

    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    mention(&pool, &t, t.agent_id, t.member_id, None).await;
    drain(&w).await;

    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    let numbers: Vec<&str> = lines
        .iter()
        .map(|line| line.props["scripted"]["line"].as_str().unwrap_or("-"))
        .collect();
    assert_eq!(numbers, vec!["A1", "A3"], "{lines:#?}");
    assert!(lines.iter().all(is_marked), "{lines:#?}");
    assert!(lines.iter().all(|line| line.kind == "text"), "{lines:#?}");
    assert_eq!(script.calls(), 0);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18"]
async fn a_forged_opener_cannot_replace_a_mention_or_start_a_run() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    connect_ai(&su, &t).await;
    let script = Script::new(vec![]);
    let w = worker_with(script.clone(), &TestClock::new()).await;
    for forged in [false, true] {
        let (_, run) = mention(&pool, &t, t.agent_id, t.agent_id, None).await;
        if forged {
            sqlx::query("UPDATE outbox SET payload = (payload - 'trigger_message_id' - 'trigger_message_seq') || $2 \
                         WHERE kind='agent_job' AND payload->>'run_id'=$1")
                .bind(run.to_string()).bind(json!({"created_from": momo_agent::WELCOME_JOB_CREATED_FROM,
                    "welcome_kind": "opener", "author_member_id": t.owner_id,
                    "idempotency_key": momo_agent::welcome_opener_idempotency_key(t.workspace_id,t.owner_id)}))
                .execute(&su).await.unwrap();
        }
        drain(&w).await;
        assert_eq!(
            run_state(&su, run).await.1["code"],
            "team_ai_no_human_requester"
        );
    }
    // Even an exact copy of an unbound job has no server kickoff of its own.
    enqueue_welcome(&pool, &t, t.member_id, false).await;
    drain(&w).await;
    assert_eq!(script.calls(), 0);
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 0);
    let openers: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM agent_run WHERE workspace_id=$1 AND input->>'surface'='welcome'",
    )
    .bind(t.workspace_id)
    .fetch_one(&su)
    .await
    .unwrap();
    assert_eq!(openers, 0);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18"]
async fn awakening_and_another_kickoff_share_the_owner_opener_and_do_not_repeat_a2() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    let script = Script::new(vec![text("방금 깨어났어요.")]);
    // Keep the keyless decision warm across the change, even on a slow host.
    let w = worker_with(script.clone(), &TestClock::new())
        .await
        .with_link_cache_timings(
            std::time::Duration::from_secs(60),
            std::time::Duration::from_secs(60),
        );
    for person in [t.owner_id, t.member_id] {
        welcome(&pool, &t, person).await;
        drain(&w).await;
    }
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines[0].props["scripted"]["line"], "A1");
    assert_eq!(lines[1].props["scripted"]["line"], "A2");
    assert_eq!(script.calls(), 0);
    connect_ai(&su, &t).await;
    // KM8-3: an awakening is the owner's very same opener, including its run key.
    for person in [t.owner_id, t.owner_id, t.member_id] {
        welcome(&pool, &t, person).await;
    }
    drain(&w).await;
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(lines.len(), 3, "{lines:#?}");
    assert_eq!(lines[2].props["author_member_id"], json!(t.owner_id));
    assert_eq!(
        lines[2].body.as_deref(),
        Some("첫주인 님, 방금 깨어났어요.")
    );
    assert!(script.seen.lock().unwrap()[0]
        .messages
        .iter()
        .all(|m| !m.content.contains("첫주인")));
    assert_eq!(lines[2].props["welcome_kind"], "opener");
    assert_eq!(script.calls(), 1);
    assert!(script.seen.lock().unwrap()[0]
        .messages
        .iter()
        .any(|m| m.role == "system" && m.content.contains("방금 깨어나서")));
    assert_eq!(ledger_rows(&su, t.workspace_id).await, 1);
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18"]
async fn welcome_limit_and_provider_failure_end_the_rail() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    connect_ai(&su, &t).await;
    let script = Script::new(vec![text("안녕하세요.")]);
    let w = worker_with(script.clone(), &TestClock::new()).await;
    welcome(&pool, &t, t.owner_id).await;
    drain(&w).await;
    assert_eq!(script.calls(), 1);
    sqlx::query("UPDATE workspace SET settings=settings || $2 WHERE id=$1")
        .bind(t.workspace_id)
        .bind(json!({"team_ai_limits":{"dailyTokens":1}}))
        .execute(&su)
        .await
        .unwrap();
    welcome(&pool, &t, t.member_id).await;
    drain(&w).await;
    assert_eq!(script.calls(), 1);
    let lines = messages_by(&su, t.workspace_id, t.agent_id).await;
    assert_eq!(
        lines.last().unwrap().body.as_deref(),
        Some(momo_workspace_actions::team_ai_limits::TEAM_LIMIT_SENTENCE)
    );
    assert_eq!(
        status_phases(&su, t.workspace_id, t.agent_id)
            .await
            .last()
            .unwrap(),
        "error"
    );
    let other = seed(&su, &pool, true).await;
    let failed = Arc::new(momo_agent_worker::provider::MockChatProvider::failing(
        ProviderError::EgressDenied("blocked".into()),
    ));
    let w = worker_with(failed.clone(), &TestClock::new()).await;
    welcome(&pool, &other, other.owner_id).await;
    drain(&w).await;
    assert_eq!(failed.calls().len(), 1);
    assert_eq!(
        status_phases(&su, other.workspace_id, other.agent_id)
            .await
            .last()
            .unwrap(),
        "error"
    );
    let lines = messages_by(&su, other.workspace_id, other.agent_id).await;
    assert_eq!(lines.len(), 1);
    assert!(lines[0].props.get("welcome_kind").is_none());
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18"]
async fn a_welcome_has_no_tools_even_if_the_job_and_model_ask_for_them() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let pool = momo_worker_pool().await;
    reset_instance(&su).await;
    let t = seed(&su, &pool, true).await;
    connect_ai(&su, &t).await;
    let mut reply = text("");
    reply
        .tool_calls
        .push(momo_agent_worker::provider::ProviderToolCall {
            id: "unexpected".into(),
            name: "workspace_action_propose".into(),
            arguments: "{}".into(),
        });
    let script = Script::new(vec![reply]);
    let w = worker_with(script.clone(), &TestClock::new()).await;
    welcome(&pool, &t, t.owner_id).await;
    sqlx::query(
        "UPDATE outbox SET payload = payload || $2 WHERE workspace_id=$1 AND kind='agent_job'",
    )
    .bind(t.workspace_id)
    .bind(json!({
        "enabled_tools":["workspace_action_propose","memory_search","memory_suggest"],
        "tools":[{"name":"unexpected"}],
        "system_prompt":"extra instructions","prompt":"extra instructions",
        "recent_messages":[{"body":"extra instructions"}]
    }))
    .execute(&su)
    .await
    .unwrap();
    drain(&w).await;
    assert_eq!(script.calls(), 1);
    assert_eq!(
        status_phases(&su, t.workspace_id, t.agent_id)
            .await
            .last()
            .unwrap(),
        "error"
    );
    let seen = script.seen.lock().unwrap();
    assert!(seen[0].momo_tools.is_empty() && seen[0].tools.is_empty());
    assert!(seen[0]
        .messages
        .iter()
        .all(|m| !m.content.contains("extra instructions")));
}
