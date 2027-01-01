//! #8097 (ADR-0217 · ADR-0148 증보 2026-12-28) — a DM two people share with an agent. The agent answers in the conversation, and what
//! is said to it reaches it without an `@`.
//!
//! The real router on a `momo_app` (NOBYPASSRLS) pool. 코메토 runs outside and is driven over its own port: it takes the job that
//! waits, and the server writes its answer (`common/moderation_world.rs`). What is counted is the runs a line started.
//!
//! | test | goes red if |
//! |---|---|
//! | `who_asked_goes_on_without_calling_again` | the asker, the run's label or its job differ from a mention's; or the third rule is dropped |
//! | `an_answer_that_lands_while_they_talk_is_nobodys_to_go_on_from` | what is said between the request and its answer is not looked at, or is told by the clock |
//! | `a_turn_that_failed_ends_the_exchange` | the line that says so counts as an answer, or lets the answer before it be gone on from |
//! | `what_ends_an_exchange` | five minutes, another person's line (taken down, a picture), an answer to somebody else, or an answer that is gone stops counting |
//! | `what_a_line_says_may_give_it_to_somebody_else` | a tag, a quote, a name or a title of somebody else is not looked for |
//! | `every_way_the_other_person_is_called` | a name of one letter, one in another script, or a call at the end of a line is not looked for |
//! | `a_name_calls_and_a_line_about_it_does_not` | a name is taken wherever a line begins with it |
//! | `a_quote_is_said_to_the_agent_it_quotes` | the quoted author is not looked at, or a sentence of the server's counts as the agent's words |
//! | `of_two_agents_one_has_the_line` | two agents are woken by one line, or the order name, quote, last answer is lost |
//! | `a_person_with_the_agents_name_is_who_was_called` | a person's given name is not one of their names there |
//! | `no_agent_wakes_an_agent` | an agent's own line is judged |
//! | `three_people_call_and_two_go_on` | the number of people is not asked, or `dm_key` is asked instead |
//! | `a_thread_there_stays_a_thread` | the third rule reaches into a thread, or the thread's own wake is lost |
//! | `whoever_the_owner_keeps_away_from_goes_on_with_nothing` | the owner's block is not asked when a line goes on, or when it joins a request that waits (#8175) |
//! | `a_refused_wake_is_silent` | a gate of a mention's is skipped, or a refusal says something in the conversation |
//! | `what_nobody_typed_now_goes_on_from_nothing` | a schedule, a developer's key or a person's tool goes on by itself |
//! | `a_reply_to_the_other_persons_notification_is_theirs` | the lock screen's reply is not told whom it answers |
//! | `a_model_chosen_for_such_a_line_is_asked_for` | the sender's `routing` is dropped |
//! | `an_edit_wakes_nobody_and_a_line_sent_twice_is_one` | an edit is judged, or a retry is |
//! | `lines_of_one_moment_are_judged_one_after_the_other` | the rows are read before the channel's counter is held |
//! | `a_second_bubble_joins_the_turn_that_waits` | the fold takes another person's turn, a taken one, or a line that calls |
//! | `an_invited_agent_is_handed_all_of_one_persons_words` | a line that goes on is only put into the conversation it may read (ADR-0162 증보 22 WK6 ④) |
//! | `what_joined_a_request_was_asked_too` | only a line that began a turn counts as one said to the agent and as one it answers, or every line that joined one does |
//! | `what_had_joined_goes_on_when_the_first_line_is_taken_back` | a line that goes its way again is judged a second time, or not asked what was chosen since; one that calls by name goes after the lines under it |
//! | `the_owners_switch_is_asked_here_too` | `agent.thread_reply_wake` is not asked |
//! | `called_only_leaves_the_calls` | the choice is not read, or silences a call |
//! | `called_only_hands_an_invited_agent_the_calls_alone` | a line that calls nobody joins the request that waits, or begins the next one |
//! | `whoever_sits_there_chooses_and_nobody_else` | a gate of the choice is dropped, or what is so already writes a line |
//! | `a_room_that_takes_nothing_new_keeps_the_choice_and_takes_no_line` | the line is written past the door of a shut 1:1 |
//! | `people_talk_and_nobody_answers` | any rule fires on what two people say to each other |
//! | `everything_the_agent_leaves_stands_in_the_conversation` | the place rule loses the number of people |
//! | `an_agent_that_learned_the_old_place_still_posts` | `rootId` of the calling message is refused there, or accepted as a way into a thread |
//! | `what_the_server_says_about_a_call_stands_there_too` | a notice opens a thread there, or leaves one everywhere else |
//!
//! Isolated database only: `cargo test -p momo-server --test dm_answers_pg -- --ignored --test-threads=1` with `DATABASE_URL`.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use dm_rooms::{id_at, Rig};
use moderation_world::{exec, one, seat_person, Person, Reply};
use momo_db::sqlx;
use momo_test_support::test_lock;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// 김민수, 이지은, and 코메토, who runs outside and answers through its own port. They share `room`.
struct Table {
    rig: Rig,
    minsu: Person,
    jieun: Person,
    cometto: Uuid,
    room: Uuid,
}

impl Table {
    async fn laid() -> Table {
        Table::with("이지은").await
    }

    /// 김민수, and somebody of this name in 이지은's place.
    async fn with(the_other: &str) -> Table {
        let rig = Rig::new().await;
        let (su, ws, cometto) = (rig.w.su.clone(), rig.w.ws, rig.w.bot.id);
        exec(
            &su,
            &format!(
            "UPDATE member SET display_name = '코메토', handle = 'cometto' WHERE id = '{cometto}'; \
             UPDATE member SET display_name = '루나', handle = 'luna' WHERE id = '{}'",
            rig.w.script.id
        ),
        )
        .await;
        let minsu = seat_person(&su, ws, "김민수", "member").await;
        let jieun = seat_person(&su, ws, the_other, "member").await;
        let mut table = Table {
            rig,
            minsu,
            jieun,
            cometto,
            room: Uuid::nil(),
        };
        table.room = table
            .conversation(&[&table.minsu, &table.jieun], &[cometto])
            .await;
        table
    }

    /// A DM of these people, into which they let these agents.
    async fn conversation(&self, people: &[&Person], agents: &[Uuid]) -> Uuid {
        let seats: Vec<Uuid> = people.iter().map(|person| person.id).collect();
        let room = self.rig.room(true, &seats).await;
        let asked = self.say(people[0], room, "들어오세요").await;
        for agent in agents {
            self.rig
                .admit(room, *agent, asked, seats[0], &seats[1..])
                .await;
        }
        exec(&self.rig.w.su, &format!(
            "UPDATE hosted_agent_connection SET approved_channel_ids = array_append(approved_channel_ids, '{room}') WHERE agent_member_id = '{}'",
            self.cometto
        ))
        .await;
        room
    }

    async fn sql(&self, statement: &str) {
        exec(&self.rig.w.su, statement).await;
    }

    async fn say(&self, who: &Person, room: Uuid, line: &str) -> Uuid {
        self.rig.w.say(&who.jwt, room, None, line).await
    }

    async fn reply(&self, who: &Person, room: Uuid, root: Uuid, line: &str) -> Uuid {
        self.rig.w.say(&who.jwt, room, Some(root), line).await
    }

    async fn quote(&self, who: &Person, room: Uuid, quoted: Uuid, line: &str) -> Uuid {
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": line, "replyToId": quoted});
        self.rig.w.post(&who.jwt, room, body).await
    }

    /// Whom this line started a turn of, and why: `"코메토 answer"`.
    async fn woken_by(&self, line: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT concat_ws(' ', a.display_name, COALESCE(r.input->>'wake_rule', r.input->>'addressing')) \
               FROM agent_run r JOIN member a ON a.id = r.agent_member_id WHERE r.trigger_message_id = $1 ORDER BY 1",
        )
        .bind(line)
        .fetch_all(&self.rig.w.su)
        .await
        .expect("runs")
    }

    /// 코메토 takes the one job that waits, and its answer is written.
    async fn answered(&self) -> Uuid {
        let lease = self.rig.w.claim().await;
        self.rig.w.finish(&lease).await
    }

    /// `who` calls 코메토 and has its answer.
    async fn exchange(&self, who: &Person, room: Uuid) -> Uuid {
        let asked = self.say(who, room, "@코메토 내일 일정 알려 줘").await;
        assert_eq!(self.woken_by(asked).await, ["코메토 mention"]);
        self.answered().await
    }

    /// 루나 answers a run of hers. Nobody drives her: what her worker writes is written here.
    async fn luna_answers(&self, asked: Uuid) -> Uuid {
        let (ws, luna) = (self.rig.w.ws, self.rig.w.script.id);
        let (run, room): (Uuid, Uuid) = sqlx::query_as(
            "SELECT id, channel_id FROM agent_run WHERE trigger_message_id = $1 AND agent_member_id = $2",
        )
        .bind(asked)
        .bind(luna)
        .fetch_one(&self.rig.w.su)
        .await
        .expect("a run of hers");
        let answer: Uuid = one(&self.rig.w.su, &format!(
            "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{room}' RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, run_id, reply_to_id) \
             SELECT '{ws}', '{room}', '{luna}', '여기 있어요', s.last_seq, 0, '{run}', '{asked}' FROM s RETURNING id"
        ))
        .await;
        self.sql(&format!(
            "UPDATE agent_run SET status = 'running', started_at = now() WHERE id = '{run}'; \
             UPDATE agent_run SET status = 'succeeded', finished_at = now() WHERE id = '{run}'; \
             UPDATE outbox SET status = 'done' WHERE kind = 'agent_job' AND upper(payload->>'run_id') = upper('{run}')"
        ))
        .await;
        answer
    }

    /// As if `minutes` had gone by since this answer and the end of its run.
    async fn long_ago(&self, answer: Uuid, minutes: &str) {
        self.sql(&format!(
            "UPDATE message SET created_at = created_at - interval '{minutes} minutes' WHERE id = '{answer}'; \
             UPDATE agent_run r SET finished_at = r.finished_at - interval '{minutes} minutes', started_at = r.started_at - interval '{minutes} minutes' \
               FROM message m WHERE m.id = '{answer}' AND r.id = m.run_id"
        ))
        .await;
    }

    /// The reasons of the audit rows of this kind about this line.
    async fn audited(&self, action: &str, line: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT concat_ws(' ', detail->>'reason', detail->>'wake_rule') FROM audit_log \
              WHERE action = $1 AND target_id = $2 ORDER BY created_at, id",
        )
        .bind(action)
        .bind(line)
        .fetch_all(&self.rig.w.su)
        .await
        .expect("audit rows")
    }

    async fn lines(&self, room: Uuid) -> i64 {
        one(
            &self.rig.w.su,
            &format!("SELECT count(*) FROM message WHERE channel_id = '{room}'"),
        )
        .await
    }

    /// Where a line stands: the root of its thread, or nothing for the conversation itself.
    async fn stands_in(&self, line: Uuid) -> Option<Uuid> {
        one(
            &self.rig.w.su,
            &format!("SELECT root_id FROM message WHERE id = '{line}'"),
        )
        .await
    }

    async fn choose(&self, token: &str, room: Uuid, agent: Uuid, mode: &str) -> Reply {
        let path = format!("/channels/{room}/dm-agents/{agent}/answer-mode");
        self.rig
            .call(token, Method::PUT, &path, Some(json!({"answerMode": mode})))
            .await
    }

    /// 코메토 came in by an invite, and may hold every turn a test leaves with it. How a connection came in never changes, so
    /// the row is written past its trigger.
    async fn came_in_by_an_invite(&self) {
        self.sql(&format!(
            "SET session_replication_role = replica; \
             UPDATE hosted_agent_connection SET entry_path = 'invite' WHERE agent_member_id = '{0}'; \
             SET session_replication_role = DEFAULT; \
             UPDATE agent SET max_concurrent_runs = 50 WHERE member_id = '{0}'",
            self.cometto
        ))
        .await;
    }

    /// 코메토 takes everything that waits: what each job asks for, in the order they were made.
    async fn handed(&self) -> Vec<String> {
        let taken = self
            .rig
            .w
            .tool("oort_jobs_claim", json!({"limit": 10}))
            .await;
        let jobs = taken["jobs"].as_array().expect("jobs").iter();
        jobs.map(|job| {
            job["work"]["prompt"]
                .as_str()
                .expect("a prompt")
                .to_string()
        })
        .collect()
    }

    async fn take_back(&self, who: &Person, line: Uuid) {
        let path = format!("/messages/{line}");
        let gone = self.rig.call(&who.jwt, Method::DELETE, &path, None).await;
        assert_eq!(gone.status, 200, "{}", gone.text);
    }
}

// ---- going on from an answer -------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn who_asked_goes_on_without_calling_again() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let asked = t.say(&t.minsu, t.room, "@코메토 내일 일정 알려 줘").await;
    let answer = t.answered().await;
    assert_eq!(t.stands_in(answer).await, None);

    let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);
    // The turn is a mention's: who wrote the line is who asked, and the job says nothing of how it came to be.
    let run: Value = one(&t.rig.w.su, &format!(
        "SELECT jsonb_build_object('for', r.on_behalf_of_member_id, 'key', r.idempotency_key, 'depth', r.depth, 'via', r.called_via, \
                                   'how', r.input->>'addressing', 'prompt', r.input->>'prompt', 'reason', o.payload->>'wake_reason', \
                                   'said', o.payload->>'prompt', 'inbox', (SELECT count(*) FROM hosted_agent_inbox_event i WHERE i.source_run_id = r.id)) \
           FROM agent_run r JOIN outbox o ON o.kind = 'agent_job' AND upper(o.payload->>'run_id') = upper(r.id::text) \
          WHERE r.trigger_message_id = '{next}'"
    ))
    .await;
    let mention: Value = one(&t.rig.w.su, &format!(
        "SELECT jsonb_build_object('for', on_behalf_of_member_id, 'via', called_via, 'depth', depth) FROM agent_run WHERE trigger_message_id = '{asked}'"
    ))
    .await;
    for key in ["for", "via", "depth"] {
        assert_eq!(run[key], mention[key], "{key}: {run}");
    }
    assert_eq!(run["for"], json!(t.minsu.id));
    assert_eq!(
        run["key"].as_str().map(str::to_lowercase),
        Some(format!("mention:{next}:{}", t.cometto))
    );
    assert_eq!(run["how"], "dm_follow_up", "{run}");
    assert_eq!(run["reason"], Value::Null, "{run}");
    assert_eq!(run["inbox"], 1, "{run}");
    assert_eq!(
        t.audited("agent.dm_wake.queued", next).await,
        ["queued answer"]
    );

    // The answer to that stands in the conversation too, and may be gone on from again. 지은 asked nothing.
    let answer = t.answered().await;
    assert_eq!(t.stands_in(answer).await, None);
    let hers = t.say(&t.jieun, t.room, "저도 볼래요").await;
    assert_eq!(t.woken_by(hers).await, [""; 0]);
    t.exchange(&t.minsu, t.room).await;
    let again = t.say(&t.minsu, t.room, "고마워. 표로도 줘").await;
    assert_eq!(t.woken_by(again).await, ["코메토 answer"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_that_lands_while_they_talk_is_nobodys_to_go_on_from() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let hers = "점심 뭐 먹을까요?";
    type Said = (char, &'static str);
    let scenes: [(&str, &[Said], bool); 8] = [
        ("nobody says anything", &[], true),
        ("the other person says one thing", &[('j', hers)], false),
        (
            "her line, whose transaction began before mine",
            &[('j', hers)],
            false,
        ),
        (
            "they talk",
            &[('j', hers), ('m', "국밥 어때요?"), ('j', "좋아요 몇 시요?")],
            false,
        ),
        // Nothing of hers in these: what I said is what tells.
        ("I turn to her", &[('m', "지은님 모레 점심 어때요?")], false),
        (
            "I tell her about the agent",
            &[('m', "코메토는 좀 느리네요")],
            false,
        ),
        ("I add to what I asked", &[('m', "오전만 알려 줘")], true),
        (
            "she writes in a thread",
            &[('t', "여기는 제가 볼게요")],
            true,
        ),
    ];
    for (what, meanwhile, goes_on) in scenes {
        let room = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
        let root = t.say(&t.jieun, room, "회의 자료 여기 모아요").await;
        t.say(&t.minsu, room, "@코메토 내일 일정 알려 줘").await;
        let lease = t.rig.w.claim().await;
        for (who, line) in meanwhile {
            let said = match who {
                'm' => t.say(&t.minsu, room, line).await,
                'j' => t.say(&t.jieun, room, line).await,
                _ => t.reply(&t.jieun, room, root, line).await,
            };
            assert_eq!(t.woken_by(said).await, [""; 0], "{what}: {line}");
            if what.contains("transaction") {
                t.sql(&format!("UPDATE message SET created_at = created_at - interval '1 minute' WHERE id = '{said}'")).await;
            }
        }
        t.rig.w.finish(&lease).await;
        let next = t.say(&t.minsu, room, "열두 시요").await;
        let expected: &[&str] = if goes_on { &["코메토 answer"] } else { &[] };
        assert_eq!(t.woken_by(next).await, expected, "{what}");
        if goes_on {
            t.answered().await;
        }
    }

    // Work that was handed over, and that no line asked for: what was said since it began.
    for she_spoke in [false, true] {
        let room = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
        t.say(&t.minsu, room, "@코메토 내일 일정 알려 줘").await;
        let lease = t.rig.w.claim().await;
        if she_spoke {
            t.say(&t.jieun, room, hers).await;
        }
        let answer = t.rig.w.finish(&lease).await;
        t.sql(&format!(
            "UPDATE agent_run SET trigger_message_id = NULL, on_behalf_of_member_id = NULL, requested_by_member_id = '{}' \
              WHERE id = (SELECT run_id FROM message WHERE id = '{answer}'); \
             UPDATE message SET reply_to_id = NULL WHERE id = '{answer}'",
            t.minsu.id
        ))
        .await;
        let next = t.say(&t.minsu, room, "그럼 모레는?").await;
        let expected: &[&str] = if she_spoke {
            &[]
        } else {
            &["코메토 answer"]
        };
        assert_eq!(t.woken_by(next).await, expected, "she spoke: {she_spoke}");
        if !she_spoke {
            t.answered().await;
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_turn_that_failed_ends_the_exchange() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    // There is a good answer before it, and that one is not gone on from again.
    t.exchange(&t.minsu, t.room).await;
    let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);
    let lease = t.rig.w.claim().await;
    let failed = json!({"leaseHandle": lease, "status": "failed", "error": "calendar unavailable"});
    t.rig.w.tool("oort_run_complete", failed).await;
    for line in [
        "아 안 되네요",
        "제가 관리자한테 말해 볼게요",
        "그냥 직접 정리할게요",
    ] {
        let said = t.say(&t.minsu, t.room, line).await;
        assert_eq!(t.woken_by(said).await, [""; 0], "{line}");
    }
    let named = t.say(&t.minsu, t.room, "코메토야 다시 해 줘").await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
    t.answered().await;

    // One that somebody stopped is neither: what it left is no answer, and the answer before it still is.
    let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    let partial = |words: &str| {
        format!(
            "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{0}' RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, run_id) \
             SELECT '{1}', '{0}', '{2}', '{words}', s.last_seq, 0, r.id FROM s, agent_run r WHERE r.trigger_message_id = '{next}'; \
             UPDATE outbox SET status = 'done' WHERE workspace_id = '{1}' AND kind = 'agent_job'; \
             UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE trigger_message_id = '{next}'",
            t.room, t.rig.w.ws, t.cometto
        )
    };
    t.sql(&partial("모레는 오전에")).await;
    let instead = t.say(&t.minsu, t.room, "아니 글피 말이야").await;
    assert_eq!(t.woken_by(instead).await, ["코메토 answer"]);
    // With no answer before it there is nothing to go on from.
    let room = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
    let asked = t.say(&t.minsu, room, "@코메토 내일 일정 알려 줘").await;
    t.sql(&format!(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{room}' RETURNING last_seq) \
         INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, run_id) \
         SELECT '{}', '{room}', '{}', '내일은', s.last_seq, 0, r.id FROM s, agent_run r WHERE r.trigger_message_id = '{asked}'; \
         UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE trigger_message_id = '{asked}'",
        t.rig.w.ws, t.cometto
    ))
    .await;
    let said = t.say(&t.minsu, room, "제가 할게요").await;
    assert_eq!(t.woken_by(said).await, [""; 0]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_ends_an_exchange() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let ws = t.rig.w.ws;
    let hers = t.say(&t.jieun, t.room, "저는 오후가 좋아요").await;
    let picture = |author: Uuid| {
        format!(
            "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{0}' RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts) \
             SELECT '{ws}', '{0}', '{author}', '', s.last_seq, 0 FROM s",
            t.room
        )
    };
    for (what, goes_on) in [
        ("nothing", true),
        ("four minutes", true),
        ("six minutes", false),
        ("an answer that took long and has just ended", true),
        ("an answer that is still being written", true),
        ("a line of mine that says nothing", true),
        ("a line of mine to the other", false),
        ("a line of mine that tags the other", false),
        ("a line of mine that quotes the other", false),
        ("a line of mine to the other that I took back", true),
        ("a line of the other's", false),
        ("a line of the other's that was taken down", false),
        ("a picture of the other's", false),
        ("a line of the other's in a thread", true),
        ("a line of the other's in a thread, sent here too", false),
        ("a line of the server's", true),
        ("a sentence the server wrote for the agent", true),
        ("a line of a tool's", true),
        ("the answer was taken down", false),
    ] {
        let answer = t.exchange(&t.minsu, t.room).await;
        let run = format!("(SELECT run_id FROM message WHERE id = '{answer}')");
        match what {
            "four minutes" => t.long_ago(answer, "4").await,
            "six minutes" => t.long_ago(answer, "6").await,
            "an answer that took long and has just ended" => {
                t.sql(&format!("UPDATE message SET created_at = created_at - interval '1 hour' WHERE id = '{answer}'")).await;
            }
            "an answer that is still being written" => {
                t.sql(&format!(
                    "UPDATE message SET created_at = created_at - interval '1 hour' WHERE id = '{answer}'; \
                     UPDATE agent_run SET status = 'running', finished_at = NULL WHERE id = {run}"
                ))
                .await;
            }
            "a line of mine that says nothing" => {
                t.say(&t.minsu, t.room, "ㅋㅋㅋ").await;
            }
            "a line of mine to the other" => {
                t.say(&t.minsu, t.room, "지은님 이거 보세요").await;
            }
            "a line of mine that tags the other" => {
                t.say(&t.minsu, t.room, "이거 봐 주세요 @이지은").await;
            }
            "a line of mine that quotes the other" => {
                t.quote(&t.minsu, t.room, hers, "이거 말한 거였죠?").await;
            }
            "a line of mine to the other that I took back" => {
                let line = t.say(&t.minsu, t.room, "지은님 이거 보세요").await;
                let path = format!("/messages/{line}");
                let gone = t.rig.call(&t.minsu.jwt, Method::DELETE, &path, None).await;
                assert!((200..300).contains(&gone.status), "{}", gone.text);
            }
            "a line of the other's" => {
                t.say(&t.jieun, t.room, "오 이거 좋네요").await;
            }
            "a line of the other's that was taken down" => {
                let line = t.say(&t.jieun, t.room, "잘못 썼어요").await;
                let path = format!("/messages/{line}");
                let gone = t.rig.call(&t.jieun.jwt, Method::DELETE, &path, None).await;
                assert!((200..300).contains(&gone.status), "{}", gone.text);
            }
            "a picture of the other's" => t.sql(&picture(t.jieun.id)).await,
            "a line of the other's in a thread" => {
                t.reply(&t.jieun, t.room, answer, "여기는 제가 볼게요")
                    .await;
                t.sql("UPDATE outbox SET status = 'done' WHERE kind = 'agent_job' AND status = 'pending'").await;
                t.sql(&format!("UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE channel_id = '{}' AND status = 'queued'", t.room)).await;
            }
            "a line of the other's in a thread, sent here too" => {
                let line = t
                    .reply(&t.jieun, t.room, answer, "여기는 제가 볼게요")
                    .await;
                t.sql(&format!(
                    "UPDATE message SET also_in_channel = true WHERE id = '{line}'"
                ))
                .await;
                t.sql("UPDATE outbox SET status = 'done' WHERE kind = 'agent_job' AND status = 'pending'").await;
                t.sql(&format!("UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE channel_id = '{}' AND status = 'queued'", t.room)).await;
            }
            "a line of the server's" => {
                t.rig
                    .members_line(t.room, t.jieun.id)
                    .await
                    .expect("a line");
            }
            "a sentence the server wrote for the agent" => {
                t.sql(&picture(t.cometto)).await;
                t.sql(&format!(
                    "UPDATE message SET props = jsonb_build_object('notice_thread_key', '{0}'), body = '지금은 답할 수 없어요' \
                      WHERE channel_id = '{0}' AND seq = (SELECT last_seq FROM channel_seq WHERE channel_id = '{0}')",
                    t.room
                ))
                .await;
            }
            "a line of a tool's" => {
                t.sql(&picture(t.cometto)).await;
                t.sql(&format!(
                    "UPDATE message SET type = 'tool_result' WHERE channel_id = '{0}' AND seq = (SELECT last_seq FROM channel_seq WHERE channel_id = '{0}')",
                    t.room
                ))
                .await;
            }
            "the answer was taken down" => {
                t.sql(&format!("UPDATE message SET state = 'deleted', deleted_at = now(), body = NULL WHERE id = '{answer}'")).await;
            }
            _ => {}
        }
        let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
        let expected: &[&str] = if goes_on { &["코메토 answer"] } else { &[] };
        assert_eq!(t.woken_by(next).await, expected, "{what}");
        if what == "an answer that is still being written" {
            t.sql(&format!(
                "UPDATE agent_run SET status = 'succeeded', finished_at = now() WHERE id = {run}"
            ))
            .await;
        }
        if goes_on {
            t.answered().await;
        }
    }

    // An answer to somebody else is nobody else's to go on from, however fresh it is.
    t.exchange(&t.jieun, t.room).await;
    let mine = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(mine).await, [""; 0]);
    // Neither is a line the agent wrote on its own.
    t.exchange(&t.minsu, t.room).await;
    t.rig.w.bot_posts(t.room, "참, 하나 더 있어요", None).await;
    let mine = t.say(&t.minsu, t.room, "뭔데?").await;
    assert_eq!(t.woken_by(mine).await, [""; 0]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_a_line_says_may_give_it_to_somebody_else() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    for (line, goes_on) in [
        ("그럼 모레는?", true),
        ("ㅇㅇ 그렇게 해 줘", true),
        ("고객 메일 mina@example.com 으로 초안 써 줘", true),
        ("코메토님 이것도 봐 주세요", true),
        ("@이지은 이거 보셨어요?", false),
        ("@이지은님은 어떻게 생각하세요?", false),
        ("이거 어때요 @지은", false),
        ("@아무도아님 이거 봐", false),
        ("지은님 이거 보셨어요?", false),
        ("이거 어때요 지은님?", false),
        ("이지은 이거 봤어?", false),
        ("팀장님 이거 보셨어요?", false),
        ("이거 어때요 팀장님?", false),
        ("저 팀장님 이거 보셨어요?", false),
        ("이건 팀장님 드릴 거라 표로 줘", true),
        // It has just answered, and this is about it.
        ("코메토가 그랬어", false),
        ("코메토가 내일 회의 두 개래요", false),
        ("코메토 답이 좀 길긴 하죠", false),
        ("코메토는 말이 많네요", false),
        ("코메토 말이 맞네요", false),
        ("코메토한테 또 물어볼까요?", false),
        ("코메토 답 봤어요?", false),
        ("코메토도 모른대요", false),
        ("아까 코메토야, 그거 봤어요?", false),
        ("아 근데 코메토가 잘하네요", false),
        ("코메토 이것도 해 줘", true),
        ("고마워 코메토야, 표로도 줘", true),
        // It says nothing.
        ("ㅋㅋㅋㅋ", false),
        ("ㄷㄷ", false),
        ("ㅡㅡ", false),
        ("👍", false),
        (":party_cat:", false),
        (":thumbs-up: :party_cat:", false),
        (":party_cat: 표로도 줘", true),
    ] {
        t.exchange(&t.minsu, t.room).await;
        let next = t.say(&t.minsu, t.room, line).await;
        let expected: &[&str] = if goes_on { &["코메토 answer"] } else { &[] };
        assert_eq!(t.woken_by(next).await, expected, "{line}");
        if goes_on {
            t.answered().await;
        }
    }
    // A quote of the other person is for them; one of my own line is not.
    let theirs = t.say(&t.jieun, t.room, "저는 오후가 좋아요").await;
    let mine = t.say(&t.minsu, t.room, "저는 오전이요").await;
    for (quoted, goes_on) in [(theirs, false), (mine, true)] {
        t.exchange(&t.minsu, t.room).await;
        let next = t.quote(&t.minsu, t.room, quoted, "그럼 이걸로 할까?").await;
        assert_eq!(t.woken_by(next).await.len(), usize::from(goes_on));
        if goes_on {
            t.answered().await;
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_way_the_other_person_is_called() {
    let _guard = test_lock().await;
    let of: [(&str, &[(&str, bool)]); 4] = [
        (
            "이솔",
            &[
                ("솔아 이거 봐", false),
                ("솔이 너는 어때?", false),
                ("이거 어때요 솔님?", false),
                ("솔님 이거 어때요?", false),
                ("이솔 이거 봐", false),
                ("솔직히 어때 보여?", true),
            ],
        ),
        (
            "田中 太郎",
            &[
                ("田中さん、これ見て", false),
                ("太郎さん、これ見て", false),
                ("田中に聞いてみようか", false),
                ("明日の予定は？", true),
            ],
        ),
        (
            "Jo Kim",
            &[
                ("Jo, look at this", false),
                ("what do you think, Jo?", false),
                ("so what about tomorrow?", true),
            ],
        ),
        (
            "Jane So Kim",
            &[
                ("what do you think, Jane?", false),
                ("so what about tomorrow?", true),
            ],
        ),
    ];
    for (name, lines) in of {
        let t = Table::with(name).await;
        for (line, goes_on) in lines {
            t.exchange(&t.minsu, t.room).await;
            let next = t.say(&t.minsu, t.room, line).await;
            let expected: &[&str] = if *goes_on { &["코메토 answer"] } else { &[] };
            assert_eq!(t.woken_by(next).await, expected, "{name}: {line}");
            if *goes_on {
                t.answered().await;
            }
        }
    }
}

// ---- a name, and a quote -----------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_name_calls_and_a_line_about_it_does_not() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    for (line, called) in [
        ("코메토, 내일 회의 몇 시야?", true),
        ("코메토야 내일 회의 몇 시야?", true),
        ("코메토야, 내일은?", true),
        ("코메토님, 정리해 주세요", true),
        ("cometto, sum this up", true),
        ("@코메토야 이것도 봐 줘", true),
        ("이것도 봐 줘 @코메토님", true),
        ("@코메토아 이것도 봐 줘", true),
        ("@지은님 이건 @코메토야 네가 해 줘", true),
        ("코메토가 그랬어", false),
        ("코메토한테 물어볼까요?", false),
        ("코메토 말이 맞네요", false),
        ("아까 코메토야, 그거 봤어요?", false),
        ("코메토야", false),
        ("코메토아 이거 봐요", false),
        ("코메토 아 그거 말고요", false),
        ("코메토봇, 이거 봐 줘", false),
        ("지은아 코메토야 그거?", false),
        // 루나 does not sit here. She is an agent of theirs all the same.
        ("코메토, 루나 중에 뭐가 나아요?", false),
        ("코메토, 루나한테 물어볼 거 정리해 줘", true),
    ] {
        // Whoever says it, and however long nobody spoke to the agent.
        for who in [&t.minsu, &t.jieun] {
            let said = t.say(who, t.room, line).await;
            let expected: &[&str] = if called { &["코메토 name"] } else { &[] };
            assert_eq!(t.woken_by(said).await, expected, "{line}");
            if called {
                let asked: Uuid = one(&t.rig.w.su, &format!(
                    "SELECT on_behalf_of_member_id FROM agent_run WHERE trigger_message_id = '{said}'"
                ))
                .await;
                assert_eq!(asked, who.id, "{line}");
                t.answered().await;
                // The next line of the table is nobody's to go on from.
                t.say(&t.minsu, t.room, "지은님 잠깐만요").await;
                t.say(&t.jieun, t.room, "민수님 네").await;
            }
        }
    }
    // An exact `@` is a mention, and one line starts one turn.
    let said = t.say(&t.minsu, t.room, "@코메토 코메토야 이거 봐 줘").await;
    assert_eq!(t.woken_by(said).await, ["코메토 mention"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_quote_is_said_to_the_agent_it_quotes() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let answer = t.exchange(&t.minsu, t.room).await;
    t.long_ago(answer, "600").await;
    t.say(&t.minsu, t.room, "저는 이걸로 좋아요").await;
    t.say(&t.jieun, t.room, "저도요").await;
    // The other person quotes it, ten hours later and after other lines.
    for (line, called) in [
        ("이거 표로 줘", true),
        ("이거 지은이 일정이랑 같이 보여 줘", true),
        ("이건 팀장님 드릴 거라 표로 줘", true),
        ("ㅋㅋㅋ", false),
        (":party_cat:", false),
        ("@김민수 이거 보세요", false),
        ("민수님 이거 보세요", false),
        ("이거 보셨어요 민수님?", false),
        ("저 민수님 이거 보셨어요?", false),
        ("이거 어때요 팀장님?", false),
        ("코메토가 이렇게 말하네요", false),
    ] {
        let said = t.quote(&t.jieun, t.room, answer, line).await;
        let expected: &[&str] = if called { &["코메토 quote"] } else { &[] };
        assert_eq!(t.woken_by(said).await, expected, "{line}");
        if called {
            let asked: Uuid = one(
                &t.rig.w.su,
                &format!(
                "SELECT on_behalf_of_member_id FROM agent_run WHERE trigger_message_id = '{said}'"
            ),
            )
            .await;
            assert_eq!(asked, t.jieun.id);
            t.answered().await;
        }
    }
    // A sentence the server wrote in the agent's name is not the agent's.
    t.sql(&format!(
        "UPDATE message SET props = jsonb_build_object('notice_thread_key', '{}') WHERE id = '{answer}'",
        t.room
    ))
    .await;
    let said = t.quote(&t.jieun, t.room, answer, "이거 표로 줘").await;
    assert_eq!(t.woken_by(said).await, [""; 0]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn of_two_agents_one_has_the_line() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let luna = t.rig.w.script.id;
    let room = t
        .conversation(&[&t.minsu, &t.jieun], &[t.cometto, luna])
        .await;
    // Both have answered; 루나 was the last.
    let of_cometto = t.exchange(&t.minsu, room).await;
    let asked = t.say(&t.minsu, room, "@루나 너는?").await;
    let of_luna = t.luna_answers(asked).await;
    let next = t.say(&t.minsu, room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(next).await, ["루나 answer"], "who answered last");
    let of_luna_too = t.luna_answers(next).await;
    let quoted = t.quote(&t.minsu, room, of_cometto, "이건 표로 줘").await;
    assert_eq!(
        t.woken_by(quoted).await,
        ["코메토 quote"],
        "a quote before that"
    );
    t.answered().await;
    let named = t
        .quote(&t.minsu, room, of_luna, "코메토, 네가 이걸 이어서 해 줘")
        .await;
    assert_eq!(
        t.woken_by(named).await,
        ["코메토 name"],
        "a name before a quote"
    );
    t.answered().await;
    let both = t.say(&t.minsu, room, "@루나야 @코메토야 둘 다 봐 줘").await;
    assert_eq!(
        t.woken_by(both).await,
        ["루나 name"],
        "the one called first"
    );
    t.luna_answers(both).await;
    // Two names of a list call neither, and a name in what one asks for is no list. Everybody has answered 민수, so a line of
    // 지은's comes first.
    t.say(&t.jieun, room, "저도 봤어요").await;
    let listed = t
        .say(&t.minsu, room, "코메토, 루나 중에 뭐가 나아요?")
        .await;
    assert_eq!(t.woken_by(listed).await, [""; 0]);
    let named = t.say(&t.minsu, room, "코메토, 지은님 일정 알려 줘").await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
    t.answered().await;
    // Asked one after the other, the one that answers last is the one gone on with.
    t.say(&t.minsu, room, "@코메토 내일 일정 알려 줘").await;
    let to_luna = t.say(&t.minsu, room, "@루나 너는?").await;
    t.luna_answers(to_luna).await;
    t.answered().await;
    let next = t.say(&t.minsu, room, "표로 줘").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);
    t.answered().await;
    // 코메토 answers only when called: a quote of it is not said to 루나, who answered last.
    let chosen = t.choose(&t.minsu.jwt, room, t.cometto, "called_only").await;
    assert_eq!(chosen.status, 200, "{}", chosen.text);
    let quoted = t.quote(&t.minsu, room, of_cometto, "이건 표로 줘").await;
    assert_eq!(t.woken_by(quoted).await, [""; 0]);
    let quoted = t.quote(&t.minsu, room, of_luna_too, "이건 표로 줘").await;
    assert_eq!(t.woken_by(quoted).await, ["루나 quote"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_person_with_the_agents_name_is_who_was_called() {
    let _guard = test_lock().await;
    let t = Table::with("김루나").await;
    let luna = t.rig.w.script.id;
    let room = t
        .conversation(&[&t.minsu, &t.jieun], &[t.cometto, luna])
        .await;
    for line in ["루나야 밥 먹었어?", "루나, 오늘 몇 시에 와?"] {
        let said = t.say(&t.minsu, room, line).await;
        assert_eq!(t.woken_by(said).await, [""; 0], "{line}");
    }
    let called = t.say(&t.minsu, room, "코메토, 내일은?").await;
    assert_eq!(t.woken_by(called).await, ["코메토 name"]);
    // She does not call herself.
    let called = t.say(&t.jieun, room, "루나야 내일 일정 알려 줘").await;
    assert_eq!(t.woken_by(called).await, ["루나 name"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_agent_wakes_an_agent() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let luna = &t.rig.w.script;
    let room = t
        .conversation(&[&t.minsu, &t.jieun], &[t.cometto, luna.id])
        .await;
    let answer = t.exchange(&t.minsu, room).await;
    let mut said = Vec::new();
    for line in ["코메토, 이거 봐 줘", "@코메토야 이거 봐 줘", "그럼 모레는?"] {
        said.push(t.rig.w.say(&luna.bearer, room, None, line).await);
    }
    let quoting =
        json!({"clientMsgId": Uuid::new_v4(), "body": "이건 표로 줘", "replyToId": answer});
    said.push(t.rig.w.post(&luna.bearer, room, quoting).await);
    said.push(t.rig.w.bot_posts(room, "루나야 이거 봐 줘", None).await);
    for line in said {
        assert_eq!(t.woken_by(line).await, [""; 0]);
    }
}

// ---- where ---------------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn three_people_call_and_two_go_on() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let third = seat_person(&t.rig.w.su, t.rig.w.ws, "박서연", "member").await;
    let room = t
        .conversation(&[&t.minsu, &t.jieun, &third], &[t.cometto])
        .await;
    let answer = t.exchange(&t.minsu, room).await;
    let under: Uuid = one(
        &t.rig.w.su,
        &format!("SELECT reply_to_id FROM message WHERE id = '{answer}'"),
    )
    .await;
    assert_eq!(
        t.stands_in(answer).await,
        Some(under),
        "a thread, as in a channel"
    );
    let mut said = vec![
        t.say(&t.minsu, room, "코메토, 그럼 모레는?").await,
        t.say(&t.minsu, room, "@코메토야 그럼 모레는?").await,
        t.quote(&t.minsu, room, answer, "그럼 모레는?").await,
        t.say(&t.minsu, room, "그럼 모레는?").await,
    ];
    // In a channel the same.
    let hall = moderation_world::channel(
        &t.rig.w.su,
        t.rig.w.ws,
        "private",
        &[t.minsu.id, t.jieun.id, t.cometto],
    )
    .await;
    said.push(t.say(&t.minsu, hall, "코메토, 그럼 모레는?").await);
    for line in said {
        assert_eq!(t.woken_by(line).await, [""; 0]);
    }
    // One of the three goes. It is still a group by its `dm_key`, and two people share it now.
    let left = t
        .rig
        .call(
            &third.jwt,
            Method::DELETE,
            &format!("/channels/{room}/members/me"),
            None,
        )
        .await;
    assert!((200..300).contains(&left.status), "{}", left.text);
    let answer = t.exchange(&t.minsu, room).await;
    assert_eq!(t.stands_in(answer).await, None);
    let next = t.say(&t.minsu, room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);
    t.answered().await;

    // Somebody who is suspended is not one of two: with the two others they were three.
    let away = seat_person(&t.rig.w.su, t.rig.w.ws, "정하준", "member").await;
    let room = t
        .conversation(&[&t.minsu, &t.jieun, &away], &[t.cometto])
        .await;
    t.rig.suspend(away.id).await;
    let called = t.say(&t.minsu, room, "코메토, 그럼 모레는?").await;
    assert_eq!(t.woken_by(called).await, ["코메토 name"]);
    assert_eq!(t.stands_in(t.answered().await).await, None);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_thread_there_stays_a_thread() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let root = t.say(&t.jieun, t.room, "회의 자료 여기 모아요").await;
    // Called in it, the agent answers in it.
    let called = t.reply(&t.minsu, t.room, root, "@코메토 요약해 줘").await;
    assert_eq!(t.woken_by(called).await, ["코메토 mention"]);
    let answer = t.answered().await;
    assert_eq!(t.stands_in(answer).await, Some(root));
    // People opened that thread, so a plain line in it is theirs. One under the agent's own line wakes it as in a
    // channel, whoever writes there: that wake is the thread's own.
    let plain = t.reply(&t.minsu, t.room, root, "그럼 모레는?").await;
    assert_eq!(t.woken_by(plain).await, [""; 0]);
    let of_the_agent = t.exchange(&t.minsu, t.room).await;
    // Not even right after an answer to its author: that one stands in the conversation, and this is another place.
    let elsewhere = t.reply(&t.minsu, t.room, root, "그럼 모레는?").await;
    assert_eq!(t.woken_by(elsewhere).await, [""; 0]);
    let under = t
        .reply(&t.jieun, t.room, of_the_agent, "그럼 모레는?")
        .await;
    assert_eq!(t.woken_by(under).await, ["코메토 thread_reply"]);
    assert_eq!(t.stands_in(t.answered().await).await, Some(of_the_agent));
    // A name and a quote are calls there too, and whoever calls asks.
    let named = t
        .reply(&t.jieun, t.room, root, "코메토야 이것도 봐 줘")
        .await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
    assert_eq!(t.stands_in(t.answered().await).await, Some(root));
    let quoting = json!({"clientMsgId": Uuid::new_v4(), "body": "이건 표로 줘", "replyToId": answer, "rootId": root});
    let quoting = t.rig.w.post(&t.jieun.jwt, t.room, quoting).await;
    assert_eq!(t.woken_by(quoting).await, ["코메토 quote"]);
    t.answered().await;
    // What was said in the thread is not what the conversation was at.
    let outside = t.say(&t.jieun, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(outside).await, [""; 0]);
}

// ---- the gates -----------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_the_owner_keeps_away_from_goes_on_with_nothing() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let w = &t.rig.w;
    let (cometto, ws, owner) = (t.cometto, w.ws, w.member.id);
    moderation_world::seat(&w.su, ws, w.room, t.minsu.id).await;
    t.exchange(&t.minsu, t.room).await;
    // It is somebody else's own, and teammates may call it.
    t.sql(&format!(
        "UPDATE workspace SET settings = jsonb_set(settings, '{{member_personal_hosted_connections}}', 'true') WHERE id = '{ws}'; \
         UPDATE agent SET classification = 'personal', classification_source = 'self_registration', owner_human_id = '{owner}', \
                          personal_external_owner_id = '{owner}' WHERE member_id = '{cometto}'; \
         INSERT INTO hosted_channel_call_policy (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
           SELECT '{ws}', '{cometto}', room, 'teammates', '{owner}' FROM unnest(ARRAY['{}', '{}']::uuid[]) room",
        t.room, w.room
    ))
    .await;
    let on = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(on).await, ["코메토 answer"]);
    let answer = t.answered().await;

    // A request that waits takes another line, and then the owner blocks whoever wrote both.
    t.came_in_by_an_invite().await;
    let asked = t.say(&t.minsu, w.room, "@코메토 하나").await;
    t.reply(&t.minsu, w.room, asked, "둘").await;
    t.rig.block(owner, t.minsu.id).await;
    let late = t.reply(&t.minsu, w.room, asked, "셋").await;
    assert_eq!(t.woken_by(late).await, [""; 0]);

    let mut lines = t.lines(t.room).await;
    for (line, rule) in [
        ("그럼 글피는?", "answer"),
        ("코메토야 이것도 봐 줘", "name"),
    ] {
        let said = t.say(&t.minsu, t.room, line).await;
        lines += 1;
        assert_eq!(t.woken_by(said).await, [""; 0], "{line}");
        let skips = t.audited("agent.dm_wake.skipped", said).await;
        assert_eq!(skips, [format!("teammate_call_closed {rule}")], "{line}");
        assert_eq!(t.lines(t.room).await, lines, "nothing is said about it");
    }
    let quoted = t.quote(&t.minsu, t.room, answer, "이건 표로 줘").await;
    assert_eq!(t.woken_by(quoted).await, [""; 0]);

    // What was asked before is handed over as it was.
    let handed = t.handed().await;
    assert_eq!(handed.len(), 1, "{handed:?}");
    assert!(
        handed[0].contains("하나") && handed[0].contains('둘'),
        "{handed:?}"
    );
    assert!(!handed[0].contains('셋'), "{handed:?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_refused_wake_is_silent() {
    let _guard = test_lock().await;
    for (what, reason) in [
        ("it rests", "agent_paused"),
        ("it answers its owner alone", ""),
        ("its connection is gone", "hosted_connection_unavailable"),
        ("it was not let in here", "hosted_channel_unapproved"),
        ("somebody's own, closed to others", "teammate_call_closed"),
        ("somebody's own, that asks first", "teammate_call_closed"),
        ("a guest", "agent_guest_not_allowed"),
        (
            "the team's subscription, with no turn to spare",
            "team_subscription_turn_limit_zero",
        ),
    ] {
        let t = Table::laid().await;
        let (cometto, ws, owner) = (t.cometto, t.rig.w.ws, t.jieun.id);
        let answer = t.exchange(&t.minsu, t.room).await;
        let somebodys_own = format!(
            "UPDATE workspace SET settings = jsonb_set(settings, '{{member_personal_hosted_connections}}', 'true') WHERE id = '{ws}'; \
             UPDATE agent SET classification = 'personal', classification_source = 'self_registration', owner_human_id = '{owner}', \
                              personal_external_owner_id = '{owner}' WHERE member_id = '{cometto}'; \
             INSERT INTO hosted_channel_call_policy (workspace_id, agent_member_id, channel_id, value, set_by_member_id) VALUES ('{ws}', '{cometto}', '{}', ",
            t.room
        );
        t.sql(&match what {
            "it rests" => format!("UPDATE agent_profile SET paused = true WHERE agent_member_id = '{cometto}'"),
            "it answers its owner alone" => format!(
                "UPDATE agent SET invocation_scope = 'owner_only', subscription_harness = 'claude_code', owner_human_id = '{owner}', \
                                  classification = 'personal', classification_source = 'self_registration' WHERE member_id = '{cometto}'"
            ),
            "its connection is gone" => format!(
                "UPDATE token SET revoked_at = now() WHERE actor_member_id = '{cometto}'"
            ),
            "it was not let in here" => format!(
                "UPDATE hosted_agent_connection SET approved_channel_ids = array_remove(approved_channel_ids, '{0}') WHERE agent_member_id = '{cometto}'; \
                 UPDATE dm_agent_admission SET revoked_at = now() WHERE channel_id = '{0}'",
                t.room
            ),
            "somebody's own, closed to others" => format!("{somebodys_own} 'owner_only', '{owner}')"),
            "somebody's own, that asks first" => format!("{somebodys_own} 'confirm_first', '{owner}')"),
            "a guest" => format!("UPDATE workspace_membership SET role = 'guest' WHERE member_id = '{}'", t.minsu.id),
            _ => format!(
                "UPDATE agent SET classification = 'team', classification_status = 'classified', invocation_scope = 'workspace', \
                                  personal_agent = false, uses_owner_key = false, subscription_harness = NULL, \
                                  personal_external_owner_id = NULL WHERE member_id = '{cometto}'; \
                 INSERT INTO agent_provider_pin (agent_member_id, workspace_id, kind, pinned_by) VALUES ('{cometto}', '{ws}', 'operator_env', '{owner}'); \
                 INSERT INTO team_subscription_turn_policy (workspace_id, max_hourly_per_requester) VALUES ('{ws}', 0)"
            ),
        })
        .await;
        let mut lines = t.lines(t.room).await;
        for (line, rule) in [
            ("그럼 모레는?", "answer"),
            ("코메토야 이것도 봐 줘", "name"),
        ] {
            let said = t.say(&t.minsu, t.room, line).await;
            lines += 1;
            assert_eq!(t.woken_by(said).await, [""; 0], "{what}: {line}");
            let skips = t.audited("agent.dm_wake.skipped", said).await;
            if reason.is_empty() {
                assert!(skips.is_empty(), "{what}: {line}");
            } else {
                assert_eq!(skips, [format!("{reason} {rule}")], "{what}: {line}");
            }
            assert_eq!(
                t.lines(t.room).await,
                lines,
                "{what}: nothing is said about it"
            );
        }
        let quoted = t.quote(&t.minsu, t.room, answer, "이건 표로 줘").await;
        assert_eq!(t.woken_by(quoted).await, [""; 0], "{what}");
        let forwards: i64 = one(
            &t.rig.w.su,
            &format!("SELECT count(*) FROM hosted_teammate_forward WHERE workspace_id = '{ws}'"),
        )
        .await;
        assert_eq!(
            forwards, 0,
            "{what}: nobody is asked whether the call may go on"
        );
    }
    // One that was let go is not there to be called.
    let t = Table::laid().await;
    let answer = t.exchange(&t.minsu, t.room).await;
    let path = format!("/channels/{}/dm-agents/{}", t.room, t.cometto);
    let gone = t.rig.call(&t.jieun.jwt, Method::DELETE, &path, None).await;
    assert_eq!(gone.status, 200, "{}", gone.text);
    for line in [
        "그럼 모레는?",
        "코메토야 이것도 봐 줘",
        "@코메토야 이것도 봐 줘",
    ] {
        let said = t.say(&t.minsu, t.room, line).await;
        assert_eq!(t.woken_by(said).await, [""; 0], "{line}");
    }
    let quoted = t.quote(&t.minsu, t.room, answer, "이건 표로 줘").await;
    assert_eq!(t.woken_by(quoted).await, [""; 0]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_nobody_typed_now_goes_on_from_nothing() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (me, w) = (&t.minsu, &t.rig.w);
    let dev = t.rig.dev_token(me.id).await;
    let written = |line: &'static str| {
        one::<Uuid>(&w.su, Box::leak(format!(
            "SELECT id FROM message WHERE channel_id = '{}' AND body = '{line}' ORDER BY seq DESC LIMIT 1", t.room
        ).into_boxed_str()))
    };
    for (way, line, rule) in [
        ("the app", "그럼 모레는?", Some("answer")),
        ("a developer's key", "그럼 모레는?", None),
        ("a developer's key", "코메토, 그럼 모레는?", Some("name")),
        ("a tool of the person's", "그럼 모레는?", None),
        (
            "a tool of the person's",
            "코메토, 그럼 모레는?",
            Some("name"),
        ),
        ("a schedule", "그럼 모레는?", None),
        ("a schedule", "코메토, 그럼 모레는?", Some("name")),
        ("a schedule sent now", "그럼 모레는?", Some("answer")),
        ("the lock screen", "그럼 모레는?", Some("answer")),
    ] {
        let answer = t.exchange(me, t.room).await;
        let said = match way {
            "the app" => t.say(me, t.room, line).await,
            "a developer's key" => w.say(&dev, t.room, None, line).await,
            "a tool of the person's" => {
                let arguments =
                    json!({"channelId": t.room, "clientMsgId": Uuid::new_v4(), "body": line});
                let posted = t.rig.tool_with(&dev, "oort_me_post", arguments).await;
                assert_eq!(posted.status, 200, "{}", posted.text);
                written(line).await
            }
            "the lock screen" => {
                t.sql(&format!(
                    "INSERT INTO push_dispatch_log (workspace_id, message_id, member_id, apns_status, created_at) \
                     VALUES ('{}', '{answer}', '{}', 200, now() - interval '1 minute')",
                    w.ws, me.id
                ))
                .await;
                let token = t.rig.lock_screen_token(me.id).await;
                let body = json!({"clientMsgId": Uuid::new_v4(), "body": line});
                let path = format!("/messages/{answer}/push-reply");
                let sent = w.call(&token, Method::POST, &path, Some(body)).await;
                assert!((200..300).contains(&sent.status), "{}", sent.text);
                written(line).await
            }
            _ => {
                let body = json!({"body": line, "sendAtMs": chrono::Utc::now().timestamp_millis() + 600_000, "clientRequestId": Uuid::new_v4()});
                let path = format!("/channels/{}/scheduled-messages", t.room);
                let made = w.call(&me.jwt, Method::POST, &path, Some(body)).await;
                assert_eq!(made.status, 201, "{}", made.text);
                let id = id_at(&made.body["scheduledMessage"]["id"]);
                if way == "a schedule sent now" {
                    let path = format!("/scheduled-messages/{id}/send-now");
                    let sent = w.call(&me.jwt, Method::POST, &path, None).await;
                    assert_eq!(sent.status, 200, "{}", sent.text);
                } else {
                    t.sql(&format!("UPDATE scheduled_message SET send_at = now() - interval '1 second' WHERE id = '{id}'")).await;
                    let sent = t.rig.fire(id).await;
                    assert_eq!(sent.status, 200, "{}", sent.text);
                }
                written(line).await
            }
        };
        let expected: Vec<String> = rule.iter().map(|rule| format!("코메토 {rule}")).collect();
        assert_eq!(t.woken_by(said).await, expected, "{way}: {line}");
        if rule.is_some() {
            t.answered().await;
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_reply_to_the_other_persons_notification_is_theirs() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (me, w) = (&t.minsu, &t.rig.w);
    let token = t.rig.lock_screen_token(me.id).await;
    // Her line came before 민수 asked, so nothing she said stands between the request and its answer.
    let hers = t.say(&t.jieun, t.room, "저녁 뭐 먹을까요?").await;
    let hers_too = t.say(&t.jieun, t.room, "집 앞에서요").await;
    let answer = t.exchange(me, t.room).await;
    for (notified, line, rule) in [
        (hers, "국밥이요", None),
        (hers_too, "코메토, 맛집도 알려 줘", Some("코메토 name")),
        (answer, "그럼 모레는?", Some("코메토 answer")),
    ] {
        t.sql(&format!(
            "INSERT INTO push_dispatch_log (workspace_id, message_id, member_id, apns_status, created_at) \
             VALUES ('{}', '{notified}', '{}', 200, now() - interval '1 minute') ON CONFLICT DO NOTHING",
            w.ws, me.id
        ))
        .await;
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": line});
        let path = format!("/messages/{notified}/push-reply");
        let sent = w.call(&token, Method::POST, &path, Some(body)).await;
        assert_eq!(sent.status, 201, "{}", sent.text);
        let woken = t.woken_by(id_at(&sent.body["id"])).await;
        assert_eq!(woken, Vec::from_iter(rule), "{line}");
        if rule.is_some() {
            t.answered().await;
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_model_chosen_for_such_a_line_is_asked_for() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let path = format!("/channels/{}/messages", t.room);
    let send = |line: &str, routing: Value| {
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": line, "routing": routing});
        t.rig.call(&t.minsu.jwt, Method::POST, &path, Some(body))
    };
    t.exchange(&t.minsu, t.room).await;
    let lines = t.lines(t.room).await;
    for line in ["@코메토 이거 봐 줘", "코메토야 이거 봐 줘", "그럼 모레는?"] {
        let sent = send(line, json!({"model": "no-such-model"})).await;
        assert_eq!(sent.status, 400, "{line}: {}", sent.text);
    }
    assert_eq!(t.lines(t.room).await, lines, "none of them was sent");
    // A line that wakes nobody has nothing to choose for.
    let sent = send("지은님 이거 보세요", json!({"model": "no-such-model"})).await;
    assert_eq!(sent.status, 201, "{}", sent.text);
    // One that can be honoured is what the turn is asked for.
    for (line, rule) in [("코메토야 이거 봐 줘", "name"), ("그럼 모레는?", "answer")] {
        let sent = send(line, json!({"effort": "high"})).await;
        assert_eq!(sent.status, 201, "{line}: {}", sent.text);
        let said = id_at(&sent.body["id"]);
        assert_eq!(t.woken_by(said).await, [format!("코메토 {rule}")]);
        let asked: Option<String> = one(
            &t.rig.w.su,
            &format!("SELECT input->'routing'->>'effort' FROM agent_run WHERE trigger_message_id = '{said}'"),
        )
        .await;
        assert_eq!(asked.as_deref(), Some("high"), "{line}");
        t.answered().await;
    }
}

// ---- once -----------------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_edit_wakes_nobody_and_a_line_sent_twice_is_one() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.exchange(&t.minsu, t.room).await;
    let line = t.say(&t.minsu, t.room, "지은님 이거 보셨어요?").await;
    for words in ["코메토, 이거 봐 줘", "@코메토야 이거 봐 줘", "그럼 모레는?"]
    {
        let path = format!("/messages/{line}");
        let edited = t
            .rig
            .call(
                &t.minsu.jwt,
                Method::PATCH,
                &path,
                Some(json!({"body": words})),
            )
            .await;
        assert_eq!(edited.status, 200, "{}", edited.text);
        assert_eq!(t.woken_by(line).await, [""; 0], "{words}");
    }

    t.exchange(&t.minsu, t.room).await;
    let twice = json!({"clientMsgId": Uuid::new_v4(), "body": "그럼 모레는?"});
    let first = t.rig.w.post(&t.minsu.jwt, t.room, twice.clone()).await;
    assert_eq!(t.woken_by(first).await, ["코메토 answer"]);
    t.answered().await;
    let path = format!("/channels/{}/messages", t.room);
    let again = t
        .rig
        .call(&t.minsu.jwt, Method::POST, &path, Some(twice))
        .await;
    assert_eq!(id_at(&again.body["id"]), first, "{}", again.text);
    assert_eq!(t.woken_by(first).await, ["코메토 answer"]);
    let waiting = t.rig.w.tool("oort_jobs_claim", json!({"limit": 10})).await;
    assert_eq!(waiting["jobs"], json!([]), "{waiting}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn lines_of_one_moment_are_judged_one_after_the_other() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    for turn in 0..12 {
        t.exchange(&t.minsu, t.room).await;
        // Two of the same person: one turn that answers both.
        let (one_line, other) = tokio::join!(
            t.say(&t.minsu, t.room, "그럼 모레는?"),
            t.say(&t.minsu, t.room, "오전만")
        );
        let (one_line, other) = (t.woken_by(one_line).await, t.woken_by(other).await);
        assert_eq!(
            one_line.len() + other.len(),
            1,
            "{turn}: {one_line:?} {other:?}"
        );
        t.answered().await;
        // Each of the two: whoever is written second is told by the first line that the exchange was over, or was it.
        let (mine, theirs) = tokio::join!(
            t.say(&t.minsu, t.room, "그럼 모레는?"),
            t.say(&t.jieun, t.room, "저는 좋아요")
        );
        let mine_first: bool = one(&t.rig.w.su, &format!(
            "SELECT (SELECT seq FROM message WHERE id = '{mine}') < (SELECT seq FROM message WHERE id = '{theirs}')"
        ))
        .await;
        assert_eq!(
            t.woken_by(mine).await.len(),
            usize::from(mine_first),
            "{turn}"
        );
        assert_eq!(t.woken_by(theirs).await, [""; 0], "{turn}");
        if mine_first {
            t.answered().await;
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_second_bubble_joins_the_turn_that_waits() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.exchange(&t.minsu, t.room).await;
    let first = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    let second = t.say(&t.minsu, t.room, "오전만 알려 줘").await;
    assert_eq!(t.woken_by(first).await, ["코메토 answer"]);
    assert_eq!(
        t.woken_by(second).await,
        [""; 0],
        "one thing said, one turn"
    );
    assert_eq!(
        t.audited("agent.dm.coalesced", second).await,
        ["coalesced_into_queued_run answer"]
    );
    let taken = t.rig.w.tool("oort_jobs_claim", json!({"limit": 10})).await;
    let jobs = taken["jobs"].as_array().expect("jobs");
    assert_eq!(jobs.len(), 1, "{taken}");
    assert!(
        jobs[0].to_string().contains("오전만 알려 줘"),
        "the turn has it: {taken}"
    );
    // A turn that was taken takes nothing more in.
    let third = t.say(&t.minsu, t.room, "표로 줘").await;
    assert_eq!(t.woken_by(third).await, ["코메토 answer"]);
    let lease = jobs[0]["leaseHandle"].as_str().expect("a lease");
    t.rig.w.finish(lease).await;
    // While that one waits: a line that calls says by itself what it is about, and has its own turn.
    let named = t.say(&t.minsu, t.room, "코메토야 날씨도 알려 줘").await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
    // A turn an `@` started takes nothing in: what was chosen for that call was not chosen for this line.
    t.sql(&format!(
        "UPDATE outbox SET status = 'done' WHERE workspace_id = '{0}' AND kind = 'agent_job'; \
         UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE workspace_id = '{0}' AND status = 'queued'",
        t.rig.w.ws
    ))
    .await;
    let mentioned = t.say(&t.minsu, t.room, "@코메토 날씨도 알려 줘").await;
    assert_eq!(t.woken_by(mentioned).await, ["코메토 mention"]);
    let after_it = t.say(&t.minsu, t.room, "우산도 봐 줘").await;
    assert_eq!(t.woken_by(after_it).await, ["코메토 answer"]);

    // Nobody's line is folded into the other person's turn, whose rights are not theirs.
    let t = Table::laid().await;
    let hers = t.say(&t.jieun, t.room, "코메토야 내 휴가 알려 줘").await;
    assert_eq!(t.woken_by(hers).await, ["코메토 name"]);
    let answer: Uuid = one(&t.rig.w.su, &format!(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{0}' RETURNING last_seq), \
              a AS (INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts) \
                    SELECT '{1}', '{0}', '{2}', '제 일정이요?', s.last_seq, 0 FROM s RETURNING id) \
         SELECT id FROM a",
        t.room, t.rig.w.ws, t.minsu.id
    ))
    .await;
    t.sql(&format!(
        "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = '{0}' RETURNING last_seq) \
         INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts, reply_to_id) \
         SELECT '{1}', '{0}', '{2}', '오전이 비어 있어요', s.last_seq, 0, '{answer}' FROM s",
        t.room, t.rig.w.ws, t.cometto
    ))
    .await;
    let mine = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(
        t.woken_by(mine).await,
        ["코메토 answer"],
        "a turn of my own"
    );

    // A line that called the agent was said to it, whoever it names, so the next one still goes on.
    let t = Table::laid().await;
    t.exchange(&t.minsu, t.room).await;
    let named = t
        .say(&t.minsu, t.room, "코메토야 지은이 휴가도 알려 줘")
        .await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
    let after_it = t.say(&t.minsu, t.room, "이번 달만").await;
    assert_eq!(
        t.audited("agent.dm.coalesced", after_it).await,
        ["coalesced_into_queued_run answer"]
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_invited_agent_is_handed_all_of_one_persons_words() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.came_in_by_an_invite().await;
    let answer = t.exchange(&t.minsu, t.room).await;
    let first = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(first).await, ["코메토 answer"]);
    let like_that = "이거랑 같은 꼴로";
    for (joins, rule) in [
        (t.say(&t.minsu, t.room, "오전만 알려 줘").await, "answer"),
        (t.quote(&t.minsu, t.room, answer, like_that).await, "quote"),
        (t.say(&t.minsu, t.room, "코메토야 표로 줘").await, "name"),
    ] {
        assert_eq!(t.woken_by(joins).await, [""; 0], "{rule}");
        assert_eq!(
            t.audited("agent.dm.coalesced", joins).await,
            [format!("coalesced_into_queued_run {rule}")]
        );
    }
    // The other person's words are a request of their own.
    let hers = t.say(&t.jieun, t.room, "코메토야 내 휴가도 알려 줘").await;
    assert_eq!(t.woken_by(hers).await, ["코메토 name"]);
    assert_eq!(
        t.handed().await,
        [
            "그럼 모레는?\n\n오전만 알려 줘\n\n이거랑 같은 꼴로\n\n코메토야 표로 줘",
            "코메토야 내 휴가도 알려 줘"
        ]
    );
}

/// A line that called the agent by name was said to it, whomever it names (`a_second_bubble_joins_the_turn_that_waits`). So was
/// one that joined a request instead of beginning a turn, and the answer is to all of them.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_joined_a_request_was_asked_too() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.came_in_by_an_invite().await;
    t.exchange(&t.minsu, t.room).await;
    let first = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(first).await, ["코메토 answer"]);
    t.say(&t.minsu, t.room, "코메토야 지은이 휴가도 알려 줘")
        .await;
    let after_it = t.say(&t.minsu, t.room, "이번 달만").await;
    assert_eq!(
        t.audited("agent.dm.coalesced", after_it).await,
        ["coalesced_into_queued_run answer"]
    );
    t.answered().await;
    let next = t.say(&t.minsu, t.room, "표로 줘").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);

    // What 지은 says before the last thing that was asked is not said after it.
    t.say(&t.jieun, t.room, "저도 볼래요").await;
    let named = t.say(&t.minsu, t.room, "코메토야 제목도 붙여 줘").await;
    assert_eq!(t.woken_by(named).await, [""; 0], "it joined");
    t.answered().await;
    let next = t.say(&t.minsu, t.room, "고마워. 한 줄로 줄여 줘").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);

    // A line that is only written on under a request, in its thread, is handed over with the rest and may be to anybody. Sent
    // to the conversation as well, it turns to 지은 where it names her,
    let also_here = |root: Uuid, line: &str| {
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": line, "rootId": root, "alsoInChannel": true});
        t.rig.w.post(&t.minsu.jwt, t.room, body)
    };
    let under_it = also_here(next, "지은님도 보세요").await;
    assert_eq!(
        t.audited("agent.thread_wake.coalesced", under_it).await,
        ["coalesced_into_queued_run"]
    );
    let to_her = t.say(&t.minsu, t.room, "작은 방이 좋아요").await;
    assert_eq!(t.woken_by(to_her).await, [""; 0]);
    assert_eq!(t.audited("agent.dm.coalesced", to_her).await, [""; 0]);
    t.answered().await;
    // and what she said after the request stays after it. So it does when what joined is taken back before it is handed over.
    t.exchange(&t.minsu, t.room).await;
    let asked = t.say(&t.minsu, t.room, "코메토야 오전만").await;
    t.say(&t.jieun, t.room, "저는 오후가 좋아요").await;
    also_here(asked, "제목은 빼고").await;
    let taken_back = t.say(&t.minsu, t.room, "코메토야 표로 줘").await;
    t.take_back(&t.minsu, taken_back).await;
    t.answered().await;
    let to_her = t.say(&t.minsu, t.room, "그럼 두 시요").await;
    assert_eq!(t.woken_by(to_her).await, [""; 0]);

    // Of two that are asked at once the one that answers last is gone on with, whatever joined the other's request meanwhile.
    let luna = t.rig.w.script.id;
    let room = t
        .conversation(&[&t.minsu, &t.jieun], &[t.cometto, luna])
        .await;
    let to_luna = t.say(&t.minsu, room, "@루나 회의실 찾아 줘").await;
    t.say(&t.minsu, room, "코메토야 내일 일정 알려 줘").await;
    let joined = t
        .say(&t.minsu, room, "코메토야 지은이 휴가도 알려 줘")
        .await;
    assert_eq!(t.woken_by(joined).await, [""; 0]);
    t.luna_answers(to_luna).await;
    let next = t.say(&t.minsu, room, "작은 방으로").await;
    assert_eq!(t.woken_by(next).await, ["루나 answer"]);
}

/// A line is judged when it is sent. When the one whose request it had joined is taken back it goes on as what it was, however
/// long ago the answer came that it goes on from. Only what was chosen since is asked.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_had_joined_goes_on_when_the_first_line_is_taken_back() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.came_in_by_an_invite().await;
    for only_called in [false, true] {
        let room = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
        let mut hers = Vec::new();
        for line in ["회의 자료 여기 모아요", "사진은 여기요", "링크는 여기요"]
        {
            hers.push(t.say(&t.jieun, room, line).await);
        }
        let answer = t.exchange(&t.minsu, room).await;
        let first = t.say(&t.minsu, room, "그럼 모레는?").await;
        let second = t.say(&t.minsu, room, "오전만 알려 줘").await;
        t.quote(&t.minsu, room, answer, "이거랑 같은 꼴로").await;
        t.say(&t.minsu, room, "코메토야 표로 줘").await;
        // The same in a thread of its own, where a line that calls nobody begins the request.
        let one = t.reply(&t.minsu, room, answer, "하나").await;
        t.reply(&t.minsu, room, answer, "둘").await;
        let three = t.reply(&t.minsu, room, answer, "코메토야 셋도").await;
        assert_eq!(t.woken_by(one).await, ["코메토 thread_reply"]);
        // And under a call in a thread 지은 opened, where the next call is one with an `@`, or one by name.
        let mut taken_back = vec![first, one];
        let (mut under, calls) = (
            one,
            ["@코메토 제목도", "코메토야 제목도", "코메토야 사진도"],
        );
        for (root, call) in hers.into_iter().zip(calls) {
            taken_back.push(t.reply(&t.minsu, room, root, "@코메토 요약해 줘").await);
            t.reply(&t.minsu, room, root, "세 줄로").await;
            under = t.reply(&t.minsu, room, root, call).await;
        }
        // Its words were changed since: it had called the agent all the same.
        let (path, words) = (format!("/messages/{under}"), json!({"body": "사진도"}));
        let jwt = &t.minsu.jwt;
        let edited = t.rig.call(jwt, Method::PATCH, &path, Some(words)).await;
        assert_eq!(edited.status, 200, "{}", edited.text);

        t.long_ago(answer, "60").await;
        if only_called {
            let chosen = t.choose(&t.jieun.jwt, room, t.cometto, "called_only").await;
            assert_eq!(chosen.status, 200, "{}", chosen.text);
        }
        for line in taken_back {
            t.take_back(&t.minsu, line).await;
        }
        let goes_on: &[&str] = if only_called {
            &[
                "코메토야 표로 줘",
                "코메토야 셋도",
                "@코메토 제목도",
                "코메토야 제목도",
            ]
        } else {
            &[
                "오전만 알려 줘\n\n이거랑 같은 꼴로\n\n코메토야 표로 줘",
                "둘\n\n코메토야 셋도",
                "세 줄로\n\n@코메토 제목도",
                "세 줄로\n\n코메토야 제목도",
                "세 줄로\n\n사진도",
            ]
        };
        assert_eq!(t.handed().await, goes_on, "only called: {only_called}");
        let of_second: &[&str] = if only_called {
            &[]
        } else {
            &["코메토 answer"]
        };
        assert_eq!(t.woken_by(second).await, of_second);
        // Who called it by name is who asked, as when the line was sent.
        assert_eq!(t.woken_by(three).await, ["코메토 name"]);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_owners_switch_is_asked_here_too() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let answer = t.exchange(&t.minsu, t.room).await;
    t.sql(&format!(
        "UPDATE agent SET thread_reply_wake = false WHERE member_id = '{}'",
        t.cometto
    ))
    .await;
    let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    let quoted = t.quote(&t.minsu, t.room, answer, "이건 표로 줘").await;
    for line in [next, quoted] {
        assert_eq!(t.woken_by(line).await, [""; 0]);
        assert_eq!(t.audited("agent.dm_wake.skipped", line).await, [""; 0]);
    }
    let named = t.say(&t.minsu, t.room, "코메토야 이것도 봐 줘").await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
}

// ---- 「부를 때만 답하기」 ----------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn called_only_leaves_the_calls() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let answer = t.exchange(&t.minsu, t.room).await;
    let chosen = t
        .choose(&t.jieun.jwt, t.room, t.cometto, "called_only")
        .await;
    assert_eq!(
        (chosen.status, chosen.body),
        (
            200,
            json!({"agentMemberId": t.cometto, "answerMode": "called_only", "changeable": true})
        )
    );
    let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    let quoted = t.quote(&t.minsu, t.room, answer, "이건 표로 줘").await;
    let in_its_thread = t.reply(&t.minsu, t.room, answer, "그럼 모레는?").await;
    for line in [next, quoted, in_its_thread] {
        assert_eq!(t.woken_by(line).await, [""; 0]);
    }
    let named = t.say(&t.minsu, t.room, "코메토야 이것도 봐 줘").await;
    assert_eq!(t.woken_by(named).await, ["코메토 name"]);
    t.answered().await;
    t.exchange(&t.minsu, t.room).await;

    // Another conversation of theirs with the same agent is as it was.
    let other = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
    t.exchange(&t.minsu, other).await;
    let there = t.say(&t.minsu, other, "그럼 모레는?").await;
    assert_eq!(t.woken_by(there).await, ["코메토 answer"]);
    t.answered().await;

    let back = t.choose(&t.minsu.jwt, t.room, t.cometto, "follow_up").await;
    assert_eq!(back.status, 200, "{}", back.text);
    t.exchange(&t.minsu, t.room).await;
    let next = t.say(&t.minsu, t.room, "그럼 모레는?").await;
    assert_eq!(t.woken_by(next).await, ["코메토 answer"]);
    t.answered().await;
    let in_its_thread = t.reply(&t.minsu, t.room, answer, "그럼 모레는?").await;
    assert_eq!(t.woken_by(in_its_thread).await, ["코메토 thread_reply"]);
}

/// An agent that came in by an invite takes its author's next line into the request that waits (ADR-0162 증보 22 WK6 ④). Not one
/// that was written after the choice and does not call it, on any road; what was written before stays.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn called_only_hands_an_invited_agent_the_calls_alone() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.came_in_by_an_invite().await;
    for only_called in [false, true] {
        let room = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
        let hers = t.say(&t.jieun, room, "회의 자료 여기 모아요").await;
        let answer = t.exchange(&t.minsu, room).await;
        // Three requests wait: in the conversation, under a call in a thread 지은 opened, and in a thread of its own.
        t.say(&t.minsu, room, "그럼 모레는?").await;
        t.reply(&t.minsu, room, hers, "@코메토 요약해 줘").await;
        t.reply(&t.minsu, room, hers, "세 줄로").await;
        t.reply(&t.minsu, room, answer, "하나").await;
        if only_called {
            let chosen = t.choose(&t.jieun.jwt, room, t.cometto, "called_only").await;
            assert_eq!(chosen.status, 200, "{}", chosen.text);
        }
        t.say(&t.minsu, room, "오전만 알려 줘").await;
        t.quote(&t.minsu, room, answer, "이거랑 같은 꼴로").await;
        t.reply(&t.minsu, room, hers, "표로").await;
        t.reply(&t.minsu, room, answer, "둘").await;
        // One that the request which waits cannot take begins the next.
        let harder = json!({"clientMsgId": Uuid::new_v4(), "body": "깊게 봐 줘", "rootId": hers, "routing": {"effort": "high"}});
        t.rig.w.post(&t.minsu.jwt, room, harder).await;
        for (root, call) in [
            (None, "코메토야 표로 줘"),
            (Some(hers), "코메토야 제목도 붙여 줘"),
            (Some(answer), "코메토야 셋도"),
        ] {
            t.rig.w.say(&t.minsu.jwt, room, root, call).await;
        }
        let expected: &[&str] = if only_called {
            &[
                "그럼 모레는?\n\n코메토야 표로 줘",
                "@코메토 요약해 줘\n\n세 줄로\n\n코메토야 제목도 붙여 줘",
                "하나\n\n코메토야 셋도",
            ]
        } else {
            &[
                "그럼 모레는?\n\n오전만 알려 줘\n\n이거랑 같은 꼴로\n\n코메토야 표로 줘",
                "@코메토 요약해 줘\n\n세 줄로\n\n표로",
                "하나\n\n둘\n\n코메토야 셋도",
                "깊게 봐 줘\n\n코메토야 제목도 붙여 줘",
            ]
        };
        assert_eq!(t.handed().await, expected, "only called: {only_called}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_sits_there_chooses_and_nobody_else() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (w, cometto) = (&t.rig.w, t.cometto);
    let list = |token: String, room: Uuid| {
        let path = format!("/channels/{room}/dm-agents");
        async move { w.call(&token, Method::GET, &path, None).await }
    };
    let shown = list(t.jieun.jwt.clone(), t.room).await;
    assert_eq!(
        (shown.status, shown.body),
        (
            200,
            json!({"agents": [{"agentMemberId": cometto, "answerMode": "follow_up", "changeable": true}]})
        )
    );

    // Two choices, one line each, and nothing for what is so already.
    let lines = t.lines(t.room).await;
    for (who, mode) in [
        (&t.jieun, "follow_up"),
        (&t.jieun, "called_only"),
        (&t.minsu, "called_only"),
        (&t.minsu, "follow_up"),
    ] {
        let chosen = t.choose(&who.jwt, t.room, cometto, mode).await;
        assert_eq!(chosen.status, 200, "{}", chosen.text);
        let shown = list(who.jwt.clone(), t.room).await;
        assert_eq!(
            shown.body["agents"][0]["answerMode"], mode,
            "{}",
            shown.text
        );
    }
    let told: Vec<Value> = sqlx::query_scalar(
        "SELECT jsonb_build_object('by', author_member_id, 'type', type, 'body', body, 'props', props, 'root', root_id) \
           FROM message WHERE channel_id = $1 AND props->>'event' = 'answer_mode' ORDER BY seq",
    )
    .bind(t.room)
    .fetch_all(&w.su)
    .await
    .expect("the lines");
    let line = |by: Uuid, mode: &str, body: &str| {
        json!({"by": by, "type": "system", "body": body, "root": null,
               "props": {"kind": "dm_agent_membership", "event": "answer_mode", "agent_member_id": cometto, "answer_mode": mode}})
    };
    assert_eq!(
        told,
        [
            line(t.jieun.id, "called_only", "코메토는 이제 부를 때만 답해요"),
            line(
                t.minsu.id,
                "follow_up",
                "코메토는 이제 이어 쓴 글에도 답해요"
            ),
        ]
    );
    assert_eq!(t.lines(t.room).await - lines, 2);
    let audited: Vec<String> = sqlx::query_scalar(
        "SELECT concat_ws(' ', actor_member_id, detail->>'answer_mode') FROM audit_log \
          WHERE action = 'dm.agent.answer_mode' AND target_id = $1 AND subject_member_id = $2 ORDER BY created_at, id",
    )
    .bind(t.room)
    .bind(cometto)
    .fetch_all(&w.su)
    .await
    .expect("audit rows");
    assert_eq!(
        audited,
        [
            format!("{} called_only", t.jieun.id),
            format!("{} follow_up", t.minsu.id)
        ]
    );

    // Nobody else, whatever they are in the workspace. The admins and the owner do not sit there.
    let dev = t.rig.dev_token(t.minsu.id).await;
    let lock_screen = t.rig.lock_screen_token(t.jieun.id).await;
    for (who, token, status) in [
        ("an admin", &w.admin.jwt, 404),
        ("the owner", &w.owner.jwt, 404),
        ("a developer's key", &dev, 403),
        ("the lock screen", &lock_screen, 403),
        ("an agent", &w.script.bearer, 403),
        ("the agent itself", &w.bot.bearer, 403),
    ] {
        let chosen = t.choose(token, t.room, cometto, "called_only").await;
        let read = list(token.clone(), t.room).await;
        // The door of the agent's own credential may answer before the route does.
        let may_be = |got: u16| got == status || (status == 403 && got == 401);
        assert!(
            may_be(chosen.status),
            "{who}: {} {}",
            chosen.status,
            chosen.text
        );
        assert!(may_be(read.status), "{who}: {} {}", read.status, read.text);
    }
    for (body, status) in [
        (json!({"answerMode": "never"}), 400),
        (json!({}), 400),
        (
            json!({"answerMode": "called_only", "agentMemberId": cometto}),
            400,
        ),
    ] {
        let path = format!("/channels/{}/dm-agents/{cometto}/answer-mode", t.room);
        let chosen = w.call(&t.minsu.jwt, Method::PUT, &path, Some(body)).await;
        assert_eq!(chosen.status, status, "{}", chosen.text);
    }
    // Somebody who sits there and is no agent, an agent that does not, a channel.
    for (room, agent) in [
        (t.room, t.jieun.id),
        (t.room, w.script.id),
        (w.room, cometto),
    ] {
        let chosen = t.choose(&t.minsu.jwt, room, agent, "called_only").await;
        assert_eq!(chosen.status, 404, "{}", chosen.text);
    }
    let left: i64 = one(&w.su, &format!(
        "SELECT count(*) FROM dm_agent_answer_mode WHERE workspace_id = '{}' AND mode = 'called_only'", w.ws
    ))
    .await;
    assert_eq!(left, 0, "nothing was chosen by any of them");

    // Where it means nothing it cannot be changed: three people, and a 1:1.
    let three = t
        .conversation(&[&t.minsu, &t.jieun, &w.member], &[cometto])
        .await;
    let alone = t.rig.room(false, &[t.minsu.id, w.script.id]).await;
    for (room, agent, answers) in [
        (three, cometto, "called_only"),
        (alone, w.script.id, "follow_up"),
    ] {
        let shown = list(t.minsu.jwt.clone(), room).await;
        assert_eq!(
            shown.body,
            json!({"agents": [{"agentMemberId": agent, "answerMode": answers, "changeable": false}]})
        );
        let chosen = t.choose(&t.minsu.jwt, room, agent, "called_only").await;
        assert_eq!(
            (chosen.status, chosen.body["error"]["code"].as_str()),
            (409, Some("dm_agent_answer_mode_not_changeable")),
            "{}",
            chosen.text
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_room_that_takes_nothing_new_keeps_the_choice_and_takes_no_line() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.rig.block(t.jieun.id, t.minsu.id).await;
    let before = t.rig.said_in(t.room).await;
    let chosen = t
        .choose(&t.minsu.jwt, t.room, t.cometto, "called_only")
        .await;
    assert_eq!(chosen.status, 200, "{}", chosen.text);
    assert_eq!(t.rig.said_in(t.room).await, before);
    let kept: String = one(
        &t.rig.w.su,
        &format!(
        "SELECT mode FROM dm_agent_answer_mode WHERE channel_id = '{}' AND agent_member_id = '{}'",
        t.room, t.cometto
    ),
    )
    .await;
    assert_eq!(kept, "called_only");
}

// ---- two people talk --------------------------------------------------------------------------------------------------------

/// What two people say to each other in twenty lines. Each begins where the last answer was somebody's long ago, has just been
/// given to the one who does not speak first, or never was. In the last one an answer comes after [`LANDS_AFTER`] lines.
const TALKS: [(&str, [(char, &str); 20]); 4] = [
    (
        "they speak of the agent",
        [
            ('m', "코메토 써 봤어요?"),
            ('j', "네 어제 일정 정리 시켜 봤는데 괜찮던데요"),
            ('m', "코메토가 회의실도 잡아 줘요?"),
            ('j', "그건 아직 안 되는 것 같아요"),
            ('m', "코메토한테 물어볼까요"),
            ('j', "ㅋㅋㅋ 나중에요"),
            ('m', "코메토 답이 좀 길긴 하죠"),
            ('j', "맞아요 코메토는 말이 많아요"),
            ('m', "아 그리고 내일 회의 두 시 맞죠?"),
            ('j', "네 두 시요"),
            ('m', "자료는 제가 가져갈게요"),
            ('j', "감사해요 🙏"),
            ('m', "코메토도 부를까요 그 회의에"),
            ('j', "굳이요? 우리 둘이면 돼요"),
            ('m', "그건 코메토야말로 잘할 것 같은데"),
            ('j', "그럼 끝나고 정리만 시켜요"),
            ('m', "좋아요"),
            ('j', "코메토 아이콘 바뀐 거 봤어요?"),
            ('m', "봤어요 귀엽더라고요"),
            ('j', "ㅎㅎ 내일 봬요"),
        ],
    ),
    (
        "they answer each other",
        [
            ('m', "지은님 견적서 보셨어요?"),
            ('j', "네 방금 봤어요"),
            ('m', "금액 괜찮아요?"),
            ('j', "조금 높은데 이유가 있나요?"),
            ('m', "설치비가 들어가서 그래요"),
            ('j', "아 그렇구나"),
            ('m', "빼면 얼마나 줄까요?"),
            ('j', "이백 정도요"),
            ('m', "그럼 빼고 다시 받을까요"),
            ('j', "그게 나을 것 같아요"),
            ('m', "mina@example.com 이 담당자 맞죠?"),
            ('j', "네 맞아요"),
            ('m', "오늘 안에 보낼게요"),
            ('j', "참조에 저도 넣어 주세요"),
            ('m', "넵"),
            ('j', "마감이 언제였죠?"),
            ('m', "금요일이요"),
            ('j', "그럼 여유 있네요"),
            ('m', "네 천천히 하시죠"),
            ('j', "수고하셨어요!"),
        ],
    ),
    (
        "one of them has just had an answer, and the other speaks",
        [
            ('j', "오 이거 좋네요"),
            ('m', "그죠? 모레 일정도 이렇게 나와요"),
            ('j', "표로도 되나요?"),
            ('m', "될 걸요"),
            ('m', "어제는 됐어요"),
            ('j', "그럼 다음 주 것도 뽑아 볼까요"),
            ('m', "이따 해 볼게요"),
            ('j', "네"),
            ('m', "@이지은 점심 뭐 드세요?"),
            ('j', "국밥이요 @김민수님은요?"),
            ('m', "저도 국밥"),
            ('j', "ㅋㅋㅋㅋㅋ"),
            ('m', "열두 시에 1층?"),
            ('j', "좋아요"),
            ('m', "아 우산 챙기세요 비 온대요"),
            ('j', "헐 진짜요?"),
            ('m', "네 오후 내내요"),
            ('j', "큰일이네"),
            ('m', "제 거 하나 더 있어요"),
            ('j', "살았다 고마워요"),
        ],
    ),
    (
        "one of them has asked, and they talk of lunch until the answer comes and after it",
        [
            ('j', "점심 뭐 먹을까요?"),
            ('m', "국밥 어때요?"),
            ('j', "좋아요 몇 시요?"),
            ('m', "열두 시요"),
            ('m', "1층에서 봐요"),
            ('j', "우산 챙길까요?"),
            ('m', "네 챙기세요"),
            ('j', "회의는 두 시 맞죠?"),
            ('m', "네 두 시요"),
            ('j', "자료는 제가 가져갈까요?"),
            ('m', "제가 가져갈게요"),
            ('j', "감사해요"),
            ('m', "별말씀을요"),
            ('j', "끝나고 커피 어때요?"),
            ('m', "좋아요"),
            ('j', "연봉 얘기는 잘 됐어요?"),
            ('m', "오천으로 맞췄어요"),
            ('j', "오 축하해요"),
            ('m', "커피는 제가 살게요"),
            ('j', "ㅋㅋㅋ 좋죠"),
        ],
    ),
];
const LANDS_AFTER: usize = 3;

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn people_talk_and_nobody_answers() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    for (talk, lines) in TALKS {
        let room = t.conversation(&[&t.minsu, &t.jieun], &[t.cometto]).await;
        match talk {
            "they answer each other" => {
                let answer = t.exchange(&t.jieun, room).await;
                t.long_ago(answer, "30").await;
            }
            "one of them has just had an answer, and the other speaks" => {
                t.exchange(&t.minsu, room).await;
            }
            _ => {}
        }
        let mut lease = None;
        if talk.starts_with("one of them has asked") {
            t.say(&t.minsu, room, "@코메토 내일 일정 알려 줘").await;
            lease = Some(t.rig.w.claim().await);
        }
        let turns = || async {
            one::<i64>(
                &t.rig.w.su,
                &format!("SELECT count(*) FROM agent_run WHERE channel_id = '{room}'"),
            )
            .await
        };
        let before = turns().await;
        for (at, (who, line)) in lines.into_iter().enumerate() {
            if at == LANDS_AFTER {
                if let Some(lease) = lease.take() {
                    t.rig.w.finish(&lease).await;
                }
            }
            let who = if who == 'm' { &t.minsu } else { &t.jieun };
            let said = t.say(who, room, line).await;
            assert_eq!(t.woken_by(said).await, [""; 0], "{talk}: {line}");
        }
        assert_eq!(turns().await, before, "{talk}");
        // The agent was there all the while.
        let called = t.say(&t.minsu, room, "@코메토 정리해 줘").await;
        assert_eq!(t.woken_by(called).await, ["코메토 mention"], "{talk}");
        t.answered().await;
    }
}

// ---- where an agent's lines stand -----------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn everything_the_agent_leaves_stands_in_the_conversation() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let cometto = t.cometto;
    t.sql(&format!(
        "UPDATE hosted_agent_connection SET approved_scopes = approved_scopes || 'workspace:propose'::text WHERE agent_member_id = '{cometto}'; \
         UPDATE token SET scopes = scopes || 'workspace:propose'::text WHERE actor_member_id = '{cometto}'; \
         UPDATE agent SET max_concurrent_runs = 5 WHERE member_id = '{cometto}'"
    ))
    .await;
    let third = &t.rig.w.member;
    let three = t
        .conversation(&[&t.minsu, &t.jieun, third], &[cometto])
        .await;
    for (room, in_the_conversation) in [(t.room, true), (three, false)] {
        let root = t.say(&t.jieun, room, "회의 자료 여기 모아요").await;
        for in_a_thread in [false, true] {
            let within = in_a_thread.then_some(root);
            let asked = t
                .rig
                .w
                .say(&t.minsu.jwt, room, within, "@코메토 이거 고정해 줘")
                .await;
            let place = within.or((!in_the_conversation).then_some(asked));
            let lease = t.rig.w.claim().await;
            let proposed = t
                .rig
                .w
                .tool(
                    "oort_action_propose",
                    json!({"handle": lease, "actionId": "message.pin", "args": {"messageId": asked}}),
                )
                .await;
            let approval = id_at(&proposed["approvalId"]);
            let card: Uuid = one(
                &t.rig.w.su,
                &format!("SELECT request_message_id FROM approval WHERE id = '{approval}'"),
            )
            .await;
            assert_eq!(t.stands_in(card).await, place, "the card, {in_a_thread}");
            // An agent has only so many cards that wait.
            t.sql(&format!(
                "UPDATE agent_run SET status = 'cancelled', finished_at = now() WHERE id = (SELECT run_id FROM approval WHERE id = '{approval}'); \
                 UPDATE approval SET status = 'cancelled' WHERE id = '{approval}'"
            ))
            .await;
            let asked = t
                .rig
                .w
                .say(&t.minsu.jwt, room, within, "@코메토 내일 일정 알려 줘")
                .await;
            let place = within.or((!in_the_conversation).then_some(asked));
            let answer = t.answered().await;
            assert_eq!(
                t.stands_in(answer).await,
                place,
                "the answer, {in_a_thread}"
            );
            let quotes: Option<Uuid> = one(
                &t.rig.w.su,
                &format!("SELECT reply_to_id FROM message WHERE id = '{answer}'"),
            )
            .await;
            assert_eq!(quotes, Some(asked), "it still says what it answers");
        }
    }
    let threads: i64 = one(
        &t.rig.w.su,
        &format!(
            "SELECT count(*) FROM thread WHERE channel_id = '{}'",
            t.room
        ),
    )
    .await;
    assert_eq!(threads, 1, "the one people opened");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_the_server_says_about_a_call_stands_there_too() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (w, cometto, ws, owner) = (&t.rig.w, t.cometto, t.rig.w.ws, t.jieun.id);
    let three = t
        .conversation(&[&t.minsu, &t.jieun, &w.member], &[cometto])
        .await;
    // 지은's own: 민수 calls it in both rooms, and she is asked, or he is told that it is hers.
    t.sql(&format!(
        "UPDATE workspace SET settings = jsonb_set(settings, '{{member_personal_hosted_connections}}', 'true') WHERE id = '{ws}'; \
         UPDATE agent SET classification = 'personal', classification_source = 'self_registration', owner_human_id = '{owner}', \
                          personal_external_owner_id = '{owner}' WHERE member_id = '{cometto}'"
    ))
    .await;
    for (room, in_the_conversation) in [(t.room, true), (three, false)] {
        for (value, lines_of_it) in [("owner_only", 1), ("confirm_first", 2)] {
            t.sql(&format!(
                "INSERT INTO hosted_channel_call_policy (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
                   VALUES ('{ws}', '{cometto}', '{room}', '{value}', '{owner}') \
                   ON CONFLICT (workspace_id, agent_member_id, channel_id) DO UPDATE SET value = EXCLUDED.value"
            ))
            .await;
            let root = t.say(&t.minsu, room, "회의 자료 여기 모아요").await;
            for within in [None, Some(root)] {
                // The sentence is said once in a while to one person in one place.
                t.sql(&format!("UPDATE message SET created_at = created_at - interval '1 day' WHERE channel_id = '{room}'")).await;
                let asked = w
                    .say(&t.minsu.jwt, room, within, "@코메토 이거 봐 줘")
                    .await;
                assert_eq!(t.woken_by(asked).await, [""; 0]);
                if value == "confirm_first" {
                    let forward: Uuid = one(
                        &w.su,
                        &format!(
                            "SELECT id FROM hosted_teammate_forward WHERE message_id = '{asked}'"
                        ),
                    )
                    .await;
                    let path = format!("/teammate-forwards/{forward}/decision");
                    let decided = w
                        .call(
                            &t.jieun.jwt,
                            Method::POST,
                            &path,
                            Some(json!({"forward": false})),
                        )
                        .await;
                    assert!((200..300).contains(&decided.status), "{}", decided.text);
                }
                let told: Vec<Option<Uuid>> = sqlx::query_scalar(
                    "SELECT root_id FROM message WHERE author_member_id = $1 AND channel_id = $2 \
                        AND seq > (SELECT seq FROM message WHERE id = $3) ORDER BY seq",
                )
                .bind(cometto)
                .bind(room)
                .bind(asked)
                .fetch_all(&w.su)
                .await
                .expect("what was said");
                let place = within.or((!in_the_conversation).then_some(asked));
                assert_eq!(told, vec![place; lines_of_it], "{value}, {within:?}");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_that_learned_the_old_place_still_posts() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (w, cometto, ws, owner) = (&t.rig.w, t.cometto, t.rig.w.ws, t.jieun.id);
    let three = t
        .conversation(&[&t.minsu, &t.jieun, &w.member], &[cometto])
        .await;
    // 지은's own, and 민수 may call it: what it posts in his work has one place.
    t.sql(&format!(
        "UPDATE workspace SET settings = jsonb_set(settings, '{{member_personal_hosted_connections}}', 'true') WHERE id = '{ws}'; \
         UPDATE agent SET classification = 'personal', classification_source = 'self_registration', owner_human_id = '{owner}', \
                          personal_external_owner_id = '{owner}' WHERE member_id = '{cometto}'; \
         INSERT INTO hosted_channel_call_policy (workspace_id, agent_member_id, channel_id, value, set_by_member_id) \
           SELECT '{ws}', '{cometto}', room, 'teammates', '{owner}' FROM unnest(ARRAY['{}', '{three}']::uuid[]) room",
        t.room
    ))
    .await;
    for (room, in_the_conversation) in [(t.room, true), (three, false)] {
        let other = t.say(&t.jieun, room, "회의 자료 여기 모아요").await;
        let gone = t.say(&t.jieun, room, "이건 지울게요").await;
        let path = format!("/messages/{gone}");
        w.call(&t.jieun.jwt, Method::DELETE, &path, None).await;
        let asked = t.say(&t.minsu, room, "@코메토 이거 봐 줘").await;
        assert_eq!(t.woken_by(asked).await, ["코메토 mention"]);
        let lease = w.claim().await;
        for (root, posts) in [
            (Some(asked), true),
            (None, in_the_conversation),
            (Some(other), false),
            (Some(gone), false),
        ] {
            let body = format!("그리고 있어요 {}", Uuid::new_v4());
            let mut arguments = json!({"channelId": room, "clientMsgId": Uuid::new_v4(), "body": body, "leaseHandle": lease});
            if let Some(root) = root {
                arguments["rootId"] = json!(root);
            }
            let answer = w.try_tool("oort_message_post", arguments).await;
            let stands: Vec<Option<Uuid>> = sqlx::query_scalar(
                "SELECT root_id FROM message WHERE channel_id = $1 AND body = $2",
            )
            .bind(room)
            .bind(&body)
            .fetch_all(&w.su)
            .await
            .expect("what was posted");
            let place = (!in_the_conversation).then_some(asked);
            let expected = if posts { vec![place] } else { vec![] };
            assert_eq!(stands, expected, "{root:?} of {asked}: {answer}");
        }
        // A message that is gone is no place, for whoever learned what.
        let gone = |gone: &str| {
            format!("UPDATE message SET state = '{gone}', deleted_at = CASE WHEN '{gone}' = 'deleted' THEN now() END WHERE id = '{asked}'")
        };
        t.sql(&gone("deleted")).await;
        let before = t.lines(room).await;
        let arguments = json!({"channelId": room, "clientMsgId": Uuid::new_v4(), "body": "그리고", "leaseHandle": lease, "rootId": asked});
        w.try_tool("oort_message_post", arguments).await;
        assert_eq!(t.lines(room).await, before);
        t.sql(&gone("sent")).await;
        assert_eq!(
            t.stands_in(w.finish(&lease).await).await,
            (!in_the_conversation).then_some(asked)
        );
    }
}
