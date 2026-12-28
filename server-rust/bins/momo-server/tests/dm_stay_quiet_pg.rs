//! #8097 (ADR-0217 증보 2026-12-29) — the team AI may stay quiet, where nobody called it.
//!
//! In a DM two people share with it, a line that goes on from its answer wakes it by a rule that does not read what is meant.
//! So 「고마워요」 wakes it, and so does what one of the two says to the other. End to end, as `dm_answers_team_ai_pg.rs`: the
//! real router, one real worker, and a model that is a loopback HTTP server. What is asserted of the model is what it was
//! **sent**; that a real one knows when to stay quiet is not a thing these tests can say.
//!
//! | test | goes red if |
//! |---|---|
//! | `a_turn_with_nothing_to_say_leaves_nothing` | the call of the tool is not looked for, the turn ends as `succeeded` or `failed`, its eye, the rail, its audit row, what it spent or its job is forgotten, or the agent's history does not say why it ended |
//! | `it_opens_nothing_and_closes_nothing` | a quiet turn is gone on from, or ends the five minutes of the answer before it |
//! | `whoever_calls_it_is_answered` | the tool or the sentence is given to a turn somebody called it into |
//! | `it_wins_over_whatever_comes_with_it` | a card or the words of the same answer are looked at first |
//! | `two_bubbles_are_weighed_together` | the lines a turn answers are not weighed as one |
//! | `it_may_look_first` | the tool leaves with the reading tools, or the sentence is lost when the request is written again |
//! | `a_turn_somebody_stopped_keeps_its_end` | the end of a run that is over is written over, or what the turn spent is not |
//! | `a_second_attempt_may_stay_quiet_too` | the mark a failed attempt left is taken for the end |
//!
//! Isolated database only: `cargo test -p momo-server --test dm_stay_quiet_pg -- --ignored --test-threads=1` with `DATABASE_URL`.

mod common;
#[path = "common/team_ai_world.rs"]
mod team_ai_world;

use std::sync::Arc;

use async_trait::async_trait;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, ChatUsage, ProviderEndpoint, ProviderError,
    ProviderToolCall,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::sqlx;
use momo_settings::{seal_bearer, upsert_link, EgressPolicy};
use momo_test_support::{database_url, momo_worker_pool_with_max};
use serde_json::{json, Value};
use team_ai_world::{run_of, seed_channel, set_job, set_run, world, Reply, World};
use uuid::Uuid;

const STAY_QUIET: &str = "stay_quiet";
/// Why a model says it stays quiet. Nobody is told.
const REASON: &str = "상대에게-한-말이라서";
/// The sentence the model is given with a line nobody called it with.
const TOLD: &str = "맨 위의 글은 너를 부르지 않고, 네가 한 답에 이어서 쓴 글이야.";

impl World {
    /// A DM of the two people that says it was made as a group, with the team AI in it and one request answered.
    async fn after_an_answer(&self) -> (Uuid, Uuid) {
        let (ws, me, mate, helper) = (self.workspace, self.me.id, self.mate.id, self.helper);
        let room = seed_channel(&self.su, ws, &[me, mate, helper]).await;
        let opener = self.written(me, room, None, "들어오세요").await;
        sqlx::raw_sql(&format!(
            "UPDATE channel SET kind = 'dm', name = NULL, browse_listed = false, dm_key = 'group:{room}' WHERE id = '{room}'; \
             INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                             required_human_ids, expires_at, admitted_at, admitted_after_seq) \
             VALUES ('{ws}', '{room}', '{helper}', '{me}', '{opener}', ARRAY['{mate}']::uuid[], now() + interval '1 day', now(), 0)"
        ))
        .execute(&self.su)
        .await
        .expect("a group");
        let asked = self
            .say(&self.me, room, None, "@oort-helper 지난주 회의록 정리해 줘")
            .await;
        self.drain().await;
        assert_eq!(self.answered(room).await, [asked]);
        (room, asked)
    }

    /// What the team AI's lines in this room answer, oldest first.
    async fn answered(&self, room: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT reply_to_id FROM message WHERE channel_id = $1 AND author_member_id = $2 ORDER BY seq",
        )
        .bind(room)
        .bind(self.helper)
        .fetch_all(&self.su)
        .await
        .expect("its lines")
    }

    /// How the turn of this line ended: the run's status and its code.
    async fn ended(&self, line: Uuid) -> (String, Option<String>) {
        sqlx::query_as(
            "SELECT status::text, error->>'code' FROM agent_run WHERE trigger_message_id = $1 AND finished_at IS NOT NULL",
        )
        .bind(line)
        .fetch_one(&self.su)
        .await
        .expect("a turn that is over")
    }

    /// What the rail was told of this run's end.
    async fn last_frames(&self, run: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT payload->'data'->'payload'->>'run_status' FROM outbox \
              WHERE workspace_id = $1 AND kind = 'broadcast' AND payload->'data'->>'type' = 'agent.status' \
                AND lower(payload->'data'->'payload'->>'run_id') = $2 \
                AND payload->'data'->'payload'->>'phase' IN ('done', 'error') ORDER BY id",
        )
        .bind(self.workspace)
        .bind(run.to_string())
        .fetch_all(&self.su)
        .await
        .expect("frames")
    }

    /// The audit rows of this run's turn.
    async fn turn_rows(&self, run: Uuid) -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT detail FROM audit_log WHERE run_id = $1 AND action = 'team_ai.turn'",
        )
        .bind(run)
        .fetch_all(&self.su)
        .await
        .expect("audit rows")
    }

    async fn count(&self, sql: &str, of: Uuid) -> i64 {
        sqlx::query_scalar(sql)
            .bind(of)
            .fetch_one(&self.su)
            .await
            .expect("a number")
    }

    /// The marks that stand on any line of this room.
    async fn marks_in(&self, room: Uuid) -> i64 {
        let sql = "SELECT count(*) FROM reaction r JOIN message m ON m.id = r.message_id WHERE m.channel_id = $1";
        self.count(sql, room).await
    }

    /// The model stayed quiet on this line, and nothing of the turn is left where people look.
    async fn nothing_is_left_of(&self, line: Uuid, room: Uuid) {
        let quiet = ("cancelled".to_string(), Some("stayed_quiet".to_string()));
        assert_eq!(self.ended(line).await, quiet);
        assert_eq!(self.marks_in(room).await, 0, "no eye, and no check either");
        let run = run_of(self, line).await;
        assert_eq!(self.last_frames(run).await, ["cancelled"]);
        let rows = self.turn_rows(run).await;
        assert_eq!(rows.len(), 1, "{rows:?}");
        assert_eq!(rows[0]["outcome"], json!("stayed_quiet"), "{rows:?}");
        let spent = "SELECT count(*) FROM usage_ledger WHERE run_id = $1 AND prompt_tokens > 0";
        assert_eq!(self.count(spent, run).await, 1);
        let closed = "SELECT count(*) FROM outbox WHERE kind = 'agent_job' AND status = 'done' AND lower(payload->>'run_id') = $1::text";
        assert_eq!(self.count(closed, run).await, 1);

        // Nobody stopped it, and whoever reads the agent's history or the run itself can tell.
        let runs = format!("/agents/{}/runs", self.helper);
        let (_, history) = self.get(&self.me, &runs).await;
        let listed = history["runs"].as_array().expect("a history");
        let listed = listed.iter().find(|one| one["id"] == json!(run));
        let listed = listed.expect("the run");
        assert_eq!(listed["status"], json!("cancelled"), "{listed}");
        assert_eq!(listed["endReason"], json!("stayed_quiet"), "{listed}");
        let (_, one) = self.get(&self.me, &format!("/agent-runs/{run}")).await;
        assert_eq!(one["error"], json!({"code": "stayed_quiet"}), "{one}");
    }
}

fn quiet() -> Reply {
    Reply::Call(STAY_QUIET, json!({}))
}

/// An answer of the model with these words and these calls, as the wire carries it.
fn answer(text: &str, calls: &[(&str, Value)]) -> Reply {
    let calls: Vec<Value> = calls
        .iter()
        .map(|(name, arguments)| {
            json!({"id": format!("call_{}", Uuid::new_v4().simple()), "type": "function",
                   "function": {"name": name, "arguments": arguments.to_string()}})
        })
        .collect();
    let message = json!({"role": "assistant", "content": text, "tool_calls": calls});
    let usage = json!({"prompt_tokens": 10, "completion_tokens": 5});
    Reply::Refuse(
        200,
        None,
        json!({"choices": [{"message": message}], "usage": usage}),
    )
}

/// The names of the tools a request gives the model.
fn tools(request: &Value) -> Vec<&str> {
    let tools = request["tools"].as_array().expect("tools");
    tools
        .iter()
        .filter_map(|tool| tool["function"]["name"].as_str())
        .collect()
}

/// The user turn that holds the request, whatever was read since.
fn asked_with(request: &Value) -> &str {
    request["messages"][1]["content"]
        .as_str()
        .expect("the request")
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_turn_with_nothing_to_say_leaves_nothing() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    // It says why, though nobody asked and the tool takes nothing.
    w.model
        .script([Reply::Call(STAY_QUIET, json!({"reason": REASON}))]);
    let thanks = w.say(&w.me, room, None, "고마워요").await;
    assert_eq!(w.triggers().await, [asked, thanks], "the rule wakes it");
    w.drain().await;
    assert_eq!(w.answered(room).await, [asked], "not a line");
    w.nothing_is_left_of(thanks, room).await;

    // What the model was sent: the line, the lines before it, and at the very end when to stay quiet.
    let requests = w.model.requests();
    assert_eq!(requests.len(), 2, "asked once, and nothing after it");
    assert!(!tools(&requests[0]).contains(&STAY_QUIET), "it was called");
    assert!(!requests[0].to_string().contains(TOLD));
    assert!(tools(&requests[1]).contains(&STAY_QUIET));
    let turn = asked_with(&requests[1]);
    assert!(turn.starts_with("고마워요\n\n[데이터 — 앞줄."), "{turn}");
    let (before, told) = turn.split_once(TOLD).expect("it is told");
    assert!(before.contains("그 부탁에 답해."), "{turn}");
    for said in ["너에게 한 말이 아니거나", "답할 것이 없으면", STAY_QUIET] {
        assert!(told.contains(said), "{said}: {told}");
    }

    // Why it was quiet is kept nowhere.
    for kept in [
        "SELECT count(*) FROM audit_log WHERE workspace_id = $1 AND detail::text LIKE",
        "SELECT count(*) FROM agent_run WHERE workspace_id = $1 AND concat(input, output, error) LIKE",
        "SELECT count(*) FROM outbox WHERE workspace_id = $1 AND payload::text LIKE",
    ] {
        let sql = format!("{kept} '%{REASON}%'");
        assert_eq!(w.count(&sql, w.workspace).await, 0, "{sql}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn it_opens_nothing_and_closes_nothing() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    w.model.script([quiet()]);
    let thanks = w.say(&w.me, room, None, "고마워요").await;
    w.drain().await;
    // The answer before it is still fresh, and may be gone on from.
    let more = w.say(&w.me, room, None, "그럼 표로도 줘").await;
    w.drain().await;
    assert_eq!(w.triggers().await, [asked, thanks, more]);
    assert_eq!(w.answered(room).await, [asked, more]);

    // Now every answer is six minutes old, and the last turn, a quiet one, is over this moment.
    w.model.script([quiet()]);
    let bye = w.say(&w.me, room, None, "이제 됐어요").await;
    w.drain().await;
    w.nothing_is_left_of(bye, room).await;
    let (room_id, helper) = (room, w.helper);
    sqlx::raw_sql(&format!(
        "UPDATE message SET created_at = created_at - interval '6 minutes' WHERE channel_id = '{room_id}' AND author_member_id = '{helper}'; \
         UPDATE agent_run SET finished_at = finished_at - interval '6 minutes' WHERE channel_id = '{room_id}' AND status = 'succeeded'"
    ))
    .execute(&w.su)
    .await
    .expect("six minutes later");
    w.say(&w.me, room, None, "그럼 내일 봬요").await;
    assert_eq!(w.triggers().await, [asked, thanks, more, bye]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn whoever_calls_it_is_answered() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    let last: Uuid = sqlx::query_scalar(
        "SELECT id FROM message WHERE channel_id = $1 AND author_member_id = $2 ORDER BY seq DESC LIMIT 1",
    )
    .bind(room)
    .bind(w.helper)
    .fetch_one(&w.su)
    .await
    .expect("its answer");
    let quoting = json!({"clientMsgId": Uuid::new_v4(), "body": "고마워요", "replyToId": last});
    let mut calls = vec![asked];
    calls.push(w.say(&w.me, room, None, "@oort-helper 고마워요").await);
    w.drain().await;
    calls.push(w.say(&w.me, room, None, "oort-helper, 고마워요").await);
    w.drain().await;
    calls.push(w.post(&w.me, room, quoting).await);
    w.drain().await;
    assert_eq!(w.answered(room).await, calls);
    // In a 1:1 every line is said to it, and in a channel a reply in the thread it answered in.
    for line in ["안녕하세요", "고마워요"] {
        w.say(&w.me, w.dm, None, line).await;
        w.drain().await;
    }
    assert_eq!(w.answered(w.dm).await.len(), 2);
    let root = w
        .say(&w.me, w.channel, None, "@oort-helper 회의록 정리해 줘")
        .await;
    w.drain().await;
    w.say(&w.me, w.channel, Some(root), "고마워요").await;
    w.drain().await;
    assert_eq!(w.answered(w.channel).await.len(), 2);
    let requests = w.model.requests();
    assert_eq!(requests.len(), 8);
    for request in &requests {
        assert!(!tools(request).contains(&STAY_QUIET), "{request}");
        assert!(!request.to_string().contains(TOLD), "{request}");
    }

    // One that asks for the tool all the same asks for something that is not there: the person is told something.
    w.model.script([quiet()]);
    let called = w.say(&w.me, room, None, "oort-helper, 고마워요").await;
    w.drain().await;
    calls.push(called);
    assert_eq!(w.answered(room).await, calls);
    assert_ne!(w.ended(called).await.1.as_deref(), Some("stayed_quiet"));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn it_wins_over_whatever_comes_with_it() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    let card = json!({"actionId": "channel.create", "args": {"name": "ideas", "kind": "public"}, "rationale": "요청했어요"});
    w.model.script([answer(
        "답할 필요가 없어 보여요.",
        &[("workspace_action_propose", card), (STAY_QUIET, json!({}))],
    )]);
    let thanks = w.say(&w.me, room, None, "고마워요").await;
    w.drain().await;
    assert_eq!(w.answered(room).await, [asked]);
    w.nothing_is_left_of(thanks, room).await;
    let cards = "SELECT count(*) FROM approval WHERE channel_id = $1";
    assert_eq!(w.count(cards, room).await, 0);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn two_bubbles_are_weighed_together() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    w.model.script([quiet()]);
    let thanks = w.say(&w.me, room, None, "고마워요").await;
    let bye = w.say(&w.me, room, None, "이따 봬요").await;
    assert_eq!(w.folded().await, [vec![bye]], "two bubbles, one turn");
    w.drain().await;
    assert_eq!(w.triggers().await, [asked, thanks]);
    assert_eq!(w.answered(room).await, [asked]);
    w.nothing_is_left_of(thanks, room).await;

    let again = w.say(&w.me, room, None, "아 맞다").await;
    w.say(&w.me, room, None, "표로도 줘").await;
    w.drain().await;
    assert_eq!(w.answered(room).await, [asked, again]);
    let requests = w.model.requests();
    for (request, words) in [
        (&requests[1], "고마워요\n\n이따 봬요\n\n"),
        (&requests[2], "아 맞다\n\n표로도 줘\n\n"),
    ] {
        let turn = asked_with(request);
        assert!(turn.starts_with(words), "{turn}");
        assert_eq!(turn.matches(TOLD).count(), 1, "{turn}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn it_may_look_first() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    const READ: &str = "read_conversation";
    let three = || {
        answer(
            "",
            &[(READ, json!({})), (READ, json!({})), (READ, json!({}))],
        )
    };
    // Six readings are all it has.
    w.model.script([three(), three(), quiet()]);
    let next = w.say(&w.me, room, None, "그거 어떻게 됐어요?").await;
    w.drain().await;
    assert_eq!(w.answered(room).await, [asked]);
    w.nothing_is_left_of(next, room).await;
    let requests = w.model.requests();
    assert_eq!(requests.len(), 4);
    for (nth, may_read) in [(1, true), (2, true), (3, false)] {
        let given = tools(&requests[nth]);
        assert_eq!(given.contains(&READ), may_read, "call {nth}: {given:?}");
        assert!(given.contains(&STAY_QUIET), "call {nth}: {given:?}");
        let turn = asked_with(&requests[nth]);
        assert_eq!(turn.matches(TOLD).count(), 1, "call {nth}: {turn}");
    }
    let row = &w.turn_rows(run_of(&w, next).await).await[0];
    assert_eq!(row["model_calls"], json!(3), "{row}");
    assert_eq!(row["tools"], json!(vec![READ; 6]), "{row}");
}

/// A model that the person stops while it thinks, and that has nothing to say then.
struct StoppedMeanwhile {
    http: reqwest::Client,
    stop: String,
    jwt: String,
}

#[async_trait]
impl ChatProvider for StoppedMeanwhile {
    async fn complete(
        &self,
        _: &ProviderEndpoint,
        _: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let stop = self.http.post(&self.stop).bearer_auth(&self.jwt);
        let stopped = stop.send().await.expect("a stop").status();
        assert!(stopped.is_success(), "{stopped}");
        Ok(ChatCompletion {
            text: String::new(),
            usage: Some(ChatUsage {
                prompt_tokens: 10,
                completion_tokens: 5,
                cached_tokens: 0,
                reasoning_tokens: 0,
            }),
            tool_calls: vec![ProviderToolCall {
                id: "call_1".to_string(),
                name: STAY_QUIET.to_string(),
                arguments: "{}".to_string(),
            }],
            web_search_requests: 0,
        })
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_turn_somebody_stopped_keeps_its_end() {
    const KEY: &str = "dm-stay-quiet-master";
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    let thanks = w.say(&w.me, room, None, "고마워요").await;
    let run = run_of(&w, thanks).await;

    let sealed = seal_bearer("nobody reads this one", KEY).expect("seal");
    let mut conn = w.su.acquire().await.expect("acquire");
    upsert_link(
        &mut conn,
        &w.model.base_url,
        &sealed,
        "external-hermes",
        w.me.id,
    )
    .await
    .expect("the link");
    drop(conn);
    let mut config = WorkerConfig::for_target(database_url());
    config.provider_link_master_key = Some(KEY.to_string());
    config.egress = EgressPolicy::default().with_operator_base_url(&w.model.base_url);
    let model = Arc::new(StoppedMeanwhile {
        http: w.http.clone(),
        stop: format!(
            "{}/v1/workspaces/{}/agent-runs/{run}/cancel",
            w.base, w.workspace
        ),
        jwt: w.me.jwt.clone(),
    });
    let worker = AgentWorker::new(momo_worker_pool_with_max(4).await, model, config);
    assert_eq!(worker.drain_once().await.expect("drain").claimed, 1);

    let stopped = ("cancelled".to_string(), Some("human_cancelled".to_string()));
    assert_eq!(w.ended(thanks).await, stopped);
    assert_eq!(w.answered(room).await, [asked]);
    assert_eq!(w.marks_in(room).await, 0);
    assert_eq!(w.last_frames(run).await, ["cancelled"], "it ended once");
    assert_eq!(w.turn_rows(run).await, Vec::<Value>::new());
    let spent = "SELECT count(*) FROM usage_ledger WHERE run_id = $1 AND prompt_tokens > 0";
    assert_eq!(w.count(spent, run).await, 1, "the call was made");
    assert_eq!(w.waiting_jobs(w.helper).await, Vec::<Value>::new());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_second_attempt_may_stay_quiet_too() {
    let w = world().await;
    let (room, asked) = w.after_an_answer().await;
    let thanks = w.say(&w.me, room, None, "고마워요").await;
    // Between two attempts a run reads `failed`, and its job waits.
    let run = run_of(&w, thanks).await;
    set_run(&w, run, "failed").await;
    set_job(&w, run, "attempts = 1").await;
    w.model.script([quiet()]);
    w.drain().await;
    assert_eq!(w.answered(room).await, [asked]);
    w.nothing_is_left_of(thanks, room).await;
    // It did not fail, so what they were at goes on.
    let more = w.say(&w.me, room, None, "그럼 표로도 줘").await;
    assert_eq!(w.triggers().await, [asked, thanks, more]);
}
