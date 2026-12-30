//! #8092 — the conversation a job carries is the one there is when the job is handed out. What was deleted since the job was
//! queued is not in it, what was edited has the words it has now, and nothing else of it changes. Every way a job leaves the
//! server is asked: the Agent Port (taken, taken up again by its handle, started directly), a signal's job, an app in gateway
//! mode and our own worker.
//!
//! Needs an isolated pgvector/pg18 superuser DATABASE_URL (--ignored --test-threads=1).
//!
//! | test | goes red when |
//! |---|---|
//! | the_agent_port_hands_out_the_conversation_as_it_is_now | one of its three ways gives the copy the job was queued with, a line is added, moved or changed in another field, or a connection without messages:read gets one |
//! | what_nobody_touched_is_handed_out_as_it_was_queued | a line is projected in another way when the job leaves than when it was queued |
//! | a_line_that_joined_a_waiting_job_leaves_with_its_message | a message that joined a waiting job in a conversation of two outlives its deletion |
//! | a_line_the_agent_may_not_see_any_more_is_not_handed_out | the agent's place in a group conversation is not asked again, for one of the roles |
//! | removing_an_agent_stops_only_its_work_in_that_room | the seat disappears before ongoing work ends, another seat is affected or a late result is posted |
//! | removal_waits_for_the_run_before_locking_the_seat | a removal takes the counter, connection or seat before the run |
//! | work_of_a_room_goes_to_an_agent_that_sits_there | a job, or a line of its room, is handed out without asking whether the agent sits there now; the work of one that does not is left waiting; its report is taken |
//! | work_that_is_over_makes_room_for_the_next | an app gets fewer jobs than it asked for while others wait |
//! | a_look_that_meets_a_stop_is_answered | a look that the database undid is not run once more |
//! | a_message_of_another_workspace_is_in_nobodys_window | the statement leaves the workspace to the policy |
//! | a_signals_job_carries_its_thread_as_it_is_now | the narrowing to the signal's thread is all that is done |
//! | an_app_that_takes_jobs_gets_the_conversation_as_it_is_now | the gateway gives the copy |
//! | our_worker_asks_its_model_with_the_conversation_as_it_is_now | the worker builds the context from the copy, or an empty line stays where a message was |
//! | work_whose_call_is_gone_goes_to_nobody | a delete leaves the job of the message it deleted, for any of the doors |
//! | a_call_that_goes_at_the_last_moment_stops_the_model | the worker does not look at the run right before it asks its model |
//! | one_statement_brings_every_job_of_a_call_up_to_date | the messages are read, or an app's seats are asked, once per job |

mod common;
#[path = "common/moderation_world.rs"]
mod world;

use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::serve_state_with_connect_info;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, DeltaSink, ProviderEndpoint, ProviderError,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::sqlx;
use momo_db::{with_tenant_tx, PgPool};
use momo_server::config::{AgentPortConfig, AgentPortOauthConfig, RegisteredOauthClient};
use momo_server::routes::webhook_ingress::{
    signal_run_in_tx, SignalDispatchRuntime, SignalMessageContext,
};
use momo_test_support::{database_url, momo_worker_pool, test_lock};
use momo_webhook::{
    AddressGateState, AutomationStage, IngressStatus, RemainingChecks, SignalAddress,
    SignalDispatch,
};
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;
use world::*;

/// A word that is nowhere else.
fn word(of: &str) -> String {
    format!("zq{of}{}", &Uuid::new_v4().simple().to_string()[..14])
}

// ---- where the agent is called -------------------------------------------------------------------------------------

/// A room, and the thread in it.
struct Place {
    name: &'static str,
    channel: Uuid,
    root: Option<Uuid>,
}

impl World {
    /// A conversation of two (the owner and this agent), a channel, and a thread in it.
    async fn places(&self, agent: Uuid) -> [Place; 3] {
        let two = channel(&self.su, self.ws, "dm", &[self.owner.id, agent]).await;
        let root = self
            .say(&self.member.jwt, self.room, None, "a thread begins")
            .await;
        [
            ("two", two, None),
            ("channel", self.room, None),
            ("thread", self.room, Some(root)),
        ]
        .map(|(name, channel, root)| Place {
            name,
            channel,
            root,
        })
    }

    async fn says(&self, who: &Person, place: &Place, words: &str) -> Uuid {
        self.say(&who.jwt, place.channel, place.root, words).await
    }

    async fn edit(&self, who: &Person, message: Uuid, words: &str) {
        let path = format!("/messages/{message}");
        let reply = self
            .call(
                &who.jwt,
                Method::PATCH,
                &path,
                Some(json!({ "body": words })),
            )
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
    }

    async fn delete(&self, who: &Person, message: Uuid) {
        let path = format!("/messages/{message}");
        let reply = self.call(&who.jwt, Method::DELETE, &path, None).await;
        assert!(
            reply.status < 300,
            "{} {}: {message}",
            reply.status,
            reply.text
        );
    }

    /// Reported by `reporter`, and taken down at the desk by an administrator who has nothing to do with it.
    async fn take_down(&self, reporter: &Person, message_id: Uuid) {
        self.report(reporter, &message(message_id)).await;
        let case: Uuid = one(
            &self.su,
            &format!("SELECT id FROM moderation_case WHERE target_id = '{message_id}' AND closed_at IS NULL"),
        )
        .await;
        let path = format!("/moderation/cases/{case}/actions");
        let press = json!({"action": "delete_message", "seen": "open"});
        let reply = self
            .call(&self.other_admin.jwt, Method::POST, &path, Some(press))
            .await;
        assert_eq!(reply.status, 200, "{}", reply.text);
    }

    /// The conversation that was put on the newest job of `agent`.
    async fn queued(&self, agent: Uuid) -> Vec<Value> {
        let copy: Value = one(
            &self.su,
            &format!(
                "SELECT payload -> 'recent_messages' FROM outbox \
                  WHERE workspace_id = '{}' AND kind = 'agent_job' AND partition_key = '{agent}' ORDER BY id DESC LIMIT 1",
                self.ws
            ),
        )
        .await;
        copy.as_array().expect("a conversation").clone()
    }

    /// A group conversation of two people and an agent they both said yes to.
    async fn group_of(&self, [asks, other]: [&Person; 2], agent: Uuid) -> Uuid {
        let group = channel(&self.su, self.ws, "dm", &[asks.id, other.id, agent]).await;
        let asked = self.say(&asks.jwt, group, None, "come in").await;
        exec(&self.su, &format!(
            "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, required_human_ids, \
                                             expires_at, admitted_at, admitted_after_seq, connection_id) \
               VALUES ('{0}', '{group}', '{agent}', '{1}', '{asked}', ARRAY['{1}','{2}']::uuid[], now() + interval '1 day', now(), 1, \
                       (SELECT id FROM hosted_agent_connection WHERE agent_member_id = '{agent}' AND status = 'active'))",
            self.ws, asks.id, other.id
        ))
        .await;
        group
    }

    /// How many jobs of `agent` are not over.
    async fn jobs_open(&self, agent: Uuid) -> i64 {
        one(
            &self.su,
            &format!(
                "SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'agent_job' AND partition_key = '{agent}' \
                    AND status IN ('pending', 'processing')",
                self.ws
            ),
        )
        .await
    }
}

fn id_of(line: &Value) -> Uuid {
    serde_json::from_value(line["message_id"].clone()).expect("a message id")
}

/// `copy` without the messages that are gone, and the edited ones with their new words. Nothing else of it changes.
fn as_it_is_now(copy: &[Value], gone: &[Uuid], edited: &[(Uuid, String)]) -> Vec<Value> {
    let mut now = Vec::new();
    for line in copy {
        let id = id_of(line);
        if gone.contains(&id) {
            continue;
        }
        let mut line = line.clone();
        if let Some((_, words)) = edited.iter().find(|(edited, _)| *edited == id) {
            line["body"] = json!(words);
        }
        now.push(line);
    }
    now
}

fn lines(value: &Value) -> Vec<Value> {
    value
        .as_array()
        .unwrap_or_else(|| panic!("a conversation, not {value}"))
        .clone()
}

// ---- how the agent that runs outside is connected ------------------------------------------------------------------

#[derive(Clone, Copy, Debug, PartialEq)]
enum Link {
    /// With `messages:read`, and nothing that narrows what it reads.
    Whole,
    /// With `messages:read`, in a channel where it reads the threads it was called in.
    OwnThreads,
    /// The whole channel too, signed in: an access token in the place of a key.
    SignedIn,
    /// With the five scopes an invite gives by itself, and `messages:read` is none of them.
    AsInvited,
}

impl World {
    async fn connected(link: Link) -> World {
        let mut w = World::new().await;
        match link {
            Link::Whole => {}
            Link::OwnThreads => {
                exec(&w.su, &format!(
                    "INSERT INTO agent_channel_read_grant (workspace_id, channel_id, agent_member_id, tier, grant_source, approved_by_member_id) \
                       VALUES ('{}', '{}', '{}', 'mention_thread', 'direct_channel_add', '{}')",
                    w.ws, w.room, w.bot.id, w.owner.id
                ))
                .await;
            }
            Link::SignedIn => w.sign_in().await,
            Link::AsInvited => {
                exec(&w.su, &format!(
                    "UPDATE hosted_agent_connection SET approved_scopes = array_remove(approved_scopes, 'messages:read') WHERE agent_member_id = '{0}'; \
                     UPDATE token SET scopes = array_remove(scopes, 'messages:read') WHERE actor_member_id = '{0}'",
                    w.bot.id
                ))
                .await;
            }
        }
        w
    }

    /// The agent's key goes, and the person who owns it lets it sign in: a yes, a code, and an access token for the code.
    async fn sign_in(&mut self) {
        const ISSUER: &str = "https://conversation.example.test";
        const CLIENT: &str = "conversation-test-client";
        const RETURN: &str = "http://127.0.0.1/callback";
        let (ws, agent, owner) = (self.ws, self.bot.id, self.owner.id);
        let rooms = [self.room];
        let issued = with_tenant_tx(&self.su, ws, move |conn| {
            Box::pin(async move {
                let scopes: Vec<String> = sqlx::query_scalar(
                    "UPDATE hosted_agent_connection SET status = 'expired', active_token_id = NULL \
                      WHERE workspace_id = $1 AND agent_member_id = $2 RETURNING approved_scopes",
                )
                .bind(ws)
                .bind(agent)
                .fetch_one(&mut *conn)
                .await?;
                sqlx::query("UPDATE token SET revoked_at = now() WHERE workspace_id = $1 AND actor_member_id = $2")
                    .bind(ws)
                    .bind(agent)
                    .execute(&mut *conn)
                    .await?;
                let connection: Uuid = sqlx::query_scalar(
                    "INSERT INTO hosted_agent_connection (workspace_id, agent_member_id, auth_mode, pairing_expires_at, created_by) \
                       VALUES ($1, $2, 'oauth', now() + interval '15 minutes', $3) RETURNING id",
                )
                .bind(ws)
                .bind(agent)
                .bind(owner)
                .fetch_one(&mut *conn)
                .await?;
                let now = chrono::Utc::now().timestamp().max(0) as usize;
                let asked = momo_auth::HostedOauthRequestClaims {
                    jti: Uuid::new_v4().to_string(),
                    cid: CLIENT.into(),
                    ru: RETURN.into(),
                    res: format!("{ISSUER}{MCP}"),
                    scp: scopes.clone(),
                    cc: "a".repeat(43),
                    ccm: "S256".into(),
                    st: None,
                    iat: now,
                    exp: now + 600,
                    typ: momo_auth::HOSTED_OAUTH_REQUEST_TYP.into(),
                };
                let yes = momo_auth::approve_hosted_oauth_request_in_tx(
                    conn, ws, connection, owner, &asked, &scopes, &rooms,
                )
                .await?
                .expect("the owner says yes");
                let code =
                    momo_auth::lock_hosted_oauth_code_in_tx(conn, ws, &yes.authorization_code)
                        .await?
                        .expect("a fresh code");
                Ok(momo_auth::consume_hosted_oauth_code_in_tx(conn, ws, &code)
                    .await?
                    .expect("an access token"))
            })
        })
        .await
        .expect("sign in");
        self.bot.bearer = issued.access_token;
        self.base = serve_state_with_connect_info(state_over(&self.app, None).with_agent_port(
            AgentPortConfig {
                per_token_limit: 0,
                per_agent_limit: 0,
                per_ip_limit: 0,
                hosted_delivery_enabled: true,
                oauth: AgentPortOauthConfig::for_tests(
                    ISSUER,
                    &format!("{ISSUER}/consent"),
                    vec![RegisteredOauthClient {
                        client_id: CLIENT.into(),
                        redirect_uris: vec![RETURN.into()],
                    }],
                ),
                ..AgentPortConfig::default()
            },
        ))
        .await;
    }

    /// `who` calls the agent that runs outside, and it answers.
    async fn asked_and_answered(&self, who: &Person, place: &Place, words: &str) -> (Uuid, Uuid) {
        let call = self
            .says(who, place, &format!("@{} {words}", self.bot.handle))
            .await;
        let lease = self.claim().await;
        (call, self.finish(&lease).await)
    }
}

// ---- the Agent Port ------------------------------------------------------------------------------------------------

/// What is wrong with what one of the tools handed out. Nothing is, when the conversation of its one job is `expected` and
/// none of `never` is anywhere in the whole answer.
fn wrong_with(
    link: Link,
    at: &str,
    answer: &Value,
    expected: &[Value],
    never: &[&str],
) -> Vec<String> {
    let mut wrong = still_said(at, &answer.to_string(), never);
    // A list of jobs, or the one that was started.
    let (job, live) = match answer["jobs"].as_array() {
        Some(jobs) => {
            assert_eq!(jobs.len(), 1, "{at}: {answer}");
            (&jobs[0], &jobs[0]["conversation"])
        }
        None => (&answer["job"], &answer["conversation"]),
    };
    let work = &job["work"];
    assert!(work["prompt"].is_string(), "{at}: {answer}");
    if link == Link::AsInvited {
        if work.get("recentMessages").is_some() || !live.is_null() {
            wrong.push(format!("{at}: a conversation without messages:read"));
        }
        return wrong;
    }
    let mut expected = expected.to_vec();
    if link == Link::OwnThreads {
        // The page beside it is held to the same threads, and it is read now.
        let seen: Vec<Uuid> = lines(&live["messages"])
            .iter()
            .map(|line| serde_json::from_value(line["id"].clone()).expect("an id"))
            .collect();
        expected.retain(|line| seen.contains(&id_of(line)));
    }
    let given = lines(&work["recentMessages"]);
    if given != expected {
        wrong.push(format!(
            "{at}: {} lines, not the {} there are now",
            given.len(),
            expected.len()
        ));
    }
    wrong
}

/// Which of `never` can be read in `text`.
fn still_said(at: &str, text: &str, never: &[&str]) -> Vec<String> {
    never
        .iter()
        .filter(|words| text.contains(**words))
        .map(|words| format!("{at}: {words} is still said"))
        .collect()
}

fn assert_nothing_wrong(wrong: Vec<String>) {
    assert!(
        wrong.is_empty(),
        "{} wrong:\n{}",
        wrong.len(),
        wrong.join("\n")
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_agent_port_hands_out_the_conversation_as_it_is_now() {
    let _guard = test_lock().await;
    let mut wrong = Vec::new();
    for link in [
        Link::Whole,
        Link::OwnThreads,
        Link::SignedIn,
        Link::AsInvited,
    ] {
        let w = World::connected(link).await;
        let handle = &w.bot.handle;
        for place in &w.places(w.bot.id).await {
            let at = format!("{link:?} {}", place.name);
            let [first, old, third, last] = ["first", "old", "third", "last"].map(word);
            let new = word("new");
            let two = place.name == "two";
            let (gone, _) = w.asked_and_answered(&w.owner, place, &first).await;
            let (edited, _) = w.asked_and_answered(&w.owner, place, &old).await;
            let asks = if two { &w.owner } else { &w.member };
            let (third_call, third_answer) = w.asked_and_answered(asks, place, &third).await;
            let (stays, _) = w.asked_and_answered(&w.owner, place, &last).await;

            // The job is queued. Then one message is deleted by its author, one is edited and one is taken down.
            w.says(&w.owner, place, &format!("@{handle} and now")).await;
            let copy = w.queued(w.bot.id).await;
            assert!(
                [gone, edited, third_call, third_answer, stays]
                    .iter()
                    .all(|id| copy.iter().any(|line| id_of(line) == *id)),
                "{at}: {copy:?}"
            );
            w.delete(&w.owner, gone).await;
            let words = format!("@{handle} {new}");
            w.edit(&w.owner, edited, &words).await;
            let (reported, taken_down) = if two {
                // Whoever is alone with an agent can only report what the agent said.
                let said: String = one(
                    &w.su,
                    &format!("SELECT body FROM message WHERE id = '{third_answer}'"),
                )
                .await;
                w.take_down(&w.owner, third_answer).await;
                (third_answer, said)
            } else {
                let reporter = w.reader().await;
                w.take_down(&reporter, third_call).await;
                (third_call, third.clone())
            };
            let mut gone = vec![gone, reported];
            let mut edits = vec![(edited, words)];
            let mut never = vec![first.as_str(), old.as_str(), taken_down.as_str()];

            let taken = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
            let expected = as_it_is_now(&copy, &gone, &edits);
            assert!(expected.len() + 2 == copy.len(), "{at}");
            let door = format!("{at}, taken");
            wrong.extend(wrong_with(link, &door, &taken, &expected, &never));
            let lease = taken["jobs"][0]["leaseHandle"].clone();

            // It is taken up again by its handle, and one more message is gone by then.
            w.delete(&w.owner, stays).await;
            gone.push(stays);
            never.push(&last);
            let again = w
                .tool("oort_job_start", json!({"leaseHandle": lease}))
                .await;
            assert_eq!(again["resumed"], json!(true), "{at}: {again}");
            let expected = as_it_is_now(&copy, &gone, &edits);
            let door = format!("{at}, taken up again");
            wrong.extend(wrong_with(link, &door, &again, &expected, &never));

            // It is given back, and started without having been listed. The edited message is gone by then.
            w.tool("oort_job_release", json!({"leaseHandle": lease}))
                .await;
            w.delete(&w.owner, edited).await;
            gone.push(edited);
            edits.clear();
            never.push(&new);
            let started = w.tool("oort_job_start", json!({})).await;
            assert_eq!(started["resumed"], json!(false), "{at}: {started}");
            let expected = as_it_is_now(&copy, &gone, &edits);
            let door = format!("{at}, started");
            wrong.extend(wrong_with(link, &door, &started, &expected, &never));

            let lease = started["job"]["leaseHandle"].as_str().expect("a lease");
            w.finish(lease).await;
            assert_eq!(w.jobs_open(w.bot.id).await, 0, "{at}");
        }
    }
    assert_nothing_wrong(wrong);
}

/// A line of every kind the copy tells apart.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_nobody_touched_is_handed_out_as_it_was_queued() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let long = "가나다 ".repeat(900);
    let invite = format!(
        "come in: https://oort.example/v1/agent-invites/x#momo_ainv_v1.{}.{}",
        Uuid::nil(),
        "Zq7-_kW2mN8vB4xC6lJ1hG5fD3sA9pO0iU7yT2rE4w1"
    );
    for (kind, body, props) in [
        ("text", Some(long.as_str()), json!({})),
        ("text", Some(invite.as_str()), json!({})),
        ("text", Some(""), json!({})),
        ("tool_call", None, json!({"name": "read_file"})),
        ("tool_result", None, json!({"ok": true})),
        ("diff", None, json!({"path": "src/lib.rs"})),
        ("artifact", None, json!({"title": "a drawing"})),
        ("approval_request", None, json!({"status": "pending"})),
    ] {
        sqlx::query(
            "WITH s AS (UPDATE channel_seq SET last_seq = last_seq + 1 WHERE channel_id = $2 RETURNING last_seq) \
             INSERT INTO message (workspace_id, channel_id, author_member_id, type, body, seq, hlc_ts, props) \
             SELECT $1, $2, $3, $4::message_type, $5, s.last_seq, 0, $6 FROM s",
        )
        .bind(w.ws)
        .bind(w.room)
        .bind(w.member.id)
        .bind(kind)
        .bind(body)
        .bind(props)
        .execute(&w.su)
        .await
        .unwrap_or_else(|error| panic!("{kind}: {error}"));
    }
    for place in &w.places(w.bot.id).await {
        w.asked_and_answered(&w.owner, place, "before").await;
        w.says(&w.owner, place, &format!("@{} now", w.bot.handle))
            .await;
        let copy = w.queued(w.bot.id).await;
        let kinds = if place.name == "two" { 3 } else { 11 };
        assert!(copy.len() >= kinds, "{}: {copy:?}", place.name);
        let taken = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
        let work = &taken["jobs"][0]["work"];
        assert_eq!(work["recentMessages"], json!(copy), "{}", place.name);
        let lease = taken["jobs"][0]["leaseHandle"].as_str().expect("a lease");
        let again = w
            .tool("oort_job_start", json!({"leaseHandle": lease}))
            .await;
        let work = &again["job"]["work"];
        assert_eq!(work["recentMessages"], json!(copy), "{}", place.name);
        w.finish(lease).await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_line_that_joined_a_waiting_job_leaves_with_its_message() {
    let _guard = test_lock().await;
    let mut wrong = Vec::new();
    for link in [Link::Whole, Link::SignedIn, Link::AsInvited] {
        let w = World::connected(link).await;
        let [two, _, _] = w.places(w.bot.id).await;
        let [first, second, third] = ["first", "second", "third"].map(word);
        w.says(&w.owner, &two, &first).await;
        let joined = w.says(&w.owner, &two, &second).await;
        let kept = w.says(&w.owner, &two, &third).await;
        assert_eq!(w.jobs_open(w.bot.id).await, 1, "they are one job");
        let copy = w.queued(w.bot.id).await;
        assert_eq!(copy.len(), 3, "{copy:?}");
        w.delete(&w.owner, joined).await;
        let new = word("new");
        w.edit(&w.owner, kept, &new).await;
        let taken = w.tool("oort_jobs_claim", json!({})).await;
        let expected = as_it_is_now(&copy, &[joined], &[(kept, new)]);
        assert!(taken.to_string().contains(&first), "{link:?}: {taken}");
        let never = [second.as_str(), &third];
        wrong.extend(wrong_with(
            link,
            &format!("{link:?}"),
            &taken,
            &expected,
            &never,
        ));
    }
    assert_nothing_wrong(wrong);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_line_the_agent_may_not_see_any_more_is_not_handed_out() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    // The second group is of the agent that our worker runs.
    let ours = w.group_of([&w.member, &w.admin], w.script.id).await;
    let mut wrong = Vec::new();
    for (agent, channel) in [(&w.bot, w.group), (&w.script, ours)] {
        let group = Place {
            name: "group",
            channel,
            root: None,
        };
        let before = word("before");
        let earlier = w.says(&w.admin, &group, &before).await;
        w.says(&w.member, &group, &format!("@{} now", agent.handle))
            .await;
        let copy = w.queued(agent.id).await;
        assert!(copy.iter().any(|line| id_of(line) == earlier), "{copy:?}");
        // It was asked in again, and what was said before that is not for it: only the line it was asked in with is.
        exec(&w.su, &format!(
            "BEGIN; SET LOCAL session_replication_role = replica; \
             UPDATE dm_agent_admission SET admitted_after_seq = (SELECT seq FROM message WHERE id = '{earlier}') \
              WHERE channel_id = '{channel}' AND agent_member_id = '{}'; COMMIT;",
            agent.id
        ))
        .await;
        let expected = as_it_is_now(&copy, &[earlier], &[]);
        let never = [before.as_str()];
        if channel == ours {
            let model = Arc::new(Listener::default());
            work(&model).await;
            wrong.extend(model.wrong_with("our worker", agent.id, &expected, &never));
        } else {
            let taken = w.tool("oort_jobs_claim", json!({})).await;
            let taken = wrong_with(Link::Whole, "outside", &taken, &expected, &never);
            wrong.extend(taken);
        }
    }
    assert_nothing_wrong(wrong);
}

// ---- the seat ------------------------------------------------------------------------------------------------------

/// A room with the agent and the owner in it, who calls it there.
struct Room {
    kind: &'static str,
    id: Uuid,
}

impl World {
    /// One of every kind.
    async fn rooms(&self, agent: Uuid) -> [Room; 4] {
        let people = [self.owner.id, self.member.id, agent];
        let two = channel(&self.su, self.ws, "dm", &[self.owner.id, agent]).await;
        let private = channel(&self.su, self.ws, "private", &people).await;
        let group = self.group_of([&self.owner, &self.admin], agent).await;
        // An agent that runs outside is approved for a channel. For a conversation its seat is enough.
        exec(&self.su, &format!(
            "UPDATE hosted_agent_connection SET approved_channel_ids = array_append(approved_channel_ids, '{private}') \
              WHERE agent_member_id = '{agent}' AND status = 'active'"
        ))
        .await;
        [
            ("two", two),
            ("public", self.room),
            ("private", private),
            ("group", group),
        ]
        .map(|(kind, id)| Room { kind, id })
    }

    /// The owner calls `agent` in the room, with words that are nowhere else.
    async fn asks(&self, room: &Room, agent: &Bot) -> String {
        let words = word("asked");
        let call = format!("@{} {words}", agent.handle);
        self.say(&self.owner.jwt, room.id, None, &call).await;
        words
    }

    /// The agent's seat ends: a channel has a route for it, and of a conversation what is stored is what counts.
    async fn take_out(&self, room: &Room, agent: Uuid) {
        if matches!(room.kind, "public" | "private") {
            let path = format!("/channels/{}/members/{agent}", room.id);
            let out = self
                .call(&self.owner.jwt, Method::DELETE, &path, None)
                .await;
            assert_eq!(out.status, 200, "{}", out.text);
        } else {
            self.seat_is(room, agent, "now()").await;
        }
    }

    async fn seat_is(&self, room: &Room, agent: Uuid, left_at: &str) {
        exec(&self.su, &format!(
            "UPDATE membership SET left_at = {left_at} WHERE channel_id = '{}' AND member_id = '{agent}'", room.id
        ))
        .await;
    }

    /// Whoever took a job has not been heard of for longer than it was given.
    async fn leases_run_out(&self, agent: Uuid) {
        exec(&self.su, &format!(
            "UPDATE outbox SET lease_acquired_at = now() - interval '2 hours', lease_expires_at = now() - interval '1 hour' \
              WHERE kind = 'agent_job' AND partition_key = '{agent}' AND status = 'pending' AND lease_owner IS NOT NULL"
        ))
        .await;
    }

    /// The newest work of `agent`: its job, why that ended, its run, and why that did.
    async fn stands(&self, agent: Uuid) -> String {
        one(
            &self.su,
            &format!(
                "SELECT concat_ws(' ', o.status, o.last_error, r.status, r.error ->> 'code') \
                   FROM outbox o JOIN agent_run r ON r.id::text = lower(o.payload ->> 'run_id') \
                  WHERE o.kind = 'agent_job' AND o.partition_key = '{agent}' ORDER BY o.id DESC LIMIT 1"
            ),
        )
        .await
    }

    /// How many lines there are, and how much is on its way or was.
    async fn written(&self) -> String {
        let ws = self.ws;
        let count = |table| format!("(SELECT count(*) FROM {table} WHERE workspace_id = '{ws}')");
        let counts = [count("message"), count("outbox")].join(", ");
        one(&self.su, &format!("SELECT concat_ws(' ', {counts})")).await
    }

    /// The app says that it has done `job`.
    async fn app_reports(&self, key: &str, job: &Value) -> Reply {
        let path = format!(
            "/agent-runs/{}/gateway/complete",
            job["runId"].as_str().expect("a run")
        );
        let report = json!({"job_id": job["id"], "lease_id": job["leaseId"], "status": "succeeded", "body": "done"});
        self.call(key, Method::POST, &path, Some(report)).await
    }
}

/// A seat ends the work immediately, even when no worker polls again.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn removing_an_agent_stops_only_its_work_in_that_room() {
    let _guard = test_lock().await;
    let w = World::new().await.behind_a_gateway().await;
    let key = w.app_key().await;
    let (ws, agent, other) = (w.ws, w.script.id, w.bot.id);
    let [_, public, private, group] = w.rooms(agent).await;
    w.asks(&private, &w.script).await;
    for room in [public, group] {
        let ch = room.id;
        let words = w.asks(&room, &w.script).await;
        let jobs = w.app_takes(&key).await;
        let job = jobs.body["jobs"]
            .as_array()
            .unwrap()
            .iter()
            .find(|job| {
                job["payload"]["prompt"]
                    .as_str()
                    .is_some_and(|prompt| prompt.contains(&words))
            })
            .expect("a job in this room");
        exec(&w.su, &format!(
            "INSERT INTO agent_run (workspace_id, channel_id, agent_member_id, status) VALUES \
             ('{ws}', '{ch}', '{agent}', 'running'), ('{ws}', '{ch}', '{agent}', 'paused'), \
             ('{ws}', '{ch}', '{agent}', 'awaiting_approval'), ('{ws}', '{ch}', '{agent}', 'succeeded'), \
             ('{ws}', '{ch}', '{other}', 'queued'); \
             INSERT INTO approval (workspace_id, channel_id, run_id, requested_by, action_type, expires_at) \
             SELECT workspace_id, channel_id, id, agent_member_id, 'tool_call', now() + interval '1 hour' \
             FROM agent_run WHERE channel_id = '{ch}' AND status = 'awaiting_approval'"
        )).await;
        let door = if room.kind == "group" {
            "dm-agents"
        } else {
            "members"
        };
        let path = format!("/channels/{ch}/{door}/{agent}");
        let out = w.call(&w.owner.jwt, Method::DELETE, &path, None).await;
        assert_eq!(out.status, 200, "{}", out.text);
        let before = w.written().await;
        let late = w.app_reports(&key, job).await;
        assert_eq!(late.status, 404, "{}", late.text);
        assert_eq!(w.written().await, before);
        let states: String = one(
            &w.su,
            &format!(
                "SELECT string_agg(CASE WHEN status = 'cancelled' AND finished_at IS NOT NULL THEN error->>'code' ELSE status::text END, ' ' ORDER BY id) \
               FROM agent_run WHERE channel_id = '{ch}' AND agent_member_id = '{agent}'"
            ),
        )
        .await;
        assert_eq!(
            states, "agent_departed agent_departed agent_departed agent_departed succeeded",
            "{door}"
        );
        assert_eq!(
            one::<String>(
                &w.su,
                &format!("SELECT status::text FROM approval WHERE channel_id = '{ch}'")
            )
            .await,
            "cancelled"
        );
        let sibling = format!("SELECT status::text FROM agent_run WHERE channel_id = '{ch}' AND agent_member_id = '{other}'");
        assert_eq!(one::<String>(&w.su, &sibling).await, "queued");
        assert_eq!(
            w.jobs_open(agent).await,
            1,
            "only the private channel waits"
        );
    }
}

/// The stop holds the run and waits for the counter. Removal must wait behind the stop,
/// leaving its hosted connection and membership available to the stop's inbox write.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn removal_waits_for_the_run_before_locking_the_seat() {
    let _guard = test_lock().await;
    let w = World::connected(Link::Whole).await;
    let agent = w.bot.id;
    let [_, public, _, group] = w.rooms(agent).await;
    for room in [public, group] {
        let ch = room.id;
        w.asks(&room, &w.bot).await;
        let run: Uuid = one(&w.su, &format!("SELECT id FROM agent_run WHERE channel_id = '{ch}' AND agent_member_id = '{agent}'")).await;
        let mut hold = w.su.begin().await.expect("begin");
        sqlx::query("SELECT 1 FROM channel_seq WHERE channel_id = $1 FOR UPDATE")
            .bind(ch)
            .execute(&mut *hold)
            .await
            .unwrap();
        let stop = format!("/agent-runs/{run}/cancel");
        let door = if room.kind == "group" {
            "dm-agents"
        } else {
            "members"
        };
        let path = format!("/channels/{ch}/{door}/{agent}");
        let (stopped, removed, ()) = tokio::join!(
            w.call(&w.owner.jwt, Method::POST, &stop, None),
            async {
                until_waiting(&w.su, 1).await;
                w.call(&w.owner.jwt, Method::DELETE, &path, None).await
            },
            async {
                until_waiting(&w.su, 2).await;
                let waiting: i64 = sqlx::query_scalar(
                    "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() \
                       AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
                )
                .fetch_one(&mut *hold)
                .await
                .unwrap();
                assert_eq!(waiting, 1, "only the stop waits on the counter");
                sqlx::query("SELECT 1 FROM membership m JOIN hosted_agent_connection h ON h.agent_member_id = m.member_id \
                             WHERE m.channel_id = $1 AND m.member_id = $2 FOR SHARE OF h, m NOWAIT")
                    .bind(ch).bind(agent).fetch_one(&mut *hold).await.expect("seat still free");
                hold.rollback().await.unwrap();
            },
        );
        assert_eq!(stopped.status, 200, "{}", stopped.text);
        assert_eq!(removed.status, 200, "{}", removed.text);
    }
}

/// Work of a room goes to an agent that sits there when it is handed out. One that was taken out gets none of it, whichever
/// way it takes its work, and nobody takes its word for what it had taken before.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn work_of_a_room_goes_to_an_agent_that_sits_there() {
    let _guard = test_lock().await;
    let mut wrong = Vec::new();
    for link in [Link::Whole, Link::SignedIn] {
        let w = World::connected(link).await;
        let bot = w.bot.id;
        for room in &w.rooms(bot).await {
            let at = format!("{link:?} {}", room.kind);
            w.asks(room, &w.bot).await;
            let lease = w.claim().await;
            w.take_out(room, bot).await;
            let before = (w.written().await, w.stands(bot).await);
            let report = json!({"leaseHandle": lease, "status": "succeeded", "body": "done"});
            let answer = w.try_tool("oort_run_complete", report).await;
            assert_eq!(answer["error"]["code"], json!(-32003), "{at}: {answer}");
            assert_eq!((w.written().await, w.stands(bot).await), before, "{at}");
            w.leases_run_out(bot).await;
            let taken = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
            assert_eq!(taken, json!({"jobs": []}), "{at}");
            let started = w.tool("oort_job_start", json!({})).await;
            assert_eq!(started["job"], Value::Null, "{at}: {started}");
        }
    }

    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let model = Arc::new(Listener::default());
    for room in &w.rooms(w.script.id).await {
        w.asks(room, &w.script).await;
        w.take_out(room, w.script.id).await;
        work(&model).await;
        assert!(model.heard().is_empty(), "our worker, {}", room.kind);
    }

    for whose in ["the team's", "somebody's own"] {
        let w = World::new().await.behind_a_gateway().await;
        let (key, agent) = (w.app_key().await, w.script.id);
        if whose == "somebody's own" {
            exec(&w.su, &format!(
                "UPDATE agent SET classification = 'personal', classification_source = 'self_registration' WHERE member_id = '{agent}'"
            ))
            .await;
        }
        for room in &w.rooms(agent).await {
            let at = format!("an app, {whose}, {}", room.kind);
            let mut nothing_for_it = async |when: &str| {
                w.leases_run_out(agent).await;
                let waiting = w.app_takes(&key).await;
                if waiting.body != json!({"jobs": []}) {
                    wrong.push(format!("{at}: {when} it is handed {}", waiting.text));
                }
                let stands = w.stands(agent).await;
                let job_reason = if matches!(room.kind, "public" | "private") {
                    momo_outbox::RUN_CANCELLED_JOB_LAST_ERROR
                } else {
                    "agent_departed"
                };
                if stands != format!("done {job_reason} cancelled agent_departed") {
                    wrong.push(format!("{at}: {when} the work stands at {stands}"));
                }
            };
            // It is taken out while it holds a job.
            w.asks(room, &w.script).await;
            let taken = w.app_takes(&key).await;
            let held = &lines(&taken.body["jobs"])[0];
            w.take_out(room, agent).await;
            let before = (w.written().await, w.stands(agent).await);
            let answer = w.app_reports(&key, held).await;
            assert_eq!(answer.status, 404, "{at}: {}", answer.text);
            assert_eq!((w.written().await, w.stands(agent).await), before, "{at}");
            nothing_for_it("after its lease").await;
            w.seat_is(room, agent, "NULL").await;
            nothing_for_it("back in the room").await;

            // It is taken out before it has taken it.
            w.asks(room, &w.script).await;
            w.take_out(room, agent).await;
            nothing_for_it("taken out").await;
            w.seat_is(room, agent, "NULL").await;
            nothing_for_it("back again").await;

            // What it is asked from then on is for it.
            let words = w.asks(room, &w.script).await;
            let taken = w.app_takes(&key).await;
            let jobs = lines(&taken.body["jobs"]);
            assert_eq!(jobs.len(), 1, "{at}: {}", taken.text);
            assert!(taken.text.contains(&words), "{at}: {}", taken.text);
            let answer = w.app_reports(&key, &jobs[0]).await;
            assert_eq!(answer.status, 200, "{at}: {}", answer.text);
        }
    }
    assert_nothing_wrong(wrong);
}

/// To an app a list that is shorter than it asked for is the last one.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn work_that_is_over_makes_room_for_the_next() {
    let _guard = test_lock().await;
    let w = World::new().await.behind_a_gateway().await;
    let (key, agent) = (w.app_key().await, w.script.id);
    let [_, public, private, _] = w.rooms(agent).await;
    for _ in 0..3 {
        w.asks(&private, &w.script).await;
    }
    let asked = [
        w.asks(&public, &w.script).await,
        w.asks(&public, &w.script).await,
    ];
    w.seat_is(&private, agent, "now()").await;
    let path = format!("/agents/{agent}/gateway/jobs/pending?limit=1");
    for words in &asked {
        let waiting = w.call(&key, Method::GET, &path, None).await;
        let jobs = lines(&waiting.body["jobs"]);
        assert_eq!(jobs.len(), 1, "{}", waiting.text);
        let prompt = jobs[0]["payload"]["prompt"].as_str().expect("a call");
        assert!(prompt.contains(words), "{prompt}");
    }
    assert_eq!(w.jobs_open(agent).await, 2);
}

async fn until_waiting(su: &PgPool, many: i64) {
    let began = Instant::now();
    while one::<i64>(
            su,
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .await
            < many
        {
            assert!(began.elapsed() < Duration::from_secs(20), "{many} wait");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
}

/// A person stops the run in the moment that the look of an app ends it. The stop holds the run and comes to its job, the
/// look holds the job and comes to the run, and the database undoes one of the two. Both are answered all the same.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_look_that_meets_a_stop_is_answered() {
    let _guard = test_lock().await;
    let w = World::new().await.behind_a_gateway().await;
    let (key, agent) = (w.app_key().await, w.script.id);
    let [_, room, _, _] = w.rooms(agent).await;
    w.asks(&room, &w.script).await;
    // A stale job from before removal began stopping runs still exercises claim-time cleanup.
    w.seat_is(&room, agent, "now()").await;
    let runs = format!("SELECT id FROM agent_run WHERE agent_member_id = '{agent}'");
    let run: Uuid = one(&w.su, &runs).await;
    // The stop comes to the counter of the room once it holds the run, and waits there.
    let mut hold = w.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM channel_seq WHERE channel_id = $1 FOR UPDATE")
        .bind(room.id)
        .execute(&mut *hold)
        .await
        .expect("hold the counter");
    let [stop, look] = [
        format!("/agent-runs/{run}/cancel"),
        format!("/agents/{agent}/gateway/jobs/pending"),
    ];
    let (stopped, looked, ()) = tokio::join!(
        w.call(&w.owner.jwt, Method::POST, &stop, None),
        async {
            until_waiting(&w.su, 1).await;
            w.call(&key, Method::GET, &look, None).await
        },
        async {
            until_waiting(&w.su, 2).await;
            hold.rollback().await.expect("let go");
        },
    );
    assert_eq!(looked.status, 200, "{}", looked.text);
    assert_eq!(looked.body, json!({"jobs": []}));
    assert_eq!(stopped.status, 200, "{}", stopped.text);
    let stands = w.stands(agent).await;
    let over = ["human_cancelled", "agent_departed"];
    assert!(
        stands.starts_with("done ")
            && over
                .iter()
                .any(|why| stands.ends_with(&format!(" cancelled {why}"))),
        "{stands}"
    );
}

/// The role of our worker reads past the policy that keeps the workspaces apart, so the statement names its own. The agent
/// is given a seat in the other room, which no route does, so that nothing but the workspace is left to tell them apart.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_message_of_another_workspace_is_in_nobodys_window() {
    let _guard = test_lock().await;
    let (here, there) = (World::new().await, World::new().await);
    let ours = here.say(&here.member.jwt, here.room, None, "ours").await;
    let theirs = there
        .say(&there.member.jwt, there.room, None, "theirs")
        .await;
    exec(&there.su, &format!(
        "BEGIN; SET LOCAL session_replication_role = replica; \
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{}', '{}', '{}'); COMMIT;",
        there.ws, there.room, here.script.id
    ))
    .await;
    for pool in [here.app.clone(), momo_worker_pool().await] {
        let mut window = vec![
            json!({"message_id": ours, "body": "then"}),
            json!({"message_id": theirs, "body": "then"}),
            json!({"body": "of no message"}),
        ];
        let agent = here.script.id;
        let window = with_tenant_tx(&pool, here.ws, move |conn| {
            Box::pin(async move {
                momo_messaging::refresh_context_windows_in_tx(conn, agent, vec![&mut window])
                    .await?;
                Ok(window)
            })
        })
        .await
        .expect("refresh");
        assert_eq!(window, [json!({"message_id": ours, "body": "ours"})]);
    }
}

// ---- a signal ------------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_signals_job_carries_its_thread_as_it_is_now() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let [address, install, audit, hook] = [(); 4].map(|_| Uuid::new_v4());
    let (ws, room, owner, bot) = (w.ws, w.room, w.owner.id, w.bot.id);
    exec(&w.su, &format!(
        "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{hook}', '{ws}', 'agent', 'an address', 'hook-{hook}'); \
         INSERT INTO membership (workspace_id, channel_id, member_id) VALUES ('{ws}', '{room}', '{hook}'); \
         INSERT INTO audit_log (id, workspace_id, actor_member_id, action) VALUES ('{audit}', '{ws}', '{owner}', 'webhook.issued'); \
         INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id) \
           VALUES ('{install}', '{ws}', 'external_webhook', '{owner}', '{audit}'); \
         INSERT INTO webhook_installation (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, \
                                           assigned_agent_id, automation_stage, created_by, created_audit_id) \
           VALUES ('{address}', '{ws}', '{room}', '{install}', '{hook}', 'raw_json', 'an address', '{bot}', 'open_work', '{owner}', '{audit}');"
    ))
    .await;
    let [first, old, last] = ["first", "old", "last"].map(word);
    let source = json!({"source": "external_webhook", "webhook_mode": "raw_json"});
    let signal = w.stored(hook, None, source, None).await;
    let thread = Place {
        name: "signal",
        channel: room,
        root: Some(signal),
    };
    let gone = w.says(&w.member, &thread, &first).await;
    let edited = w.says(&w.member, &thread, &old).await;
    let stays = w.says(&w.member, &thread, &last).await;
    let seq: i64 = one(
        &w.su,
        &format!("SELECT seq FROM message WHERE id = '{signal}'"),
    )
    .await;
    with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let made = signal_run_in_tx(
                conn,
                SignalAddress {
                    workspace_id: ws,
                    address_id: address,
                    channel_id: room,
                },
                SignalMessageContext {
                    signal_id: Uuid::new_v4(),
                    message_id: signal,
                    message_seq: seq,
                    author_member_id: hook,
                    body: "a stored line",
                    hlc_ts: 0,
                    group_key: "recent-context",
                    self_reentry: false,
                },
                &AddressGateState {
                    ingress_status: IngressStatus::Active,
                    automation_paused: false,
                    assigned_agent_id: Some(bot),
                    automation_stage: AutomationStage::OpenWork,
                },
                RemainingChecks {
                    assignee_person_valid: true,
                    execution_site_confirmed: true,
                    switches_on: true,
                    group_idle: true,
                },
                &SignalDispatchRuntime {
                    gateway_enabled: false,
                    hosted_delivery_enabled: true,
                    context_max_messages: 30,
                    instance_id: Some("recent-context".into()),
                },
            )
            .await?;
            assert!(matches!(made, SignalDispatch::CreateRun { .. }), "{made:?}");
            Ok(())
        })
    })
    .await
    .expect("a signal");
    let copy = w.queued(bot).await;
    assert_eq!(copy.len(), 4, "{copy:?}");

    w.delete(&w.member, gone).await;
    let new = word("new");
    w.edit(&w.member, edited, &new).await;
    let edits = [(edited, new)];
    let taken = w.tool("oort_jobs_claim", json!({})).await;
    let expected = as_it_is_now(&copy, &[gone], &edits);
    let never = [first.as_str(), &old];
    let mut wrong = wrong_with(Link::Whole, "taken", &taken, &expected, &never);

    w.delete(&w.member, stays).await;
    let lease = taken["jobs"][0]["leaseHandle"].clone();
    let again = w
        .tool("oort_job_start", json!({"leaseHandle": lease}))
        .await;
    let expected = as_it_is_now(&copy, &[gone, stays], &edits);
    let never = [first.as_str(), &old, &last];
    let again = wrong_with(Link::Whole, "taken up again", &again, &expected, &never);
    wrong.extend(again);
    assert_nothing_wrong(wrong);
}

// ---- an app in gateway mode, and our own worker --------------------------------------------------------------------

impl World {
    /// A key for an app that takes the jobs of `script`.
    async fn app_key(&self) -> String {
        let path = format!("/agents/{}/credentials", self.script.id);
        let made = self
            .call(
                &self.owner.jwt,
                Method::POST,
                &path,
                Some(json!({"label": "an app"})),
            )
            .await;
        assert_eq!(made.status, 201, "{}", made.text);
        made.body["token"].as_str().expect("a key").to_string()
    }

    async fn app_takes(&self, key: &str) -> Reply {
        let path = format!("/agents/{}/gateway/jobs/pending", self.script.id);
        let waiting = self.call(key, Method::GET, &path, None).await;
        assert_eq!(waiting.status, 200, "{}", waiting.text);
        waiting
    }

    /// In `place`: a job for `script` is queued, and then one message is deleted, one is edited and one is taken down. The
    /// conversation as it is now, and the words that are gone.
    async fn a_job_and_three_changes(&self, place: &Place) -> (Vec<Value>, [String; 3]) {
        let [first, old, third] = ["first", "old", "third"].map(word);
        let two = place.name == "two";
        // Alone with somebody an agent is called by every message, and what follows joins the job that waits.
        if two {
            self.says(&self.owner, place, "and now").await;
        }
        let gone = self.says(&self.owner, place, &first).await;
        let edited = self.says(&self.owner, place, &old).await;
        let third_line = if two {
            self.says(&self.owner, place, &third).await
        } else {
            self.says(&self.member, place, &third).await
        };
        self.says(&self.owner, place, "and this stays").await;
        if !two {
            let call = format!("@{} and now", self.script.handle);
            self.says(&self.owner, place, &call).await;
        }
        let copy = self.queued(self.script.id).await;
        assert!(
            [gone, edited, third_line]
                .iter()
                .all(|id| copy.iter().any(|line| id_of(line) == *id)),
            "{}: {copy:?}",
            place.name
        );
        self.delete(&self.owner, gone).await;
        let new = word("new");
        self.edit(&self.owner, edited, &new).await;
        if two {
            self.delete(&self.owner, third_line).await;
        } else {
            self.take_down(&self.reader().await, third_line).await;
        }
        let now = as_it_is_now(&copy, &[gone, third_line], &[(edited, new)]);
        assert_eq!(now.len() + 2, copy.len());
        assert_eq!(self.jobs_open(self.script.id).await, 1, "{}", place.name);
        (now, [first, old, third])
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_app_that_takes_jobs_gets_the_conversation_as_it_is_now() {
    let _guard = test_lock().await;
    let w = World::new().await.behind_a_gateway().await;
    let key = w.app_key().await;
    let mut wrong = Vec::new();
    for place in &w.places(w.script.id).await {
        let (now, never) = w.a_job_and_three_changes(place).await;
        let waiting = w.app_takes(&key).await;
        let never = never.each_ref().map(String::as_str);
        wrong.extend(still_said(place.name, &waiting.text, &never));
        let jobs = lines(&waiting.body["jobs"]);
        assert_eq!(jobs.len(), 1, "{}: {}", place.name, waiting.text);
        if jobs[0]["payload"]["recent_messages"] != json!(now) {
            wrong.push(format!("{}: not the conversation there is now", place.name));
        }
        no_jobs_wait(&w.su).await;
    }
    assert_nothing_wrong(wrong);
}

/// A model that answers with one word and remembers what it was asked with: the lines, and whose they are.
#[derive(Default)]
struct Listener(Mutex<Vec<Vec<(String, String)>>>);

impl Listener {
    fn heard(&self) -> Vec<Vec<(String, String)>> {
        std::mem::take(&mut self.0.lock().unwrap())
    }

    /// What is wrong with what it was asked with. Nothing is, when it was asked once, the conversation in it is `expected`
    /// line by line, and none of `never` is anywhere in it.
    fn wrong_with(&self, at: &str, agent: Uuid, expected: &[Value], never: &[&str]) -> Vec<String> {
        let heard = self.heard();
        assert_eq!(heard.len(), 1, "{at}: asked once");
        let all: Vec<&str> = heard[0].iter().map(|(_, line)| line.as_str()).collect();
        let mut wrong = still_said(at, &all.join("\n"), never);
        let spoken = heard[0].iter().filter(|(role, _)| role != "system");
        let spoken: Vec<&str> = spoken.map(|(_, line)| line.as_str()).collect();
        let expected: Vec<String> = expected
            .iter()
            .map(|line| {
                let words = line["body"].as_str().expect("words");
                let author: Uuid =
                    serde_json::from_value(line["author_member_id"].clone()).expect("an author");
                if author == agent {
                    return words.to_string();
                }
                let name = line["author_display"].as_str().expect("a name");
                format!("[{name}] {words}")
            })
            .collect();
        if spoken != expected {
            wrong.push(format!("{at}: asked with {spoken:?}, not {expected:?}"));
        }
        wrong
    }
}

#[async_trait::async_trait]
impl ChatProvider for Listener {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let lines = request.messages.iter();
        let lines = lines.map(|message| (message.role.clone(), message.content.clone()));
        self.0.lock().unwrap().push(lines.collect());
        Ok(ChatCompletion {
            text: "yes".to_string(),
            usage: None,
            tool_calls: Vec::new(),
            web_search_requests: 0,
        })
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        _sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        self.complete(endpoint, request).await
    }
}

/// Jobs that another test left behind are not this test's.
async fn no_jobs_wait(su: &PgPool) {
    exec(su, "UPDATE outbox SET status = 'done', processed_at = now() WHERE kind = 'agent_job' AND status IN ('pending', 'processing')").await;
}

/// The real worker takes every job that waits.
async fn work(model: &Arc<Listener>) {
    let config = WorkerConfig::for_target(database_url()).with_env_bearer("not-a-key");
    AgentWorker::new(momo_worker_pool().await, model.clone(), config)
        .drain_once()
        .await
        .expect("drain");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn our_worker_asks_its_model_with_the_conversation_as_it_is_now() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let model = Arc::new(Listener::default());
    let mut wrong = Vec::new();
    for place in &w.places(w.script.id).await {
        let (now, never) = w.a_job_and_three_changes(place).await;
        work(&model).await;
        let never = never.each_ref().map(String::as_str);
        wrong.extend(model.wrong_with(place.name, w.script.id, &now, &never));
    }
    assert_nothing_wrong(wrong);
}

// ---- the call itself -----------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn work_whose_call_is_gone_goes_to_nobody() {
    let _guard = test_lock().await;
    let nothing = json!({"job": null, "started": false, "resumed": false});
    let over = json!({"job": null, "started": false, "resumed": true, "closed": "run_settled"});

    for link in [Link::Whole, Link::SignedIn, Link::AsInvited] {
        let w = World::connected(link).await;
        for place in &w.places(w.bot.id).await {
            let at = format!("{link:?} {}", place.name);
            for desk in [false, true] {
                // Whoever is alone with an agent has nobody else to report what they said themselves.
                if desk && place.name == "two" {
                    continue;
                }
                let who = if desk { &w.member } else { &w.owner };
                let goes = async |call: Uuid| {
                    if desk {
                        w.take_down(&w.reader().await, call).await;
                    } else {
                        w.delete(who, call).await;
                    }
                };
                // Before anybody took it.
                let words = word("call");
                let text = format!("@{} {words}", w.bot.handle);
                let call = w.says(who, place, &text).await;
                assert_eq!(w.jobs_open(w.bot.id).await, 1, "{at}");
                goes(call).await;
                let taken = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
                assert_eq!(taken, json!({"jobs": []}), "{at}");
                assert_eq!(w.tool("oort_job_start", json!({})).await, nothing, "{at}");

                // While somebody holds it.
                let call = w.says(who, place, &text).await;
                let lease = w.claim().await;
                goes(call).await;
                let again = w
                    .tool("oort_job_start", json!({"leaseHandle": lease}))
                    .await;
                assert_eq!(again, over, "{at}");
                assert_eq!(w.jobs_open(w.bot.id).await, 0, "{at}");
            }
        }
    }

    // An app, and our own worker.
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let model = Arc::new(Listener::default());
    for place in &w.places(w.script.id).await {
        let text = format!("@{} {}", w.script.handle, word("call"));
        let call = w.says(&w.owner, place, &text).await;
        assert_eq!(w.jobs_open(w.script.id).await, 1, "{}", place.name);
        w.delete(&w.owner, call).await;
        work(&model).await;
        assert!(model.heard().is_empty(), "{}", place.name);
    }
    let w = w.behind_a_gateway().await;
    let key = w.app_key().await;
    for place in &w.places(w.script.id).await {
        let text = format!("@{} {}", w.script.handle, word("call"));
        let call = w.says(&w.owner, place, &text).await;
        assert_eq!(w.jobs_open(w.script.id).await, 1, "{}", place.name);
        w.delete(&w.owner, call).await;
        let waiting = w.app_takes(&key).await;
        assert_eq!(waiting.body, json!({"jobs": []}), "{}", place.name);
    }
}

/// The worker has everything together that it will ask its model with, and waits for one more look at the room. The call
/// goes in the meantime.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_that_goes_at_the_last_moment_stops_the_model() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let model = Arc::new(Listener::default());
    let text = format!("@{} {}", w.script.handle, word("call"));
    let call = w.say(&w.member.jwt, w.room, None, &text).await;
    let mut hold = w.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM channel WHERE id = $1 FOR NO KEY UPDATE")
        .bind(w.room)
        .execute(&mut *hold)
        .await
        .expect("hold the room");
    let turn = tokio::spawn({
        let model = Arc::clone(&model);
        async move { work(&model).await }
    });
    let began = Instant::now();
    while one::<i64>(
        &w.su,
        "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock' \
            AND query LIKE '%archived_at IS NOT NULL%FOR SHARE%'",
    )
    .await
        == 0
    {
        assert!(began.elapsed() < Duration::from_secs(20), "it never looks");
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    w.delete(&w.member, call).await;
    hold.rollback().await.expect("let go");
    turn.await.expect("the turn ends");
    assert!(model.heard().is_empty());
}

// ---- what it costs -------------------------------------------------------------------------------------------------

/// The statements that read the messages of the conversations, among all that sqlx runs on this thread (it logs each one
/// under `sqlx::query`). The server under test runs on the test's own current-thread runtime.
#[derive(Clone, Default)]
struct Statements(Arc<Mutex<Vec<String>>>);

/// Reads messages by their ids.
const OF_MESSAGES: [&str; 2] = ["m.id = ANY($1)", "m.props"];
/// Asks where the agent of these runs sits.
const OF_SEATS: [&str; 2] = ["r.id = ANY($3)", "membership"];

impl Statements {
    /// How many there were, and how many of them say both.
    fn take(&self, both: [&str; 2]) -> (usize, usize) {
        let all = std::mem::take(&mut *self.0.lock().unwrap());
        let ours = all
            .iter()
            .filter(|text| both.iter().all(|part| text.contains(part)));
        (all.len(), ours.count())
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for Statements {
    fn on_event(
        &self,
        event: &tracing::Event<'_>,
        _context: tracing_subscriber::layer::Context<'_, S>,
    ) {
        struct Text(String);
        impl tracing::field::Visit for Text {
            fn record_debug(&mut self, _: &tracing::field::Field, value: &dyn std::fmt::Debug) {
                self.0 += &format!("{value:?} ");
            }
        }
        if event.metadata().target() == "sqlx::query" {
            let mut text = Text(String::new());
            event.record(&mut text);
            self.0.lock().unwrap().push(text.0);
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn one_statement_brings_every_job_of_a_call_up_to_date() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let _guard = test_lock().await;
    let w = World::new().await;
    let count = Statements::default();
    let _capture = tracing_subscriber::registry()
        .with(count.clone())
        .set_default();
    for jobs in [1usize, 5] {
        for _ in 0..jobs {
            let text = format!("@{} {}", w.bot.handle, word("call"));
            w.say(&w.owner.jwt, w.room, None, &text).await;
        }
        count.take(OF_MESSAGES);
        let taken = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
        let (all, ours) = count.take(OF_MESSAGES);
        assert_eq!(lines(&taken["jobs"]).len(), jobs, "{taken}");
        assert!(all > jobs, "the server's statements are counted: {all}");
        assert_eq!(ours, 1, "{jobs} jobs, {all} statements");
        for job in lines(&taken["jobs"]) {
            assert!(!lines(&job["work"]["recentMessages"]).is_empty(), "{job}");
            w.finish(job["leaseHandle"].as_str().expect("a lease"))
                .await;
        }
    }

    // Where an app's agent sits is asked once as well, and not while nothing waits for it.
    let w = w.behind_a_gateway().await;
    let key = w.app_key().await;
    for jobs in [0usize, 1, 5] {
        for _ in 0..jobs {
            let text = format!("@{} {}", w.script.handle, word("call"));
            w.say(&w.owner.jwt, w.room, None, &text).await;
        }
        count.take(OF_SEATS);
        let waiting = w.app_takes(&key).await;
        let (all, ours) = count.take(OF_SEATS);
        let taken = lines(&waiting.body["jobs"]);
        assert_eq!(taken.len(), jobs, "{}", waiting.text);
        assert!(all > jobs, "the server's statements are counted: {all}");
        assert_eq!(ours, jobs.min(1), "{jobs} jobs, {all} statements");
        for job in &taken {
            assert_eq!(w.app_reports(&key, job).await.status, 200);
        }
    }
}
