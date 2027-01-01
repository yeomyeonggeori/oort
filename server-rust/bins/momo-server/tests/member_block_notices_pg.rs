//! ADR-0241 D5 · D6 (#8175) — what somebody I blocked does rings nothing of mine, and what the apps need to fold their lines away
//! is in the answers. Approvals and work go on. Whoever was blocked is told nothing: their answers, the frames of the room and the
//! audit are the same before and after.
//!
//! The real router on a `momo_app` (NOBYPASSRLS) pool, and the notifier's own rule on its role.
//!
//! | test | goes red when |
//! |---|---|
//! | nothing_of_theirs_rings_me | a kind of line still rings or is still listed, somebody else's stops too, or taking the block back does not bring the row back |
//! | what_i_have_to_do_still_comes | an approval is dropped with the rest |
//! | the_number_leaves_them_out | the number counts them when it is read, or when the cursor is written |
//! | the_number_follows_the_list | a block or taking it back leaves the number of before until a cursor is written, a line that was on its way when the block came counts, or a room without a row of mine loses one |
//! | what_an_agent_posts_with_a_tool_for_them_rings_nothing_of_mine | a line posted with a proved handle does not say inside which run posted it, or says it where others read |
//! | a_project_they_put_me_in_says_nothing | the row stays, or somebody else's goes, or the work they gave me does |
//! | they_are_told_nothing | an answer, a frame of the room or an audit row says something else |
//! | a_preview_folds_their_lines | a name, a word or a file name is left, or somebody else's preview changes |
//! | the_answers_carry_who_asked | `refs` is missing from home, search, a quote or a pin, a guest gets one, or a run does not say who asked |
//! | the_database_and_the_server_name_the_same_person | `first_person` and `judge_root` say two things about one kind of run |
//! | a_line_asks_one_more_question_at_most | sending a line asks the database more than is written here |
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use std::collections::BTreeSet;
use std::sync::{Arc, Mutex};

use dm_rooms::{id_at, Rig};
use moderation_world::{exec, one, seat, without_ids_and_times, Bot, Person};
use momo_agent::{create_agent_run_in_tx, NewAgentRun, RunTrigger, WelcomeKind};
use momo_db::with_tenant_tx;
use momo_messaging::{
    send_message_in_tx, send_message_with_mentions_in_tx, NewMessage, SendExtras,
};
use momo_push::judge_targets;
use momo_test_support::{bind_workspace, momo_notifier_pool, test_lock};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// Somebody (`me`), whoever they keep away from (`them`), and somebody whom nothing of it is about (`other`). All three sit in
/// the public room, and the two that are rung have a phone.
struct Scene {
    rig: Rig,
    me: Person,
    them: Person,
    other: Person,
    /// The personal agent of `them`, and a team agent that they registered.
    own: Bot,
    team: Bot,
    group: Uuid,
}

impl Scene {
    async fn new() -> Scene {
        let rig = Rig::with(|state| state.with_projects_enabled(true)).await;
        let (me, them, other) = (rig.person().await, rig.person().await, rig.person().await);
        let (own, team) = (rig.agent(them.id).await, rig.agent(them.id).await);
        exec(&rig.w.su, &format!(
            "UPDATE agent SET classification = 'personal', classification_source = 'self_registration' WHERE member_id = '{}'",
            own.id
        ))
        .await;
        for who in [me.id, them.id, other.id, own.id, team.id] {
            seat(&rig.w.su, rig.w.ws, rig.w.room, who).await;
        }
        for who in [me.id, other.id] {
            let (device, ws) = (Uuid::new_v4(), rig.w.ws);
            exec(&rig.w.su, &format!(
                "INSERT INTO device (id, workspace_id, member_id, platform) VALUES ('{device}', '{ws}', '{who}', 'ios'); \
                 INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
                   VALUES ('{ws}', '{device}', '{who}', 'tok-{}', 'sandbox', 'com.oort.app')",
                device.simple()
            ))
            .await;
        }
        let made = rig.group(&them, &[me.id, other.id]).await;
        let group = id_at(&made.body["channel"]["id"]);
        Scene {
            rig,
            me,
            them,
            other,
            own,
            team,
            group,
        }
    }

    async fn blocks(&self, on: bool) {
        let path = format!("/members/me/blocks/{}", self.them.id);
        let (method, status) = if on {
            (Method::PUT, 200)
        } else {
            (Method::DELETE, 204)
        };
        let done = self.rig.call(&self.me.jwt, method, &path, None).await;
        assert_eq!(done.status, status, "{}", done.text);
    }

    /// Whom this line rings, by the notifier's own rule.
    async fn rung_by(&self, line: Uuid) -> BTreeSet<Uuid> {
        let notifier = momo_notifier_pool().await;
        let mut conn = notifier.acquire().await.expect("the notifier");
        bind_workspace(&mut conn, self.rig.w.ws).await;
        let rung = judge_targets(&mut conn, self.rig.w.ws, line).await;
        rung.expect("judge")
            .into_iter()
            .map(|target| target.member_id)
            .collect()
    }

    /// The lines somebody's inbox shows, and how many of all of it are unread.
    async fn inbox(&self, who: &Person) -> (BTreeSet<Uuid>, i64) {
        let page = self
            .rig
            .call(&who.jwt, Method::GET, "/inbox?limit=100", None)
            .await;
        assert_eq!(page.status, 200, "{}", page.text);
        let items = page.body["items"].as_array().expect("items").iter();
        let lines = items.map(|item| id_at(&item["message"]["id"])).collect();
        (lines, page.body["unreadCount"].as_i64().expect("a number"))
    }

    async fn called(&self, who: &Person, room: Uuid) -> i64 {
        let read = self
            .rig
            .call(&who.jwt, Method::GET, "/read-state", None)
            .await;
        assert_eq!(read.status, 200, "{}", read.text);
        let states = read.body["read_states"].as_array().expect("read states");
        let mine = states
            .iter()
            .find(|state| id_at(&state["channel_id"]) == room);
        mine.expect("the room")["mention_count"]
            .as_i64()
            .expect("a number")
    }

    async fn handles(&self) -> (String, String) {
        let handle = |id: Uuid| format!("SELECT handle FROM member WHERE id = '{id}'");
        (
            one(&self.rig.w.su, &handle(self.me.id)).await,
            one(&self.rig.w.su, &handle(self.other.id)).await,
        )
    }

    /// A line of an agent, the way the worker writes one.
    async fn answered(&self, agent: Uuid, run: Uuid, root: Uuid) -> Uuid {
        let (ws, room) = (self.rig.w.ws, self.rig.w.room);
        with_tenant_tx(&self.rig.w.app, ws, move |conn| {
            Box::pin(async move {
                let mut line = NewMessage::text(room, agent, "here it is".to_string());
                line.run_id = Some(run);
                line.root_id = Some(root);
                Ok(send_message_in_tx(conn, ws, line).await?.message.id)
            })
        })
        .await
        .expect("an answer")
    }

    /// One line of theirs of every kind that could ring somebody, and what it is.
    async fn everything_of_theirs(&self) -> Vec<(&'static str, Uuid)> {
        let (w, them) = (&self.rig.w, &self.them.jwt);
        let (me, other) = self.handles().await;
        let both = format!("@{me} @{other} look");
        let mut lines = Vec::new();
        lines.push(("a mention", w.say(them, w.room, None, &both).await));

        // A thread that both of them are in.
        let root = w.say(&self.me.jwt, w.room, None, "a thread").await;
        w.say(&self.other.jwt, w.room, Some(root), "in it too")
            .await;
        lines.push((
            "a line below",
            w.say(them, w.room, Some(root), "and me").await,
        ));

        lines.push((
            "a line in a group",
            w.say(them, self.group, None, "all").await,
        ));

        let path = format!("/channels/{}/huddles", self.group);
        let started = self.rig.call(them, Method::POST, &path, None).await;
        assert!([200, 201].contains(&started.status), "{}", started.text);
        let huddle: Uuid = one(
            &w.su,
            &format!(
                "SELECT record_message_id FROM huddle WHERE channel_id = '{}' AND ended_at IS NULL",
                self.group
            ),
        )
        .await;
        lines.push(("a huddle", huddle));

        let own = w.say(&self.own.bearer, w.room, None, &both).await;
        lines.push(("their own agent", own));
        let below = w.say(&self.own.bearer, w.room, Some(root), "done").await;
        lines.push(("their own agent below", below));

        // They asked a team agent, and it answers in the thread of the two.
        let asked = w.say(them, w.room, None, "please").await;
        let key = format!("mention:{asked}:{}", self.team.id);
        let run = w.run(self.team.id, &key, Some(asked), None).await;
        let answer = self.answered(self.team.id, run, root).await;
        lines.push(("an answer they asked for", answer));
        lines
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_of_theirs_rings_me() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let both = BTreeSet::from([s.me.id, s.other.id]);
    let before = s.everything_of_theirs().await;
    for (what, line) in &before {
        assert_eq!(s.rung_by(*line).await, both, "{what}");
    }
    let (listed, unread) = s.inbox(&s.me).await;
    let rows: BTreeSet<Uuid> = before.iter().map(|(_, line)| *line).collect();
    let rows: BTreeSet<Uuid> = rows.intersection(&listed).copied().collect();
    assert!(rows.len() >= 5, "most of them have a row: {}", rows.len());

    s.blocks(true).await;
    let (_, left_unread) = s.inbox(&s.me).await;
    assert_eq!(left_unread, unread - rows.len() as i64);
    let after = s.everything_of_theirs().await;
    for (what, line) in before.iter().chain(&after) {
        assert_eq!(
            s.rung_by(*line).await,
            BTreeSet::from([s.other.id]),
            "{what}"
        );
    }
    let (left, _) = s.inbox(&s.me).await;
    for (what, line) in before.iter().chain(&after) {
        assert!(!left.contains(line), "{what}");
    }
    for filter in ["unread", "mention", "reply", "thread"] {
        let path = format!("/inbox?filter={filter}");
        let page = s.rig.call(&s.me.jwt, Method::GET, &path, None).await;
        assert_eq!(page.status, 200, "{}", page.text);
        for item in page.body["items"].as_array().expect("items") {
            let by = id_at(&item["message"]["authorMemberId"]);
            assert_eq!(by, s.other.id, "{filter}: {item}");
        }
    }
    let (others, _) = s.inbox(&s.other).await;
    assert!(others.contains(&after[0].1), "somebody else's stays");

    // Somebody else, and a team agent of theirs that nobody asked, ring me as before.
    let (me, _) = s.handles().await;
    let look = format!("@{me} look");
    let w = &s.rig.w;
    for (what, line) in [
        (
            "somebody else",
            w.say(&s.other.jwt, w.room, None, &look).await,
        ),
        (
            "a team agent they registered",
            w.say(&s.team.bearer, w.room, None, &look).await,
        ),
    ] {
        assert_eq!(s.rung_by(line).await, BTreeSet::from([s.me.id]), "{what}");
        assert!(s.inbox(&s.me).await.0.contains(&line), "{what}");
    }

    s.blocks(false).await;
    let (back, _) = s.inbox(&s.me).await;
    assert!(rows.is_subset(&back), "taken back: every row returns");
    assert_eq!(s.rung_by(after[0].1).await, both);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_i_have_to_do_still_comes() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    s.blocks(true).await;
    // Their own agent asks for an approval in a room both are in.
    let (ws, room, agent) = (s.rig.w.ws, s.rig.w.room, s.own.id);
    let run = s
        .rig
        .w
        .run(agent, &format!("card-{}", Uuid::new_v4()), None, None)
        .await;
    exec(
        &s.rig.w.su,
        &format!(
        "UPDATE agent_run SET status = 'awaiting_approval', finished_at = NULL WHERE id = '{run}'"
    ),
    )
    .await;
    let card = with_tenant_tx(&s.rig.w.app, ws, move |conn| {
        Box::pin(async move {
            let asked = momo_agent::approval::NewApproval {
                run_id: run,
                channel_id: room,
                requested_by: agent,
                action_type: "tool_call".to_string(),
                payload: json!({"tool": "calculator", "arguments": {}}),
                expires_at: chrono::Utc::now() + chrono::Duration::hours(1),
            };
            let approval = momo_agent::create_pending_approval_in_tx(conn, ws, asked).await?;
            let mut line = NewMessage::text(room, agent, "may I?");
            line.message_type = momo_messaging::MessageType::ApprovalRequest;
            line.run_id = Some(run);
            line.props = json!({"approval_id": approval, "action_type": "tool_call"});
            let line = send_message_in_tx(conn, ws, line).await?.message.id;
            momo_agent::attach_request_message_in_tx(conn, ws, approval, line).await?;
            Ok(line)
        })
    })
    .await
    .expect("a card");
    assert!(
        s.rung_by(card).await.contains(&s.me.id),
        "the card rings me"
    );
    let page = s.rig.call(&s.me.jwt, Method::GET, "/inbox", None).await;
    let waiting = page.body["approvalsPending"].as_array().expect("approvals");
    assert_eq!(waiting.len(), 1, "{}", page.text);
    assert_eq!(page.body["todoCount"], json!(1));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_number_leaves_them_out() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let (me, other) = s.handles().await;
    let both = format!("@{me} @{other} look");
    let start = w.say(&s.other.jwt, w.room, None, "hello").await;
    let start: i64 = one(
        &w.su,
        &format!("SELECT seq FROM message WHERE id = '{start}'"),
    )
    .await;
    let read = |who: &Person| {
        let path = format!("/channels/{}/read-state", w.room);
        let body = Some(json!({"last_read_seq": start}));
        let jwt = who.jwt.clone();
        async move {
            let done = s.rig.call(&jwt, Method::PUT, &path, body).await;
            assert_eq!(done.status, 200, "{}", done.text);
        }
    };
    s.blocks(true).await;
    // By them, and by their own agent.
    let line = w.say(&s.them.jwt, w.room, None, &both).await;
    w.say(&s.own.bearer, w.room, None, &both).await;
    // And by somebody else.
    w.say(&s.other.jwt, w.room, None, &format!("@{me} look"))
        .await;
    assert_eq!(s.called(&s.me, w.room).await, 1);
    assert_eq!(s.called(&s.other, w.room).await, 2);
    // Whoever is called is written in the line as ever.
    let named: Value = one(
        &w.su,
        &format!("SELECT props->'mention_member_ids' FROM message WHERE id = '{line}'"),
    )
    .await;
    assert_eq!(named.as_array().map(Vec::len), Some(2), "{named}");

    read(&s.me).await;
    read(&s.other).await;
    assert_eq!(s.called(&s.me, w.room).await, 1, "counted again");
    assert_eq!(s.called(&s.other, w.room).await, 2);
    s.blocks(false).await;
    read(&s.me).await;
    assert_eq!(s.called(&s.me, w.room).await, 3, "and once more");

    // A line an agent posts elsewhere for them.
    s.blocks(true).await;
    read(&s.me).await;
    let before = s.called(&s.me, w.room).await;
    let posted = s.posted_on_behalf(&both).await;
    assert_eq!(s.called(&s.me, w.room).await, before);
    assert_eq!(s.called(&s.other, w.room).await, 3);
    assert_eq!(s.rung_by(posted).await, BTreeSet::from([s.other.id]));
    assert!(!s.inbox(&s.me).await.0.contains(&posted));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_number_follows_the_list() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let (me, other) = s.handles().await;
    let both = format!("@{me} @{other} look");
    // Nobody writes a cursor in this test.
    w.say(&s.them.jwt, w.room, None, &both).await;
    assert_eq!(s.called(&s.me, w.room).await, 1);
    s.blocks(true).await;
    assert_eq!(s.called(&s.me, w.room).await, 0, "what came before");
    w.say(&s.other.jwt, w.room, None, &format!("@{me} look"))
        .await;
    assert_eq!(s.called(&s.me, w.room).await, 1, "somebody else's counts");
    w.say(&s.them.jwt, w.room, None, &both).await;
    assert_eq!(s.called(&s.me, w.room).await, 1);
    s.blocks(false).await;
    assert_eq!(s.called(&s.me, w.room).await, 3, "taken back");
    assert_eq!(s.called(&s.other, w.room).await, 2);

    // A room in which nothing was ever counted for me.
    s.blocks(true).await;
    w.say(&s.them.jwt, s.group, None, &both).await;
    assert_eq!(s.called(&s.me, s.group).await, 0);
    assert_eq!(s.called(&s.other, s.group).await, 1);
    s.blocks(false).await;
    assert_eq!(s.called(&s.me, s.group).await, 1);

    // A line that is on its way while I press, either way.
    for (pressed, before, after) in [(true, 3, 1), (false, 1, 5)] {
        assert_eq!(s.called(&s.me, w.room).await, before, "{pressed}");
        let mut line = w.app.begin().await.expect("begin");
        bind_workspace(&mut line, w.ws).await;
        let said = NewMessage::text(w.room, s.them.id, both.clone());
        send_message_with_mentions_in_tx(&mut line, w.ws, said, SendExtras::default())
            .await
            .expect("sent")
            .expect("a line");
        s.blocks(pressed).await;
        line.commit().await.expect("commit");
        assert_eq!(s.called(&s.me, w.room).await, after, "{pressed}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_an_agent_posts_with_a_tool_for_them_rings_nothing_of_mine() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let (me, other) = s.handles().await;
    let both = format!("@{me} @{other} look");
    exec(&w.su, &format!(
        "UPDATE agent SET thread_reply_wake = true, max_concurrent_runs = 50 WHERE member_id = '{}'",
        w.bot.id
    ))
    .await;
    let elsewhere = w.say(&w.member.jwt, w.room, None, "another matter").await;
    s.blocks(true).await;
    for (who, rings_me) in [(&s.them, false), (&s.other, true)] {
        for what in ["where it was asked", "elsewhere, for a reply"] {
            let asked = if what.starts_with("where") {
                let call = format!("@{} help", w.bot.handle);
                w.say(&who.jwt, w.room, None, &call).await
            } else {
                let root = w.bot_posts(w.room, "a thread of mine", None).await;
                w.say(&who.jwt, w.room, Some(root), "go on").await
            };
            let run: Uuid = one(
                &w.su,
                &format!("SELECT id FROM agent_run WHERE trigger_message_id = '{asked}'"),
            )
            .await;
            let (ws, lease) = (w.ws, w.claim().await);
            let root = if what.starts_with("where") {
                with_tenant_tx(&w.app, ws, move |conn| {
                    Box::pin(async move { momo_agent::run_answer_root_in_tx(conn, ws, run).await })
                })
                .await
                .expect("where it answers")
            } else {
                Some(elsewhere)
            };
            let before = (
                s.called(&s.me, w.room).await,
                s.called(&s.other, w.room).await,
            );
            let mut arguments = json!({
                "channelId": w.room, "clientMsgId": Uuid::new_v4(), "body": both, "leaseHandle": lease,
            });
            if let Some(root) = root {
                arguments["rootId"] = json!(root);
            }
            let posted = w.tool("oort_message_post", arguments).await;
            let posted = id_at(&posted["messageId"]);
            // Nothing is said of it where others read.
            let told: Value = one(
                &w.su,
                &format!(
                    "SELECT jsonb_build_object('run', m.run_id, 'marks', \
                          (SELECT count(*) FROM message_ref r WHERE r.message_id = m.id)) \
                   FROM message m WHERE m.id = '{posted}'"
                ),
            )
            .await;
            assert_eq!(told, json!({"run": null, "marks": 0}), "{what}");

            let mine = i64::from(rings_me);
            let rung = s.rung_by(posted).await;
            assert!(rung.contains(&s.other.id), "{what}");
            assert_eq!(rung.contains(&s.me.id), rings_me, "{what}");
            assert_eq!(s.inbox(&s.me).await.0.contains(&posted), rings_me, "{what}");
            assert!(s.inbox(&s.other).await.0.contains(&posted), "{what}");
            let after = (
                s.called(&s.me, w.room).await,
                s.called(&s.other, w.room).await,
            );
            assert_eq!(after, (before.0 + mine, before.1 + 1), "{what}");
            w.finish(&lease).await;
        }
    }
}

impl Scene {
    /// They call the agent that runs outside, and it posts this in another thread of the room, for them.
    async fn posted_on_behalf(&self, body: &str) -> Uuid {
        let w = &self.rig.w;
        let elsewhere = w.say(&w.member.jwt, w.room, None, "another matter").await;
        w.say(
            &self.them.jwt,
            w.room,
            None,
            &format!("@{} help", w.bot.handle),
        )
        .await;
        let lease = w.claim().await;
        let arguments = json!({
            "channelId": w.room, "clientMsgId": Uuid::new_v4(), "body": body, "rootId": elsewhere, "leaseHandle": lease,
        });
        let posted = w.tool("oort_message_post", arguments).await;
        let posted = id_at(&posted["messageId"]);
        let asked: Uuid = one(&w.su, &format!(
            "SELECT on_behalf_of_member_id FROM message_ref WHERE message_id = '{posted}' AND role = 'origin'"
        ))
        .await;
        assert_eq!(asked, self.them.id);
        posted
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_project_they_put_me_in_says_nothing() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let post = |who: &Person, method: Method, path: String, body: Value| {
        let jwt = who.jwt.clone();
        async move {
            let done = s.rig.call(&jwt, method, &path, Some(body)).await;
            assert!([200, 201].contains(&done.status), "{path}: {}", done.text);
            done.body
        }
    };
    for by in [&s.them, &s.other] {
        let project = json!({"name": "a project", "template": "development"});
        let project = post(by, Method::POST, "/projects".into(), project).await;
        let id = id_at(&project["project"]["id"]);
        let me = json!({"memberId": s.me.id});
        post(
            by,
            Method::POST,
            format!("/projects/{id}/members"),
            me.clone(),
        )
        .await;
        // And they give me work there.
        let item = json!({"title": "some work", "projectId": id});
        let item = post(by, Method::POST, "/work-items".into(), item).await;
        let number = &item["workItem"]["number"];
        post(
            by,
            Method::PUT,
            format!("/work-items/{number}/assignee"),
            me,
        )
        .await;
    }
    let came = || async {
        let page = s.rig.call(&s.me.jwt, Method::GET, "/inbox", None).await;
        let rows = page.body["workArrivalsPending"].as_array().cloned();
        let kind = |row: &Value| row["kind"].as_str().expect("a kind").to_string();
        let rows = rows.unwrap_or_default();
        rows.iter()
            .map(|row| (kind(row), id_at(&row["byMemberId"])))
            .collect::<BTreeSet<_>>()
    };
    let row = |kind: &str, by: &Person| (kind.to_string(), by.id);
    let all = BTreeSet::from([
        row("assigned", &s.them),
        row("assigned", &s.other),
        row("joined", &s.them),
        row("joined", &s.other),
    ]);
    assert_eq!(came().await, all);
    s.blocks(true).await;
    let mut left = all.clone();
    left.remove(&row("joined", &s.them));
    assert_eq!(came().await, left, "the work they gave me stays");
    s.blocks(false).await;
    assert_eq!(came().await, all);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn they_are_told_nothing() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let (me, _) = s.handles().await;
    let look = format!("@{me} look");
    let mut told = Vec::new();
    for round in 0..2 {
        if round == 1 {
            s.blocks(true).await;
        }
        let since: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
        let marked: chrono::DateTime<chrono::Utc> = one(&w.su, "SELECT clock_timestamp()").await;
        // A line that calls me, and calling me again a day later.
        let sent = json!({"clientMsgId": Uuid::new_v4(), "body": look});
        let path = format!("/channels/{}/messages", w.room);
        let sent = s
            .rig
            .call(&s.them.jwt, Method::POST, &path, Some(sent))
            .await;
        assert_eq!(sent.status, 201, "{}", sent.text);
        let line = id_at(&sent.body["id"]);
        exec(&w.su, &format!(
            "BEGIN; SET LOCAL session_replication_role = replica; \
             UPDATE message SET created_at = now() - interval '25 hours' WHERE id = '{line}'; \
             UPDATE inbox_item SET created_at = now() - interval '25 hours' WHERE message_id = '{line}'; COMMIT;"
        ))
        .await;
        let again = Some(json!({"clientRequestId": Uuid::new_v4()}));
        let path = format!("/messages/{line}/mention-renotify");
        let again = s.rig.call(&s.them.jwt, Method::POST, &path, again).await;
        assert_eq!(again.status, 202, "{}", again.text);
        let page = s.rig.call(&s.me.jwt, Method::GET, "/inbox", None).await;
        assert_eq!(
            page.body.get("mentionRenotify").is_some(),
            round == 0,
            "{}",
            page.text
        );

        let frames: String = one(&w.su, &format!(
            "SELECT coalesce(string_agg(concat_ws(' ', kind, payload::text), E'\n' ORDER BY id), '') FROM outbox \
              WHERE id > {since} AND workspace_id = '{}' AND payload::text ILIKE '%{}%'",
            w.ws, w.room
        ))
        .await;
        let audits: String = one(&w.su, &format!(
            "SELECT coalesce(string_agg(concat_ws(' ', action, actor_member_id, target_type, target_id, detail), E'\n' ORDER BY id), '') \
               FROM audit_log WHERE workspace_id = '{}' AND created_at >= '{marked}'", w.ws
        ))
        .await;
        assert!(frames.contains("message.new"), "{frames}");
        assert!(!audits.is_empty());
        let names = [
            (s.me.id, "me"),
            (s.them.id, "them"),
            (w.room, "room"),
            (line, "line"),
        ];
        let plain = [&sent.text, &again.text, &frames, &audits]
            .map(|text| without_digits(&without_ids_and_times(text, &names)));
        told.push(plain);
    }
    let (after, before) = (told.pop().expect("after"), told.pop().expect("before"));
    for (what, (before, after)) in ["the answer", "calling again", "the frames", "the audit"]
        .iter()
        .zip(before.iter().zip(&after))
    {
        assert_eq!(before, after, "{what}");
    }
}

/// Numbers of lines and times grow by themselves.
fn without_digits(text: &str) -> String {
    let mut plain = String::new();
    for c in text.chars() {
        if !c.is_ascii_digit() {
            plain.push(c);
        } else if !plain.ends_with('#') {
            plain.push('#');
        }
    }
    plain
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_preview_folds_their_lines() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let line = w.say(&s.them.jwt, w.room, None, "words of theirs").await;
    exec(&w.su, &format!(
        "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, drive_file_id, name, mime, size_bytes, status) \
         VALUES ('{}', '{}', '{}', '{line}', 'f-{line}', 'their file.png', 'image/png', 1, 'complete')",
        w.ws, w.room, s.them.id
    ))
    .await;
    let own = w
        .say(&s.own.bearer, w.room, None, "words of their agent")
        .await;
    let asked = w.say(&s.other.jwt, w.room, None, "words of another").await;
    let team = w
        .say(&s.team.bearer, w.room, None, "words of a team agent")
        .await;
    let elsewhere = s.posted_on_behalf("words on their behalf").await;
    // A line on their behalf at the top of the room, as it is when an agent posts from another room.
    let behalf = w.say(&s.team.bearer, w.room, None, "words for them").await;
    exec(&w.su, &format!(
        "INSERT INTO message_ref (workspace_id, message_id, ordinal, role, kind, target_id, run_id, on_behalf_of_member_id) \
         SELECT workspace_id, '{behalf}', 0, role, kind, target_id, run_id, on_behalf_of_member_id FROM message_ref \
          WHERE message_id = '{elsewhere}' AND role = 'origin'"
    ))
    .await;
    // What a team agent answered them has no mark on it: it rings nothing of mine, and it is not folded.
    let (me, other) = s.handles().await;
    let please = w.say(&s.them.jwt, w.room, None, "please").await;
    let key = format!("mention:{please}:{}", s.team.id);
    let run = w.run(s.team.id, &key, Some(please), None).await;
    let (ws, room, team_id) = (w.ws, w.room, s.team.id);
    let unmarked = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let mut line = NewMessage::text(room, team_id, format!("@{me} @{other} the answer"));
            line.run_id = Some(run);
            let sent = send_message_with_mentions_in_tx(conn, ws, line, SendExtras::default());
            Ok(sent.await?.expect("a line").message.id)
        })
    })
    .await
    .expect("an answer");
    let path = format!("/channels/{}/preview", w.room);
    let look = |who: &Person| {
        let (jwt, path) = (who.jwt.clone(), path.clone());
        async move { s.rig.call(&jwt, Method::GET, &path, None).await }
    };
    let (mine, others) = (look(&s.me).await, look(&s.other).await);
    assert_eq!(mine.status, 200, "{}", mine.text);
    assert_eq!(mine.text, others.text);
    assert!(!mine.text.contains("hidden"));

    s.blocks(true).await;
    let (after, others_after) = (look(&s.me).await, look(&s.other).await);
    assert_eq!(
        others_after.text, others.text,
        "somebody else reads what they read"
    );
    let find = |page: &Value, id: Uuid| {
        let lines = page["messages"].as_array().expect("lines").iter();
        lines
            .clone()
            .find(|line| id_at(&line["id"]) == id)
            .expect("the line")
            .clone()
    };
    for (what, id) in [
        ("theirs", line),
        ("their agent's", own),
        ("on their behalf", behalf),
    ] {
        let (was, is) = (find(&mine.body, id), find(&after.body, id));
        assert_eq!(is["hidden"], json!(true), "{what}");
        assert!(
            is.get("body").is_none() && was.get("body").is_some(),
            "{what}: {is}"
        );
        assert!(is["author"].get("displayName").is_none(), "{what}: {is}");
        assert_eq!(is["attachmentNames"], json!([]), "{what}");
        assert_eq!(
            (&is["createdAtMs"], &is["replyCount"]),
            (&was["createdAtMs"], &was["replyCount"])
        );
    }
    assert_eq!(
        find(&mine.body, line)["attachmentNames"],
        json!(["their file.png"])
    );
    for id in [asked, team, unmarked] {
        assert_eq!(find(&after.body, id), find(&mine.body, id));
    }
    assert_eq!(s.rung_by(unmarked).await, BTreeSet::from([s.other.id]));
    for word in [
        "words of theirs",
        "words of their agent",
        "words for them",
        "their file",
    ] {
        assert!(!after.text.contains(word), "{word}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_answers_carry_who_asked() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let elsewhere = s.posted_on_behalf("a rare zeppelin").await;
    // The same line at the top of the room, last, pinned, and quoted.
    let line = w
        .say(&s.team.bearer, w.room, None, "a rare zeppelin again")
        .await;
    exec(&w.su, &format!(
        "INSERT INTO message_ref (workspace_id, message_id, ordinal, role, kind, target_id, run_id, on_behalf_of_member_id) \
         SELECT workspace_id, '{line}', 0, role, kind, target_id, run_id, on_behalf_of_member_id FROM message_ref \
          WHERE message_id = '{elsewhere}' AND role = 'origin'"
    ))
    .await;
    let path = format!("/messages/{line}/pin");
    let pinned = s.rig.call(&s.me.jwt, Method::PUT, &path, None).await;
    assert_eq!(pinned.status, 200, "{}", pinned.text);
    let reads = |who: &Person| {
        let jwt = who.jwt.clone();
        async move {
            let get = |path: String| {
                let jwt = jwt.clone();
                async move {
                    let read = s.rig.call(&jwt, Method::GET, &path, None).await;
                    assert_eq!(read.status, 200, "{path}: {}", read.text);
                    read.body
                }
            };
            let home = get("/conversations/latest".into()).await;
            let home = home["conversations"]
                .as_array()
                .expect("rooms")
                .iter()
                .find(|room| id_at(&room["channelId"]) == w.room)
                .expect("the room")["lastMessage"]
                .clone();
            let found = get("/search/messages?q=zeppelin%20again".into()).await["hits"][0].clone();
            let pin = get(format!("/channels/{}/pins", w.room)).await["pins"][0].clone();
            [("home", home), ("search", found), ("a pin", pin)]
        }
    };
    let stub = |of: &Value, what: &str| {
        let refs = of["refs"]
            .as_array()
            .unwrap_or_else(|| panic!("{what}: {of}"));
        assert_eq!(refs.len(), 1, "{what}");
        let keys: BTreeSet<&str> = refs[0]
            .as_object()
            .expect("a mark")
            .keys()
            .map(String::as_str)
            .collect();
        assert_eq!(
            keys,
            BTreeSet::from(["id", "kind", "ordinal", "role"]),
            "{what}"
        );
        assert_eq!(refs[0]["role"], "origin", "{what}");
    };
    for (what, read) in reads(&s.me).await {
        stub(&read, what);
    }
    for (what, read) in reads(&w.guest).await {
        assert!(read.get("refs").is_none(), "a guest, {what}: {read}");
    }
    let quote = json!({"clientMsgId": Uuid::new_v4(), "body": "this one", "replyToId": line});
    let quote = w.post(&s.me.jwt, w.room, quote).await;
    let path = format!("/channels/{}/messages", w.room);
    for (who, marked) in [(&s.me, true), (&w.guest, false)] {
        let page = s.rig.call(&who.jwt, Method::GET, &path, None).await;
        let lines = page.body["messages"].as_array().expect("lines").iter();
        let quotes = lines.clone().find(|line| id_at(&line["id"]) == quote);
        let quoted = &quotes.expect("the quote")["replyTo"];
        assert_eq!(id_at(&quoted["id"]), line, "{quoted}");
        if marked {
            stub(quoted, "a quote");
        } else {
            assert!(quoted.get("refs").is_none(), "a guest, a quote: {quoted}");
        }
    }

    // A run says who asked, to people and not to guests, wherever it is read.
    let asked = w.say(&s.them.jwt, w.room, None, "please").await;
    let mention = |agent: Uuid| RunTrigger::Mention {
        message_id: asked,
        agent_member_id: agent,
    };
    let run = s.starts(mention(s.team.id), None).await;
    let work = RunTrigger::Work {
        channel_id: w.room,
        actor_member_id: s.them.id,
        agent_member_id: s.team.id,
        client_run_id: Uuid::new_v4(),
    };
    let work = s.starts(work, None).await;
    let alone = RunTrigger::AgentInitiated {
        agent_member_id: s.team.id,
        client_request_id: Uuid::new_v4(),
    };
    let alone = s.starts(alone, None).await;
    // The one that the agent outside holds. They asked for it.
    let held: Uuid = one(
        &w.su,
        &format!(
            "SELECT id FROM agent_run WHERE agent_member_id = '{}'",
            w.bot.id
        ),
    )
    .await;
    for (path, runs) in [
        (
            format!("/channels/{}/agent-runs", w.room),
            vec![run, work, alone],
        ),
        (
            format!("/channels/{}/agent-runs/progress", w.room),
            vec![held],
        ),
        ("/agent-runs".to_string(), vec![held]),
        (
            format!("/agents/{}/runs", s.team.id),
            vec![run, work, alone],
        ),
        (format!("/agent-runs/{run}"), vec![run]),
    ] {
        for (who, told) in [(&s.me, true), (&w.guest, false)] {
            let read = s.rig.call(&who.jwt, Method::GET, &path, None).await;
            if !told && read.status != 200 {
                continue;
            }
            assert_eq!(read.status, 200, "{path}: {}", read.text);
            let rows = read.body["runs"].as_array().cloned();
            let rows = rows.unwrap_or_else(|| vec![read.body.clone()]);
            for id in &runs {
                let row = rows.iter().find(|row| id_at(&row["id"]) == *id);
                let row = row.unwrap_or_else(|| panic!("{path}: {}", read.text));
                let by = row.get("requestedByMemberId").map(id_at);
                assert_eq!(
                    by,
                    (told && *id != alone).then_some(s.them.id),
                    "{path}: {row}"
                );
            }
        }
    }
}

impl Scene {
    /// A run, made the way the server makes one.
    async fn starts(&self, trigger: RunTrigger, parent: Option<Uuid>) -> Uuid {
        let (ws, room) = (self.rig.w.ws, self.rig.w.room);
        with_tenant_tx(&self.rig.w.app, ws, move |conn| {
            Box::pin(async move {
                let run = NewAgentRun {
                    channel_id: room,
                    trigger,
                    parent_run_id: parent,
                    max_steps: 50,
                    depth: i32::from(parent.is_some()),
                    input: json!({"type": "work", "title": "a title", "brief": "a brief"}),
                };
                Ok(create_agent_run_in_tx(conn, ws, run).await?.id)
            })
        })
        .await
        .expect("a run")
    }
}

/// Every kind of run there is. A new kind has to be written here before this file is built again.
fn kind_of(trigger: &RunTrigger) -> &'static str {
    match trigger {
        RunTrigger::Mention { .. } => "mention",
        RunTrigger::ThreadReply { .. } => "thread reply",
        RunTrigger::Work { .. } => "work",
        RunTrigger::Welcome { .. } => "welcome",
        RunTrigger::AgentInitiated { .. } => "agent initiated",
        RunTrigger::Signal { .. } => "signal",
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_database_and_the_server_name_the_same_person() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let agent_member_id = s.team.id;
    let theirs = |body: &'static str| w.say(&s.them.jwt, w.room, None, body);
    let mention = |message_id| RunTrigger::Mention {
        message_id,
        agent_member_id,
    };
    let by_an_agent = w.say(&s.own.bearer, w.room, None, "hi").await;
    let by_the_server = w
        .stored(s.them.id, None, json!({}), Some("server_template"))
        .await;
    let by_a_tool = w.stored(s.them.id, None, json!({}), Some("dev")).await;
    let mut runs = Vec::new();
    let mut kinds = BTreeSet::new();
    for (trigger, person) in [
        (mention(theirs("one").await), true),
        (mention(by_an_agent), false),
        (mention(by_the_server), false),
        (mention(by_a_tool), true),
        (
            RunTrigger::ThreadReply {
                message_id: theirs("two").await,
                agent_member_id,
            },
            true,
        ),
        (
            RunTrigger::Work {
                channel_id: w.room,
                actor_member_id: s.them.id,
                agent_member_id,
                client_run_id: Uuid::new_v4(),
            },
            true,
        ),
        (
            RunTrigger::Welcome {
                workspace_id: w.ws,
                member_id: s.them.id,
                agent_member_id,
                channel_id: w.room,
                kind: WelcomeKind::Opener,
            },
            false,
        ),
        (
            RunTrigger::AgentInitiated {
                agent_member_id,
                client_request_id: Uuid::new_v4(),
            },
            false,
        ),
        (
            RunTrigger::Signal {
                message_id: theirs("three").await,
                agent_member_id,
            },
            false,
        ),
    ] {
        let kind = kind_of(&trigger);
        kinds.insert(kind);
        runs.push((kind, s.starts(trigger, None).await, person));
    }
    assert_eq!(kinds.len(), 6, "every kind is asked about");
    // What was handed on from there, and a key that nobody knows.
    let child = RunTrigger::AgentInitiated {
        agent_member_id,
        client_request_id: Uuid::new_v4(),
    };
    runs.push(("handed on", s.starts(child, Some(runs[0].1)).await, true));
    runs.push((
        "another key",
        w.run(agent_member_id, "something:else", None, None).await,
        false,
    ));
    for away in [false, true] {
        if away {
            s.rig.suspend(s.them.id).await;
        }
        for (kind, run, person) in &runs {
            let (ws, me, run) = (w.ws, s.me.id, *run);
            let (server, database) = with_tenant_tx(&w.app, ws, move |conn| {
                Box::pin(async move {
                    let origin = momo_agent::chain_origin_in_tx(conn, ws, run).await?;
                    let asked = momo_agent::requesters_of_runs_in_tx(conn, ws, me, &[run]).await?;
                    Ok((origin.first_person.member_id(), asked.get(&run).copied()))
                })
            })
            .await
            .expect("both");
            assert_eq!(server, person.then_some(s.them.id), "{kind}");
            assert_eq!(database, server, "{kind}, away: {away}");
        }
    }
}

/// Every statement this thread sends to the database. The server of a test runs on the thread of the test.
#[derive(Clone, Default)]
struct Asked(Arc<Mutex<Vec<String>>>);

impl Asked {
    /// The ones about who keeps away from whom since the last look.
    fn about_people(&self) -> Vec<String> {
        let all: Vec<String> = std::mem::take(&mut *self.0.lock().unwrap());
        assert!(all.len() > 1, "the statements are heard: {all:?}");
        all.into_iter()
            .filter(|asked| asked.contains("blocked_among") || asked.contains("has_blocks"))
            .collect()
    }
}

struct Words(String);

impl tracing::field::Visit for Words {
    fn record_debug(&mut self, field: &tracing::field::Field, value: &dyn std::fmt::Debug) {
        if ["summary", "db.statement"].contains(&field.name()) {
            self.0.push_str(&format!("{value:?} "));
        }
    }
}

impl tracing::Subscriber for Asked {
    fn enabled(&self, about: &tracing::Metadata<'_>) -> bool {
        about.target() == "sqlx::query"
    }

    fn new_span(&self, _: &tracing::span::Attributes<'_>) -> tracing::span::Id {
        tracing::span::Id::from_u64(1)
    }

    fn record(&self, _: &tracing::span::Id, _: &tracing::span::Record<'_>) {}

    fn record_follows_from(&self, _: &tracing::span::Id, _: &tracing::span::Id) {}

    fn event(&self, event: &tracing::Event<'_>) {
        let mut words = Words(String::new());
        event.record(&mut words);
        self.0.lock().unwrap().push(words.0);
    }

    fn enter(&self, _: &tracing::span::Id) {}

    fn exit(&self, _: &tracing::span::Id) {}
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_line_asks_one_more_question_at_most() {
    let _guard = test_lock().await;
    let s = &Scene::new().await;
    let w = &s.rig.w;
    let (me, other) = s.handles().await;
    exec(&w.su, &format!(
        "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) \
         VALUES ('{}', '{}', '{}', now())",
        w.ws, s.own.id, s.them.id
    ))
    .await;
    let asked = Asked::default();
    let _hears = tracing::subscriber::set_default(asked.clone());

    w.say(&s.other.jwt, w.room, None, "nobody in particular")
        .await;
    assert_eq!(asked.about_people(), Vec::<String>::new());

    // Whoever is called, and however many: their numbers leave somebody out when they are read.
    let line = w
        .say(&s.other.jwt, w.room, None, &format!("@{me} @{other} look"))
        .await;
    assert_eq!(asked.about_people(), Vec::<String>::new());

    // Somebody's own agent: once more, at its door.
    w.say(
        &s.other.jwt,
        w.room,
        None,
        &format!("@{} help", s.own.handle),
    )
    .await;
    let at_the_door = asked.about_people();
    assert_eq!(at_the_door.len(), 1, "{at_the_door:?}");
    assert!(at_the_door[0].contains("SELECT EXISTS"), "{at_the_door:?}");

    // The rule of the phone: once for a line, however many it rings.
    s.rung_by(line).await;
    assert_eq!(asked.about_people().len(), 1);
}
