//! #8097 (ADR-0217 증보 3) — which agent answers in a DM without being called: the one choice of a conversation, by whoever sits
//! there.
//!
//! The real router on a `momo_app` (NOBYPASSRLS) pool. What the choice does to a line is `dm_listen_pg.rs`'s.
//!
//! Isolated database only: `cargo test -p momo-server --test momo_server_integration dm_speaker_pg:: -- --include-ignored --test-threads=1` with `DATABASE_URL`.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use dm_rooms::{assert_unavailable, Rig};
use moderation_world::{exec, one, seat, seat_person, Person, Reply};
use momo_db::sqlx;
use momo_push::judge_targets;
use momo_settings::{seal_bearer, upsert_link};
use momo_test_support::{momo_notifier_pool, test_lock};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// 김민수 and 이지은 share `room` with 루나, the team AI, and with 코메토, who runs outside.
struct Table {
    rig: Rig,
    minsu: Person,
    jieun: Person,
    luna: Uuid,
    cometto: Uuid,
    room: Uuid,
}

impl Table {
    async fn laid() -> Table {
        let rig = Rig::with(|state| state.with_dm_listen(true)).await;
        let (su, ws) = (rig.w.su.clone(), rig.w.ws);
        let (luna, cometto) = (rig.w.script.id, rig.w.bot.id);
        exec(
            &su,
            &format!(
                "UPDATE member SET display_name = '코메토' WHERE id = '{cometto}'; \
                 UPDATE member SET display_name = '루나' WHERE id = '{luna}'; \
                 UPDATE workspace SET settings = settings || '{{\"team_ai_fast_path\": true, \"team_ai_agent_member_id\": \"{luna}\"}}' WHERE id = '{ws}'; \
                 DELETE FROM provider_default_ai; DELETE FROM provider_link_chain; DELETE FROM provider_link"
            ),
        )
        .await;
        let minsu = seat_person(&su, ws, "김민수", "member").await;
        let jieun = seat_person(&su, ws, "이지은", "member").await;
        let mut table = Table {
            rig,
            minsu,
            jieun,
            luna,
            cometto,
            room: Uuid::nil(),
        };
        table.asks("https://api.anthropic.com/v1").await;
        table.room = table
            .conversation(&[&table.minsu, &table.jieun], &[luna, cometto])
            .await;
        table
    }

    /// The team's own link goes to this address.
    async fn asks(&self, address: &str) {
        let secret = |what: &str| format!("{what}-{}", Uuid::new_v4().simple());
        let sealed = seal_bearer(&secret("key"), &secret("master")).expect("seal");
        let mut conn = self.rig.w.su.acquire().await.expect("a connection");
        upsert_link(
            &mut conn,
            address,
            &sealed,
            "external-hermes",
            self.rig.w.owner.id,
        )
        .await
        .expect("the team link");
    }

    /// A DM of these people, into which they let these agents.
    async fn conversation(&self, people: &[&Person], agents: &[Uuid]) -> Uuid {
        let seats: Vec<Uuid> = people.iter().map(|person| person.id).collect();
        let room = self.rig.room(true, &seats).await;
        let asked = self
            .rig
            .w
            .say(&people[0].jwt, room, None, "들어오세요")
            .await;
        for agent in agents {
            self.rig
                .admit(room, *agent, asked, seats[0], &seats[1..])
                .await;
        }
        room
    }

    async fn sql(&self, statement: &str) {
        exec(&self.rig.w.su, statement).await;
    }

    async fn read(&self, token: &str, room: Uuid) -> Reply {
        let path = format!("/channels/{room}/dm-agents");
        self.rig.call(token, Method::GET, &path, None).await
    }

    async fn put(&self, token: &str, room: Uuid, body: Value) -> Reply {
        let path = format!("/channels/{room}/dm-agents/speaker");
        self.rig.call(token, Method::PUT, &path, Some(body)).await
    }

    async fn choose(&self, who: &Person, room: Uuid, agent: Option<Uuid>) -> Reply {
        self.put(&who.jwt, room, json!({"agentMemberId": agent}))
            .await
    }

    /// [`Table::choose`], and it went well: who answers there now, as both of them are told.
    async fn chosen(&self, who: &Person, room: Uuid, agent: Option<Uuid>) -> Value {
        let reply = self.choose(who, room, agent).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let read = self.read(&self.minsu.jwt, room).await;
        assert_eq!(reply.body, read.body, "the answer is what is read");
        reply.body["speaker"]["agentMemberId"].clone()
    }

    async fn choose_answers(&self, who: &Person, room: Uuid, agent: Uuid, mode: &str) {
        let path = format!("/channels/{room}/dm-agents/{agent}/answer-mode");
        let body = Some(json!({"answerMode": mode}));
        let reply = self.rig.call(&who.jwt, Method::PUT, &path, body).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
    }

    /// The lines about who speaks here: which way, in their order.
    async fn told(&self, room: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT props->>'speaker' FROM message WHERE channel_id = $1 AND props->>'event' = 'speaker' ORDER BY seq",
        )
        .bind(room)
        .fetch_all(&self.rig.w.su)
        .await
        .expect("the lines")
    }

    /// Who turned it on or off, and for which agent.
    async fn audited(&self, room: Uuid) -> Vec<String> {
        sqlx::query_scalar(
            "SELECT concat_ws(' ', action, actor_member_id, subject_member_id) FROM audit_log \
              WHERE action IN ('dm.listen.on', 'dm.listen.off') AND target_id = $1 ORDER BY created_at, id",
        )
        .bind(room)
        .fetch_all(&self.rig.w.su)
        .await
        .expect("audit rows")
    }

    async fn rows(&self) -> i64 {
        let ws = self.rig.w.ws;
        one(
            &self.rig.w.su,
            &format!("SELECT count(*) FROM dm_speaker WHERE workspace_id = '{ws}'"),
        )
        .await
    }
}

fn assert_not_available(reply: &Reply, what: &str) {
    assert_eq!(
        (reply.status, reply.body["error"]["code"].as_str()),
        (409, Some("dm_speaker_not_available")),
        "{what}: {}",
        reply.text
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_sits_there_turns_it_on_and_off() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (su, luna) = (&t.rig.w.su, t.luna);
    let shown = |on: Option<Uuid>, off: bool| {
        let mut ids = [luna, t.cometto];
        ids.sort_unstable();
        let agents = ids.map(|id| {
            let mode = if off && id == luna {
                "called_only"
            } else {
                "follow_up"
            };
            json!({"agentMemberId": id, "answerMode": mode, "changeable": true})
        });
        json!({"agents": agents,
               "speaker": {"agentMemberId": on, "candidates": [luna], "company": "Anthropic (Claude)"}})
    };
    let read = t.read(&t.jieun.jwt, t.room).await;
    assert_eq!((read.status, read.body), (200, shown(None, false)));

    // Each says it twice, and it is one line for each change.
    let seqs = format!(
        "SELECT last_seq FROM channel_seq WHERE channel_id = '{}'",
        t.room
    );
    let before: i64 = one(su, &seqs).await;
    for (who, agent, off) in [
        (&t.minsu, None, false),
        (&t.jieun, Some(luna), false),
        (&t.minsu, Some(luna), false),
        (&t.minsu, None, true),
        (&t.jieun, None, true),
    ] {
        assert_eq!(t.chosen(who, t.room, agent).await, json!(agent));
        assert_eq!(t.read(&t.jieun.jwt, t.room).await.body, shown(agent, off));
    }
    assert_eq!(one::<i64>(su, &seqs).await - before, 2);
    let lines: Vec<(Uuid, Value)> = sqlx::query_as(
        "SELECT id, jsonb_build_object('by', author_member_id, 'type', type, 'body', body, 'props', props, 'root', root_id) \
           FROM message WHERE channel_id = $1 AND props->>'event' = 'speaker' ORDER BY seq",
    )
    .bind(t.room)
    .fetch_all(su)
    .await
    .expect("the lines");
    let line = |by: Uuid, way: &str, body: &str| {
        json!({"by": by, "type": "system", "body": body, "root": null,
               "props": {"kind": "dm_agent_membership", "event": "speaker", "speaker": way,
                         "agent_member_id": luna, "actor_member_id": by}})
    };
    let (ids, said): (Vec<Uuid>, Vec<Value>) = lines.into_iter().unzip();
    assert_eq!(
        said,
        [
            line(
                t.jieun.id,
                "on",
                "이지은 님이 켰어요. 이제 부르지 않아도 루나가 답해요"
            ),
            line(
                t.minsu.id,
                "off",
                "김민수 님이 껐어요. 이제 부를 때만 답해요"
            ),
        ]
    );
    // They went out like any line, and rang nobody.
    let notifier = momo_notifier_pool().await;
    let mut conn = notifier.acquire().await.expect("the notifier");
    for id in ids {
        let frames: i64 = one(su, &format!(
            "SELECT count(*) FROM outbox WHERE kind = 'broadcast' AND payload->'data'->>'type' = 'message.new' AND payload::text ILIKE '%{id}%'"
        ))
        .await;
        assert_eq!(frames, 1);
        let rung = judge_targets(&mut conn, t.rig.w.ws, id).await;
        assert!(rung.expect("the rule").is_empty());
    }
    assert_eq!(
        t.audited(t.room).await,
        [
            format!("dm.listen.on {} {luna}", t.jieun.id),
            format!("dm.listen.off {} {luna}", t.minsu.id)
        ]
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_else_chooses() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let w = &t.rig.w;
    let dev = t.rig.dev_token(t.minsu.id).await;
    let lock_screen = t.rig.lock_screen_token(t.jieun.id).await;
    for (who, token, status) in [
        ("an admin", &w.admin.jwt, 404),
        ("the owner", &w.owner.jwt, 404),
        ("a developer's key", &dev, 403),
        ("the lock screen", &lock_screen, 403),
        ("an agent outside", &w.bot.bearer, 403),
        ("the agent itself", &w.script.bearer, 403),
    ] {
        let reply = t.put(token, t.room, json!({"agentMemberId": t.luna})).await;
        // The door of the agent's own credential may answer before the route does.
        let refused = reply.status == status || (status == 403 && reply.status == 401);
        assert!(refused, "{who}: {} {}", reply.status, reply.text);
    }
    let elsewhere = t.choose(&t.minsu, w.room, Some(t.luna)).await;
    assert_eq!(elsewhere.status, 404, "a channel: {}", elsewhere.text);
    let nowhere = t.choose(&t.minsu, Uuid::new_v4(), None).await;
    assert_eq!(nowhere.status, 404, "{}", nowhere.text);
    assert_eq!(t.rows().await, 0, "nothing was chosen by any of them");

    // A body that does not say what it wants changes nothing, and turns nothing off.
    t.chosen(&t.minsu, t.room, Some(t.luna)).await;
    for body in [
        json!({}),
        json!({"agentMemberId": "luna"}),
        json!({"agentMemberId": null, "quietly": true}),
        json!([]),
    ] {
        let reply = t.put(&t.minsu.jwt, t.room, body.clone()).await;
        assert_eq!(reply.status, 400, "{body}: {}", reply.text);
    }
    assert_eq!(t.told(t.room).await, ["on"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_an_agent_that_may_be_chosen() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (ws, luna) = (t.rig.w.ws, t.luna);
    let stranger = t.rig.agent(t.rig.w.owner.id).await.id;
    for (what, id) in [
        ("one that runs outside", t.cometto),
        ("one that does not sit there", stranger),
        ("a person", t.jieun.id),
        ("nobody", Uuid::new_v4()),
    ] {
        let reply = t.choose(&t.minsu, t.room, Some(id)).await;
        assert_not_available(&reply, what);
    }

    // Where nobody can be chosen there is nothing to show, and turning it off is no mistake.
    let haneul = seat_person(&t.rig.w.su, ws, "하늘", "member").await;
    let people = [&t.minsu, &t.jieun, &haneul];
    let three = t.conversation(&people, &[luna]).await;
    let alone = t.conversation(&[&t.minsu, &haneul], &[t.cometto]).await;
    let one_to_one = t.rig.room(false, &[t.minsu.id, luna]).await;
    for (what, room) in [
        ("three people", three),
        ("only one that runs outside", alone),
        ("a 1:1", one_to_one),
    ] {
        let read = t.read(&t.minsu.jwt, room).await;
        assert_eq!(read.status, 200, "{what}: {}", read.text);
        assert!(read.body.get("speaker").is_none(), "{what}: {}", read.text);
        assert_not_available(&t.choose(&t.minsu, room, Some(luna)).await, what);
        assert_eq!(t.chosen(&t.minsu, room, None).await, Value::Null, "{what}");
    }

    // It was on. What the agent or the server is now is asked each time, and the choice is there again once that is over.
    t.chosen(&t.minsu, t.room, Some(luna)).await;
    let set = |on: bool| {
        format!("UPDATE workspace SET settings = settings || '{{\"team_ai_fast_path\": {on}}}' WHERE id = '{ws}'")
    };
    let rests = |paused: bool| {
        format!(
            "INSERT INTO agent_profile (agent_member_id, workspace_id, updated_by, paused) VALUES ('{luna}', '{ws}', '{}', {paused}) \
             ON CONFLICT (agent_member_id) DO UPDATE SET paused = EXCLUDED.paused",
            t.minsu.id
        )
    };
    let wakes =
        |on: bool| format!("UPDATE agent SET thread_reply_wake = {on} WHERE member_id = '{luna}'");
    let away = |status: &str| {
        format!(
            "UPDATE member SET status = '{status}' WHERE id = '{}'",
            t.jieun.id
        )
    };
    for (what, change, back) in [
        ("the team AI is off", set(false), set(true)),
        ("it rests", rests(true), rests(false)),
        ("a call alone wakes it", wakes(false), wakes(true)),
        ("one of the two is away", away("suspended"), away("active")),
    ] {
        t.sql(&change).await;
        let read = t.read(&t.minsu.jwt, t.room).await;
        assert!(read.body.get("speaker").is_none(), "{what}: {}", read.text);
        let again = t.choose(&t.minsu, t.room, Some(luna)).await;
        assert_eq!(again.status, 409, "{what}: {}", again.text);
        t.sql(&back).await;
        let read = t.read(&t.minsu.jwt, t.room).await;
        assert_eq!(read.body["speaker"]["agentMemberId"], json!(luna), "{what}");
    }
    assert_eq!(t.told(t.room).await, ["on"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_who_choose_at_one_moment() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let luna = Some(t.luna);
    let mut changes = 0;
    for _ in 0..8 {
        for (his, hers) in [(luna, luna), (None, None), (luna, None), (None, None)] {
            let (first, second) = tokio::join!(
                t.choose(&t.minsu, t.room, his),
                t.choose(&t.jieun, t.room, hers)
            );
            assert_eq!((first.status, second.status), (200, 200), "{}", first.text);
        }
    }
    // Whatever came first: each line says a change, and the last one what is so.
    let told = t.told(t.room).await;
    for (nth, way) in told.iter().enumerate() {
        assert_eq!(way, ["on", "off"][nth % 2], "{told:?}");
        changes += 1;
    }
    assert!(changes >= 16, "{told:?}");
    assert_eq!(t.audited(t.room).await.len(), told.len());
    let read = t.read(&t.minsu.jwt, t.room).await;
    assert_eq!(read.body["speaker"]["agentMemberId"], Value::Null);
    assert_eq!(told.last().map(String::as_str), Some("off"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn it_ends_when_somebody_comes_or_goes() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (ws, luna, room) = (t.rig.w.ws, t.luna, t.room);
    let haneul = seat_person(&t.rig.w.su, ws, "하늘", "member").await;
    let since = format!("SELECT since FROM dm_speaker WHERE channel_id = '{room}'");
    t.chosen(&t.minsu, room, Some(luna)).await;
    let first: chrono::DateTime<chrono::Utc> = one(&t.rig.w.su, &since).await;

    seat(&t.rig.w.su, ws, room, haneul.id).await;
    let read = t.read(&t.minsu.jwt, room).await;
    assert!(read.body.get("speaker").is_none(), "{}", read.text);
    t.sql(&format!(
        "UPDATE membership SET left_at = clock_timestamp() WHERE channel_id = '{room}' AND member_id = '{}'",
        haneul.id
    ))
    .await;
    // The two are alone with it again, and it is not on. Whoever turns it on turns it on from now.
    let read = t.read(&t.minsu.jwt, room).await;
    assert_eq!(read.body["speaker"]["agentMemberId"], Value::Null);
    assert_eq!(t.chosen(&t.jieun, room, None).await, Value::Null);
    assert_eq!(t.told(room).await, ["on"], "it was off already");
    assert_eq!(t.chosen(&t.jieun, room, Some(luna)).await, json!(luna));
    let second: chrono::DateTime<chrono::Utc> = one(&t.rig.w.su, &since).await;
    assert!(second > first);

    // Shown out by the door that people have, and let in again.
    let out = format!("/channels/{room}/dm-agents/{luna}");
    let gone = t.rig.call(&t.jieun.jwt, Method::DELETE, &out, None).await;
    assert_eq!(gone.status, 200, "{}", gone.text);
    let read = t.read(&t.minsu.jwt, room).await;
    assert!(read.body.get("speaker").is_none(), "{}", read.text);
    t.sql(&format!(
        "UPDATE membership SET left_at = NULL, joined_at = clock_timestamp() WHERE channel_id = '{room}' AND member_id = '{luna}'"
    ))
    .await;
    let read = t.read(&t.minsu.jwt, room).await;
    assert_eq!(read.body["speaker"]["agentMemberId"], Value::Null);
    assert_eq!(t.told(room).await, ["on", "on"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn it_is_never_on_without_a_line() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let other = t.conversation(&[&t.minsu, &t.jieun], &[t.luna]).await;
    t.chosen(&t.minsu, other, Some(t.luna)).await;
    t.rig.block(t.jieun.id, t.minsu.id).await;
    let before = t.rig.said_in(t.room).await;
    for who in [&t.minsu, &t.jieun] {
        let reply = t.choose(who, t.room, Some(t.luna)).await;
        assert_unavailable(&reply, "turning it on");
    }
    assert_eq!(t.rig.said_in(t.room).await, before);
    assert_eq!((t.rows().await, t.audited(t.room).await.len()), (1, 0));

    // Turned off it says nothing new. It is off, and nobody is told there.
    let before = t.rig.said_in(other).await;
    assert_eq!(t.chosen(&t.minsu, other, None).await, Value::Null);
    assert_eq!(t.rig.said_in(other).await, before);
    assert_eq!(
        t.audited(other).await[1..],
        [format!("dm.listen.off {} {}", t.minsu.id, t.luna)]
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_the_chosen_agents_mode_changes() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let (luna, room) = (t.luna, t.room);
    let elsewhere = t
        .conversation(&[&t.minsu, &t.jieun], &[luna, t.cometto])
        .await;
    let modes = |reply: Reply| {
        let agents = reply.body["agents"].as_array().expect("agents").iter();
        let modes = agents.map(|agent| agent["answerMode"].as_str().expect("a mode").to_string());
        modes.collect::<Vec<_>>()
    };
    for place in [room, elsewhere] {
        for agent in [luna, t.cometto] {
            t.choose_answers(&t.jieun, place, agent, "called_only")
                .await;
        }
    }
    // None when nobody is chosen leaves both modes alone.
    t.chosen(&t.minsu, room, None).await;
    assert_eq!(modes(t.read(&t.minsu.jwt, room).await), ["called_only"; 2]);
    assert!(t.told(room).await.is_empty());
    assert!(t.audited(room).await.is_empty());
    t.chosen(&t.minsu, room, Some(luna)).await;
    let read = t.read(&t.minsu.jwt, room).await;
    for agent in read.body["agents"].as_array().unwrap() {
        let mode = if agent["agentMemberId"] == json!(luna) {
            "follow_up"
        } else {
            "called_only"
        };
        assert_eq!(agent["answerMode"], mode);
    }
    let read = t.read(&t.minsu.jwt, elsewhere).await;
    assert_eq!(modes(read), ["called_only"; 2]);

    // An app from before says that another agent answers only when it is called. Then it says so of this one, and that is true
    // of everything; and turning it back on brings back what that switch says.
    t.choose_answers(&t.jieun, room, t.cometto, "called_only")
        .await;
    let read = t.read(&t.minsu.jwt, room).await;
    assert_eq!(read.body["speaker"]["agentMemberId"], json!(luna));
    t.choose_answers(&t.jieun, room, luna, "called_only").await;
    for mode in ["called_only", "follow_up"] {
        t.choose_answers(&t.jieun, room, luna, mode).await;
        let read = t.read(&t.minsu.jwt, room).await;
        assert_eq!(read.body["speaker"]["agentMemberId"], Value::Null, "{mode}");
    }
    assert_eq!(
        t.audited(room).await,
        [
            format!("dm.listen.on {} {luna}", t.minsu.id),
            format!("dm.listen.off {} {luna}", t.jieun.id)
        ]
    );
    assert_eq!(t.told(room).await, ["on"], "its own line says it");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_company_is_the_one_that_is_asked_now() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let luna = Some(t.luna);
    t.chosen(&t.minsu, t.room, luna).await;
    let ours = "gateway-of-ours.example";
    for (address, company) in [
        ("https://api.openai.com/v1", json!("OpenAI")),
        ("https://openrouter.ai/api/v1", json!("OpenRouter")),
        (&*format!("https://{ours}/v1"), Value::Null),
    ] {
        t.asks(address).await;
        let read = t.read(&t.jieun.jwt, t.room).await;
        assert_eq!(read.body["speaker"]["company"], company, "{}", read.text);
        assert_eq!(
            read.body["speaker"]["agentMemberId"],
            json!(luna),
            "it goes on"
        );
        assert!(!read.text.contains(ours), "{}", read.text);
    }
    // Somebody picked another AI for the work nobody asks for by name.
    t.sql(
        "INSERT INTO provider_default_ai (role, credential_source, link_position, link_endpoint_label) \
         VALUES ('summary', 'team_link', 1, 'https://api.x.ai/v1')",
    )
    .await;
    let read = t.read(&t.jieun.jwt, t.room).await;
    assert_eq!(read.body["speaker"]["company"], json!("xAI (Grok)"));

    // With no AI there is nobody to choose.
    t.sql("DELETE FROM provider_default_ai; DELETE FROM provider_link")
        .await;
    let read = t.read(&t.jieun.jwt, t.room).await;
    assert!(read.body.get("speaker").is_none(), "{}", read.text);
    assert_not_available(&t.choose(&t.minsu, t.room, luna).await, "no AI");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn who_leaves_the_workspace_leaves_the_row() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    t.chosen(&t.jieun, t.room, Some(t.luna)).await;
    let row = format!(
        "SELECT concat_ws(' ', agent_member_id, since IS NOT NULL, chosen_by) FROM dm_speaker WHERE channel_id = '{}'",
        t.room
    );
    let (su, luna) = (&t.rig.w.su, t.luna);
    assert_eq!(
        one::<String>(su, &row).await,
        format!("{luna} t {}", t.jieun.id)
    );
    for (who, left) in [(t.jieun.id, format!("{luna} t")), (luna, "f".to_string())] {
        t.sql(&format!(
            "DELETE FROM workspace_membership WHERE member_id = '{who}'"
        ))
        .await;
        assert_eq!(one::<String>(su, &row).await, left);
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn one_seat_for_two_candidates() {
    let _guard = test_lock().await;
    let t = Table::laid().await;
    let added = sqlx::query(
        "INSERT INTO dm_speaker (workspace_id, channel_id, agent_member_id, since, chosen_by) \
         SELECT $1, $2, agent, clock_timestamp(), $3 FROM unnest($4::uuid[]) agent ON CONFLICT DO NOTHING",
    )
    .bind(t.rig.w.ws).bind(t.room).bind(t.minsu.id).bind([t.luna, t.cometto].as_slice())
    .execute(&t.rig.w.su).await.expect("choose");
    assert_eq!(added.rows_affected(), 1);
}
