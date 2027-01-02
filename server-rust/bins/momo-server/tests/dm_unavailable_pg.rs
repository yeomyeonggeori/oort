//! ADR-0241 D6 (#8175) — the door of a 1:1. While two people may not write to each other, nothing new lands in a room that has
//! nobody else in it, whichever way it comes, and every refusal is the same.
//!
//! | test | goes red when |
//! |---|---|
//! | every_door_in_the_list_is_shut_and_says_the_same | a way to say something new does not ask `dm_unavailable`, or answers one side otherwise |
//! | an_agents_ways_in_are_shut_too | what an agent writes, grows or reacts is let through because no person wrote it |
//! | what_a_person_asks_of_an_agent_is_something_new | a request to an agent, a sentence or a picture on its card, or an approved pin gets in; or the card cannot be pressed |
//! | what_says_nothing_new_goes_on | reading, taking back, unpinning, calling off or leaving is refused as well |
//! | the_card_of_a_link_that_was_sent_still_comes | the card of a link in a line from before is refused |
//! | a_seat_that_was_asked_for_can_be_turned_down | saying no to an agent's seat is refused |
//! | the_ways_of_a_channel_do_not_lead_here | a route of channels starts to work on a 1:1 |
//! | who_may_say_something_new | a row of the table of D6 changes: who counts as seated, whose owner is looked at, who left, who is suspended; or `canSend` is not what a send is told |
//! | only_who_sits_there_is_told_beforehand | `canSend` goes to somebody who does not sit there, or out of the app, or another word of that answer changes |
//! | a_room_whose_other_side_left_takes_lines_of_the_server_only | the departed 1:1 is excused for nobody, or the suspended one is excused too |
//! | no_kind_of_line_gets_in | a message is let through because of its type |
//! | what_was_sent_before_is_given_back_when_it_is_sent_again | a retry is judged like something new |
//! | an_answer_that_was_growing_stops_and_can_be_closed | the closing slice of an answer is refused, or lets words in |
//! | a_group_of_two_keeps_its_name | a group is renamed where nobody may write |
//! | a_running_huddle_is_not_cut | somebody inside cannot come back, or somebody outside gets in |
//! | a_new_conversation_is_not_made_and_an_old_one_opens | a new 1:1 is made, an old one does not open, or the order tells who is suspended |
//! | a_new_group_is_refused_last_and_counted | the refusal comes before the agents are proved, is not counted, or tells the two about each other |
//! | after_a_block_is_answered_* | the lock of the pair is not taken, is not held, or the rows are read before it is |
//! | what_is_said_while_somebody_leaves_the_workspace_is_said_once | a way in for a person fails, or says it twice, because somebody left at that moment |
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/expression_children.rs"]
mod expression_children;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use std::future::Future;
use std::time::Duration;

use dm_rooms::{assert_unavailable, blocking, id_at, line_of, Rig, CODE, TABLE};
use moderation_world::{exec, one, Person, Reply};
use momo_db::sqlx;
use momo_db::with_tenant_tx;
use momo_server::config::RateLimitConfig;
use momo_test_support::test_lock;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// A picture on a card is read by a child program of `momo-expressions`; `security_pack.sh` builds it first where this name stands.
fn require_expression_decoder() {
    if std::env::var_os("OORT_EXPRESSION_DECODER").is_some() {
        return;
    }
    let path = expression_children::ready("momo-expression-decoder");
    assert!(
        path.is_ok(),
        "build the decoder first: cargo build -p momo-expressions --bins ({path:?})"
    );
}

/// The ways in that the list names, by the test here that presses them. One that is written together with another is pressed
/// with it.
fn doors_held_by(test: &str) -> Vec<String> {
    let list: Value = serde_json::from_str(include_str!(
        "../../../crates/momo-messaging/dm-unavailable-write-entries.json"
    ))
    .expect("the list");
    let held = json!(format!("momo-server/dm_unavailable_pg#{test}"));
    let entries = list["entries"].as_array().expect("entries").iter();
    entries
        .filter(|entry| entry["test"] == held && entry["with"].is_null())
        .map(|entry| entry["id"].as_str().expect("an id").to_string())
        .collect()
}

// ---- the doors ---------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn every_door_in_the_list_is_shut_and_says_the_same() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let mut open_doors = Vec::new();
    let doors = doors_held_by("every_door_in_the_list_is_shut_and_says_the_same");
    assert!(doors.len() > 10, "the list is read: {doors:?}");
    for door in doors.iter().map(String::as_str) {
        // Control: with nothing between them it works, and something new is in the room or waits to be.
        let free = rig.pair().await;
        let thing = rig.prepare(door, &free).await;
        let before = (
            rig.seen_in(free.room).await,
            rig.waiting_in(free.room).await,
        );
        let done = rig.press(door, &free, thing).await;
        assert!((200..300).contains(&done.status), "{door}: {}", done.text);
        let after = (
            rig.seen_in(free.room).await,
            rig.waiting_in(free.room).await,
        );
        assert_ne!(before, after, "{door}: something came of it");

        let mut answers = Vec::new();
        for i_did_it in [true, false] {
            let p = rig.pair().await;
            let thing = rig.prepare(door, &p).await;
            let (by, whom) = if i_did_it {
                (p.me.id, p.them.id)
            } else {
                (p.them.id, p.me.id)
            };
            rig.block(by, whom).await;
            let (seen, waiting) = (rig.seen_in(p.room).await, rig.waiting_in(p.room).await);
            let refused = rig.press(door, &p, thing).await;
            // A line that was put aside ends with a reason the app already knows, also when it is sent early.
            let expected = match door {
                "schedule.fire" => "failed not_allowed",
                "schedule.send_now" => "not_allowed",
                _ => CODE,
            };
            if refused.status != 409 || refused.body["error"]["code"] != json!(expected) {
                open_doors.push(format!("{door}: {} {}", refused.status, refused.text));
                break;
            }
            if expected == CODE {
                assert_unavailable(&refused, door);
            }
            assert_eq!(rig.seen_in(p.room).await, seen, "{door}: nothing new");
            if !["schedule.fire", "schedule.send_now"].contains(&door) {
                assert_eq!(
                    rig.waiting_in(p.room).await,
                    waiting,
                    "{door}: nothing waits"
                );
            }
            answers.push(refused.text);
        }
        answers.dedup();
        assert!(
            answers.len() <= 1,
            "{door}: both sides hear the same: {answers:?}"
        );
    }
    assert!(
        open_doors.is_empty(),
        "these let something in: {open_doors:#?}"
    );
}

impl Rig {
    /// What the agent in `group` does there, and whether it was told that it was done.
    async fn agent_does(&self, door: &str, asked: Uuid, growing: Uuid) -> (bool, String) {
        let (w, ws) = (&self.w, self.w.ws);
        let (group, agent) = (w.group, w.script.id);
        let slice = |rev: i64, last: bool| json!({"body": format!("so far and {rev} more"), "stream": {"rev": rev, "final": last}});
        let mut new = json!({"clientMsgId": Uuid::new_v4(), "body": "an answer"});
        let line = format!("/messages/{growing}");
        let answer = match door {
            "agent.post" => {
                let path = format!("/channels/{group}/messages");
                self.call(&w.script.bearer, Method::POST, &path, Some(new))
                    .await
            }
            "agent.slice" => {
                self.call(
                    &w.script.bearer,
                    Method::PATCH,
                    &line,
                    Some(slice(1, false)),
                )
                .await
            }
            "agent.last_slice" => {
                self.call(&w.script.bearer, Method::PATCH, &line, Some(slice(2, true)))
                    .await
            }
            "agent.port_post" => {
                new["channelId"] = json!(group);
                let answer = w.try_tool("oort_message_post", new).await;
                return (
                    answer["result"]["isError"] == json!(false),
                    answer.to_string(),
                );
            }
            "agent.reaction" => {
                let done = with_tenant_tx(&w.app, ws, move |conn| {
                    Box::pin(async move {
                        momo_messaging::set_reaction_in_tx(
                            conn,
                            ws,
                            asked,
                            agent,
                            "+1",
                            momo_messaging::ReactionAction::Added,
                            &momo_db::stickers::StickerBlocks::default(),
                        )
                        .await
                    })
                })
                .await
                .expect("a reaction");
                return (done.is_ok(), format!("{done:?}"));
            }
            "agent.status_reaction" => {
                let run = Uuid::new_v4();
                exec(&w.su, &format!(
                    "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, status, idempotency_key) \
                     VALUES ('{run}', '{ws}', '{agent}', '{group}', '{asked}', 'running', 'door:{run}')"
                ))
                .await;
                self.eye(run, false).await;
                let eyes: i64 = one(&w.su, &format!("SELECT count(*) FROM reaction WHERE message_id = '{asked}' AND emoji <> '+1'")).await;
                return (eyes > 0, format!("{eyes} eyes"));
            }
            other => panic!("no way to press {other}"),
        };
        (
            (200..300).contains(&answer.status),
            format!("{} {}", answer.status, answer.text),
        )
    }

    /// What the server does with its eye when a run is taken, or is over.
    async fn eye(&self, run: Uuid, over: bool) {
        let ws = self.w.ws;
        with_tenant_tx(&self.w.app, ws, move |conn| {
            Box::pin(async move {
                use momo_messaging::status_reaction::{on_run_taken_in_tx, on_run_terminal_in_tx};
                match over {
                    false => on_run_taken_in_tx(conn, ws, run).await.map(|_| ()),
                    true => on_run_terminal_in_tx(conn, ws, run).await.map(|_| ()),
                }
            })
        })
        .await
        .expect("the eye of a run is never a reason to stop it");
    }

    async fn reactions_in(&self, room: Uuid) -> i64 {
        one(&self.w.su, &format!("SELECT count(*) FROM reaction r JOIN message m ON m.id = r.message_id WHERE m.channel_id = '{room}'")).await
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agents_ways_in_are_shut_too() {
    let _guard = test_lock().await;
    let mut open_doors = Vec::new();
    for shut in [false, true] {
        // `member`, `admin` and the connected agent sit in `group`; `script` is let in as well.
        let rig = Rig::new().await;
        let w = &rig.w;
        let asked = w.say(&w.member.jwt, w.group, None, "one more").await;
        rig.admit(w.group, w.script.id, asked, w.member.id, &[w.admin.id])
            .await;
        let growing = w.say(&w.script.bearer, w.group, None, "so far").await;
        exec(&w.su, &format!(
            "UPDATE message SET props = '{{\"momo.stream\": {{\"rev\": 0, \"streaming\": true}}}}' WHERE id = '{growing}'"
        ))
        .await;
        // It took a request before, and its eye is on it.
        let (took, asked_before) = (
            Uuid::new_v4(),
            w.say(&w.member.jwt, w.group, None, "and this").await,
        );
        let (ws, group, agent) = (w.ws, w.group, w.script.id);
        exec(&w.su, &format!(
            "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, trigger_message_id, status, idempotency_key) \
             VALUES ('{took}', '{ws}', '{agent}', '{group}', '{asked_before}', 'running', 'door:{took}')"
        ))
        .await;
        rig.eye(took, false).await;
        let on_it = format!("SELECT count(*) FROM reaction WHERE message_id = '{asked_before}'");
        assert_eq!(one::<i64>(&w.su, &on_it).await, 1);
        if shut {
            rig.block(w.admin.id, w.member.id).await;
        }
        exec(&w.su, &format!("UPDATE agent_run SET status = 'succeeded', finished_at = now() WHERE id = '{took}'")).await;
        rig.eye(took, true).await;
        // The eye goes. The check that would come instead is something new.
        assert_eq!(one::<i64>(&w.su, &on_it).await, i64::from(!shut));
        // The eye that goes is above. The last slice brings other words as well, so it is one like the others.
        let doors = doors_held_by("an_agents_ways_in_are_shut_too");
        assert!(doors.len() > 4, "the list is read: {doors:?}");
        let doors = doors
            .iter()
            .map(String::as_str)
            .filter(|door| *door != "agent.status_reaction_off")
            .chain(["agent.last_slice"]);
        for door in doors {
            let before = (rig.said_in(w.group).await, rig.reactions_in(w.group).await);
            let (done, answer) = rig.agent_does(door, asked, growing).await;
            let after = (rig.said_in(w.group).await, rig.reactions_in(w.group).await);
            if shut && (done || before != after) {
                open_doors.push(format!("{door}: {answer}"));
            } else if shut && ["agent.post", "agent.slice", "agent.last_slice"].contains(&door) {
                assert!(answer.contains(CODE), "{door}: {answer}");
            } else if !shut {
                assert!(done && before != after, "{door}: {answer}");
            }
        }
    }
    assert!(
        open_doors.is_empty(),
        "these let something in: {open_doors:#?}"
    );
}

/// What a person asks of an agent that sits with them, and what they write on its card, is read by whoever else sits there.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_a_person_asks_of_an_agent_is_something_new() {
    require_expression_decoder();
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    // `member`, `admin` and the connected agent sit in `group`.
    let w = &rig.w;
    let (ws, group, bot) = (w.ws, w.group, w.bot.id);
    let ask = |id: Uuid| {
        let body = json!({"agentMemberId": bot, "clientRunId": id,
                          "input": {"type": "work", "title": "please answer me", "brief": "please"}});
        let path = format!("/channels/{group}/agent-runs");
        async move { w.call(&w.member.jwt, Method::POST, &path, Some(body)).await }
    };
    let decide = |approval: Uuid, approve: bool, reason: Option<&str>| {
        let mut body = json!({"approval_id": approval, "approve": approve, "client_decision_id": Uuid::new_v4()});
        if let Some(reason) = reason {
            body["reason"] = json!(reason);
        }
        let path = format!("/approvals/{approval}/decision");
        async move { w.call(&w.admin.jwt, Method::POST, &path, Some(body)).await }
    };
    exec(&w.su, &format!(
        "UPDATE hosted_agent_connection SET approved_scopes = approved_scopes || 'workspace:propose'::text WHERE agent_member_id = '{bot}'; \
         UPDATE token SET scopes = scopes || 'workspace:propose'::text WHERE actor_member_id = '{bot}'; \
         UPDATE agent SET max_concurrent_runs = 5 WHERE member_id = '{bot}'"
    ))
    .await;
    // Before the block: a request, a card that asks to pin a line, and one with a picture that can be exchanged.
    let line = w
        .say(
            &w.member.jwt,
            group,
            None,
            &format!("@{} pin this", w.bot.handle),
        )
        .await;
    let lease = w.claim().await;
    let proposed = w
        .tool(
            "oort_action_propose",
            json!({"handle": lease, "actionId": "message.pin", "args": {"messageId": line}}),
        )
        .await;
    let card = id_at(&proposed["approvalId"]);
    let first = Uuid::new_v4();
    let asked = ask(first).await;
    assert_eq!(asked.status, 201, "{}", asked.text);
    let (run, picture_card, draft) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    exec(&w.su, &format!(
        "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, idempotency_key, status) \
           VALUES ('{run}', '{ws}', '{bot}', '{group}', 'door:{run}', 'awaiting_approval'); \
         INSERT INTO approval (id, workspace_id, run_id, channel_id, requested_by, action_type, payload, expires_at) \
           VALUES ('{picture_card}', '{ws}', '{run}', '{group}', '{bot}', 'workspace_action', \
                   '{{\"action\": {{\"id\": \"expression.create\"}}}}', now() + interval '1 hour'); \
         INSERT INTO expression_draft (workspace_id, id, name, display_name, tags, origin, creator, approval_id, candidate_index, state, code) \
           VALUES ('{ws}', '{draft}', 'smile', 'smile', '[]', '{{\"kind\": \"upload\"}}', '{bot}', '{picture_card}', 0, \
                   'manual_upload_required', 'source_unavailable')"
    ))
    .await;
    let exchange = || async {
        let mut png = std::io::Cursor::new(Vec::new());
        image::DynamicImage::new_rgba8(8, 8)
            .write_to(&mut png, image::ImageFormat::Png)
            .expect("a picture");
        let form = "--of-a-door";
        let mut body = format!("{form}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n").into_bytes();
        body.extend_from_slice(&png.into_inner());
        body.extend_from_slice(format!("\r\n{form}--\r\n").as_bytes());
        let answer = w
            .http
            .put(format!(
                "{}/v1/workspaces/{ws}/expression-drafts/{draft}/file",
                w.base
            ))
            .bearer_auth(&w.member.jwt)
            .header(
                "content-type",
                format!("multipart/form-data; boundary={}", &form[2..]),
            )
            .body(body)
            .send()
            .await
            .expect("an answer");
        let (status, text) = (
            answer.status().as_u16(),
            answer.text().await.expect("a body"),
        );
        Reply {
            status,
            body: serde_json::from_str(&text).unwrap_or(Value::Null),
            text,
        }
    };
    let shown = exchange().await;
    assert_eq!(shown.status, 200, "{}", shown.text);

    rig.block(w.member.id, w.admin.id).await;
    let before = rig.seen_in(group).await;
    assert_unavailable(&ask(Uuid::new_v4()).await, "a request");
    let again = ask(first).await;
    assert_eq!(
        (again.status, &again.body["id"]),
        (200, &asked.body["id"]),
        "{}",
        again.text
    );
    assert_unavailable(&exchange().await, "another picture");
    let revision: i64 = one(
        &w.su,
        &format!("SELECT revision FROM expression_draft WHERE id = '{draft}'"),
    )
    .await;
    assert_eq!(revision, 2, "the picture that was there stays");
    // The card answers in its own shape, with the same word.
    let (sentence, pin) = (
        decide(card, false, Some("please answer me")).await,
        decide(card, true, None).await,
    );
    for (what, answer) in [("a sentence on the card", sentence), ("the pin", pin)] {
        assert_eq!(
            (answer.status, &answer.body["status"]),
            (409, &json!(CODE)),
            "{what}: {}",
            answer.text
        );
    }
    assert_eq!(rig.seen_in(group).await, before);
    let waits: String = one(
        &w.su,
        &format!("SELECT status::text FROM approval WHERE id = '{card}'"),
    )
    .await;
    assert_eq!(waits, "pending", "the card stays");
    // Pressing it is not something new.
    let pressed = decide(picture_card, false, None).await;
    assert_eq!(pressed.status, 200, "{}", pressed.text);

    exec(&w.su, "DELETE FROM member_block").await;
    let pinned = decide(card, true, Some("yes")).await;
    assert_eq!(pinned.status, 200, "{}", pinned.text);
    let pins: i64 = one(
        &w.su,
        &format!("SELECT count(*) FROM message_pin WHERE message_id = '{line}'"),
    )
    .await;
    assert_eq!(pins, 1);
}

/// ADR-0241 D8 (#8175): 카드의 그림을 바꾸면 서버가 카드를 다시 만들어요. 그때도 처음 세울 때처럼 가리고, 이모티콘의 이름은
/// 그대로예요. 되돌리면: 가린 보이는 이름이 적힌 그대로 돌아와 방에 나가요.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_picture_that_is_exchanged_leaves_the_card_masked() {
    require_expression_decoder();
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let (ws, room, bot) = (w.ws, w.room, w.bot.id);
    let (run, card, draft) = (Uuid::new_v4(), Uuid::new_v4(), Uuid::new_v4());
    let line = w.bot_posts(room, "a card", None).await;
    exec(&w.su, &format!(
        "UPDATE workspace SET settings = settings || '{{\"message_word_filter\": [\"smile\"]}}' WHERE id = '{ws}'; \
         INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, idempotency_key, status) \
           VALUES ('{run}', '{ws}', '{bot}', '{room}', 'word:{run}', 'awaiting_approval'); \
         INSERT INTO approval (id, workspace_id, run_id, channel_id, requested_by, action_type, payload, expires_at, request_message_id) \
           VALUES ('{card}', '{ws}', '{run}', '{room}', '{bot}', 'workspace_action', \
                   '{{\"action\": {{\"id\": \"expression.create\"}}}}', now() + interval '1 hour', '{line}'); \
         UPDATE message SET type = 'approval_request', props = '{{\"action\": {{\"id\": \"expression.create\"}}}}' WHERE id = '{line}'; \
         INSERT INTO expression_draft (workspace_id, id, name, display_name, tags, origin, creator, approval_id, candidate_index, state, code) \
           VALUES ('{ws}', '{draft}', 'smile_cat', 'a smile', '[\"smile\"]', '{{\"kind\": \"upload\"}}', '{bot}', '{card}', 0, \
                   'manual_upload_required', 'source_unavailable')"
    ))
    .await;
    let mut png = std::io::Cursor::new(Vec::new());
    image::DynamicImage::new_rgba8(8, 8)
        .write_to(&mut png, image::ImageFormat::Png)
        .expect("a picture");
    let form = "--of-a-door";
    let mut body = format!("{form}\r\nContent-Disposition: form-data; name=\"file\"; filename=\"a.png\"\r\nContent-Type: image/png\r\n\r\n").into_bytes();
    body.extend_from_slice(&png.into_inner());
    body.extend_from_slice(format!("\r\n{form}--\r\n").as_bytes());
    let answer = w
        .http
        .put(format!(
            "{}/v1/workspaces/{ws}/expression-drafts/{draft}/file",
            w.base
        ))
        .bearer_auth(&w.member.jwt)
        .header(
            "content-type",
            format!("multipart/form-data; boundary={}", &form[2..]),
        )
        .body(body)
        .send()
        .await
        .expect("an answer");
    let (status, text) = (answer.status(), answer.text().await.expect("a body"));
    assert_eq!(status, 200, "{text}");
    for (what, sql) in [
        ("저장한 카드", format!("SELECT props #> '{{action,expression,candidates,0}}' FROM message WHERE id = '{line}'")),
        ("나간 카드", format!(
            "SELECT payload #> '{{data,payload,props,action,expression,candidates,0}}' FROM outbox \
              WHERE kind = 'broadcast' AND payload #>> '{{data,type}}' = 'message.edited' AND payload::text LIKE '%{draft}%' ORDER BY id DESC LIMIT 1"
        )),
    ] {
        let shown: Value = one(&w.su, &sql).await;
        assert_eq!(
            (&shown["name"], &shown["displayName"], &shown["tags"]),
            (&json!("smile_cat"), &json!("a ○○○○○"), &json!(["○○○○○"])),
            "{what}: {shown}"
        );
    }
}

/// What was there can still be read, taken back and left, with the same answers as before.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_says_nothing_new_goes_on() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let mut answers = Vec::new();
    for shut in [false, true] {
        let p = rig.pair().await;
        let waiting = rig.schedule(&p).await;
        let waiting = id_at(&waiting.body["scheduledMessage"]["id"]);
        let pin = format!("/messages/{}/pin", p.theirs);
        let pinned = rig.call(&p.me.jwt, Method::PUT, &pin, None).await;
        assert_eq!(pinned.status, 200, "{}", pinned.text);
        if shut {
            rig.block(p.them.id, p.me.id).await;
        }
        let room = format!("/channels/{}", p.room);
        let mut said = Vec::new();
        for (what, method, path, body) in [
            ("read", Method::GET, format!("{room}/messages"), None),
            (
                "mark as read",
                Method::PUT,
                format!("{room}/read-state"),
                Some(json!({"last_read_seq": 2})),
            ),
            (
                "say that I am typing",
                Method::POST,
                format!("{room}/typing/grant"),
                None,
            ),
            ("take a pin off", Method::DELETE, pin, None),
            (
                "take my line back",
                Method::DELETE,
                format!("/messages/{}", p.mine),
                None,
            ),
            (
                "call off a line that waits",
                Method::DELETE,
                format!("/scheduled-messages/{waiting}"),
                None,
            ),
            (
                "put the room away",
                Method::PUT,
                format!("{room}/closure"),
                Some(json!({"seenSeq": 2})),
            ),
            (
                "leave it",
                Method::PUT,
                format!("{room}/dm-leave"),
                Some(json!({"seenSeq": 2})),
            ),
        ] {
            let answer = rig.call(&p.me.jwt, method, &path, body).await;
            assert_ne!(
                answer.body["error"]["code"],
                json!(CODE),
                "{what}: {}",
                answer.text
            );
            said.push((what, answer.status));
        }
        let left: (i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM message_pin WHERE channel_id = $1), \
                    (SELECT count(*) FROM message WHERE channel_id = $1 AND deleted_at IS NOT NULL)",
        )
        .bind(p.room)
        .fetch_one(&rig.w.su)
        .await
        .expect("read");
        assert_eq!((left, rig.waiting_in(p.room).await), ((0, 1), 0));
        answers.push(said);
    }
    assert_eq!(answers[0], answers[1]);
    let fine = |status: &u16| (200..300).contains(status);
    assert!(
        answers[0]
            .iter()
            .filter(|(what, _)| !what.contains("typing"))
            .all(|(_, status)| fine(status)),
        "{answers:?}"
    );
}

/// A link is looked up a while after its line was sent. The card belongs to that line.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_card_of_a_link_that_was_sent_still_comes() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let p = rig.pair().await;
    rig.block(p.me.id, p.them.id).await;
    let (ws, channel_id, message_id) = (rig.w.ws, p.room, p.theirs);
    with_tenant_tx(&rig.w.app, ws, move |conn| {
        Box::pin(async move {
            let card = momo_unfurl::store::UpsertSpec {
                workspace_id: ws,
                channel_id,
                message_id,
                url_key: "https://news.example/story",
                source_url: "https://news.example/story",
                status: "ok",
                title: Some("a story"),
                description: None,
                domain: Some("news.example"),
                image_proxy_key: None,
                image_url: None,
                site_name: None,
                icon_proxy_key: None,
                icon_source_url: None,
                image_width: None,
                image_height: None,
                is_video: false,
            };
            momo_unfurl::store::upsert_unfurl_and_cache(conn, card).await
        })
    })
    .await
    .expect("the card");
    let path = format!("/messages/{}/unfurls", p.theirs);
    let shown = rig.call(&p.me.jwt, Method::GET, &path, None).await;
    assert!(shown.text.contains("a story"), "{}", shown.text);
}

/// Somebody was asked to let an agent in, and then the two were apart. Saying no is no new word.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_seat_that_was_asked_for_can_be_turned_down() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (w, p) = (&rig.w, rig.pair().await);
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
    rig.block(p.them.id, p.me.id).await;
    let said: i64 = rig.said_by(&[&p.me, &p.them]).await;
    let body = json!({"approval_id": card, "approve": false, "client_decision_id": Uuid::new_v4()});
    let no = rig
        .call(
            &p.them.jwt,
            Method::POST,
            &format!("/approvals/{card}/decision"),
            Some(body),
        )
        .await;
    assert_eq!(no.status, 200, "{}", no.text);
    let state: (bool, bool) = sqlx::query_as(
        "SELECT revoked_at IS NOT NULL, admitted_at IS NULL FROM dm_agent_admission WHERE channel_id = $1",
    )
    .bind(p.room)
    .fetch_one(&w.su)
    .await
    .expect("the request");
    assert_eq!(state, (true, true));
    assert_eq!(rig.said_by(&[&p.me, &p.them]).await, said);
}

/// The ways the list calls a channel's own: whoever asks, a 1:1 is not theirs to change, so there is nothing to shut.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_ways_of_a_channel_do_not_lead_here() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let (owner, other) = (&w.owner, rig.person().await);
    let room = rig.conversation(owner, other.id).await;
    let link: Uuid = one(
        &w.su,
        &format!(
            "SELECT id FROM hosted_agent_connection WHERE agent_member_id = '{}'",
            w.bot.id
        ),
    )
    .await;
    let ways = |channel: Uuid| {
        let at = format!("/channels/{channel}");
        [
            (
                "a name",
                Method::PATCH,
                at.clone(),
                Some(json!({"name": format!("n-{}", &channel.simple().to_string()[..8])})),
            ),
            (
                "a picture",
                Method::PATCH,
                at.clone(),
                Some(json!({"icon": {"kind": "emoji", "value": "\u{1f44b}"}})),
            ),
            (
                "a webhook",
                Method::POST,
                "/webhooks".to_string(),
                Some(json!({"channelId": channel, "mode": "native", "label": "hook"})),
            ),
            (
                "a member",
                Method::POST,
                format!("{at}/members"),
                Some(json!({"memberId": w.other_admin.id})),
            ),
            (
                "an agent's seat",
                Method::POST,
                format!("/hosted-agent-connections/{link}/seat-requests"),
                Some(json!({"channelId": channel})),
            ),
            (
                "reading more",
                Method::POST,
                format!("{at}/agents/{}/access-requests", w.bot.id),
                Some(json!({"requestedTier": "public_channels"})),
            ),
            ("walking in", Method::POST, format!("{at}/members/me"), None),
            (
                "putting it away",
                Method::POST,
                format!("{at}/archive"),
                None,
            ),
        ]
    };
    let before = rig.seen_in(room).await;
    for (what, method, path, body) in ways(room) {
        let answer = rig.call(&owner.jwt, method, &path, body).await;
        assert!(
            (400..500).contains(&answer.status),
            "{what}: {} {}",
            answer.status,
            answer.text
        );
    }
    assert_eq!(rig.seen_in(room).await, before);
    // The same requests do something to a channel.
    let channel = moderation_world::channel(&w.su, w.ws, "private", &[owner.id]).await;
    let (mut worked, mut refused) = (Vec::new(), Vec::new());
    for (what, method, path, body) in ways(channel) {
        let answer = rig.call(&owner.jwt, method, &path, body).await;
        match answer.status {
            200..300 => worked.push(what),
            _ => refused.push(format!("{what}: {} {}", answer.status, answer.text)),
        }
    }
    for what in ["a name", "a picture", "a webhook", "a member"] {
        assert!(worked.contains(&what), "{what}: {refused:#?}");
    }
}

// ---- the table of D6 ---------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn who_may_say_something_new() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (mut wrong, mut refusals) = (Vec::new(), Vec::new());
    for (who, free, blocked) in TABLE {
        for between in ["nothing", "i did it", "they did it"] {
            let (me, them) = (rig.person().await, rig.person().await);
            let (room, suspended, gone) = rig.seated(who, &me, them.id).await;
            match between {
                "i did it" => rig.block(me.id, them.id).await,
                "they did it" => rig.block(them.id, me.id).await,
                _ => {}
            }
            for id in suspended {
                rig.suspend(id).await;
            }
            for id in gone {
                rig.depart(id).await;
            }
            let may = if between == "nothing" { free } else { blocked };
            // What the box asks beforehand, and what a send is told: they never differ.
            let told = rig.box_of(&me.jwt, room).await;
            if told.status != 200 || told.body["canSend"] != json!(may) {
                wrong.push(format!("{who:?}, {between}, the box: {}", told.text));
            }
            let answer = rig.say(&me, room).await;
            match (may, answer.status) {
                (true, 201) => {}
                (false, 409) => {
                    assert_unavailable(&answer, &format!("{who:?}, {between}"));
                    refusals.push(answer.text);
                }
                (_, status) => wrong.push(format!("{who:?}, {between}: {status} {}", answer.text)),
            }
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    refusals.dedup();
    assert_eq!(
        refusals.len(),
        1,
        "a block, a departure and a suspension sound the same: {refusals:?}"
    );
}

/// Whoever sits in a DM is told beforehand whether it takes something new. To anybody else the answer is what it always was.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_who_sits_there_is_told_beforehand() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let p = rig.pair().await;
    let theirs = rig.personal(p.them.id).await;
    let with_theirs = rig.room(false, &[p.me.id, theirs]).await;
    let group = rig.group(&p.me, &[p.them.id, w.member.id]).await;
    let group = id_at(&group.body["channel"]["id"]);
    let path = format!("/channels/{group}/members/me");
    let left = w.call(&w.member.jwt, Method::DELETE, &path, None).await;
    assert!((200..300).contains(&left.status), "{}", left.text);

    let nothing = |room: Uuid| {
        format!(
            r#"{{"channelId":"{room}","agentMemberId":null,"ownerMemberId":null,"state":null}}"#
        )
    };
    let of_theirs = format!(
        r#"{{"channelId":"{with_theirs}","agentMemberId":"{theirs}","ownerMemberId":"{}","state":"not_hosted"}}"#,
        p.them.id
    );
    let and = |four: &str, can: bool| {
        four.strip_suffix('}').expect("an object").to_string() + &format!(r#","canSend":{can}}}"#)
    };
    for can in [true, false] {
        if !can {
            rig.block(p.them.id, p.me.id).await;
        }
        for (who, room, answer) in [
            (&p.me, p.room, and(&nothing(p.room), can)),
            (&p.them, p.room, and(&nothing(p.room), can)),
            (&p.me, with_theirs, and(&of_theirs, can)),
            (&p.me, group, and(&nothing(group), can)),
            // Not in it, no longer in it, not a DM, not there.
            (&w.other_member, p.room, nothing(p.room)),
            (&w.owner, p.room, nothing(p.room)),
            (&w.member, group, nothing(group)),
            (&w.member, w.room, nothing(w.room)),
            (&p.me, p.me.id, nothing(p.me.id)),
        ] {
            let told = rig.box_of(&who.jwt, room).await;
            assert_eq!((told.status, told.text), (200, answer), "can: {can}");
        }
        // A person who sits there, but not in the app; and an agent that sits there.
        for (token, room) in [
            (rig.dev_token(p.me.id).await, p.room),
            (rig.lock_screen_token(p.me.id).await, p.room),
            (w.script.bearer.clone(), w.group),
        ] {
            let told = rig.box_of(&token, room).await;
            assert!(
                [401, 403].contains(&told.status),
                "{} {}",
                told.status,
                told.text
            );
            assert!(!told.text.contains("canSend"), "{}", told.text);
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_room_whose_other_side_left_takes_lines_of_the_server_only() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let gone = rig.pair().await;
    rig.depart(gone.them.id).await;
    assert_unavailable(&rig.say(&gone.me, gone.room).await, "a person");
    rig.members_line(gone.room, gone.me.id)
        .await
        .expect("the line of a work that ended");

    // The other two processes that write lines ask the same question with roles of their own.
    let ws = rig.w.ws;
    for pool in [
        momo_test_support::momo_worker_pool().await,
        momo_test_support::momo_notifier_pool().await,
    ] {
        let (room, author) = (gone.room, gone.me.id);
        with_tenant_tx(&pool, ws, move |conn| {
            Box::pin(async move {
                let line = line_of(room, author, "a line of another process");
                momo_messaging::send_message_in_tx(conn, ws, line)
                    .await
                    .map(|_| ())
            })
        })
        .await
        .expect("excused for them as well");
    }

    // Not where somebody is away, whether or not they had blocked me: that would say which it is.
    for they_did_it in [false, true] {
        let away = rig.pair().await;
        if they_did_it {
            rig.block(away.them.id, away.me.id).await;
        }
        rig.suspend(away.them.id).await;
        let before = rig.seen_in(away.room).await;
        assert!(rig.members_line(away.room, away.me.id).await.is_err());
        assert_eq!(rig.seen_in(away.room).await, before);
    }
}

/// What a line is called makes no difference.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn no_kind_of_line_gets_in() {
    use momo_messaging::MessageType::{
        ApprovalRequest, Artifact, Diff, System, Text, ToolCall, ToolResult,
    };
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (free, shut) = (rig.pair().await, rig.pair().await);
    rig.block(shut.them.id, shut.me.id).await;
    let (ws, before) = (rig.w.ws, rig.seen_in(shut.room).await);
    for kind in [
        Text,
        ToolCall,
        ToolResult,
        Diff,
        Artifact,
        ApprovalRequest,
        System,
    ] {
        for (p, may) in [(&free, true), (&shut, false)] {
            let mut line = line_of(p.room, p.me.id, "a line");
            line.message_type = kind;
            let sent = with_tenant_tx(&rig.w.app, ws, move |conn| {
                Box::pin(async move {
                    momo_messaging::send_message_in_tx(conn, ws, line)
                        .await
                        .map(|_| ())
                })
            })
            .await;
            assert_eq!(sent.is_ok(), may, "{kind:?}");
        }
    }
    assert_eq!(rig.seen_in(shut.room).await, before);
}

// ---- what was there before ---------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_was_sent_before_is_given_back_when_it_is_sent_again() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let p = rig.pair().await;
    let path = format!("/channels/{}/messages", p.room);
    let sent = json!({"clientMsgId": Uuid::new_v4(), "body": "said in time"});
    let first = rig
        .call(&p.me.jwt, Method::POST, &path, Some(sent.clone()))
        .await;
    assert_eq!(first.status, 201, "{}", first.text);
    rig.block(p.them.id, p.me.id).await;
    let before = rig.seen_in(p.room).await;
    let again = rig.call(&p.me.jwt, Method::POST, &path, Some(sent)).await;
    assert_eq!(again.status, 201, "{}", again.text);
    assert_eq!(again.body["id"], first.body["id"]);
    assert_eq!(rig.seen_in(p.room).await, before);
    assert_unavailable(&rig.say(&p.me, p.room).await, "something new");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_that_was_growing_stops_and_can_be_closed() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let w = &rig.w;
    let asked = w.say(&w.member.jwt, w.group, None, "one more").await;
    rig.admit(w.group, w.script.id, asked, w.member.id, &[w.admin.id])
        .await;
    let mut lines = Vec::new();
    for _ in 0..2 {
        let growing = w.say(&w.script.bearer, w.group, None, "so far").await;
        exec(&w.su, &format!(
            "UPDATE message SET props = '{{\"momo.stream\": {{\"rev\": 0, \"streaming\": true}}}}' WHERE id = '{growing}'"
        ))
        .await;
        lines.push(growing);
    }
    let write = |line: Uuid, body: &str, stream: Value| {
        let slice = json!({"body": body, "stream": stream});
        let path = format!("/messages/{line}");
        async move {
            w.call(&w.script.bearer, Method::PATCH, &path, Some(slice))
                .await
        }
    };
    let stands = |line: Uuid| async move {
        one::<String>(&w.su, &format!(
            "SELECT concat_ws(' ', body, props #>> '{{momo.stream,streaming}}', props #>> '{{momo.stream,outcome}}') FROM message WHERE id = '{line}'"
        ))
        .await
    };
    let more = write(
        lines[0],
        "so far and more",
        json!({"rev": 1, "final": false}),
    )
    .await;
    assert_eq!(more.status, 200, "{}", more.text);
    assert_eq!(stands(lines[0]).await, "so far and more true");
    rig.block(w.member.id, w.admin.id).await;

    // More of it is not taken, and it is not left writing: nobody may come back to say that it is over.
    let before = rig.said_in(w.group).await;
    for (body, stream) in [
        (
            "so far and more and more",
            json!({"rev": 2, "final": false}),
        ),
        ("so far and more", json!({"rev": 2, "final": false})),
        ("so far and the end", json!({"rev": 2, "final": true})),
    ] {
        let what = format!("{body} {stream}");
        assert_unavailable(&write(lines[0], body, stream).await, &what);
        assert_eq!(rig.said_in(w.group).await, before, "{what}");
        assert_eq!(
            stands(lines[0]).await,
            "so far and more false cancelled",
            "{what}"
        );
    }
    // Whoever writes may say that it is over: the first to say so with the other line, too late with this one.
    let over = json!({"rev": 9, "final": true, "outcome": "failed"});
    let closed = write(lines[1], "so far", over).await;
    assert_eq!(closed.status, 200, "{}", closed.text);
    assert_eq!(stands(lines[1]).await, "so far false failed");
    let late = write(
        lines[0],
        "so far and more",
        json!({"rev": 9, "final": true}),
    )
    .await;
    assert_eq!(late.status, 200, "{}", late.text);
    assert_eq!(stands(lines[0]).await, "so far and more false cancelled");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_group_of_two_keeps_its_name() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let (me, them, third) = (rig.person().await, rig.person().await, rig.person().await);
    let made = rig.group(&me, &[them.id, third.id]).await;
    assert_eq!(made.status, 201, "{}", made.text);
    let room = id_at(&made.body["channel"]["id"]);
    let path = format!("/dms/{room}");
    let rename = |who: &Person, name: &str| {
        let (jwt, name) = (who.jwt.clone(), json!({"name": name}));
        let (rig, path) = (&rig, &path);
        async move { rig.call(&jwt, Method::PATCH, path, Some(name)).await }
    };
    rig.block(them.id, me.id).await;
    // Three of us: it says nothing of the two.
    let renamed = rename(&me, "while we are three").await;
    assert_eq!(renamed.status, 200, "{}", renamed.text);
    let left = rig
        .call(
            &third.jwt,
            Method::DELETE,
            &format!("/channels/{room}/members/me"),
            None,
        )
        .await;
    assert!(
        (200..300).contains(&left.status),
        "the third one may go: {}",
        left.text
    );
    let before = rig.seen_in(room).await;
    let mine = rename(&me, "you cannot miss this").await;
    let theirs = rename(&them, "nor this").await;
    assert_unavailable(&mine, "me");
    assert_eq!(mine.text, theirs.text);
    assert_eq!(rig.seen_in(room).await, before);
    // Both may go, and the last one puts the room away.
    let mine = format!("/channels/{room}/members/me");
    for who in [&them, &me] {
        let went = rig.call(&who.jwt, Method::DELETE, &mine, None).await;
        assert!((200..300).contains(&went.status), "{}", went.text);
    }
    let away: bool = one(
        &rig.w.su,
        &format!("SELECT archived_at IS NOT NULL FROM channel WHERE id = '{room}'"),
    )
    .await;
    assert!(away);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_running_huddle_is_not_cut() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let p = rig.pair().await;
    let started = rig
        .call(
            &p.me.jwt,
            Method::POST,
            &format!("/channels/{}/huddles", p.room),
            None,
        )
        .await;
    assert_eq!(started.status, 201, "{}", started.text);
    let huddle = id_at(&started.body["huddle"]["id"]);
    let at = |who: &Person, what: &str| {
        let (jwt, path) = (who.jwt.clone(), format!("/huddles/{huddle}/{what}"));
        let rig = &rig;
        async move { rig.call(&jwt, Method::POST, &path, None).await }
    };
    for who in [&p.me, &p.them] {
        let joined = at(who, "join").await;
        assert_eq!(joined.status, 200, "{}", joined.text);
    }
    rig.block(p.them.id, p.me.id).await;
    // Whoever is inside comes back after a lost connection.
    let again = at(&p.me, "join").await;
    assert_eq!(again.status, 200, "{}", again.text);
    let left = at(&p.them, "leave").await;
    assert_eq!(left.status, 200, "{}", left.text);
    let before = rig.seen_in(p.room).await;
    assert_unavailable(
        &at(&p.them, "join").await,
        "whoever left does not come back in",
    );
    assert_eq!(rig.seen_in(p.room).await, before);
    // It ends like any other, and its record says so.
    let over = at(&p.me, "leave").await;
    assert_eq!(over.status, 200, "{}", over.text);
    let record: String = one(&rig.w.su, &format!(
        "SELECT m.props ->> 'state' FROM huddle h JOIN message m ON m.id = h.record_message_id WHERE h.id = '{huddle}'"
    ))
    .await;
    assert_eq!(record, "ended");
}

// ---- new conversations -------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_new_conversation_is_not_made_and_an_old_one_opens() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let mut refusals = Vec::new();
    for i_did_it in [true, false] {
        let (me, them) = (rig.person().await, rig.person().await);
        let old = rig.pair().await;
        for (a, b) in [(me.id, them.id), (old.me.id, old.them.id)] {
            let (by, whom) = if i_did_it { (a, b) } else { (b, a) };
            rig.block(by, whom).await;
        }
        let (own, team) = (rig.personal(them.id).await, rig.agent(them.id).await.id);
        let rooms = rig.rooms().await;
        for (target, what) in [(them.id, "a person"), (own, "their own agent")] {
            let refused = rig.open(&me, target).await;
            assert_unavailable(&refused, what);
            refusals.push(refused.text);
        }
        let tool = rig
            .tool_of_a_person(me.id, "oort_me_dm_open", json!({"memberId": them.id}))
            .await;
        assert_unavailable(&tool, "the person's own tools");
        assert_eq!(rig.rooms().await, rooms, "no room was made");
        let with_the_team = rig.open(&me, team).await;
        assert_eq!(with_the_team.status, 201, "{}", with_the_team.text);
        // What was said in the old one can still be read.
        let opened = rig.open(&old.me, old.them.id).await;
        assert_eq!(
            (opened.status, id_at(&opened.body["channel"]["id"])),
            (200, old.room),
            "{}",
            opened.text
        );
    }
    refusals.dedup();
    assert_eq!(refusals.len(), 1, "{refusals:?}");

    // Somebody who is away is not found, whether or not they had blocked me.
    let mut away = Vec::new();
    for they_did_it in [false, true] {
        let (me, them, third) = (rig.person().await, rig.person().await, rig.person().await);
        if they_did_it {
            rig.block(them.id, me.id).await;
        }
        rig.suspend(them.id).await;
        let (one_to_one, group) = (
            rig.open(&me, them.id).await,
            rig.group(&me, &[them.id, third.id]).await,
        );
        assert_eq!(
            (one_to_one.status, group.status),
            (404, 404),
            "{} {}",
            one_to_one.text,
            group.text
        );
        away.push((one_to_one.text, group.text));
    }
    assert_eq!(away[0], away[1]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_new_group_is_refused_last_and_counted() {
    let _guard = test_lock().await;
    let rig = Rig::with(|state| {
        state.with_rate_limit(RateLimitConfig {
            group_dm_create_per_hour_limit: 3,
            ..RateLimitConfig::default()
        })
    })
    .await;
    let mut refusals = Vec::new();
    for i_did_it in [true, false] {
        let (me, them, third) = (rig.person().await, rig.person().await, rig.person().await);
        // Not theirs to call: somebody else's own agent.
        let not_mine = rig.personal(third.id).await;
        let without = rig.group(&me, &[them.id, not_mine]).await;
        let (by, whom) = if i_did_it {
            (me.id, them.id)
        } else {
            (them.id, me.id)
        };
        rig.block(by, whom).await;
        let rooms = rig.rooms().await;
        let with = rig.group(&me, &[them.id, not_mine]).await;
        assert_ne!(without.status, 201, "{}", without.text);
        assert_eq!(
            (with.status, &with.text),
            (without.status, &without.text),
            "nothing can be tried out for free"
        );
        // Whoever puts the two of us together is not told.
        let by_a_third = rig.group(&third, &[me.id, them.id]).await;
        assert_eq!(by_a_third.status, 201, "{}", by_a_third.text);
        for _ in 0..3 {
            let refused = rig.group(&me, &[them.id, third.id]).await;
            assert_unavailable(&refused, "a group with somebody I may not write to");
            refusals.push(refused.text);
        }
        assert_eq!(
            rig.rooms().await,
            rooms + 1,
            "only the one a third person made"
        );
        let spent = rig.group(&me, &[them.id, third.id]).await;
        assert_eq!(
            spent.status, 429,
            "a refusal counts like a group that was made: {}",
            spent.text
        );
    }
    refusals.dedup();
    assert_eq!(refusals.len(), 1, "{refusals:?}");
}

// ---- at the same moment ------------------------------------------------------------------------------------------

/// Somebody waits for the lock of two people. `false`: for five seconds nobody did.
async fn somebody_waits(rig: &Rig) -> bool {
    for _ in 0..250 {
        let waiting: i64 = one(
            &rig.w.su,
            "SELECT count(*) FROM pg_locks l JOIN pg_database d ON d.oid = l.database \
              WHERE d.datname = current_database() AND l.locktype = 'advisory' AND NOT l.granted",
        )
        .await;
        if waiting > 0 {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    false
}

impl Rig {
    /// `what` while a block of these two is written and not there yet, and whether `what` waited for it.
    async fn while_a_block_is_on_its_way<T>(
        &self,
        by: Uuid,
        whom: Uuid,
        what: impl Future<Output = T>,
    ) -> (T, bool) {
        let mut tx = self.w.su.begin().await.expect("begin");
        sqlx::raw_sql(&blocking(self.w.ws, by, whom))
            .execute(&mut *tx)
            .await
            .expect("block");
        tokio::join!(what, async {
            let waited = somebody_waits(self).await;
            tx.commit().await.expect("commit");
            waited
        })
    }

    /// A block as the app asks for one. What counts from here on is that it was answered.
    async fn press_block(&self, who: &Person, whom: Uuid) {
        let path = format!("/members/me/blocks/{whom}");
        // It waits for the lines that are on their way, and for five seconds at most. Then it says 503 and is pressed again,
        // as an app does: what is promised is promised of the answer that it is done.
        for _ in 0..6 {
            let done = self.call(&who.jwt, Method::PUT, &path, None).await;
            if done.status == 200 {
                return;
            }
            assert_eq!(done.status, 503, "{}", done.text);
        }
        panic!("nobody can block anybody while they write to each other");
    }

    /// What the server does on its own from time to time. Without it the reads of a send are planned for empty tables, and
    /// each round of a race takes longer than the one before.
    async fn know_the_tables(&self, round: usize) {
        if round.is_multiple_of(10) {
            exec(&self.w.su, "ANALYZE").await;
        }
    }

    /// How many lines these people have said, wherever.
    async fn said_by(&self, people: &[&Person]) -> i64 {
        let ids = people
            .iter()
            .map(|p| format!("'{}'", p.id))
            .collect::<Vec<_>>()
            .join(",");
        one(
            &self.w.su,
            &format!("SELECT count(*) FROM message WHERE author_member_id IN ({ids})"),
        )
        .await
    }
}

const ROUNDS: usize = 30;

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn after_a_block_is_answered_nothing_lands_in_their_room() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    // The block came first: the line waits, and then reads what it waited for.
    let p = rig.pair().await;
    let before = rig.seen_in(p.room).await;
    let (answer, waited) = rig
        .while_a_block_is_on_its_way(p.them.id, p.me.id, rig.say(&p.me, p.room))
        .await;
    assert!(waited, "a line waits for a block that is on its way");
    assert_unavailable(&answer, "the line");
    assert_eq!(rig.seen_in(p.room).await, before);

    // The line came first: the block waits until it is there, and is answered after it.
    let p = rig.pair().await;
    let ws = rig.w.ws;
    let mut tx = rig.w.app.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true)")
        .bind(ws.to_string())
        .execute(&mut *tx)
        .await
        .expect("bind");
    momo_messaging::send_message_in_tx(&mut tx, ws, line_of(p.room, p.me.id, "just in time"))
        .await
        .expect("a line");
    let ((), waited) = tokio::join!(rig.block(p.them.id, p.me.id), async {
        let waited = somebody_waits(&rig).await;
        tx.commit().await.expect("commit");
        waited
    });
    assert!(waited, "a block waits for the lines that are on their way");
    let at_the_answer = rig.seen_in(p.room).await;
    assert!(at_the_answer.contains("just in time"));
    assert_unavailable(&rig.say(&p.me, p.room).await, "the next one");
    assert_eq!(rig.seen_in(p.room).await, at_the_answer);

    for round in 0..ROUNDS {
        rig.know_the_tables(round).await;
        let p = rig.pair().await;
        let both = [&p.me, &p.them];
        let lines = futures::future::join_all((0..8).map(|n| rig.say(both[n % 2], p.room)));
        let (answers, at_the_answer) = tokio::join!(lines, async {
            tokio::time::sleep(Duration::from_millis(round as u64 % 6)).await;
            rig.press_block(&p.them, p.me.id).await;
            rig.said_by(&both).await
        });
        for answer in answers {
            assert!([201, 409].contains(&answer.status), "{}", answer.text);
        }
        assert_eq!(rig.said_by(&both).await, at_the_answer, "round {round}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn after_a_block_is_answered_no_new_room_takes_a_line() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    // A room that is asked for while the block is on its way is not made.
    let (me, them) = (rig.person().await, rig.person().await);
    let rooms = rig.rooms().await;
    let (answer, waited) = rig
        .while_a_block_is_on_its_way(them.id, me.id, rig.open(&me, them.id))
        .await;
    assert!(waited, "a new room waits for a block that is on its way");
    assert_unavailable(&answer, "the room");
    assert_eq!(rig.rooms().await, rooms);

    // One that was made a moment before takes no line.
    let (me, them) = (rig.person().await, rig.person().await);
    let room = rig.conversation(&me, them.id).await;
    let (answer, waited) = rig
        .while_a_block_is_on_its_way(me.id, them.id, rig.say(&them, room))
        .await;
    assert!(waited);
    assert_unavailable(&answer, "its first line");

    for round in 0..ROUNDS {
        rig.know_the_tables(round).await;
        let (me, them) = (rig.person().await, rig.person().await);
        let both = [&me, &them];
        let first_words = futures::future::join_all((0..6).map(|n| {
            let (who, other) = (both[n % 2], both[(n + 1) % 2].id);
            let rig = &rig;
            async move {
                let opened = rig.open(who, other).await;
                match opened.status {
                    200 | 201 => rig.say(who, id_at(&opened.body["channel"]["id"])).await,
                    _ => opened,
                }
            }
        }));
        let (answers, at_the_answer) = tokio::join!(first_words, async {
            tokio::time::sleep(Duration::from_millis(round as u64 % 8)).await;
            rig.press_block(&them, me.id).await;
            rig.said_by(&both).await
        });
        for answer in answers {
            assert!([201, 409].contains(&answer.status), "{}", answer.text);
        }
        assert_eq!(rig.said_by(&both).await, at_the_answer, "round {round}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn after_a_block_is_answered_a_room_two_are_left_in_takes_no_line() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let three = || async {
        let (me, them, third) = (rig.person().await, rig.person().await, rig.person().await);
        let made = rig.group(&me, &[them.id, third.id]).await;
        assert_eq!(made.status, 201, "{}", made.text);
        (me, them, third, id_at(&made.body["channel"]["id"]))
    };
    let goes = |who: &Person, room: Uuid| {
        let (jwt, path) = (who.jwt.clone(), format!("/channels/{room}/members/me"));
        let rig = &rig;
        async move { rig.call(&jwt, Method::DELETE, &path, None).await }
    };
    // The third one goes while the block is on its way: they are gone, and the line that says so is not written.
    let (me, them, third, room) = three().await;
    let said = rig.said_by(&[&me, &them, &third]).await;
    let (left, waited) = rig
        .while_a_block_is_on_its_way(them.id, me.id, goes(&third, room))
        .await;
    assert!(waited, "the line that says they went asks as well");
    assert!((200..300).contains(&left.status), "{}", left.text);
    assert_eq!(rig.said_by(&[&me, &them, &third]).await, said);
    assert_unavailable(&rig.say(&me, room).await, "two are left");

    // They went a moment before.
    let (me, them, third, room) = three().await;
    let left = goes(&third, room).await;
    assert!((200..300).contains(&left.status), "{}", left.text);
    let (answer, waited) = rig
        .while_a_block_is_on_its_way(me.id, them.id, rig.say(&them, room))
        .await;
    assert!(waited);
    assert_unavailable(&answer, "the line");

    for round in 0..ROUNDS {
        rig.know_the_tables(round).await;
        let (me, them, third, room) = three().await;
        let both = [&me, &them];
        let lines = futures::future::join_all((0..8).map(|n| rig.say(both[n % 2], room)));
        let (answers, at_the_answer) = tokio::join!(lines, async {
            tokio::time::sleep(Duration::from_millis(round as u64 % 6)).await;
            // Three may write to each other whatever is between two of them, so both have to be answered.
            let (left, ()) = tokio::join!(goes(&third, room), rig.press_block(&them, me.id));
            assert!((200..300).contains(&left.status), "{}", left.text);
            rig.said_by(&both).await
        });
        for answer in answers {
            assert!([201, 409].contains(&answer.status), "{}", answer.text);
        }
        assert_eq!(rig.said_by(&both).await, at_the_answer, "round {round}");
    }
}

impl Rig {
    /// `what`, and `meanwhile` at one moment of it: `who` was picked to be told, and the guard of the inbox (migrations 126 ·
    /// 343) has not looked at them again yet. It takes two people and a moment. Here it happens every time.
    async fn once_somebody_was_picked<T>(
        &self,
        who: Uuid,
        what: impl Future<Output = T>,
        meanwhile: impl Future<Output = ()>,
    ) -> T {
        let (stop, key) = (format!("a_stop_{}", who.simple()), who.as_u128() as u32);
        exec(&self.w.su, &format!(
            "CREATE FUNCTION {stop}() RETURNS trigger LANGUAGE plpgsql AS $f$ \
             BEGIN PERFORM pg_advisory_xact_lock({key}); RETURN NEW; END $f$; \
             CREATE TRIGGER {stop} BEFORE INSERT ON inbox_item FOR EACH ROW WHEN (NEW.member_id = '{who}') EXECUTE FUNCTION {stop}()"
        ))
        .await;
        let mut tx = self.w.su.begin().await.expect("begin");
        sqlx::raw_sql(&format!("SELECT pg_advisory_xact_lock({key})"))
            .execute(&mut *tx)
            .await
            .expect("hold");
        let (done, ()) = tokio::join!(what, async {
            assert!(somebody_waits(self).await, "nobody was about to tell them");
            meanwhile.await;
            tx.commit().await.expect("let go");
        });
        exec(
            &self.w.su,
            &format!("DROP TRIGGER {stop} ON inbox_item; DROP FUNCTION {stop}()"),
        )
        .await;
        done
    }

    /// Somebody leaves the workspace, or an admin takes them out of it. Either way no row says that they were in the room.
    async fn goes(&self, who: &Person, by_themselves: bool) {
        let gone = match by_themselves {
            true => {
                self.call(&who.jwt, Method::DELETE, "/members/me", None)
                    .await
            }
            false => {
                let path = format!("/members/{}", who.id);
                self.call(&self.w.admin.jwt, Method::DELETE, &path, None)
                    .await
            }
        };
        assert_eq!(gone.status, 200, "{}", gone.text);
    }

    /// `me` says something through `door`, and `them` leaves the workspace once they were picked to be told. With somebody
    /// else in the room it is said, once. With nobody else nothing is, and `me` hears what a room without anybody answers.
    async fn said_while_they_go(
        &self,
        door: &str,
        by_themselves: bool,
        somebody_stays: bool,
    ) -> Result<(), String> {
        let (mut p, third) = (self.pair().await, self.person().await);
        if somebody_stays {
            let made = self.group(&p.me, &[p.them.id, third.id]).await;
            p.room = id_at(&made.body["channel"]["id"]);
            p.theirs = self.w.say(&p.them.jwt, p.room, None, "theirs").await;
        }
        let (room, thing) = (p.room, self.prepare(door, &p).await);
        let before = self.said_in(room).await;
        let press = self.press(door, &p, thing);
        let answer = self
            .once_somebody_was_picked(p.them.id, press, self.goes(&p.them, by_themselves))
            .await;
        let after = self.said_in(room).await;
        let new = after.lines().count() - before.lines().count();
        let expected = match (somebody_stays, door) {
            (true, _) => None,
            (false, "schedule.send_now") => Some("not_allowed"),
            (false, _) => Some(CODE),
        };
        let as_expected = match expected {
            None => (200..300).contains(&answer.status) && new == 1,
            Some(code) => {
                (answer.status, &answer.body["error"]["code"], new) == (409, &json!(code), 0)
            }
        };
        if !as_expected {
            return Err(format!(
                "{door}, by themselves: {by_themselves}, somebody stays: {somebody_stays}: {} {}, {new} new",
                answer.status, answer.text
            ));
        }
        if somebody_stays {
            // The next number, one frame to the room, and a line in the inbox of whoever is still there.
            let counted: String = one(&self.w.su, &format!(
                "SELECT concat_ws(' ', s.last_seq - m.seq, \
                                       (SELECT max(o.seq) - count(*) FROM message o WHERE o.channel_id = m.channel_id), \
                                       (SELECT count(*) FROM outbox WHERE payload -> 'data' ->> 'type' = 'message.new' AND payload::text ILIKE '%' || m.id || '%'), \
                                       (SELECT string_agg(i.member_id::text, ',') FROM inbox_item i WHERE i.message_id = m.id)) \
                   FROM message m JOIN channel_seq s USING (channel_id) WHERE m.channel_id = '{room}' ORDER BY m.seq DESC LIMIT 1"
            ))
            .await;
            assert_eq!(counted, format!("0 0 1 {}", third.id), "{door}");
        }
        Ok(())
    }
}

/// Whoever is about to be told of a line leaves the workspace before the line is there. To the one who writes it nothing
/// happened: it is said, once; or nobody is left to hear it, and they are told that. Never that the server failed.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_is_said_while_somebody_leaves_the_workspace_is_said_once() {
    let _guard = test_lock().await;
    let rig = Rig::new().await;
    let mut wrong = Vec::new();
    for (door, by_themselves) in [
        ("message.send", true),
        ("message.send", false),
        ("message.thread_reply", true),
        ("message.push_reply", false),
        ("message.dev_connection", true),
        ("schedule.send_now", false),
    ] {
        for somebody_stays in [true, false] {
            let said = rig.said_while_they_go(door, by_themselves, somebody_stays);
            wrong.extend(said.await.err());
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    // A tool has no status of its own to say that the server failed; `tool_with` stops there.
    for somebody_stays in [true, false] {
        let said = rig.said_while_they_go("message.human_mcp", true, somebody_stays);
        assert_eq!(said.await, Ok(()));
    }

    // In a channel whoever is named is told. The app did not hear the answer, and sends the same line again.
    let (me, them, third) = (rig.person().await, rig.person().await, rig.person().await);
    let everybody = [me.id, them.id, third.id];
    let room = moderation_world::channel(&rig.w.su, rig.w.ws, "public", &everybody).await;
    let path = format!("/channels/{room}/messages");
    let body = format!("<@{}> <@{}> a new line", them.id, third.id);
    let line = json!({"clientMsgId": Uuid::new_v4(), "body": body});
    let send = || rig.call(&me.jwt, Method::POST, &path, Some(line.clone()));
    let first = rig
        .once_somebody_was_picked(them.id, send(), rig.goes(&them, true))
        .await;
    assert_eq!(first.status, 201, "{}", first.text);
    let told: String = one(
        &rig.w.su,
        &format!(
            "SELECT string_agg(member_id::text, ',') FROM inbox_item WHERE channel_id = '{room}'"
        ),
    )
    .await;
    assert_eq!(told, third.id.to_string());
    let seen = rig.seen_in(room).await;
    let again = send().await;
    assert_eq!(again.status, 201, "{}", again.text);
    assert_eq!(again.body["id"], first.body["id"]);
    assert_eq!(rig.seen_in(room).await, seen);
}
