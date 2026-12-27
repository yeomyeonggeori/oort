//! ADR-0241 D6 (#8175) — a person's own list of the people they blocked, over the real routes on a momo_app (NOBYPASSRLS) pool.
//! What it does to the conversations of the two is `dm_unavailable_pg`; what the table and its functions hold by themselves is
//! `momo-db:member_block_pg`.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `a_person_keeps_their_own_list` | block, unblock and read, each twice with the same answer to the letter; guests too; `no-store` | a second press answers something else, or a layer is lost |
//! | `the_door_follows_the_list` | blocked: 409 on both sides; unblocked: it opens, and what was refused does not arrive | the routes and the door use different rows |
//! | `nobody_else_learns_of_it` | one more row in `member_block` and one frame to the person's own channel, which says nothing; no audit row, no log line, nothing to the room or the other one | an audit entry, a log line or an id in a frame is added |
//! | `only_a_person_in_the_app_and_only_people` | agents, developer tokens and somebody suspended are refused; yourself, an agent, a stranger, somebody who left, somebody a guest cannot see | a check is dropped |
//! | `a_list_holds_500` | two presses at once for the last place: one gets it | the count is taken without the lock |
//! | `a_list_goes_with_its_person` | leaving takes the list of whoever leaves and keeps them on the lists of others | the foreign keys change sides |
//! | `somebody_leaves_while_they_block` | over and over, no error on either side | the block takes its locks in another order than a leaving does |
//!
//! ```text
//! scripts/run_security_pack.sh tenant-isolation   # 전용 PG를 띄우고 이 스위트를 포함해 실행
//! ```

mod common;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use std::time::Duration;

use moderation_world::*;
use momo_db::member_block::MEMBER_BLOCKS_MAX;
use momo_db::sqlx;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

const MINE: &str = "/members/me/blocks";

/// One of the three presses. Every answer to them is kept by nobody on the way.
async fn press(w: &World, token: &str, method: Method, path: &str) -> Reply {
    let answer = w
        .http
        .request(method, format!("{}/v1/workspaces/{}{path}", w.base, w.ws))
        .bearer_auth(token)
        .send()
        .await
        .expect("an answer");
    assert_eq!(
        answer
            .headers()
            .get("cache-control")
            .and_then(|v| v.to_str().ok()),
        Some("no-store"),
        "{path}"
    );
    let status = answer.status().as_u16();
    let text = answer.text().await.expect("a body");
    let body = serde_json::from_str(&text).unwrap_or(Value::Null);
    Reply { status, text, body }
}

async fn block(w: &World, who: &Person, whom: Uuid) -> Reply {
    press(w, &who.jwt, Method::PUT, &format!("{MINE}/{whom}")).await
}

async fn unblock(w: &World, who: &Person, whom: Uuid) -> Reply {
    press(w, &who.jwt, Method::DELETE, &format!("{MINE}/{whom}")).await
}

async fn list(w: &World, who: &Person) -> Vec<Uuid> {
    let answer = press(w, &who.jwt, Method::GET, MINE).await;
    assert_eq!(answer.status, 200, "{}", answer.text);
    let lines = answer.body["blocks"].as_array().expect("blocks").iter();
    lines
        .map(|line| serde_json::from_value(line["memberId"].clone()).expect("an id"))
        .collect()
}

fn code(answer: &Reply) -> (u16, &str) {
    let code = answer.body["error"]["code"].as_str().unwrap_or("");
    (answer.status, code)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_person_keeps_their_own_list() {
    let w = World::new().await;
    assert!(list(&w, &w.member).await.is_empty());

    let first = block(&w, &w.member, w.admin.id).await;
    assert_eq!(first.status, 200, "{}", first.text);
    assert_eq!(first.body["memberId"], json!(w.admin.id));
    let at = first.body["blockedAtMs"].as_i64().expect("a time");
    assert!((chrono::Utc::now().timestamp_millis() - at).abs() < 60_000);
    assert_eq!(first.body.as_object().map(|o| o.len()), Some(2));
    tokio::time::sleep(Duration::from_millis(5)).await;
    let again = block(&w, &w.member, w.admin.id).await;
    assert_eq!((again.status, &again.text), (200, &first.text));

    // An owner is a person like any other. The newest comes first.
    assert_eq!(block(&w, &w.member, w.owner.id).await.status, 200);
    assert_eq!(list(&w, &w.member).await, [w.owner.id, w.admin.id]);
    // Whoever runs the workspace reads their own list with this and nobody else's.
    for other in [&w.owner, &w.admin, &w.other_member, &w.guest] {
        assert!(list(&w, other).await.is_empty());
    }

    for _ in 0..2 {
        let gone = unblock(&w, &w.member, w.admin.id).await;
        assert_eq!((gone.status, gone.text.as_str()), (204, ""));
    }
    assert_eq!(list(&w, &w.member).await, [w.owner.id]);

    assert_eq!(block(&w, &w.guest, w.member.id).await.status, 200);
    assert_eq!(list(&w, &w.guest).await, [w.member.id]);
    assert_eq!(unblock(&w, &w.guest, w.member.id).await.status, 204);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_door_follows_the_list() {
    let w = World::new().await;
    let opened = w
        .call(
            &w.member.jwt,
            Method::POST,
            "/dms",
            Some(json!({"memberId": w.other_member.id})),
        )
        .await;
    assert_eq!(opened.status, 201, "{}", opened.text);
    let room: Uuid = serde_json::from_value(opened.body["channel"]["id"].clone()).expect("a room");
    let say = |who: &Person, body: &str| {
        let line = json!({"clientMsgId": Uuid::new_v4(), "body": body});
        let (jwt, w) = (who.jwt.clone(), &w);
        async move {
            w.call(
                &jwt,
                Method::POST,
                &format!("/channels/{room}/messages"),
                Some(line),
            )
            .await
        }
    };
    assert_eq!(say(&w.member, "hello").await.status, 201);

    assert_eq!(block(&w, &w.member, w.other_member.id).await.status, 200);
    let mut refused = Vec::new();
    for who in [&w.member, &w.other_member] {
        let answer = say(who, "refused").await;
        assert_eq!(code(&answer), (409, "dm_unavailable"));
        refused.push(answer.text);
    }
    assert_eq!(refused[0], refused[1]);

    // The one who was blocked cannot open it: that list is not theirs, and theirs is empty.
    assert_eq!(unblock(&w, &w.other_member, w.member.id).await.status, 204);
    assert_eq!(
        code(&say(&w.other_member, "refused").await),
        (409, "dm_unavailable")
    );

    assert_eq!(unblock(&w, &w.member, w.other_member.id).await.status, 204);
    assert_eq!(say(&w.other_member, "hello again").await.status, 201);
    let said: Vec<String> =
        sqlx::query_scalar("SELECT body FROM message WHERE channel_id = $1 ORDER BY seq")
            .bind(room)
            .fetch_all(&w.su)
            .await
            .expect("read");
    assert_eq!(said, ["hello", "hello again"]);

    // Both blocked each other: one of them opening it is not enough.
    for (who, whom) in [(&w.member, &w.other_member), (&w.other_member, &w.member)] {
        assert_eq!(block(&w, who, whom.id).await.status, 200);
    }
    assert_eq!(unblock(&w, &w.member, w.other_member.id).await.status, 204);
    assert_eq!(
        code(&say(&w.member, "refused").await),
        (409, "dm_unavailable")
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_else_learns_of_it() {
    let w = World::new().await;
    let opened = w
        .call(
            &w.member.jwt,
            Method::POST,
            "/dms",
            Some(json!({"memberId": w.other_member.id})),
        )
        .await;
    assert_eq!(opened.status, 201, "{}", opened.text);
    let (me, them) = (w.member.id.to_string(), w.other_member.id.to_string());

    for step in 0..4 {
        let (mine, theirs) = (mentions(&w.su, &me).await, mentions(&w.su, &them).await);
        let frames = w.told(w.member.id).await.1;
        let changes = step % 2 == 0;
        // Pressed, pressed again, taken back, taken back again.
        let answer = match step {
            0 | 1 => block(&w, &w.member, w.other_member.id).await,
            _ => unblock(&w, &w.member, w.other_member.id).await,
        };
        assert!((200..300).contains(&answer.status), "{}", answer.text);
        let line = |table: &str| (table.to_string(), 1);
        let (mut of_me, mut of_them) = (Vec::new(), Vec::new());
        if step == 0 {
            of_me.push(line("member_block"));
            of_them.push(line("member_block"));
        }
        if changes {
            of_me.push(line("outbox"));
        }
        // No audit row, no job, no push, no frame that names the other one, and nothing at all for the second press.
        assert_eq!(
            gained(&mine, mentions(&w.su, &me).await),
            of_me,
            "step {step}"
        );
        assert_eq!(
            gained(&theirs, mentions(&w.su, &them).await),
            of_them,
            "step {step}"
        );
        assert_eq!(w.told(w.member.id).await.1, frames + i64::from(changes));
    }
    // The frame is the one that is sent about reports, and says as little.
    let frame: Value = one(&w.su, "SELECT payload FROM outbox ORDER BY id DESC LIMIT 1").await;
    assert_eq!(
        frame["channel"],
        json!(momo_messaging::read_state_channel(w.member.id))
    );
    assert_eq!(frame["data"]["payload"], json!({}));
    assert!(!frame.to_string().contains("block"), "{frame}");

    // The server runs on this thread, so what it logs of the same four presses is seen. The lines of the client that presses are
    // not the server's.
    let log = Log::default();
    let sink = log.clone();
    let watched = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || sink.clone())
        .finish();
    let listening = tracing::subscriber::set_default(watched);
    for _ in 0..2 {
        assert_eq!(block(&w, &w.member, w.other_member.id).await.status, 200);
    }
    for _ in 0..2 {
        assert_eq!(unblock(&w, &w.member, w.other_member.id).await.status, 204);
    }
    drop(listening);
    let written = String::from_utf8_lossy(&log.0.lock().unwrap()).to_lowercase();
    let of_the_server = |line: &&str| !line.contains(" hyper") && !line.contains(" reqwest");
    let named: Vec<&str> = written
        .lines()
        .filter(of_the_server)
        .filter(|line| [&me, &them].iter().any(|name| line.contains(name.as_str())))
        .collect();
    assert!(named.is_empty(), "a log line names somebody: {named:#?}");
    // sqlx writes the statements it runs at DEBUG, without what is bound to them. Nothing else says what was done.
    let told: Vec<&str> = written
        .lines()
        .filter(of_the_server)
        .filter(|line| line.contains("block") && !line.contains(" sqlx::query"))
        .collect();
    assert!(told.is_empty(), "{told:#?}");
    assert!(
        written.contains("insert into member_block"),
        "the log was read"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_a_person_in_the_app_and_only_people() {
    let w = World::new().await;
    let line = format!("{MINE}/{}", w.owner.id);
    let presses = [
        (Method::GET, MINE),
        (Method::PUT, line.as_str()),
        (Method::DELETE, line.as_str()),
    ];
    let developer = w.developer_of(w.member.id).await;
    let gone_quiet = w.reader().await;
    exec(
        &w.su,
        &format!(
            "UPDATE member SET status = 'suspended' WHERE id = '{}'",
            gone_quiet.id
        ),
    )
    .await;
    for (method, path) in presses {
        for (who, token) in [
            ("a connected agent", &w.bot.bearer),
            ("an agent", &w.script.bearer),
            ("a developer token", &developer),
            ("somebody suspended", &gone_quiet.jwt),
            ("nobody", &"no-token".to_string()),
        ] {
            let answer = w
                .http
                .request(
                    method.clone(),
                    format!("{}/v1/workspaces/{}{path}", w.base, w.ws),
                )
                .bearer_auth(token)
                .send()
                .await
                .expect("an answer");
            let status = answer.status().as_u16();
            assert!(
                [401, 403].contains(&status),
                "{who}, {method} {path}: {status}"
            );
        }
    }

    let elsewhere = Uuid::new_v4();
    exec(
        &w.su,
        &format!(
            "INSERT INTO workspace (id, slug, name) VALUES ('{elsewhere}', 'other-{}', 'other')",
            elsewhere.simple()
        ),
    )
    .await;
    let stranger = seat_person(&w.su, elsewhere, "stranger", "member").await;
    let left = w.reader().await;
    let went = w.call(&left.jwt, Method::DELETE, "/members/me", None).await;
    assert!((200..300).contains(&went.status), "{}", went.text);
    let unseen = seat_person(&w.su, w.ws, "unseen", "member").await;

    let same_room = block(&w, &w.guest, w.member.id).await;
    assert_eq!(same_room.status, 200, "{}", same_room.text);
    assert_eq!(
        block(&w, &w.member, unseen.id).await.status,
        200,
        "a member sees everybody"
    );
    assert_eq!(
        block(&w, &w.member, gone_quiet.id).await.status,
        200,
        "suspended is not gone"
    );
    for (what, who, whom, expected) in [
        (
            "yourself",
            &w.member,
            w.member.id,
            (422, "block_target_is_you"),
        ),
        (
            "an agent",
            &w.member,
            w.script.id,
            (422, "block_target_is_agent"),
        ),
        ("nobody", &w.member, Uuid::new_v4(), (404, "")),
        (
            "somebody of another workspace",
            &w.member,
            stranger.id,
            (404, ""),
        ),
        ("somebody who left", &w.member, left.id, (404, "")),
        (
            "somebody a guest shares no channel with",
            &w.guest,
            unseen.id,
            (404, ""),
        ),
    ] {
        let answer = block(&w, who, whom).await;
        assert_eq!(code(&answer), expected, "{what}: {}", answer.text);
    }
    let bad = press(&w, &w.member.jwt, Method::PUT, &format!("{MINE}/me")).await;
    assert_eq!(bad.status, 400, "{}", bad.text);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_list_holds_500() {
    let w = World::new().await;
    let ws = w.ws;
    for round in 0..5 {
        let me = w.reader().await;
        exec(&w.su, &format!(
            "SELECT set_config('app.workspace_id', '{ws}', true); \
             INSERT INTO member (id, workspace_id, kind, display_name, handle) \
               SELECT gen_random_uuid(), '{ws}', 'human', 'one of many', 'many-{round}-' || n FROM generate_series(1, {}) AS n; \
             INSERT INTO member_block (workspace_id, blocker_id, blocked_id) \
               SELECT '{ws}', '{}', id FROM member WHERE workspace_id = '{ws}' AND handle LIKE 'many-{round}-%';",
            MEMBER_BLOCKS_MAX - 1, me.id
        ))
        .await;
        let (one_more, and_another) =
            tokio::join!(block(&w, &me, w.owner.id), block(&w, &me, w.admin.id));
        let mut codes = [code(&one_more), code(&and_another)];
        codes.sort_unstable();
        assert_eq!(codes, [(200, ""), (409, "block_limit_reached")]);
        let kept = list(&w, &me).await;
        assert_eq!(kept.len() as i64, MEMBER_BLOCKS_MAX);
        // Whoever is on it is still answered, and a place that is given back can be had.
        assert_eq!(block(&w, &me, kept[0]).await.status, 200);
        let turned_down = if kept[0] == w.owner.id {
            w.admin.id
        } else {
            w.owner.id
        };
        assert_eq!(unblock(&w, &me, kept[0]).await.status, 204);
        assert_eq!(block(&w, &me, turned_down).await.status, 200);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_list_goes_with_its_person() {
    let w = World::new().await;
    let leaver = w.reader().await;
    for (who, whom) in [
        (&leaver, &w.member),
        (&w.member, &leaver),
        (&w.admin, &w.member),
    ] {
        assert_eq!(block(&w, who, whom.id).await.status, 200);
    }
    let kept = block(&w, &w.member, leaver.id).await;
    let went = w
        .call(&leaver.jwt, Method::DELETE, "/members/me", None)
        .await;
    assert!((200..300).contains(&went.status), "{}", went.text);

    let theirs: i64 = one(
        &w.su,
        &format!(
            "SELECT count(*) FROM member_block WHERE blocker_id = '{}'",
            leaver.id
        ),
    )
    .await;
    assert_eq!(theirs, 0, "nobody keeps the list of somebody who left");
    assert_eq!(list(&w, &w.member).await, [leaver.id]);
    assert_eq!(list(&w, &w.admin).await, [w.member.id]);
    // Pressing again answers what it answered, though there is nobody to block any more.
    let again = block(&w, &w.member, leaver.id).await;
    assert_eq!((again.status, &again.text), (200, &kept.text));
    assert_eq!(unblock(&w, &w.member, leaver.id).await.status, 204);
    assert_eq!(block(&w, &w.member, leaver.id).await.status, 404);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn somebody_leaves_while_they_block() {
    let w = World::new().await;
    let ws = w.ws;
    for round in 0..20 {
        // The leaver has an agent of their own in a group with the two others: on their way out the line that says they went
        // asks about the pairs of that room, while the list they were writing is taken away.
        let (leaver, stays, third) = (w.reader().await, w.reader().await, w.reader().await);
        let made = w
            .call(&leaver.jwt, Method::POST, "/dms/groups", Some(json!({
                "memberIds": [stays.id, third.id], "clientRequestId": Uuid::new_v4().simple().to_string()
            })))
            .await;
        assert_eq!(made.status, 201, "{}", made.text);
        let room: Uuid =
            serde_json::from_value(made.body["channel"]["id"].clone()).expect("a room");
        let own = seat_agent(&w.su, ws, leaver.id, "own", false).await;
        exec(
            &w.su,
            &format!(
                "UPDATE agent SET classification = 'personal' WHERE member_id = '{}'",
                own.id
            ),
        )
        .await;
        seat(&w.su, ws, room, own.id).await;

        let after = Duration::from_millis(round % 7);
        let lines = format!("/channels/{room}/messages");
        let (one_way, other_way, line, went) = tokio::join!(
            block(&w, &leaver, stays.id),
            block(&w, &stays, leaver.id),
            w.call(
                &stays.jwt,
                Method::POST,
                &lines,
                Some(json!({"clientMsgId": Uuid::new_v4(), "body": "meanwhile"}))
            ),
            async {
                tokio::time::sleep(after).await;
                w.call(&leaver.jwt, Method::DELETE, "/members/me", None)
                    .await
            }
        );
        assert!(
            (200..300).contains(&went.status),
            "round {round}: {}",
            went.text
        );
        assert_eq!(
            line.status, 201,
            "three were there, then two who are not apart: {}",
            line.text
        );
        assert!(
            [200, 401, 403, 404].contains(&one_way.status),
            "round {round}: {}",
            one_way.text
        );
        assert!(
            [200, 404].contains(&other_way.status),
            "round {round}: {}",
            other_way.text
        );
        let left_behind: i64 = one(
            &w.su,
            &format!(
                "SELECT count(*) FROM member_block WHERE blocker_id = '{}'",
                leaver.id
            ),
        )
        .await;
        assert_eq!(left_behind, 0, "round {round}");
    }
}
