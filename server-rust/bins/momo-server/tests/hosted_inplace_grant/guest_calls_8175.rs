//! #8175 — ADR-0219 D8-2: a guest's call of an agent that runs outside this server starts nothing.
//!
//! | test | proves |
//! |---|---|
//! | `a_guests_call_of_an_outside_agent_starts_nothing_on_any_road_8175` | owner · admin · member · guest · a guest who was made a member · a member whose role in the room is guest · a person who left × mention in an approved room · mention in a room the connection was not approved for · reply in a thread the agent opened · bare text in a one-to-one with it · mention in a direct message it is not in · a scheduled message · plain talk: for a guest 0 run · 0 job · 0 approval · 0 inbox line · 0 line from the server or the agent, and one audit row `agent_guest_not_allowed`; for a member every road starts what it did, whatever their role in the room says (ADR-0219 D1) |
//! | `a_guests_call_of_an_agent_this_server_runs_is_as_it_was_8175` | a managed agent: one run and one job, called by a guest or a member |
//! | `a_guest_is_told_beforehand_that_it_will_not_answer_8175` | `agent-dm-delivery` in a one-to-one with the outside agent the owner opened: `open` for a member, `not_approvable` for a guest (a word every app version has a sentence for), the owner's own is `open`; with an agent this server runs, `not_hosted` for both |
//! | `a_card_whose_caller_became_a_guest_releases_nothing_8175` | the caller of a waiting in-place card becomes a guest → approving is 409, the room is not granted, the run stays held, 0 job, the card still waits; rejecting it ends it; once the caller is a member again the same approval goes through |

use super::read_tier_7104::seed_managed_agent_7104;
use super::*;

const REASON: &str = "agent_guest_not_allowed";

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Tally {
    runs: i64,
    jobs: i64,
    approvals: i64,
    /// Lines in the inboxes of outside agents.
    inbox: i64,
    /// Messages a person did not write.
    said: i64,
}

impl Tally {
    const NOTHING: Tally = Tally {
        runs: 0,
        jobs: 0,
        approvals: 0,
        inbox: 0,
        said: 0,
    };

    async fn of(su: &PgPool, ws: Uuid) -> Tally {
        let (runs, jobs, approvals, inbox, said): (i64, i64, i64, i64, i64) = sqlx::query_as(
            "SELECT (SELECT count(*) FROM agent_run WHERE workspace_id=$1), \
                    (SELECT count(*) FROM outbox WHERE workspace_id=$1 AND kind='agent_job'), \
                    (SELECT count(*) FROM approval WHERE workspace_id=$1), \
                    (SELECT count(*) FROM hosted_agent_inbox_event WHERE workspace_id=$1), \
                    (SELECT count(*) FROM message m JOIN member a ON a.id=m.author_member_id \
                      WHERE m.workspace_id=$1 AND (a.kind='agent' OR m.type<>'text'))",
        )
        .bind(ws)
        .fetch_one(su)
        .await
        .expect("tally");
        Tally {
            runs,
            jobs,
            approvals,
            inbox,
            said,
        }
    }

    fn since(self, before: Tally) -> Tally {
        Tally {
            runs: self.runs - before.runs,
            jobs: self.jobs - before.jobs,
            approvals: self.approvals - before.approvals,
            inbox: self.inbox - before.inbox,
            said: self.said - before.said,
        }
    }
}

async fn skips(su: &PgPool, ws: Uuid) -> Vec<String> {
    sqlx::query_scalar(
        "SELECT COALESCE(detail->>'reason', '-') FROM audit_log \
          WHERE workspace_id=$1 AND action IN ('agent.mention.skipped','agent.thread_wake.skipped') \
          ORDER BY id",
    )
    .bind(ws)
    .fetch_all(su)
    .await
    .expect("skips")
}

async fn seed_dm(su: &PgPool, ws: Uuid, people: &[Uuid]) -> Uuid {
    let dm = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO channel(id, workspace_id, kind, dm_key, created_by) \
         VALUES($1,$2,'dm',$1::text,$3)",
    )
    .bind(dm)
    .bind(ws)
    .bind(people[0])
    .execute(su)
    .await
    .expect("seed dm");
    sqlx::query("INSERT INTO channel_seq(channel_id, workspace_id, last_seq) VALUES($1,$2,0)")
        .bind(dm)
        .bind(ws)
        .execute(su)
        .await
        .expect("seed dm seq");
    for person in people {
        join(su, ws, dm, *person).await;
    }
    dm
}

async fn post(client: &reqwest::Client, url: String, jwt: &str, body: Value) -> (u16, Value) {
    let response = client
        .post(url)
        .bearer_auth(jwt)
        .json(&body)
        .send()
        .await
        .expect("the server answers");
    let status = response.status().as_u16();
    (status, response.json().await.unwrap_or(Value::Null))
}

/// The roads a person can call an outside agent by, and plain talk where it can read.
const ROADS: [&str; 7] = [
    "mention",
    "mention where not approved",
    "thread reply",
    "one to one",
    "mention in a dm it is not in",
    "scheduled",
    "plain talk",
];

struct Caller {
    who: &'static str,
    person: Person,
    /// The one the caller has a direct message with.
    friend: Uuid,
}

async fn take_road(
    client: &reqwest::Client,
    base: &str,
    su: &PgPool,
    f: &Fixture,
    caller: &Caller,
    road: &str,
) -> (u16, Tally, Vec<String>) {
    let ws = f.workspace;
    let named = format!("@{} 이것 좀 봐 줄래요?", f.agent_handle);
    let mut thread = None;
    let (room, words) = match road {
        "mention" | "scheduled" => (f.home, named),
        "mention where not approved" => (f.room, named),
        "plain talk" => (f.home, "점심 뭐 먹을까요".to_string()),
        "thread reply" => {
            let opened = tool(
                client,
                base,
                &f.bearer,
                "oort_message_post",
                json!({"channelId": f.home, "clientMsgId": Uuid::new_v4(), "body": "정리했어요"}),
            )
            .await;
            assert!(opened["error"].is_null(), "{opened}");
            let root: Uuid = sqlx::query_scalar(
                "SELECT id FROM message WHERE channel_id=$1 AND author_member_id=$2 \
                  ORDER BY seq DESC LIMIT 1",
            )
            .bind(f.home)
            .bind(f.agent)
            .fetch_one(su)
            .await
            .expect("the agent's thread");
            thread = Some(root);
            (f.home, "표도 넣어 줄래요?".to_string())
        }
        "one to one" => {
            let dm = seed_dm(su, ws, &[caller.person.id, f.agent]).await;
            if caller.person.id != f.owner.id {
                sqlx::query(
                    "UPDATE hosted_agent_connection \
                        SET approved_dm_channel_ids = approved_dm_channel_ids || $2 WHERE id=$1",
                )
                .bind(f.connection)
                .bind(dm)
                .execute(su)
                .await
                .expect("the owner opened this conversation");
            }
            (dm, "이것 좀 봐 줄래요?".to_string())
        }
        "mention in a dm it is not in" => (
            seed_dm(su, ws, &[caller.person.id, caller.friend]).await,
            named,
        ),
        other => panic!("{other}"),
    };
    if caller.who == "gone" {
        sqlx::query("UPDATE membership SET left_at=now() WHERE channel_id=$1 AND member_id=$2")
            .bind(room)
            .bind(caller.person.id)
            .execute(su)
            .await
            .expect("left the room");
    }
    let (before, told) = (Tally::of(su, ws).await, skips(su, ws).await.len());
    let jwt = &caller.person.jwt;
    let status = if road == "scheduled" {
        let (made, body) = post(
            client,
            format!("{base}/v1/workspaces/{ws}/channels/{room}/scheduled-messages"),
            jwt,
            json!({"body": words, "clientRequestId": Uuid::new_v4(),
                   "sendAtMs": chrono::Utc::now().timestamp_millis() + 3_600_000}),
        )
        .await;
        match body["scheduledMessage"]["id"].as_str() {
            None => made,
            Some(id) => {
                let url = format!("{base}/v1/workspaces/{ws}/scheduled-messages/{id}/send-now");
                post(client, url, jwt, json!({})).await.0
            }
        }
    } else {
        let mut body = json!({"clientMsgId": Uuid::new_v4(), "body": words});
        if let Some(root) = thread {
            body["rootId"] = json!(root);
        }
        let url = format!("{base}/v1/workspaces/{ws}/channels/{room}/messages");
        post(client, url, jwt, body).await.0
    };
    let after = Tally::of(su, ws).await.since(before);
    (status, after, skips(su, ws).await.split_off(told))
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8175)"]
async fn a_guests_call_of_an_outside_agent_starts_nothing_on_any_road_8175() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let mut table = String::new();
    let mut wrong = 0;

    for who in [
        "owner",
        "admin",
        "member",
        "guest",
        "was a guest",
        "guest of the room",
        "gone",
    ] {
        let f = seed(&su).await;
        let role = match who {
            "owner" => "owner",
            "admin" => "admin",
            "guest" | "was a guest" => "guest",
            _ => "member",
        };
        let person = if who == "owner" {
            Person {
                id: f.owner.id,
                jwt: f.owner.jwt.clone(),
            }
        } else {
            seed_human(&su, f.workspace, "caller", role).await
        };
        for room in [f.home, f.room] {
            join(&su, f.workspace, room, person.id).await;
        }
        if matches!(who, "guest" | "was a guest" | "guest of the room") {
            sqlx::query(
                "UPDATE membership SET role='guest' WHERE workspace_id=$1 AND member_id=$2",
            )
            .bind(f.workspace)
            .bind(person.id)
            .execute(&su)
            .await
            .expect("a guest's role in the rooms");
        }
        if who == "was a guest" {
            // The door an owner makes a guest a member by. It leaves the rooms as they are.
            let made = client
                .patch(format!(
                    "{base}/v1/workspaces/{}/members/{}/role",
                    f.workspace, person.id
                ))
                .bearer_auth(&f.owner.jwt)
                .json(&json!({"role": "member"}))
                .send()
                .await
                .expect("the server answers");
            assert_eq!(made.status().as_u16(), 200);
        }
        let caller = Caller {
            who,
            person,
            friend: f.member.id,
        };
        for road in ROADS {
            let (status, got, skipped) = take_road(&client, &base, &su, &f, &caller, road).await;
            // The fixture's second outside agent sits in both rooms and reads them too.
            let heard = |lines| Tally {
                inbox: lines,
                ..Tally::NOTHING
            };
            let started = |lines| Tally {
                runs: 1,
                jobs: 1,
                ..heard(lines)
            };
            let (want_status, want, want_skips): (u16, Tally, Vec<&str>) = match (who, road) {
                ("gone", _) => (403, Tally::NOTHING, vec![]),
                ("guest", "plain talk") => (201, Tally::NOTHING, vec![]),
                ("guest", _) => (201, Tally::NOTHING, vec![REASON]),
                // The job's line, and the message's line to each of the two.
                (_, "mention" | "thread reply" | "scheduled") => (201, started(3), vec![]),
                // One card and the run it holds. The connection is not approved for this room.
                (_, "mention where not approved") => (
                    201,
                    Tally {
                        runs: 1,
                        approvals: 1,
                        said: 1,
                        ..heard(1)
                    },
                    vec![],
                ),
                (_, "one to one") => (201, started(2), vec![]),
                // The other person is asked whether it may come in.
                (_, "mention in a dm it is not in") => (
                    201,
                    Tally {
                        runs: 1,
                        approvals: 1,
                        said: 1,
                        ..Tally::NOTHING
                    },
                    vec![],
                ),
                _ => (201, heard(2), vec![]),
            };
            let want_status = if road == "scheduled" && want_status == 201 {
                200
            } else {
                want_status
            };
            let right = status == want_status && got == want && skipped == want_skips;
            wrong += usize::from(!right);
            table.push_str(&format!(
                "{} {who} | {road} | {status} {got:?} {skipped:?}{}\n",
                if right { "ok   " } else { "WRONG" },
                if right {
                    String::new()
                } else {
                    format!("\n      not {want_status} {want:?} {want_skips:?}")
                }
            ));
        }
    }
    assert_eq!(wrong, 0, "\n{table}");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8175)"]
async fn a_guests_call_of_an_agent_this_server_runs_is_as_it_was_8175() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let (_, handle) = seed_managed_agent_7104(&su, &f, "inside").await;
    let guest = seed_human(&su, f.workspace, "guest", "guest").await;
    join(&su, f.workspace, f.home, guest.id).await;
    for (jwt, lines) in [(&guest.jwt, 0), (&f.member.jwt, 2)] {
        let before = Tally::of(&su, f.workspace).await;
        let words = format!("@{handle} 오늘 할 일 정리해 줄래요?");
        send(&client, &base, &f, jwt, f.home, &words).await;
        let got = Tally::of(&su, f.workspace).await.since(before);
        let want = Tally {
            runs: 1,
            jobs: 1,
            inbox: lines,
            ..Tally::NOTHING
        };
        assert_eq!(got, want);
    }
    assert!(skips(&su, f.workspace).await.is_empty());
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8175)"]
async fn a_guest_is_told_beforehand_that_it_will_not_answer_8175() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let f = seed(&su).await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    let (inside, _) = seed_managed_agent_7104(&su, &f, "inside").await;
    let guest = seed_human(&su, f.workspace, "guest", "guest").await;
    for (who, person, outside) in [
        ("owner", &f.owner, "open"),
        ("member", &f.member, "open"),
        ("guest", &guest, "not_approvable"),
    ] {
        for (agent, state) in [(f.agent, outside), (inside, "not_hosted")] {
            let dm = seed_dm(&su, f.workspace, &[person.id, agent]).await;
            sqlx::query(
                "UPDATE hosted_agent_connection \
                    SET approved_dm_channel_ids = approved_dm_channel_ids || $2 \
                  WHERE id=$1 AND agent_member_id=$3",
            )
            .bind(f.connection)
            .bind(dm)
            .bind(agent)
            .execute(&su)
            .await
            .expect("the owner opened this conversation");
            let answer: Value = client
                .get(format!(
                    "{base}/v1/workspaces/{}/channels/{dm}/agent-dm-delivery",
                    f.workspace
                ))
                .bearer_auth(&person.jwt)
                .send()
                .await
                .expect("the server answers")
                .json()
                .await
                .expect("a body");
            assert_eq!(answer["state"], json!(state), "{who}: {answer}");
        }
    }
}

async fn set_role(su: &PgPool, f: &Fixture, member: Uuid, role: &str) {
    sqlx::query(
        "UPDATE workspace_membership SET role=$3::membership_role \
          WHERE workspace_id=$1 AND member_id=$2",
    )
    .bind(f.workspace)
    .bind(member)
    .bind(role)
    .execute(su)
    .await
    .expect("set role");
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18 (#8175)"]
async fn a_card_whose_caller_became_a_guest_releases_nothing_8175() {
    ensure_schema_and_roles();
    let su = superuser_pool().await;
    let base = start_server(momo_app_pool().await, true).await;
    let client = reqwest::Client::new();
    for ending in ["reject", "member again"] {
        let f = seed(&su).await;
        let words = format!("@{} 이 방 PR 좀 봐 줄래요?", f.agent_handle);
        send(&client, &base, &f, &f.member.jwt, f.room, &words).await;
        let cards = in_place_cards(&su, &f, f.room).await;
        assert_eq!(cards.len(), 1);
        let (approval, run, _) = cards[0];
        set_role(&su, &f, f.member.id, "guest").await;

        let before = Tally::of(&su, f.workspace).await;
        let (status, body) = decide(
            &client,
            &base,
            &f,
            &f.owner.jwt,
            approval,
            true,
            Uuid::new_v4(),
        )
        .await;
        assert_eq!(status, 409, "{body}");
        assert_eq!(
            Tally::of(&su, f.workspace).await.since(before),
            Tally::NOTHING
        );
        assert!(
            !room_granted(&su, &f, f.room).await,
            "the room is as it was"
        );
        assert_eq!(run_state(&su, run).await.0, "awaiting_approval");
        let waits: String = sqlx::query_scalar("SELECT status::text FROM approval WHERE id=$1")
            .bind(approval)
            .fetch_one(&su)
            .await
            .unwrap();
        assert_eq!(waits, "pending");
        let why: Vec<String> = sqlx::query_scalar(
            "SELECT detail->>'reason' FROM audit_log \
              WHERE workspace_id=$1 AND action='action.refused'",
        )
        .bind(f.workspace)
        .fetch_all(&su)
        .await
        .unwrap();
        assert_eq!(why, [REASON]);

        let approve = ending == "member again";
        if approve {
            set_role(&su, &f, f.member.id, "member").await;
        }
        let (status, body) = decide(
            &client,
            &base,
            &f,
            &f.owner.jwt,
            approval,
            approve,
            Uuid::new_v4(),
        )
        .await;
        assert_eq!(status, 200, "{ending}: {body}");
        assert_eq!(jobs_for_agent(&su, &f).await, i64::from(approve));
        let state = run_state(&su, run).await.0;
        assert_eq!(state, if approve { "queued" } else { "cancelled" });
    }
}
