//! #8097 (ADR-0217 · ADR-0148 증보 2026-12-28) — two people let the team AI into their conversation, and go on with it.
//!
//! End to end: the real router on a `momo_app` (NOBYPASSRLS) pool, one real worker on `momo_worker`, and a model that is a loopback
//! HTTP server (`common/team_ai_world.rs`). What is asserted of the model is what it was **sent**. The rules themselves are
//! `dm_answers_pg.rs`'s.
//!
//! | test | goes red if |
//! |---|---|
//! | `it_is_let_in_answers_there_and_is_gone_on_with` | the worker writes its answer anywhere else, the next line starts nothing, or what nobody said to it is sent to the model |
//! | `what_they_say_to_each_other_while_it_works_is_not_sent` | the third rule looks only at what came after the answer |
//! | `that_it_could_not_answer_is_said_once` | the sentence of a turn that failed is taken for an answer to go on from |
//! | `that_it_was_asked_too_often_is_said_once` | the sentence of a limit is taken for one, and comes again after each thing the two say |
//! | `two_lines_that_go_on_are_one_request` | the fold does not name the second line, or takes in the other person's |
//! | `a_card_and_the_answer_of_a_long_work_stand_there` | a card or an answer the worker writes leaves the conversation, or a card is taken for an answer to go on from |
//! | `among_three_people_it_is_as_it_was` | the number of people is not asked by the worker's role |
//!
//! Isolated database only: `cargo test -p momo-server --test dm_answers_team_ai_pg -- --ignored --test-threads=1` with `DATABASE_URL`.

mod common;
#[path = "common/team_ai_world.rs"]
mod team_ai_world;

use momo_db::sqlx;
use momo_workspace_actions::team_ai::{FallbackReason, MAX_REQUESTS_PER_10_MIN};
use serde_json::{json, Value};
use team_ai_world::{
    open_dm, seed_channel, seed_person, sent_anywhere, world, Person, Reply, World,
};
use uuid::Uuid;

impl World {
    /// A DM of these people that says it was made as a group, with the team AI in it.
    async fn shared(&self, people: &[Uuid]) -> Uuid {
        let (ws, me, helper) = (self.workspace, self.me.id, self.helper);
        let mut seats = people.to_vec();
        seats.push(helper);
        let room = seed_channel(&self.su, ws, &seats).await;
        let opener = self.written(me, room, None, "들어오세요").await;
        let others: Vec<String> = people
            .iter()
            .filter(|id| **id != me)
            .map(|id| format!("'{id}'"))
            .collect();
        sqlx::raw_sql(&format!(
            "UPDATE channel SET kind = 'dm', name = NULL, browse_listed = false, dm_key = 'group:{room}' WHERE id = '{room}'; \
             INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                             required_human_ids, expires_at, admitted_at, admitted_after_seq) \
             VALUES ('{ws}', '{room}', '{helper}', '{me}', '{opener}', ARRAY[{}]::uuid[], now() + interval '1 day', now(), 0)",
            others.join(",")
        ))
        .execute(&self.su)
        .await
        .expect("a group");
        room
    }

    async fn call(&self, who: &Person, path: &str, body: Value) -> Value {
        let response = self
            .http
            .post(format!(
                "{}/v1/workspaces/{}{path}",
                self.base, self.workspace
            ))
            .bearer_auth(&who.jwt)
            .json(&body)
            .send()
            .await
            .expect("an answer");
        let status = response.status();
        let body: Value = response.json().await.expect("a body");
        assert!(status.is_success(), "{path}: {status} {body}");
        body
    }

    /// The lines of the team AI in this room, oldest first: its type, where it stands and what it answers.
    async fn its_lines(&self, room: Uuid) -> Vec<(String, Option<Uuid>, Option<Uuid>)> {
        sqlx::query_as(
            "SELECT type::text, root_id, reply_to_id FROM message WHERE channel_id = $1 AND author_member_id = $2 ORDER BY seq",
        )
        .bind(room)
        .bind(self.helper)
        .fetch_all(&self.su)
        .await
        .expect("its lines")
    }

    /// The lines that started a turn, oldest first. (The run that waits for a yes to an agent has none.)
    async fn asked_of_it(&self) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT trigger_message_id FROM agent_run \
              WHERE workspace_id = $1 AND agent_member_id = $2 AND trigger_message_id IS NOT NULL ORDER BY created_at",
        )
        .bind(self.workspace)
        .bind(self.helper)
        .fetch_all(&self.su)
        .await
        .expect("runs")
    }

    /// The marks the team AI left on this line.
    async fn marks_on(&self, line: Uuid) -> Vec<String> {
        sqlx::query_scalar("SELECT emoji FROM reaction WHERE message_id = $1 ORDER BY emoji")
            .bind(line)
            .fetch_all(&self.su)
            .await
            .expect("reactions")
    }
}

fn answer_to(asked: Uuid) -> (String, Option<Uuid>, Option<Uuid>) {
    ("text".to_string(), None, Some(asked))
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn it_is_let_in_answers_there_and_is_gone_on_with() {
    let w = world().await;
    let room = open_dm(&w.http, &w.base, w.workspace, &w.me, w.mate.id).await;
    w.say(&w.mate, room, None, "급여표는 제가 따로 드릴게요")
        .await;
    let asked = w
        .say(&w.me, room, None, "@oort-helper 지난주 회의록 정리해 줘")
        .await;
    let card: Uuid = sqlx::query_scalar(
        "SELECT id FROM approval WHERE workspace_id = $1 AND channel_id = $2 AND status = 'pending'",
    )
    .bind(w.workspace)
    .bind(room)
    .fetch_one(&w.su)
    .await
    .expect("the other person is asked");
    let yes = json!({"approval_id": card, "approve": true, "client_decision_id": Uuid::new_v4()});
    w.call(&w.mate, &format!("/approvals/{card}/decision"), yes)
        .await;
    w.drain().await;
    assert_eq!(w.its_lines(room).await, [answer_to(asked)]);
    assert_eq!(w.marks_on(asked).await, [""; 0], "the answer is the check");

    // The two of them look at it. An emoji alone says nothing, and then who asked goes on.
    w.say(&w.me, room, None, ":party_cat:").await;
    let next = w.say(&w.me, room, None, "그럼 표로도 줘").await;
    assert_eq!(w.asked_of_it().await, [asked, next]);
    w.drain().await;
    assert_eq!(w.its_lines(room).await, [answer_to(asked), answer_to(next)]);
    assert_eq!(w.marks_on(next).await, [""; 0]);
    w.say(&w.mate, room, None, "오 좋네요 연봉 얘기는 이따 해요")
        .await;
    w.say(&w.me, room, None, "네 이따 봬요").await;
    assert_eq!(w.asked_of_it().await, [asked, next]);
    w.drain().await;

    // Each turn begins with the line that was said to it. What stands below is the asker's own (ADR-0201 CV), and none of it is the other person's.
    let turns = w.model.turns();
    assert_eq!(turns.len(), 2, "{turns:?}");
    assert!(turns[0].contains("지난주 회의록 정리해 줘"), "{turns:?}");
    assert!(turns[1].starts_with("그럼 표로도 줘"), "{turns:?}");
    for theirs in ["급여표", "연봉", "이따 봬요"] {
        assert!(!sent_anywhere(&w.model.requests(), theirs), "{theirs}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn what_they_say_to_each_other_while_it_works_is_not_sent() {
    let w = world().await;
    let room = w.shared(&[w.me.id, w.mate.id]).await;
    let asked = w
        .say(&w.me, room, None, "@oort-helper 지난주 회의록 정리해 줘")
        .await;
    w.say(&w.mate, room, None, "연봉 협상은 어떻게 됐어요?")
        .await;
    w.drain().await;
    // Its answer stands between her question and my reply to her.
    w.say(&w.me, room, None, "오천으로 맞췄어요").await;
    w.drain().await;
    assert_eq!(w.asked_of_it().await, [asked]);
    assert_eq!(w.its_lines(room).await, [answer_to(asked)]);
    for ours in ["연봉", "오천"] {
        assert!(!sent_anywhere(&w.model.requests(), ours), "{ours}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn that_it_could_not_answer_is_said_once() {
    let w = world().await;
    let room = w.shared(&[w.me.id, w.mate.id]).await;
    let asked = w
        .say(&w.me, room, None, "@oort-helper 지난주 회의록 정리해 줘")
        .await;
    w.drain().await;
    // The model refuses from now on. The good answer is a minute old at most.
    let no = || Reply::Refuse(401, None, json!({"error": {"message": "invalid key"}}));
    w.model.script((0..20).map(|_| no()));
    let next = w.say(&w.me, room, None, "그럼 표로도 줘").await;
    w.drain().await;
    assert_eq!(w.its_lines(room).await, [answer_to(asked), answer_to(next)]);
    let ended: String =
        sqlx::query_scalar("SELECT status::text FROM agent_run WHERE trigger_message_id = $1")
            .bind(next)
            .fetch_one(&w.su)
            .await
            .expect("the turn");
    assert_eq!(ended, "failed");
    for line in [
        "아 안 되네요",
        "제가 관리자한테 말해 볼게요",
        "그냥 직접 정리할게요",
    ] {
        w.say(&w.me, room, None, line).await;
        w.drain().await;
    }
    assert_eq!(w.asked_of_it().await, [asked, next]);
    assert_eq!(w.its_lines(room).await.len(), 2);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn that_it_was_asked_too_often_is_said_once() {
    let w = world().await;
    let room = w.shared(&[w.me.id, w.mate.id]).await;
    let mut asked = Vec::new();
    for n in 0..=MAX_REQUESTS_PER_10_MIN {
        let line = format!("@oort-helper 회의록 {n}번 정리해 줘");
        asked.push(w.say(&w.me, room, None, &line).await);
        w.drain().await;
    }
    let said: String = sqlx::query_scalar(
        "SELECT body FROM message WHERE channel_id = $1 AND author_member_id = $2 ORDER BY seq DESC LIMIT 1",
    )
    .bind(room)
    .bind(w.helper)
    .fetch_one(&w.su)
    .await
    .expect("its last line");
    assert_eq!(said, FallbackReason::RateLimited.sentence());
    let lines = w.its_lines(room).await.len();
    for line in ["아 잠시 뒤에 하래요", "제가 직접 정리할게요"] {
        w.say(&w.me, room, None, line).await;
        w.drain().await;
    }
    assert_eq!(w.asked_of_it().await, asked);
    assert_eq!(w.its_lines(room).await.len(), lines);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn two_lines_that_go_on_are_one_request() {
    let w = world().await;
    let room = w.shared(&[w.me.id, w.mate.id]).await;
    let asked = w
        .say(&w.me, room, None, "@oort-helper 지난주 회의록 정리해 줘")
        .await;
    w.drain().await;
    let first = w.say(&w.me, room, None, "그럼 이번 주 것도").await;
    let second = w.say(&w.me, room, None, "표로 만들어 줘").await;
    assert_eq!(
        w.asked_of_it().await,
        [asked, first],
        "two bubbles, one turn"
    );
    assert_eq!(w.folded().await, [vec![second]]);
    assert_eq!(w.audits("agent.dm.coalesced", second).await, 1);
    // The other person calls it by name while that turn waits: a turn of their own, with their rights.
    let theirs = w
        .say(&w.mate, room, None, "oort-helper, 내 휴가도 알려 줘")
        .await;
    assert_eq!(w.asked_of_it().await, [asked, first, theirs]);
    assert_eq!(w.folded().await, [vec![second], vec![]]);
    w.drain().await;
    let turns = w.model.turns();
    assert!(
        turns[1].starts_with("그럼 이번 주 것도\n\n표로 만들어 줘"),
        "{turns:?}"
    );
    assert!(turns[2].contains("내 휴가도 알려 줘"), "{turns:?}");
    assert!(!turns[2].contains("표로"), "{turns:?}");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_card_and_the_answer_of_a_long_work_stand_there() {
    let w = world().await;
    let room = w.shared(&[w.me.id, w.mate.id]).await;
    w.model.script([Reply::Call(
        "workspace_action_propose",
        json!({"actionId": "channel.create", "args": {"name": "ideas", "kind": "public"}, "rationale": "요청했어요"}),
    )]);
    let wanted = w
        .say(&w.me, room, None, "@oort-helper ideas 채널 만들어 줘")
        .await;
    w.drain().await;
    let lines = w.its_lines(room).await;
    assert_eq!(lines.len(), 1, "{lines:?}");
    assert_eq!(
        (lines[0].0.as_str(), lines[0].1),
        ("approval_request", None)
    );
    // A card is no answer: it is decided on, not gone on from.
    w.say(&w.me, room, None, "그럼 이름은 바꿀게요").await;
    assert_eq!(w.asked_of_it().await, [wanted]);

    w.model.script([
        Reply::Call(
            "task_continue",
            json!({"plan": ["자료를 모은다", "정리한다"], "note": "첫 단계를 마쳤다"}),
        ),
        Reply::Say("다 했어요."),
    ]);
    let asked = w
        .say(&w.me, room, None, "@oort-helper 전시 자료를 조사해 줘")
        .await;
    w.drain().await;
    let lines = w.its_lines(room).await;
    assert_eq!(lines[1..], [answer_to(asked)], "{lines:?}");
    let threads: i64 = sqlx::query_scalar("SELECT count(*) FROM thread WHERE channel_id = $1")
        .bind(room)
        .fetch_one(&w.su)
        .await
        .expect("threads");
    assert_eq!(threads, 0);
    let next = w.say(&w.me, room, None, "그럼 표로도 줘").await;
    assert_eq!(w.asked_of_it().await, [wanted, asked, next]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn among_three_people_it_is_as_it_was() {
    let w = world().await;
    let third = seed_person(&w.su, w.workspace, "서연", "member").await;
    let room = w.shared(&[w.me.id, w.mate.id, third.id]).await;
    let asked = w
        .say(&w.me, room, None, "@oort-helper 지난주 회의록 정리해 줘")
        .await;
    w.drain().await;
    assert_eq!(
        w.its_lines(room).await,
        [("text".to_string(), Some(asked), Some(asked))]
    );
    assert_eq!(w.marks_on(asked).await, ["\u{2705}"]);
    w.say(&w.me, room, None, "그럼 표로도 줘").await;
    w.say(&w.me, room, None, "oort-helper, 그럼 표로도 줘")
        .await;
    assert_eq!(w.asked_of_it().await, [asked]);
}
