//! #8126 (ADR-0217 증보 2) — calling an agent into a DM two people have: the call waits a day, may be asked again when nobody
//! answered, needs no message, and can be taken back.
//!
//! The real router on a `momo_app` (NOBYPASSRLS) pool, and the notifier's own sweep and push rule on its role. Time is not waited
//! for: the deadlines of a request are moved.
//!
//! | test | goes red if |
//! |---|---|
//! | `a_call_into_a_dm_waits_a_day_and_one_with_a_new_group_fifteen_minutes` | a way of calling takes the other one's time, or a deadline of the four is another |
//! | `a_day_passes_before_the_sweep_ends_it` | the sweep ends it early, or leaves a card, the run or the seat open |
//! | `a_call_that_waits_takes_no_place_of_the_agents` | the held run counts as work, stands in the line, or is told of outside the DM |
//! | `who_called_asks_again_and_the_first_message_is_answered` | the call is another message, the card stands elsewhere, or the old one is not folded |
//! | `the_choice_of_model_comes_along` | the first call's routing is lost, or a choice that is gone is a 500 or spends a yes |
//! | `only_a_call_that_ran_out_is_asked_again` | one of the states before a new request is not looked at |
//! | `a_call_whose_message_is_gone_is_over` | the calling message is not looked at |
//! | `whoever_sits_there_now_is_asked` | the people of the first request are asked |
//! | `three_times_a_day_for_one_call` | the count is missing, counts other calls, or never ends |
//! | `pressed_twice_at_once_is_one_request` | the state is read before the room's lock is held |
//! | `a_call_without_a_message_starts_nothing` | coming in starts work, asked again or not, or the agent reads more than the one line |
//! | `it_passes_what_a_mention_passes` | a gate of a mention's is skipped, or a refusal says which one it was |
//! | `what_is_said_without_a_block_is_said_with_one` | the owner's block is asked before the call that waits, the limit of the day or the size of the room |
//! | `whoever_the_owner_keeps_away_from_is_refused_like_anybody` | the owner's block is not asked, says why it refused, or ends a request from before it (#8175) |
//! | `somebody_else_calls_nobody_there` | the seat, the app session or the kind of the caller is not looked at |
//! | `nobody_to_ask_and_no_room_left` | the number of people or of members is not looked at |
//! | `a_room_that_takes_nothing_new_is_not_called_into` | the door of a shut 1:1 is not asked, or asked after the people |
//! | `whoever_called_takes_it_back` | the cards or the run stay, the agent is told, or a line about stopped work is written |
//! | `two_agents_come_one_after_the_other` | an agent is asked, or a DM with an agent in it is not called into |
//! | `a_new_agent_answers_there_as_the_others_do` | a way in is left out, or one agent that goes on by itself is not enough to leave it as it is (#8097) |
//! | `the_card_says_what_a_screen_draws` | a value is missing, or the list of who is left is not rewritten |
//! | `a_press_on_what_is_over_is_told_how_it_ended` | an ended request is a 403, or somebody else's card is told of |
//! | `one_push_for_each_request` | the line rings, somebody else is rung, or an edit rings |
//! | `making_the_group_again_tells_only_what_making_it_asked` | a later request is answered with it |
//! | `a_request_that_nobody_can_finish_is_over` | a request whose people changed is waited for, or a shut 1:1 or one that ran out is taken for one |
//! | `a_request_for_an_agent_that_is_gone_is_over` | a request whose agent was removed or runs on something else is waited for, or one whose agent rests is taken for one |
//! | `a_call_with_words_takes_the_place_of_one_without` | the person is asked twice, the words are not what the agent answers, or somebody else's words do it |
//! | `whoever_is_not_heard_yet_is_told` | the sender is told nothing, or somebody else is |
//! | `five_requests_a_day` | one way of calling is not counted, or another person's, agent's, room's or day's is |
//! | `after_a_no_a_call_needs_words_for_a_day` | a call without words goes on after a no, or somebody else pays for it |
//! | `an_agent_that_is_put_away_is_not_waited_for` | the archive ends the run and leaves the request open |
//! | `an_archive_that_meets_a_stop_is_run_once_more` | an archive that lost against a stop is a 500 |
//! | `only_the_server_writes_its_own_kinds` | the type is the sender's to choose |
//! | `only_the_server_rewrites_its_own_lines` | an edit, a slice or a delete reaches a line of the server's |
//!
//! Isolated database only: `cargo test -p momo-server --test dm_calls_pg -- --ignored --test-threads=1` with `DATABASE_URL`.

mod common;
#[path = "common/dm_rooms.rs"]
mod dm_rooms;
#[path = "common/moderation_world.rs"]
mod moderation_world;

use std::collections::BTreeSet;

use dm_rooms::{assert_unavailable, id_at, Rig};
use moderation_world::{exec, one, seat_agent, seat_person, Bot, Person, Reply, MCP, PORT_SCOPES};
use momo_db::sqlx;
use momo_db::with_tenant_tx;
use momo_push::{judge_targets, PushReason};
use momo_test_support::{momo_notifier_pool, test_lock};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;

/// 김민수 and 이지은 have a 1:1 with a line of each. 코메토 runs outside and answers through its own port; 루닛 is an agent of the team.
struct Desk {
    rig: Rig,
    minsu: Person,
    jieun: Person,
    cometto: Bot,
    lunit: Bot,
    room: Uuid,
}

impl Desk {
    async fn laid() -> Desk {
        Desk::laid_on(Rig::new().await).await
    }

    async fn laid_on(rig: Rig) -> Desk {
        let (su, ws, owner) = (rig.w.su.clone(), rig.w.ws, rig.w.owner.id);
        let minsu = seat_person(&su, ws, "김민수", "member").await;
        let jieun = seat_person(&su, ws, "이지은", "member").await;
        let lunit = seat_agent(&su, ws, owner, "lunit", false).await;
        let cometto = Bot {
            id: rig.w.bot.id,
            handle: rig.w.bot.handle.clone(),
            bearer: rig.w.bot.bearer.clone(),
        };
        exec(
            &su,
            &format!(
                "UPDATE member SET display_name = '코메토' WHERE id = '{}'; \
                 UPDATE member SET display_name = '루닛' WHERE id = '{}'",
                cometto.id, lunit.id
            ),
        )
        .await;
        let room = rig.conversation(&minsu, jieun.id).await;
        rig.w.say(&minsu.jwt, room, None, "PRIVATE BEFORE").await;
        rig.w.say(&jieun.jwt, room, None, "PRIVATE TOO").await;
        Desk {
            rig,
            minsu,
            jieun,
            cometto,
            lunit,
            room,
        }
    }

    async fn sql(&self, statement: &str) {
        exec(&self.rig.w.su, statement).await;
    }

    async fn read<T>(&self, query: &str) -> T
    where
        T: Send + Unpin + for<'r> sqlx::Decode<'r, sqlx::Postgres> + sqlx::Type<sqlx::Postgres>,
    {
        one(&self.rig.w.su, query).await
    }

    async fn team_agent(&self) -> Bot {
        self.rig.agent(self.rig.w.owner.id).await
    }

    /// An agent that runs outside, on a connection that its owner confirmed.
    async fn outside_agent(&self) -> (Bot, Uuid) {
        let w = &self.rig.w;
        let agent = seat_agent(&w.su, w.ws, w.owner.id, "outside", true).await;
        let link = self.plug_in(agent.id).await;
        (agent, link)
    }

    async fn plug_in(&self, agent: Uuid) -> Uuid {
        let (ws, by) = (self.rig.w.ws, self.rig.w.owner.id);
        let (link, token) = (Uuid::new_v4(), Uuid::new_v4());
        self.sql(&format!(
            "INSERT INTO hosted_agent_connection (id, workspace_id, agent_member_id, status, pairing_consumed_at, detected_at, detected_by, \
                                                  confirmed_by, confirmed_at, approved_channel_ids, approved_scopes, created_by) \
               VALUES ('{link}', '{ws}', '{agent}', 'detected', now(), now(), '{by}', '{by}', now(), ARRAY['{}']::uuid[], {PORT_SCOPES}, '{by}'); \
             INSERT INTO token (id, workspace_id, kind, actor_member_id, token_hash, scopes, label, credential_class, hosted_connection_id, audience, created_by) \
               VALUES ('{token}', '{ws}', 'agent_bearer', '{agent}', digest('{token}', 'sha256'), {PORT_SCOPES}, 'call-test', 'hosted_active', '{link}', '{MCP}', '{by}'); \
             UPDATE hosted_agent_connection SET status = 'active', active_token_id = '{token}', proved_at = now(), proved_by = '{agent}' WHERE id = '{link}'",
            self.rig.w.room
        ))
        .await;
        link
    }

    async fn unplug(&self, link: Uuid) {
        self.sql(&format!(
            "UPDATE hosted_agent_connection SET status = 'expired', active_token_id = NULL WHERE id = '{link}'"
        ))
        .await;
    }

    /// Another 1:1 of the two is the same one, so a room of theirs that is seated by hand.
    async fn another_room(&self, people: &[&Person]) -> Uuid {
        let seats: Vec<Uuid> = people.iter().map(|person| person.id).collect();
        self.rig.room(people.len() > 2, &seats).await
    }

    async fn call(&self, token: &str, room: Uuid, agent: Uuid) -> Reply {
        let path = format!("/channels/{room}/dm-agents");
        let body = json!({"agentMemberId": agent});
        self.rig.call(token, Method::POST, &path, Some(body)).await
    }

    async fn again(&self, token: &str, room: Uuid, request: Uuid) -> Reply {
        let path = format!("/channels/{room}/dm-agent-requests/{request}/again");
        self.rig.call(token, Method::POST, &path, None).await
    }

    /// `who` calls the agent with an `@`: the message, and the request it raised.
    async fn mention(&self, who: &Person, room: Uuid, agent: &Bot) -> (Uuid, Uuid) {
        let line = format!("@{} 이거 봐 줘", agent.handle);
        let said = self.rig.w.say(&who.jwt, room, None, &line).await;
        let request = self
            .newest(room, agent.id)
            .await
            .expect("a mention raises a request");
        (said, request)
    }

    /// `who` names the agent, and what they are told about it.
    async fn say_to(&self, who: &Person, room: Uuid, agent: &Bot, id: Uuid) -> (Uuid, Value) {
        let path = format!("/channels/{room}/messages");
        let body =
            json!({"clientMsgId": id, "body": format!("@{} 내일 회의 정리해 줘", agent.handle)});
        let sent = self
            .rig
            .call(&who.jwt, Method::POST, &path, Some(body))
            .await;
        assert_eq!(sent.status, 201, "{}", sent.text);
        (id_at(&sent.body["id"]), sent.body["notDeliveredTo"].clone())
    }

    async fn take_back(&self, who: &Person, request: Uuid) {
        let run = self.held_run(request).await.0;
        let stop = self.stop(who, run).await;
        assert_eq!(stop.status, 200, "{}", stop.text);
    }

    /// The cards for this agent that are open in the room, by whom they ask.
    async fn open_cards(&self, room: Uuid, agent: Uuid) -> Vec<String> {
        self.read(&format!(
            "SELECT COALESCE(array_agg(a.payload->'action'->'pins'->>'target' ORDER BY a.payload->'action'->'pins'->>'target'), '{{}}') FROM approval a \
               JOIN dm_agent_admission d ON d.id::text = a.payload->>'dm_admission_id' \
              WHERE d.channel_id = '{room}' AND d.agent_member_id = '{agent}' AND a.status = 'pending'"
        ))
        .await
    }

    async fn newest(&self, room: Uuid, agent: Uuid) -> Option<Uuid> {
        self.read(&format!(
            "SELECT (SELECT id FROM dm_agent_admission WHERE channel_id = '{room}' AND agent_member_id = '{agent}' ORDER BY created_at DESC LIMIT 1)"
        ))
        .await
    }

    async fn requests(&self, room: Uuid) -> i64 {
        self.read(&format!(
            "SELECT count(*) FROM dm_agent_admission WHERE channel_id = '{room}'"
        ))
        .await
    }

    async fn card(&self, request: Uuid, person: Uuid) -> (Uuid, Uuid) {
        sqlx::query_as(
            "SELECT id, request_message_id FROM approval WHERE payload->>'dm_admission_id' = $1 AND payload->'action'->'pins'->>'target' = $2",
        )
        .bind(request.to_string())
        .bind(person.to_string())
        .fetch_one(&self.rig.w.su)
        .await
        .expect("a card for this person")
    }

    async fn decide(&self, token: &str, approval: Uuid, yes: bool) -> Reply {
        let path = format!("/approvals/{approval}/decision");
        let body =
            json!({"approvalId": approval, "approve": yes, "clientDecisionId": Uuid::new_v4()});
        self.rig.call(token, Method::POST, &path, Some(body)).await
    }

    /// `who` presses the card that asks them.
    async fn press(&self, who: &Person, request: Uuid, yes: bool) -> Reply {
        let (approval, _) = self.card(request, who.id).await;
        self.decide(&who.jwt, approval, yes).await
    }

    async fn yes(&self, who: &Person, request: Uuid) {
        let reply = self.press(who, request, true).await;
        assert_eq!(
            (reply.status, reply.body["status"].as_str()),
            (200, Some("approved")),
            "{}",
            reply.text
        );
    }

    async fn props(&self, message: Uuid) -> Value {
        self.read(&format!("SELECT props FROM message WHERE id = '{message}'"))
            .await
    }

    /// The states of the request's cards as the cards say them, in the order of the people's ids.
    async fn cards(&self, request: Uuid) -> String {
        self.read(&format!(
            "SELECT string_agg(concat_ws('/', a.status::text, m.props->>'status'), ' ' ORDER BY a.payload->'action'->'pins'->>'target') \
               FROM approval a JOIN message m ON m.id = a.request_message_id WHERE a.payload->>'dm_admission_id' = '{request}'"
        ))
        .await
    }

    async fn held_run(&self, request: Uuid) -> (Uuid, String) {
        sqlx::query_as(
            "SELECT id, status::text FROM agent_run WHERE input->>'dm_admission_id' = $1",
        )
        .bind(request.to_string())
        .fetch_one(&self.rig.w.su)
        .await
        .expect("the run that holds a request")
    }

    async fn stop(&self, who: &Person, run: Uuid) -> Reply {
        let path = format!("/agent-runs/{run}/cancel");
        self.rig.call(&who.jwt, Method::POST, &path, None).await
    }

    /// How often whoever looks at this message was told that it is another one now.
    async fn told_anew(&self, message: Uuid) -> i64 {
        self.read(&format!(
            "SELECT count(*) FROM outbox WHERE kind = 'broadcast' AND payload->'data'->>'type' = 'message.edited' AND payload::text ILIKE '%{message}%'"
        ))
        .await
    }

    /// The request is over for everybody: its cards, the run that held it and the request itself.
    async fn assert_called_off(&self, what: &str, request: Uuid, cards: &str) {
        assert_eq!(self.cards(request).await, cards, "{what}");
        assert_eq!(self.held_run(request).await.1, "cancelled", "{what}");
        let open: bool = self
            .read(&format!(
                "SELECT admitted_at IS NULL AND revoked_at IS NULL FROM dm_agent_admission WHERE id = '{request}'"
            ))
            .await;
        assert!(!open, "{what}");
    }

    /// As if this much had gone by since the request was made.
    async fn time_passes(&self, request: Uuid, by: &str) {
        self.sql(&format!(
            "UPDATE dm_agent_admission SET expires_at = expires_at - interval '{by}' WHERE id = '{request}'; \
             UPDATE approval SET expires_at = expires_at - interval '{by}' WHERE payload->>'dm_admission_id' = '{request}'; \
             UPDATE agent_run SET deadline_at = deadline_at - interval '{by}' WHERE input->>'dm_admission_id' = '{request}' AND deadline_at IS NOT NULL"
        ))
        .await;
    }

    /// The request, its cards and the run that holds it end together, this long after it was made, and the card says so.
    async fn assert_waits(&self, what: &str, request: Uuid, (seconds, words): (i64, &str)) {
        let seen: Value = self
            .read(&format!(
                "SELECT jsonb_build_object( \
                   'waits', round(extract(epoch FROM d.expires_at - d.created_at)), \
                   'run', r.deadline_at = d.expires_at, \
                   'cards', (SELECT bool_and(a.expires_at = d.expires_at AND m.props->'expires_at_ms' = to_jsonb(floor(extract(epoch FROM d.expires_at) * 1000)::bigint)) \
                               FROM approval a JOIN message m ON m.id = a.request_message_id WHERE a.payload->>'dm_admission_id' = d.id::text), \
                   'said', (SELECT min(m.props->>'summary') FROM approval a JOIN message m ON m.id = a.request_message_id \
                             WHERE a.payload->>'dm_admission_id' = d.id::text)) \
                   FROM dm_agent_admission d JOIN agent_run r ON r.input->>'dm_admission_id' = d.id::text WHERE d.id = '{request}'"
            ))
            .await;
        // The two clocks are the server's and the database's.
        let waits = seen["waits"].as_i64().expect("seconds");
        assert!((waits - seconds).abs() <= 300, "{what}: {seen}");
        assert_eq!(
            (&seen["run"], &seen["cards"]),
            (&json!(true), &json!(true)),
            "{what}: {seen}"
        );
        let said = seen["said"].as_str().expect("a sentence");
        assert!(said.contains(words), "{what}: {seen}");
    }

    /// Nobody answered in time, and nothing came by to close it yet.
    async fn runs_out(&self, request: Uuid) {
        self.time_passes(request, "25 hours").await;
    }

    async fn sweep(&self) {
        momo_notifier::approval_sweep::sweep_expired_approvals(&momo_notifier_pool().await, 500)
            .await
            .expect("the sweep of the notifier");
    }

    /// Whom this message rings now, by the notifier's own rule.
    async fn rung_by(&self, message: Uuid) -> Vec<(Uuid, PushReason, Option<Uuid>)> {
        let notifier = momo_notifier_pool().await;
        let mut conn = notifier.acquire().await.expect("the notifier");
        momo_test_support::bind_workspace(&mut conn, self.rig.w.ws).await;
        judge_targets(&mut conn, self.rig.w.ws, message)
            .await
            .expect("judge")
            .into_iter()
            .map(|target| (target.member_id, target.reason, target.approval_id))
            .collect()
    }

    /// Each of these is asked by a card of their own, and it rings them and nobody else.
    async fn rings_whom_it_asks(&self, request: Uuid, asked: &[&Person]) {
        for who in asked {
            let (approval, card) = self.card(request, who.id).await;
            assert_eq!(
                self.rung_by(card).await,
                [(who.id, PushReason::ApprovalRequest, Some(approval))]
            );
        }
    }

    async fn gets_a_phone(&self, who: &Person) {
        let (device, ws, person) = (Uuid::new_v4(), self.rig.w.ws, who.id);
        self.sql(&format!(
            "INSERT INTO device (id, workspace_id, member_id, platform) VALUES ('{device}', '{ws}', '{person}', 'ios'); \
             INSERT INTO push_token (workspace_id, device_id, member_id, apns_token, env, topic) \
               VALUES ('{ws}', '{device}', '{person}', 'tok-{}', 'sandbox', 'com.oort.app')",
            device.simple()
        ))
        .await;
    }

    async fn sits(&self, room: Uuid, agent: Uuid) -> bool {
        self.read(&format!(
            "SELECT EXISTS (SELECT 1 FROM membership WHERE channel_id = '{room}' AND member_id = '{agent}' AND left_at IS NULL)"
        ))
        .await
    }

    /// The messages that woke this agent.
    async fn woken_by(&self, agent: Uuid) -> Vec<Uuid> {
        sqlx::query_scalar(
            "SELECT trigger_message_id FROM agent_run WHERE agent_member_id = $1 AND trigger_message_id IS NOT NULL ORDER BY created_at",
        )
        .bind(agent)
        .fetch_all(&self.rig.w.su)
        .await
        .expect("runs")
    }

    /// The last line of the room.
    async fn last(&self, room: Uuid) -> (Uuid, String, Option<String>) {
        sqlx::query_as(
            "SELECT id, type::text, body FROM message WHERE channel_id = $1 ORDER BY seq DESC LIMIT 1",
        )
        .bind(room)
        .fetch_one(&self.rig.w.su)
        .await
        .expect("a last line")
    }

    async fn what_the_agent_reads(&self, room: Uuid, agent: Uuid) -> Vec<String> {
        momo_db::tenant::REQUEST_AGENT_MEMBER
            .scope(
                agent,
                with_tenant_tx(&self.rig.w.app, self.rig.w.ws, move |conn| {
                    Box::pin(async move {
                        Ok(sqlx::query_scalar(
                            "SELECT COALESCE(body, '') FROM message WHERE channel_id = $1 ORDER BY seq",
                        )
                        .bind(room)
                        .fetch_all(conn)
                        .await?)
                    })
                }),
            )
            .await
            .expect("read as the agent")
    }
}

fn request_of(reply: &Reply) -> Uuid {
    id_at(&reply.body["request"]["admissionId"])
}

fn assert_made(reply: &Reply) -> Uuid {
    assert_eq!(
        (reply.status, &reply.body["status"], &reply.body["created"]),
        (201, &json!("waiting"), &json!(true)),
        "{}",
        reply.text
    );
    request_of(reply)
}

fn assert_code(reply: &Reply, status: u16, code: &str) {
    assert_eq!(
        (reply.status, reply.body["error"]["code"].as_str()),
        (status, Some(code)),
        "{}",
        reply.text
    );
}

// ---- time --------------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_into_a_dm_waits_a_day_and_one_with_a_new_group_fifteen_minutes() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (third, fourth) = (d.team_agent().await, d.team_agent().await);
    let haneul = d.rig.person().await;

    let (_, by_mention) = d.mention(&d.minsu, d.room, &d.cometto).await;
    let without_words = assert_made(&d.call(&d.minsu.jwt, d.room, d.lunit.id).await);
    let (_, first) = d.mention(&d.minsu, d.room, &third).await;
    d.runs_out(first).await;
    let asked_again = assert_made(&d.again(&d.minsu.jwt, d.room, first).await);

    // A group that is made with an agent, the same group called into afterwards, and its first request asked again.
    let made = d
        .rig
        .group(&d.minsu, &[d.jieun.id, haneul.id, fourth.id])
        .await;
    assert_eq!(made.status, 201, "{}", made.text);
    let group = id_at(&made.body["channel"]["id"]);
    let with_the_group = id_at(&made.body["agentRequests"][0]["admissionId"]);
    let (_, in_a_group) = d.mention(&d.minsu, group, &d.lunit).await;

    let day = (24 * 60 * 60, "하루가 지나면");
    for (what, request, time) in [
        ("by a mention", by_mention, day),
        ("without a message", without_words, day),
        ("asked again", asked_again, day),
        ("in a group that is there", in_a_group, day),
        (
            "with a new group",
            with_the_group,
            (15 * 60, "15분이 지나면"),
        ),
    ] {
        d.assert_waits(what, request, time).await;
    }
    d.runs_out(with_the_group).await;
    let group_again = assert_made(&d.again(&d.minsu.jwt, group, with_the_group).await);
    d.assert_waits("a group's request, asked again", group_again, day)
        .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_day_passes_before_the_sweep_ends_it() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let request = assert_made(&d.call(&d.minsu.jwt, d.room, d.lunit.id).await);
    d.time_passes(request, "23 hours 50 minutes").await;
    d.sweep().await;
    assert_eq!(d.cards(request).await, "pending/pending");
    assert_eq!(d.held_run(request).await.1, "awaiting_approval");
    let still = d.call(&d.minsu.jwt, d.room, d.lunit.id).await;
    assert_eq!((still.status, request_of(&still)), (200, request));

    d.time_passes(request, "20 minutes").await;
    d.sweep().await;
    assert_eq!(d.cards(request).await, "expired/expired");
    assert_eq!(d.held_run(request).await.1, "timed_out");
    let late = d.press(&d.jieun, request, true).await;
    assert_eq!(
        (late.status, late.body["status"].as_str()),
        (409, Some("expired")),
        "{}",
        late.text
    );
    assert!(!d.sits(d.room, d.lunit.id).await);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_that_waits_takes_no_place_of_the_agents() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (w, agent) = (&d.rig.w, d.cometto.id);
    let another = d.another_room(&[&d.minsu, &d.jieun]).await;
    d.mention(&d.minsu, d.room, &d.cometto).await;
    assert_made(&d.call(&d.minsu.jwt, another, agent).await);

    let ws = w.ws;
    let live = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move { momo_agent::live_run_count_in_tx(conn, ws, agent).await })
    })
    .await
    .expect("count what runs");
    assert_eq!(live, 0, "nothing runs while people are asked");

    // Somebody asks 코메토 for work in a channel. Nothing is before it, and only this run is told of there.
    let line = format!("@{} help", d.cometto.handle);
    let said = w.say(&w.member.jwt, w.room, None, &line).await;
    let run: Uuid = d
        .read(&format!(
            "SELECT id FROM agent_run WHERE trigger_message_id = '{said}'"
        ))
        .await;
    let ahead = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            Ok(momo_outbox::turns_ahead_for_runs_in_tx(conn, ws, &[(run, agent)]).await?)
        })
    })
    .await
    .expect("count the line");
    assert_eq!(ahead.get(&run).copied().unwrap_or(0), 0, "{ahead:?}");
    let running = d
        .rig
        .call(
            &w.other_member.jwt,
            Method::GET,
            "/agent-runs?state=active",
            None,
        )
        .await;
    assert_eq!(running.status, 200, "{}", running.text);
    let entry = running.body["agents"]
        .as_array()
        .expect("agents")
        .iter()
        .find(|entry| id_at(&entry["agentMemberId"]) == agent)
        .cloned()
        .expect("the agent that has work here");
    assert_eq!(entry["activeTotal"], json!(1), "{entry}");
    let lease = w.claim().await;
    w.finish(&lease).await;

    // The two who are asked see their request among what waits, as they did.
    let waiting = d
        .rig
        .call(&d.jieun.jwt, Method::GET, "/agent-runs?state=active", None)
        .await;
    assert_eq!(
        waiting.body["agents"][0]["visible"]["awaitingApproval"],
        json!(2),
        "{}",
        waiting.text
    );
}

// ---- again -------------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn who_called_asks_again_and_the_first_message_is_answered() {
    let _guard = test_lock().await;
    for swept in [false, true] {
        let d = Desk::laid().await;
        let (said, first) = d.mention(&d.minsu, d.room, &d.cometto).await;
        d.rig
            .w
            .say(&d.jieun.jwt, d.room, None, "잠깐 나가 있을게요")
            .await;
        d.runs_out(first).await;
        if swept {
            d.sweep().await;
        }

        let reply = d.again(&d.minsu.jwt, d.room, first).await;
        let second = assert_made(&reply);
        assert_ne!(second, first);
        let (approval, card) = d.card(second, d.jieun.id).await;
        let request = &reply.body["request"];
        assert_eq!(
            (
                id_at(&request["agentMemberId"]),
                id_at(&request["requestedByMemberId"])
            ),
            (d.cometto.id, d.minsu.id)
        );
        assert_eq!(request["waitingMemberIds"], json!([d.jieun.id]));
        assert_eq!(request["approvalIds"], json!([approval]));
        assert_eq!(id_at(&request["runId"]), d.held_run(second).await.0);
        assert_eq!(d.last(d.room).await.0, card, "the new card stands last");

        // The one before it has ended as the sweep ends one, and says which took its place.
        assert_eq!(d.cards(first).await, "expired/expired", "swept: {swept}");
        assert_eq!(d.held_run(first).await.1, "timed_out");
        let old = d.props(d.card(first, d.jieun.id).await.1).await;
        assert_eq!(old["superseded_by"], json!(second), "{old}");
        assert!(d.props(card).await.get("superseded_by").is_none());
        let shown: i64 = d
            .read(&format!(
                "SELECT count(*) FROM outbox WHERE kind = 'broadcast' AND payload->'data'->>'type' = 'message.edited' \
                    AND payload::text ILIKE '%superseded_by%{second}%'"
            ))
            .await;
        assert_eq!(shown, 1, "whoever looks at the old card is told");
        let audited: Value = d
            .read(&format!(
                "SELECT detail FROM audit_log WHERE action = 'dm.agent.admission_requested' AND target_id = '{second}'"
            ))
            .await;
        assert_eq!(audited["again_of"], json!(first), "{audited}");

        // 코메토 comes in and answers what it was called with.
        d.yes(&d.jieun, second).await;
        assert!(d.sits(d.room, d.cometto.id).await);
        assert_eq!(d.woken_by(d.cometto.id).await, [said]);
        let lease = d.rig.w.claim().await;
        let answer = d.rig.w.finish(&lease).await;
        let answers: Uuid = d
            .read(&format!(
                "SELECT r.trigger_message_id FROM message m JOIN agent_run r ON r.id = m.run_id WHERE m.id = '{answer}' AND m.channel_id = '{}'",
                d.room
            ))
            .await;
        assert_eq!(answers, said);
        let read = d.what_the_agent_reads(d.room, d.cometto.id).await;
        assert!(
            !read.iter().any(|line| line.contains("PRIVATE")),
            "{read:?}"
        );
        assert!(!read.iter().any(|line| line.contains("잠깐")), "{read:?}");

        let there = d.again(&d.minsu.jwt, d.room, second).await;
        assert_eq!(
            (there.status, &there.body["status"], &there.body["request"]),
            (200, &json!("joined"), &Value::Null),
            "{}",
            there.text
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_choice_of_model_comes_along() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let path = format!("/channels/{}/messages", d.room);
    let body = json!({
        "clientMsgId": Uuid::new_v4(),
        "body": format!("@{} 정리해 줘", d.lunit.handle),
        "routing": {"model": "m"},
    });
    let sent = d
        .rig
        .call(&d.minsu.jwt, Method::POST, &path, Some(body))
        .await;
    assert_eq!(sent.status, 201, "{}", sent.text);
    let first = d.newest(d.room, d.lunit.id).await.expect("a request");
    d.runs_out(first).await;
    let second = assert_made(&d.again(&d.minsu.jwt, d.room, first).await);
    let held: Value = d
        .read(&format!(
            "SELECT input->'routing' FROM agent_run WHERE input->>'dm_admission_id' = '{second}'"
        ))
        .await;
    assert_eq!(held["model"], "m", "{held}");

    // The choice is taken off the list while people are asked: nobody's yes is spent on a turn that cannot start.
    let model = |name: &str| {
        format!(
            "UPDATE agent SET model = '{name}' WHERE member_id = '{}'",
            d.lunit.id
        )
    };
    d.sql(&model("another")).await;
    let refused = d.press(&d.jieun, second, true).await;
    assert_eq!(refused.status, 403, "{}", refused.text);
    assert_eq!(d.cards(second).await, "pending/pending");
    let gone = d.call(&d.minsu.jwt, d.room, d.lunit.id).await;
    assert_eq!(gone.status, 200, "it still waits: {}", gone.text);
    d.runs_out(second).await;
    assert_code(
        &d.again(&d.minsu.jwt, d.room, second).await,
        409,
        "dm_agent_not_callable",
    );
    d.time_passes(second, "-25 hours").await;

    d.sql(&model("m")).await;
    d.yes(&d.jieun, second).await;
    let turn: Value = d
        .read(&format!(
            "SELECT input->'routing' FROM agent_run WHERE agent_member_id = '{}' AND trigger_message_id IS NOT NULL",
            d.lunit.id
        ))
        .await;
    assert_eq!(turn["model"], "m", "{turn}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_a_call_that_ran_out_is_asked_again() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let seen = || d.rig.seen_in(d.room);
    for how in [
        "it waits",
        "somebody said no",
        "it was taken back",
        "it came in and was shown out",
        "another call for the agent waits",
    ] {
        let agent = d.team_agent().await;
        let (_, request) = d.mention(&d.minsu, d.room, &agent).await;
        let code = match how {
            "it waits" => "dm_agent_request_waiting",
            "somebody said no" => {
                let no = d.press(&d.jieun, request, false).await;
                assert_eq!(no.body["status"], "rejected", "{}", no.text);
                "dm_agent_request_not_expired"
            }
            "it was taken back" => {
                let run = d.held_run(request).await.0;
                let stop = d.stop(&d.minsu, run).await;
                assert_eq!(stop.status, 200, "{}", stop.text);
                "dm_agent_request_not_expired"
            }
            "it came in and was shown out" => {
                d.yes(&d.jieun, request).await;
                let path = format!("/channels/{}/dm-agents/{}", d.room, agent.id);
                let out = d.rig.call(&d.jieun.jwt, Method::DELETE, &path, None).await;
                assert_eq!(out.status, 200, "{}", out.text);
                "dm_agent_request_not_expired"
            }
            _ => {
                d.runs_out(request).await;
                d.sweep().await;
                d.mention(&d.minsu, d.room, &agent).await;
                "dm_agent_request_waiting"
            }
        };
        let before = seen().await;
        let refused = d.again(&d.minsu.jwt, d.room, request).await;
        assert_eq!(
            (refused.status, refused.body["error"]["code"].as_str()),
            (409, Some(code)),
            "{how}: {}",
            refused.text
        );
        assert_eq!(seen().await, before, "{how}: nothing is written");
        if how == "somebody said no" {
            // Nobody is held out the same card again. A new message with an `@` is another matter.
            assert_code(
                &d.call(&d.minsu.jwt, d.room, agent.id).await,
                409,
                "dm_agent_request_declined",
            );
            assert_ne!(d.mention(&d.minsu, d.room, &agent).await.1, request);
        }
    }

    // It ran out, and it is the caller's to ask again: not the asked one's, not an owner's, and only there.
    let (_, request) = d.mention(&d.minsu, d.room, &d.lunit).await;
    d.runs_out(request).await;
    let before = seen().await;
    assert_code(
        &d.again(&d.jieun.jwt, d.room, request).await,
        403,
        "dm_agent_request_not_yours",
    );
    let outside = d.again(&d.rig.w.owner.jwt, d.room, request).await;
    assert_eq!(outside.status, 404, "{}", outside.text);
    assert_eq!(outside.body["error"]["code"], Value::Null);
    let elsewhere = d.another_room(&[&d.minsu, &d.jieun]).await;
    for (room, asked) in [(elsewhere, request), (d.room, Uuid::new_v4())] {
        assert_code(
            &d.again(&d.minsu.jwt, room, asked).await,
            404,
            "dm_agent_request_not_found",
        );
    }
    assert_eq!(seen().await, before, "nothing is written");
    assert_made(&d.again(&d.minsu.jwt, d.room, request).await);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_whose_message_is_gone_is_over() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    for swept in [false, true] {
        let agent = d.team_agent().await;
        let (said, request) = d.mention(&d.minsu, d.room, &agent).await;
        d.runs_out(request).await;
        if swept {
            d.sweep().await;
        }
        let path = format!("/messages/{said}");
        let gone = d.rig.call(&d.minsu.jwt, Method::DELETE, &path, None).await;
        assert!(gone.status < 300, "{}", gone.text);
        // One that was still open when its message went ended with it. One that had ended has nothing to answer any more.
        let code = if swept {
            "dm_agent_call_deleted"
        } else {
            "dm_agent_request_not_expired"
        };
        let before = d.rig.seen_in(d.room).await;
        assert_code(&d.again(&d.minsu.jwt, d.room, request).await, 409, code);
        assert_eq!(d.rig.seen_in(d.room).await, before);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_sits_there_now_is_asked() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (haneul, sora) = (d.rig.person().await, d.rig.person().await);
    let room = d.another_room(&[&d.minsu, &d.jieun, &haneul, &sora]).await;
    let (_, first) = d.mention(&d.minsu, room, &d.lunit).await;
    d.yes(&d.jieun, first).await;
    d.runs_out(first).await;
    d.sweep().await;
    // 하늘 left the conversation and 소라 is away. 지은's yes was for the first request.
    let path = format!("/channels/{room}/members/me");
    let left = d.rig.call(&haneul.jwt, Method::DELETE, &path, None).await;
    assert!(left.status < 300, "{}", left.text);
    d.rig.suspend(sora.id).await;

    let reply = d.again(&d.minsu.jwt, room, first).await;
    let second = assert_made(&reply);
    assert_eq!(
        reply.body["request"]["waitingMemberIds"],
        json!([d.jieun.id])
    );
    let asked: Vec<Uuid> = d
        .read(&format!(
            "SELECT required_human_ids FROM dm_agent_admission WHERE id = '{second}'"
        ))
        .await;
    assert_eq!(asked, [d.jieun.id]);
    d.yes(&d.jieun, second).await;
    assert!(d.sits(room, d.lunit.id).await);

    // Nobody is left to ask.
    let (_, alone) = d.mention(&d.minsu, d.room, &d.cometto).await;
    d.runs_out(alone).await;
    d.rig.depart(d.jieun.id).await;
    let nobody = d.again(&d.minsu.jwt, d.room, alone).await;
    assert_unavailable(&nobody, "a 1:1 whose other side left");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn three_times_a_day_for_one_call() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (_, mut request) = d.mention(&d.minsu, d.room, &d.lunit).await;
    let first = request;
    for _ in 0..3 {
        d.runs_out(request).await;
        request = assert_made(&d.again(&d.minsu.jwt, d.room, request).await);
    }
    d.runs_out(request).await;
    let before = d.rig.seen_in(d.room).await;
    for asked in [request, first] {
        assert_code(
            &d.again(&d.minsu.jwt, d.room, asked).await,
            409,
            "dm_agent_request_limit",
        );
    }
    assert_eq!(d.rig.seen_in(d.room).await, before);

    // Another call has its own three, and a day later this one has them again.
    let (_, other) = d.mention(&d.minsu, d.room, &d.cometto).await;
    d.runs_out(other).await;
    assert_made(&d.again(&d.minsu.jwt, d.room, other).await);
    d.sql(&format!(
        "UPDATE dm_agent_admission SET created_at = created_at - interval '25 hours' WHERE channel_id = '{}' AND agent_member_id = '{}'",
        d.room, d.lunit.id
    ))
    .await;
    assert_made(&d.again(&d.minsu.jwt, d.room, request).await);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn pressed_twice_at_once_is_one_request() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let of_two = |one: &Reply, other: &Reply| {
        let mut statuses = [one.status, other.status];
        statuses.sort_unstable();
        assert_eq!(statuses, [200, 201], "{}\n{}", one.text, other.text);
        assert_eq!(request_of(one), request_of(other));
        request_of(one)
    };
    for round in 0..5 {
        let agent = d.team_agent().await;
        let before = d.requests(d.room).await;
        let (one, other) = tokio::join!(
            d.call(&d.minsu.jwt, d.room, agent.id),
            d.call(&d.minsu.jwt, d.room, agent.id)
        );
        let request = of_two(&one, &other);
        assert_eq!(d.requests(d.room).await, before + 1, "round {round}");

        d.runs_out(request).await;
        if round % 2 == 0 {
            d.sweep().await;
        }
        let (one, other) = tokio::join!(
            d.again(&d.minsu.jwt, d.room, request),
            d.again(&d.minsu.jwt, d.room, request)
        );
        let second = of_two(&one, &other);
        assert_eq!(d.requests(d.room).await, before + 2, "round {round}");

        // The old card is pressed late while the call is asked again: each is done, in whichever order.
        d.runs_out(second).await;
        let (again, late) = tokio::join!(
            d.again(&d.minsu.jwt, d.room, second),
            d.press(&d.jieun, second, true)
        );
        assert_made(&again);
        assert!([200, 409].contains(&late.status), "{}", late.text);
        assert_eq!(late.body["status"], "expired", "{}", late.text);
        assert!(!d.sits(d.room, agent.id).await);
    }
}

// ---- without a message -------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_without_a_message_starts_nothing() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    for (agent, called) in [
        (&d.cometto, "김민수님이 코메토를 불렀어요"),
        (&d.lunit, "김민수님이 루닛을 불렀어요"),
    ] {
        let room = d.another_room(&[&d.minsu, &d.jieun]).await;
        d.rig.w.say(&d.jieun.jwt, room, None, "PRIVATE").await;
        let reply = d.call(&d.minsu.jwt, room, agent.id).await;
        let request = assert_made(&reply);
        let line: Value = d
            .read(&format!(
                "SELECT jsonb_build_object('type', m.type, 'body', m.body, 'kind', m.props->>'kind', 'by', m.author_member_id, 'agent', m.props->>'agent_member_id') \
                   FROM dm_agent_admission d JOIN message m ON m.id = d.trigger_message_id WHERE d.id = '{request}'"
            ))
            .await;
        assert_eq!(
            line,
            json!({"type": "system", "body": called, "kind": "agent_invited", "by": d.minsu.id, "agent": agent.id})
        );
        assert_eq!(d.last(room).await.0, d.card(request, d.jieun.id).await.1);
        let asked = &reply.body["request"];
        assert_eq!(asked["waitingMemberIds"], json!([d.jieun.id]));
        assert_eq!(asked["requestedByMemberId"], json!(d.minsu.id));
        let left =
            asked["expiresAtMs"].as_i64().expect("a time") - chrono::Utc::now().timestamp_millis();
        assert!((left - 86_400_000).abs() < 300_000, "{left}");

        // Pressed again, by either of the two, it is the same request and nothing is written.
        let before = d.rig.seen_in(room).await;
        for who in [&d.minsu, &d.jieun] {
            let same = d.call(&who.jwt, room, agent.id).await;
            assert_eq!(
                (same.status, &same.body["created"], &same.body["request"]),
                (200, &json!(false), asked),
                "{}",
                same.text
            );
        }
        assert_eq!(d.rig.seen_in(room).await, before);
        assert!(!d.sits(room, agent.id).await);

        // Nobody answers, and it is asked again: it still is a call without a message.
        d.runs_out(request).await;
        let request = assert_made(&d.again(&d.minsu.jwt, room, request).await);
        d.yes(&d.jieun, request).await;
        assert!(d.sits(room, agent.id).await);
        assert_eq!(d.held_run(request).await.1, "succeeded");
        assert!(d.woken_by(agent.id).await.is_empty());
        let jobs: i64 = d
            .read(&format!(
                "SELECT count(*) FROM outbox WHERE kind = 'agent_job' AND payload::text ILIKE '%{room}%'"
            ))
            .await;
        assert_eq!(jobs, 0, "coming in is no work");
        assert_eq!(d.what_the_agent_reads(room, agent.id).await, [called]);

        let there = d.call(&d.jieun.jwt, room, agent.id).await;
        assert_eq!(
            (there.status, &there.body["status"], &there.body["request"]),
            (200, &json!("joined"), &Value::Null),
            "{}",
            there.text
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_the_owner_keeps_away_from_is_refused_like_anybody() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (w, owner) = (&d.rig.w, d.rig.w.member.id);
    let own = d.rig.personal(owner).await;
    let closed = d.rig.personal(owner).await;
    d.sql(&format!(
        "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) VALUES ('{}', '{own}', '{owner}', now())",
        w.ws
    ))
    .await;
    let asked_before = d.call(&d.minsu.jwt, d.room, own).await;
    assert_made(&asked_before);
    let request = d.newest(d.room, own).await.expect("a request");

    d.rig.block(owner, d.minsu.id).await;
    let another = d.another_room(&[&d.minsu, &d.jieun]).await;
    let before = d.rig.seen_in(another).await;
    let refused = d.call(&d.minsu.jwt, another, own).await;
    assert_code(&refused, 409, "dm_agent_not_callable");
    assert_eq!(
        refused.text,
        d.call(&d.minsu.jwt, another, closed).await.text
    );
    assert_eq!(d.rig.seen_in(another).await, before, "nothing is written");
    let handle: String = d
        .read(&format!("SELECT handle FROM member WHERE id = '{own}'"))
        .await;
    w.say(&d.minsu.jwt, another, None, &format!("@{handle} 와 줘"))
        .await;
    assert_eq!(d.requests(another).await, 0);
    assert_made(&d.call(&d.jieun.jwt, another, own).await);

    // What was asked before the block goes on.
    d.yes(&d.jieun, request).await;
    let seated: bool = d
        .read(&format!(
            "SELECT EXISTS (SELECT 1 FROM membership WHERE channel_id = '{}' AND member_id = '{own}' AND left_at IS NULL)",
            d.room
        ))
        .await;
    assert!(seated);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_is_said_without_a_block_is_said_with_one() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (w, owner) = (&d.rig.w, d.rig.w.member.id);
    let own = d.rig.personal(owner).await;
    d.sql(&format!(
        "INSERT INTO agent_teammate_call (workspace_id, agent_member_id, owner_member_id, enabled_since) VALUES ('{}', '{own}', '{owner}', now())",
        w.ws
    ))
    .await;
    let handle: String = d
        .read(&format!("SELECT handle FROM member WHERE id = '{own}'"))
        .await;
    let own = Bot {
        id: own,
        handle,
        bearer: String::new(),
    };
    let waits = d.another_room(&[&d.minsu, &d.jieun]).await;
    d.mention(&d.minsu, waits, &own).await;
    let often = d.another_room(&[&d.minsu, &d.jieun]).await;
    for _ in 0..5 {
        let (_, request) = d.mention(&d.minsu, often, &own).await;
        d.take_back(&d.minsu, request).await;
    }
    let mut people = vec![d.minsu.id, d.jieun.id];
    for _ in 0..8 {
        people.push(d.rig.person().await.id);
    }
    let crowd = d.rig.room(true, &people).await;
    let mut said = Vec::new();
    for blocked in [false, true] {
        if blocked {
            d.rig.block(owner, d.minsu.id).await;
        }
        let waiting = d.say_to(&d.minsu, waits, &own, Uuid::new_v4()).await.1;
        let limit = d.say_to(&d.minsu, often, &own, Uuid::new_v4()).await.1;
        let full = d.call(&d.minsu.jwt, crowd, own.id).await;
        assert_eq!(waiting[0]["reason"], "awaiting_consent", "{blocked}");
        assert_eq!(limit[0]["reason"], "request_limit", "{blocked}");
        assert_code(&full, 409, "dm_agent_room_full");
        said.push((waiting, limit, full.text));
    }
    assert_eq!(said[0], said[1]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn it_passes_what_a_mention_passes() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (w, su, ws) = (&d.rig.w, &d.rig.w.su, d.rig.w.ws);
    let (owner, jieun) = (w.owner.id, d.jieun.id);
    let changed = |id: Uuid, sql: String| async move {
        exec(su, &sql).await;
        id
    };
    let bots = [
        d.team_agent().await.id,
        d.team_agent().await.id,
        d.team_agent().await.id,
        d.team_agent().await.id,
    ];
    let hers = changed(bots[0], format!(
        "UPDATE agent SET owner_human_id = '{jieun}', invocation_scope = 'owner_only', uses_owner_key = true, classification = 'personal', \
                          classification_source = 'assigned_key_registration' WHERE member_id = '{}'", bots[0]
    ))
    .await;
    let paused = changed(
        bots[1],
        format!(
            "UPDATE agent_profile SET paused = true WHERE agent_member_id = '{}'",
            bots[1]
        ),
    )
    .await;
    let away = changed(
        bots[2],
        format!(
            "UPDATE member SET status = 'suspended' WHERE id = '{}'",
            bots[2]
        ),
    )
    .await;
    let unplugged = d.rig.connected_by(owner).await;
    let own = d.rig.personal(jieun).await;
    let unsorted = d.rig.pending(&format!("owner_human_id = '{owner}'")).await;

    // What a mention does decides; where it is known, it is written down here too.
    let (yes, no, either) = (Some(true), Some(false), None);
    let mut refused = BTreeSet::new();
    let mut outcomes = [0, 0];
    for (what, who, agent, known) in [
        ("an agent of the team", &d.minsu, bots[3], yes),
        ("one that runs outside", &d.minsu, d.cometto.id, yes),
        ("one that answers its owner alone", &d.minsu, hers, no),
        ("the same, by its owner", &d.jieun, hers, yes),
        ("one that is paused", &d.minsu, paused, no),
        ("one that is away", &d.minsu, away, no),
        ("one whose connection is not there", &d.minsu, unplugged, no),
        ("somebody else's own", &d.minsu, own, no),
        ("one's own", &d.jieun, own, either),
        ("one that nobody sorted yet", &d.minsu, unsorted, either),
        ("one a guest shares no channel with", &w.guest, bots[3], no),
        (
            "one that sits with the guest",
            &w.guest,
            w.script.id,
            either,
        ),
        ("one outside, by a guest", &w.guest, d.cometto.id, no),
    ] {
        let other = if who.id == d.jieun.id {
            &d.minsu
        } else {
            &d.jieun
        };
        let (mentioned_in, called_in) = (
            d.another_room(&[who, other]).await,
            d.another_room(&[who, other]).await,
        );
        let handle: String = d
            .read(&format!("SELECT handle FROM member WHERE id = '{agent}'"))
            .await;
        w.say(&who.jwt, mentioned_in, None, &format!("@{handle} 와 줘"))
            .await;
        let by_mention = d.requests(mentioned_in).await == 1;
        let before = d.rig.seen_in(called_in).await;
        let reply = d.call(&who.jwt, called_in, agent).await;
        assert_eq!(
            reply.status == 201,
            by_mention,
            "{what}: a mention and a call part: {}",
            reply.text
        );
        assert_eq!(by_mention, known.unwrap_or(by_mention), "{what}");
        outcomes[usize::from(by_mention)] += 1;
        if by_mention {
            assert_made(&reply);
        } else {
            assert_code(&reply, 409, "dm_agent_not_callable");
            assert_eq!(
                d.rig.seen_in(called_in).await,
                before,
                "{what}: nothing is written"
            );
            refused.insert(reply.text);
        }
    }
    assert!(outcomes[0] >= 7 && outcomes[1] >= 3, "{outcomes:?}");

    // Nobody can be named who is not an agent of this workspace, and all of it is one answer.
    let elsewhere = Uuid::new_v4();
    exec(su, &format!(
        "INSERT INTO workspace (id, slug, name) VALUES ('{elsewhere}', 'calls-{}', 'elsewhere')", elsewhere.simple()
    ))
    .await;
    let keeper = seat_person(su, elsewhere, "keeper", "owner").await;
    let foreign = seat_agent(su, elsewhere, keeper.id, "foreign", false).await;
    for nobody in [
        foreign.id,
        d.jieun.id,
        d.rig.person().await.id,
        Uuid::new_v4(),
    ] {
        let reply = d.call(&d.minsu.jwt, d.room, nobody).await;
        assert_code(&reply, 409, "dm_agent_not_callable");
        refused.insert(reply.text);
    }
    assert_eq!(refused.len(), 1, "a refusal says why: {refused:?}");

    // Asked again, it is looked at again.
    let (_, request) = d.mention(&d.minsu, d.room, &d.lunit).await;
    d.runs_out(request).await;
    d.sql(&format!(
        "UPDATE agent_profile SET paused = true WHERE agent_member_id = '{}'",
        d.lunit.id
    ))
    .await;
    let before = d.rig.seen_in(d.room).await;
    let reply = d.again(&d.minsu.jwt, d.room, request).await;
    assert_code(&reply, 409, "dm_agent_not_callable");
    assert_eq!(d.rig.seen_in(d.room).await, before);
    let tenants: i64 = d
        .read(&format!(
            "SELECT count(*) FROM dm_agent_admission WHERE workspace_id NOT IN ('{ws}') AND requested_by IN ('{}','{jieun}')",
            d.minsu.id
        ))
        .await;
    assert_eq!(tenants, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn somebody_else_calls_nobody_there() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let w = &d.rig.w;
    let agent = d.lunit.id;
    let (_, request) = d.mention(&d.minsu, d.room, &d.cometto).await;
    d.runs_out(request).await;
    let before = d.rig.seen_in(d.room).await;

    // Whoever does not sit there is answered as if there were no such conversation, an owner too.
    let nowhere = d.call(&d.minsu.jwt, Uuid::new_v4(), agent).await;
    assert_eq!(nowhere.status, 404, "{}", nowhere.text);
    for who in [&w.owner, &w.admin, &w.member, &w.guest] {
        for reply in [
            d.call(&who.jwt, d.room, agent).await,
            d.again(&who.jwt, d.room, request).await,
        ] {
            assert_eq!((reply.status, &reply.text), (404, &nowhere.text));
        }
    }
    let in_a_channel = d.call(&w.member.jwt, w.room, agent).await;
    assert_eq!(
        (in_a_channel.status, &in_a_channel.text),
        (404, &nowhere.text)
    );

    // It is a person in the app who calls: no agent, no tool of theirs, no lock screen.
    let tokens = [
        ("an agent", w.script.bearer.clone()),
        ("an agent outside", d.cometto.bearer.clone()),
        ("a developer's key", d.rig.dev_token(d.minsu.id).await),
        ("the lock screen", d.rig.lock_screen_token(d.minsu.id).await),
    ];
    for (what, token) in &tokens {
        for reply in [
            d.call(token, d.room, agent).await,
            d.again(token, d.room, request).await,
        ] {
            assert!([401, 403].contains(&reply.status), "{what}: {}", reply.text);
        }
    }
    let path = format!("/channels/{}/dm-agents", d.room);
    for body in [
        json!({}),
        json!({"agentMemberId": "lunit"}),
        json!({"agentMemberId": agent, "body": "도와줘"}),
    ] {
        let reply = d
            .rig
            .call(&d.minsu.jwt, Method::POST, &path, Some(body))
            .await;
        assert_eq!(reply.status, 400, "{}", reply.text);
    }
    assert_eq!(d.rig.seen_in(d.room).await, before, "nothing is written");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_to_ask_and_no_room_left() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let with_an_agent = d.rig.room(false, &[d.minsu.id, d.lunit.id]).await;
    let alone = d.rig.room(true, &[d.minsu.id]).await;
    for room in [with_an_agent, alone] {
        let before = d.rig.seen_in(room).await;
        let reply = d.call(&d.minsu.jwt, room, d.cometto.id).await;
        assert_code(&reply, 409, "dm_agent_nobody_to_ask");
        assert_eq!(d.rig.seen_in(room).await, before);
    }

    let mut people = vec![d.minsu.id];
    for _ in 0..8 {
        people.push(d.rig.person().await.id);
    }
    let crowd = d.rig.room(true, &people).await;
    let (_, request) = d.mention(&d.minsu, crowd, &d.lunit).await;
    d.runs_out(request).await;
    moderation_world::seat(&d.rig.w.su, d.rig.w.ws, crowd, d.jieun.id).await;
    let before = d.rig.seen_in(crowd).await;
    for reply in [
        d.call(&d.minsu.jwt, crowd, d.cometto.id).await,
        d.again(&d.minsu.jwt, crowd, request).await,
    ] {
        assert_code(&reply, 409, "dm_agent_room_full");
    }
    assert_eq!(d.rig.seen_in(crowd).await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_room_that_takes_nothing_new_is_not_called_into() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let (_, request) = d.mention(&d.minsu, d.room, &d.cometto).await;
    d.runs_out(request).await;
    d.rig.block(d.jieun.id, d.minsu.id).await;
    let before = d.rig.seen_in(d.room).await;
    for who in [&d.minsu, &d.jieun] {
        assert_unavailable(&d.call(&who.jwt, d.room, d.lunit.id).await, "a call");
    }
    assert_unavailable(&d.again(&d.minsu.jwt, d.room, request).await, "asked again");
    // Somebody who is away is not told from a block: it is not that there is nobody to ask.
    let other = d.rig.person().await;
    let room = d.another_room(&[&d.minsu, &other]).await;
    d.rig.suspend(other.id).await;
    assert_unavailable(
        &d.call(&d.minsu.jwt, room, d.lunit.id).await,
        "one who is away",
    );
    assert_eq!(d.rig.seen_in(d.room).await, before);
}

// ---- how it ends -------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_called_takes_it_back() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let w = &d.rig.w;
    let stopped_lines = |room: Uuid| {
        format!("SELECT count(*) FROM message WHERE channel_id = '{room}' AND props->>'kind' = 'agent_run_cancelled'")
    };
    for agent in [&d.cometto, &d.lunit] {
        let request = if agent.id == d.lunit.id {
            assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await)
        } else {
            d.mention(&d.minsu, d.room, agent).await.1
        };
        let (run, _) = d.held_run(request).await;
        let outsider = d.stop(&w.owner, run).await;
        assert_eq!(outsider.status, 403, "{}", outsider.text);
        let last = d.last(d.room).await;
        let taken = d.stop(&d.minsu, run).await;
        assert_eq!(taken.status, 200, "{}", taken.text);
        assert_eq!(d.cards(request).await, "cancelled/cancelled");
        assert_eq!(d.held_run(request).await.1, "cancelled");
        let (_, card) = d.card(request, d.jieun.id).await;
        assert_eq!(d.props(card).await["cancelled_by"], json!(d.minsu.id));
        assert_eq!(d.told_anew(card).await, 1, "the card changes once");
        let told: i64 = d
            .read(&format!(
                "SELECT count(*) FROM hosted_agent_inbox_event WHERE source_run_id = '{run}'"
            ))
            .await;
        assert_eq!(told, 0, "who never came in is not told that it was called");
        assert_eq!(
            d.last(d.room).await,
            last,
            "its cards say it, and no line does"
        );

        let late = d.press(&d.jieun, request, true).await;
        assert_eq!(
            (late.status, late.body["status"].as_str()),
            (200, Some("cancelled")),
            "{}",
            late.text
        );
        assert!(!d.sits(d.room, agent.id).await);
        // Taken back is not asked again. It is called again.
        let anew = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
        assert_ne!(anew, request);
        // It is the rule of stopping a run: whoever sits there may.
        let (run, _) = d.held_run(anew).await;
        let taken = d.stop(&d.jieun, run).await;
        assert_eq!(taken.status, 200, "{}", taken.text);
        assert_eq!(d.cards(anew).await, "cancelled/cancelled");
        // No line says it, so the card says who it was.
        let props = d.props(d.card(anew, d.jieun.id).await.1).await;
        assert_eq!(
            (&props["cancelled_by"], &props["decided_by"]),
            (&json!(d.jieun.id), &Value::Null),
            "{props}"
        );
    }

    // Where somebody said no, nobody took anything back.
    let three = d.another_room(&[&d.minsu, &d.jieun, &w.member]).await;
    let refused = assert_made(&d.call(&d.minsu.jwt, three, d.lunit.id).await);
    d.press(&d.jieun, refused, false).await;
    for person in [d.jieun.id, w.member.id] {
        let props = d.props(d.card(refused, person).await.1).await;
        assert_eq!(props.get("cancelled_by"), None, "{props}");
    }
    let none: i64 = d.read(&stopped_lines(d.room)).await;
    assert_eq!(none, 0);

    // Work that is stopped still says so.
    let line = format!("@{} help", d.cometto.handle);
    let said = w.say(&w.member.jwt, w.room, None, &line).await;
    let run: Uuid = d
        .read(&format!(
            "SELECT id FROM agent_run WHERE trigger_message_id = '{said}'"
        ))
        .await;
    assert_eq!(d.stop(&w.member, run).await.status, 200);
    let said_so: i64 = d.read(&stopped_lines(w.room)).await;
    assert_eq!(said_so, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_agents_come_one_after_the_other() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let cometto = assert_made(&d.call(&d.minsu.jwt, d.room, d.cometto.id).await);
    d.yes(&d.jieun, cometto).await;
    // Now 지은 calls, and only 민수 is asked: 코메토 sits there and is no person.
    let reply = d.call(&d.jieun.jwt, d.room, d.lunit.id).await;
    let lunit = assert_made(&reply);
    assert_eq!(
        reply.body["request"]["waitingMemberIds"],
        json!([d.minsu.id])
    );
    d.yes(&d.minsu, lunit).await;
    assert!(d.sits(d.room, d.cometto.id).await && d.sits(d.room, d.lunit.id).await);
    assert_eq!(d.requests(d.room).await, 2);

    let line = format!("@{} 내일 일정", d.lunit.handle);
    let said = d.rig.w.say(&d.minsu.jwt, d.room, None, &line).await;
    assert_eq!(d.woken_by(d.lunit.id).await, [said]);
    assert!(d.woken_by(d.cometto.id).await.is_empty());
}

/// #8097 (ADR-0217 증보 3): a conversation in which every agent answers only when it is called stays one, whichever way the next
/// one comes in.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_new_agent_answers_there_as_the_others_do() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let choose = |room: Uuid, agent: Uuid, mode: &'static str| {
        let path = format!("/channels/{room}/dm-agents/{agent}/answer-mode");
        let (rig, token) = (&d.rig, &d.minsu.jwt);
        async move {
            let body = Some(json!({"answerMode": mode}));
            let reply = rig.call(token, Method::PUT, &path, body).await;
            assert_eq!(reply.status, 200, "{}", reply.text);
        }
    };
    let mode = |room: Uuid, agent: Uuid| {
        let path = format!("/channels/{room}/dm-agents");
        let (rig, token) = (&d.rig, &d.minsu.jwt);
        async move {
            let read = rig.call(token, Method::GET, &path, None).await;
            let agents = read.body["agents"].as_array().expect("agents").clone();
            let mut here = agents.iter().filter(|a| a["agentMemberId"] == json!(agent));
            here.next().expect("it sits there")["answerMode"].clone()
        }
    };
    // 코메토 comes in first, where nobody sat: it goes on by itself, as ever. Then somebody says not to.
    let two = [&d.minsu, &d.jieun];
    let rooms = [
        d.room,
        d.another_room(&two).await,
        d.another_room(&two).await,
    ];
    for room in rooms {
        let request = assert_made(&d.call(&d.minsu.jwt, room, d.cometto.id).await);
        d.yes(&d.jieun, request).await;
        assert_eq!(mode(room, d.cometto.id).await, "follow_up");
        choose(room, d.cometto.id, "called_only").await;
    }
    let [by_mention, by_call, by_asking_again] = rooms;
    let (_, request) = d.mention(&d.minsu, by_mention, &d.lunit).await;
    d.yes(&d.jieun, request).await;
    let request = assert_made(&d.call(&d.minsu.jwt, by_call, d.lunit.id).await);
    d.yes(&d.jieun, request).await;
    let (_, first) = d.mention(&d.minsu, by_asking_again, &d.lunit).await;
    d.runs_out(first).await;
    let request = assert_made(&d.again(&d.minsu.jwt, by_asking_again, first).await);
    d.yes(&d.jieun, request).await;
    // Both were chosen while the group was made, and come in one after the other.
    let made = d
        .rig
        .group(&d.minsu, &[d.jieun.id, d.cometto.id, d.lunit.id])
        .await;
    assert_eq!(made.status, 201, "{}", made.text);
    let with_the_group = id_at(&made.body["channel"]["id"]);
    for agent in [d.cometto.id, d.lunit.id] {
        let request = d.newest(with_the_group, agent).await.expect("a request");
        d.yes(&d.jieun, request).await;
        if agent == d.cometto.id {
            choose(with_the_group, agent, "called_only").await;
        }
    }
    for (way, room) in [
        ("with an @", by_mention),
        ("without a message", by_call),
        ("asked again", by_asking_again),
        ("with the group", with_the_group),
    ] {
        assert_eq!(mode(room, d.lunit.id).await, "called_only", "{way}");
    }

    let room = by_call;
    let joined = d.call(&d.jieun.jwt, room, d.lunit.id).await;
    assert_eq!(joined.status, 200);
    assert_eq!(joined.body["status"], "joined");
    assert_eq!(mode(room, d.lunit.id).await, "called_only");

    // An agent returning to the conversation takes the mode of the agents still there.
    let out = format!("/channels/{room}/dm-agents/{}", d.lunit.id);
    choose(room, d.lunit.id, "follow_up").await;
    let gone = d.rig.call(&d.jieun.jwt, Method::DELETE, &out, None).await;
    assert_eq!(gone.status, 200, "{}", gone.text);
    let request = assert_made(&d.call(&d.minsu.jwt, room, d.lunit.id).await);
    d.yes(&d.jieun, request).await;
    assert_eq!(mode(room, d.lunit.id).await, "called_only", "back again");

    // Where one of them goes on by itself nothing changes: a new one does as well, and one that was told not to stays so.
    choose(room, d.cometto.id, "follow_up").await;
    let third = d.team_agent().await;
    let request = assert_made(&d.call(&d.minsu.jwt, room, third.id).await);
    d.yes(&d.jieun, request).await;
    assert_eq!(mode(room, third.id).await, "follow_up");
    let gone = d.rig.call(&d.jieun.jwt, Method::DELETE, &out, None).await;
    assert_eq!(gone.status, 200, "{}", gone.text);
    let request = assert_made(&d.call(&d.minsu.jwt, room, d.lunit.id).await);
    d.yes(&d.jieun, request).await;
    assert_eq!(mode(room, d.lunit.id).await, "called_only");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_request_that_nobody_can_finish_is_over() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let owner = &d.rig.w.owner;
    for gone in [
        "one who was asked is suspended",
        "one who was asked is removed",
        "who called is suspended",
        "somebody came back who was not asked",
    ] {
        for then in ["a yes", "a call", "a mention", "asked again"] {
            let what = format!("{gone}, then {then}");
            let agent = d.team_agent().await;
            let (caller, haneul) = (d.rig.person().await, d.rig.person().await);
            let room = d.another_room(&[&caller, &d.jieun, &haneul]).await;
            if gone.starts_with("somebody came back") {
                d.rig.suspend(haneul.id).await;
            }
            let request = assert_made(&d.call(&caller.jwt, room, agent.id).await);
            // Another agent's request in the same room is as dead as this one. A room next door is not looked at.
            let (_, beside) = d.mention(&caller, room, &d.lunit).await;
            let elsewhere = d.another_room(&[&caller, &d.jieun, &haneul]).await;
            let untouched = assert_made(&d.call(&caller.jwt, elsewhere, agent.id).await);
            let who_calls = if gone.starts_with("who called") {
                &d.jieun
            } else {
                &caller
            };
            let (path, method) = match gone {
                "one who was asked is suspended" => {
                    (format!("/members/{}/suspend", haneul.id), Method::POST)
                }
                "one who was asked is removed" => {
                    (format!("/members/{}", haneul.id), Method::DELETE)
                }
                "who called is suspended" => {
                    (format!("/members/{}/suspend", caller.id), Method::POST)
                }
                _ => (format!("/members/{}/reinstate", haneul.id), Method::POST),
            };
            let changed = d.rig.call(&owner.jwt, method, &path, None).await;
            assert_eq!(changed.status, 200, "{what}: {}", changed.text);

            let mut anew = None;
            match then {
                "a yes" => {
                    let yes = d.press(&d.jieun, request, true).await;
                    assert_eq!(
                        (yes.status, yes.body["status"].as_str()),
                        (200, Some("cancelled")),
                        "{what}: {}",
                        yes.text
                    );
                    let votes: i64 = d
                        .read(&format!(
                            "SELECT count(*) FROM approval_decision v JOIN approval a ON a.id = v.approval_id WHERE a.payload->>'dm_admission_id' = '{request}'"
                        ))
                        .await;
                    assert_eq!(votes, 0, "{what}: nobody's yes is spent");
                    // The other request falls with whoever looks at it next.
                    assert_eq!(d.held_run(beside).await.1, "awaiting_approval", "{what}");
                }
                "a call" => {
                    let called = d.call(&who_calls.jwt, room, agent.id).await;
                    anew = Some(assert_made(&called));
                }
                "a mention" => anew = Some(d.mention(who_calls, room, &agent).await.1),
                _ => {
                    // It did not run out, and what is over is called anew.
                    let again = d.again(&who_calls.jwt, room, request).await;
                    if who_calls.id == caller.id {
                        assert_code(&again, 409, "dm_agent_request_not_expired");
                    } else {
                        assert_code(&again, 403, "dm_agent_request_not_yours");
                    }
                }
            }
            let ended = match d.cards(request).await.split(' ').count() {
                1 => "cancelled/cancelled",
                _ => "cancelled/cancelled cancelled/cancelled",
            };
            d.assert_called_off(&what, request, ended).await;
            let (_, card) = d.card(request, d.jieun.id).await;
            assert_eq!(d.told_anew(card).await, 1, "{what}: the card changes once");
            if then != "a yes" {
                d.assert_called_off(&what, beside, ended).await;
            }
            assert_eq!(
                d.held_run(untouched).await.1,
                "awaiting_approval",
                "{what}: another room"
            );
            assert!(!d.sits(room, agent.id).await, "{what}");

            // Whoever sits there now is asked, and it comes in.
            let anew = match anew {
                Some(anew) => anew,
                None => assert_made(&d.call(&who_calls.jwt, room, agent.id).await),
            };
            assert_ne!(anew, request, "{what}");
            let mut asked: Vec<Uuid> = d
                .read(&format!(
                    "SELECT required_human_ids FROM dm_agent_admission WHERE id = '{anew}'"
                ))
                .await;
            asked.sort_unstable();
            let left = match gone {
                "who called is suspended" => vec![&haneul],
                "somebody came back who was not asked" => vec![&d.jieun, &haneul],
                _ => vec![&d.jieun],
            };
            let mut ids: Vec<Uuid> = left.iter().map(|person| person.id).collect();
            ids.sort_unstable();
            assert_eq!(asked, ids, "{what}");
            for person in left {
                d.yes(person, anew).await;
            }
            assert!(d.sits(room, agent.id).await, "{what}");
        }
    }

    // It ran out before anybody looked at it: that is how it ended, and it may be asked again.
    let haneul = d.rig.person().await;
    let room = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
    let (_, late) = d.mention(&d.minsu, room, &d.lunit).await;
    d.runs_out(late).await;
    d.rig.suspend(haneul.id).await;
    let again = assert_made(&d.again(&d.minsu.jwt, room, late).await);
    assert_eq!(
        d.cards(late).await,
        "expired/expired expired/expired",
        "it ran out"
    );
    d.yes(&d.jieun, again).await;

    // A 1:1 whose other side is away says what every shut one says, and that is not told from its cards either.
    let request = assert_made(&d.call(&d.minsu.jwt, d.room, d.lunit.id).await);
    d.rig.suspend(d.jieun.id).await;
    for reply in [
        d.call(&d.minsu.jwt, d.room, d.lunit.id).await,
        d.again(&d.minsu.jwt, d.room, request).await,
    ] {
        assert_unavailable(&reply, "a 1:1 whose other side is away");
    }
    assert_eq!(d.cards(request).await, "pending/pending");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_request_for_an_agent_that_is_gone_is_over() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let owner = &d.rig.w.owner;
    for gone in [
        "it was removed",
        "it was archived",
        "its connection ended",
        "it runs on another connection",
        "it runs on one of its own now",
    ] {
        for then in [
            "a yes",
            "a call",
            "a mention",
            "another's mention",
            "asked again",
        ] {
            let what = format!("{gone}, then {then}");
            if gone.starts_with("it was") && then == "a mention" {
                continue; // Its name calls nobody any more.
            }
            let haneul = d.rig.person().await;
            let room = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
            let of_the_team = gone == "it runs on one of its own now";
            let (agent, link) = if of_the_team {
                (d.team_agent().await, None)
            } else {
                let (agent, link) = d.outside_agent().await;
                (agent, Some(link))
            };
            let request = assert_made(&d.call(&d.minsu.jwt, room, agent.id).await);
            d.yes(&haneul, request).await;
            let (_, beside) = d.mention(&d.minsu, room, &d.lunit).await;
            match gone {
                "it was removed" => {
                    d.sql(&format!(
                        "UPDATE member SET deleted_at = now() WHERE id = '{}'",
                        agent.id
                    ))
                    .await;
                }
                // The archive ends what waits for it (`an_agent_that_is_put_away_is_not_waited_for`). This one was left behind.
                "it was archived" => {
                    d.sql(&format!(
                        "INSERT INTO team_agent_lifecycle (workspace_id, agent_member_id, state, archived_at, archived_by) \
                           VALUES ('{}', '{}', 'archived', now(), '{}') \
                         ON CONFLICT (workspace_id, agent_member_id) DO UPDATE SET state = 'archived', archived_at = now(), archived_by = EXCLUDED.archived_by",
                        d.rig.w.ws, agent.id, owner.id
                    ))
                    .await;
                }
                "its connection ended" => d.unplug(link.expect("a connection")).await,
                "it runs on another connection" => {
                    d.unplug(link.expect("a connection")).await;
                    d.plug_in(agent.id).await;
                }
                _ => {
                    d.sql(&format!(
                        "UPDATE agent SET model = 'hosted-agent', base_url = 'https://hosted-agent.invalid/disabled', \
                                          config = '{{\"execution_mode\":\"hosted_dial_in\"}}' WHERE member_id = '{0}'; \
                         DELETE FROM token WHERE actor_member_id = '{0}'",
                        agent.id
                    ))
                    .await;
                    d.plug_in(agent.id).await;
                }
            }
            let comes_back = gone.starts_with("it runs on");

            let mut anew = None;
            match then {
                "a yes" => {
                    let yes = d.press(&d.jieun, request, true).await;
                    assert_eq!(
                        (yes.status, yes.body["status"].as_str()),
                        (200, Some("cancelled")),
                        "{what}: {}",
                        yes.text
                    );
                }
                "a call" => {
                    let called = d.call(&d.minsu.jwt, room, agent.id).await;
                    if comes_back {
                        anew = Some(assert_made(&called));
                    } else {
                        assert_code(&called, 409, "dm_agent_not_callable");
                    }
                }
                "a mention" => {
                    let (_, told) = d.say_to(&d.minsu, room, &agent, Uuid::new_v4()).await;
                    assert_eq!(told, Value::Null, "{what}");
                    let newest = d.newest(room, agent.id).await.expect("a request");
                    assert_eq!(newest != request, comes_back, "{what}");
                    anew = comes_back.then_some(newest);
                }
                "another's mention" => {
                    d.mention(&d.minsu, room, &d.cometto).await;
                }
                _ => {
                    let again = d.again(&d.minsu.jwt, room, request).await;
                    assert_code(&again, 409, "dm_agent_request_not_expired");
                }
            }
            let mut cards = [
                (d.jieun.id, "cancelled/cancelled"),
                (haneul.id, "approved/approved"),
            ];
            cards.sort_unstable();
            let ended = cards.map(|(_, card)| card).join(" ");
            d.assert_called_off(&what, request, &ended).await;
            let (_, card) = d.card(request, d.jieun.id).await;
            assert_eq!(
                d.told_anew(card).await,
                2,
                "{what}: with the first yes, and when it was over"
            );
            assert_eq!(
                d.props(card).await.get("cancelled_by"),
                None,
                "{what}: nobody took it back"
            );
            assert!(!d.sits(room, agent.id).await, "{what}");
            assert_eq!(
                d.held_run(beside).await.1,
                "awaiting_approval",
                "{what}: the other agent is asked for as before"
            );
            if let Some(anew) = anew {
                let pinned: Option<Uuid> = d
                    .read(&format!(
                        "SELECT connection_id FROM dm_agent_admission WHERE id = '{anew}'"
                    ))
                    .await;
                assert!(pinned.is_some() && pinned != link, "{what}");
                d.yes(&d.jieun, anew).await;
                d.yes(&haneul, anew).await;
                assert!(d.sits(room, agent.id).await, "{what}");
            }
        }
    }

    // One that rests, or is away for a while, comes back: people are asked on, and a yes is not spent meanwhile.
    for rests in ["paused", "suspended"] {
        let agent = d.team_agent().await;
        let request = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
        let state = |on: bool| match rests {
            "paused" => format!(
                "UPDATE agent_profile SET paused = {on} WHERE agent_member_id = '{}'",
                agent.id
            ),
            _ => format!(
                "UPDATE member SET status = '{}' WHERE id = '{}'",
                if on { "suspended" } else { "active" },
                agent.id
            ),
        };
        d.sql(&state(true)).await;
        let called = d.call(&d.minsu.jwt, d.room, agent.id).await;
        assert_eq!(
            (called.status, request_of(&called)),
            (200, request),
            "{rests}: {}",
            called.text
        );
        let yes = d.press(&d.jieun, request, true).await;
        assert_eq!(yes.status, 403, "{rests}: {}", yes.text);
        assert_eq!(d.cards(request).await, "pending/pending", "{rests}");
        d.sql(&state(false)).await;
        d.yes(&d.jieun, request).await;
        assert!(d.sits(d.room, agent.id).await, "{rests}");
    }

    // A real disconnect by the owner is the same end.
    let (agent, link) = d.outside_agent().await;
    let request = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
    let path = format!("/hosted-agent-connections/{link}/disconnect");
    let gone = d
        .rig
        .call(&owner.jwt, Method::POST, &path, Some(json!({})))
        .await;
    assert!(gone.status < 300, "{}", gone.text);
    let yes = d.press(&d.jieun, request, true).await;
    assert_eq!(
        (yes.status, yes.body["status"].as_str()),
        (200, Some("cancelled")),
        "{}",
        yes.text
    );
    d.assert_called_off("disconnected", request, "cancelled/cancelled")
        .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_with_words_takes_the_place_of_one_without() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let haneul = d.rig.person().await;
    for person in [&d.minsu, &d.jieun, &haneul] {
        d.gets_a_phone(person).await;
    }
    let mut asked = [d.jieun.id.to_string(), haneul.id.to_string()];
    asked.sort_unstable();
    for agent in [&d.cometto, &d.lunit] {
        let room = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
        let wordless = assert_made(&d.call(&d.minsu.jwt, room, agent.id).await);
        d.yes(&haneul, wordless).await;

        // Somebody else's words change nothing: 민수 called, and 지은 is asked.
        let (_, told) = d.say_to(&d.jieun, room, agent, Uuid::new_v4()).await;
        assert_eq!(told[0]["reason"], "awaiting_consent", "{told}");
        assert_eq!(d.newest(room, agent.id).await, Some(wordless));
        assert_eq!(d.requests(room).await, 1);

        // His own do. Everybody is asked about them, by one card each.
        let (said, told) = d.say_to(&d.minsu, room, agent, Uuid::new_v4()).await;
        assert_eq!(told, Value::Null, "people are asked about it");
        let with_words = d.newest(room, agent.id).await.expect("a request");
        assert_ne!(with_words, wordless);
        assert_eq!(d.open_cards(room, agent.id).await, asked);
        let trigger: Uuid = d
            .read(&format!(
                "SELECT trigger_message_id FROM dm_agent_admission WHERE id = '{with_words}'"
            ))
            .await;
        assert_eq!(trigger, said);
        d.rings_whom_it_asks(with_words, &[&d.jieun, &haneul]).await;
        d.assert_waits("with words", with_words, (24 * 60 * 60, "하루가 지나면"))
            .await;

        assert_eq!(d.held_run(wordless).await.1, "cancelled");
        for (person, status) in [(d.jieun.id, "cancelled"), (haneul.id, "approved")] {
            let (_, card) = d.card(wordless, person).await;
            let props = d.props(card).await;
            assert_eq!(props["status"], status, "{props}");
            assert_eq!(props["superseded_by"], json!(with_words), "{props}");
            assert_eq!(
                props.get("cancelled_by"),
                None,
                "nobody took it back: {props}"
            );
            assert_eq!(
                d.told_anew(card).await,
                2,
                "with 하늘's yes, and when its place was taken"
            );
        }
        let late = d.press(&d.jieun, wordless, true).await;
        assert_eq!(
            (late.status, late.body["status"].as_str()),
            (200, Some("cancelled")),
            "{}",
            late.text
        );
        assert_code(
            &d.again(&d.minsu.jwt, room, wordless).await,
            409,
            "dm_agent_request_waiting",
        );

        // His next words are bound to the request that has some, as they always were.
        let (_, told) = d.say_to(&d.minsu, room, agent, Uuid::new_v4()).await;
        assert_eq!(told[0]["reason"], "awaiting_consent", "{told}");
        assert_eq!(d.newest(room, agent.id).await, Some(with_words));

        d.yes(&d.jieun, with_words).await;
        assert!(!d.sits(room, agent.id).await, "하늘 is asked again");
        d.yes(&haneul, with_words).await;
        assert!(d.sits(room, agent.id).await);
        assert_eq!(d.woken_by(agent.id).await.last(), Some(&said), "it answers");
    }

    // 지은 says yes to the one without words while 민수 writes his. Either comes first, and nothing is lost.
    for round in 0..6 {
        let agent = d.team_agent().await;
        let wordless = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
        let (yes, (said, told)) = tokio::join!(
            d.press(&d.jieun, wordless, true),
            d.say_to(&d.minsu, d.room, &agent, Uuid::new_v4())
        );
        assert_eq!(yes.status, 200, "round {round}: {}", yes.text);
        assert_eq!(told, Value::Null, "round {round}");
        if yes.body["status"] == "cancelled" {
            let with_words = d.newest(d.room, agent.id).await.expect("a request");
            assert_ne!(with_words, wordless, "round {round}");
            d.yes(&d.jieun, with_words).await;
        }
        assert!(d.sits(d.room, agent.id).await, "round {round}");
        assert_eq!(d.woken_by(agent.id).await, [said], "round {round}");
    }

    // An agent that was chosen with a new group keeps the request that came with it.
    let made = d
        .rig
        .group(&d.minsu, &[d.jieun.id, haneul.id, d.lunit.id])
        .await;
    assert_eq!(made.status, 201, "{}", made.text);
    let group = id_at(&made.body["channel"]["id"]);
    let (_, told) = d.say_to(&d.minsu, group, &d.lunit, Uuid::new_v4()).await;
    assert_eq!(told[0]["reason"], "awaiting_consent", "{told}");
    assert_eq!(d.requests(group).await, 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_is_not_heard_yet_is_told() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let id = Uuid::new_v4();
    let (first, told) = d.say_to(&d.minsu, d.room, &d.lunit, id).await;
    assert_eq!(told, Value::Null, "the call itself is asked about");
    let id = Uuid::new_v4();
    let (said, told) = d.say_to(&d.jieun, d.room, &d.lunit, id).await;
    assert_eq!(
        told,
        json!([{"agentMemberId": d.lunit.id, "reason": "awaiting_consent"}])
    );
    // Sent once more, it is the same message, and what became of it was said.
    let (same, told) = d.say_to(&d.jieun, d.room, &d.lunit, id).await;
    assert_eq!((same, told), (said, Value::Null));

    // Nobody reads it but the sender: not on the page, in no frame, and not on the message.
    for who in [&d.minsu, &d.jieun] {
        let path = format!("/channels/{}/messages", d.room);
        let page = d.rig.call(&who.jwt, Method::GET, &path, None).await;
        assert!(page.text.contains(&said.to_string()), "{}", page.text);
        assert!(!page.text.contains("notDeliveredTo"), "{}", page.text);
    }
    let elsewhere: i64 = d
        .read(
            "SELECT (SELECT count(*) FROM outbox WHERE payload::text ~ 'notDeliveredTo|awaiting_consent') \
                  + (SELECT count(*) FROM message WHERE props::text ~ 'notDeliveredTo|awaiting_consent')",
        )
        .await;
    assert_eq!(elsewhere, 0);
    // An operator can tell that the mention woke nobody, and why.
    let why = |message: Uuid| {
        format!(
            "SELECT (SELECT string_agg(detail->>'reason', ',') FROM audit_log WHERE target_id = '{message}' AND detail ? 'reason')"
        )
    };
    let skipped: Option<String> = d.read(&why(said)).await;
    assert_eq!(skipped.as_deref(), Some("dm_admission_awaiting_consent"));
    let asked: Option<String> = d.read(&why(first)).await;
    assert_eq!(asked, None);

    // Once it sits there it hears what is said to it, and there is nothing to tell.
    let request = d.newest(d.room, d.lunit.id).await.expect("a request");
    d.yes(&d.jieun, request).await;
    let (heard, told) = d.say_to(&d.jieun, d.room, &d.lunit, Uuid::new_v4()).await;
    assert_eq!(told, Value::Null);
    assert!(d.woken_by(d.lunit.id).await.contains(&heard));
    // Nor where an agent is named that nobody may call there.
    let away = d.team_agent().await;
    d.sql(&format!(
        "UPDATE agent_profile SET paused = true WHERE agent_member_id = '{}'",
        away.id
    ))
    .await;
    let (_, told) = d.say_to(&d.minsu, d.room, &away, Uuid::new_v4()).await;
    assert_eq!(told, Value::Null);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn five_requests_a_day() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let agent = &d.lunit;
    // Without a message, with one, and asked again: they are counted together.
    let first = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
    d.take_back(&d.minsu, first).await;
    let (_, second) = d.mention(&d.minsu, d.room, agent).await;
    d.runs_out(second).await;
    let third = assert_made(&d.again(&d.minsu.jwt, d.room, second).await);
    d.runs_out(third).await;
    let fourth = assert_made(&d.again(&d.minsu.jwt, d.room, third).await);
    d.take_back(&d.minsu, fourth).await;
    let (_, fifth) = d.mention(&d.minsu, d.room, agent).await;
    assert_eq!(d.requests(d.room).await, 5);
    d.runs_out(fifth).await;

    let before = d.rig.seen_in(d.room).await;
    for refused in [
        d.call(&d.minsu.jwt, d.room, agent.id).await,
        d.again(&d.minsu.jwt, d.room, fifth).await,
    ] {
        assert_code(&refused, 409, "dm_agent_request_limit");
    }
    assert_eq!(d.rig.seen_in(d.room).await, before, "nothing is written");
    // The message goes, and nobody is asked about it.
    let (said, told) = d.say_to(&d.minsu, d.room, agent, Uuid::new_v4()).await;
    assert_eq!(
        told,
        json!([{"agentMemberId": agent.id, "reason": "request_limit"}])
    );
    assert_eq!(d.requests(d.room).await, 5);
    assert_eq!(d.last(d.room).await.0, said, "and no line says why");

    // It is this person's, for this agent, in this room, for a day.
    let (_, other_agent) = d.mention(&d.minsu, d.room, &d.cometto).await;
    d.take_back(&d.minsu, other_agent).await;
    let hers = assert_made(&d.call(&d.jieun.jwt, d.room, agent.id).await);
    d.take_back(&d.jieun, hers).await;
    let elsewhere = d.another_room(&[&d.minsu, &d.jieun]).await;
    assert_made(&d.call(&d.minsu.jwt, elsewhere, agent.id).await);
    let day = format!(
        "UPDATE dm_agent_admission SET created_at = created_at - interval '25 hours' WHERE id = '{first}'"
    );
    d.sql(&day).await;
    let wordless = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);

    // The day is full again. Words that nobody would be asked about do not end the call that waits.
    let before = d.cards(wordless).await;
    let (_, told) = d.say_to(&d.minsu, d.room, agent, Uuid::new_v4()).await;
    assert_eq!(told[0]["reason"], "awaiting_consent", "{told}");
    assert_eq!(d.newest(d.room, agent.id).await, Some(wordless));
    assert_eq!(d.cards(wordless).await, before);
    d.yes(&d.jieun, wordless).await;
    assert!(d.sits(d.room, agent.id).await);

    // Pressed at once, the fifth is one.
    let agent = d.team_agent().await;
    for _ in 0..4 {
        let request = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
        d.take_back(&d.minsu, request).await;
    }
    let replies = tokio::join!(
        d.call(&d.minsu.jwt, d.room, agent.id),
        d.call(&d.minsu.jwt, d.room, agent.id)
    );
    let mut statuses = [replies.0.status, replies.1.status];
    statuses.sort_unstable();
    assert_eq!(statuses, [200, 201]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn after_a_no_a_call_needs_words_for_a_day() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let agent = &d.lunit;
    // Nobody answered the first call. The second is another one, and 지은 says no to it.
    let ran_out = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
    d.runs_out(ran_out).await;
    let request = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
    let no = d.press(&d.jieun, request, false).await;
    assert_eq!(no.body["status"], "rejected", "{}", no.text);

    // Neither calling anew nor asking the first one again holds out another card.
    let before = d.rig.seen_in(d.room).await;
    for refused in [
        d.call(&d.minsu.jwt, d.room, agent.id).await,
        d.again(&d.minsu.jwt, d.room, ran_out).await,
    ] {
        assert_code(&refused, 409, "dm_agent_request_declined");
    }
    assert_eq!(d.rig.seen_in(d.room).await, before, "nothing is written");

    // It was no to him, about this one, here. 지은 may change her mind herself.
    let (_, other_agent) = d.mention(&d.minsu, d.room, &d.cometto).await;
    d.take_back(&d.minsu, other_agent).await;
    let elsewhere = d.another_room(&[&d.minsu, &d.jieun]).await;
    assert_made(&d.call(&d.minsu.jwt, elsewhere, agent.id).await);
    let hers = assert_made(&d.call(&d.jieun.jwt, d.room, agent.id).await);
    // While hers waits he is told so, as anybody is.
    let waits = d.call(&d.minsu.jwt, d.room, agent.id).await;
    assert_eq!((waits.status, request_of(&waits)), (200, hers));
    d.take_back(&d.jieun, hers).await;

    // With words he may ask, and asked again they are still words.
    let (_, with_words) = d.mention(&d.minsu, d.room, agent).await;
    d.runs_out(with_words).await;
    let again = assert_made(&d.again(&d.minsu.jwt, d.room, with_words).await);
    d.take_back(&d.minsu, again).await;
    assert_code(
        &d.call(&d.minsu.jwt, d.room, agent.id).await,
        409,
        "dm_agent_request_declined",
    );
    d.sql(&format!(
        "UPDATE approval SET decided_at = decided_at - interval '25 hours' WHERE payload->>'dm_admission_id' = '{request}'"
    ))
    .await;
    let anew = assert_made(&d.call(&d.minsu.jwt, d.room, agent.id).await);
    d.take_back(&d.minsu, anew).await;
    // And the first call may be asked again.
    d.sql(&format!(
        "UPDATE dm_agent_admission SET created_at = created_at - interval '25 hours' WHERE id = '{request}'"
    ))
    .await;
    assert_made(&d.again(&d.minsu.jwt, d.room, ran_out).await);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_that_is_put_away_is_not_waited_for() {
    let _guard = test_lock().await;
    let rig = Rig::with(|state| state.with_team_agent_archive_enabled(true)).await;
    let d = Desk::laid_on(rig).await;
    let owner = &d.rig.w.owner;
    let change = |how: &'static str| {
        let path = format!("/agents/{}/{how}", d.lunit.id);
        let d = &d;
        async move {
            let reply = d.rig.call(&owner.jwt, Method::POST, &path, None).await;
            assert_eq!(reply.status, 200, "{how}: {}", reply.text);
        }
    };
    let haneul = d.rig.person().await;
    let room = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
    let (_, request) = d.mention(&d.minsu, room, &d.lunit).await;
    let (_, other) = d.mention(&d.minsu, room, &d.cometto).await;
    d.yes(&haneul, request).await;
    let (run, _) = d.held_run(request).await;

    change("archive").await;
    let mut asked = [
        (d.jieun.id, "cancelled/cancelled"),
        (haneul.id, "approved/approved"),
    ];
    asked.sort_unstable();
    let cards = asked.map(|(_, card)| card).join(" ");
    d.assert_called_off("put away", request, &cards).await;
    let (_, card) = d.card(request, d.jieun.id).await;
    assert_eq!(
        d.told_anew(card).await,
        2,
        "with the first yes, and when it was over"
    );
    assert_eq!(d.held_run(other).await.1, "awaiting_approval");

    // Taken back it is over as well, and it stays so when the agent is there again.
    let taken = d.stop(&d.minsu, run).await;
    assert_eq!(taken.status, 200, "{}", taken.text);
    change("restore").await;
    let late = d.press(&d.jieun, request, true).await;
    assert_eq!(
        (late.status, late.body["status"].as_str()),
        (200, Some("cancelled")),
        "{}",
        late.text
    );
    assert!(!d.sits(room, d.lunit.id).await);
    assert!(d.woken_by(d.lunit.id).await.is_empty());
    let anew = assert_made(&d.call(&d.minsu.jwt, room, d.lunit.id).await);
    d.yes(&d.jieun, anew).await;
    d.yes(&haneul, anew).await;
    assert!(d.sits(room, d.lunit.id).await);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_archive_that_meets_a_stop_is_run_once_more() {
    let _guard = test_lock().await;
    let rig = Rig::with(|state| state.with_team_agent_archive_enabled(true)).await;
    let d = Desk::laid_on(rig).await;
    let request = assert_made(&d.call(&d.minsu.jwt, d.room, d.lunit.id).await);
    let (run, _) = d.held_run(request).await;

    // A stop has the run and comes for the cards. The archive has the cards and comes for the run.
    let mut stop = d.rig.w.su.begin().await.expect("a transaction");
    for step in [
        "SET LOCAL deadlock_timeout = '30s'".to_string(),
        format!("SELECT 1 FROM agent_run WHERE id = '{run}' FOR UPDATE"),
    ] {
        sqlx::query(&step)
            .execute(&mut *stop)
            .await
            .expect("hold the run");
    }
    let path = format!("/agents/{}/archive", d.lunit.id);
    let archive = d.rig.call(&d.rig.w.owner.jwt, Method::POST, &path, None);
    let meet = async {
        while !d
            .read::<bool>("SELECT EXISTS (SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock')")
            .await
        {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        sqlx::query("SELECT 1 FROM approval WHERE run_id = $1 FOR UPDATE")
            .bind(run)
            .execute(&mut *stop)
            .await
            .expect("the archive lets go of the cards");
        stop.commit().await.expect("commit");
    };
    let (archived, ()) = tokio::join!(archive, meet);
    assert_eq!(archived.status, 200, "{}", archived.text);
    d.assert_called_off("put away", request, "cancelled/cancelled")
        .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_card_says_what_a_screen_draws() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let haneul = d.rig.person().await;
    let room = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
    let mut asked = [d.jieun.id, haneul.id];
    asked.sort_unstable();
    for agent in [&d.cometto, &d.lunit] {
        let request = if agent.id == d.lunit.id {
            assert_made(&d.call(&d.minsu.jwt, room, agent.id).await)
        } else {
            d.mention(&d.minsu, room, agent).await.1
        };
        let page = d
            .rig
            .call(&d.jieun.jwt, Method::GET, "/approvals", None)
            .await;
        assert_eq!(page.status, 200, "{}", page.text);
        let (run, _) = d.held_run(request).await;
        let expires: i64 = d
            .read(&format!(
                "SELECT floor(extract(epoch FROM expires_at) * 1000)::bigint FROM dm_agent_admission WHERE id = '{request}'"
            ))
            .await;
        for person in [&d.jieun, &haneul] {
            let (approval, message) = d.card(request, person.id).await;
            let row = page.body["approvals"]
                .as_array()
                .unwrap()
                .iter()
                .find(|row| id_at(&row["id"]) == approval)
                .expect("the approval is listed");
            assert_eq!(
                row.get("admissionOnly"),
                (agent.id == d.lunit.id).then_some(&Value::Bool(true))
            );
            let props = d.props(message).await;
            for (key, value) in [
                ("dm_admission_id", json!(request)),
                ("agent_member_id", json!(agent.id)),
                ("requested_by", json!(d.minsu.id)),
                ("target_member_id", json!(person.id)),
                ("waiting_member_ids", json!(asked)),
                ("expires_at_ms", json!(expires)),
                ("approval_id", json!(approval)),
                ("status", json!("pending")),
            ] {
                assert_eq!(props[key], value, "{key}: {props}");
            }
            assert_eq!(id_at(&props["run_id"]), run, "{props}");
        }

        // One says yes: both cards, and whoever asks for the request, say who is left. Then nobody is.
        d.yes(&d.jieun, request).await;
        let (_, theirs) = d.card(request, haneul.id).await;
        for person in [d.jieun.id, haneul.id] {
            let props = d.props(d.card(request, person).await.1).await;
            assert_eq!(props["waiting_member_ids"], json!([haneul.id]), "{props}");
        }
        let told: i64 = d
            .read(&format!(
                "SELECT count(*) FROM outbox WHERE kind = 'broadcast' AND payload->'data'->>'type' = 'message.edited' AND payload::text ILIKE '%{theirs}%'"
            ))
            .await;
        assert_eq!(told, 1, "whoever looks at the other card is told");
        let now = d.call(&d.minsu.jwt, room, agent.id).await;
        assert_eq!(
            now.body["request"]["waitingMemberIds"],
            json!([haneul.id]),
            "{}",
            now.text
        );
        assert_eq!(
            now.body["request"]["approvalIds"].as_array().map(Vec::len),
            Some(2)
        );
        d.yes(&haneul, request).await;
        for person in [d.jieun.id, haneul.id] {
            let props = d.props(d.card(request, person).await.1).await;
            assert_eq!(
                (&props["waiting_member_ids"], &props["status"]),
                (&json!([]), &json!("approved")),
                "{props}"
            );
        }
        assert!(d.sits(room, agent.id).await);
    }

    // Nobody but the server writes these two on a line.
    let body = json!({"clientMsgId": Uuid::new_v4(), "body": "안녕하세요", "props": {
        "waiting_member_ids": "x", "superseded_by": "x", "note": "kept"}});
    let line = d.rig.w.post(&d.minsu.jwt, room, body).await;
    assert_eq!(d.props(line).await, json!({"note": "kept"}));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_press_on_what_is_over_is_told_how_it_ended() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let haneul = d.rig.person().await;
    let room = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
    let told = |reply: &Reply| {
        (
            reply.status,
            reply.body["status"].as_str().map(str::to_string),
        )
    };
    let is = |status: u16, how: &str| (status, Some(how.to_string()));

    // Somebody else said no.
    let (_, refused) = d.mention(&d.minsu, room, &d.lunit).await;
    assert_eq!(
        told(&d.press(&d.jieun, refused, false).await),
        is(200, "rejected")
    );
    assert_eq!(
        told(&d.press(&haneul, refused, true).await),
        is(200, "cancelled")
    );

    // Its time is up and nothing closed it yet: the press closes it.
    let (_, late) = d.mention(&d.minsu, room, &d.lunit).await;
    d.runs_out(late).await;
    assert_eq!(
        told(&d.press(&d.jieun, late, true).await),
        is(200, "expired")
    );
    assert_eq!(
        told(&d.press(&d.jieun, late, true).await),
        is(409, "expired")
    );
    assert_eq!(
        told(&d.press(&haneul, late, true).await),
        is(200, "cancelled")
    );

    // It is over and this card was left open.
    let (_, open) = d.mention(&d.minsu, room, &d.lunit).await;
    d.sql(&format!(
        "UPDATE dm_agent_admission SET revoked_at = clock_timestamp() WHERE id = '{open}'"
    ))
    .await;
    for _ in 0..2 {
        assert_eq!(
            told(&d.press(&haneul, open, true).await),
            is(200, "cancelled")
        );
    }
    let (approval, message) = d.card(open, haneul.id).await;
    assert_eq!(d.props(message).await["status"], "cancelled");
    let stored: Value = d
        .read(&format!(
            "SELECT jsonb_build_object('status', status, 'by', decided_by, 'votes', (SELECT count(*) FROM approval_decision WHERE approval_id = a.id)) \
               FROM approval a WHERE id = '{approval}'"
        ))
        .await;
    assert_eq!(
        stored,
        json!({"status": "cancelled", "by": null, "votes": 0}),
        "nobody decided it"
    );
    assert!(!d.sits(room, d.lunit.id).await);

    // Whose card it is not is told nothing.
    let (hers, _) = d.card(open, d.jieun.id).await;
    let another = d.decide(&d.minsu.jwt, hers, true).await;
    assert_eq!(another.status, 403, "{}", another.text);
    let outside = d.decide(&d.rig.w.owner.jwt, hers, true).await;
    assert_eq!(outside.status, 404, "{}", outside.text);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn one_push_for_each_request() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let haneul = d.rig.person().await;
    for person in [&d.minsu, &d.jieun, &haneul] {
        d.gets_a_phone(person).await;
    }
    let three = d.another_room(&[&d.minsu, &d.jieun, &haneul]).await;
    for (room, asked) in [(d.room, vec![&d.jieun]), (three, vec![&d.jieun, &haneul])] {
        let first = assert_made(&d.call(&d.minsu.jwt, room, d.lunit.id).await);
        let line: Uuid = d
            .read(&format!(
                "SELECT trigger_message_id FROM dm_agent_admission WHERE id = '{first}'"
            ))
            .await;
        assert_eq!(d.rung_by(line).await, [], "the line rings nobody");
        d.rings_whom_it_asks(first, &asked).await;

        // 지은 does not answer. Asked again everybody is, and each is rung once more.
        for who in &asked[1..] {
            d.yes(who, first).await;
        }
        d.runs_out(first).await;
        d.sweep().await;
        let second = assert_made(&d.again(&d.minsu.jwt, room, first).await);
        d.rings_whom_it_asks(second, &asked).await;
        for who in &asked {
            d.yes(who, second).await;
        }
        let (came_in, ..) = d.last(room).await;
        assert_eq!(
            d.rung_by(came_in).await,
            [],
            "nor does the line that it came in"
        );
        for request in [first, second] {
            for who in &asked {
                let card = d.card(request, who.id).await.1;
                let candidates: i64 = d
                    .read(&format!(
                        "SELECT count(*) FROM outbox WHERE kind = 'push_candidate' AND payload::text ILIKE '%{card}%'"
                    ))
                    .await;
                assert_eq!(candidates, 1, "an edit of a card is no second one");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn making_the_group_again_tells_only_what_making_it_asked() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let body = json!({
        "memberIds": [d.jieun.id, d.rig.person().await.id, d.lunit.id],
        "clientRequestId": Uuid::new_v4().to_string(),
    });
    let make = || {
        d.rig.call(
            &d.minsu.jwt,
            Method::POST,
            "/dms/groups",
            Some(body.clone()),
        )
    };
    let made = make().await;
    assert_eq!(made.status, 201, "{}", made.text);
    let room = id_at(&made.body["channel"]["id"]);
    let first = id_at(&made.body["agentRequests"][0]["admissionId"]);
    d.runs_out(first).await;
    assert_made(&d.again(&d.minsu.jwt, room, first).await);
    assert_made(&d.call(&d.minsu.jwt, room, d.cometto.id).await);
    let again = make().await;
    assert_eq!(
        (again.status, &again.body["created"]),
        (200, &json!(false)),
        "{}",
        again.text
    );
    let told: Vec<Uuid> = again.body["agentRequests"]
        .as_array()
        .expect("requests")
        .iter()
        .map(|request| id_at(&request["admissionId"]))
        .collect();
    assert_eq!(told, [first]);
}

// ---- the server's own kinds --------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_the_server_writes_its_own_kinds() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let w = &d.rig.w;
    let path = format!("/channels/{}/messages", w.room);
    let dev = d.rig.dev_token(w.member.id).await;
    let (person, agent) = (w.member.jwt.as_str(), w.script.bearer.as_str());
    let refused = Some("message_type_not_allowed");
    for (who, kind, status, code) in [
        (person, "system", 400, refused),
        (person, "approval_request", 400, refused),
        (person, "text", 201, None),
        (person, "tool_call", 201, None),
        // Adapters that are out there say a notice this way. It is taken as the words it is.
        (agent, "system", 201, None),
        (agent, "approval_request", 201, None),
        (agent, "tool_result", 201, None),
        (agent, "text", 201, None),
        (&dev, "system", 400, Some("dev_field_not_allowed")),
        (&dev, "approval_request", 400, Some("dev_field_not_allowed")),
        (&dev, "text", 201, None),
    ] {
        let id = Uuid::new_v4();
        let body = json!({"clientMsgId": id, "type": kind, "body": "a line of a kind"});
        let reply = d.rig.call(who, Method::POST, &path, Some(body)).await;
        assert_eq!(
            (reply.status, reply.body["error"]["code"].as_str()),
            (status, code),
            "{kind}: {}",
            reply.text
        );
        let stored: Option<String> = d
            .read(&format!(
                "SELECT (SELECT type::text FROM message WHERE client_msg_id = '{id}')"
            ))
            .await;
        let kept = if kind == "system" { "text" } else { kind };
        assert_eq!(stored.as_deref(), (status == 201).then_some(kept), "{kind}");
        if status == 201 {
            assert_eq!(reply.body["type"], kept, "{kind}: the sender is told");
            if kind == "system" {
                // The adapter's notice is ordinary text. Exercise the author's delete rule
                // directly: an agent token itself has no DELETE scope.
                let message = id_at(&reply.body["id"]);
                let (ws, author) = (w.ws, w.script.id);
                with_tenant_tx(&w.app, ws, move |conn| {
                    Box::pin(async move {
                        assert!(
                            momo_messaging::is_own_live_message_in_tx(conn, message, author)
                                .await?
                        );
                        momo_messaging::delete_message_in_tx(conn, ws, message, author)
                            .await?
                            .expect("author can delete text");
                        Ok::<_, momo_db::DbError>(())
                    })
                })
                .await
                .expect("delete the notice");
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_the_server_rewrites_its_own_lines() {
    let _guard = test_lock().await;
    let d = Desk::laid().await;
    let w = &d.rig.w;
    let ways = || {
        [
            json!({"body": "other words"}),
            json!({"body": "other words", "stream": {"rev": 1, "final": false}}),
            json!({"body": "other words", "stream": {"rev": 1, "final": true}}),
        ]
    };
    let row = |message: Uuid| {
        format!("SELECT jsonb_build_object('body', body, 'state', state, 'edited', edited_at, 'props', props) FROM message WHERE id = '{message}'")
    };

    // The line that calls, the line that it came in, the line that work was stopped, and one that stands under an agent.
    let request = assert_made(&d.call(&d.minsu.jwt, d.room, d.lunit.id).await);
    let called: Uuid = d
        .read(&format!(
            "SELECT trigger_message_id FROM dm_agent_admission WHERE id = '{request}'"
        ))
        .await;
    d.yes(&d.jieun, request).await;
    let (came_in, ..) = d.last(d.room).await;
    let line = format!("@{} help", d.cometto.handle);
    let said = w.say(&w.member.jwt, w.room, None, &line).await;
    let run: Uuid = d
        .read(&format!(
            "SELECT id FROM agent_run WHERE trigger_message_id = '{said}'"
        ))
        .await;
    assert_eq!(d.stop(&w.member, run).await.status, 200);
    let (stopped, ..) = d.last(w.room).await;
    let of_an_agent = w
        .post(
            &w.script.bearer,
            w.room,
            json!({"clientMsgId": Uuid::new_v4(), "body": "a line"}),
        )
        .await;
    d.sql(&format!(
        "UPDATE message SET type = 'system' WHERE id = '{of_an_agent}'"
    ))
    .await;
    for (what, who, message) in [
        ("the call", d.minsu.jwt.as_str(), called),
        ("it came in", d.jieun.jwt.as_str(), came_in),
        ("work was stopped", w.member.jwt.as_str(), stopped),
        ("under an agent", w.script.bearer.as_str(), of_an_agent),
    ] {
        let stands = d.read::<Value>(&row(message)).await;
        let path = format!("/messages/{message}");
        for body in ways() {
            let reply = d.rig.call(who, Method::PATCH, &path, Some(body)).await;
            assert_eq!(reply.status, 403, "{what}: {}", reply.text);
        }
        let deleted = d.rig.call(who, Method::DELETE, &path, None).await;
        assert_eq!(deleted.status, 403, "{what}: {}", deleted.text);
        assert_eq!(d.read::<Value>(&row(message)).await, stands, "{what}");
        assert_eq!(d.told_anew(message).await, 0, "{what}");
        let other = d
            .rig
            .call(
                &d.rig.person().await.jwt,
                Method::PATCH,
                &path,
                Some(ways()[0].clone()),
            )
            .await;
        assert_eq!(other.status, 403, "{what}: {}", other.text);
    }

    // What somebody wrote is theirs to write again.
    let path = format!("/messages/{said}");
    let own = d
        .rig
        .call(&w.member.jwt, Method::PATCH, &path, Some(ways()[0].clone()))
        .await;
    assert_eq!(
        (own.status, &own.body["state"]),
        (200, &json!("edited")),
        "{}",
        own.text
    );
}
