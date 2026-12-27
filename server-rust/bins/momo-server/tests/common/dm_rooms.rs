//! ADR-0241 D6 (#8175) — rooms in which nobody may say anything new, and the people and agents in them. For the tests of the
//! door of a 1:1; `#[path]`-included beside `moderation_world`.
#![allow(dead_code)]

use momo_db::{with_tenant_tx, DbError};
use momo_server::config::{LiveKitConfig, SchedulerSettings};
use momo_server::scheduler::{run_tick, TickMemory};
use momo_server::AppState;
use reqwest::Method;
use serde_json::{json, Value};
use tokio::sync::watch;
use uuid::Uuid;

use crate::common::{self, serve_state_with_connect_info, TEST_PASSWORD};
use crate::moderation_world::{
    self, exec, one, seat_agent, seat_person, state_over, Bot, Person, Reply, World,
};

pub const CODE: &str = "dm_unavailable";

pub struct Rig {
    pub w: World,
    pub state: AppState,
}

/// Two people and their 1:1, with a line of each.
pub struct Pair {
    pub me: Person,
    pub them: Person,
    pub room: Uuid,
    pub mine: Uuid,
    pub theirs: Uuid,
}

impl Rig {
    pub async fn new() -> Rig {
        Rig::with(|state| state).await
    }

    pub async fn with(shape: impl FnOnce(AppState) -> AppState) -> Rig {
        let mut w = World::with_contact(None).await;
        let livekit = LiveKitConfig::parse(
            Some("door-key"),
            Some("door-secret-0123456789abcdef0123456789"),
            Some("ws://127.0.0.1:7880"),
        )
        .expect("a huddle server");
        let state = shape(
            state_over(&w.app, None)
                .with_livekit(livekit)
                .with_push_reply_enabled(true)
                .with_scheduler(SchedulerSettings::default()),
        );
        w.base = serve_state_with_connect_info(state.clone()).await;
        Rig { w, state }
    }

    pub async fn person(&self) -> Person {
        seat_person(&self.w.su, self.w.ws, "someone", "member").await
    }

    pub async fn call(&self, who: &str, method: Method, path: &str, body: Option<Value>) -> Reply {
        self.w.call(who, method, path, body).await
    }

    pub async fn say(&self, who: &Person, room: Uuid) -> Reply {
        let body = json!({"clientMsgId": Uuid::new_v4(), "body": "a new line"});
        let path = format!("/channels/{room}/messages");
        self.call(&who.jwt, Method::POST, &path, Some(body)).await
    }

    /// What the box of a conversation asks before anybody writes.
    pub async fn box_of(&self, token: &str, room: Uuid) -> Reply {
        let path = format!("/channels/{room}/agent-dm-delivery");
        self.call(token, Method::GET, &path, None).await
    }

    pub async fn open(&self, who: &Person, with: Uuid) -> Reply {
        let body = json!({"memberId": with});
        self.call(&who.jwt, Method::POST, "/dms", Some(body)).await
    }

    /// The 1:1 of these two, made the way the app makes it.
    pub async fn conversation(&self, who: &Person, with: Uuid) -> Uuid {
        let opened = self.open(who, with).await;
        assert!([200, 201].contains(&opened.status), "{}", opened.text);
        id_at(&opened.body["channel"]["id"])
    }

    pub async fn pair(&self) -> Pair {
        let (me, them) = (self.person().await, self.person().await);
        let room = self.conversation(&me, them.id).await;
        let mine = self.w.say(&me.jwt, room, None, "mine").await;
        let theirs = self.w.say(&them.jwt, room, None, "theirs").await;
        Pair {
            me,
            them,
            room,
            mine,
            theirs,
        }
    }

    /// A room seated by hand. A 1:1 is called after its two people; `group` says it was made as a group.
    pub async fn room(&self, group: bool, seats: &[Uuid]) -> Uuid {
        let room = moderation_world::channel(&self.w.su, self.w.ws, "dm", seats).await;
        if group {
            exec(
                &self.w.su,
                &format!("UPDATE channel SET dm_key = 'group:{room}' WHERE id = '{room}'"),
            )
            .await;
        }
        room
    }

    pub async fn agent(&self, owner: Uuid) -> Bot {
        seat_agent(&self.w.su, self.w.ws, owner, "helper", false).await
    }

    /// Somebody's own agent.
    pub async fn personal(&self, owner: Uuid) -> Uuid {
        let id = self.agent(owner).await.id;
        exec(&self.w.su, &format!(
            "UPDATE agent SET classification = 'personal', classification_source = 'self_registration' WHERE member_id = '{id}'"
        ))
        .await;
        id
    }

    /// Nobody said yet whose agent it is; `mark` is what is written about who brought it.
    pub async fn pending(&self, mark: &str) -> Uuid {
        let id = self.agent(self.w.owner.id).await.id;
        exec(&self.w.su, &format!(
            "UPDATE agent SET classification = NULL, classification_status = 'pending', classification_source = NULL, \
                              classified_at = NULL, owner_human_id = NULL, registered_by_member_id = NULL WHERE member_id = '{id}'; \
             UPDATE agent SET {mark} WHERE member_id = '{id}'"
        ))
        .await;
        id
    }

    /// The agent sits in this room because everybody in it said yes.
    pub async fn admit(&self, room: Uuid, agent: Uuid, asked: Uuid, by: Uuid, others: &[Uuid]) {
        let others = others
            .iter()
            .map(|id| format!("'{id}'"))
            .collect::<Vec<_>>()
            .join(",");
        moderation_world::seat(&self.w.su, self.w.ws, room, agent).await;
        exec(&self.w.su, &format!(
            "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                             required_human_ids, expires_at, admitted_at, admitted_after_seq) \
             VALUES ('{}', '{room}', '{agent}', '{by}', '{asked}', ARRAY[{others}]::uuid[], now() + interval '1 day', now(), 0)",
            self.w.ws
        ))
        .await;
    }

    pub async fn block(&self, by: Uuid, whom: Uuid) {
        exec(&self.w.su, &blocking(self.w.ws, by, whom)).await;
    }

    pub async fn suspend(&self, who: Uuid) {
        exec(
            &self.w.su,
            &format!("UPDATE member SET status = 'suspended' WHERE id = '{who}'"),
        )
        .await;
    }

    /// Out of the workspace, the way leaving and being removed both end.
    pub async fn depart(&self, who: Uuid) {
        let ws = self.w.ws;
        with_tenant_tx(&self.w.app, ws, move |conn| {
            Box::pin(async move {
                momo_settings::terminate_workspace_membership_in_tx(conn, ws, who).await
            })
        })
        .await
        .expect("leave the workspace");
    }

    pub async fn dev_token(&self, who: Uuid) -> String {
        let ws = self.w.ws;
        with_tenant_tx(&self.w.app, ws, move |conn| {
            Box::pin(async move {
                let card = momo_auth::NewDevCard {
                    label: "door-test".to_string(),
                    tool: momo_auth::DevTool::Cli,
                    scopes: momo_auth::DEV_SCOPES.map(String::from).to_vec(),
                    channel_ids: None,
                    expires_in_days: 7,
                };
                let policy = momo_auth::WorkspaceDevAccessPolicy::default_unconfigured();
                let card =
                    momo_auth::issue_dev_card_with_policy_in_tx(conn, ws, who, &card, &policy)
                        .await?;
                Ok(card.unwrap_or_else(|refusal| panic!("{refusal:?}")).secret)
            })
        })
        .await
        .expect("a developer token")
    }

    /// The narrow token a phone keeps for its lock screen. Only somebody who signed in gets one.
    pub async fn lock_screen_token(&self, who: Uuid) -> String {
        exec(
            &self.w.su,
            &format!("UPDATE human SET password_hash = momo_password_hash('{TEST_PASSWORD}') WHERE member_id = '{who}'"),
        )
        .await;
        let email = format!("{who}@report.test");
        let access = common::login(&self.w.http, &self.w.base, self.w.ws, &email).await;
        let minted = self
            .w
            .http
            .post(format!("{}/v1/auth/push-action-token", self.w.base))
            .bearer_auth(access)
            .send()
            .await
            .expect("mint")
            .json::<Value>()
            .await
            .expect("a token");
        minted["token"]
            .as_str()
            .expect("the lock screen's token")
            .to_string()
    }

    /// Everything in the room that somebody who sits in it can see, and every frame and job about it. Not the frame that tells
    /// the author of a line that waited what became of it: nobody else gets it.
    pub async fn seen_in(&self, room: Uuid) -> String {
        one(&self.w.su, &format!(
            "SELECT concat_ws(E'\n', \
               (SELECT 'said ' || string_agg(concat_ws(' ', m.seq, m.author_member_id, m.type, m.state, m.body, m.props), ', ' ORDER BY m.seq) \
                  FROM message m WHERE m.channel_id = c.id), \
               (SELECT 'last ' || s.last_seq FROM channel_seq s WHERE s.channel_id = c.id), \
               (SELECT 'reactions ' || string_agg(concat_ws(' ', r.message_id, r.member_id, r.emoji), ', ' ORDER BY r.message_id, r.member_id, r.emoji) \
                  FROM reaction r JOIN message m ON m.id = r.message_id WHERE m.channel_id = c.id), \
               (SELECT 'pins ' || string_agg(p.message_id::text, ', ' ORDER BY p.message_id) FROM message_pin p WHERE p.channel_id = c.id), \
               concat_ws(' ', 'room', c.name, c.dm_key, c.archived_at), \
               (SELECT 'seats ' || string_agg(concat_ws(' ', s.member_id, s.left_at IS NULL), ', ' ORDER BY s.member_id) \
                  FROM membership s WHERE s.channel_id = c.id), \
               (SELECT 'huddles ' || string_agg(concat_ws(' ', h.id, h.ended_at IS NULL, \
                         (SELECT string_agg(concat_ws(' ', p.member_id, p.left_at IS NULL), ' ' ORDER BY p.member_id) \
                            FROM huddle_participant p WHERE p.huddle_id = h.id)), ', ' ORDER BY h.id) FROM huddle h WHERE h.channel_id = c.id), \
               (SELECT 'asked ' || string_agg(concat_ws(' ', a.agent_member_id, a.admitted_at IS NULL, a.revoked_at IS NULL), ', ' ORDER BY a.id) \
                  FROM dm_agent_admission a WHERE a.channel_id = c.id), \
               (SELECT 'runs ' || count(*) FROM agent_run g WHERE g.channel_id = c.id), \
               (SELECT 'frames ' || string_agg(concat_ws(' ', o.kind, md5(o.payload::text)), ', ' ORDER BY o.id) \
                  FROM outbox o WHERE o.workspace_id = c.workspace_id AND o.payload::text ILIKE '%' || c.id || '%' \
                    AND o.payload -> 'data' ->> 'type' IS DISTINCT FROM 'scheduled_message.updated')) \
             FROM channel c WHERE c.id = '{room}'"
        ))
        .await
    }

    /// The words of the room, line by line.
    pub async fn said_in(&self, room: Uuid) -> String {
        one(&self.w.su, &format!(
            "SELECT coalesce(string_agg(concat_ws(' ', m.seq, m.state, m.body, m.props - 'momo.stream'), E'\\n' ORDER BY m.seq), '') FROM message m WHERE m.channel_id = '{room}'"
        ))
        .await
    }

    /// The lines waiting for their time.
    pub async fn waiting_in(&self, room: Uuid) -> i64 {
        one(&self.w.su, &format!(
            "SELECT count(*) FROM scheduled_message WHERE channel_id = '{room}' AND status = 'pending'"
        ))
        .await
    }

    pub async fn schedule(&self, p: &Pair) -> Reply {
        let body = json!({
            "body": "later",
            "sendAtMs": chrono::Utc::now().timestamp_millis() + 600_000,
            "clientRequestId": Uuid::new_v4(),
        });
        let path = format!("/channels/{}/scheduled-messages", p.room);
        self.call(&p.me.jwt, Method::POST, &path, Some(body)).await
    }

    /// What this door needs before it shuts.
    pub async fn prepare(&self, door: &str, p: &Pair) -> Uuid {
        let (su, ws) = (&self.w.su, self.w.ws);
        match door {
            "message.push_reply" => {
                exec(su, &format!(
                    "INSERT INTO push_dispatch_log (workspace_id, message_id, member_id, apns_status, created_at) \
                     VALUES ('{ws}', '{}', '{}', 200, now() - interval '1 minute')",
                    p.theirs, p.me.id
                ))
                .await;
                p.theirs
            }
            "message.edit" => p.mine,
            "reaction.remove" => {
                let path = format!("/messages/{}/reactions/+1", p.theirs);
                let added = self.call(&p.me.jwt, Method::PUT, &path, None).await;
                assert_eq!(added.status, 200, "{}", added.text);
                p.theirs
            }
            "schedule.rearm" | "schedule.send_now" | "schedule.fire" => {
                let made = self.schedule(p).await;
                assert_eq!(made.status, 201, "{}", made.text);
                let id = id_at(&made.body["scheduledMessage"]["id"]);
                let then = match door {
                    "schedule.rearm" => "status = 'failed', failure_reason = 'send_error'",
                    "schedule.fire" => "send_at = now() - interval '1 second'",
                    _ => "rev = rev",
                };
                exec(
                    su,
                    &format!("UPDATE scheduled_message SET {then} WHERE id = '{id}'"),
                )
                .await;
                id
            }
            // Work that a person starts on a computer of their own.
            "work.shared_pane" | "work.session" => {
                let host = Uuid::new_v4();
                exec(su, &format!(
                    "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, public_key, capabilities, last_seen_at) \
                     VALUES ('{host}', '{ws}', 'member', '{}', 'app', 'my computer', encode(sha256('{host}'::bytea), 'base64'), '{{}}', clock_timestamp())",
                    p.me.id
                ))
                .await;
                host
            }
            _ => p.theirs,
        }
    }

    /// `me` does it.
    pub async fn press(&self, door: &str, p: &Pair, thing: Uuid) -> Reply {
        let new = || json!({"clientMsgId": Uuid::new_v4(), "body": "a new line"});
        let messages = format!("/channels/{}/messages", p.room);
        match door {
            "message.send" => {
                self.call(&p.me.jwt, Method::POST, &messages, Some(new()))
                    .await
            }
            "message.thread_reply" => {
                let mut body = new();
                body["rootId"] = json!(p.theirs);
                self.call(&p.me.jwt, Method::POST, &messages, Some(body))
                    .await
            }
            "message.push_reply" => {
                let token = self.lock_screen_token(p.me.id).await;
                let path = format!("/messages/{thing}/push-reply");
                self.call(&token, Method::POST, &path, Some(new())).await
            }
            "message.dev_connection" => {
                let token = self.dev_token(p.me.id).await;
                self.call(&token, Method::POST, &messages, Some(new()))
                    .await
            }
            "message.human_mcp" => {
                let mut arguments = new();
                arguments["channelId"] = json!(p.room);
                self.tool_of_a_person(p.me.id, "oort_me_post", arguments)
                    .await
            }
            "message.edit" => {
                let path = format!("/messages/{thing}");
                self.call(
                    &p.me.jwt,
                    Method::PATCH,
                    &path,
                    Some(json!({"body": "other words"})),
                )
                .await
            }
            "schedule.create" => self.schedule(p).await,
            "schedule.rearm" => {
                let body = json!({"sendAtMs": chrono::Utc::now().timestamp_millis() + 600_000});
                let path = format!("/scheduled-messages/{thing}");
                self.call(&p.me.jwt, Method::PATCH, &path, Some(body)).await
            }
            "schedule.send_now" => {
                let path = format!("/scheduled-messages/{thing}/send-now");
                self.call(&p.me.jwt, Method::POST, &path, None).await
            }
            "schedule.fire" => self.fire(thing).await,
            "reaction.add" => {
                let path = format!("/messages/{thing}/reactions/+1");
                self.call(&p.me.jwt, Method::PUT, &path, None).await
            }
            "reaction.remove" => {
                let path = format!("/messages/{thing}/reactions/+1");
                self.call(&p.me.jwt, Method::DELETE, &path, None).await
            }
            "pin.add" => {
                let path = format!("/messages/{thing}/pin");
                self.call(&p.me.jwt, Method::PUT, &path, None).await
            }
            "huddle.start" => {
                let path = format!("/channels/{}/huddles", p.room);
                self.call(&p.me.jwt, Method::POST, &path, None).await
            }
            "work.shared_pane" | "work.session" => {
                let mut body = json!({"channelId": p.room, "hostId": thing, "tool": "codex", "label": "please answer me"});
                if door == "work.shared_pane" {
                    body["origin"] = json!("local_pty");
                }
                self.call(&p.me.jwt, Method::POST, "/work-sessions", Some(body))
                    .await
            }
            other => panic!("no way to press {other}"),
        }
    }

    /// One look of the scheduler, answered like a request: 200 when the line went out, 409 with the reason when it did not.
    pub async fn fire(&self, schedule: Uuid) -> Reply {
        let (_keep, stop) = watch::channel(false);
        run_tick(
            &self.w.app,
            &self.state,
            &SchedulerSettings::default(),
            &mut TickMemory::default(),
            &stop,
        )
        .await
        .expect("a look");
        let reason: Option<String> = one(&self.w.su, &format!(
            "SELECT CASE status WHEN 'sent' THEN NULL ELSE concat_ws(' ', status, failure_reason) END FROM scheduled_message WHERE id = '{schedule}'"
        ))
        .await;
        match reason {
            None => reply(200, json!({})),
            Some(reason) => reply(409, json!({"error": {"code": reason}})),
        }
    }

    /// A tool of the person's own MCP, answered like the request behind it.
    pub async fn tool_of_a_person(&self, who: Uuid, name: &str, arguments: Value) -> Reply {
        let token = self.dev_token(who).await;
        self.tool_with(&token, name, arguments).await
    }

    pub async fn tool_with(&self, token: &str, name: &str, arguments: Value) -> Reply {
        let answer: Value = self
            .w
            .http
            .post(format!("{}/v1/mcp/me", self.w.base))
            .header("accept", "application/json, text/event-stream")
            .header("mcp-protocol-version", "2025-11-25")
            .header("mcp-method", "tools/call")
            .header("mcp-name", name)
            .bearer_auth(token)
            .json(&json!({"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": {"name": name, "arguments": arguments}}))
            .send()
            .await
            .expect("tools/call")
            .json()
            .await
            .expect("a JSON-RPC body");
        let said = answer["result"]["structuredContent"].clone();
        assert!(said.is_object(), "{answer}");
        match said["status"].as_u64() {
            Some(status) if answer["result"]["isError"] == json!(true) => {
                reply(status as u16, json!({"error": said["error"]}))
            }
            _ => reply(200, said),
        }
    }

    pub async fn members_line(&self, room: Uuid, author: Uuid) -> Result<(), DbError> {
        let ws = self.w.ws;
        with_tenant_tx(&self.w.app, ws, move |conn| {
            Box::pin(async move {
                let line = line_of(room, author, "a line of the server");
                momo_messaging::send_message_in_tx(conn, ws, line)
                    .await
                    .map(|_| ())
            })
        })
        .await
    }
}

pub fn blocking(ws: Uuid, by: Uuid, whom: Uuid) -> String {
    format!(
        "SELECT set_config('app.workspace_id', '{ws}', true); \
         INSERT INTO member_block (workspace_id, blocker_id, blocked_id) VALUES ('{ws}', '{by}', '{whom}')"
    )
}

pub fn line_of(room: Uuid, author: Uuid, body: &str) -> momo_messaging::NewMessage {
    momo_messaging::NewMessage {
        channel_id: room,
        author_member_id: author,
        message_type: momo_messaging::MessageType::System,
        body: Some(body.to_string()),
        props: json!({}),
        root_id: None,
        reply_to_id: None,
        client_msg_id: Some(Uuid::new_v4()),
        run_id: None,
        hlc_ts: None,
        hlc_count: None,
    }
}

pub fn reply(status: u16, body: Value) -> Reply {
    Reply {
        status,
        text: body.to_string(),
        body,
    }
}

pub fn id_at(value: &Value) -> Uuid {
    serde_json::from_value(value.clone()).unwrap_or_else(|e| panic!("an id, not {value}: {e}"))
}

/// The refusal of the door, whole: nothing in it says why, or whom it is about.
pub fn assert_unavailable(reply: &Reply, what: &str) {
    assert_eq!(
        (reply.status, reply.body["error"]["code"].as_str()),
        (409, Some(CODE)),
        "{what}: {}",
        reply.text
    );
    let error = reply.body["error"].as_object().expect("an error");
    assert_eq!(
        error.len(),
        2,
        "{what}: a code and a sentence, {}",
        reply.text
    );
    let sentence = error["message"]
        .as_str()
        .expect("a sentence")
        .to_lowercase();
    assert!(!sentence.contains("block"), "{what}: {sentence}");
}

impl Rig {
    pub async fn group(&self, by: &Person, with: &[Uuid]) -> Reply {
        let body = json!({"memberIds": with, "clientRequestId": Uuid::new_v4().to_string()});
        self.call(&by.jwt, Method::POST, "/dms/groups", Some(body))
            .await
    }

    pub async fn rooms(&self) -> i64 {
        one(
            &self.w.su,
            &format!(
                "SELECT count(*) FROM channel WHERE workspace_id = '{}'",
                self.w.ws
            ),
        )
        .await
    }
}

// ---- the table of D6 ---------------------------------------------------------------------------------------------

/// Who sits in the room besides me.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Seated {
    Them,
    ThemAndATeamAgent,
    ThemAndAThirdOnesAgent,
    ThemAndAnUnclassifiedAgentOfAThird,
    ThemLeftOverFromAGroup,
    ThemAndAThird,
    ThemAndASuspendedThird,
    ThemSuspended,
    ThemSuspendedInAGroup,
    ThemGone,
    NobodyLeftOfAGroup,
    TheirAgent,
    AnUnclassifiedAgentTheyOwn,
    AnUnclassifiedAgentTheyRegistered,
    AnUnclassifiedAgentTheyConnected,
    ATeamAgentOfTheirs,
    TheirAgentWhileTheyAreSuspended,
    AnUnclassifiedAgentOfTheirsWhileTheyAreSuspended,
    TheirAgentAfterTheyLeft,
    AnAgentThatWasRemoved,
    MyOwnAgent,
}

/// May I write when nothing is between us, and may I when there is?
pub const TABLE: [(Seated, bool, bool); 21] = [
    (Seated::Them, true, false),
    (Seated::ThemAndATeamAgent, true, false),
    (Seated::ThemAndAThirdOnesAgent, true, false),
    (Seated::ThemAndAnUnclassifiedAgentOfAThird, true, false),
    (Seated::ThemLeftOverFromAGroup, true, false),
    (Seated::ThemAndAThird, true, true),
    (Seated::ThemAndASuspendedThird, true, false),
    (Seated::ThemSuspended, false, false),
    (Seated::ThemSuspendedInAGroup, false, false),
    (Seated::ThemGone, false, false),
    (Seated::NobodyLeftOfAGroup, true, true),
    (Seated::TheirAgent, true, false),
    (Seated::AnUnclassifiedAgentTheyOwn, true, false),
    (Seated::AnUnclassifiedAgentTheyRegistered, true, false),
    (Seated::AnUnclassifiedAgentTheyConnected, true, false),
    (Seated::ATeamAgentOfTheirs, true, true),
    (Seated::TheirAgentWhileTheyAreSuspended, false, false),
    (
        Seated::AnUnclassifiedAgentOfTheirsWhileTheyAreSuspended,
        true,
        true,
    ),
    (Seated::TheirAgentAfterTheyLeft, true, true),
    (Seated::AnAgentThatWasRemoved, false, false),
    (Seated::MyOwnAgent, true, true),
];

impl Rig {
    /// The room, once whoever is to be blocked was, and whoever is to go went.
    pub async fn seated(
        &self,
        who: Seated,
        me: &Person,
        them: Uuid,
    ) -> (Uuid, Vec<Uuid>, Vec<Uuid>) {
        let mark = |column: &str| format!("{column} = '{them}'");
        let third = || async { self.person().await.id };
        let (mut suspended, mut gone) = (Vec::new(), Vec::new());
        let (group, seats) = match who {
            Seated::Them => (false, vec![them]),
            Seated::ThemAndATeamAgent => (true, vec![them, self.agent(them).await.id]),
            Seated::ThemAndAThirdOnesAgent => {
                (true, vec![them, self.personal(third().await).await])
            }
            Seated::ThemAndAnUnclassifiedAgentOfAThird => {
                let owner = third().await;
                (
                    true,
                    vec![
                        them,
                        self.pending(&format!("owner_human_id = '{owner}'")).await,
                    ],
                )
            }
            Seated::ThemLeftOverFromAGroup => {
                let left = third().await;
                gone.push(left);
                (true, vec![them, left])
            }
            Seated::ThemAndAThird => (true, vec![them, third().await]),
            Seated::ThemAndASuspendedThird => {
                let away = third().await;
                suspended.push(away);
                (true, vec![them, away])
            }
            Seated::ThemSuspended | Seated::ThemSuspendedInAGroup => {
                suspended.push(them);
                (who == Seated::ThemSuspendedInAGroup, vec![them])
            }
            Seated::ThemGone | Seated::NobodyLeftOfAGroup => {
                gone.push(them);
                (who == Seated::NobodyLeftOfAGroup, vec![them])
            }
            Seated::TheirAgent => (false, vec![self.personal(them).await]),
            Seated::AnUnclassifiedAgentTheyOwn => {
                (false, vec![self.pending(&mark("owner_human_id")).await])
            }
            Seated::AnUnclassifiedAgentTheyRegistered => (
                false,
                vec![self.pending(&mark("registered_by_member_id")).await],
            ),
            Seated::AnUnclassifiedAgentTheyConnected => {
                (false, vec![self.connected_by(them).await])
            }
            Seated::ATeamAgentOfTheirs => (false, vec![self.agent(them).await.id]),
            Seated::TheirAgentWhileTheyAreSuspended => {
                suspended.push(them);
                (false, vec![self.personal(them).await])
            }
            Seated::AnUnclassifiedAgentOfTheirsWhileTheyAreSuspended => {
                suspended.push(them);
                (false, vec![self.pending(&mark("owner_human_id")).await])
            }
            Seated::TheirAgentAfterTheyLeft => {
                gone.push(them);
                (false, vec![self.personal(them).await])
            }
            Seated::AnAgentThatWasRemoved => {
                let agent = self.agent(them).await.id;
                gone.push(agent);
                (false, vec![agent])
            }
            Seated::MyOwnAgent => (false, vec![self.personal(me.id).await]),
        };
        let everybody: Vec<Uuid> = seats.into_iter().chain([me.id]).collect();
        (self.room(group, &everybody).await, suspended, gone)
    }

    /// An agent that runs outside; all that is known is who connected it.
    pub async fn connected_by(&self, who: Uuid) -> Uuid {
        let (su, ws) = (&self.w.su, self.w.ws);
        let id = seat_agent(su, ws, self.w.owner.id, "outside", true)
            .await
            .id;
        exec(su, &format!(
            "UPDATE agent SET classification = NULL, classification_status = 'pending', classification_source = NULL, \
                              classified_at = NULL, owner_human_id = NULL, registered_by_member_id = NULL WHERE member_id = '{id}'; \
             INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, status, pairing_challenge_hash, pairing_expires_at, created_by) \
               VALUES ('{ws}', '{id}', 'pairing_pending', digest('{id}', 'sha256'), now() + interval '5 minutes', '{who}')"
        ))
        .await;
        id
    }
}
