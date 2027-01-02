//! ADR-0241 D6 (#8175) — what agents and the server still have to write when a conversation takes nothing new. An agent stops and
//! its run is over; a line that only tells of something is left out and what it tells of is done; what a person would say anew is
//! refused with everything that belongs to it.
//!
//! | test | goes red when |
//! |---|---|
//! | a_turn_that_waited_asks_no_model | a job from before is run, comes back, or leaves its run waiting |
//! | an_answer_stops_with_the_words_it_has | what an agent says afterwards is written anywhere, or its message is left writing |
//! | nobody_sees_it_write | the room shows that the agent writes, though it has not said a word yet |
//! | a_call_for_a_tool_puts_up_no_card | the call, a card or its question gets in |
//! | a_card_that_was_there_is_pressed_and_its_turn_is_over | a card from before cannot be pressed, or its turn goes on or waits for ever |
//! | an_agent_outside_is_told_that_it_is_over | an event, a card, a post or an answer of a connected agent gets in, or its run stays open |
//! | work_that_waited_is_handed_to_nobody_outside | a connected agent is given work whose answer nobody will read |
//! | an_app_that_runs_agents_is_told_the_same | the same over the gateway |
//! | a_line_that_grew_over_rest_is_closed_for_its_writer | a message is left writing because its writer was refused |
//! | a_run_can_be_stopped_there | stopping a run fails, or says so in the room |
//! | an_agent_is_shown_out_and_a_person_leaves | an agent cannot be asked to go or somebody cannot leave, because the line about it is refused |
//! | nobody_stays_because_their_agent_works | suspending or removing somebody fails because of what their agent is at |
//! | a_run_nobody_answered_for_runs_out | such a run is looked at for ever |
//! | work_on_a_computer_goes_on_and_says_nothing | what a session tells is refused, or gets in; or its state is not told |
//! | a_room_whose_other_side_left_hears_what_became_of_work | the departed 1:1 is not excused for the server any more, or says which it was |
//! | an_agent_is_let_in_by_nobody | the last yes gets in, is spent, or says which it is |
//! | a_shared_pane_has_no_new_words_for_the_other_side | what a computer tells about a shared pane gets in, or taking it back or ending it is refused |
//! | work_is_handed_on_without_a_word | handing work on fails, or is told in the room |
//! | a_question_is_held_while_its_home_is_shut | the question goes out, or handing work on fails because of it |
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;
#[path = "common/sql_log.rs"]
mod sql_log;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use base64::Engine as _;
use dm_rooms::{assert_unavailable, id_at, reply, Rig, CODE};
use moderation_world::{exec, mentions, one, without_ids_and_times, Person, Reply};
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, DeltaSink, ProviderEndpoint,
    ProviderError, ProviderToolCall,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::with_tenant_tx;
use momo_server::config::{AgentGatewayMode, AgentGatewaySettings};
use momo_server::routes::work_item_handoffs::{
    submit_work_item_question_in_tx, NewWorkItemQuestion, WorkItemQuestionRejected,
    DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
};
use momo_test_support::{database_url, momo_notifier_pool, momo_worker_pool, test_lock};
use reqwest::Method;
use serde_json::{json, Value};
use tokio::sync::Notify;
use uuid::Uuid;

/// Why nothing new is taken. An agent that sits with the two is told the same either way.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shut {
    No,
    Blocked,
    Suspended,
}

const EVERY_WAY: [Shut; 3] = [Shut::No, Shut::Blocked, Shut::Suspended];

/// A word that is nowhere else.
fn word(what: &str) -> String {
    format!("{what}{}", &Uuid::new_v4().simple().to_string()[..12])
}

impl Rig {
    /// `member` and `admin` sit in `group` with two agents: `bot`, which runs outside, and `script`, which the worker runs.
    async fn of_two() -> Rig {
        let rig = Rig::new().await;
        rig.let_script_in().await;
        rig
    }

    async fn let_script_in(&self) {
        let w = &self.w;
        no_jobs_wait(self).await;
        let asked = w.say(&w.member.jwt, w.group, None, "one more").await;
        self.admit(w.group, w.script.id, asked, w.member.id, &[w.admin.id])
            .await;
    }

    async fn shut(&self, how: Shut) {
        let w = &self.w;
        match how {
            Shut::No => {}
            Shut::Blocked => self.block(w.admin.id, w.member.id).await,
            Shut::Suspended => self.suspend(w.admin.id).await,
        }
    }

    /// `member` calls this agent in `group`; the run that comes of it.
    async fn ask(&self, handle: &str, what: &str) -> Uuid {
        self.ask_in(self.w.group, handle, what).await
    }

    async fn ask_in(&self, room: Uuid, handle: &str, what: &str) -> Uuid {
        let w = &self.w;
        let said = w
            .say(&w.member.jwt, room, None, &format!("@{handle} {what}"))
            .await;
        one(
            &w.su,
            &format!("SELECT id FROM agent_run WHERE trigger_message_id = '{said}'"),
        )
        .await
    }

    /// How a run stands, why, and how many jobs of it still wait or are at work.
    async fn end_of(&self, run: Uuid) -> String {
        one(&self.w.su, &format!(
            "SELECT concat_ws(' ', r.status, r.error ->> 'code', \
                    (SELECT count(*) FROM outbox o WHERE o.kind = 'agent_job' AND o.status IN ('pending', 'processing') \
                        AND lower(o.payload ->> 'run_id') = r.id::text)) \
               FROM agent_run r WHERE r.id = '{run}'"
        ))
        .await
    }

    /// The run is over because of the room, nothing of it is left to do, and whoever watched it was told so.
    async fn assert_called_off(&self, run: Uuid, what: &str) {
        assert_eq!(
            self.end_of(run).await,
            format!("cancelled {CODE} 0"),
            "{what}"
        );
        let told: i64 = one(&self.w.su, &format!(
            "SELECT count(*) FROM outbox WHERE kind = 'broadcast' AND payload #>> '{{data,type}}' = 'agent.status' \
                AND lower(payload #>> '{{data,payload,run_id}}') = '{run}' \
                AND payload #>> '{{data,payload,run_status}}' = 'cancelled'"
        ))
        .await;
        assert_eq!(told, 1, "{what}: whoever watched it is told, once");
        let why: String = one(&self.w.su, &format!(
            "SELECT lower(concat_ws(' ', r.error, r.output, (SELECT string_agg(a.detail::text, ' ') FROM audit_log a WHERE a.run_id = r.id), \
                    (SELECT string_agg(o.last_error, ' ') FROM outbox o WHERE lower(o.payload ->> 'run_id') = r.id::text))) \
               FROM agent_run r WHERE r.id = '{run}'"
        ))
        .await;
        for told in ["block", "차단", "suspend"] {
            assert!(!why.contains(told), "{what}: {told} in {why}");
        }
    }

    async fn nowhere(&self, words: &str, what: &str) {
        assert_eq!(mentions(&self.w.su, words).await, [], "{what}: {words}");
    }

    async fn cards_that_wait(&self) -> i64 {
        one(
            &self.w.su,
            &format!(
                "SELECT count(*) FROM approval WHERE workspace_id = '{}' AND status = 'pending'",
                self.w.ws
            ),
        )
        .await
    }

    /// The message a run writes, once it is there: its id and its words.
    async fn growing(&self, run: Uuid, words: &str) -> Uuid {
        let deadline = Instant::now() + Duration::from_secs(20);
        loop {
            let there: Option<Uuid> = one(&self.w.su, &format!(
                "SELECT (SELECT id FROM message WHERE run_id = '{run}' AND body LIKE '%{words}%' AND type = 'text')"
            ))
            .await;
            if let Some(message) = there {
                return message;
            }
            assert!(Instant::now() < deadline, "the answer never began");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// The words of a message, whether it is still writing, and how it ended.
    async fn standing(&self, message: Uuid) -> String {
        one(&self.w.su, &format!(
            "SELECT concat_ws('|', body, props #>> '{{momo.stream,streaming}}', props #>> '{{momo.stream,outcome}}') FROM message WHERE id = '{message}'"
        ))
        .await
    }
}

// ---- the worker ------------------------------------------------------------------------------------------------------

/// A model that says one thing, waits to be let go, and says another.
#[derive(Default)]
struct Model {
    first: String,
    halfway: Option<Arc<Notify>>,
    then: String,
    /// The arguments of the tool it asks for in the end.
    asks_for: Option<String>,
    asked: AtomicUsize,
}

#[async_trait::async_trait]
impl ChatProvider for Model {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        _request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let tool_calls = self.asks_for.iter().map(|arguments| ProviderToolCall {
            id: format!("call_{}", Uuid::new_v4().simple()),
            name: "work.session.end".to_string(),
            arguments: arguments.clone(),
        });
        Ok(ChatCompletion {
            text: format!("{}{}", self.first, self.then),
            usage: Some(ChatUsage {
                prompt_tokens: 11,
                completion_tokens: 7,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            tool_calls: tool_calls.collect(),
            web_search_requests: 0,
        })
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        if !self.first.is_empty() {
            sink.text_delta(&self.first);
        }
        if let Some(go) = &self.halfway {
            go.notified().await;
        }
        if !self.then.is_empty() {
            sink.text_delta(&self.then);
            // Long enough for the worker to put it up while the model is still at it.
            tokio::time::sleep(Duration::from_millis(1_600)).await;
        }
        self.complete(endpoint, request).await
    }
}

/// Jobs that another test left behind are not this test's.
async fn no_jobs_wait(rig: &Rig) {
    exec(&rig.w.su, "UPDATE outbox SET status = 'done', processed_at = now() WHERE kind = 'agent_job' AND status IN ('pending', 'processing')").await;
}

/// The real worker takes every job that waits.
async fn work(model: Arc<Model>) {
    let config = WorkerConfig::for_target(database_url()).with_env_bearer("not-a-key");
    AgentWorker::new(momo_worker_pool().await, model, config)
        .drain_once()
        .await
        .expect("drain");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_turn_that_waited_asks_no_model() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        let run = rig.ask(&rig.w.script.handle, "help me").await;
        rig.shut(how).await;
        let before = rig.said_in(rig.w.group).await;
        let answer = word("answer");
        let model = Arc::new(Model {
            first: answer.clone(),
            ..Model::default()
        });
        for _ in 0..2 {
            work(model.clone()).await;
        }
        if how == Shut::No {
            assert_eq!(model.asked.load(Ordering::SeqCst), 1);
            assert_eq!(rig.end_of(run).await, "succeeded 0");
            assert!(rig.said_in(rig.w.group).await.contains(&answer));
            continue;
        }
        assert_eq!(
            model.asked.load(Ordering::SeqCst),
            0,
            "{how:?}: no model is asked"
        );
        rig.assert_called_off(run, &format!("{how:?}")).await;
        assert_eq!(rig.said_in(rig.w.group).await, before, "{how:?}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_stops_with_the_words_it_has() {
    let _guard = test_lock().await;
    // With words that were there before, and with none.
    for (how, spoke) in [
        (Shut::No, true),
        (Shut::Blocked, true),
        (Shut::Suspended, true),
        (Shut::Blocked, false),
    ] {
        let what = format!("{how:?}, spoke: {spoke}");
        let rig = Rig::of_two().await;
        let run = rig.ask(&rig.w.script.handle, "help me").await;
        let (first, then) = (word("first"), word("then"));
        let go = Arc::new(Notify::new());
        let model = Arc::new(Model {
            first: if spoke { first.clone() } else { String::new() },
            halfway: Some(go.clone()),
            then: then.clone(),
            ..Model::default()
        });
        let at_work = tokio::spawn(work(model.clone()));
        let growing = if spoke {
            Some(rig.growing(run, &first).await)
        } else {
            while model.asked.load(Ordering::SeqCst) == 0 {
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            None
        };
        rig.shut(how).await;
        let rings = |message: Uuid| {
            let sql = format!(
                "SELECT count(*) FROM outbox WHERE kind = 'push_candidate' AND payload ->> 'message_id' = '{message}' AND payload ->> 'source' = 'stream_closed'"
            );
            let su = rig.w.su.clone();
            async move { one::<i64>(&su, &sql).await }
        };
        let lines: i64 = one(
            &rig.w.su,
            &format!(
                "SELECT count(*) FROM message WHERE channel_id = '{}'",
                rig.w.group
            ),
        )
        .await;
        go.notify_one();
        at_work.await.expect("the worker");
        // Another look finds nothing to do.
        work(model.clone()).await;
        assert_eq!(
            model.asked.load(Ordering::SeqCst),
            1,
            "{what}: it is not asked again"
        );
        if how == Shut::No {
            let growing = growing.expect("a message");
            assert_eq!(rig.end_of(run).await, "succeeded 0");
            assert_eq!(rig.standing(growing).await, format!("{first}{then}|false"));
            assert_eq!(rings(growing).await, 1, "its end is told");
            continue;
        }
        rig.assert_called_off(run, &what).await;
        rig.nowhere(&then, &what).await;
        let now: i64 = one(
            &rig.w.su,
            &format!(
                "SELECT count(*) FROM message WHERE channel_id = '{}'",
                rig.w.group
            ),
        )
        .await;
        assert_eq!(now, lines, "{what}: no line more");
        if let Some(growing) = growing {
            assert_eq!(
                rig.standing(growing).await,
                format!("{first}|false|cancelled"),
                "{what}"
            );
            assert_eq!(
                rings(growing).await,
                0,
                "{what}: nobody's phone rings for it"
            );
        }
        // The model was asked, and what it cost is written down.
        let spent: i64 = one(
            &rig.w.su,
            &format!("SELECT count(*) FROM usage_ledger WHERE run_id = '{run}'"),
        )
        .await;
        assert_eq!(spent, 1, "{what}: what it cost");
    }
}

/// ADR-0241 D8 (#8175): 워커가 쓰는 답이에요. 금칙어가 두 조각에 나뉘어 와도 저장한 글 · 흘려 보낸 조각 · 뒤에 붙는 보고 카드에
/// 가리기 전의 말이 없어요. 되돌리면: 고치는 길목, 조각을 보내는 곳, 보고를 붙이는 곳 가운데 하나라도 안 가리면 빨개져요.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_blocked_word_is_masked_while_it_is_written() {
    let _guard = test_lock().await;
    let rig = Rig::of_two().await;
    let (left, right) = (&word("")[..9], &word("")[..9]);
    exec(&rig.w.su, &format!(
        "UPDATE workspace SET settings = settings || '{{\"message_word_filter\": [\"{left}{right}\"]}}' WHERE id = '{}'",
        rig.w.ws
    ))
    .await;
    let run = rig.ask(&rig.w.script.handle, "help me").await;
    let go = Arc::new(Notify::new());
    let report = json!({"title": format!("{left}{right}"), "summary": "ok"});
    let model = Arc::new(Model {
        first: format!("so {left}"),
        halfway: Some(go.clone()),
        then: format!("{right} it is\n\n```oort:report\n{report}\n```"),
        ..Model::default()
    });
    let at_work = tokio::spawn(work(model.clone()));
    let message = rig.growing(run, left).await;
    go.notify_one();
    at_work.await.expect("the worker");
    assert_eq!(rig.end_of(run).await, "succeeded 0");
    let hidden = "○".repeat(18);
    assert_eq!(
        rig.standing(message).await,
        format!("so {hidden} it is|false")
    );
    let title: Option<String> = one(
        &rig.w.su,
        &format!("SELECT props ->> 'title' FROM message WHERE id = '{message}'"),
    )
    .await;
    assert_eq!(title.as_deref(), Some(hidden.as_str()));
    let in_the_list = vec![("workspace".to_string(), 1)];
    assert_eq!(mentions(&rig.w.su, right).await, in_the_list);
}

impl Rig {
    async fn filter(&self, word: &str) {
        exec(&self.w.su, &format!(
            "UPDATE workspace SET settings = settings || jsonb_build_object('message_word_filter', jsonb_build_array('{word}')) WHERE id = '{}'",
            self.w.ws
        ))
        .await;
    }

    /// 방에 저장된 글과 방에 나간 것에 이 낱말이 몇 번 있는지, 가린 것은 몇 번인지예요.
    async fn in_the_room(&self, words: &str) -> (i64, i64) {
        let hidden = "○".repeat(words.chars().count());
        let count = |text: String| async move {
            one::<i64>(&self.w.su, &format!(
                "SELECT (SELECT count(*) FROM message WHERE workspace_id = '{0}' AND concat_ws(' ', body, props #- '{{arguments}}') LIKE '%{text}%') \
                      + (SELECT count(*) FROM outbox WHERE workspace_id = '{0}' AND kind = 'broadcast' AND (payload #- '{{data,payload,props,arguments}}')::text LIKE '%{text}%')",
                self.w.ws
            ))
            .await
        };
        (count(words.to_string()).await, count(hidden).await)
    }
}

/// 바깥에서 도는 에이전트가 가져오는 것마다, 방에 저장된 값과 방에 나간 값에 금칙어가 없어요. 되돌리면: 길 하나가 안 가리면
/// 빨개져요.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_an_agent_outside_brings_back_is_masked() {
    let _guard = test_lock().await;
    for what in [
        "an event",
        "a question",
        "a suggestion",
        "a post",
        "an answer",
        "its failure",
    ] {
        let rig = Rig::of_two().await;
        let w = &rig.w;
        exec(&w.su, &format!(
            "UPDATE hosted_agent_connection SET approved_scopes = approved_scopes || 'workspace:propose'::text WHERE agent_member_id = '{0}'; \
             UPDATE token SET scopes = scopes || 'workspace:propose'::text WHERE actor_member_id = '{0}'",
            w.bot.id
        ))
        .await;
        let words = word("bad");
        rig.filter(&words).await;
        rig.ask(&w.bot.handle, "help me").await;
        let lease = w.claim().await;
        let answer = brings_back(&rig, what, &lease, &words).await;
        let done = answer.get("error").is_none() && answer["result"]["isError"] != json!(true);
        assert!(done, "{what}: {answer}");
        let (told, hidden) = rig.in_the_room(&words).await;
        assert_eq!(told, 0, "{what}: {:?}", mentions(&w.su, &words).await);
        // 조각은 내보내지 않아요. 나머지는 저장한 줄 하나와 나간 것 하나예요.
        assert_eq!(hidden >= 2, what != "an event", "{what}: {hidden}");
    }
}

/// 도구의 이름은 기계가 읽는 이름이라 어디서나 그대로이고, 도구가 낸 말은 가려요.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_name_of_a_tool_is_kept_and_what_came_of_it_is_masked() {
    let _guard = test_lock().await;
    let rig = Rig::of_two().await;
    let w = &rig.w;
    exec(&w.su, &format!(
        "UPDATE agent_profile SET enabled_tools = '[\"work.session.end\"]' WHERE agent_member_id = '{}'",
        w.script.id
    ))
    .await;
    rig.filter("session").await;
    let run = rig.ask_in(w.room, &w.script.handle, "help me").await;
    let asks = Model {
        asks_for: Some(json!({"session_id": Uuid::new_v4()}).to_string()),
        ..Model::default()
    };
    work(Arc::new(asks)).await;
    assert_eq!(rig.end_of(run).await, "awaiting_approval 0");
    let card: Uuid = one(
        &w.su,
        &format!("SELECT id FROM approval WHERE run_id = '{run}'"),
    )
    .await;
    let body = json!({"approval_id": card, "approve": true, "client_decision_id": Uuid::new_v4()});
    let path = format!("/approvals/{card}/decision");
    let pressed = w.call(&w.member.jwt, Method::POST, &path, Some(body)).await;
    assert_eq!(pressed.status, 200, "{}", pressed.text);
    work(Arc::new(Model::default())).await;
    let called: (String, String) = one_row(
        &w.su,
        &format!(
        "SELECT body, props ->> 'name' FROM message WHERE run_id = '{run}' AND type = 'tool_call'"
    ),
    )
    .await;
    assert_eq!(called.0, "Tool call: work.session.end");
    assert_eq!(called.1, "work.session.end");
    let named: i64 = one(&w.su, &format!(
        "SELECT count(*) FROM outbox WHERE payload #>> '{{data,type}}' = 'agent.partial' AND lower(payload #>> '{{data,payload,run_id}}') = '{run}' \
            AND payload #>> '{{data,payload,tool_call_name}}' = 'work.session.end'"
    ))
    .await;
    assert_eq!(named, 1, "무엇을 하는지 그대로 보여요");
    let came: (String, String) = one_row(&w.su, &format!(
        "SELECT body, props ->> 'output' FROM message WHERE run_id = '{run}' AND type = 'tool_result'"
    ))
    .await;
    assert_eq!(came.0, came.1);
    assert!(
        came.0.contains("○○○○○○○") && !came.0.to_lowercase().contains("session"),
        "{}",
        came.0
    );
}

async fn one_row(su: &momo_db::PgPool, sql: &str) -> (String, String) {
    momo_db::sqlx::query_as(sql)
        .fetch_one(su)
        .await
        .expect("a row")
}

/// DM에서는 답을 올리기 전에 방의 순번부터 잡아요. 워커도 긴 답을 그 앞에서 한 번만 견줘요. 되돌리면: 닫는 조각이 답을 다시 훑거나,
/// 순번을 잡은 뒤에 견주면 빨개져요.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_worker_reads_an_answer_before_it_takes_the_counter() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let _guard = test_lock().await;
    let rig = Rig::of_two().await;
    let bad = word("bad");
    rig.filter(&bad).await;
    let run = rig.ask(&rig.w.script.handle, "help me").await;
    let log = sql_log::Log::default();
    let capture = tracing_subscriber::registry()
        .with(log.clone())
        .set_default();
    let model = Model {
        first: format!("so {bad}"),
        ..Model::default()
    };
    work(Arc::new(model)).await;
    log.assert_words_come_before_the_counter("워커의 답");
    drop(capture);
    assert_eq!(rig.end_of(run).await, "succeeded 0");
    assert_eq!(rig.in_the_room(&bad).await.0, 0);
}

/// What a model says before its first word opens no message, but whoever has the room open sees that somebody writes there.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_sees_it_write() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        let run = rig.ask(&rig.w.script.handle, "help me").await;
        let go = Arc::new(Notify::new());
        let model = Arc::new(Model {
            halfway: Some(go.clone()),
            then: "\n \n".to_string(),
            ..Model::default()
        });
        let at_work = tokio::spawn(work(model.clone()));
        while model.asked.load(Ordering::SeqCst) == 0 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        rig.shut(how).await;
        go.notify_one();
        at_work.await.expect("the worker");
        let shown: i64 = one(&rig.w.su, &format!(
            "SELECT count(*) FROM outbox WHERE kind = 'broadcast' AND payload #>> '{{data,type}}' = 'agent.partial' \
                AND lower(payload #>> '{{data,payload,run_id}}') = '{run}'"
        ))
        .await;
        if how == Shut::No {
            assert!(shown > 0, "it is shown where something new may be said");
            continue;
        }
        assert_eq!(shown, 0, "{how:?}");
        rig.assert_called_off(run, &format!("{how:?}")).await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_for_a_tool_puts_up_no_card() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        exec(&rig.w.su, &format!(
            "UPDATE agent_profile SET enabled_tools = '[\"work.session.end\"]' WHERE agent_member_id = '{}'",
            rig.w.script.id
        ))
        .await;
        let run = rig.ask(&rig.w.script.handle, "help me").await;
        let (first, wanted) = (word("first"), word("wanted"));
        let go = Arc::new(Notify::new());
        let model = Arc::new(Model {
            first: first.clone(),
            halfway: Some(go.clone()),
            asks_for: Some(json!({"session_id": Uuid::new_v4(), "why": wanted}).to_string()),
            ..Model::default()
        });
        let at_work = tokio::spawn(work(model.clone()));
        let growing = rig.growing(run, &first).await;
        rig.shut(how).await;
        go.notify_one();
        at_work.await.expect("the worker");
        work(model.clone()).await;
        if how == Shut::No {
            assert_eq!(rig.end_of(run).await, "awaiting_approval 0");
            assert_eq!(rig.cards_that_wait().await, 1);
            continue;
        }
        rig.assert_called_off(run, &format!("{how:?}")).await;
        rig.nowhere(&wanted, &format!("{how:?}")).await;
        assert_eq!(rig.cards_that_wait().await, 0, "{how:?}: nobody is asked");
        assert_eq!(
            rig.standing(growing).await,
            format!("{first}|false|cancelled"),
            "{how:?}"
        );
        let spent: i64 = one(
            &rig.w.su,
            &format!("SELECT count(*) FROM usage_ledger WHERE run_id = '{run}'"),
        )
        .await;
        assert_eq!(spent, 1, "{how:?}: what it cost");
    }
}

/// The card is a line from before, and saying yes or no to it says nothing new. The turn that would go on after it is over. In a
/// channel it goes on: the two of them are not alone there.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_card_that_was_there_is_pressed_and_its_turn_is_over() {
    let _guard = test_lock().await;
    for (how, channel) in EVERY_WAY
        .map(|how| (how, false))
        .into_iter()
        .chain([(Shut::Blocked, true)])
    {
        for approve in [true, false] {
            let rig = Rig::of_two().await;
            let (w, what) = (&rig.w, format!("{how:?}, {approve}, a channel: {channel}"));
            let room = if channel { w.room } else { w.group };
            exec(&w.su, &format!(
                "UPDATE agent_profile SET enabled_tools = '[\"work.session.end\"]' WHERE agent_member_id = '{}'",
                w.script.id
            ))
            .await;
            let run = rig.ask_in(room, &w.script.handle, "help me").await;
            let asks = Model {
                asks_for: Some(
                    json!({"session_id": Uuid::new_v4(), "why": "it is done"}).to_string(),
                ),
                ..Model::default()
            };
            work(Arc::new(asks)).await;
            assert_eq!(rig.end_of(run).await, "awaiting_approval 0", "{what}");
            let card: Uuid = one(
                &w.su,
                &format!(
                    "SELECT id FROM approval WHERE workspace_id = '{}' AND status = 'pending'",
                    w.ws
                ),
            )
            .await;
            rig.shut(how).await;
            let lines = rig.lines(room).await;
            let body = json!({"approval_id": card, "approve": approve, "client_decision_id": Uuid::new_v4()});
            let path = format!("/approvals/{card}/decision");
            let pressed = w.call(&w.member.jwt, Method::POST, &path, Some(body)).await;
            assert_eq!(pressed.status, 200, "{what}: {}", pressed.text);
            let answer = word("answer");
            let model = Arc::new(Model {
                first: answer.clone(),
                ..Model::default()
            });
            for _ in 0..3 {
                work(model.clone()).await;
            }
            assert_eq!(rig.cards_that_wait().await, 0, "{what}");
            let said = mentions(&w.su, &answer).await;
            if !approve {
                assert_eq!(
                    rig.end_of(run).await,
                    "cancelled approval_rejected 0",
                    "{what}"
                );
                continue;
            }
            if how == Shut::No || channel {
                assert_eq!(rig.end_of(run).await, "succeeded 0", "{what}");
                assert!(!said.is_empty(), "{what}");
                continue;
            }
            assert_eq!((said, rig.lines(room).await), (vec![], lines), "{what}");
            let asked = model.asked.load(Ordering::SeqCst);
            assert_eq!(asked, 0, "{what}: no model is asked");
            rig.assert_called_off(run, &what).await;
        }
    }
}

// ---- agents that run elsewhere -----------------------------------------------------------------------------------------

/// What an agent that runs outside brings back for the run it took. Every one of them carries `words`.
async fn brings_back(rig: &Rig, what: &str, lease: &str, words: &str) -> Value {
    let (w, id) = (&rig.w, Uuid::new_v4());
    let (tool, arguments) = match what {
        "an event" => (
            "oort_run_event",
            json!({"leaseHandle": lease, "status": "streaming", "textDelta": words, "detail": words}),
        ),
        "what it is at" => (
            "oort_run_event",
            json!({"leaseHandle": lease, "status": "running", "stage": words,
                   "activities": [{"id": "a1", "kind": "read", "label": words, "status": "in_progress"}],
                   "plan": [{"text": words, "status": "in_progress"}]}),
        ),
        "a question" => {
            let line: Uuid = one(
                &w.su,
                &format!(
                    "SELECT id FROM message WHERE channel_id = '{}' ORDER BY seq LIMIT 1",
                    w.group
                ),
            )
            .await;
            (
                "oort_action_propose",
                json!({"handle": lease, "actionId": "message.pin", "args": {"messageId": line}, "rationale": words}),
            )
        }
        "a suggestion" => (
            "oort_card_suggest",
            json!({"handle": lease, "clientMsgId": id, "commandId": "ai.connect", "args": {"harness": "claude"}, "body": words}),
        ),
        "a post" => (
            "oort_message_post",
            json!({"channelId": w.group, "clientMsgId": id, "body": words, "leaseHandle": lease}),
        ),
        "an answer" => (
            "oort_run_complete",
            json!({"leaseHandle": lease, "status": "succeeded", "body": words, "usage": {"promptTokens": 5, "completionTokens": 5}}),
        ),
        "its failure" => (
            "oort_run_complete",
            json!({"leaseHandle": lease, "status": "failed", "error": words}),
        ),
        other => panic!("nothing to do for {other}"),
    };
    w.try_tool(tool, arguments).await
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_outside_is_told_that_it_is_over() {
    let _guard = test_lock().await;
    for what in [
        "an event",
        "what it is at",
        "a question",
        "a suggestion",
        "a post",
        "an answer",
        "its failure",
    ] {
        for how in EVERY_WAY {
            let rig = Rig::of_two().await;
            let (w, case) = (&rig.w, format!("{what}, {how:?}"));
            exec(&w.su, &format!(
                "UPDATE hosted_agent_connection SET approved_scopes = approved_scopes || 'workspace:propose'::text WHERE agent_member_id = '{0}'; \
                 UPDATE token SET scopes = scopes || 'workspace:propose'::text WHERE actor_member_id = '{0}'",
                w.bot.id
            ))
            .await;
            let run = rig.ask(&w.bot.handle, "help me").await;
            let lease = w.claim().await;
            rig.shut(how).await;
            let before = rig.said_in(w.group).await;
            let words = word("later");
            let answer = brings_back(&rig, what, &lease, &words).await;
            let done = answer.get("error").is_none() && answer["result"]["isError"] != json!(true);
            if how == Shut::No {
                assert!(done, "{case}: {answer}");
                let somewhere = mentions(&w.su, &words).await;
                assert!(!somewhere.is_empty(), "{case}: it is somewhere");
                if what == "what it is at" {
                    let shown = ("agent_run_event".to_string(), 3);
                    assert!(somewhere.contains(&shown), "{case}: {somewhere:?}");
                }
                continue;
            }
            assert!(!done, "{case}: {answer}");
            rig.assert_called_off(run, &case).await;
            rig.nowhere(&words, &case).await;
            assert_eq!(rig.said_in(w.group).await, before, "{case}");
            assert_eq!(rig.cards_that_wait().await, 0, "{case}");
            if what == "an answer" {
                let spent: i64 = one(
                    &w.su,
                    &format!("SELECT count(*) FROM usage_ledger WHERE run_id = '{run}'"),
                )
                .await;
                assert_eq!(spent, 1, "{case}: what it cost");
            }
            // It asks whether there is more to do for the run, and whether anything else waits.
            let again = w
                .tool("oort_job_start", json!({"leaseHandle": lease}))
                .await;
            assert_eq!(
                (&again["job"], &again["closed"]),
                (&Value::Null, &json!("run_settled")),
                "{case}: {again}"
            );
            let claimed = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
            assert_eq!(claimed["jobs"], json!([]), "{case}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn work_that_waited_is_handed_to_nobody_outside() {
    let _guard = test_lock().await;
    for (tool, arguments) in [
        ("oort_jobs_claim", json!({"limit": 10})),
        ("oort_job_start", json!({})),
        // It took the work in time and comes back to it.
        ("again", Value::Null),
    ] {
        for how in EVERY_WAY {
            let rig = Rig::of_two().await;
            let (w, case) = (&rig.w, format!("{tool}, {how:?}"));
            let words = word("asked");
            let run = rig.ask(&w.bot.handle, &words).await;
            let mut call = (tool, arguments.clone());
            if tool == "again" {
                call = ("oort_job_start", json!({"leaseHandle": w.claim().await}));
            }
            rig.shut(how).await;
            let given = w.tool(call.0, call.1).await.to_string();
            assert_eq!(given.contains(&words), how == Shut::No, "{case}: {given}");
            if how != Shut::No {
                rig.assert_called_off(run, &case).await;
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_app_that_runs_agents_is_told_the_same() {
    let _guard = test_lock().await;
    for what in ["waits", "events", "complete"] {
        for how in EVERY_WAY {
            let rig = Rig::with(|state| {
                state.with_agent_gateway(AgentGatewaySettings {
                    mode: AgentGatewayMode::Gateway,
                    ..AgentGatewaySettings::default()
                })
            })
            .await;
            rig.let_script_in().await;
            let (w, case) = (&rig.w, format!("{what}, {how:?}"));
            let made = w
                .call(
                    &w.owner.jwt,
                    Method::POST,
                    &format!("/agents/{}/credentials", w.script.id),
                    Some(json!({"label": "an app"})),
                )
                .await;
            assert_eq!(made.status, 201, "{}", made.text);
            let key = made.body["token"].as_str().expect("a key").to_string();
            let run = rig.ask(&w.script.handle, "help me").await;
            let waiting = format!("/agents/{}/gateway/jobs/pending", w.script.id);
            let words = word("later");
            if what == "waits" {
                rig.shut(how).await;
                let given = w.call(&key, Method::GET, &waiting, None).await;
                assert_eq!(given.status, 200, "{case}: {}", given.text);
                let jobs = given.body["jobs"].as_array().expect("jobs").len();
                assert_eq!(jobs, usize::from(how == Shut::No), "{case}: {}", given.text);
            } else {
                let job = w.call(&key, Method::GET, &waiting, None).await.body["jobs"][0].clone();
                rig.shut(how).await;
                let before = rig.said_in(w.group).await;
                let mut report = json!({"job_id": job["id"], "lease_id": job["leaseId"]});
                let more = match what {
                    "events" => json!({"status": "streaming", "text_delta": words}),
                    _ => {
                        json!({"status": "succeeded", "body": words, "usage": {"prompt_tokens": 5, "completion_tokens": 5}})
                    }
                };
                for (name, value) in more.as_object().expect("an object") {
                    report[name] = value.clone();
                }
                let path = format!("/agent-runs/{run}/gateway/{what}");
                let answer = w.call(&key, Method::POST, &path, Some(report)).await;
                if how == Shut::No {
                    assert_eq!(answer.status, 200, "{case}: {}", answer.text);
                    continue;
                }
                assert_unavailable(&answer, &case);
                rig.nowhere(&words, &case).await;
                assert_eq!(rig.said_in(w.group).await, before, "{case}");
                let spent: i64 = one(
                    &w.su,
                    &format!("SELECT count(*) FROM usage_ledger WHERE run_id = '{run}'"),
                )
                .await;
                assert_eq!(spent, i64::from(what == "complete"), "{case}: what it cost");
            }
            if how != Shut::No {
                rig.assert_called_off(run, &case).await;
            }
        }
    }
}

/// Whoever writes an answer over REST may not come back once it was refused. The server closes the message for them.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_line_that_grew_over_rest_is_closed_for_its_writer() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        let w = &rig.w;
        let run = rig.ask(&w.script.handle, "help me").await;
        exec(
            &w.su,
            &format!(
                "UPDATE agent_run SET status = 'running', started_at = now() WHERE id = '{run}'"
            ),
        )
        .await;
        let growing = w.say(&w.script.bearer, w.group, None, "so far").await;
        exec(&w.su, &format!(
            "UPDATE message SET run_id = '{run}', props = '{{\"momo.stream\": {{\"rev\": 3, \"streaming\": true}}}}' WHERE id = '{growing}'"
        ))
        .await;
        rig.shut(how).await;
        let words = word("later");
        let slice =
            json!({"body": format!("so far {words}"), "stream": {"rev": 4, "final": false}});
        let path = format!("/messages/{growing}");
        let answer = w
            .call(&w.script.bearer, Method::PATCH, &path, Some(slice))
            .await;
        if how == Shut::No {
            assert_eq!(answer.status, 200, "{}", answer.text);
            assert_eq!(rig.standing(growing).await, format!("so far {words}|true"));
            continue;
        }
        assert_unavailable(&answer, &format!("{how:?}"));
        assert_eq!(
            rig.standing(growing).await,
            "so far|false|cancelled",
            "{how:?}"
        );
        rig.assert_called_off(run, &format!("{how:?}")).await;
        rig.nowhere(&words, &format!("{how:?}")).await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_run_can_be_stopped_there() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        let w = &rig.w;
        let run = rig.ask(&w.script.handle, "help me").await;
        rig.shut(how).await;
        let before = rig.said_in(w.group).await;
        let path = format!("/agent-runs/{run}/cancel");
        let stopped = w.call(&w.member.jwt, Method::POST, &path, None).await;
        assert_eq!(stopped.status, 200, "{how:?}: {}", stopped.text);
        assert!(rig.end_of(run).await.starts_with("cancelled "), "{how:?}");
        assert!(!rig.end_of(run).await.contains(CODE), "somebody stopped it");
        let said = rig.said_in(w.group).await;
        assert_eq!(said == before, how != Shut::No, "{how:?}: {said}");
        let line: Option<String> = one(&w.su, &format!(
            "SELECT detail ->> 'system_message_id' FROM audit_log WHERE run_id = '{run}' AND detail ? 'system_message_id'"
        ))
        .await;
        assert_eq!(line.is_some(), how == Shut::No, "{how:?}: {line:?}");
    }
}

// ---- lines that only tell of something --------------------------------------------------------------------------------

impl Rig {
    async fn lines(&self, room: Uuid) -> i64 {
        one(
            &self.w.su,
            &format!("SELECT count(*) FROM message WHERE channel_id = '{room}'"),
        )
        .await
    }

    async fn seated_now(&self, room: Uuid, who: Uuid) -> bool {
        one(&self.w.su, &format!(
            "SELECT EXISTS (SELECT 1 FROM membership WHERE channel_id = '{room}' AND member_id = '{who}' AND left_at IS NULL)"
        ))
        .await
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_is_shown_out_and_a_person_leaves() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        // Somebody asks the agent to go. What it was at is stopped.
        let rig = Rig::of_two().await;
        let (w, what) = (&rig.w, format!("{how:?}"));
        let run = rig.ask(&w.script.handle, "help me").await;
        rig.shut(how).await;
        let lines = rig.lines(w.group).await;
        let path = format!("/channels/{}/dm-agents/{}", w.group, w.script.id);
        let gone = w.call(&w.member.jwt, Method::DELETE, &path, None).await;
        assert_eq!(gone.status, 200, "{what}: {}", gone.text);
        assert!(!rig.seated_now(w.group, w.script.id).await, "{what}");
        assert!(rig.end_of(run).await.starts_with("cancelled "), "{what}");
        assert_eq!(
            rig.lines(w.group).await - lines,
            i64::from(how == Shut::No),
            "{what}"
        );

        // The last person who may still write leaves a group with an agent in it.
        let (me, them, third) = (rig.person().await, rig.person().await, rig.person().await);
        let made = rig.group(&me, &[them.id, third.id]).await;
        assert_eq!(made.status, 201, "{}", made.text);
        let room = id_at(&made.body["channel"]["id"]);
        let asked = w.say(&me.jwt, room, None, "come in").await;
        rig.admit(room, w.script.id, asked, me.id, &[them.id, third.id])
            .await;
        rig.suspend(them.id).await;
        match how {
            Shut::No => {}
            Shut::Blocked => rig.block(third.id, me.id).await,
            Shut::Suspended => rig.suspend(third.id).await,
        }
        let left = w
            .call(
                &me.jwt,
                Method::DELETE,
                &format!("/channels/{room}/members/me"),
                None,
            )
            .await;
        assert!((200..300).contains(&left.status), "{what}: {}", left.text);
        assert!(!rig.seated_now(room, me.id).await, "{what}");
    }
}

/// Somebody's own agent works for somebody else when they are suspended, or taken out of the workspace. It is done all the same.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_stays_because_their_agent_works() {
    let _guard = test_lock().await;
    for away in ["suspended", "removed"] {
        for blocked in [false, true] {
            let rig = Rig::new().await;
            let (w, what) = (&rig.w, format!("{away}, {blocked}"));
            no_jobs_wait(&rig).await;
            let (me, them) = (rig.person().await, rig.person().await);
            let agent = rig.agent(them.id).await.id;
            let room = rig.room(false, &[me.id, agent]).await;
            let asked = w.say(&me.jwt, room, None, "help me").await;
            let run: Uuid = one(
                &w.su,
                &format!("SELECT id FROM agent_run WHERE trigger_message_id = '{asked}'"),
            )
            .await;
            exec(&w.su, &format!(
                "UPDATE agent SET classification = 'personal', classification_source = 'self_registration' WHERE member_id = '{agent}'"
            ))
            .await;
            if blocked {
                rig.block(them.id, me.id).await;
            }
            let lines = rig.lines(room).await;
            let (method, path) = match away {
                "suspended" => (Method::POST, format!("/members/{}/suspend", them.id)),
                _ => (Method::DELETE, format!("/members/{}", them.id)),
            };
            let done = w.call(&w.owner.jwt, method, &path, None).await;
            assert!((200..300).contains(&done.status), "{what}: {}", done.text);
            let answer = word("answer");
            let model = Arc::new(Model {
                first: answer.clone(),
                ..Model::default()
            });
            work(model).await;
            assert!(
                rig.end_of(run).await.ends_with(" 0"),
                "{what}: nothing waits"
            );
            rig.nowhere(&answer, &what).await;
            assert_eq!(rig.lines(room).await, lines, "{what}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_run_nobody_answered_for_runs_out() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        let w = &rig.w;
        let run = rig.ask(&w.bot.handle, "help me").await;
        w.claim().await;
        rig.shut(how).await;
        let long_ago = "now() - interval '5 hours'";
        exec(&w.su, &format!(
            "UPDATE outbox SET lease_acquired_at = {long_ago} - interval '1 hour', lease_expires_at = {long_ago} \
               WHERE kind = 'agent_job' AND lower(payload ->> 'run_id') = '{run}'; \
             ALTER TABLE agent_run_event DISABLE TRIGGER USER; \
             UPDATE agent_run_event SET created_at = {long_ago} WHERE run_id = '{run}'; \
             ALTER TABLE agent_run_event ENABLE TRIGGER USER; \
             ALTER TABLE agent_run DISABLE TRIGGER USER; \
             UPDATE agent_run SET created_at = {long_ago}, updated_at = {long_ago}, started_at = {long_ago} WHERE id = '{run}'; \
             ALTER TABLE agent_run ENABLE TRIGGER USER"
        ))
        .await;
        let lines = rig.lines(w.group).await;
        let policy = momo_outbox::StallPolicy::default();
        momo_notifier::run_stall_sweep::sweep_stalled_runs(&momo_notifier_pool().await, policy, 50)
            .await
            .expect("a look");
        assert!(
            rig.end_of(run).await.starts_with("timed_out "),
            "{how:?}: {}",
            rig.end_of(run).await
        );
        assert_eq!(
            rig.lines(w.group).await - lines,
            i64::from(how == Shut::No),
            "{how:?}"
        );
    }
}

/// A computer of somebody's own, and what it signs.
struct Computer {
    id: Uuid,
    seed: [u8; 32],
}

impl Rig {
    async fn computer(&self) -> Computer {
        self.computer_of(self.w.member.id).await
    }

    async fn computer_of(&self, who: Uuid) -> Computer {
        let (id, mut seed) = (Uuid::new_v4(), [7u8; 32]);
        seed[..16].copy_from_slice(id.as_bytes());
        let key = ed25519_dalek::SigningKey::from_bytes(&seed);
        let key = base64::engine::general_purpose::STANDARD.encode(key.verifying_key().to_bytes());
        exec(&self.w.su, &format!(
            "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, public_key, capabilities, last_seen_at) \
             VALUES ('{id}', '{}', 'member', '{who}', 'app', 'my computer', '{key}', '{{}}', clock_timestamp())",
            self.w.ws
        ))
        .await;
        Computer { id, seed }
    }

    /// Work that `member` starts on it, told in this room.
    async fn at_work(&self, computer: &Computer, room: Uuid) -> Uuid {
        let body =
            json!({"channelId": room, "hostId": computer.id, "tool": "codex", "label": "tidy up"});
        let w = &self.w;
        let started = w
            .call(&w.member.jwt, Method::POST, "/work-sessions", Some(body))
            .await;
        assert_eq!(started.status, 201, "{}", started.text);
        id_at(&started.body["workSession"]["id"])
    }

    /// The computer tells the server something about a session.
    async fn told_by(&self, computer: &Computer, session: Uuid, body: Value) -> Reply {
        self.signed(computer, &session.to_string(), body).await
    }

    async fn signed(&self, computer: &Computer, session: &str, body: Value) -> Reply {
        let path = format!("/v1/workspaces/{}/work-sessions/{session}", self.w.ws);
        let raw = serde_json::to_vec(&body).expect("json");
        let (at, request) = (chrono::Utc::now().timestamp_millis(), Uuid::new_v4());
        let payload = momo_wire::signing::request_payload(
            "PATCH",
            &path,
            self.w.ws,
            computer.id,
            at,
            &momo_wire::signing::sha256_hex(&raw),
            request,
        );
        let signature = momo_wire::signing::sign_base64(&computer.seed, &payload).expect("sign");
        let answer = self
            .w
            .http
            .patch(format!("{}{path}", self.w.base))
            .header("Authorization", format!("MomoHost {}", computer.id))
            .header("X-Momo-Work-Host-Sent-At", at.to_string())
            .header("X-Momo-Work-Host-Signature", signature)
            .header("X-Momo-Work-Host-Request-ID", request.to_string())
            .header("content-type", "application/json")
            .body(raw)
            .send()
            .await
            .expect("an answer");
        let (status, text) = (
            answer.status().as_u16(),
            answer.text().await.expect("a body"),
        );
        reply(status, serde_json::from_str(&text).unwrap_or(Value::Null))
    }
}

/// What a session tells, in the words of the wire.
fn event(session: Uuid, room: Uuid, kind: &str, more: Value) -> Value {
    let mut payload = json!({"run_id": session, "work_session_id": session, "channel_id": room});
    for (name, value) in more.as_object().expect("an object") {
        payload[name] = value.clone();
    }
    let ts = chrono::Utc::now().timestamp_millis();
    json!({"event": {"event_id": Uuid::new_v4(), "type": kind, "v": 1, "ts": ts, "payload": payload}})
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn work_on_a_computer_goes_on_and_says_nothing() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::of_two().await;
        let (w, what) = (&rig.w, format!("{how:?}"));
        let computer = rig.computer().await;
        let session = rig.at_work(&computer, w.group).await;
        let told = |kind: &str, more: Value| event(session, w.group, kind, more);
        // It asked for a permission in time.
        let asks = |words: &str| {
            told(
                "approval.requested",
                json!({"action": "requested", "action_type": "tool_call", "status": "pending",
                       "options": [{"option_id": "yes", "name": words, "kind": "allow_once"}, {"option_id": "no", "name": "no", "kind": "reject_once"}]}),
            )
        };
        let before = asks("run the tests");
        let first = rig.told_by(&computer, session, before.clone()).await;
        assert_eq!(first.status, 200, "{}", first.text);

        rig.shut(how).await;
        let lines = rig.lines(w.group).await;
        let (words, question) = (word("words"), word("question"));
        for event in [
            told("agent.partial", json!({"text_delta": words})),
            asks(&question),
        ] {
            let taken = rig.told_by(&computer, session, event).await;
            assert_eq!(taken.status, 200, "{what}: {}", taken.text);
        }
        if how == Shut::No {
            assert_eq!(rig.lines(w.group).await - lines, 2);
        } else {
            assert_eq!(rig.lines(w.group).await, lines, "{what}");
            rig.nowhere(&words, &what).await;
            rig.nowhere(&question, &what).await;
        }
        // The question from before can still be answered, and whoever has it open sees that.
        let yes = w
            .call(
                &w.member.jwt,
                Method::POST,
                &format!("/work-sessions/{session}/permission-decisions"),
                Some(json!({"requestEventId": before["event"]["event_id"], "optionId": "yes", "kind": "allow_once"})),
            )
            .await;
        assert_eq!(yes.status, 200, "{what}: {}", yes.text);
        let closed: i64 = one(&w.su, &format!(
            "SELECT count(*) FROM outbox WHERE payload #>> '{{data,type}}' = 'approval.decided' AND payload::text LIKE '%{}%'",
            before["event"]["event_id"].as_str().expect("an id")
        ))
        .await;
        assert_eq!(closed, 1, "{what}: the card closes on every screen");
        for (told, status) in [
            (json!({"status": "idle", "exitCode": 0}), "idle"),
            (json!({"status": "running"}), "running"),
            (json!({"status": "ended", "exitCode": 3}), "ended"),
        ] {
            let taken = rig.told_by(&computer, session, told).await;
            assert_eq!(
                (taken.status, &taken.body["workSession"]["status"]),
                (200, &json!(status)),
                "{what}: {}",
                taken.text
            );
        }
        if how != Shut::No {
            assert_eq!(rig.lines(w.group).await, lines, "{what}");
        }
        // Its card is a line from before. How it stands is told there.
        let card: String = one(&w.su, &format!(
            "SELECT m.props ->> 'status' FROM work_session s JOIN message m ON m.id = s.root_message_id WHERE s.id = '{session}'"
        ))
        .await;
        assert_eq!(card, "ended", "{what}");
    }
}

/// 작업이 하는 말도 저장한 줄과 나간 사건이 모두 가려져요. 이 길은 조각이 곧 방에 남는 글이라 조각마다 가려서 내보내요.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_work_on_a_computer_tells_is_masked() {
    let _guard = test_lock().await;
    let rig = Rig::of_two().await;
    let w = &rig.w;
    let computer = rig.computer().await;
    let session = rig.at_work(&computer, w.group).await;
    let words = word("bad");
    rig.filter(&words).await;
    for (kind, more) in [
        (
            "agent.partial",
            json!({"text_delta": format!("so {words}")}),
        ),
        (
            "agent.status",
            json!({"phase": "thinking", "run_status": "running", "detail": format!("at {words}")}),
        ),
    ] {
        let (_, before) = rig.in_the_room(&words).await;
        let told = event(session, w.group, kind, more);
        let taken = rig.told_by(&computer, session, told).await;
        assert_eq!(taken.status, 200, "{kind}: {}", taken.text);
        let (told, hidden) = rig.in_the_room(&words).await;
        assert_eq!(told, 0, "{kind}: {:?}", mentions(&w.su, &words).await);
        // 저장한 줄, 새 글의 방송, 사건의 방송이에요.
        assert!(hidden >= before + 3, "{kind}: {before} → {hidden}");
    }
}

/// A pane of one's own computer that was shared into a 1:1 is on the other side's board, with the branch and the steps the
/// computer sends. Those are words: nothing new of them arrives. It can still be taken back, and it can end.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_shared_pane_has_no_new_words_for_the_other_side() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    for what in [
        "nothing",
        "I blocked them",
        "they blocked me",
        "they are away",
    ] {
        let p = rig.pair().await;
        let computer = rig.computer_of(p.me.id).await;
        let pane = json!({"channelId": p.room, "hostId": computer.id, "tool": "codex", "label": "a pane", "origin": "local_pty"});
        let made = rig
            .call(&p.me.jwt, Method::POST, "/work-sessions", Some(pane))
            .await;
        assert_eq!(made.status, 201, "{what}: {}", made.text);
        let session = id_at(&made.body["workSession"]["id"]);
        let to_share = format!("{session}/share");
        let share = |words: &str, state: &str| json!({"shared": true, "repo": "r", "branch": words, "harness": "codex", "state": state, "stages": [words]});
        let board = || async {
            let seen = rig
                .call(&p.them.jwt, Method::GET, "/work-sessions/shared", None)
                .await;
            seen.text
        };
        let stands = || async {
            let stands: String = one(&rig.w.su, &format!(
                "SELECT concat_ws(' ', (SELECT to_jsonb(s) FROM work_session_share s WHERE s.session_id = '{session}'), \
                        (SELECT count(*) FROM outbox WHERE payload #>> '{{data,type}}' = 'work.session.share_changed' \
                            AND payload::text ILIKE '%{session}%'))"
            ))
            .await;
            stands
        };
        let (before, after) = (word("before"), word("after"));
        let first = share(&before, "running");
        let first = rig.signed(&computer, &to_share, first).await;
        assert_eq!(first.status, 200, "{what}: {}", first.text);
        assert!(board().await.contains(&before), "{what}");

        match what {
            "I blocked them" => rig.block(p.me.id, p.them.id).await,
            "they blocked me" => rig.block(p.them.id, p.me.id).await,
            "they are away" => rig.suspend(p.them.id).await,
            _ => {}
        }
        let (seen, stood) = (board().await, stands().await);
        let more = share(&after, "idle");
        let more = rig.signed(&computer, &to_share, more).await;
        if what == "nothing" {
            assert_eq!(more.status, 200, "{}", more.text);
            assert!(board().await.contains(&after));
            assert_ne!(stands().await, stood);
        } else {
            assert_unavailable(&more, what);
            assert_eq!(board().await, seen, "{what}");
            assert_eq!(stands().await, stood, "{what}");
            rig.nowhere(&after, what).await;
        }

        // What says nothing new goes on: taking it back, and the end of the work.
        let off = json!({"shared": false});
        let off = rig.signed(&computer, &to_share, off).await;
        assert_eq!(off.status, 200, "{what}: {}", off.text);
        assert!(!board().await.contains(&before), "{what}");
        let again = share(&after, "running");
        let again = rig.signed(&computer, &to_share, again).await;
        if what == "nothing" {
            assert_eq!(again.status, 200, "{}", again.text);
        } else {
            assert_unavailable(&again, what);
            rig.nowhere(&after, what).await;
        }
        let path = format!("/work-sessions/{session}");
        let over = json!({"status": "ended"});
        let over = rig.call(&p.me.jwt, Method::PATCH, &path, Some(over)).await;
        assert_eq!(over.status, 200, "{what}: {}", over.text);
    }
}

/// Where the other side left there is nobody to whom a line would say anything, and nobody else to tell what became of the
/// work: the server and agents go on writing there. It is the only such room, and a person may not.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_room_whose_other_side_left_hears_what_became_of_work() {
    let _guard = test_lock().await;
    let mut heard = Vec::new();
    for they_blocked in [false, true] {
        let rig = Rig::with(|state| state.with_work_item_handoff_notifications_enabled(true)).await;
        let w = &rig.w;
        let them = rig.person().await;
        let room = rig.conversation(&w.member, them.id).await;
        let computer = rig.computer().await;
        let session = rig.at_work(&computer, room).await;
        rig.work_item(&them, room).await;
        if they_blocked {
            rig.block(them.id, w.member.id).await;
        }
        let mut lines = vec![rig.lines(room).await];
        let path = format!("/members/{}", them.id);
        let gone = w.call(&w.owner.jwt, Method::DELETE, &path, None).await;
        assert!((200..300).contains(&gone.status), "{}", gone.text);
        lines.push(rig.lines(room).await);
        for told in [
            event(
                session,
                room,
                "agent.partial",
                json!({"text_delta": "tidied"}),
            ),
            json!({"status": "idle", "exitCode": 0}),
            json!({"status": "ended", "exitCode": 3}),
        ] {
            let taken = rig.told_by(&computer, session, told).await;
            assert_eq!(taken.status, 200, "{}", taken.text);
            lines.push(rig.lines(room).await);
        }
        assert_unavailable(&rig.say(&w.member, room).await, "a person");
        heard.push(lines);
    }
    let [plain, blocked] = &heard[..] else {
        panic!("{heard:?}")
    };
    assert!(
        plain.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "work that waits, what a session says, that it rests, and that it failed: a line each: {plain:?}"
    );
    assert_eq!(plain, blocked);
}

// ---- what a person starts ------------------------------------------------------------------------------------------------

/// Saying yes to a seat lets somebody new into the room and says so there. It is refused, and the card stays.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_is_let_in_by_nobody() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let mut refusals = Vec::new();
    for how in EVERY_WAY {
        let p = rig.pair().await;
        w.say(
            &p.me.jwt,
            p.room,
            None,
            &format!("@{} come in", w.bot.handle),
        )
        .await;
        let card: Uuid = one(
            &w.su,
            &format!(
                "SELECT id FROM approval WHERE channel_id = '{}' AND status = 'pending'",
                p.room
            ),
        )
        .await;
        match how {
            Shut::No => {}
            Shut::Blocked => rig.block(p.me.id, p.them.id).await,
            // Whoever is asked can only answer while they are there; the one who asked is away.
            Shut::Suspended => rig.suspend(p.me.id).await,
        }
        let before = rig.seen_in(p.room).await;
        let press = |approve: bool| {
            let body = json!({"approval_id": card, "approve": approve, "client_decision_id": Uuid::new_v4()});
            let path = format!("/approvals/{card}/decision");
            let rig = &rig;
            let jwt = &p.them.jwt;
            async move { rig.call(jwt, Method::POST, &path, Some(body)).await }
        };
        let yes = press(true).await;
        if how == Shut::No {
            assert_eq!(yes.status, 200, "{}", yes.text);
            assert!(rig.seated_now(p.room, w.bot.id).await);
            continue;
        }
        assert_eq!(
            (yes.status, &yes.body["status"]),
            (409, &json!(CODE)),
            "{how:?}: {}",
            yes.text
        );
        assert_eq!(
            rig.seen_in(p.room).await,
            before,
            "{how:?}: no seat, no line, no run"
        );
        let waits: String = one(
            &w.su,
            &format!("SELECT status::text FROM approval WHERE id = '{card}'"),
        )
        .await;
        assert_eq!(waits, "pending", "{how:?}: the card stays");
        refusals.push(without_ids_and_times(&yes.text, &[]));
        let no = press(false).await;
        assert_eq!(no.status, 200, "{how:?}: {}", no.text);
        assert!(!rig.seated_now(p.room, w.bot.id).await);
    }
    let [blocked, away] = &refusals[..] else {
        panic!("{refusals:?}")
    };
    assert_eq!(blocked, away, "neither says which it is");
}

// ---- work ------------------------------------------------------------------------------------------------------------------

impl Rig {
    async fn work_item(&self, by: &Person, home: Uuid) -> i64 {
        let made = self
            .call(
                &by.jwt,
                Method::POST,
                "/work-items",
                Some(json!({"title": "tidy up", "homeChannelId": home})),
            )
            .await;
        assert_eq!(made.status, 201, "{}", made.text);
        made.body["workItem"]["number"].as_i64().expect("a number")
    }

    /// How much work of this home waits for somebody to have it.
    async fn handoffs(&self, home: Uuid) -> i64 {
        one(&self.w.su, &format!(
            "SELECT count(*) FROM work_item_handoff WHERE home_channel_id = '{home}' AND status = 'pending'"
        ))
        .await
    }
}

/// Work whose home is a conversation where nothing new is taken is handed on all the same, and nothing is said there.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn work_is_handed_on_without_a_word() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::with(|state| state.with_work_item_handoff_notifications_enabled(true)).await;
        let (w, what) = (&rig.w, format!("{how:?}"));
        let number = rig.work_item(&w.member, w.group).await;
        rig.shut(how).await;
        let lines = rig.lines(w.group).await;
        if how != Shut::Suspended {
            let path = format!("/work-items/{number}/assignee");
            for to in [w.admin.id, w.member.id] {
                let body = Some(json!({"memberId": to}));
                let given = w.call(&w.admin.jwt, Method::PUT, &path, body).await;
                assert_eq!(given.status, 200, "{what}: {}", given.text);
            }
            assert_eq!(rig.lines(w.group).await, lines, "{what}");
        }

        // Somebody who has work is taken out of the workspace, and nobody who stays in its home may give it to somebody
        // else. The room is told that it waits: whoever is left has nobody there who is apart from them. Not when they are
        // away themselves.
        let (me, them) = (rig.person().await, rig.person().await);
        let room = rig.conversation(&me, them.id).await;
        rig.work_item(&me, room).await;
        match how {
            Shut::No => {}
            Shut::Blocked => rig.block(them.id, me.id).await,
            Shut::Suspended => rig.suspend(them.id).await,
        }
        let lines = rig.lines(room).await;
        let path = format!("/members/{}", me.id);
        let gone = w.call(&w.owner.jwt, Method::DELETE, &path, None).await;
        assert!((200..300).contains(&gone.status), "{what}: {}", gone.text);
        assert_eq!(rig.handoffs(room).await, 1, "{what}: it waits");
        let told = i64::from(how != Shut::Suspended);
        assert_eq!(rig.lines(room).await - lines, told, "{what}");
    }
}

/// A question about work is a card. Where nothing new is taken it goes on being held; the work is handed on.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_question_is_held_while_its_home_is_shut() {
    let _guard = test_lock().await;
    for how in EVERY_WAY {
        let rig = Rig::with(|state| state.with_work_item_handoff_notifications_enabled(true)).await;
        let (w, what) = (&rig.w, format!("{how:?}"));
        let third = rig.person().await;
        let made = rig.group(&w.member, &[w.admin.id, third.id]).await;
        assert_eq!(made.status, 201, "{}", made.text);
        let room = id_at(&made.body["channel"]["id"]);
        let number = rig.work_item(&w.member, room).await;
        let asked = w.say(&w.member.jwt, room, None, "come in").await;
        rig.admit(room, w.bot.id, asked, w.member.id, &[w.admin.id, third.id])
            .await;
        let path = format!("/members/{}", w.member.id);
        let gone = w.call(&w.owner.jwt, Method::DELETE, &path, None).await;
        assert!((200..300).contains(&gone.status), "{what}: {}", gone.text);
        // Asked while the work waited.
        let question = word("question");
        exec(&w.su, &format!(
            "WITH h AS (SELECT * FROM work_item_handoff WHERE home_channel_id = '{room}' AND status = 'pending'), \
                  r AS (INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, work_item_id, status) \
                        SELECT h.workspace_id, '{bot}', '{room}', h.work_item_id, 'running' FROM h RETURNING id) \
             INSERT INTO work_item_held_question (workspace_id, work_item_id, handoff_id, run_id, channel_id, requested_by, question_text, idempotency_key) \
             SELECT h.workspace_id, h.work_item_id, h.id, r.id, '{room}', '{bot}', '{question}', 'one' FROM h, r",
            bot = w.bot.id
        ))
        .await;
        match how {
            Shut::No => {}
            Shut::Blocked => rig.block(third.id, w.admin.id).await,
            Shut::Suspended => rig.suspend(third.id).await,
        }
        let lines = rig.lines(room).await;
        let path = format!("/work-items/{number}");
        let body = Some(json!({"memberId": w.admin.id}));
        let given = w
            .call(&w.admin.jwt, Method::PUT, &format!("{path}/assignee"), body)
            .await;
        assert_eq!(given.status, 200, "{what}: {}", given.text);
        assert_eq!(rig.handoffs(room).await, 0, "{what}: it is handed on");
        let stands = "SELECT status FROM work_item_held_question WHERE question_text";
        let now: String = one(&w.su, &format!("{stands} = '{question}'")).await;
        let shut = how != Shut::No;
        assert_eq!(now, if shut { "held" } else { "sent" }, "{what}");
        assert_eq!(rig.lines(room).await - lines, i64::from(!shut), "{what}");
        assert_eq!(rig.cards_that_wait().await, i64::from(!shut), "{what}");
        // Nor is another one taken now. Whoever asks is told so and asks again later.
        let (ws, work_item_id, run_id): (Uuid, Uuid, Uuid) = momo_db::sqlx::query_as(
            "SELECT workspace_id, work_item_id, run_id FROM work_item_held_question WHERE question_text = $1",
        )
        .bind(&question)
        .fetch_one(&w.su)
        .await
        .expect("the question");
        let another = NewWorkItemQuestion {
            work_item_id,
            run_id,
            requested_by: w.bot.id,
            question_text: word("another"),
            extra_payload: json!({}),
            response_ttl_seconds: DEFAULT_QUESTION_RESPONSE_TTL_SECONDS,
            idempotency_key: "two".to_string(),
        };
        let taken = with_tenant_tx(&w.app, ws, move |conn| {
            Box::pin(async move { submit_work_item_question_in_tx(conn, ws, another).await })
        })
        .await
        .expect("an answer");
        let refused = Err(WorkItemQuestionRejected::HomeTakesNothingNew);
        assert_eq!(taken == refused, shut, "{what}: {taken:?}");
        assert_eq!(rig.cards_that_wait().await, 2 * i64::from(!shut), "{what}");
        // Work that is done has no questions left.
        if shut {
            let body = Some(json!({"state": "done"}));
            let done = w
                .call(&w.admin.jwt, Method::POST, &format!("{path}/close"), body)
                .await;
            assert_eq!(done.status, 200, "{what}: {}", done.text);
            let now: String = one(&w.su, &format!("{stands} = '{question}'")).await;
            assert_eq!(now, "cancelled", "{what}");
        }
    }
}
