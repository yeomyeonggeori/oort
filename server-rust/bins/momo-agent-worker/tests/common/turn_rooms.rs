//! The rooms the ADR-0245 suites (#8097) measure in: a workspace full of people and agents, what the send
//! route writes when somebody presses send, and the **shipped worker binary** as a child process — so a test
//! can kill it between two instructions, ask it to stop, or run two of them, and what it leaves behind is
//! what a machine would have left behind.
//!
//! The model it talks to is always [`super::slow_model::SlowModel`], over real HTTP on the loopback.

// a test file takes the parts of this module it needs; the others are another file's
#![allow(dead_code)]

use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Arc;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger};
use momo_db::{with_tenant_tx, PgPool};
use momo_messaging::{send_message_in_tx, NewMessage};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::{seal_bearer, upsert_link, LinkCredential};
use momo_test_support::{database_url, momo_app_pool_with_max, momo_worker_password};
use serde_json::json;
use tokio::sync::Barrier;
use uuid::Uuid;

use super::slow_model::SlowModel;

pub const MASTER_KEY: &str = "conformance-8097-turns-master-key-0123456789";
const BEARER: &str = "sk-conformance-8097-turns-a1b2c3";
/// The tool a card is raised with. Only the workspace's helper is given it.
pub const PROPOSE: &str = "workspace_action_propose";

/// A claim looks at every tenant's jobs, and the model links are the whole instance's: put both back to
/// nothing before a test, so another suite's leftovers are not its business.
pub async fn sweep(su: &PgPool) {
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(su)
    .await
    .expect("sweep the jobs of other suites");
    for table in [
        "provider_default_ai",
        "provider_link_chain",
        "provider_link",
    ] {
        sqlx::query(&format!("DELETE FROM {table}"))
            .execute(su)
            .await
            .expect("empty an instance table");
    }
}

/// The instance's one model link points at `model`.
pub async fn link(su: &PgPool, model: &SlowModel, owner: Uuid) {
    link_with(su, model, owner, BEARER).await;
}

/// The same, with a key of the company whose answers count their web searches.
pub async fn link_that_searches(su: &PgPool, model: &SlowModel, owner: Uuid) {
    let key = LinkCredential::AnthropicKey("sk-ant-conformance-8097-z9y8x7".to_string());
    link_with(su, model, owner, &key.to_sealed_plaintext()).await;
}

async fn link_with(su: &PgPool, model: &SlowModel, owner: Uuid, key: &str) {
    let sealed = seal_bearer(key, MASTER_KEY).expect("seal the key");
    let mut conn = su.acquire().await.expect("a connection");
    upsert_link(
        &mut conn,
        &model.model_url(),
        &sealed,
        "external-hermes",
        owner,
    )
    .await
    .expect("the team's model link");
}

pub struct Room {
    pub workspace: Uuid,
    pub owner: Uuid,
    pub channel: Uuid,
    pub channel_name: String,
    /// The workspace's own helper: every request to it stands in one line.
    pub helper: Uuid,
    /// Agents of the team, one line each.
    pub agents: Vec<Uuid>,
    pub people: Vec<Uuid>,
}

pub async fn member(su: &PgPool, workspace: Uuid, kind: &str, role: &str, name: &str) -> Uuid {
    let id = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO member (id, workspace_id, kind, status, display_name, handle) \
         VALUES ($1, $2, $3::member_kind, 'active', $4, $5)",
    )
    .bind(id)
    .bind(workspace)
    .bind(kind)
    .bind(name)
    .bind(format!("m{}", &id.simple().to_string()[..12]))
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
    if kind == "agent" {
        sqlx::query(
            "INSERT INTO agent (member_id, workspace_id, model, base_url, max_concurrent_runs, max_run_steps) \
             VALUES ($1, $2, 'gpt-turns', 'https://gateway.invalid/v1', 4, 50)",
        )
        .bind(id)
        .bind(workspace)
        .execute(su)
        .await
        .expect("agent");
    }
    id
}

impl Room {
    /// A workspace with one public channel, `people` people who may approve cards, `agents` agents and the
    /// workspace's helper, provisioned by the shipped function.
    pub async fn open(su: &PgPool, app: &PgPool, people: usize, agents: usize) -> Room {
        let workspace = Uuid::new_v4();
        sqlx::query("INSERT INTO workspace (id, slug, name) VALUES ($1, $2, $2)")
            .bind(workspace)
            .bind(workspace.to_string())
            .execute(su)
            .await
            .expect("workspace");
        let owner = member(su, workspace, "human", "owner", "오너").await;
        let mut room = Room {
            workspace,
            owner,
            channel: Uuid::new_v4(),
            channel_name: format!("turns-{}", &workspace.simple().to_string()[..8]),
            helper: Uuid::nil(),
            agents: Vec::new(),
            people: Vec::new(),
        };
        for n in 0..people {
            room.people
                .push(member(su, workspace, "human", "admin", &format!("사람 {n}")).await);
        }
        for n in 0..agents {
            room.agents
                .push(member(su, workspace, "agent", "member", &format!("에이전트 {n}")).await);
        }
        room.helper = with_tenant_tx(app, workspace, move |conn| {
            Box::pin(async move {
                momo_workspace_actions::team_ai::enable_in_tx(conn, workspace, owner).await
            })
        })
        .await
        .expect("the helper is provisioned");
        sqlx::query(
            "INSERT INTO channel (id, workspace_id, kind, name) VALUES ($1, $2, 'public', $3)",
        )
        .bind(room.channel)
        .bind(workspace)
        .bind(&room.channel_name)
        .execute(su)
        .await
        .expect("channel");
        sqlx::query(
            "INSERT INTO channel_seq (channel_id, workspace_id, last_seq) VALUES ($1, $2, 0)",
        )
        .bind(room.channel)
        .bind(workspace)
        .execute(su)
        .await
        .expect("channel_seq");
        let seated = [owner, room.helper]
            .into_iter()
            .chain(room.people.iter().copied())
            .chain(room.agents.iter().copied());
        for id in seated {
            sqlx::query(
                "INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)",
            )
            .bind(workspace)
            .bind(room.channel)
            .bind(id)
            .execute(su)
            .await
            .expect("membership");
        }
        room
    }

    /// The operator's Hermes takes a seat: an agent pinned to the operator's own link.
    pub async fn seat_hermes(&self, su: &PgPool) -> Uuid {
        let hermes = member(su, self.workspace, "agent", "member", "Hermes").await;
        sqlx::query(
            "INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) \
             VALUES ($1, $2, 'operator_env', $3)",
        )
        .bind(hermes)
        .bind(self.workspace)
        .bind(self.owner)
        .execute(su)
        .await
        .expect("the operator's Hermes");
        hermes
    }

    /// Person `who` writes to `agents` in one message. `what` is the kind of request the fake model knows
    /// (`short` · `big` · `card` · `draw`; with `tool` the agent itself is given the tool that raises a card).
    pub fn ask(&self, who: usize, what: &str, agents: &[Uuid]) -> Ask {
        let mark = format!("{what}-{}", &Uuid::new_v4().simple().to_string()[..8]);
        Ask {
            workspace: self.workspace,
            channel: self.channel,
            author: self.people[who],
            helper: self.helper,
            agents: agents.to_vec(),
            text: match what {
                "big" => format!("[[{mark}]] 오래 걸리는 조사 부탁해요"),
                "card" => format!("[[{mark}]] 회의 채널 만들어 주세요. 의견도 하나씩 주세요"),
                "draw" => format!("[[{mark}]] 파란 고양이 그려 주세요"),
                _ => format!("[[{mark}]] 한 줄로 답해 주세요"),
            },
            mark,
        }
    }
}

#[derive(Clone)]
pub struct Ask {
    workspace: Uuid,
    channel: Uuid,
    author: Uuid,
    helper: Uuid,
    agents: Vec<Uuid>,
    text: String,
    pub mark: String,
}

/// A request that has been sent: the person, the kind, and the run of each agent it named.
pub struct Sent {
    pub workspace: Uuid,
    pub channel: Uuid,
    pub author: Uuid,
    pub mark: String,
    pub trigger: Uuid,
    pub runs: Vec<Uuid>,
}

/// What the send route writes for one message, in one transaction: the message, and for every agent it
/// names a run and that run's job.
pub async fn send(app: &PgPool, ask: Ask) -> Sent {
    let Ask {
        workspace,
        channel,
        author,
        helper,
        agents,
        text,
        mark,
    } = ask;
    let armed = mark.starts_with("tool-");
    let (trigger, runs) = with_tenant_tx(app, workspace, move |conn| {
        let (agents, text) = (agents.clone(), text.clone());
        Box::pin(async move {
            let said = send_message_in_tx(
                conn,
                workspace,
                NewMessage::text(channel, author, text.clone()),
            )
            .await?
            .message;
            let mut runs = Vec::new();
            for agent in agents {
                let run = create_agent_run_in_tx(
                    conn,
                    workspace,
                    NewAgentRun {
                        channel_id: channel,
                        trigger: RunTrigger::Mention {
                            message_id: said.id,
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
                let tools: &[&str] = if agent == helper {
                    &[PROPOSE]
                } else if armed {
                    &[momo_agent::tools::WORK_SESSION_END]
                } else {
                    &[]
                };
                emit_outbox(
                    &mut *conn,
                    workspace,
                    OutboxKind::AgentJob,
                    "publish",
                    &json!({
                        "run_id": run.id,
                        "workspace_id": workspace,
                        "channel_id": channel,
                        "agent_member_id": agent,
                        "author_member_id": author,
                        "trigger_message_id": said.id,
                        "trigger_message_seq": said.seq,
                        "model": "gpt-turns",
                        "prompt": text,
                        "recent_messages": [{
                            "message_id": said.id, "channel_id": channel, "seq": said.seq,
                            "author_member_id": author, "author_kind": "human",
                            "author_display": "사람", "type": "text", "body": text,
                        }],
                        "enabled_tools": tools,
                        "max_output_tokens": 256,
                        "depth": 0,
                        "delivery": "worker",
                        "created_from": "server.message_send.agent_mention.v0",
                    }),
                    Some(agent),
                )
                .await
                .map_err(momo_db::DbError::from)?;
                runs.push(run.id);
            }
            Ok((said.id, runs))
        })
    })
    .await
    .expect("send a request");
    Sent {
        workspace,
        channel,
        author,
        mark,
        trigger,
        runs,
    }
}

/// Everybody presses send at the same instant.
pub async fn send_together(asks: Vec<Ask>) -> Vec<Sent> {
    let pool = momo_app_pool_with_max(asks.len() as u32).await;
    let gate = Arc::new(Barrier::new(asks.len()));
    let sending: Vec<_> = asks
        .into_iter()
        .map(|ask| {
            let (pool, gate) = (pool.clone(), gate.clone());
            tokio::spawn(async move {
                gate.wait().await;
                send(&pool, ask).await
            })
        })
        .collect();
    let mut sent = Vec::new();
    for one in sending {
        sent.push(one.await.expect("the sender finished"));
    }
    pool.close().await;
    sent
}

// --- the worker, as it ships ---------------------------------------------------------------------

/// One running worker process, its log in a file.
pub struct Worker {
    child: Child,
    log: PathBuf,
}

impl Drop for Worker {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        let _ = std::fs::remove_file(&self.log);
    }
}

/// `DATABASE_URL`, as the worker's own role.
pub fn worker_database_url() -> String {
    let url = database_url();
    let from = url.find("://").expect("a URL with a scheme") + 3;
    let to = url.find('@').expect("a URL with a user") + 1;
    format!(
        "{}momo_worker:{}@{}",
        &url[..from],
        momo_worker_password(),
        &url[to..]
    )
}

impl Worker {
    /// Start one on `model` and wait until it takes work. `set` adds to (or replaces) its environment.
    pub async fn start(model: &SlowModel, set: &[(&str, String)]) -> Worker {
        let log = std::env::temp_dir().join(format!("worker-{}.log", Uuid::new_v4().simple()));
        let out = std::fs::File::create(&log).expect("the worker's log file");
        let program = std::env::var("TURN_WORKER_BIN")
            .unwrap_or_else(|_| env!("CARGO_BIN_EXE_momo-agent-worker").to_string());
        let mut command = Command::new(program);
        command
            .env_clear()
            .env("NO_COLOR", "1")
            .env("RUST_LOG", "info")
            .env("WORKER_DATABASE_URL", worker_database_url())
            .env("PROVIDER_LINK_MASTER_KEY", MASTER_KEY)
            .env("AGENT_PROVIDER_ALLOW_LOCAL_LOOPBACK", "1")
            // the operator's Hermes, declared as a picture needs it
            .env("HERMES_BASE_URL", model.hermes_url())
            .env(
                "HERMES_API_KEY",
                "hermes-conformance-bearer-for-the-8097-turns",
            )
            .env("OORT_COHOSTED_AGENT_TOOLS_LOCKED", "1")
            .env("OORT_COHOSTED_AGENT_IMAGE_TOOL", "1")
            .env("OORT_HOSTED_MEDIA_STRICT", "1")
            .env("TEAM_AI_HERMES_DAILY_CAP", "100")
            // the memory loops ask the model too, about every tenant of the database: not what is tested here
            .env("MEMORY_SUMMARY_ENABLED", "0")
            .env("MEMORY_CONSOLIDATE_ENABLED", "0")
            .env("MEMORY_EMBED_ENABLED", "0")
            .envs(set.iter().map(|(name, value)| (*name, value.as_str())))
            .stdout(Stdio::from(out.try_clone().expect("a second handle")))
            .stderr(Stdio::from(out));
        let child = command.spawn().expect("the worker binary starts");
        let mut worker = Worker { child, log };
        let deadline = Instant::now() + Duration::from_secs(60);
        while !worker.text().contains("agent worker starting") {
            if let Ok(Some(status)) = worker.child.try_wait() {
                panic!("the worker stopped at boot ({status}): {}", worker.text());
            }
            assert!(Instant::now() < deadline, "the worker never started");
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        worker
    }

    /// Everything it has logged so far.
    pub fn text(&self) -> String {
        std::fs::read_to_string(&self.log).unwrap_or_default()
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    /// SIGKILL: the process is gone between two instructions.
    pub fn kill(&mut self) {
        self.child.kill().expect("kill the worker");
        self.child.wait().expect("the worker is gone");
    }

    /// SIGTERM, as a deployment sends it.
    pub fn ask_to_stop(&self) {
        self.signal("TERM");
    }

    /// The process stands still, and so does nothing else: its leases run on.
    pub fn fall_asleep(&self) {
        self.signal("STOP");
    }

    pub fn wake_up(&self) {
        self.signal("CONT");
    }

    fn signal(&self, name: &str) {
        let sent = Command::new("sh")
            .args(["-c", &format!("kill -{name} {}", self.child.id())])
            .status()
            .expect("send the signal");
        assert!(sent.success());
    }

    /// Wait until the process has ended by itself, and say how long that took; `None` when it did not within `patience`.
    pub async fn leaves(&mut self, patience: Duration) -> Option<Duration> {
        let since = Instant::now();
        while since.elapsed() < patience {
            if let Ok(Some(_)) = self.child.try_wait() {
                return Some(since.elapsed());
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        None
    }

    /// Wait until it has logged `line`.
    pub async fn says(&self, line: &str) {
        let deadline = Instant::now() + Duration::from_secs(30);
        while !self.text().contains(line) {
            assert!(
                Instant::now() < deadline,
                "never said: {line}\n{}",
                self.text()
            );
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }
}

// --- what came of it -----------------------------------------------------------------------------

/// One run, as the database tells it.
#[derive(Debug)]
pub struct Told {
    pub run: Uuid,
    pub status: String,
    pub asked: DateTime<Utc>,
    pub taken: Option<DateTime<Utc>>,
    /// The first thing its agent said under the person's message, and how many things it said.
    pub answered: Option<DateTime<Utc>>,
    pub answers: i64,
    /// A job of it is still to be done.
    pub unfinished: bool,
}

impl Told {
    pub fn over(&self) -> bool {
        !self.unfinished
            && matches!(
                self.status.as_str(),
                "succeeded" | "failed" | "cancelled" | "timed_out" | "awaiting_approval"
            )
    }

    pub fn waited(&self) -> Option<f64> {
        self.answered
            .map(|at| (at - self.asked).as_seconds_f64().max(0.0))
    }
}

/// [`Told`]'s columns, in the order `told` selects them.
type ToldRow = (
    Uuid,
    String,
    DateTime<Utc>,
    Option<DateTime<Utc>>,
    Option<DateTime<Utc>>,
    i64,
    bool,
);

pub async fn told(su: &PgPool, sent: &[Sent]) -> Vec<Told> {
    let runs: Vec<Uuid> = sent.iter().flat_map(|one| one.runs.clone()).collect();
    let rows: Vec<ToldRow> = sqlx::query_as(
        "SELECT r.id AS run, r.status::text AS status, m.created_at AS asked, r.started_at AS taken, \
                said.first AS answered, said.many AS answers, \
                EXISTS (SELECT 1 FROM outbox o \
                         WHERE o.workspace_id = r.workspace_id AND o.kind = 'agent_job' \
                           AND o.status IN ('pending', 'processing') \
                           AND lower(o.payload->>'run_id') = r.id::text) AS unfinished \
           FROM agent_run r \
           JOIN message m ON m.id = r.trigger_message_id \
           CROSS JOIN LATERAL ( \
                SELECT min(a.created_at) AS first, count(*) AS many FROM message a \
                 WHERE a.workspace_id = r.workspace_id AND a.root_id = m.id \
                   AND a.author_member_id = r.agent_member_id AND a.deleted_at IS NULL) said \
          WHERE r.id = ANY($1)",
    )
    .bind(&runs)
    .fetch_all(su)
    .await
    .expect("what came of the runs");
    rows.into_iter()
        .map(
            |(run, status, asked, taken, answered, answers, unfinished)| Told {
                run,
                status,
                asked,
                taken,
                answered,
                answers,
                unfinished,
            },
        )
        .collect()
}

/// Wait until every request has come to its end.
pub async fn until_over(su: &PgPool, sent: &[Sent], within: Duration) -> Vec<Told> {
    let deadline = Instant::now() + within;
    loop {
        let now = told(su, sent).await;
        if now.iter().all(Told::over) {
            return now;
        }
        assert!(
            Instant::now() < deadline,
            "some requests never ended: {:#?}",
            now.iter().filter(|run| !run.over()).collect::<Vec<_>>()
        );
        tokio::time::sleep(Duration::from_millis(25)).await;
    }
}

/// How many of the worker's transactions stand waiting for a lock right now.
pub async fn waiting_for_a_lock(su: &PgPool) -> i64 {
    sqlx::query_scalar(
        "SELECT count(*) FROM pg_stat_activity \
          WHERE usename = 'momo_worker' AND datname = current_database() \
            AND wait_event_type = 'Lock'",
    )
    .fetch_one(su)
    .await
    .expect("pg_stat_activity")
}

pub async fn until_waiting(su: &PgPool, n: i64) {
    let deadline = Instant::now() + Duration::from_secs(30);
    while waiting_for_a_lock(su).await < n {
        assert!(
            Instant::now() < deadline,
            "the worker's transaction {n} never stood waiting"
        );
        tokio::time::sleep(Duration::from_millis(5)).await;
    }
}
