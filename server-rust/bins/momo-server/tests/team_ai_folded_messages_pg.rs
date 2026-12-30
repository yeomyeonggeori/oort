//! ADR-0245 CQ8 (#8097) — what a person adds while the team AI's turn still waits reaches its model.
//!
//! End to end: the real router on a `momo_app` (NOBYPASSRLS) pool, one real worker on `momo_worker`, and
//! the worker's own guarded provider calling a model that is a loopback HTTP server
//! (`common/team_ai_world.rs`). What a test asserts is what that server was **sent**.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `two_messages_in_a_dm_reach_the_model_in_one_request` (CQ-A 20) | two bubbles, one turn, one request that holds both in order | the fold stops naming the message, or the worker reads the trigger alone |
//! | `two_replies_in_a_thread_reach_the_model_in_one_request` (CQ-A 20) | the same in a thread the team AI opened | the thread fold stops naming the message |
//! | `a_message_that_was_refused_joins_no_turn` (#8175, ADR-0241 D6) | two people who may not write to each other, and a turn of the team AI that waits: what is said after is refused and is not in it | the fold is asked before the message is written, or for a message that was not |
//! | `another_persons_reply_is_a_turn_of_its_own` (CQ-A 20) | A, B, A in one thread: B gets a turn, A's second joins A's first | the "same person" condition is dropped |
//! | `a_line_to_a_colleague_is_in_no_request_of_the_work` (CQ-A 30) | a two-step work, a line to a colleague in its thread: no request of the work holds it — in a thread the team AI opened it still wakes a turn of its own (ADR-0162 W1) | the worker reads the conversation instead of the listed ids |
//! | `a_line_that_calls_somebody_else_is_in_no_request_while_mine_waits` (CQ-A 30) | the line names a teammate, a colleague outside the room or gone from it, a suspended agent, by handle, name, id or 「@민수님」: no turn, no request, and the requests around it are one | the names are read from the room, exactly, or of people alone; or the line gets a turn |
//! | `a_teammates_line_to_somebody_else_starts_nothing_while_my_request_waits` | the same for another person's line, as before the fold asked who wrote it | only the writer's own waiting turn is looked for |
//! | `a_reply_that_quotes_somebody_else_is_a_turn_of_its_own` | a quote of a teammate, an agent or somebody gone is not mixed in and not lost; a quote of the team AI or of oneself is folded | the quoted author is not asked for |
//! | `a_line_that_calls_the_team_ai_as_well_is_answered` | 「@oort-helper야 @서연에게 …」 has a turn of its own while mine waits | a line that names a colleague is dropped whomever else it calls |
//! | `a_request_joins_no_turn_that_began_as_a_line_to_somebody_else` | the waiting turn's own message is asked the same, and one that takes nothing in hides no other | the trigger is not asked, or only the newest turn is looked at |
//! | `a_colleagues_name_in_a_dm_is_a_word_of_the_request` | in a 1:1 there is nobody else to speak to: a message naming a colleague is folded | an `@` in the words makes it something else than a line of the 1:1 |
//! | `a_folded_message_that_was_deleted_is_in_no_request` | fold, delete, run: its words are gone | the bundle stops asking for live rows |
//! | `only_what_the_requester_typed_here_is_read_from_the_list` | a server-written line, another person's message, another conversation's message on the list are not read | one of the bundle's row conditions is dropped |
//! | `every_step_of_a_long_work_reads_the_folded_message` | the list rides the next step's job | `step_job_payload` stops carrying it |
//! | `a_delegated_request_may_use_the_words_of_a_folded_message` | the Hermes sentence is grounded in the whole bundle | the delegation door reads the trigger alone |
//! | `a_turn_waiting_to_be_tried_again_takes_no_new_message` | a retry-waiting job and a `finish_only` job are left alone | the finder's state conditions are dropped |
//! | `another_thread_is_another_turn` | the same person in another thread, or in their DM: a turn each | the finder stops asking for the place |
//! | `no_message_joins_a_turn_whose_request_is_gone` | the calling message was deleted, or the server wrote it: that turn ends without an answer, so a new message gets its own | the finder stops asking for a live, typed trigger |
//! | `a_request_to_make_a_picture_is_never_folded` | a 「만들기」 message joins no turn, and no message joins its turn | either half of that check is dropped |
//! | `a_message_that_would_be_cut_gets_a_turn_of_its_own` | nothing folded is cut by the turn's budget | the fit check is dropped |
//! | `a_folded_messages_files_are_listed` | the pictures and files of every message in the bundle are named | the bundle names the trigger's files alone |
//! | `another_agents_job_carries_no_list` | every other agent's job keeps the shape it had | the list is written for every agent |
//!
//! Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo PGHOST=127.0.0.1 PGPORT=<port> \
//!   PGUSER=momo PGPASSWORD=momo PGDATABASE=momo \
//!   cargo test -p momo-server --test team_ai_folded_messages_pg -- --ignored --test-threads=1
//! ```

mod common;
#[path = "common/team_ai_world.rs"]
mod team_ai_world;

use momo_db::sqlx;
use serde_json::{json, Value};
use team_ai_world::{
    open_dm, seed_agent, seed_channel, seed_person, sent_anywhere, user_turn, world, Reply,
};
use uuid::Uuid;

const TURN_CHARS: usize = 1_500;

/// What each request asks. In a 1:1 the lines before the request stand under it as data (ADR-0201 CV2): what was asked in
/// another turn is there too, and is not asked again.
fn asked(turns: &[String]) -> Vec<&str> {
    let under = "\n\n[데이터 — 앞줄.";
    let request = turns.iter().map(|turn| turn.split(under).next());
    request.flatten().collect()
}

// ---------------------------------------------------------------------------
// CQ-A 20: two messages, one answer
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn two_messages_in_a_dm_reach_the_model_in_one_request() {
    let w = world().await;
    let first = w.say(&w.me, w.dm, None, "지난주 회의록을 정리해 줘").await;
    let second = w.say(&w.me, w.dm, None, "표로 만들어 줘").await;
    assert_eq!(w.triggers().await, vec![first], "two bubbles, one turn");
    let folded = w.folded().await;
    w.drain().await;

    let turns = w.model.turns();
    assert_eq!(turns.len(), 1, "one request: {turns:?}");
    assert!(
        turns[0].contains("표로 만들어 줘"),
        "the second message reached the model: {:?}",
        turns[0]
    );
    assert_eq!(turns[0], "지난주 회의록을 정리해 줘\n\n표로 만들어 줘");
    assert_eq!(folded, vec![vec![second]], "the job names what it took in");
    assert_eq!(w.audits("agent.dm.coalesced", second).await, 1);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn two_replies_in_a_thread_reach_the_model_in_one_request() {
    let w = world().await;
    let root = w
        .written(w.helper, w.channel, None, "배포가 끝났어요")
        .await;
    let first = w.say(&w.me, w.channel, Some(root), "로그도 봐 줘").await;
    let second = w.say(&w.me, w.channel, Some(root), "어제 것만").await;
    let third = w.say(&w.me, w.channel, Some(root), "세 줄로").await;
    assert_eq!(w.triggers().await, vec![first], "three replies, one turn");
    let folded = w.folded().await;
    w.drain().await;

    let turns = w.model.turns();
    assert_eq!(turns.len(), 1, "one request: {turns:?}");
    assert_eq!(turns[0], "로그도 봐 줘\n\n어제 것만\n\n세 줄로");
    assert_eq!(folded, vec![vec![second, third]]);
    assert_eq!(w.audits("agent.thread_wake.coalesced", second).await, 1);
    assert_eq!(w.audits("agent.thread_wake.coalesced", third).await, 1);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_message_that_was_refused_joins_no_turn() {
    let w = world().await;
    // The three of them in a group conversation, where everybody said yes to the team AI.
    let (ws, me, mate, helper) = (w.workspace, w.me.id, w.mate.id, w.helper);
    let room = seed_channel(&w.su, ws, &[me, mate, helper]).await;
    let opener = w.written(helper, room, None, "정리해 둘까요?").await;
    sqlx::raw_sql(&format!(
        "UPDATE channel SET kind = 'dm', name = NULL, browse_listed = false, dm_key = 'group:{room}' WHERE id = '{room}'; \
         INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                         required_human_ids, expires_at, admitted_at, admitted_after_seq) \
         VALUES ('{ws}', '{room}', '{helper}', '{me}', '{opener}', ARRAY['{mate}']::uuid[], now() + interval '1 day', now(), 0)"
    ))
    .execute(&w.su)
    .await
    .expect("a group");
    let first = w.say(&w.me, room, Some(opener), "지난주 것부터").await;
    let second = w.say(&w.me, room, Some(opener), "표로").await;
    assert_eq!(w.triggers().await, vec![first]);
    assert_eq!(w.folded().await, vec![vec![second]]);

    sqlx::raw_sql(&format!(
        "SELECT set_config('app.workspace_id', '{ws}', true); \
         INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ('{ws}', '{mate}', '{me}')"
    ))
    .execute(&w.su)
    .await
    .expect("block");
    let refused = w
        .http
        .post(format!(
            "{}/v1/workspaces/{ws}/channels/{room}/messages",
            w.base
        ))
        .bearer_auth(&w.me.jwt)
        .json(&json!({"clientMsgId": Uuid::new_v4(), "body": "이 말도 넣어 줘", "rootId": opener}))
        .send()
        .await
        .expect("an answer");
    assert_eq!(refused.status().as_u16(), 409);
    let refused: Value = refused.json().await.expect("a body");
    assert_eq!(refused["error"]["code"], json!("dm_unavailable"));
    assert_eq!(w.triggers().await, vec![first]);
    assert_eq!(w.folded().await, vec![vec![second]]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn another_persons_reply_is_a_turn_of_its_own() {
    let w = world().await;
    let root = w
        .written(w.helper, w.channel, None, "무엇을 도와드릴까요?")
        .await;
    let mine = w
        .say(&w.me, w.channel, Some(root), "제 휴가를 알려 줘")
        .await;
    let theirs = w
        .say(&w.mate, w.channel, Some(root), "저는 회의실이요")
        .await;
    let mine_too = w.say(&w.me, w.channel, Some(root), "이번 달 것만").await;
    assert_eq!(
        w.triggers().await,
        vec![mine, theirs],
        "each person has a turn"
    );
    assert_eq!(w.folded().await, vec![vec![mine_too], vec![]]);
    w.drain().await;

    let mut turns = w.model.turns();
    turns.sort();
    assert_eq!(
        turns,
        vec![
            "저는 회의실이요".to_string(),
            "제 휴가를 알려 줘\n\n이번 달 것만".to_string(),
        ],
        "nobody's words are in another person's request"
    );
}

// ---------------------------------------------------------------------------
// CQ-A 30: what was not said to the team AI
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_to_a_colleague_is_in_no_request_of_the_work() {
    for in_a_thread_of_the_team_ai in [false, true] {
        let w = world().await;
        w.model.script([
            Reply::Call(
                "task_continue",
                json!({"plan": ["자료를 모은다"], "note": "첫 단계를 마쳤다"}),
            ),
            Reply::Say("다 했어요."),
        ]);
        let opened = match in_a_thread_of_the_team_ai {
            true => Some(
                w.written(w.helper, w.channel, None, "지난번 정리예요")
                    .await,
            ),
            false => None,
        };
        let call = w
            .say(
                &w.me,
                w.channel,
                opened,
                "@oort-helper 전시 자료를 조사해 줘",
            )
            .await;
        assert_eq!(w.worker.drain_once().await.expect("first turn").claimed, 1);
        let line = w
            .say(
                &w.me,
                w.channel,
                Some(opened.unwrap_or(call)),
                &format!("@{} 급여표는 따로 보낼게요", w.mate.handle),
            )
            .await;
        // In a thread the team AI opened, a reply wakes it once the turn before has begun, whoever the
        // reply names (ADR-0162 W1 · W2). That turn is its own: the work never reads the line.
        assert_eq!(
            w.triggers().await.contains(&line),
            in_a_thread_of_the_team_ai
        );
        w.drain().await;

        let requests = w.model.requests();
        let (work, others): (Vec<Value>, Vec<Value>) = requests
            .into_iter()
            .partition(|r| user_turn(r).contains("전시 자료를 조사해 줘"));
        assert_eq!(work.len(), 2, "the work took two steps");
        assert_eq!(others.len(), usize::from(in_a_thread_of_the_team_ai));
        assert!(
            !sent_anywhere(&work, "급여표"),
            "a line to a colleague was sent with the work"
        );
    }
}

/// The teammate, a colleague who is in the workspace and not in this room, one who left it, and an agent
/// that is suspended: whoever the line names, and however it spells the name, it was not said to the team AI.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_that_calls_somebody_else_is_in_no_request_while_mine_waits() {
    let w = world().await;
    let away = seed_person(&w.su, w.workspace, "서연", "member").await;
    let left = seed_person(&w.su, w.workspace, "하준", "member").await;
    let atlas = seed_agent(&w.su, w.workspace, "atlas", w.me.id).await;
    sqlx::query(
        "INSERT INTO membership(workspace_id, channel_id, member_id, left_at) \
         VALUES($1,$2,$3,now()), ($1,$2,$4,NULL)",
    )
    .bind(w.workspace)
    .bind(w.channel)
    .bind(left.id)
    .bind(atlas)
    .execute(&w.su)
    .await
    .expect("one left the room, one is in it");
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(atlas)
        .execute(&w.su)
        .await
        .expect("suspend the agent");
    let mut threads = Vec::new();
    for (nth, name) in [
        format!("@{}", w.mate.handle),
        "@민수님".to_string(),
        format!("@{}", away.handle),
        "@서연".to_string(),
        "@서연님께는".to_string(),
        format!("<@{}>", away.id),
        format!("@{}", left.handle),
        "@atlas".to_string(),
    ]
    .into_iter()
    .enumerate()
    {
        let root = w
            .written(w.helper, w.channel, None, "초안을 올렸어요")
            .await;
        let ask = format!("세 줄로 줄여 줘 {nth}");
        let first = w.say(&w.me, w.channel, Some(root), &ask).await;
        let line = format!("{name} 급여표는 따로 보낼게요");
        let aside = w.say(&w.me, w.channel, Some(root), &line).await;
        let second = w.say(&w.me, w.channel, Some(root), "말투도 바꿔 줘").await;
        threads.push((name, ask, first, aside, second));
    }
    let (triggers, folded) = (w.triggers().await, w.folded().await);
    w.drain().await;

    let requests = w.model.requests();
    assert!(
        !sent_anywhere(&requests, "급여표"),
        "a line to somebody else was sent: {:?}",
        w.model.turns()
    );
    let turns = w.model.turns();
    assert_eq!(turns.len(), threads.len(), "one answer a thread: {turns:?}");
    for (nth, (name, ask, first, aside, second)) in threads.iter().enumerate() {
        assert_eq!(triggers[nth], *first, "{name}: one turn");
        assert_eq!(folded[nth], vec![*second], "{name}: the requests are one");
        assert!(
            turns.contains(&format!("{ask}\n\n말투도 바꿔 줘")),
            "{name}"
        );
        // It says why no turn began, and not that its words are in somebody's request.
        assert_eq!(w.audits("agent.thread_wake.skipped", *aside).await, 1);
        assert_eq!(w.audits("agent.thread_wake.coalesced", *aside).await, 0);
    }
    assert_eq!(triggers.len(), threads.len());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_teammates_line_to_somebody_else_starts_nothing_while_my_request_waits() {
    let w = world().await;
    let root = w
        .written(w.helper, w.channel, None, "초안을 올렸어요")
        .await;
    let first = w.say(&w.me, w.channel, Some(root), "세 줄로 줄여 줘").await;
    w.say(&w.mate, w.channel, Some(root), "@지은 급여표는 받았어요")
        .await;
    assert_eq!(w.triggers().await, vec![first], "nobody asked for more");
    w.drain().await;
    assert_eq!(w.model.turns(), vec!["세 줄로 줄여 줘"]);
}

/// A quote says whose words it is about, not whom it is said to: it is mixed into nothing and it is not lost.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_reply_that_quotes_somebody_else_is_a_turn_of_its_own() {
    let w = world().await;
    let atlas = seed_agent(&w.su, w.workspace, "atlas", w.me.id).await;
    let away = seed_person(&w.su, w.workspace, "서연", "member").await;
    for (whose, author, alone) in [
        ("a teammate's", w.mate.id, true),
        ("another agent's", atlas, true),
        ("a colleague's who is no longer here", away.id, true),
        ("the team AI's own", w.helper, false),
        ("mine", w.me.id, false),
    ] {
        let root = w
            .written(w.helper, w.channel, None, "초안을 올렸어요")
            .await;
        let quoted = w
            .written(author, w.channel, Some(root), "표를 올렸어요")
            .await;
        let before = w.triggers().await.len();
        let ask = w.say(&w.me, w.channel, Some(root), "세 줄로 줄여 줘").await;
        let quote = w
            .post(
                &w.me,
                w.channel,
                json!({"clientMsgId": Uuid::new_v4(), "body": "숫자 하나만 고쳐 줘요",
                       "rootId": root, "replyToId": quoted}),
            )
            .await;
        // Nothing joins the turn of the quote either.
        let next = w.say(&w.me, w.channel, Some(root), "말투도 바꿔 줘").await;
        let made = w.triggers().await.split_off(before);
        let folded = w.folded().await.split_off(before);
        if alone {
            assert_eq!(made, vec![ask, quote], "{whose}");
            assert_eq!(folded, vec![vec![next], vec![]], "{whose}");
        } else {
            assert_eq!(made, vec![ask], "{whose}");
            assert_eq!(folded, vec![vec![quote, next]], "{whose}");
        }
    }
}

/// 「@oort-helper야」 is not a mention the server routes, and it is a call all the same: what names the team AI
/// and a colleague was said to the team AI too, and is not dropped.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_line_that_calls_the_team_ai_as_well_is_answered() {
    let w = world().await;
    seed_person(&w.su, w.workspace, "서연", "member").await;
    let root = w
        .written(w.helper, w.channel, None, "초안을 올렸어요")
        .await;
    let ask = w.say(&w.me, w.channel, Some(root), "세 줄로 줄여 줘").await;
    let words = "@oort-helper야 @서연에게 보낼 안내도 써 줘";
    let both = w.say(&w.me, w.channel, Some(root), words).await;
    // Called alone, that way, it is any other line of the request.
    let next = w
        .say(
            &w.me,
            w.channel,
            Some(root),
            "@oort-helper야 말투도 바꿔 줘",
        )
        .await;
    assert_eq!(w.triggers().await, vec![ask, both]);
    assert_eq!(w.folded().await, vec![vec![next], vec![]]);
    w.drain().await;
    assert!(w.model.turns().contains(&words.to_string()));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_request_joins_no_turn_that_began_as_a_line_to_somebody_else() {
    let w = world().await;
    seed_person(&w.su, w.workspace, "서연", "member").await;
    let root = w
        .written(w.helper, w.channel, None, "초안을 올렸어요")
        .await;
    let aside = w
        .say(&w.me, w.channel, Some(root), "@서연 급여표는 따로 보낼게요")
        .await;
    let ask = w.say(&w.me, w.channel, Some(root), "세 줄로 줄여 줘").await;
    // A call of the team AI that names a colleague as well stands between the request and its next line.
    let called = w
        .say(
            &w.me,
            w.channel,
            Some(root),
            "@oort-helper @서연 에게 보낼 안내도 써 줘",
        )
        .await;
    let next = w.say(&w.me, w.channel, Some(root), "말투도 바꿔 줘").await;
    assert_eq!(w.triggers().await, vec![aside, ask, called]);
    assert_eq!(w.folded().await, vec![vec![], vec![next], vec![]]);
    w.drain().await;
    let turns = w.model.turns();
    assert!(
        turns.contains(&"세 줄로 줄여 줘\n\n말투도 바꿔 줘".to_string()),
        "{turns:?}"
    );
    for turn in turns.iter().filter(|turn| turn.contains("급여표")) {
        assert!(!turn.contains("세 줄로") && !turn.contains("말투도"));
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_colleagues_name_in_a_dm_is_a_word_of_the_request() {
    let w = world().await;
    let first = w.say(&w.me, w.dm, None, "안내 문구를 써 줘").await;
    let named = format!("@{} 에게 보낼 거야", w.mate.handle);
    let second = w.say(&w.me, w.dm, None, &named).await;
    assert_eq!(w.triggers().await, vec![first]);
    assert_eq!(w.folded().await, vec![vec![second]]);
    w.drain().await;
    assert_eq!(
        w.model.turns(),
        vec![format!("안내 문구를 써 줘\n\n{named}")]
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_folded_message_that_was_deleted_is_in_no_request() {
    let w = world().await;
    w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    let kept = w.say(&w.me, w.dm, None, "짧게 써 줘").await;
    let gone = w.say(&w.me, w.dm, None, "급여표도 같이 봐 줘").await;
    assert_eq!(w.folded().await, vec![vec![kept, gone]]);
    w.delete(&w.me, gone).await;
    w.drain().await;

    assert_eq!(w.model.turns(), vec!["회의록을 정리해 줘\n\n짧게 써 줘"]);
    assert!(!sent_anywhere(&w.model.requests(), "급여표"));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn only_what_the_requester_typed_here_is_read_from_the_list() {
    let w = world().await;
    w.say(&w.me, w.dm, None, "오늘 일정을 알려 줘").await;
    let typed = w.written(w.me.id, w.dm, None, "오후 것만").await;
    // Lines no fold ever names, put on the list by hand: the reader is the second fence.
    let template = w.written(w.me.id, w.dm, None, "서버가대신쓴글").await;
    sqlx::query("UPDATE message SET sent_via = 'server_template' WHERE id = $1")
        .bind(template)
        .execute(&w.su)
        .await
        .expect("mark a server-written line");
    let helpers = w.written(w.helper, w.dm, None, "도우미가쓴글").await;
    let theirs = w.written(w.mate.id, w.channel, None, "동료가쓴글").await;
    let elsewhere = w.written(w.me.id, w.channel, None, "다른방에쓴글").await;
    w.rewrite_jobs(
        "jsonb_set(payload, '{folded_message_ids}', $3, true)",
        json!([template, helpers, theirs, elsewhere, typed]),
    )
    .await;
    w.drain().await;

    assert_eq!(w.model.turns(), vec!["오늘 일정을 알려 줘\n\n오후 것만"]);
    let requests = w.model.requests();
    for words in [
        "서버가대신쓴글",
        "도우미가쓴글",
        "동료가쓴글",
        "다른방에쓴글",
    ] {
        assert!(!sent_anywhere(&requests, words), "{words} was sent");
    }
}

// ---------------------------------------------------------------------------
// the work and the delegation read the same bundle
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn every_step_of_a_long_work_reads_the_folded_message() {
    let w = world().await;
    let next = || {
        Reply::Call(
            "task_continue",
            json!({"plan": ["다음 자료"], "note": "여기까지 봤다"}),
        )
    };
    w.model.script([next(), next(), Reply::Say("다 했어요.")]);
    w.say(&w.me, w.dm, None, "전시 자료를 조사해 줘").await;
    let second = w.say(&w.me, w.dm, None, "무료인 곳만").await;
    for _ in 0..2 {
        assert_eq!(w.worker.drain_once().await.expect("a step").claimed, 1);
        assert_eq!(
            w.folded().await,
            vec![vec![second]],
            "the next job carries it"
        );
    }
    w.drain().await;

    let turns = w.model.turns();
    assert_eq!(turns.len(), 3, "three steps");
    for turn in &turns {
        assert!(
            turn.starts_with("전시 자료를 조사해 줘\n\n무료인 곳만"),
            "{turn}"
        );
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_delegated_request_may_use_the_words_of_a_folded_message() {
    let w = world().await;
    let hermes = seed_agent(&w.su, w.workspace, "Hermes", w.me.id).await;
    sqlx::query(
        "INSERT INTO agent_provider_pin(agent_member_id, workspace_id, kind, pinned_by) \
         VALUES($1,$2,'operator_env',$3)",
    )
    .bind(hermes)
    .bind(w.workspace)
    .bind(w.me.id)
    .execute(&w.su)
    .await
    .expect("pin Hermes to the operator's link");
    // 민수 is a member's name. Only a person who typed it may have it passed on, and it is in the second message.
    let sentence = "민수가 말한 전시의 일정을 찾아 줘";
    w.model.script([
        Reply::Call(
            "ask_hermes",
            json!({"kind": "web_search", "request": sentence}),
        ),
        Reply::Say("찾아 왔어요."),
    ]);
    w.hermes.script([Reply::Say("일정은 1월 3일이에요.")]);
    w.say(&w.me, w.dm, None, "전시의 일정을 찾아 줘").await;
    w.say(&w.me, w.dm, None, "민수가 말한 그 전시야").await;
    w.drain().await;

    let asked = w.hermes.requests();
    assert_eq!(
        asked.len(),
        1,
        "Hermes was asked once: {:?}",
        w.model.turns()
    );
    assert!(sent_anywhere(&asked, sentence), "{asked:?}");
    let requests = w.model.requests();
    assert_eq!(requests.len(), 2, "the call and the write-up");
    assert!(
        requests
            .iter()
            .all(|r| r.to_string().contains("민수가 말한 그 전시야")),
        "the write-up reads the bundle too: {requests:?}"
    );
}

// ---------------------------------------------------------------------------
// where nothing is folded
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_turn_waiting_to_be_tried_again_takes_no_new_message() {
    // (a) A real failure: the first read of the turn is refused, and the job goes back to wait.
    let w = world().await;
    let first = w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    let grant = |verb: &'static str| {
        let su = w.su.clone();
        async move {
            let preposition = if verb == "GRANT" { "TO" } else { "FROM" };
            sqlx::query(&format!(
                "{verb} SELECT ON usage_ledger {preposition} momo_worker"
            ))
            .execute(&su)
            .await
            .expect("move one privilege");
        }
    };
    grant("REVOKE").await;
    let failed = w.worker.drain_once().await;
    grant("GRANT").await;
    assert_eq!(failed.expect("drain").claimed, 1);
    assert!(w.model.requests().is_empty(), "the model was not reached");
    let second = w.say(&w.me, w.dm, None, "표로 만들어 줘").await;
    assert_eq!(w.triggers().await, vec![first, second], "a turn of its own");
    assert_eq!(w.folded().await, vec![Vec::<Uuid>::new(), vec![]]);
    sqlx::query("UPDATE outbox SET available_at = now() WHERE workspace_id = $1")
        .bind(w.workspace)
        .execute(&w.su)
        .await
        .expect("the wait is over");
    w.drain().await;
    let mut turns = w.model.turns();
    turns.sort();
    assert_eq!(
        asked(&turns),
        vec!["표로 만들어 줘", "회의록을 정리해 줘"],
        "nothing is lost"
    );

    // (b) A job that only has an ending left to write.
    let w = world().await;
    let first = w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    w.rewrite_jobs("payload || $3", json!({"finish_only": true}))
        .await;
    let second = w.say(&w.me, w.dm, None, "표로 만들어 줘").await;
    assert_eq!(w.triggers().await, vec![first, second], "a turn of its own");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn another_thread_is_another_turn() {
    let w = world().await;
    let one = w.written(w.helper, w.channel, None, "첫 스레드").await;
    let two = w.written(w.helper, w.channel, None, "둘째 스레드").await;
    let a = w.say(&w.me, w.channel, Some(one), "이건 어때요").await;
    let b = w.say(&w.me, w.channel, Some(two), "저건 어때요").await;
    let c = w.say(&w.me, w.dm, None, "따로 물을게요").await;
    assert_eq!(w.triggers().await, vec![a, b, c]);
    assert_eq!(w.folded().await, vec![Vec::<Uuid>::new(), vec![], vec![]]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn no_message_joins_a_turn_whose_request_is_gone() {
    let w = world().await;
    let gone = w.say(&w.me, w.dm, None, "잘못 보낸 글").await;
    w.delete(&w.me, gone).await;
    let next = w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    assert_eq!(w.triggers().await, vec![gone, next], "a turn of its own");
    w.drain().await;
    assert_eq!(
        w.model.turns(),
        vec!["회의록을 정리해 줘"],
        "and it is answered"
    );

    let w = world().await;
    let template = w.say(&w.me, w.dm, None, "서버가 대신 쓴 글").await;
    sqlx::query("UPDATE message SET sent_via = 'server_template' WHERE id = $1")
        .bind(template)
        .execute(&w.su)
        .await
        .expect("mark a server-written line");
    let next = w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    assert_eq!(
        w.triggers().await,
        vec![template, next],
        "a turn of its own"
    );
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_request_to_make_a_picture_is_never_folded() {
    let w = world().await;
    let first = w.say(&w.me, w.dm, None, "회의록을 정리해 줘").await;
    let make = w
        .post(
            &w.me,
            w.dm,
            json!({"clientMsgId": Uuid::new_v4(), "body": "고양이 그림", "expressionMake": true}),
        )
        .await;
    assert_eq!(w.triggers().await, vec![first, make], "it joins no turn");
    let after = w.say(&w.me, w.dm, None, "표로 만들어 줘").await;
    assert_eq!(
        w.triggers().await,
        vec![first, make, after],
        "and takes none in"
    );
    assert_eq!(w.folded().await, vec![Vec::<Uuid>::new(), vec![], vec![]]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_message_that_would_be_cut_gets_a_turn_of_its_own() {
    let w = world().await;
    let long = "가".repeat(1_000);
    // Two characters of the turn's budget are the break between the two messages.
    let fits = "나".repeat(TURN_CHARS - 1_000 - 2);
    let first = w.say(&w.me, w.dm, None, &long).await;
    let second = w.say(&w.me, w.dm, None, &fits).await;
    let third = w.say(&w.me, w.dm, None, "끝에 붙인 한마디").await;
    assert_eq!(w.triggers().await, vec![first, third]);
    assert_eq!(w.folded().await, vec![vec![second], vec![]]);
    w.drain().await;
    let turns = w.model.turns();
    assert_eq!(turns[0], format!("{long}\n\n{fits}"), "whole");
    assert_eq!(asked(&turns)[1], "끝에 붙인 한마디");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_folded_messages_files_are_listed() {
    let w = world().await;
    let one = w.seed_file(w.dm, "image/png").await;
    let other = w.seed_file(w.dm, "image/png").await;
    let paper = w.seed_file(w.dm, "application/pdf").await;
    w.say_with_files(w.dm, "이 사진을 봐 줘", &[one]).await;
    let second = w
        .say_with_files(w.dm, "이 사진과 문서도", &[other, paper])
        .await;
    assert_eq!(w.folded().await, vec![vec![second]]);
    w.drain().await;
    let turn = w.model.turns().remove(0);
    let lists: Vec<&str> = turn.split("\n[데이터: ").collect();
    assert_eq!(lists.len(), 3, "the words, the pictures, the files: {turn}");
    for id in [one, other] {
        assert!(lists[1].contains(&id.to_string()), "picture {id}: {turn}");
    }
    assert!(
        lists[2].contains(&paper.to_string()),
        "file {paper}: {turn}"
    );

    // More files than one turn can name: the next message has a turn of its own, and its file is there.
    let w = world().await;
    let mut many = Vec::new();
    for _ in 0..8 {
        many.push(w.seed_file(w.dm, "application/pdf").await);
    }
    let ninth = w.seed_file(w.dm, "application/pdf").await;
    let first = w.say_with_files(w.dm, "여덟 개를 봐 줘", &many).await;
    let second = w.say_with_files(w.dm, "하나 더", &[ninth]).await;
    assert_eq!(w.triggers().await, vec![first, second]);
    w.drain().await;
    assert!(sent_anywhere(&w.model.requests(), &ninth.to_string()));
}

// ---------------------------------------------------------------------------
// everybody else
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn another_agents_job_carries_no_list() {
    let w = world().await;
    let agent = seed_agent(&w.su, w.workspace, "atlas", w.me.id).await;
    let dm = open_dm(&w.http, &w.base, w.workspace, &w.me, agent).await;
    let first = w.say(&w.me, dm, None, "ㅎㅇ").await;
    let before = w.waiting_jobs(agent).await;
    w.say(&w.me, dm, None, "반가").await;
    let after = w.waiting_jobs(agent).await;
    assert_eq!(w.triggers_of(agent).await, vec![first], "still one turn");
    assert_eq!((before.len(), after.len()), (1, 1));
    let keys = |payload: &Value| -> Vec<String> {
        payload
            .as_object()
            .expect("payload")
            .keys()
            .cloned()
            .collect()
    };
    assert_eq!(keys(&before[0]), keys(&after[0]), "no key was added");
    assert!(after[0]["recent_messages"].to_string().contains("반가"));
}
