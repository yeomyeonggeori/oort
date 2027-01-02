//! #8099 (ADR-0135 증보 2027-01-02 KR) — the team's keys as one list: who is asked next, and what is never sent again.
//!
//! DB-backed and `#[ignore]`d like its siblings; run against an isolated `pgvector/pgvector:pg18`:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo \
//!   cargo test -p momo-agent-worker --test momo_agent_worker_integration key_relay_pg:: -- --ignored --test-threads=1
//! ```
//!
//! The companies are `common/companies.rs`, a loopback. The worker, the choice of the wire and the wires are the shipped
//! ones. What a real company does stays `runtime-unverified`.
//!
//! | test | what turns it red |
//! |---|---|
//! | `closed_it_asks_what_it_always_asked` | the look at the switch in `relay_first` |
//! | `a_refused_key_hands_on_and_is_left_out_next_time` | 401 or an empty balance in `fault_of`; `note_refused` |
//! | `every_key_is_asked_once` | going back to a key; `in_codes` |
//! | `what_has_begun_is_never_asked_for_again` | `note_began`, for `message_start` too; `signs.began()` in `fault_of` |
//! | `a_lost_answer_is_made_good_once` | `relay.no_answer` |
//! | `so_many_a_minute_waits_once_and_is_not_held_against_the_key` | `relay.waited`; `wait_that_fits` |
//! | `what_says_no_ends_it` | a 403 among what opens the next key; a bare 402 in `note_refused` |
//! | `an_overloaded_model_has_the_next_one_of_its_company_answer` | `step_down`; `asked_again`; `only_asked` |
//! | `nobody_dearer_is_asked` | the prices in `stand_ins`; `no_dearer` |
//! | `nobody_hears_what_was_not_allowed` | `may_hear_it`, and those who left in it |
//! | `leave_taken_back_while_it_waits_ends_it` | `may_go_out` before each of the three that go to the same company |
//! | `what_runs_by_itself_keeps_to_one_company_a_round` | `same_company: true` in `call_model`; `picks_by_recipient` for what is not a channel's summary |
//! | `nobody_else_is_asked_whether_to_speak` | the `false` in `listen_model`; `same_company` of the question |
//! | `a_change_that_cannot_be_written_down_is_not_made` | the result of `write_the_move_down` |
//! | `kept_to_a_model_nobody_wrote_down` | the first key's model in `plan` |
//! | `four_at_once_try_a_refused_key_once` | `retry_at <= now()` in `claim_retry` |
//! | `the_word_about_an_old_key_says_nothing_of_the_new` | `LIVE_KEYS` in `note_refused` |

#![allow(dead_code, unused_imports)]

include!("common/memory_harness.rs");

use chrono::{DateTime, Duration as ChronoDuration, Utc};
use momo_agent::memory_cons as cons;
use serde_json::{json, Value};

include!("common/consolidate_helpers.rs");

use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger, WELCOME_JOB_CREATED_FROM};
use momo_outbox::{emit_outbox, OutboxKind};
use momo_settings::chain::{replace_chain_entries, ChainWriteEntry};
use momo_settings::key_relay::{self, KeyStatus};
use momo_settings::model_vault::ModelEnvelopeColumns;
use momo_settings::{LinkCredential, StoredProviderLink};
use momo_workspace_actions::team_ai;

#[path = "common/companies.rs"]
mod companies;
use companies::{claude_error, Companies, Does, CLAUDE, OPENAI, OPENROUTER};

const ANSWER: &str = "네, 정리해 뒀어요.";
const OPUS: &str = "claude-opus-5-6";
const SONNET: &str = "claude-sonnet-5-6";
const HAIKU: &str = "claude-haiku-5-5";
const GPT: &str = "gpt-6.2-sol";

fn answers() -> Does {
    Does::Says(ANSWER.to_string())
}

fn refuses(status: u16, kind: &str, message: &str) -> Does {
    Does::Refuses(status, claude_error(kind, message), None)
}

/// So many a minute, and for how long.
fn a_minute(after: Option<u64>) -> Does {
    let words = "This request would exceed your organization's rate limit";
    Does::Refuses(429, claude_error("rate_limit_error", words), after)
}

fn rejected() -> Does {
    refuses(401, "authentication_error", "invalid x-api-key")
}

// --- the place ---------------------------------------------------------------

/// Everything the server asks a model for.
#[derive(Clone, Copy, PartialEq, Debug)]
enum Who {
    Cometto,
    Agent,
    Greeting,
    Summary,
}

const EVERYBODY: [Who; 4] = [Who::Cometto, Who::Agent, Who::Greeting, Who::Summary];

struct Office {
    su: PgPool,
    wp: PgPool,
    fx: Fx,
    cometto: Uuid,
    world: Companies,
    keys: Vec<Uuid>,
}

/// A workspace on an installation with `keys`, in their order: the name of each and its company's address.
async fn office(
    keys: &[(&str, &str)],
    rule: impl Fn(&companies::Asked, usize) -> Does + Send + Sync + 'static,
) -> Office {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    sqlx::query(
        "UPDATE outbox SET status = 'done', processed_at = now() \
          WHERE kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .execute(&su)
    .await
    .unwrap();
    reset_instance(&su).await;
    for table in ["provider_key_state", "provider_model_seen"] {
        let empty = format!("DELETE FROM {table}");
        sqlx::query(&empty).execute(&su).await.unwrap();
    }
    sqlx::query("UPDATE ai_consent_installation SET started_at = NULL")
        .execute(&su)
        .await
        .unwrap();
    let fx = seed(&su).await;
    let (ws, owner) = (fx.ws, fx.human);
    sqlx::query(
        "UPDATE workspace_membership SET role = 'owner' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(ws)
    .bind(owner)
    .execute(&su)
    .await
    .unwrap();
    let cometto = with_tenant_tx(&su, ws, move |conn| {
        Box::pin(async move { team_ai::enable_in_tx(conn, ws, owner).await })
    })
    .await
    .unwrap();
    for (statement, id) in [
        (
            "INSERT INTO membership (workspace_id, channel_id, member_id) SELECT $1, $3, $2",
            cometto,
        ),
        (
            "INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, max_concurrent_runs, max_run_steps) \
             SELECT $2, $1, 'hermes-agent', 'https://gateway.invalid/v1', m.id, 4, 50 FROM member m \
              WHERE m.workspace_id = $1 AND m.kind = 'human' AND $3::uuid IS NOT NULL LIMIT 1",
            fx.agent,
        ),
    ] {
        sqlx::query(statement)
            .bind(ws)
            .bind(id)
            .bind(fx.channel)
            .execute(&su)
            .await
            .unwrap();
    }
    let world = Companies::open(rule).await;
    let mut office = Office {
        wp: momo_worker_pool().await,
        su,
        fx,
        cometto,
        world,
        keys: Vec::new(),
    };
    office.holds(keys).await;
    office
}

impl Office {
    /// No word of a key is anywhere that somebody reads, nor the piece of one that a company said back and was cut.
    async fn tells_nothing_of_a_key(&self, log: &Log) {
        for key in self.world.keys() {
            let key = &key[..12];
            assert!(!log.holds(key), "a piece of a key is in the log");
            let found: i64 = sqlx::query_scalar(
                "SELECT (SELECT count(*) FROM audit_log a WHERE a::text LIKE $1) \
                      + (SELECT count(*) FROM message m WHERE m::text LIKE $1) \
                      + (SELECT count(*) FROM agent_run r WHERE r::text LIKE $1) \
                      + (SELECT count(*) FROM outbox o WHERE o::text LIKE $1) \
                      + (SELECT count(*) FROM provider_key_state s WHERE s::text LIKE $1)",
            )
            .bind(format!("%{key}%"))
            .fetch_one(&self.su)
            .await
            .unwrap();
            assert_eq!(found, 0, "a piece of a key is kept");
        }
    }

    async fn holds(&mut self, keys: &[(&str, &str)]) {
        self.keys.clear();
        let mut chain = Vec::new();
        let mut conn = self.su.acquire().await.unwrap();
        for (position, (name, url)) in keys.iter().enumerate() {
            let key = self.world.key(name);
            let key = match *url == CLAUDE {
                true => LinkCredential::AnthropicKey(key),
                false => LinkCredential::Bearer(key),
            };
            let sealed = seal_bearer(&key.to_sealed_plaintext(), MASTER_KEY).unwrap();
            if position == 0 {
                let head = upsert_link(&mut conn, url, &sealed, "external-hermes", self.fx.human);
                self.keys.push(head.await.unwrap().credential_id);
                continue;
            }
            let id = Uuid::new_v4();
            self.keys.push(id);
            chain.push(ChainWriteEntry {
                id,
                position: position as i32,
                base_url: url.to_string(),
                bearer_ciphertext: Some(sealed),
                mode: "external-hermes".into(),
                enabled: true,
                provider_format: None,
                envelope: ModelEnvelopeColumns::legacy_unmigrated(),
            });
        }
        replace_chain_entries(&mut conn, &chain, self.fx.human)
            .await
            .unwrap();
    }

    fn config(&self) -> WorkerConfig {
        let mut config = memory_config();
        config.key_relay_enabled = true;
        config.claim_batch_size = 10;
        config.memory.extract_items = false;
        config.request_timeout = Duration::from_secs(20);
        config
    }

    fn worker(&self, tune: impl FnOnce(&mut WorkerConfig)) -> AgentWorker {
        let mut config = self.config();
        tune(&mut config);
        let provider = self.world.provider(config.request_timeout);
        AgentWorker::new(self.wp.clone(), provider, config)
    }

    /// One of each, and what its answer says in `props.model_swap`. `None`: nothing was said.
    async fn asks(&self, worker: &AgentWorker, who: Who, model: &str) -> Option<Value> {
        let human = self.fx.human;
        let agent = if who == Who::Cometto {
            self.cometto
        } else {
            self.fx.agent
        };
        let before = self.said(agent).await.len();
        if who == Who::Summary {
            self.picks(DefaultAiRole::Summary, model).await;
            for line in [
                "배포는 금요일 10시에 하죠",
                "릴리스 노트는 제가 써요",
                "롤백 계획도 정리해요",
            ] {
                post(&self.wp, &self.fx, human, line).await;
            }
            let swept = worker.summary_sweep().await;
            return (swept.windows == 1).then_some(Value::Null);
        }
        self.puts(who, agent, model).await;
        for _ in 0..3 {
            if worker.drain_once().await.unwrap().claimed == 0 {
                break;
            }
        }
        let said = self.said(agent).await;
        let (body, props) = said.get(before)?.clone();
        (body == ANSWER).then(|| props["model_swap"].clone())
    }

    /// Somebody asks `agent`, and nobody has taken it up yet.
    async fn puts(&self, who: Who, agent: Uuid, model: &str) {
        let (ws, channel, human) = (self.fx.ws, self.fx.channel, self.fx.human);
        let source = if model.is_empty() {
            "instance_default"
        } else {
            "agent"
        };
        let asked = if model.is_empty() {
            "hermes-agent"
        } else {
            model
        }
        .to_string();
        with_tenant_tx(&self.wp, ws, move |conn| {
            Box::pin(async move {
                let mut job = json!({
                    "workspace_id": ws, "channel_id": channel, "agent_member_id": agent,
                    "author_member_id": human, "model": asked, "model_source": source,
                    "prompt": "오늘 정한 것 정리해 줘",
                });
                let more = if who == Who::Greeting {
                    json!({"welcome_kind": "opener", "created_from": WELCOME_JOB_CREATED_FROM})
                } else {
                    let text = NewMessage::text(channel, human, "오늘 정한 것 정리해 줘");
                    let sent = send_message_in_tx(conn, ws, text).await?.message;
                    let run = NewAgentRun {
                        channel_id: channel,
                        trigger: RunTrigger::Mention {
                            message_id: sent.id,
                            agent_member_id: agent,
                        },
                        parent_run_id: None,
                        max_steps: 50,
                        depth: 0,
                        input: json!({"schema": "momo.agent_run.input.v0", "surface": "mention", "depth": 0}),
                    };
                    let run = create_agent_run_in_tx(conn, ws, run).await?;
                    json!({"run_id": run.id, "trigger_message_id": sent.id, "trigger_message_seq": sent.seq,
                           "recent_messages": [], "enabled_tools": [], "depth": 0, "delivery": "worker",
                           "created_from": "server.message_send.agent_mention.v0"})
                };
                let job_fields = job.as_object_mut().unwrap();
                job_fields.extend(more.as_object().unwrap().clone());
                emit_outbox(&mut *conn, ws, OutboxKind::AgentJob, "publish", &job, Some(agent))
                    .await
                    .map_err(momo_db::DbError::from)?;
                Ok(())
            })
        })
        .await
        .unwrap();
    }

    async fn said(&self, author: Uuid) -> Vec<(String, Value)> {
        sqlx::query_as(
            "SELECT COALESCE(body, ''), props FROM message \
              WHERE workspace_id = $1 AND author_member_id = $2 AND deleted_at IS NULL ORDER BY seq",
        )
        .bind(self.fx.ws)
        .bind(author)
        .fetch_all(&self.su)
        .await
        .unwrap()
    }

    async fn picks(&self, role: DefaultAiRole, model: &str) {
        let mut conn = self.su.acquire().await.unwrap();
        let model = (!model.is_empty()).then_some(model);
        let label = redacted_endpoint_label(CLAUDE);
        upsert_default_ai(&mut conn, role, 0, &label, model, self.fx.human)
            .await
            .unwrap();
    }

    async fn status(&self, at: usize) -> Option<String> {
        sqlx::query_scalar("SELECT status FROM provider_key_state WHERE key_id = $1")
            .bind(self.keys[at])
            .fetch_optional(&self.su)
            .await
            .unwrap()
    }

    /// From here on nothing goes to a company without everybody's leave (ADR-0251).
    async fn asks_for_leave(&self) {
        sqlx::query("SELECT public.ai_consent_start(true)")
            .execute(&self.su)
            .await
            .unwrap();
        let ws = self.fx.ws;
        let phase: String = with_tenant_tx(&self.su, ws, move |conn| {
            Box::pin(async move {
                sqlx::query(
                    "UPDATE workspace SET ai_consent_mode = 'asking', ai_consent_on_at = clock_timestamp() WHERE id = $1",
                )
                .bind(ws)
                .execute(&mut *conn)
                .await?;
                Ok(sqlx::query_scalar("SELECT public.ai_consent_phase($1)")
                    .bind(ws)
                    .fetch_one(conn)
                    .await?)
            })
        })
        .await
        .unwrap();
        assert_eq!(phase, "on");
    }

    async fn asks_for_no_leave(&self) {
        sqlx::query("UPDATE ai_consent_installation SET started_at = NULL")
            .execute(&self.su)
            .await
            .unwrap();
    }

    async fn says(&self, member: Uuid, company: &str, yes: bool) {
        for statement in [
            "DELETE FROM ai_consent WHERE workspace_id = $1 AND member_id = $2 AND recipient_key = $3 AND $4 IS NOT NULL",
            "INSERT INTO ai_consent (workspace_id, member_id, recipient_key, allowed, notice_version, locale, surface) \
             VALUES ($1, $2, $3, $4, 1, 'ko', 'settings')",
        ] {
            sqlx::query(statement)
                .bind(self.fx.ws)
                .bind(member)
                .bind(company)
                .bind(yes)
                .execute(&self.su)
                .await
                .unwrap();
        }
    }

    /// Its company refused this key a moment ago.
    async fn refuse(&self, at: usize) {
        let mut conn = self.su.acquire().await.unwrap();
        key_relay::note_refused(&mut conn, self.keys[at], KeyStatus::Rejected)
            .await
            .unwrap();
    }

    /// As if nobody had been asked yet.
    async fn forgets(&self) {
        sqlx::query("DELETE FROM provider_key_state")
            .execute(&self.su)
            .await
            .unwrap();
        sqlx::query("DELETE FROM mem_digest WHERE workspace_id = $1")
            .bind(self.fx.ws)
            .execute(&self.su)
            .await
            .unwrap();
        self.world.take();
    }

    /// The row of 「기본 AI」 is not in the way of an agent that follows it.
    async fn unpicks(&self) {
        sqlx::query("DELETE FROM provider_default_ai")
            .execute(&self.su)
            .await
            .unwrap();
    }
}

/// Everything that was logged.
#[derive(Clone, Default)]
struct Log(Arc<Mutex<Vec<u8>>>);

impl Log {
    fn takes_all(&self) -> tracing::subscriber::DefaultGuard {
        tracing::subscriber::set_default(
            tracing_subscriber::fmt()
                .with_max_level(tracing::Level::DEBUG)
                .with_writer(self.clone())
                .finish(),
        )
    }

    fn holds(&self, words: &str) -> bool {
        String::from_utf8_lossy(&self.0.lock().unwrap()).contains(words)
    }
}

impl std::io::Write for Log {
    fn write(&mut self, bytes: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(bytes);
        Ok(bytes.len())
    }

    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

impl tracing_subscriber::fmt::MakeWriter<'_> for Log {
    type Writer = Log;

    fn make_writer(&self) -> Log {
        self.clone()
    }
}

fn asked(list: &[(&str, &str)]) -> Vec<(String, String)> {
    list.iter()
        .map(|(key, model)| (key.to_string(), model.to_string()))
        .collect()
}

fn swap(from: &str, to: &str, reason: &str) -> Value {
    let company = |model: &str| match model.starts_with("claude-") {
        true => "Anthropic (Claude)",
        false => "OpenAI",
    };
    json!({"asked": from, "asked_label": key_relay::model_label(from), "asked_company": company(from),
           "answered": to, "answered_label": key_relay::model_label(to), "answered_company": company(to),
           "reason": reason})
}

// --- the tests ---------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn closed_it_asks_what_it_always_asked() {
    for error in [
        rejected(),
        refuses(
            400,
            "invalid_request_error",
            "Your credit balance is too low",
        ),
        refuses(529, "overloaded_error", "Overloaded"),
        refuses(404, "not_found_error", "model: gone"),
    ] {
        let mut heard = Vec::new();
        for relay in [false, true] {
            let error = error.clone();
            let keys = [("first", CLAUDE), ("second", CLAUDE)];
            let office = office(&keys, move |_, _| error.clone()).await;
            let worker = office.worker(|config| config.key_relay_enabled = relay);
            for who in EVERYBODY {
                assert_eq!(office.asks(&worker, who, OPUS).await, None, "{who:?}");
                heard.push((relay, who, office.world.take()));
                sqlx::query("UPDATE outbox SET status = 'done' WHERE workspace_id = $1")
                    .bind(office.fx.ws)
                    .execute(&office.su)
                    .await
                    .unwrap();
                office.forgets().await;
            }
        }
        for (relay, who, calls) in heard {
            let others = calls.iter().any(|(key, _)| key != "first");
            let other_models = calls.iter().any(|(_, model)| model != OPUS);
            if relay {
                assert!(
                    others || other_models,
                    "{who:?}: the test sees a difference"
                );
            } else {
                assert_eq!(calls, asked(&[("first", OPUS)]), "{who:?}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn a_refused_key_hands_on_and_is_left_out_next_time() {
    let log = Log::default();
    let _written = log.takes_all();
    let spent = json!({"type": "error", "error": {"type": "rate_limit_error",
        "message": "You have reached your API usage limits: your organization has crossed its monthly API usage threshold, set based on your organization's API tier. You will regain access on 2027-02-01 at 00:00 UTC. ".repeat(3),
        "details": {"error_code": "enforced_spend_limit_reached"}}});
    for (error, status) in [
        (rejected(), "rejected"),
        (
            refuses(
                400,
                "invalid_request_error",
                "Your credit balance is too low",
            ),
            "no_credit",
        ),
        (refuses(402, "billing_error", "pay"), "no_credit"),
        (Does::Refuses(429, spent, None), "no_credit"),
    ] {
        let office = office(
            &[("first", CLAUDE), ("second", CLAUDE)],
            move |call, _| match call.key.as_str() {
                "first" => error.clone(),
                _ => answers(),
            },
        )
        .await;
        let worker = office.worker(|_| {});
        for who in EVERYBODY {
            office.forgets().await;
            assert_eq!(
                office.asks(&worker, who, OPUS).await,
                Some(Value::Null),
                "{who:?} {status}"
            );
            assert_eq!(
                office.world.take(),
                asked(&[("first", OPUS), ("second", OPUS)]),
                "{who:?} {status}"
            );
            assert_eq!(office.status(0).await.as_deref(), Some(status), "{who:?}");
            assert_eq!(office.status(1).await.as_deref(), Some("ok"), "{who:?}");
            // and the next one does not go by it again
            if who == Who::Greeting {
                continue; // nobody is greeted twice
            }
            assert!(office.asks(&worker, who, OPUS).await.is_some(), "{who:?}");
            assert_eq!(office.world.take(), asked(&[("second", OPUS)]), "{who:?}");
        }
        // Ten minutes later it is tried once, and is back.
        office.world.now(|_, _| answers());
        sqlx::query("UPDATE provider_key_state SET retry_at = now() WHERE status <> 'ok'")
            .execute(&office.su)
            .await
            .unwrap();
        office.asks(&worker, Who::Agent, OPUS).await;
        assert_eq!(office.world.take(), asked(&[("first", OPUS)]));
        assert_eq!(office.status(0).await.as_deref(), Some("ok"));

        assert!(log.holds("the next team key takes over"));
        office.tells_nothing_of_a_key(&log).await;
        let moved: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND action = 'provider.cascade.fallback'",
        )
        .bind(office.fx.ws)
        .fetch_one(&office.su)
        .await
        .unwrap();
        assert_eq!(moved, EVERYBODY.len() as i64);
    }
}

/// Each key once, whoever refuses.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn every_key_is_asked_once() {
    let log = Log::default();
    let _written = log.takes_all();
    let keys = [("first", CLAUDE), ("second", OPENAI), ("third", CLAUDE)];
    let office = office(&keys, |_, _| rejected()).await;
    let worker = office.worker(|_| {});
    for who in EVERYBODY {
        office.forgets().await;
        assert_eq!(office.asks(&worker, who, "").await, None, "{who:?}");
        office.unpicks().await;
        let calls = office.world.take();
        // What nobody asked for stays with the company it was put together for.
        let all = match who {
            Who::Summary => asked(&[("first", SONNET), ("third", SONNET)]),
            _ => asked(&[("first", SONNET), ("second", GPT), ("third", SONNET)]),
        };
        assert_eq!(calls, all, "{who:?}");
    }
    // All of them rest: the first is asked all the same.
    office.asks(&worker, Who::Cometto, "").await;
    office.world.take();
    office.asks(&worker, Who::Cometto, "").await;
    assert_eq!(office.world.take(), asked(&[("first", SONNET)]));
    // All of these ended in a failure that is kept and logged.
    office.tells_nothing_of_a_key(&log).await;
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn what_has_begun_is_never_asked_for_again() {
    for does in [
        Does::BreaksAfter("네,"),
        Does::BreaksAfterASearch,
        // It had read the question, and says what that comes to.
        Does::OverloadedInside,
    ] {
        let office = office(
            &[("first", CLAUDE), ("second", CLAUDE)],
            move |call, _| match call.key.as_str() {
                "first" => does.clone(),
                _ => answers(),
            },
        )
        .await;
        let worker = office.worker(|_| {});
        for who in EVERYBODY {
            office.forgets().await;
            assert_eq!(office.asks(&worker, who, OPUS).await, None, "{who:?}");
            assert_eq!(office.world.take(), asked(&[("first", OPUS)]), "{who:?}");
        }
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn a_lost_answer_is_made_good_once() {
    let keys = [("first", CLAUDE), ("second", CLAUDE), ("third", CLAUDE)];
    let office = office(&keys, |call, _| match call.key.as_str() {
        "first" => Does::Silence,
        _ => answers(),
    })
    .await;
    let worker = office.worker(|config| {
        config.request_timeout = Duration::from_secs(12);
        config.team_ai_model_timeout = Duration::from_secs(2);
        config.team_ai_request_deadline = Duration::from_secs(12);
    });
    for who in [Who::Cometto, Who::Agent, Who::Greeting] {
        office.forgets().await;
        assert_eq!(
            office.asks(&worker, who, OPUS).await,
            Some(Value::Null),
            "{who:?}"
        );
        assert_eq!(
            office.world.take(),
            asked(&[("first", OPUS), ("second", OPUS)]),
            "{who:?}"
        );
        assert_eq!(
            office.status(0).await,
            None,
            "silence says nothing of a key"
        );
    }
    office.world.now(|_, _| Does::Silence);
    for who in [Who::Cometto, Who::Agent] {
        office.forgets().await;
        assert_eq!(office.asks(&worker, who, OPUS).await, None, "{who:?}");
        assert_eq!(
            office.world.take(),
            asked(&[("first", OPUS), ("second", OPUS)]),
            "{who:?}"
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn so_many_a_minute_waits_once_and_is_not_held_against_the_key() {
    let office = office(&[("first", CLAUDE), ("second", CLAUDE)], |_, _| answers()).await;
    let worker = office.worker(|_| {});
    // Waited out once where the company says for how long and an answer still fits; told nothing, or far too long, the next
    // key is asked at once, for the refusal cost nothing.
    for (after, calls_of_first) in [(Some(1), 2), (None, 1), (Some(3_000), 1)] {
        office.world.now(move |call, _| match call.key.as_str() {
            "first" => a_minute(after),
            _ => answers(),
        });
        for who in EVERYBODY {
            if who == Who::Greeting && after != Some(1) {
                continue; // nobody is greeted twice
            }
            office.forgets().await;
            assert_eq!(
                office.asks(&worker, who, OPUS).await,
                Some(Value::Null),
                "{who:?} {after:?}"
            );
            let mut calls = vec![("first", OPUS); calls_of_first];
            calls.push(("second", OPUS));
            assert_eq!(office.world.take(), asked(&calls), "{who:?} {after:?}");
            assert_eq!(
                office.status(0).await,
                None,
                "a minute is not held against a key"
            );
        }
    }
    // Over by then, the same key answers.
    office.world.now(|_, before| match before {
        0 => a_minute(Some(1)),
        _ => answers(),
    });
    office.forgets().await;
    assert!(office.asks(&worker, Who::Agent, OPUS).await.is_some());
    assert_eq!(
        office.world.take(),
        asked(&[("first", OPUS), ("first", OPUS)])
    );

    // A number alone, and a company that does not say what a refusal costs, end it as before.
    let numbers = Does::Refuses(429, json!("slow down"), None);
    let openai = json!({"error": {"type": "rate_limit_error", "code": "rate_limit_exceeded", "message": "slow"}});
    for (url, model, does) in [
        (CLAUDE, OPUS, numbers),
        (OPENAI, GPT, Does::Refuses(429, openai, None)),
        (
            CLAUDE,
            OPUS,
            Does::Refuses(503, json!({"error": "down"}), None),
        ),
        (CLAUDE, OPUS, refuses(500, "api_error", "internal")),
        (
            CLAUDE,
            OPUS,
            refuses(400, "invalid_request_error", "messages: too long"),
        ),
    ] {
        let office =
            self::office(&[("first", url), ("second", url)], move |_, _| does.clone()).await;
        let worker = office.worker(|_| {});
        for who in [Who::Cometto, Who::Summary] {
            assert_eq!(office.asks(&worker, who, model).await, None, "{who:?}");
            assert_eq!(office.world.take(), asked(&[("first", model)]), "{who:?}");
        }
    }
}

/// A 403 is a no, whatever it says; and a 402 without a word of why hands on and is not held against the key.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn what_says_no_ends_it() {
    let keys = [("first", CLAUDE), ("second", CLAUDE)];
    let office = office(&keys, |_, _| answers()).await;
    for kind in ["permission_error", "billing_error"] {
        office
            .world
            .now(move |_, _| refuses(403, kind, "Your credit balance is too low"));
        for who in [Who::Cometto, Who::Agent, Who::Summary] {
            // (a summary that failed leaves its channel alone for a while)
            let worker = office.worker(|_| {});
            office.forgets().await;
            assert_eq!(office.asks(&worker, who, OPUS).await, None, "{who:?}");
            assert_eq!(office.world.take(), asked(&[("first", OPUS)]), "{who:?}");
            assert_eq!(office.status(0).await, None, "{who:?}");
        }
    }
    office.world.now(|call, _| match call.key.as_str() {
        "first" => Does::Refuses(402, json!({"error": {"code": 402, "message": "pay"}}), None),
        _ => answers(),
    });
    for who in [Who::Cometto, Who::Agent, Who::Summary] {
        let worker = office.worker(|_| {});
        office.forgets().await;
        assert!(office.asks(&worker, who, OPUS).await.is_some(), "{who:?}");
        assert_eq!(
            office.world.take(),
            asked(&[("first", OPUS), ("second", OPUS)]),
            "{who:?}"
        );
        assert_eq!(office.status(0).await, None, "{who:?}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn an_overloaded_model_has_the_next_one_of_its_company_answer() {
    let keys = [("first", CLAUDE), ("second", CLAUDE), ("third", OPENAI)];
    for (does, calls_of_opus, reason) in [
        (
            refuses(529, "overloaded_error", "Overloaded"),
            2,
            "model_busy",
        ),
        (Does::OverloadedAtOnce, 2, "model_busy"),
        (
            refuses(404, "not_found_error", "model: claude-opus-5-6"),
            1,
            "model_gone",
        ),
    ] {
        let office = office(&keys, move |call, _| match call.model.as_str() {
            OPUS => does.clone(),
            _ => answers(),
        })
        .await;
        let worker = office.worker(|_| {});
        for who in EVERYBODY {
            office.forgets().await;
            let said = office.asks(&worker, who, OPUS).await;
            let told = match who {
                Who::Summary => Value::Null,
                _ => swap(OPUS, SONNET, reason),
            };
            assert_eq!(said, Some(told), "{who:?} {reason}");
            let mut calls = vec![("first", OPUS); calls_of_opus];
            calls.push(("first", SONNET));
            assert_eq!(office.world.take(), asked(&calls), "{who:?} {reason}");
        }
        assert_eq!(
            office.status(0).await.as_deref(),
            Some("ok"),
            "the key is good"
        );

        // 「고른 모델로만」: nothing else answers, and another company has no such model.
        sqlx::query("UPDATE agent SET model_only = true WHERE workspace_id = $1")
            .bind(office.fx.ws)
            .execute(&office.su)
            .await
            .unwrap();
        for who in [Who::Cometto, Who::Agent] {
            office.forgets().await;
            assert_eq!(
                office.asks(&worker, who, OPUS).await,
                None,
                "{who:?} {reason}"
            );
            let calls = office.world.take();
            assert!(
                calls.iter().all(|(_, model)| model == OPUS),
                "{who:?}: {calls:?}"
            );
        }
    }

    // A breath, and the same model answers: nobody is told anything.
    let office = office(&keys, |_, before| match before {
        0 => refuses(529, "overloaded_error", "Overloaded"),
        _ => answers(),
    })
    .await;
    let worker = office.worker(|_| {});
    assert_eq!(
        office.asks(&worker, Who::Cometto, OPUS).await,
        Some(Value::Null)
    );
    assert_eq!(
        office.world.take(),
        asked(&[("first", OPUS), ("first", OPUS)])
    );

    // The whole company is overloaded: its other key would say the same, and another company answers.
    office.world.now(|call, _| match call.key.as_str() {
        "third" => answers(),
        _ => refuses(529, "overloaded_error", "Overloaded"),
    });
    office.forgets().await;
    assert_eq!(
        office.asks(&worker, Who::Cometto, OPUS).await,
        Some(swap(OPUS, GPT, "model_busy"))
    );
    assert_eq!(
        office.world.take(),
        asked(&[
            ("first", OPUS),
            ("first", OPUS),
            ("first", SONNET),
            ("first", HAIKU),
            ("third", GPT)
        ])
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn nobody_dearer_is_asked() {
    let office = office(&[("first", CLAUDE), ("second", OPENAI)], |_, _| {
        refuses(529, "overloaded_error", "Overloaded")
    })
    .await;
    let worker = office.worker(|_| {});
    // Neither Opus nor the other company's own model, which a long question makes dearer than Sonnet.
    assert_eq!(office.asks(&worker, Who::Cometto, SONNET).await, None);
    assert_eq!(
        office.world.take(),
        asked(&[("first", SONNET), ("first", SONNET), ("first", HAIKU)])
    );
}

/// What it will not say is an answer, and nobody else is asked to say it.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn an_empty_answer_goes_nowhere() {
    let office = office(&[("first", CLAUDE), ("second", CLAUDE)], |_, _| {
        Does::Says(String::new())
    })
    .await;
    let worker = office.worker(|_| {});
    for who in [Who::Cometto, Who::Agent] {
        assert_eq!(office.asks(&worker, who, OPUS).await, None, "{who:?}");
        assert_eq!(office.world.take(), asked(&[("first", OPUS)]), "{who:?}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn nobody_hears_what_was_not_allowed() {
    let office = office(
        &[("first", CLAUDE), ("second", OPENAI)],
        |call, _| match call.key.as_str() {
            "first" => rejected(),
            _ => answers(),
        },
    )
    .await;
    office.asks_for_leave().await;
    for member in [office.fx.human, office.fx.human_b] {
        office.says(member, "company:anthropic", true).await;
    }
    office.says(office.fx.human, "company:openai", true).await;
    let worker = office.worker(|_| {});
    for who in [Who::Cometto, Who::Agent, Who::Greeting] {
        office.forgets().await;
        // (nobody is greeted twice)
        for _ in 0..if who == Who::Greeting { 1 } else { 2 } {
            // The second time the first key rests, and it is still nobody else's turn.
            assert_eq!(office.asks(&worker, who, "").await, None, "{who:?}");
            assert_eq!(office.world.take(), asked(&[("first", SONNET)]), "{who:?}");
        }
    }
    // A summary changes its company between two rounds and never inside one.
    office.forgets().await;
    assert_eq!(office.asks(&worker, Who::Summary, "").await, None);
    assert_eq!(office.world.take(), asked(&[("first", SONNET)]));
    office.unpicks().await;
    // And no model is found for what is not chosen by who gets it.
    office.refuse(0).await;
    let found = worker
        .resolve_summary_model_for_workspace(office.fx.ws)
        .await;
    assert!(
        matches!(&found, momo_agent_worker::summary::SummaryModel::Ready { transport, .. }
            if transport.endpoint.base_url == CLAUDE),
        "only the company that may hear it is left"
    );

    office.says(office.fx.human_b, "company:openai", true).await;
    for who in [Who::Cometto, Who::Agent] {
        office.forgets().await;
        assert_eq!(
            office.asks(&worker, who, "").await,
            Some(swap(SONNET, GPT, "key_changed")),
            "{who:?}"
        );
        assert_eq!(
            office.world.take(),
            asked(&[("first", SONNET), ("second", GPT)]),
            "{who:?}"
        );
    }
    // Somebody who wrote here and has left said yes to nobody: what they wrote may be in it.
    let gone = new_member(&office.su, office.fx.ws, "human", "떠난 사람").await;
    let leaves = async |said: bool| {
        sqlx::query("UPDATE member SET status = 'deleted' WHERE id = $1")
            .bind(gone)
            .execute(&office.su)
            .await
            .unwrap();
        office.forgets().await;
        let answered = office.asks(&worker, Who::Cometto, "").await.is_some();
        assert_eq!(answered, !said);
        assert_eq!(office.world.take().len(), if said { 1 } else { 2 });
    };
    leaves(false).await;
    sqlx::query("UPDATE member SET status = 'active' WHERE id = $1")
        .bind(gone)
        .execute(&office.su)
        .await
        .unwrap();
    post(&office.wp, &office.fx, gone, "저는 내일까지예요").await;
    leaves(true).await;
    office.asks_for_no_leave().await;
}

/// Who asked takes their leave back while the company is given a breath, a minute, or another model: nothing goes out again,
/// to the company itself included.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn leave_taken_back_while_it_waits_ends_it() {
    let office = office(&[("first", CLAUDE), ("second", CLAUDE)], |_, _| answers()).await;
    office.asks_for_leave().await;
    for (does, calls) in [
        (refuses(529, "overloaded_error", "Overloaded"), 1),
        (a_minute(Some(1)), 1),
        // A breath, and the second time it is the next model's turn.
        (refuses(529, "overloaded_error", "Overloaded"), 2),
    ] {
        office.world.now(move |_, _| does.clone());
        for who in [Who::Cometto, Who::Agent, Who::Summary] {
            // (one that failed leaves a channel alone for a while)
            let worker = office.worker(|_| {});
            office.forgets().await;
            for member in [office.fx.human, office.fx.human_b] {
                office.says(member, "company:anthropic", true).await;
            }
            let takes_it_back = async {
                let asked = async {
                    while office.world.bodies().len() < calls {
                        tokio::time::sleep(Duration::from_millis(5)).await;
                    }
                };
                tokio::time::timeout(Duration::from_secs(15), asked)
                    .await
                    .unwrap_or_else(|_| panic!("{who:?} asks"));
                office
                    .says(office.fx.human, "company:anthropic", false)
                    .await;
            };
            let (said, ()) = tokio::join!(office.asks(&worker, who, OPUS), takes_it_back);
            assert_eq!(said, None, "{who:?}");
            if calls == 2 {
                // The next model may have been on its way.
                assert!(office.world.take().len() <= 3, "{who:?}");
            } else {
                assert_eq!(office.world.take(), asked(&[("first", OPUS)]), "{who:?}");
            }
            sqlx::query("UPDATE outbox SET status = 'done' WHERE workspace_id = $1")
                .bind(office.fx.ws)
                .execute(&office.su)
                .await
                .unwrap();
        }
    }
    office.asks_for_no_leave().await;
}

/// Nobody asked for a summary or for the night's reading. It goes on with the company's next key, and another company gets
/// what was put together for it from the start: in the next round, and only where that may be.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn what_runs_by_itself_keeps_to_one_company_a_round() {
    let keys = [("first", CLAUDE), ("second", OPENAI), ("third", CLAUDE)];
    let office = office(&keys, |call, _| match call.key.as_str() {
        "first" => rejected(),
        _ => answers(),
    })
    .await;
    // (a summary that failed leaves its channel alone for a while: every round is another worker's)
    let worker = || {
        office.worker(|config| {
            config.memory.consolidate_hour = 0;
            config.memory.consolidate_minute = 0;
        })
    };
    assert!(office.asks(&worker(), Who::Summary, "").await.is_some());
    assert_eq!(
        office.world.take(),
        asked(&[("first", SONNET), ("third", SONNET)])
    );
    // Both of the company's refuse: this round is over, and the next is the other company's.
    office.world.now(|call, _| match call.key.as_str() {
        "second" => answers(),
        _ => rejected(),
    });
    office.forgets().await;
    assert_eq!(office.asks(&worker(), Who::Summary, "").await, None);
    assert_eq!(
        office.world.take(),
        asked(&[("first", SONNET), ("third", SONNET)])
    );
    assert!(office.asks(&worker(), Who::Summary, "").await.is_some());
    assert_eq!(office.world.take(), asked(&[("second", GPT)]));

    // The night's reading, with three pairs to look at.
    let (ws, channel) = (office.fx.ws, office.fx.channel);
    let said = post(
        &office.wp,
        &office.fx,
        office.fx.human,
        "릴리스 노트 이야기",
    )
    .await
    .0;
    for (body, days) in [
        ("릴리스 노트는 박영희가 쓴다", 4),
        ("릴리스 노트는 박영희가 매번 쓴다", 3),
        ("릴리스 노트는 박영희가 늘 쓴다", 2),
    ] {
        let known = spec("fact", "extracted", body, ago(days), &[said]);
        put_item(&office.su, ws, channel, known).await;
    }
    let night = async || {
        office.world.take();
        for table in ["mem_cons_state", "mem_cons_pair"] {
            sqlx::query(&format!("DELETE FROM {table} WHERE workspace_id = $1"))
                .bind(ws)
                .execute(&office.su)
                .await
                .unwrap();
        }
        worker().consolidate_channel_now(ws, channel).await;
        office.world.take()
    };
    office.forgets().await;
    assert_eq!(
        night().await,
        asked(&[("first", SONNET), ("third", SONNET)]),
        "what was put together for one company is not sent to another"
    );
    // The two rest now. With everybody asked for their leave, and it not given, the other company hears nothing.
    office.asks_for_leave().await;
    for member in [office.fx.human, office.fx.human_b] {
        office.says(member, "company:anthropic", true).await;
    }
    assert!(
        night().await.iter().all(|(key, _)| key != "second"),
        "the night's reading is not chosen by who gets it"
    );
    office.asks_for_no_leave().await;
    let calls = night().await;
    assert!(
        !calls.is_empty() && calls.iter().all(|(key, _)| key == "second"),
        "{calls:?}"
    );
}

/// Whether to speak where nobody called is asked by nobody either: another company is not asked what one person did not
/// leave to it, though the first key rests.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn nobody_else_is_asked_whether_to_speak() {
    let keys = [("first", CLAUDE), ("second", OPENAI), ("third", CLAUDE)];
    let office = office(&keys, |_, _| rejected()).await;
    let (ws, helper) = (office.fx.ws, office.cometto);
    let people = [office.fx.human, office.fx.human_b];
    let room = new_channel(&office.su, ws, "public", &[people[0], people[1], helper]).await;
    let (opener, _) = post_in(&office.wp, ws, room, people[0], "들어오라고 부른 말").await;
    for statement in [
        "UPDATE channel SET kind = 'dm', name = NULL, browse_listed = false, dm_key = 'group:' || id \
          WHERE id = $2 AND workspace_id = $1 AND $3 <> $4 AND $5 <> $6",
        "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                         required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         SELECT $1, $2, $3, $4, $6, ARRAY[$5::uuid], now() + interval '1 day', now(), last_seq \
           FROM channel_seq WHERE channel_id = $2",
        "INSERT INTO dm_speaker (workspace_id, channel_id, agent_member_id, since, chosen_by) \
         SELECT $1, $2, $3, clock_timestamp(), $4 WHERE $5 <> $6",
    ] {
        sqlx::query(statement)
            .bind(ws)
            .bind(room)
            .bind(helper)
            .bind(people[0])
            .bind(people[1])
            .bind(opener)
            .execute(&office.su)
            .await
            .unwrap();
    }
    let worker = office.worker(|config| config.dm_listen = true);
    let gate = async || {
        office.world.take();
        sqlx::query("DELETE FROM dm_listen_due")
            .execute(&office.su)
            .await
            .unwrap();
        let (line, _) = post_in(&office.wp, ws, room, people[0], "면회 몇 시까지더라").await;
        sqlx::query(
            "INSERT INTO dm_listen_due (workspace_id, channel_id, agent_member_id, first_at, ask_at, last_message_id) \
             VALUES ($1, $2, $3, now() - interval '5 seconds', now() - interval '1 second', $4)",
        )
        .bind(ws)
        .bind(room)
        .bind(helper)
        .bind(line)
        .execute(&office.su)
        .await
        .unwrap();
        assert_eq!(worker.dm_listen_sweep().await, 1);
        office.world.take()
    };
    // It stays with the company within one question; the next question is the other company's.
    assert_eq!(gate().await, asked(&[("first", SONNET), ("third", SONNET)]));
    assert_eq!(gate().await, asked(&[("second", GPT)]));
    office.asks_for_leave().await;
    for member in people {
        office.says(member, "company:anthropic", true).await;
    }
    office.forgets().await;
    office.refuse(0).await;
    office.refuse(2).await;
    let calls = gate().await;
    assert!(calls.iter().all(|(key, _)| key != "second"), "{calls:?}");
    office.asks_for_no_leave().await;
}

/// A key is not changed without a line of it in the audit log.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn a_change_that_cannot_be_written_down_is_not_made() {
    let office = office(&[("first", CLAUDE), ("second", CLAUDE)], |_, _| rejected()).await;
    let worker = office.worker(|_| {});
    for statement in [
        "CREATE OR REPLACE FUNCTION public.key_relay_test_full() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN RAISE EXCEPTION ''full''; END'",
        "CREATE TRIGGER key_relay_test_full BEFORE INSERT ON audit_log FOR EACH ROW \
           WHEN (NEW.action = 'provider.cascade.fallback') EXECUTE FUNCTION public.key_relay_test_full()",
    ] {
        sqlx::query(statement).execute(&office.su).await.unwrap();
    }
    let mut heard = Vec::new();
    for who in [Who::Cometto, Who::Agent, Who::Summary] {
        office.forgets().await;
        office.asks(&worker, who, OPUS).await;
        heard.push(office.world.take());
    }
    sqlx::query("DROP FUNCTION public.key_relay_test_full() CASCADE")
        .execute(&office.su)
        .await
        .unwrap();
    assert!(
        heard
            .iter()
            .all(|calls| *calls == asked(&[("first", OPUS)])),
        "{heard:?}"
    );
}

/// 「고른 모델로만」 where nobody picked one: the first key's is kept to.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn kept_to_a_model_nobody_wrote_down() {
    let keys = [("first", CLAUDE), ("second", OPENAI), ("third", CLAUDE)];
    let office = office(&keys, |call, _| match call.key.as_str() {
        "third" => answers(),
        _ => rejected(),
    })
    .await;
    sqlx::query("UPDATE agent SET model_only = true WHERE workspace_id = $1")
        .bind(office.fx.ws)
        .execute(&office.su)
        .await
        .unwrap();
    let worker = office.worker(|_| {});
    for who in [Who::Cometto, Who::Agent] {
        office.forgets().await;
        assert_eq!(
            office.asks(&worker, who, "").await,
            Some(Value::Null),
            "{who:?}"
        );
        assert_eq!(
            office.world.take(),
            asked(&[("first", SONNET), ("third", SONNET)]),
            "{who:?}"
        );
    }
}

/// The same model of another company is another company: whoever reads the answer is told.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn another_company_is_told_of_though_the_model_is_the_same() {
    const GATEWAY: &str = "https://gateway.example/v1";
    let keys = [("first", CLAUDE), ("second", GATEWAY)];
    let office = office(&keys, |call, _| match call.key.as_str() {
        "first" => rejected(),
        _ => answers(),
    })
    .await;
    let worker = office.worker(|_| {});
    let told = office.asks(&worker, Who::Agent, OPUS).await.unwrap();
    assert_eq!(
        (&told["asked"], &told["answered"], &told["reason"]),
        (&json!(OPUS), &json!(OPUS), &json!("key_changed"))
    );
    assert_eq!(told["asked_company"], "Anthropic (Claude)");
    assert_eq!(
        told["answered_company"],
        Value::Null,
        "an address of their own is the operator's to know"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn four_at_once_try_a_refused_key_once() {
    let keys = [("first", CLAUDE), ("second", CLAUDE)];
    let office = office(&keys, |call, _| match call.key.as_str() {
        "first" => rejected(),
        _ => answers(),
    })
    .await;
    let mut agents = Vec::new();
    for name in ["하나", "둘", "셋", "넷"] {
        let agent = new_member(&office.su, office.fx.ws, "agent", name).await;
        sqlx::query(
            "WITH seat AS (INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ($1, $2, $3)) \
             INSERT INTO agent (member_id, workspace_id, model, base_url, owner_human_id, max_concurrent_runs, max_run_steps) \
             VALUES ($3, $1, 'hermes-agent', 'https://gateway.invalid/v1', $4, 4, 50)",
        )
        .bind(office.fx.ws)
        .bind(office.fx.channel)
        .bind(agent)
        .bind(office.fx.human)
        .execute(&office.su)
        .await
        .unwrap();
        agents.push(agent);
    }
    let all_at_once = async || {
        for agent in &agents {
            office.puts(Who::Agent, *agent, OPUS).await;
        }
        let seats: Vec<AgentWorker> = (0..4)
            .map(|_| office.worker(|config| config.claim_batch_size = 1))
            .collect();
        let taken = futures::future::join_all(seats.iter().map(|seat| seat.drain_once())).await;
        assert!(
            taken.iter().all(|one| one.as_ref().unwrap().answered == 1),
            "{taken:?}"
        );
        let calls = office.world.take();
        let on = |name: &str| calls.iter().filter(|(key, _)| key == name).count();
        (on("first"), on("second"))
    };
    // What nobody knows yet may be learnt by each, for nothing; nobody is held up by it, and all four are answered.
    let (learnt, answered) = all_at_once().await;
    assert!((1..=4).contains(&learnt), "{learnt}");
    assert_eq!(answered, 4);
    assert_eq!(all_at_once().await, (0, 4), "it rests");
    // Ten minutes later one of the four tries it again.
    sqlx::query("UPDATE provider_key_state SET retry_at = now() WHERE key_id = $1")
        .bind(office.keys[0])
        .execute(&office.su)
        .await
        .unwrap();
    assert_eq!(all_at_once().await, (1, 4));
    // Nothing is set aside for an attempt, and each answer is in the books once.
    let (held, paid): (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM model_key_attempt WHERE workspace_id = $1), \
                (SELECT count(*) FROM usage_ledger WHERE workspace_id = $1)",
    )
    .bind(office.fx.ws)
    .fetch_one(&office.su)
    .await
    .unwrap();
    assert_eq!((held, paid), (0, 12));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn the_word_about_an_old_key_says_nothing_of_the_new() {
    let mut office = office(&[("first", CLAUDE)], |_, _| answers()).await;
    let old = office.keys[0];
    office.holds(&[("replaced", CLAUDE)]).await;
    assert_ne!(old, office.keys[0]);
    let mut conn = office.su.acquire().await.unwrap();
    key_relay::note_refused(&mut conn, old, KeyStatus::Rejected)
        .await
        .unwrap();
    let states = key_relay::read_key_states(&mut conn).await.unwrap();
    assert!(states.is_empty(), "{states:?}");
    drop(conn);
    let worker = office.worker(|_| {});
    assert!(office.asks(&worker, Who::Cometto, OPUS).await.is_some());
    assert_eq!(office.world.take(), asked(&[("replaced", OPUS)]));
}

/// Once a day by itself, whoever of the workers comes first; and a key that does not open keeps nobody from being read.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn the_lists_are_read_once_a_day() {
    use momo_provider_probe::{ProbeMethod, ProbeOutcome, ProbeReport, ProbeTarget, ProviderProbe};
    struct Lists(Mutex<Vec<String>>);
    #[async_trait]
    impl ProviderProbe for Lists {
        async fn probe(&self, target: &ProbeTarget) -> ProbeReport {
            self.0.lock().unwrap().push(target.base_url.clone());
            ProbeReport {
                outcome: ProbeOutcome::Ok,
                reason: None,
                method: ProbeMethod::Models,
                http_status: Some(200),
                latency_ms: 1,
                model_count: None,
                model_ids: Some(vec!["one".into()]),
                model_ids_truncated: false,
                rate_limit: None,
                retry_after_seconds: None,
                credit: None,
                account_credit: None,
                account_credit_needs_management_key: false,
            }
        }
    }
    let keys = [("first", CLAUDE), ("second", OPENAI), ("third", OPENROUTER)];
    let office = office(&keys, |_, _| answers()).await;
    sqlx::query("UPDATE provider_link_chain SET bearer_ciphertext = '\\x0102' WHERE id = $1")
        .bind(office.keys[1])
        .execute(&office.su)
        .await
        .unwrap();
    let lists = Arc::new(Lists(Mutex::default()));
    let probe: Arc<dyn ProviderProbe> = lists.clone();
    let (one, two) = (office.worker(|_| {}), office.worker(|_| {}));
    let (a, b) = tokio::join!(one.read_key_lists(&probe), two.read_key_lists(&probe));
    a.and(b).unwrap();
    let mut asked = std::mem::take(&mut *lists.0.lock().unwrap());
    asked.sort();
    assert_eq!(asked, [CLAUDE, OPENROUTER]);
    assert_eq!(office.status(0).await.as_deref(), Some("ok"));
    assert_eq!(office.status(1).await.as_deref(), Some("unknown"));
    sqlx::query("UPDATE provider_key_state SET models_claimed_at = now() - interval '25 hours' WHERE key_id = $1")
        .bind(office.keys[2])
        .execute(&office.su)
        .await
        .unwrap();
    one.read_key_lists(&probe).await.unwrap();
    assert_eq!(*lists.0.lock().unwrap(), [OPENROUTER]);
}

/// The list's order, and the company that has the picked model, before the position.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL"]
async fn the_order_is_the_lists_and_a_picked_model_goes_where_it_is() {
    let keys = [("first", CLAUDE), ("second", OPENAI), ("third", OPENROUTER)];
    let office = office(&keys, |_, _| answers()).await;
    let worker = office.worker(|_| {});
    let mut conn = office.su.acquire().await.unwrap();
    key_relay::write_order(&mut conn, &[office.keys[2], office.keys[1], office.keys[0]])
        .await
        .unwrap();
    drop(conn);
    assert_eq!(
        office.asks(&worker, Who::Agent, "").await,
        Some(Value::Null)
    );
    assert_eq!(
        office.asks(&worker, Who::Agent, GPT).await,
        Some(Value::Null)
    );
    assert_eq!(
        office.asks(&worker, Who::Cometto, OPUS).await,
        Some(Value::Null)
    );
    assert_eq!(
        office.world.take(),
        asked(&[
            ("third", "anthropic/claude-sonnet-5.6"),
            ("second", GPT),
            ("first", OPUS)
        ])
    );
}
