//! #8097 — a server that stands on a company's own key: everything answers though nobody picked a model, and
//! every question has a shape today's Claude takes.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test claude_today_conformance_pg \
//!     -- --ignored --test-threads=1 --nocapture
//! ```
//!
//! The company is `common/claude_today.rs`: a loopback that refuses what the public reference of 2026-12 says is
//! refused. The worker, the choice of the wire and the wire are the shipped ones; only the socket leads elsewhere.
//!
//! | test | what turns it red |
//! |---|---|
//! | `cometto_answers_though_nobody_picked_a_model`, `an_agent_and_its_first_greeting_do_too` | `payload.sent_model` never set |
//! | `the_memory_is_kept_though_nobody_picked_a_model` | `summary_model_ready` hands on what was asked for |
//! | `a_name_somebody_wrote_goes_out_and_a_made_up_one_never_does` | the company's default ahead of `AGENT_MODEL` |
//! | `cometto_and_an_agent_answer_while_the_model_thinks` | no room on top of the words |
//! | `the_memory_is_kept_while_the_model_thinks_and_the_day_is_charged_what_it_cost` | `background: false` in `call_model` |
//! | `a_long_answer_meets_its_limit_before_the_clock` | `MODEL_TIMEOUT_SECS` back to 20; the room of an agent for 코메토 |
//! | `a_call_the_clock_cut_off_is_counted_at_all_it_asked_for` | the words alone as the estimate |
//! | `an_answer_cut_off_half_way_stands_and_is_not_asked_for_again` | `CutOff` among what is tried again; no `note_cut_off` |
//! | `what_says_nothing_is_not_asked_again_and_is_paid_for` | an error for a message that says nothing; `TurnOutcome::Failed` for it; `Spend::of(None, …)`; the wait of a broken model |
//! | `the_last_word_is_never_the_agents_own` | no line after the agent's own words |
//! | `every_model_of_the_company_takes_what_cometto_and_the_memory_ask` | `effort` for a model that does not take it |

#![allow(dead_code, unused_imports)]

include!("common/memory_harness.rs");

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use momo_agent::memory_cons as cons;
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger, WELCOME_JOB_CREATED_FROM};
use momo_agent_worker::{degraded_provider_message, DrainStats};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::LinkCredential;
use momo_workspace_actions::team_ai;
use serde_json::{json, Value};

include!("common/consolidate_helpers.rs");

#[path = "common/claude_today.rs"]
mod claude_today;
use claude_today::{ClaudeToday, Reply, Says, KEY, OFFICIAL};

/// What the server writes into a job of the helper, and of an agent, for which nobody picked a model.
const THE_HELPER_ASKS: &str = "team-ai-default";
const AN_AGENT_ASKS: &str = "hermes-agent";
const DEFAULT: Option<&str> = Some("instance_default");
/// The company's model for whoever has picked none.
const THE_MODEL: &str = "claude-sonnet-5-6";

/// Nobody thinks: what is looked at is the name.
const NO_THOUGHT: (i64, i64) = (0, 0);
/// More than a whole answer of 코메토 was ever allowed (1,500), and more than a night's verdict (40), a topic (400) was.
const A_THOUGHT: (i64, i64) = (1_600, 600);

const ANSWER: &str = "네, 정리해 뒀어요.";
const DIGEST: &str = "- 금요일 10시 배포로 정함";
const ITEM: &str = "배포는 금요일 10시에 한다";

// --- the place ---------------------------------------------------------------

struct Office {
    su: PgPool,
    wp: PgPool,
    fx: Fx,
    cometto: Uuid,
}

/// A workspace with the default identity in it and an agent of the team, on an instance whose one link is the
/// company's own key.
async fn office() -> Office {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let wp = momo_worker_pool().await;
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(&su)
    .await
    .expect("sweep the jobs of other suites");
    reset_instance(&su).await;
    let fx = seed(&su).await;
    let (ws, owner) = (fx.ws, fx.human);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'owner' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(owner)
    .execute(&su)
    .await
    .expect("an owner");
    sqlx::query(
        "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, \
                            max_concurrent_runs, max_run_steps) \
         VALUES ($1, $2, 'hermes-agent', 'https://gateway.invalid/v1', $3, 4, 50)",
    )
    .bind(fx.agent)
    .bind(ws)
    .bind(owner)
    .execute(&su)
    .await
    .expect("an agent of the team");
    let cometto = with_tenant_tx(&wp, ws, move |conn| {
        Box::pin(async move { team_ai::enable_in_tx(conn, ws, owner).await })
    })
    .await
    .expect("the helper is provisioned");
    sqlx::query(
        "UPDATE member SET handle = $3, display_name = '코메토' WHERE workspace_id = $1 AND id = $2",
    )
    .bind(ws)
    .bind(cometto)
    .bind(team_ai::DEFAULT_IDENTITY_HANDLE)
    .execute(&su)
    .await
    .expect("the default identity has its name");
    sqlx::query(
        "UPDATE workspace SET settings = settings || jsonb_build_object($2::text, $3::text) WHERE id = $1",
    )
    .bind(ws)
    .bind(team_ai::SETTINGS_DEFAULT_IDENTITY_KEY)
    .bind(cometto.to_string())
    .execute(&su)
    .await
    .expect("the default identity is seated");
    sqlx::query("INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)")
        .bind(ws)
        .bind(fx.channel)
        .bind(cometto)
        .execute(&su)
        .await
        .expect("membership");
    let key = LinkCredential::AnthropicKey(KEY.to_string()).to_sealed_plaintext();
    let sealed = seal_bearer(&key, MASTER_KEY).expect("seal the key");
    let mut conn = su.acquire().await.expect("a connection");
    upsert_link(&mut conn, OFFICIAL, &sealed, "external-hermes", owner)
        .await
        .expect("the company's link");
    drop(conn);
    Office {
        su,
        wp,
        fx,
        cometto,
    }
}

impl Office {
    /// A row of 「기본 AI」 on the one link there is.
    async fn picks(&self, role: DefaultAiRole, model: Option<&str>) {
        let mut conn = self.su.acquire().await.unwrap();
        let label = redacted_endpoint_label(OFFICIAL);
        upsert_default_ai(&mut conn, role, 0, &label, model, self.fx.human)
            .await
            .expect("a row of the default AI");
    }

    async fn unpicks(&self) {
        sqlx::query("DELETE FROM provider_default_ai")
            .execute(&self.su)
            .await
            .unwrap();
    }

    /// Somebody writes to `agent`, as the send route freezes it. `since` is what that agent has said after it.
    async fn asks(
        &self,
        agent: Uuid,
        (model, source): (&str, Option<&str>),
        tools: &[&str],
        since: Option<&str>,
    ) -> Uuid {
        let (ws, channel, human) = (self.fx.ws, self.fx.channel, self.fx.human);
        let (model, source) = (model.to_string(), source.map(str::to_string));
        let tools: Vec<String> = tools.iter().map(|tool| tool.to_string()).collect();
        let since = since.map(str::to_string);
        with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move {
                let text = "오늘 정한 것 정리해 줘";
                let sent =
                    send_message_in_tx(conn, ws, NewMessage::text(channel, human, text)).await?;
                let mut window = vec![json!({
                    "message_id": sent.message.id, "channel_id": channel, "seq": sent.message.seq,
                    "author_member_id": human, "author_kind": "human", "author_display": "김철수",
                    "type": "text", "body": text,
                })];
                if let Some(since) = since {
                    let said =
                        send_message_in_tx(conn, ws, NewMessage::text(channel, agent, since.clone()))
                            .await?;
                    window.push(json!({
                        "message_id": said.message.id, "channel_id": channel, "seq": said.message.seq,
                        "author_member_id": agent, "author_kind": "agent", "author_display": "hermes",
                        "type": "text", "body": since,
                    }));
                }
                let run = create_agent_run_in_tx(
                    conn,
                    ws,
                    NewAgentRun {
                        channel_id: channel,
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
                    ws,
                    OutboxKind::AgentJob,
                    "publish",
                    &json!({
                        "run_id": run.id, "workspace_id": ws, "channel_id": channel,
                        "agent_member_id": agent, "author_member_id": human,
                        "trigger_message_id": sent.message.id, "trigger_message_seq": sent.message.seq,
                        "model": model, "model_source": source, "prompt": text,
                        "recent_messages": window, "enabled_tools": tools, "depth": 0,
                        "delivery": "worker",
                        "created_from": "server.message_send.agent_mention.v0",
                    }),
                    Some(agent),
                )
                .await
                .map_err(momo_db::DbError::from)?;
                Ok(run.id)
            })
        })
        .await
        .expect("somebody asks")
    }

    async fn asks_cometto(&self) -> Uuid {
        let asked = (THE_HELPER_ASKS, DEFAULT);
        self.asks(self.cometto, asked, &["workspace_action_propose"], None)
            .await
    }

    /// The job that has the agent of the team greet somebody who came in.
    async fn somebody_comes_in(&self) {
        let (ws, channel, agent, human) =
            (self.fx.ws, self.fx.channel, self.fx.agent, self.fx.human_b);
        with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move {
                emit_outbox(
                    &mut *conn,
                    ws,
                    OutboxKind::AgentJob,
                    "publish",
                    &json!({
                        "workspace_id": ws, "channel_id": channel, "agent_member_id": agent,
                        "author_member_id": human, "model": AN_AGENT_ASKS, "model_source": DEFAULT,
                        "prompt": "첫 인사", "welcome_kind": "opener",
                        "created_from": WELCOME_JOB_CREATED_FROM,
                    }),
                    Some(agent),
                )
                .await
                .map_err(momo_db::DbError::from)?;
                Ok(())
            })
        })
        .await
        .expect("somebody comes in");
    }

    async fn said_by(&self, author: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT COALESCE(body, '') FROM message \
              WHERE workspace_id = $1 AND author_member_id = $2 AND deleted_at IS NULL ORDER BY seq",
        )
        .bind(self.fx.ws)
        .bind(author)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    async fn run(&self, run: Uuid) -> (String, Value) {
        let (status, error): (String, Option<Value>) =
            sqlx::query_as("SELECT status::text, error FROM agent_run WHERE id = $1")
                .bind(run)
                .fetch_one(&self.su)
                .await
                .unwrap();
        (status, error.unwrap_or_default())
    }

    /// What the ledger says of this workspace's turns: the run, the model, and what it read and wrote.
    async fn ledger(&self) -> Vec<(Uuid, String, i64)> {
        sqlx::query_as(
            "SELECT run_id, model, (prompt_tokens + completion_tokens)::bigint FROM usage_ledger \
              WHERE workspace_id = $1",
        )
        .bind(self.fx.ws)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    /// Each row of a run in the ledger: what it wrote, and whether that is a guess.
    async fn rows_of(&self, run: Uuid) -> Vec<(i32, bool)> {
        sqlx::query_as(
            "SELECT completion_tokens, was_estimated FROM usage_ledger WHERE run_id = $1",
        )
        .bind(run)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    async fn paid_for(&self, run: Uuid) -> i64 {
        let ledger = self.ledger().await;
        ledger
            .iter()
            .filter(|row| row.0 == run)
            .map(|row| row.2)
            .sum()
    }

    async fn worker(
        &self,
        claude: &ClaudeToday,
        tune: impl FnOnce(&mut WorkerConfig),
    ) -> AgentWorker {
        let mut config = cons_config();
        config.memory.topics_enabled = true;
        config.claim_batch_size = 10;
        tune(&mut config);
        AgentWorker::new(momo_worker_pool().await, claude.provider(), config)
    }

    // --- one of each thing the server asks a model for ---

    async fn cometto_answers(&self, w: &AgentWorker) {
        let run = self.asks_cometto().await;
        drain(w).await;
        assert_eq!(self.run(run).await.0, "succeeded", "코메토");
        assert_eq!(self.said_by(self.cometto).await, [ANSWER], "코메토");
    }

    async fn an_agent_answers_and_greets(&self, w: &AgentWorker) {
        let asked = (AN_AGENT_ASKS, DEFAULT);
        let run = self.asks(self.fx.agent, asked, &[], None).await;
        drain(w).await;
        assert_eq!(self.run(run).await.0, "succeeded", "an agent of the team");
        self.somebody_comes_in().await;
        drain(w).await;
        assert_eq!(
            self.said_by(self.fx.agent).await,
            [ANSWER, ANSWER],
            "the answer, and the first greeting"
        );
    }

    /// The summary with its items, then the night: a verdict on two memories, the topics, their summary.
    async fn the_memory_is_kept(&self, w: &AgentWorker) {
        let (su, ws, ch) = (&self.su, self.fx.ws, self.fx.channel);
        let mut said = Vec::new();
        for (who, line) in [
            (self.fx.human, "배포는 금요일 10시에 하죠"),
            (self.fx.human_b, "네, 릴리스 노트는 제가 써요"),
            (self.fx.human, "롤백 계획도 이번 주에 정리해요"),
        ] {
            said.push(post(&self.wp, &self.fx, who, line).await.0);
        }
        let day = w.summary_sweep().await;
        assert_eq!(
            (day.windows, day.items_added, day.failures),
            (1, 1, 0),
            "the summary and its items: {day:?}"
        );
        let kept = digests(su, ch).await;
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].get::<String, _>("body"), DIGEST);
        assert_eq!(kept[0].get::<String, _>("model"), THE_MODEL);

        for (body, days) in [
            ("릴리스 노트는 박영희가 쓴다", 4),
            ("릴리스 노트는 박영희가 매번 쓴다", 3),
            ("롤백 계획은 위키에 둔다", 2),
        ] {
            let known = spec("fact", "extracted", body, ago(days), &said[1..2]);
            put_item(su, ws, ch, known).await;
        }
        let night = w.consolidate_channel_now(ws, ch).await;
        assert_eq!(
            (night.failures, night.unparsed, night.pairs_judged),
            (0, 0, 1),
            "the night's verdict: {night:?}"
        );
        assert_eq!(
            (night.topic_assigned, night.topic_summaries),
            (4, 1),
            "the topics and their summary: {night:?}"
        );
    }
}

async fn drain(worker: &AgentWorker) -> DrainStats {
    let mut total = DrainStats::default();
    for _ in 0..8 {
        let stats = worker.drain_once().await.expect("drain");
        total.claimed += stats.claimed;
        total.answered += stats.answered;
        total.failed += stats.failed;
        if stats.claimed == 0 {
            break;
        }
    }
    total
}

/// The last thing a person's side of the conversation said.
fn asked(body: &Value) -> String {
    let last = body["messages"]
        .as_array()
        .and_then(|all| all.iter().rev().find(|message| message["role"] == "user"))
        .cloned()
        .unwrap_or_default();
    last["content"].as_str().unwrap_or_default().to_string()
}

/// What it says to each thing the server asks a model for.
fn everything() -> Says {
    Arc::new(|body| {
        let asked = asked(body);
        Reply::Text(if asked.contains("기억할 항목을 골라 주세요") {
            let line = between(&asked, "<대화>\n[", "]");
            let seq: i64 = line
                .parse()
                .expect("a line of the conversation has its number");
            json!({"summary": DIGEST,
                   "items": [{"kind": "decision", "text": ITEM, "evidence": [seq], "confidence": 0.9}]})
            .to_string()
        } else if asked.contains("<기억 A>") {
            "distinct".to_string()
        } else if asked.contains("<주제들>") {
            let items = between(&asked, "<항목들>\n", "\n</항목들>").lines().count();
            let placed: Vec<Value> = (1..=items)
                .map(|item| json!({"item": item, "new": "배포"}))
                .collect();
            Value::from(placed).to_string()
        } else if asked.starts_with("주제: ") {
            "배포와 그 뒤의 일을 모았다.".to_string()
        } else {
            ANSWER.to_string()
        })
    })
}

fn models(claude: &ClaudeToday) -> Vec<String> {
    let name = |call: &Value| call["model"].as_str().unwrap_or_default().to_string();
    claude.calls().iter().map(name).collect()
}

// --- 1: a real name goes out though nobody picked one ------------------------

/// How an instance stands when nobody has picked a model: no row at all, or the rows the first setup leaves (the
/// link, and no model). `AGENT_MODEL` is what `infra/.env.example` ships. Whatever asks, the company hears a name it
/// knows.
async fn nobody_picked(stored: bool) -> Office {
    let office = office().await;
    if stored {
        office.picks(DefaultAiRole::TeamAgent, None).await;
        office.picks(DefaultAiRole::Summary, None).await;
    }
    office
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn cometto_answers_though_nobody_picked_a_model() {
    for stored in [false, true] {
        let office = nobody_picked(stored).await;
        let claude = ClaudeToday::open(NO_THOUGHT, everything()).await;
        let w = office.worker(&claude, |_| {}).await;
        office.cometto_answers(&w).await;
        assert_eq!(claude.turned_away(), [""; 0], "rows stored: {stored}");
        assert_eq!(models(&claude), [THE_MODEL], "rows stored: {stored}");
        let ledger = office.ledger().await;
        assert_eq!(ledger.len(), 1);
        assert_eq!(ledger[0].1, THE_MODEL, "the ledger names what answered");
        reset_instance(&office.su).await;
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_agent_and_its_first_greeting_do_too() {
    for stored in [false, true] {
        let office = nobody_picked(stored).await;
        let claude = ClaudeToday::open(NO_THOUGHT, everything()).await;
        let w = office.worker(&claude, |_| {}).await;
        office.an_agent_answers_and_greets(&w).await;
        assert_eq!(claude.turned_away(), [""; 0], "rows stored: {stored}");
        assert_eq!(models(&claude), [THE_MODEL; 2], "rows stored: {stored}");
        assert_eq!(office.ledger().await.len(), 2);
        reset_instance(&office.su).await;
    }
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_memory_is_kept_though_nobody_picked_a_model() {
    for stored in [false, true] {
        let office = nobody_picked(stored).await;
        let claude = ClaudeToday::open(NO_THOUGHT, everything()).await;
        let w = office.worker(&claude, |_| {}).await;
        office.the_memory_is_kept(&w).await;
        assert_eq!(claude.turned_away(), [""; 0], "rows stored: {stored}");
        assert_eq!(models(&claude), [THE_MODEL; 4], "rows stored: {stored}");
        reset_instance(&office.su).await;
    }
}

/// The order, and that a made-up name never gets past it: the one asked for → the row's → `AGENT_MODEL` when it
/// is somebody's own word → the company's.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_name_somebody_wrote_goes_out_and_a_made_up_one_never_does() {
    /// (what the job asks for, its source, the row's model, `AGENT_MODEL`) → the name that goes out
    type Case = (
        (&'static str, Option<&'static str>),
        Option<Option<&'static str>>,
        &'static str,
        &'static str,
    );
    const OPUS: &str = "claude-opus-5-6";
    const HAIKU: &str = "claude-haiku-5-5";
    let own = Some("agent");
    let cases: [Case; 9] = [
        ((OPUS, own), Some(Some(HAIKU)), HAIKU, OPUS),
        ((AN_AGENT_ASKS, DEFAULT), Some(Some(OPUS)), HAIKU, OPUS),
        ((AN_AGENT_ASKS, DEFAULT), Some(None), HAIKU, HAIKU),
        ((AN_AGENT_ASKS, DEFAULT), None, HAIKU, HAIKU),
        ((AN_AGENT_ASKS, DEFAULT), None, "hosted-agent", THE_MODEL),
        (
            (AN_AGENT_ASKS, DEFAULT),
            Some(Some("hermes-agent")),
            "hermes-agent",
            THE_MODEL,
        ),
        // a job from before a job said where its model came from
        (
            (AN_AGENT_ASKS, None),
            Some(Some(OPUS)),
            "hermes-agent",
            THE_MODEL,
        ),
        ((AN_AGENT_ASKS, own), Some(Some(OPUS)), " ", THE_MODEL),
        ((" ", DEFAULT), None, "", THE_MODEL),
    ];
    for (n, (job, row, server, goes_out)) in cases.into_iter().enumerate() {
        let office = office().await;
        if let Some(model) = row {
            office.picks(DefaultAiRole::TeamAgent, model).await;
        }
        let claude = ClaudeToday::open(NO_THOUGHT, everything()).await;
        let w = office
            .worker(&claude, |config| config.default_model = server.to_string())
            .await;
        let run = office.asks(office.fx.agent, job, &[], None).await;
        drain(&w).await;
        assert_eq!(models(&claude), [goes_out], "case {n}");
        assert_eq!(office.run(run).await.0, "succeeded", "case {n}");
        reset_instance(&office.su).await;
    }
}

// --- 2: the shape of a question ----------------------------------------------

/// Somebody picked the model, and it thinks before it writes: 1,600 tokens of its own accord, 600 when it is
/// told that little will do. What was asked for so far had room for neither.
async fn it_thinks() -> (Office, ClaudeToday) {
    let office = office().await;
    office
        .picks(DefaultAiRole::TeamAgent, Some(THE_MODEL))
        .await;
    office.picks(DefaultAiRole::Summary, Some(THE_MODEL)).await;
    let claude = ClaudeToday::open(A_THOUGHT, everything()).await;
    (office, claude)
}

/// What each question let it think and write.
fn limits(claude: &ClaudeToday) -> Vec<i64> {
    let limit = |call: &Value| call["max_tokens"].as_i64().unwrap_or_default();
    claude.calls().iter().map(limit).collect()
}

fn effort(call: &Value) -> Option<&str> {
    call["output_config"]["effort"].as_str()
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn cometto_and_an_agent_answer_while_the_model_thinks() {
    let (office, claude) = it_thinks().await;
    let w = office.worker(&claude, |_| {}).await;
    office.cometto_answers(&w).await;
    office.an_agent_answers_and_greets(&w).await;
    assert_eq!(claude.turned_away(), [""; 0]);
    let calls = claude.calls();
    assert_eq!(calls.len(), 3, "nothing is asked twice");
    assert_eq!(limits(&claude), [3_000, 9_216, 9_216]);
    assert!(
        calls.iter().all(|call| effort(call).is_none()),
        "how much it thinks for a person is its own business"
    );
    let paid: i64 = office.ledger().await.iter().map(|row| row.2).sum();
    assert_eq!(paid, claude.billed(), "the thoughts are in the ledger too");
    reset_instance(&office.su).await;
}

#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_memory_is_kept_while_the_model_thinks_and_the_day_is_charged_what_it_cost() {
    let (office, claude) = it_thinks().await;
    let w = office.worker(&claude, |_| {}).await;
    office.the_memory_is_kept(&w).await;
    assert_eq!(claude.turned_away(), [""; 0]);
    let calls = claude.calls();
    assert_eq!(calls.len(), 4);
    assert_eq!(limits(&claude), [5_596, 4_136, 4_496, 4_496]);
    assert!(
        calls.iter().all(|call| effort(call) == Some("low")),
        "work nobody waits for thinks as little as it can: {calls:?}"
    );
    assert_eq!(
        tokens_used_today(&office.su, office.fx.ws).await,
        claude.billed(),
        "a night's verdict was reserved at 40 tokens and costs a thought"
    );
    reset_instance(&office.su).await;
}

/// An answer that meets its limit comes as far as it was written; one that meets the clock does not come at all. So the
/// limit has to be first. Everything is ten times faster here: the clocks the worker is shipped with, and a model that
/// writes 100 tokens a second.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_long_answer_meets_its_limit_before_the_clock() {
    for (words, come) in [(2_400, 2_400), (5_000, 2_600)] {
        let office = office().await;
        office
            .picks(DefaultAiRole::TeamAgent, Some(THE_MODEL))
            .await;
        let says: Says = Arc::new(move |_| Reply::Text("가".repeat(words)));
        let claude = ClaudeToday::open((400, 400), says).await;
        claude.writes_at(1_000);
        let hurried = |config: &mut WorkerConfig| {
            config.team_ai_model_timeout /= 10;
            config.team_ai_request_deadline /= 10;
        };
        let w = office.worker(&claude, hurried).await;
        let run = office.asks_cometto().await;
        drain(&w).await;
        assert_eq!(office.run(run).await.0, "succeeded", "of {words}");
        let said = office.said_by(office.cometto).await;
        assert_eq!(said.len(), 1);
        assert_eq!(said[0].matches('가').count(), come, "of {words}");
        assert_eq!(
            said[0].ends_with("[응답이 끊김]"),
            come < words,
            "of {words}"
        );
        assert_eq!(limits(&claude), [3_000]);
        reset_instance(&office.su).await;
    }
}

/// Of a call the clock cut off nobody says what it cost. It may have written up to its limit by then, and a day's
/// ceiling has to stop at what was spent.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn a_call_the_clock_cut_off_is_counted_at_all_it_asked_for() {
    let (office, claude) = it_thinks().await;
    claude.writes_at(100);
    let hurried = |config: &mut WorkerConfig| {
        config.team_ai_model_timeout = std::time::Duration::from_millis(500);
    };
    let w = office.worker(&claude, hurried).await;
    let run = office.asks_cometto().await;
    drain(&w).await;
    assert_eq!(limits(&claude), [3_000]);
    assert_eq!(office.run(run).await.0, "failed");
    let rows = office.rows_of(run).await;
    assert_eq!(rows.len(), 1, "{rows:?}");
    assert_eq!(rows[0], (3_000, true), "all of its limit, and a guess");
    reset_instance(&office.su).await;
}

/// An agent of the team answers for as long as one whole call may last, and then it is cut off in the middle of a
/// sentence. Asked again it would write as much and be cut off again, eight times: what it wrote stays, marked, and what
/// it may have cost is in the ledger.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn an_answer_cut_off_half_way_stands_and_is_not_asked_for_again() {
    let office = office().await;
    office
        .picks(DefaultAiRole::TeamAgent, Some(THE_MODEL))
        .await;
    let says: Says = Arc::new(|_| Reply::Text("가".repeat(5_000)));
    let mut claude = ClaudeToday::open(NO_THOUGHT, says).await;
    claude.writes_at(1_000);
    claude.whole_call = std::time::Duration::from_millis(1_500);
    let w = office.worker(&claude, |_| {}).await;
    let asked = (AN_AGENT_ASKS, DEFAULT);
    let run = office.asks(office.fx.agent, asked, &[], None).await;
    let stats = drain(&w).await;
    assert_eq!((stats.claimed, stats.failed), (1, 1), "{stats:?}");

    let (outbox, attempts): (String, i32) = sqlx::query_as(
        "SELECT status::text, attempts FROM outbox WHERE kind = 'agent_job' AND payload->>'run_id' = $1",
    )
    .bind(run.to_string())
    .fetch_one(&office.su)
    .await
    .unwrap();
    assert_eq!(
        (outbox.as_str(), attempts),
        ("failed", 1),
        "its job is over"
    );
    assert_eq!(limits(&claude), [9_216], "asked once");

    let (status, error) = office.run(run).await;
    assert_eq!(
        (status.as_str(), &error["code"]),
        ("failed", &json!("provider_failed"))
    );
    let (body, stream): (String, Value) = sqlx::query_as(
        "SELECT body, props->'momo.stream' FROM message WHERE run_id = $1 AND deleted_at IS NULL",
    )
    .bind(run)
    .fetch_one(&office.su)
    .await
    .expect("one message");
    let written = body.matches('가').count();
    assert!(
        (1..5_000).contains(&written) && written == body.chars().count(),
        "what it wrote and nothing else: {body}"
    );
    assert_eq!(stream["streaming"], json!(false), "{stream}");
    assert_eq!(stream["outcome"], json!("failed"), "{stream}");
    assert_ne!(
        stream["provisional"],
        json!(true),
        "nothing follows: {stream}"
    );
    assert_eq!(office.rows_of(run).await, [(9_216, true)]);
    reset_instance(&office.su).await;
}

/// Its thought took everything it was given, or it would not go on: that is an answer, and it is not asked
/// again. The person reads the line they always read then, and never the half that was written.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn what_says_nothing_is_not_asked_again_and_is_paid_for() {
    const HALF: &str = "여기까지는 쓸 수 있는데";
    for (thought, says) in [
        ((1_000_000, 1_000_000), everything()),
        (NO_THOUGHT, Arc::new(|_: &Value| Reply::Refusal("")) as Says),
        (
            NO_THOUGHT,
            Arc::new(|_: &Value| Reply::Refusal(HALF)) as Says,
        ),
    ] {
        let office = office().await;
        office
            .picks(DefaultAiRole::TeamAgent, Some(THE_MODEL))
            .await;
        let claude = ClaudeToday::open(thought, says).await;
        let w = office.worker(&claude, |_| {}).await;

        let run = office.asks_cometto().await;
        drain(&w).await;
        assert_eq!(claude.calls().len(), 1, "코메토 asks once");
        assert_eq!(office.run(run).await.0, "failed");
        assert_eq!(office.paid_for(run).await, claude.billed());
        let said = office.said_by(office.cometto).await;
        assert!(
            said.len() == 1 && !said[0].is_empty() && !said[0].contains(HALF),
            "{said:?}"
        );

        claude.forget();
        let asked = (AN_AGENT_ASKS, DEFAULT);
        let run = office.asks(office.fx.agent, asked, &[], None).await;
        let stats = drain(&w).await;
        assert_eq!(claude.calls().len(), 1, "an agent asks once");
        assert_eq!((stats.claimed, stats.failed), (1, 1), "{stats:?}");
        assert_eq!(office.run(run).await.0, "failed");
        let said = office.said_by(office.fx.agent).await;
        assert!(
            said.iter().all(|line| !line.contains(HALF))
                && said.last().map(String::as_str) == Some(degraded_provider_message()),
            "{said:?}"
        );
        assert_eq!(office.paid_for(run).await, claude.billed());

        claude.forget();
        for line in ["금요일에 배포해요", "좋아요", "그럼 그렇게 해요"] {
            post(&office.wp, &office.fx, office.fx.human, line).await;
        }
        let day = w.summary_sweep().await;
        assert_eq!((day.llm_calls, day.failures), (1, 1), "{day:?}");
        assert!(digests(&office.su, office.fx.channel).await.is_empty());
        // A thought costs what it cost; a refusal, that little, still half of what was set aside (L-4).
        let charged = tokens_used_today(&office.su, office.fx.ws).await;
        if thought == NO_THOUGHT {
            assert!(charged >= claude.billed(), "{charged}");
        } else {
            assert_eq!(charged, claude.billed());
        }
        let rests = w.summary_state().rests_until(office.fx.channel);
        let rests = rests
            .expect("it rests")
            .duration_since(std::time::Instant::now());
        assert!(
            rests.as_secs() > 5 * 3600,
            "and not asked again in minutes: {rests:?}"
        );
        reset_instance(&office.su).await;
    }
}

/// The agent has said something since it was asked, so the conversation ends with its own words; and after a tool
/// it goes on from what the tool gave. Either way the last word is the person's side.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn the_last_word_is_never_the_agents_own() {
    let office = office().await;
    office
        .picks(DefaultAiRole::TeamAgent, Some(THE_MODEL))
        .await;
    let claude = ClaudeToday::open(NO_THOUGHT, everything()).await;
    let w = office.worker(&claude, |_| {}).await;
    let asked = (AN_AGENT_ASKS, DEFAULT);
    let since = Some("잠깐만요, 보고 올게요.");
    let run = office.asks(office.fx.agent, asked, &[], since).await;
    drain(&w).await;
    assert_eq!(claude.turned_away(), [""; 0]);
    assert_eq!(office.run(run).await.0, "succeeded");
    let calls = claude.calls();
    let messages = calls[0]["messages"].as_array().unwrap();
    assert_eq!(
        messages.last().map(|message| &message["role"]),
        Some(&json!("user")),
        "{messages:?}"
    );
    assert!(
        messages.iter().any(|message| message["role"] == "assistant"
            && message["content"] == "잠깐만요, 보고 올게요."),
        "and what it said is still there: {messages:?}"
    );
    reset_instance(&office.su).await;
}

/// The search 코메토 offers is one the model has, whichever model of the company was picked.
#[tokio::test]
#[ignore = "requires an isolated PostgreSQL 18 (see module docs)"]
async fn every_model_of_the_company_takes_what_cometto_and_the_memory_ask() {
    for name in claude_today::names() {
        let office = office().await;
        office.picks(DefaultAiRole::TeamAgent, Some(name)).await;
        let claude = ClaudeToday::open(A_THOUGHT, everything()).await;
        let w = office.worker(&claude, |_| {}).await;
        office.cometto_answers(&w).await;
        for line in ["금요일에 배포해요", "좋아요", "그럼 그렇게 해요"] {
            post(&office.wp, &office.fx, office.fx.human, line).await;
        }
        let day = w.summary_sweep().await;
        assert_eq!((day.windows, day.failures), (1, 0), "{name}: {day:?}");
        assert_eq!(claude.turned_away(), [""; 0], "{name}");
        assert_eq!(models(&claude), [name; 2]);
        let searches = claude.calls()[0]["tools"]
            .as_array()
            .into_iter()
            .flatten()
            .filter(|tool| {
                tool["type"]
                    .as_str()
                    .is_some_and(|t| t.starts_with("web_search_"))
            })
            .count();
        assert_eq!(searches, 1, "{name}: the search is on offer");
        reset_instance(&office.su).await;
    }
}
