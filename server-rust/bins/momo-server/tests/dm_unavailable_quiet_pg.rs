//! ADR-0241 D6 (#8175) — nobody is told that they were blocked. Whatever the app reads says the same before and after, letter
//! by letter, and a room of somebody who is suspended says the same whether or not they had blocked anybody.
//!
//! | test | goes red when |
//! |---|---|
//! | nothing_that_is_read_tells_of_a_block | a way to read says something else once somebody was blocked: another key, another order, a name that is missing. The routes come from the inventory, so a new one is asked as well |
//! | somebody_who_is_away_is_the_same_whatever_they_did | a room of somebody suspended takes something, or answers otherwise, when they had blocked the one who asks |
//!
//! `#[ignore]` — needs an isolated PostgreSQL 18.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use std::collections::BTreeMap;

use dm_rooms::{assert_unavailable, id_at, Rig};
use moderation_world::{one, Person};
use momo_test_support::test_lock;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// Every route of the server, with its method.
const ROUTES: &str = include_str!("../route_inventory.tsv");

/// These say when they were asked.
const TELL_THE_TIME: [&str; 4] = [
    "/notification-diagnostics",
    "/usage/agents",
    "/usage/summary",
    "/vault/status",
];

/// Everything somebody was answered, by what they asked.
type Answers = BTreeMap<String, String>;

/// Somebody who reads, somebody they know, and the rooms they share with them or with their agent.
struct Scene {
    rig: Rig,
    me: Person,
    them: Person,
    agent: Uuid,
    pair: Uuid,
    with_agent: Uuid,
    /// A room, and a line that somebody said there.
    rooms: Vec<(Uuid, Uuid)>,
    run: Uuid,
    work: i64,
    my_tools: String,
}

impl Scene {
    async fn new() -> Scene {
        let rig = Rig::new().await;
        let (me, them) = (rig.person().await, rig.person().await);
        let w = &rig.w;
        for who in [me.id, them.id] {
            moderation_world::seat(&w.su, w.ws, w.room, who).await;
        }
        let agent = rig.personal(them.id).await;
        // Teammates may call it, so that whoever reads about it reads that they can.
        moderation_world::exec(&w.su, &format!(
            "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) \
             VALUES ('{}', '{agent}', '{}', now()); \
             INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{0}', '{2}', '{agent}')",
            w.ws, them.id, w.room
        ))
        .await;
        let pair = rig.conversation(&me, them.id).await;
        let with_agent = rig.room(false, &[me.id, agent]).await;
        let group = rig.group(&me, &[them.id, w.admin.id]).await;
        let group = id_at(&group.body["channel"]["id"]);
        let handle: String = one(
            &w.su,
            &format!("SELECT handle FROM member WHERE id = '{}'", me.id),
        )
        .await;
        let mut rooms = Vec::new();
        for room in [pair, group, w.room] {
            w.say(&me.jwt, room, None, "words of mine").await;
            let theirs = format!("words of theirs for @{handle}");
            let line = w.say(&them.jwt, room, None, &theirs).await;
            w.say(&me.jwt, room, Some(line), "words below").await;
            rooms.push((room, line));
        }
        let asked = w.say(&me.jwt, with_agent, None, "words of mine").await;
        rooms.push((with_agent, asked));
        let run = w.run(agent, "quiet", Some(asked), None).await;
        let body = json!({"title": "words about work", "homeChannelId": group});
        let work = w
            .call(&them.jwt, Method::POST, "/work-items", Some(body))
            .await;
        assert_eq!(work.status, 201, "{}", work.text);
        let work = work.body["workItem"]["number"].as_i64().expect("a number");
        let my_tools = rig.dev_token(me.id).await;
        Scene {
            rig,
            me,
            them,
            agent,
            pair,
            with_agent,
            rooms,
            run,
            work,
            my_tools,
        }
    }

    /// Every GET of a workspace, for each of the rooms, and the ones that want words of their own.
    fn questions(&self) -> Vec<String> {
        let nothing = Uuid::nil().to_string();
        let mut asked = Vec::new();
        for (room, line) in &self.rooms {
            for route in ROUTES.lines() {
                let mut columns = route.split('\t');
                let (Some("GET"), Some(path)) = (columns.next(), columns.next()) else {
                    continue;
                };
                let Some(path) = path.strip_prefix("/v1/workspaces/{ws}") else {
                    continue;
                };
                let mut path = path
                    .replace("messages/{id}", &format!("messages/{line}"))
                    .replace("{root}", &line.to_string())
                    .replace("{ch}", &room.to_string())
                    .replace("{channel}", &room.to_string())
                    .replace("{agent}", &self.agent.to_string())
                    .replace("{member}", &self.them.id.to_string())
                    .replace("{run}", &self.run.to_string())
                    .replace("{number}", &self.work.to_string());
                while let Some(from) = path.find('{') {
                    let to = from + path[from..].find('}').expect("a name in braces");
                    path.replace_range(from..=to, &nothing);
                }
                asked.push(path);
            }
            asked.push(format!("/channels/{room}/messages?limit=1"));
        }
        // Few of these: a person may search only so often.
        asked.push("/search/messages?q=words".to_string());
        asked.push(format!("/search/messages?q=words&channel={}", self.pair));
        for filter in ["unread", "mention", "reply", "dm", "thread"] {
            asked.push(format!("/inbox?filter={filter}"));
        }
        asked.sort();
        asked.dedup();
        asked
    }

    /// What `who` is answered to all of it: how it went, the headers and the body, as they were sent.
    async fn read_by(&self, who: &Person) -> Answers {
        let w = &self.rig.w;
        let mut answers = Answers::new();
        // Opening a conversation that is there, having it on the screen, and having read it.
        for (method, path, body) in [
            (
                Method::POST,
                "/dms".to_string(),
                Some(json!({"memberId": self.them.id})),
            ),
            (
                Method::PUT,
                format!("/channels/{}/viewing", self.pair),
                None,
            ),
            (
                Method::PUT,
                format!("/channels/{}/read-state", self.pair),
                Some(json!({"last_read_seq": 1})),
            ),
        ] {
            let told = w.call(&who.jwt, method.clone(), &path, body).await;
            let said = format!("{}\n{}", told.status, told.text);
            answers.insert(format!("{method} {path}"), said);
        }
        for path in self.questions() {
            let url = format!("{}/v1/workspaces/{}{path}", w.base, w.ws);
            let answer = w.http.get(url).bearer_auth(&who.jwt).send().await;
            let answer = answer.expect("an answer");
            let mut said = vec![answer.status().as_u16().to_string()];
            let headers = answer.headers().iter();
            said.extend(
                headers
                    .filter(|(name, _)| !["date", "content-length"].contains(&name.as_str()))
                    .map(|(name, value)| format!("{name}: {value:?}")),
            );
            said[1..].sort();
            let body = answer.bytes().await.expect("a body");
            said.push(String::from_utf8_lossy(&body).into_owned());
            let mut said = said.join("\n");
            if TELL_THE_TIME.contains(&path.as_str()) {
                said = said.replace(|c: char| c.is_ascii_digit(), "0");
                // The agents come in no order here: the same letters are the same answer.
                if path == "/usage/agents" {
                    let mut letters: Vec<char> = said.chars().collect();
                    letters.sort_unstable();
                    said = letters.into_iter().collect();
                }
            }
            answers.insert(path, said);
        }
        answers
    }

    /// What the app reads wherever it is opened, and whose id is in it.
    fn read_everywhere(&self) -> [(String, String); 12] {
        let (pair, them) = (self.pair.to_string(), self.them.id.to_string());
        [
            ("/dms".to_string(), &pair),
            ("/conversations/latest".to_string(), &pair),
            ("/search/messages?q=words".to_string(), &them),
            (format!("/channels/{pair}/messages"), &them),
            ("/read-state".to_string(), &pair),
            ("/members".to_string(), &them),
            ("/roster".to_string(), &them),
            ("/inbox".to_string(), &them),
            (format!("/channels/{pair}/teammate-calls"), &pair),
            (format!("/work-items/{}", self.work), &them),
            ("POST /dms".to_string(), &pair),
            (format!("PUT /channels/{pair}/read-state"), &pair),
        ]
        .map(|(asked, says)| (asked, says.clone()))
    }

    /// The same through a developer's tools.
    async fn told_by_my_tools(&self) -> Answers {
        let mut answers = Answers::new();
        for (tool, arguments) in [
            ("oort_me_channels", json!({})),
            ("oort_me_read", json!({"channelId": self.pair})),
            ("oort_me_inbox", json!({})),
            ("oort_me_search", json!({"query": "words"})),
            ("oort_me_members", json!({})),
            ("oort_me_dm_open", json!({"memberId": self.them.id})),
        ] {
            let told = self.rig.tool_with(&self.my_tools, tool, arguments).await;
            assert_eq!(told.status, 200, "{tool}: {}", told.text);
            answers.insert(tool.to_string(), told.body.to_string());
        }
        answers
    }
}

/// What was asked and is not answered as before.
fn apart(before: &Answers, after: &Answers) -> Answers {
    assert_eq!(before.len(), after.len());
    before
        .iter()
        .filter(|(asked, said)| after[*asked] != **said)
        .map(|(asked, said)| {
            (
                asked.clone(),
                format!("{said}\n-- now --\n{}", after[asked]),
            )
        })
        .collect()
}

/// Two refusals are the same as well, so what is compared has to be what somebody reads.
fn how_many_were_answered(answers: &Answers) -> usize {
    let read = answers.values().filter(|said| said.starts_with("200"));
    read.count()
}

fn box_of(room: Uuid) -> String {
    format!("/channels/{room}/agent-dm-delivery")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_that_is_read_tells_of_a_block() {
    let _guard = test_lock().await;
    let s = Scene::new().await;
    let w = &s.rig.w;
    s.read_by(&s.me).await;

    // Control: it stays as it is while nothing happens.
    let before = s.read_by(&s.me).await;
    assert_eq!(apart(&before, &s.read_by(&s.me).await), Answers::new());

    let others = [&w.owner, &w.admin, &s.them];
    let mut before_to_others = Vec::new();
    for who in others {
        s.read_by(who).await;
        before_to_others.push(s.read_by(who).await);
    }
    let tools = s.told_by_my_tools().await;
    // The tools leave a trace of their own in what I read about my connections.
    let before = s.read_by(&s.me).await;

    let path = format!("/members/me/blocks/{}", s.me.id);
    let done = w.call(&s.them.jwt, Method::PUT, &path, None).await;
    assert_eq!(done.status, 200, "{}", done.text);
    let after = s.read_by(&s.me).await;
    for read in [&before, &after] {
        for (asked, says) in s.read_everywhere() {
            let said = &read[&asked];
            assert!(
                said.starts_with("200") && said.contains(&says),
                "{asked}: {said}"
            );
        }
        assert!(how_many_were_answered(read) > 100, "most of it is read");
    }

    // One word of one answer, in the two rooms that take nothing new from me now. It says nothing of why.
    let mut changed = apart(&before, &after);
    for room in [s.pair, s.with_agent] {
        let asked = box_of(room);
        assert!(changed.remove(&asked).is_some(), "{asked}");
        let shut = before[&asked].replace(r#""canSend":true"#, r#""canSend":false"#);
        assert_eq!(after[&asked], shut, "{asked}");
    }
    assert_eq!(changed, Answers::new(), "I am told");
    for (who, was) in others.into_iter().zip(before_to_others) {
        assert!(how_many_were_answered(&was) > 100, "{}", who.id);
        let mut changed = apart(&was, &s.read_by(who).await);
        if who.id == s.them.id {
            // Their own list, their side of the 1:1, and what they are no longer told of me.
            assert!(changed.remove("/members/me/blocks").is_some());
            assert!(changed.remove(&box_of(s.pair)).is_some());
            assert!(changed.remove("/inbox").is_some());
            changed.retain(|asked, _| {
                !(asked.starts_with("/inbox?filter=")
                    || asked.ends_with("/preview")
                    || asked == "/read-state"
                    || asked.starts_with("PUT /channels/") && asked.ends_with("/read-state"))
            });
        }
        assert_eq!(changed, Answers::new(), "somebody else is told");
    }
    assert_eq!(s.told_by_my_tools().await, tools);
    assert_unavailable(&s.rig.say(&s.me, s.pair).await, "it is shut");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn somebody_who_is_away_is_the_same_whatever_they_did() {
    let _guard = test_lock().await;
    let s = Scene::new().await;
    let w = &s.rig.w;
    s.rig.suspend(s.them.id).await;
    let told = |room: Uuid| {
        let (rig, me, them) = (&s.rig, &s.me, &s.them);
        async move {
            let said = rig.say(me, room).await;
            assert_unavailable(&said, "a line of mine");
            let by_the_server = rig.members_line(room, me.id).await;
            let by_the_server = by_the_server.expect_err("a line of the server").to_string();
            let opened = rig.open(me, them.id).await;
            json!([said.text, by_the_server, opened.status, opened.text])
        }
    };
    let mut refused: Vec<Value> = Vec::new();
    for room in [s.pair, s.with_agent] {
        refused.push(told(room).await);
    }
    for who in [&s.me, &w.owner] {
        s.read_by(who).await;
    }
    let (mine, the_owners) = (s.read_by(&s.me).await, s.read_by(&w.owner).await);
    assert!(mine[&box_of(s.pair)].contains(r#""canSend":false"#));
    for (asked, says) in s.read_everywhere() {
        let said = &mine[&asked];
        // Whoever is away cannot be written to anew. All else is read as it was.
        let read = said.starts_with("200") && said.contains(&says);
        assert_eq!(read, asked != "POST /dms", "{asked}: {said}");
    }
    for read in [&mine, &the_owners] {
        assert!(how_many_were_answered(read) > 100, "most of it is read");
    }
    s.rig.block(s.them.id, s.me.id).await;
    for (who, was) in [(&s.me, mine), (&w.owner, the_owners)] {
        assert_eq!(apart(&was, &s.read_by(who).await), Answers::new());
    }
    for (room, was) in [s.pair, s.with_agent].into_iter().zip(refused) {
        assert_eq!(told(room).await, was);
    }
}
