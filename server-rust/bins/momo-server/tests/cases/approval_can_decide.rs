//! #8126 (ADR-0186 v6 R-f) — `canDecide` on the two reads of waiting approvals, held to the decision route.
//!
//! A list that shows somebody 「응답 필요」 and then refuses their press asked the wrong person. So the
//! suite puts every kind of card in front of every kind of person, reads what `GET …/approvals` and the
//! inbox say to each, and lets each of them press the real route:
//!
//! Each person reads and presses the same fresh card, then checks the receipt and stored state.
//!
//! | test | revert that makes it red |
//! |---|---|
//! | `the_people_told_they_may_decide_are_the_people_the_route_says_yes_to` | make `canDecide` a constant, drop one arm of `CardAudience::passes`, count every pending card in `todoCount` |
//! | `the_person_who_calls_an_agent_into_a_conversation_is_not_asked_to_let_it_in` | judge the card by the room and not by its pin |
//! | `nobody_reads_an_approval_whose_card_they_cannot_read` | drop the floor from the list or the waiting read, or hand the stored payload on as it is |
//! | `what_is_settled_or_late_is_nobodys_to_decide` | judge a card by its person alone: not by its status, or not by its deadline |
//! | `a_hundred_waiting_approvals_cost_a_read_what_one_does` | ask `may_approve_in_tx` once a row |
//! | `a_spawn_on_a_personal_machine_requires_a_different_pick` | (records the one place where the route takes more people than the card asks) |

use super::world::Person::*;
use super::world::*;
use crate::common::approval_rows;
use momo_agent::actions::{ACTIONS, ACTION_TYPE_WORKSPACE_ACTION};
use momo_db::sqlx;
use momo_test_support::{momo_worker_password, role_pool};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use std::sync::Arc;
use uuid::Uuid;

struct Case {
    label: &'static str,
    card: Card,
    /// Who may approve it as the rules stand. Written by hand, not read from the code under test.
    may: &'static [Person],
}

const EVERYBODY: &[Person] = &[
    Owner,
    Admin,
    Member,
    Guest,
    PetOwner,
    PersonalOwner,
    HostOwner,
    Caller,
];
const ADMINS: &[Person] = &[Owner, Admin];

fn cases() -> Vec<Case> {
    let action = |id, args| Card::Action {
        by: Bot::Asker,
        id,
        args,
        helper: false,
    };
    let helper = |id, args| Card::Action {
        by: Bot::Asker,
        id,
        args,
        helper: true,
    };
    vec![
        Case {
            label: "a tool call",
            card: Card::Tool,
            may: EVERYBODY,
        },
        Case {
            label: "channel.create",
            card: action("channel.create", |n| {
                vec![json!({"name": format!("made-{n}"), "kind": "public"})]
            }),
            may: ADMINS,
        },
        Case {
            label: "channel.member.add",
            card: action("channel.member.add", |_| {
                (0..SPARES)
                    .map(|n| json!({"channel": "annex", "memberHandles": [format!("spare-{n}")]}))
                    .collect()
            }),
            may: ADMINS,
        },
        Case {
            label: "invite.create",
            card: action("invite.create", |_| vec![json!({})]),
            may: ADMINS,
        },
        Case {
            label: "invite.create of an admin",
            card: action("invite.create", |_| vec![json!({"role": "admin"})]),
            may: &[Owner],
        },
        Case {
            label: "agent.invite",
            card: action("agent.invite", |n| {
                vec![json!({
                    "platform": "other", "displayName": format!("새 에이전트 {n}"),
                    "handle": format!("newcomer-{n}"),
                })]
            }),
            may: ADMINS,
        },
        Case {
            label: "workspace.settings.update",
            card: action("workspace.settings.update", |n| {
                vec![json!({"welcomePrompt": format!("반가워요 {n}")})]
            }),
            may: ADMINS,
        },
        Case {
            label: "agent.rename of a team agent",
            card: Card::Action {
                by: Bot::Pet,
                id: "agent.rename",
                args: |n| vec![json!({"displayName": format!("펫 {n}")})],
                helper: false,
            },
            may: &[Owner, Admin, PetOwner],
        },
        Case {
            label: "agent.profile.update of a team agent",
            card: Card::Action {
                by: Bot::Pet,
                id: "agent.profile.update",
                args: |n| vec![json!({"tagline": format!("소개 {n}")})],
                helper: false,
            },
            may: &[Owner, Admin, PetOwner],
        },
        Case {
            label: "agent.rename of a personal agent",
            card: Card::Action {
                by: Bot::Personal,
                id: "agent.rename",
                args: |n| vec![json!({"displayName": format!("내 것 {n}")})],
                helper: false,
            },
            may: &[PersonalOwner],
        },
        Case {
            label: "member.display_name.set",
            card: action("member.display_name.set", |n| {
                vec![json!({"displayName": format!("부른 이 {n}")})]
            }),
            may: &[Caller],
        },
        Case {
            label: "workspace.unfurl.update",
            card: helper("workspace.unfurl.update", |_| {
                vec![json!({"enabled": false}), json!({"enabled": true})]
            }),
            may: ADMINS,
        },
        Case {
            label: "workspace.memory.update",
            card: helper("workspace.memory.update", |_| {
                vec![json!({"paused": true}), json!({"paused": false})]
            }),
            may: ADMINS,
        },
        Case {
            label: "workspace.work_tier.update",
            card: helper("workspace.work_tier.update", |_| {
                vec![json!({"mode": "ask"}), json!({"mode": "t1_only"})]
            }),
            may: ADMINS,
        },
        Case {
            label: "team_ai.roles.set",
            card: helper("team_ai.roles.set", |_| {
                vec![
                    json!({"bundle": "files", "enabled": false}),
                    json!({"bundle": "files", "enabled": true}),
                ]
            }),
            may: ADMINS,
        },
        Case {
            label: "plugin.install",
            card: helper("plugin.install", |_| {
                [
                    "com.momo.plugins.github",
                    "com.momo.plugins.notion",
                    "com.momo.plugins.linear",
                ]
                .map(|id| json!({"pluginId": id}))
                .to_vec()
            }),
            may: ADMINS,
        },
        Case {
            label: "a question to a member",
            card: Card::Question(Caller),
            may: &[Caller],
        },
        Case {
            label: "a question to somebody who is a guest now",
            card: Card::Question(Guest),
            may: &[],
        },
        Case {
            label: "a spawn on a team box",
            card: Card::Spawn(Machine::TeamBox),
            may: EVERYBODY,
        },
    ]
}

/// The registered actions with no row in [`cases`], because their card needs a connected agent or a drawn
/// picture, and where their presses are held to `canDecide` instead (`common::assert_as_told`).
const HELD_ELSEWHERE: &[(&str, &str)] = &[
    ("dm.agent.admit", "the next test"),
    (
        "hosted.channels.grant",
        "agent_port_tools, hosted_inplace_grant",
    ),
    ("message.pin", "agent_port_tools"),
    ("message.unpin", "agent_port_tools"),
    ("member.avatar.set", "agent_port_tools"),
    (
        "expression.create",
        "agent_port_tools, expression_self_register",
    ),
    ("expression.set.create", "expression_set_decision"),
    ("expression.set.plan", "nobody raises it yet"),
];

/// For every kind of card: who the two reads say may decide it, who the route really says yes to, and who
/// may by the hand-written table are the same people. And `todoCount` counts the card for them alone.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app and momo_worker roles"]
async fn the_people_told_they_may_decide_are_the_people_the_route_says_yes_to() {
    let pressed: BTreeSet<&str> = cases()
        .iter()
        .filter_map(|case| match case.card {
            Card::Action { id, .. } => Some(id),
            _ => None,
        })
        .chain(HELD_ELSEWHERE.iter().map(|(id, _)| *id))
        .collect();
    let registered: BTreeSet<&str> = ACTIONS.iter().map(|action| action.id).collect();
    assert_eq!(
        pressed, registered,
        "a registered action nobody presses here: give it a row in `cases`, or say in `HELD_ELSEWHERE` \
         where its press is held to `canDecide`"
    );

    let w = World::new().await;
    for case in cases() {
        let expected: BTreeSet<Person> = case.may.iter().copied().collect();
        for (who, _) in PEOPLE {
            let mine = w.raise(&case.card).await;
            let (says, todo) = w.told(who, mine).await;
            let yes = expected.contains(&who);
            assert_eq!(
                (says, todo),
                (Some(yes), i64::from(yes)),
                "{} {who:?}",
                case.label
            );
            let (status, answer) = w.press(who, mine, true, Value::Null).await;
            let (http, code, stored) = if yes {
                (200, "approved", "approved")
            } else {
                let reason = if matches!(case.card, Card::Question(_)) {
                    "forbidden"
                } else {
                    "role_required"
                };
                (403, reason, "pending")
            };
            assert_eq!(
                (status, answer["status"].as_str()),
                (http, Some(code)),
                "{} {who:?}: {answer}",
                case.label
            );
            assert_eq!(w.status(mine).await, stored);
            w.clear().await;
        }
    }
}

/// Calling an agent into a conversation asks **the other people** of it. The caller waits: their list and
/// their inbox have the card and say it is not theirs, and it is no work of theirs. When everybody else has
/// said yes the agent comes in and answers, and both sides read the answer.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app and momo_worker roles"]
async fn the_person_who_calls_an_agent_into_a_conversation_is_not_asked_to_let_it_in() {
    let w = World::new().await;
    for others in [&[Member][..], &[Member, PetOwner][..]] {
        let people: Vec<Uuid> = [Caller]
            .iter()
            .chain(others)
            .map(|who| w.ids[who])
            .collect();
        let dm = w.channel("dm", None, &people).await;
        let sent = w
            .http
            .post(format!(
                "{}/v1/workspaces/{}/channels/{dm}/messages",
                w.base, w.ws
            ))
            .bearer_auth(&w.tokens[&Caller])
            .json(&json!({"clientMsgId": Uuid::new_v4(), "body": "@asker 이 대화를 봐 줘요"}))
            .send()
            .await
            .expect("call the agent");
        assert_eq!(sent.status(), 201);

        for (turn, asked) in others.iter().enumerate() {
            let card: Uuid = sqlx::query_scalar(
                "SELECT id FROM approval WHERE workspace_id = $1 AND channel_id = $2 \
                    AND status = 'pending' AND payload #>> '{action,pins,target}' = $3",
            )
            .bind(w.ws)
            .bind(dm)
            .bind(w.ids[asked].to_string())
            .fetch_one(&w.su)
            .await
            .expect("one card for each of the others");
            for who in [Caller].iter().chain(others) {
                let (says, _) = w.told(*who, card).await;
                assert_eq!(
                    says,
                    Some(who == asked),
                    "{who:?} is told whether {asked:?}'s card is theirs"
                );
            }
            // What waits for each of them: their own card, until they have answered it.
            let (_, page) = w.get(Caller, "inbox").await;
            assert_eq!(
                page["todoCount"],
                json!(0),
                "the caller has nothing to answer"
            );
            for (place, who) in others.iter().enumerate() {
                let (_, page) = w.get(*who, "inbox").await;
                let waits = i64::from(place >= turn);
                assert_eq!(page["todoCount"], json!(waits), "{who:?} on turn {turn}");
            }
            let (list, _) = approval_rows(&w.http, &w.base, w.ws, &w.tokens[&Caller], card).await;
            assert_eq!(
                list.expect("the caller may still look at it")["isReversible"],
                json!(true),
                "anybody can send the agent out again"
            );
            for not_asked in [Caller].iter().chain(others).filter(|who| *who != asked) {
                let (status, answer) = w.press(*not_asked, card, true, Value::Null).await;
                assert_eq!(
                    (status, answer["status"].as_str()),
                    (403, Some("forbidden")),
                    "{not_asked:?}: {answer}"
                );
                assert_eq!(w.status(card).await, "pending");
            }
            assert_eq!(w.status(card).await, "pending");
            let (status, answer) = w.press(*asked, card, true, Value::Null).await;
            assert_eq!(
                (status, answer["status"].as_str()),
                (200, Some("approved")),
                "{asked:?}: {answer}"
            );
            assert_eq!(w.status(card).await, "approved");
        }

        // Everybody said yes: the agent is in, and answers what it was called for.
        let worker = momo_agent_worker::AgentWorker::new(
            role_pool("momo_worker", &momo_worker_password()).await,
            Arc::new(momo_agent_worker::provider::MockChatProvider::echo()),
            momo_agent_worker::WorkerConfig::for_target(momo_test_support::database_url())
                .with_env_bearer("sk-conformance-team-key"),
        );
        let stats = worker.drain_once().await.expect("drain");
        assert_eq!((stats.claimed, stats.answered), (1, 1), "{stats:?}");
        for who in [Caller].iter().chain(others) {
            let (status, page) = w.get(*who, &format!("channels/{dm}/messages")).await;
            assert_eq!(status, 200, "{page}");
            let answers = page["messages"]
                .as_array()
                .expect("messages")
                .iter()
                .filter(|row| {
                    row["authorMemberId"] == json!(w.bots[&Bot::Asker].to_string())
                        && row["type"] == json!("text")
                })
                .count();
            assert_eq!(answers, 1, "{who:?} reads the one answer: {page}");
        }
        w.clear().await;
    }
}

/// A person reads an approval where they can read its card, and nothing the card itself leaves out: not of a
/// private room they are not in, or left, or were removed from the workspace of; not from before the point
/// their history of the room starts at (a guest's, or the one a person who left a 1:1 set).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app and momo_worker roles"]
async fn nobody_reads_an_approval_whose_card_they_cannot_read() {
    let w = World::new().await;
    let asker = w.bots[&Bot::Asker];
    let tool = |run: Uuid| {
        json!({"run_id": run, "tool_call": {
            "call_id": "c1", "name": "send_message", "arguments": "{\"body\":\"안녕\"}",
            "arguments_json": {"body": "안녕"},
            "tool_grant": {"tool_name": "send_message", "approval_policy": "always"},
        }})
    };
    let listed = |who: Person| {
        let w = &w;
        async move {
            let (status, page) = w.get(who, "approvals?status=all").await;
            assert_eq!(status, 200, "{who:?}: {page}");
            page["approvals"]
                .as_array()
                .expect("approvals")
                .iter()
                .map(|row| row["id"].as_str().expect("id").to_string())
                .collect::<BTreeSet<String>>()
        }
    };

    // A private room with three people in it: one leaves, one only starts reading it later.
    let few: Vec<Uuid> = [Member, Caller, Guest]
        .iter()
        .map(|who| w.ids[who])
        .collect();
    let room = w.channel("private", Some("few"), &few).await;
    let run = w.run(asker).await;
    let before = w.insert(run, asker, room, "tool_call", tool(run)).await;
    sqlx::query("UPDATE membership SET left_at = now() WHERE channel_id = $1 AND member_id = $2")
        .bind(room)
        .bind(w.ids[&Member])
        .execute(&w.su)
        .await
        .expect("one leaves the room");
    sqlx::query(
        "UPDATE membership SET history_from_seq = \
             (SELECT last_seq + 1 FROM channel_seq WHERE channel_id = $1) \
          WHERE channel_id = $1 AND member_id = $2",
    )
    .bind(room)
    .bind(w.ids[&Guest])
    .execute(&w.su)
    .await
    .expect("a guest reads from here on");
    let run = w.run(asker).await;
    let after = w.insert(run, asker, room, "tool_call", tool(run)).await;
    let mut wrong = Vec::new();
    for (who, seen) in [
        (Caller, &[before, after][..]),
        (Guest, &[after][..]),
        (Member, &[]),
        (Owner, &[]),
        (Admin, &[]),
    ] {
        let seen: BTreeSet<String> = seen.iter().map(Uuid::to_string).collect();
        let (_, inbox) = w.get(who, "inbox").await;
        let waiting: BTreeSet<String> = inbox["approvalsPending"]
            .as_array()
            .expect("approvalsPending")
            .iter()
            .map(|row| row["id"].as_str().expect("id").to_string())
            .collect();
        for (read, got) in [("the list", listed(who).await), ("the inbox", waiting)] {
            if got != seen {
                wrong.push(format!("{who:?}, {read}: {got:?}, not {seen:?}"));
            }
        }
        if inbox["todoCount"] != json!(seen.len()) {
            wrong.push(format!("{who:?}, the number: {}", inbox["todoCount"]));
        }
    }

    // The row carries what the card carries: the call, and not the grant that let the agent ask.
    let (list, inbox) = approval_rows(&w.http, &w.base, w.ws, &w.tokens[&Caller], after).await;
    for (read, row) in [("the list", list), ("the inbox", inbox)] {
        let call = &row.expect("the room's own person reads it")["payload"]["tool_call"];
        assert_eq!(call["name"], json!("send_message"));
        assert_eq!(call["arguments"], json!("{\"body\":\"안녕\"}"));
        if call.get("tool_grant").is_some() {
            wrong.push(format!("{read} says more than the card: {call}"));
        }
    }

    // A 1:1 one of the two left: what was settled in it is behind them, for them alone.
    let pair: Vec<Uuid> = [Caller, Member].iter().map(|who| w.ids[who]).collect();
    let dm = w.channel("dm", None, &pair).await;
    let run = w.run(asker).await;
    let settled = w.insert(run, asker, dm, "tool_call", tool(run)).await;
    let reason = json!({"reason": "둘만의 까닭"});
    let (status, answer) = w.press(Caller, settled, false, reason).await;
    assert_eq!(status, 200, "{answer}");
    let head: i64 = sqlx::query_scalar("SELECT last_seq FROM channel_seq WHERE channel_id = $1")
        .bind(dm)
        .fetch_one(&w.su)
        .await
        .expect("head");
    let left = w
        .http
        .put(format!(
            "{}/v1/workspaces/{}/channels/{dm}/dm-leave",
            w.base, w.ws
        ))
        .bearer_auth(&w.tokens[&Member])
        .json(&json!({"seenSeq": head}))
        .send()
        .await
        .expect("leave the 1:1");
    assert_eq!(left.status(), 204);
    assert!(listed(Caller).await.contains(&settled.to_string()));
    if listed(Member).await.contains(&settled.to_string()) {
        wrong.push("Member, who left the 1:1, is still listed what was settled in it".into());
    }

    // Out of the workspace: no list at all.
    sqlx::query("UPDATE member SET status = 'suspended' WHERE id = $1")
        .bind(w.ids[&Caller])
        .execute(&w.su)
        .await
        .expect("somebody is removed");
    let (status, _) = w.get(Caller, "approvals?status=all").await;
    assert!(matches!(status, 401 | 403), "{status}");
    w.clear().await;
    assert!(wrong.is_empty(), "\n{}", wrong.join("\n"));
}

/// What is over is nobody's to decide, whoever they are: an approval somebody settled, and one past its
/// deadline that still reads `pending` because no sweep has come by (the route refuses that one as late).
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app and momo_worker roles"]
async fn what_is_settled_or_late_is_nobodys_to_decide() {
    let w = World::new().await;
    let settled = w.raise(&Card::Tool).await;
    assert_eq!(w.told(Owner, settled).await, (Some(true), 1));
    let (status, answer) = w.press(Owner, settled, true, Value::Null).await;
    assert_eq!(
        (status, answer["status"].as_str()),
        (200, Some("approved")),
        "{answer}"
    );
    assert_eq!(w.status(settled).await, "approved");
    let late = w.raise(&Card::Tool).await;
    sqlx::query("UPDATE approval SET expires_at = now() - interval '1 minute' WHERE id = $1")
        .bind(late)
        .execute(&w.su)
        .await
        .expect("its time is over");

    let (status, page) = w.get(Owner, "approvals?status=all").await;
    assert_eq!(status, 200);
    for (approval, stored) in [(settled, "approved"), (late, "pending")] {
        let row = page["approvals"]
            .as_array()
            .expect("approvals")
            .iter()
            .find(|row| row["id"] == json!(approval.to_string()))
            .expect("still on the list of everything");
        assert_eq!(
            (&row["status"], &row["canDecide"]),
            (&json!(stored), &json!(false))
        );
    }
    assert_eq!(w.told(Owner, late).await, (Some(false), 0));
    let (status, answer) = w.press(Owner, late, true, Value::Null).await;
    assert_eq!(
        (status, answer["status"].as_str()),
        (409, Some("expired")),
        "{answer}"
    );
    assert_eq!(w.status(late).await, "expired");
    w.clear().await;
}

/// The `action_type` and payload of the n-th card of a kind.
type Draw<'a> = Box<dyn Fn(usize) -> (&'static str, Value) + 'a>;

/// Telling a person which of the waiting approvals are theirs costs a read the same few statements whether
/// one waits or a hundred do, each about another agent, person, face or machine.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app and momo_worker roles"]
async fn a_hundred_waiting_approvals_cost_a_read_what_one_does() {
    use tracing_subscriber::layer::SubscriberExt;
    use tracing_subscriber::util::SubscriberInitExt;

    let w = World::new().await;
    let asker = w.bots[&Bot::Asker];
    let run = w.run(asker).await;
    let mut agents = Vec::new();
    let mut machines = Vec::new();
    for n in 0..100 {
        let owner = w.ids[&Admin];
        agents.push(seed_agent(&w.su, w.ws, &format!("agent-{n}"), owner).await);
        machines.push(seed_host(&w.su, w.ws, "member", owner, "app").await);
    }
    let action = |id: &str, pins: Value| json!({"action": {"id": id, "args": {}, "pins": pins}});
    // Each kind asks something else of its reader.
    let kinds: Vec<(&str, Draw<'_>)> = vec![
        (
            "nothing",
            Box::new(|_| ("tool_call", json!({"tool_call": {"name": "x"}}))),
        ),
        (
            "the role",
            Box::new(|_| {
                (
                    ACTION_TYPE_WORKSPACE_ACTION,
                    action("channel.create", json!({})),
                )
            }),
        ),
        (
            "the person",
            Box::new(|_| {
                let pins = json!({"target": Uuid::new_v4()});
                (
                    ACTION_TYPE_WORKSPACE_ACTION,
                    action("member.avatar.set", pins),
                )
            }),
        ),
        (
            "another agent each",
            Box::new(|n| {
                let pins = json!({"target": agents[n]});
                (ACTION_TYPE_WORKSPACE_ACTION, action("agent.rename", pins))
            }),
        ),
        (
            "another face each",
            Box::new(|_| {
                let pins = json!({"subject": Uuid::new_v4()});
                (
                    ACTION_TYPE_WORKSPACE_ACTION,
                    action("expression.create", pins),
                )
            }),
        ),
        (
            "another machine each",
            Box::new(|n| {
                let machine = machines[n].to_string();
                let execution =
                    json!({"default_host_id": machine, "host_candidates": [{"host_id": machine}]});
                ("work.spawn", json!({"execution": execution}))
            }),
        ),
        (
            "an unasked card's door",
            Box::new(|_| {
                let mut payload = action("channel.create", json!({}));
                payload["origin"] = json!("agent_initiated");
                payload["initiative"] = json!({"connection_id": run});
                (ACTION_TYPE_WORKSPACE_ACTION, payload)
            }),
        ),
    ];

    let count = SqlCount::default();
    let _capture = tracing_subscriber::registry()
        .with(count.clone())
        .set_default();
    let cost = || {
        let (w, count) = (&w, &count);
        async move {
            let mut costs = [0; 2];
            for (cost, path) in costs.iter_mut().zip(["approvals", "inbox"]) {
                count.take();
                assert_eq!(w.get(Admin, path).await.0, 200, "{path}");
                *cost = count.take();
            }
            costs
        }
    };
    let none = cost().await;
    println!("statements of a read (the list, the inbox): none waiting {none:?}");
    for (asks, card) in &kinds {
        let mut costs = Vec::new();
        let mut waiting = 0;
        for many in [1, 20, 100] {
            for n in waiting..many {
                let (action_type, payload) = card(n);
                w.insert(run, asker, w.room, action_type, payload).await;
            }
            waiting = many;
            costs.push(cost().await);
        }
        w.clear().await;
        println!("  asks {asks}: 1, 20 and 100 waiting {costs:?}");
        assert!(costs[0][0] > 0, "the count sees the server's statements");
        assert_eq!(costs[0], costs[1], "asks {asks}: twenty cost what one does");
        assert_eq!(
            costs[0], costs[2],
            "asks {asks}: a hundred cost what one does"
        );
        for (read, (cost, none)) in costs[0].iter().zip(none).enumerate() {
            assert!(
                cost - none <= 3,
                "asks {asks}, read {read}: {cost} over {none}"
            );
        }
    }
    // Everything at once: a hundred cards, all the kinds among them.
    for n in 0..100 {
        let (action_type, payload) = kinds[n % kinds.len()].1(n);
        w.insert(run, asker, w.room, action_type, payload).await;
    }
    let all = cost().await;
    w.clear().await;
    println!("  asks all of it: 100 waiting {all:?}");
    for (cost, none) in all.iter().zip(none) {
        assert!(cost - none <= 8, "all kinds at once: {cost} over {none}");
    }
}

/// An agent cannot start work on a personal host. Its owner may reject.
#[tokio::test]
#[ignore = "needs DATABASE_URL to a pgvector/pg18 DB + momo_app and momo_worker roles"]
async fn a_spawn_on_a_personal_machine_requires_a_different_pick() {
    let w = World::new().await;
    let laptop = Card::Spawn(Machine::Laptop);
    for (who, _) in PEOPLE {
        let card = w.raise(&laptop).await;
        let (says, todo) = w.told(who, card).await;
        let theirs = who == HostOwner;
        assert_eq!((says, todo), (Some(false), 0), "{who:?}");

        let (status, answer) = w.press(who, card, true, Value::Null).await;
        let refusal = if theirs {
            "member_host_agent_control_refused"
        } else {
            "remote_host_owner_required"
        };
        assert_eq!(
            (status, answer["status"].as_str()),
            (403, Some(refusal)),
            "{who:?}, as the card stands"
        );
        assert_eq!(w.status(card).await, "pending");
        let (status, answer) = w.press(who, card, false, Value::Null).await;
        let expected = if theirs {
            (200, "rejected", "rejected")
        } else {
            (403, "remote_host_owner_required", "pending")
        };
        assert_eq!(
            (status, answer["status"].as_str()),
            (expected.0, Some(expected.1))
        );
        assert_eq!(w.status(card).await, expected.2);

        let card = w.raise(&laptop).await;
        let team_box = json!({"hostId": w.team_box});
        let (status, answer) = w.press(who, card, true, team_box).await;
        assert_eq!(
            (status, answer["status"].as_str()),
            (200, Some("approved")),
            "{who:?}, on the team box: {answer}"
        );
        assert_eq!(w.status(card).await, "approved");
        w.clear().await;
    }
}
