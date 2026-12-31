//! #8092 — ADR-0162 증보 22 (WK5 · WK6 · WK8 · WK9): what other answers carry while the switch is on. What the agent does now,
//! what people are told of an agent that comes when it is called, and the text that brings it in.
//!
//! The rules are tested where they are pure (`momo_agent::wake_value`, `momo_agent::wake_state`); here is what the database makes
//! of them, through the real router as `momo_app`.
//!
//! | test | proves |
//! |---|---|
//! | `one_job_takes_two_requests` | taking a job and answering it, and then there is nothing; whether another waits; a job entered again, and one that is over; how long the agent is left alone after each |
//! | `a_line_said_to_it_without_a_mention_is_a_call_too` | in a DM two people share with it: the address has a value for such a line, and `next` sends it there |
//! | `a_job_in_hand_is_finished_whatever_becomes_of_the_note` | the address cannot be written on: b still says to finish the job it gave |
//! | `the_page_has_a_job_done_on_a_server_with_the_switch_off` | an answer without `next` that gave a job: the page has it answered, and stops after |
//! | `a_decided_proposal_is_told_once_with_its_channel` | the channel's number, one decision after the other, and none twice; not to an agent that may not read the channel or has no address that would keep it |
//! | `only_asking_for_work_after_a_look_answers_the_first_check` | not before the look, not another tool; confirmed a minute later, once |
//! | `a_job_put_back_ends_a_day_later` | the run waits again, the eyes come off, and the rule for a call nobody took ends it |
//! | `what_is_said_of_an_agent_that_looks_at_its_address` | the three words and when each begins; no "no response" after two hours, no beat; nobody who does not manage the connection reads when it looked |
//! | `what_is_said_of_an_agent_that_is_sent_signals` | a doorbell and a subscription: quiet when the last one was missed, stopped, and not theirs any more; a sign-in that rests is not over |
//! | `why_a_call_nobody_took_may_still_wait` | the three guesses, for whoever manages the connection and nobody else |
//! | `the_text_works_to_the_letter` | the page's commands and requests in a real shell with `curl`, and every key it names in an answer |

use super::*;
use momo_test_support::momo_notifier_pool;
use std::collections::BTreeSet;

impl World {
    /// The same workspace behind a server whose switch is off.
    async fn shut(&self) -> World {
        let shut = state(momo_app_pool().await, unlimited(), true, true);
        self.at(&self.also(shut).await)
    }

    /// What a tool answered, as the agent reads it.
    async fn said(&self, credential: &str, tool: &str, arguments: Value) -> Value {
        let body = self.tool(credential, tool, arguments).await;
        let said = body["result"]["structuredContent"].clone();
        assert!(said.is_object(), "{tool}: {body}");
        said
    }

    /// The text's b.
    async fn ask_for_work(&self, seated: &Seated) -> Value {
        self.said(&seated.credential, "oort_job_start", json!({}))
            .await
    }

    /// The text's c, for the job `given` by b.
    async fn finish(&self, seated: &Seated, given: &Value) -> Value {
        let lease = lease_of(given);
        let done = json!({"leaseHandle": lease, "status": "succeeded", "body": "다 했어요"});
        self.said(&seated.credential, "oort_run_complete", done)
            .await
    }

    /// Change the connection's live address past its guards.
    async fn address(&self, made: &Made, change: &str) {
        self.force(&format!(
            "UPDATE hosted_agent_wake_address SET {change} WHERE connection_id = '{}' AND ended_at IS NULL",
            made.connection
        ))
        .await;
    }

    /// Its live address: did it answer the first check, and for how many seconds is it left alone?
    async fn kept(&self, made: &Made) -> (bool, Option<f64>) {
        sqlx::query_as(
            "SELECT confirmed_at IS NOT NULL, \
                    extract(epoch FROM quiet_until - clock_timestamp())::float8 \
               FROM hosted_agent_wake_address WHERE connection_id = $1 AND ended_at IS NULL",
        )
        .bind(made.connection)
        .fetch_one(&self.su)
        .await
        .expect("a live address")
    }

    /// The minute in which the agent is left alone has gone by.
    async fn a_minute_later(&self, made: &Made) {
        self.address(made, "quiet_until = clock_timestamp()").await;
    }

    /// The run of the call that says `words`.
    async fn run_of(&self, words: &str) -> Uuid {
        sqlx::query_scalar(
            "SELECT r.id FROM agent_run r JOIN message m ON m.id = r.trigger_message_id \
              WHERE r.workspace_id = $1 AND m.body LIKE '%' || $2 || '%'",
        )
        .bind(self.ws)
        .bind(words)
        .fetch_one(&self.su)
        .await
        .expect("one run")
    }

    async fn run_status(&self, run: Uuid) -> String {
        let sql = format!(
            "SELECT status::text || COALESCE(':' || (error->>'code'), '') FROM agent_run WHERE id = '{run}'"
        );
        self.text(&sql).await.expect("a status")
    }

    /// What a member of its channel reads of whether the agent is there.
    async fn to_member(&self, who: &Person, made: &Made) -> Value {
        let path = format!("/agents/{}/liveness", made.agent);
        let (status, _, body) = self.get(&who.token, &path).await;
        assert_eq!(status, 200, "{body}");
        body
    }

    /// What whoever manages the connection reads of it: the same in the list and by itself.
    async fn to_manager(&self, made: &Made) -> Value {
        let (status, _, page) = self
            .get(&self.admin.token, "/hosted-agent-connections")
            .await;
        assert_eq!(status, 200, "{page}");
        let mut all = page["connections"].as_array().expect("connections").iter();
        let id = made.connection.to_string();
        let listed = all.find(|one| one["id"] == json!(id)).expect("listed");
        let path = format!("/hosted-agent-connections/{id}");
        let (status, _, alone) = self.get(&self.admin.token, &path).await;
        assert_eq!(status, 200, "{alone}");
        assert_eq!(
            listed["liveness"]["wake"],
            alone["connection"]["liveness"]["wake"]
        );
        listed["liveness"].clone()
    }

    /// The word both of them read, and who wakes it: `-` for none.
    async fn word(&self, who: &Person, made: &Made) -> String {
        let (member, manager) = (self.to_member(who, made).await, self.to_manager(made).await);
        for key in ["state", "by", "stopped"] {
            assert_eq!(member["wake"][key], manager["wake"][key], "{key}");
        }
        assert_eq!(member["state"], manager["state"]);
        let part = |key: &str| member["wake"][key].as_str().unwrap_or("-").to_string();
        let stopped = member["wake"]["stopped"] == json!(true);
        format!(
            "{} {}{}",
            part("state"),
            part("by"),
            if stopped { " stopped" } else { "" }
        )
    }

    /// The guess beside the call that says `words`, as `who` reads it, in the channel and among all that is going on.
    async fn guess(&self, who: &Person, words: &str) -> Option<String> {
        let run = self.run_of(words).await.to_string();
        let mut read = Vec::new();
        for path in [
            format!("/channels/{}/agent-runs/progress?limit=50", self.channel),
            "/agent-runs?state=active&limit=50".to_string(),
        ] {
            let (status, _, page) = self.get(&who.token, &path).await;
            assert_eq!(status, 200, "{page}");
            let mut runs = page["runs"].as_array().expect("runs").iter();
            let row = runs.find(|row| row["id"] == json!(run)).expect("the run");
            read.push(row["waitingReason"].as_str().map(str::to_string));
        }
        assert_eq!(read[0], read[1]);
        read.remove(0)
    }
}

fn lease_of(given: &Value) -> String {
    let lease = given["job"]["leaseHandle"].as_str();
    lease
        .unwrap_or_else(|| panic!("a job, not {given}"))
        .to_string()
}

/// W3a. "일 하나가 두 요청으로 끝나 `null`", and WK2's minute.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn one_job_takes_two_requests() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    assert!(w.value(&a.path).await.is_some(), "the first check");
    let left_alone = || async { w.kept(&a.made).await.1 };
    let a_minute = |seconds: Option<f64>| seconds.is_some_and(|left| (40.0..=60.0).contains(&left));

    let none = w.ask_for_work(&a).await;
    let nothing = json!({"job": null, "started": false, "resumed": false, "next": null});
    assert_eq!(none, nothing);
    assert_eq!(left_alone().await, None);

    // One call: b, c, and that is all of it.
    w.call_agent(&a, "하나 해 주세요").await;
    assert!(w.value(&a.path).await.is_some(), "a call");
    let given = w.ask_for_work(&a).await;
    assert_eq!(given["next"], "oort_run_complete", "{given}");
    assert!(a_minute(left_alone().await));
    let done = w.finish(&a, &given).await;
    assert_eq!(keys(&done), ["messageId", "next", "seq", "status"]);
    assert_eq!(done["next"], Value::Null);
    assert_eq!(left_alone().await, None, "it may be woken at once");
    assert_eq!(w.run_status(w.run_of("하나 해").await).await, "succeeded");

    // Another call comes while it is at work: it is not woken for it, and hears of it when it is done.
    w.call_agent(&a, "둘 해 주세요").await;
    let given = w.ask_for_work(&a).await;
    w.call_agent(&a, "셋 해 주세요").await;
    assert_eq!(w.value(&a.path).await, None, "at work");
    let done = w.finish(&a, &given).await;
    assert_eq!(done["next"], "oort_job_start", "{done}");
    assert!(a_minute(left_alone().await));
    assert_eq!(w.value(&a.path).await, None, "it was told");
    w.a_minute_later(&a.made).await;
    assert!(w.value(&a.path).await.is_some(), "and did not come");
    let given = w.ask_for_work(&a).await;

    // Entered again with its handle, it is the same job.
    let lease = lease_of(&given);
    let again = json!({"leaseHandle": lease});
    let entered = w.said(&a.credential, "oort_job_start", again.clone()).await;
    assert_eq!(
        (&entered["resumed"], &entered["next"]),
        (&json!(true), &json!("oort_run_complete"))
    );
    assert_eq!(w.finish(&a, &given).await["next"], Value::Null);
    // And once it is over, what is next is what else waits.
    let over = w.said(&a.credential, "oort_job_start", again.clone()).await;
    assert!(over["closed"].is_string(), "{over}");
    assert_eq!(
        (keys(&over).contains(&"next"), &over["next"]),
        (true, &Value::Null)
    );
    w.call_agent(&a, "넷 해 주세요").await;
    let over = w.said(&a.credential, "oort_job_start", again).await;
    assert_eq!(over["next"], "oort_job_start", "{over}");

    // Jobs taken by the other tool leave it alone for as long, and that tool's answer is the one it was.
    w.a_minute_later(&a.made).await;
    let claimed = w.said(&a.credential, "oort_jobs_claim", json!({})).await;
    assert_eq!(
        claimed["jobs"].as_array().map(Vec::len),
        Some(1),
        "{claimed}"
    );
    assert_eq!(claimed.get("next"), None);
    assert!(a_minute(left_alone().await));

    // With the switch off, b and c answer what they did.
    let shut = w.shut().await;
    w.call_agent(&a, "다섯 해 주세요").await;
    let given = shut.ask_for_work(&a).await;
    assert_eq!(keys(&given), ["job", "resumed", "started"]);
    let done = shut.finish(&a, &given).await;
    assert_eq!(keys(&done), ["messageId", "seq", "status"]);
    let none = shut.ask_for_work(&a).await;
    assert_eq!(
        none,
        json!({"job": null, "started": false, "resumed": false})
    );
}

/// ADR-0217 증보 2026-12-28 (#8097): where two people share a DM with it, a line may be said to it without an `@`. What such a line
/// makes waits like any call.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_line_said_to_it_without_a_mention_is_a_call_too() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    let mate = w.person("member").await;
    let dm = seed_channel(&w.su, w.ws, "dm", false).await;
    for member in [w.admin.id, mate.id, a.made.agent] {
        seat(&w.su, w.ws, dm, member, "member").await;
    }
    // Both of them let it in.
    let (_, asked) = w.say(&w.admin, dm, None, "들어오세요").await;
    run(
        &w.su,
        &format!(
            "INSERT INTO dm_agent_admission (workspace_id, channel_id, agent_member_id, requested_by, trigger_message_id, \
                                             required_human_ids, connection_id, expires_at, admitted_at, admitted_after_seq) \
             VALUES ('{}', '{dm}', '{}', '{}', '{}', ARRAY['{}']::uuid[], '{}', now() + interval '1 day', now(), 0)",
            w.ws, a.made.agent, w.admin.id, uuid(&asked["id"]), mate.id, a.made.connection
        ),
    )
    .await;
    let say = |words: String| {
        let w = &w;
        async move {
            let (status, body) = w.say(&w.admin, dm, None, &words).await;
            assert_eq!(status, 201, "{body}");
        }
    };
    assert!(w.value(&a.path).await.is_some(), "the first check");
    assert_eq!(w.ask_for_work(&a).await["next"], Value::Null);
    say(format!("@{} 내일 일정 알려 줘", a.made.handle)).await;
    let given = w.ask_for_work(&a).await;
    assert_eq!(w.finish(&a, &given).await["next"], Value::Null);
    assert_eq!(w.value(&a.path).await, None, "nothing waits");

    say("그럼 모레는?".to_string()).await;
    assert!(
        w.value(&a.path).await.is_some(),
        "it goes on from the answer"
    );
    let given = w.ask_for_work(&a).await;
    assert_eq!(given["job"]["work"]["prompt"], "그럼 모레는?", "{given}");
    assert_eq!(given["next"], "oort_run_complete");
    say("뮤즈야 표로도 줘".to_string()).await;
    let done = w.finish(&a, &given).await;
    assert_eq!(
        done["next"], "oort_job_start",
        "it is called by name: {done}"
    );
    w.a_minute_later(&a.made).await;
    assert!(w.value(&a.path).await.is_some(), "and did not come");
    let given = w.ask_for_work(&a).await;
    assert_eq!(given["job"]["work"]["prompt"], "뮤즈야 표로도 줘");
    assert_eq!(w.finish(&a, &given).await["next"], Value::Null);
}

/// An agent that was just given a job has it in hand, and `next` says so also while nothing can be noted on its address. After
/// any other answer it stops there: whatever else waits wakes it again.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_job_in_hand_is_finished_whatever_becomes_of_the_note() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    w.call_agent(&a, "적지 못하는 동안의 일이에요").await;
    let hold = w.hold_address(&a.made).await;
    let given = w.ask_for_work(&a).await;
    assert_eq!(given["next"], "oort_run_complete", "{given}");
    let done = w.finish(&a, &given).await;
    assert_eq!(keys(&done), ["messageId", "seq", "status"], "it stops");
    hold.rollback().await.unwrap();
    assert_eq!(w.kept(&a.made).await, (false, None), "nothing was noted");
    let done = w.run_of("적지 못하는").await;
    assert_eq!(w.run_status(done).await, "succeeded");
}

/// W4. The page is the same where the switch is off, and the answers there have no `next`. What the page says to do then, done
/// to the letter, does the job that was given and ends.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_page_has_a_job_done_on_a_server_with_the_switch_off() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let shut = w.shut().await;
    let made = shut.invite().await;
    let address = format!("{}/v1/agent-invites/{}", shut.base, made.id);
    let page = w.http.get(&address).send().await.unwrap();
    let page = page.text().await.unwrap();
    let page = page.split_whitespace().collect::<Vec<_>>().join(" ");
    let (status, _, joined) = shut.redeem(&made).await;
    assert_eq!(status, 200, "{joined}");
    let joined: Value = serde_json::from_str(&joined).unwrap();
    assert_eq!(joined.get("wakePath"), None);
    let credential = joined["credential"].as_str().unwrap().to_string();
    assert_eq!(shut.connect(&credential).await.0, 200);
    let a = Seated {
        made,
        credential,
        path: String::new(),
    };
    let sends_c = |answer: &Value| {
        assert_eq!(answer.get("next"), None, "{answer}");
        let rule = "If an answer has no next, do the job it gave you and send c; if it gave you none, stop.";
        page.contains(rule) && !answer["job"].is_null()
    };

    shut.call_agent(&a, "꺼진 서버의 일이에요").await;
    let given = shut.ask_for_work(&a).await;
    let the_run = shut.run_of("꺼진 서버의").await;
    assert_eq!(
        shut.run_status(the_run).await,
        "running",
        "it is this one's"
    );
    assert!(sends_c(&given), "stops with the job in hand: {given}");
    let done = shut.finish(&a, &given).await;
    assert_eq!(shut.run_status(the_run).await, "succeeded");
    assert!(!sends_c(&done), "{done}");
    assert!(!sends_c(&shut.ask_for_work(&a).await), "nothing is left");
}

/// W3a. "정해진 제안이 있으면 그 채널 번호가 함께 오고 한 번만."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_decided_proposal_is_told_once_with_its_channel() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated_with_everything().await;
    assert!(w.value(&a.path).await.is_some());
    assert_eq!(w.ask_for_work(&a).await["next"], Value::Null);
    // It asks for something in a job of its own, and a person says yes.
    let approve = |what: &'static str| {
        let (w, a) = (&w, &a);
        async move {
            w.call_agent(a, what).await;
            let given = w.ask_for_work(a).await;
            let ask = json!({"handle": lease_of(&given), "actionId": "invite.create", "args": {"role": "member"}});
            let asked = w.said(&a.credential, "oort_action_propose", ask).await;
            let approval = find(&asked, "approvalId").unwrap_or_else(|| panic!("{asked}"));
            let decision = json!({"approval_id": approval, "approve": true, "client_decision_id": Uuid::new_v4()});
            let path = format!("/approvals/{approval}/decision");
            let decided = w
                .call(Method::POST, &w.admin.token, &path, Some(decision))
                .await;
            assert_eq!(decided.0, 200, "{}", decided.2);
            given
        }
    };
    let tells = |answer: &Value| {
        assert_eq!(answer["next"], "oort_conversation_read", "{answer}");
        assert_eq!(answer["nextChannelId"], json!(w.channel));
    };
    let says_nothing = |answer: &Value| {
        assert_eq!(answer["next"], Value::Null, "{answer}");
        assert_eq!(answer.get("nextChannelId"), None);
    };

    approve("초대 하나 부탁해요").await;
    approve("초대 하나 더 부탁해요").await;
    w.a_minute_later(&a.made).await;
    assert!(w.value(&a.path).await.is_some(), "two were decided");
    // An agent that may not read the channel is told nothing, and has not been told.
    let reads = |change: &str| {
        let sql = format!(
            "UPDATE token SET scopes = {change} WHERE hosted_connection_id = '{}'",
            a.made.connection
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    reads("array_remove(scopes, 'messages:read')").await;
    says_nothing(&w.ask_for_work(&a).await);
    reads("array_append(scopes, 'messages:read')").await;
    // One at a time, each once, and the agent is left alone to read the first.
    tells(&w.ask_for_work(&a).await);
    assert_eq!(w.value(&a.path).await, None);
    w.a_minute_later(&a.made).await;
    assert!(w.value(&a.path).await.is_some(), "the other one");
    tells(&w.ask_for_work(&a).await);
    says_nothing(&w.ask_for_work(&a).await);
    assert_eq!(w.value(&a.path).await, None);

    // A job that waits comes before the news, and a job in hand before both.
    let given = approve("초대 또 부탁해요").await;
    w.call_agent(&a, "이것도 해 주세요").await;
    let done = w
        .said(
            &a.credential,
            "oort_job_start",
            json!({"leaseHandle": lease_of(&given)}),
        )
        .await;
    assert_eq!(done["next"], "oort_job_start", "{done}");
    let given = w.ask_for_work(&a).await;
    assert_eq!(given["next"], "oort_run_complete");
    tells(&w.finish(&a, &given).await);
    says_nothing(&w.ask_for_work(&a).await);

    // Without an address there is nowhere to keep that it was told, so it is not.
    approve("마지막 초대예요").await;
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    says_nothing(&w.ask_for_work(&a).await);
    w.set_up(&a.credential).await.expect("another address");
    tells(&w.ask_for_work(&a).await);
}

/// WK5. "주소를 보기 전에 한 b는 확인이 아니에요", and "b보다 1분 넘게 지나서도 「본 때」가 이어질 때만 확인된 것".
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_asking_for_work_after_a_look_answers_the_first_check() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    let answered = || async { w.kept(&a.made).await.0 };
    let early = w.ask_for_work(&a).await;
    assert_eq!(keys(&early), ["job", "next", "resumed", "started"]);
    assert!(!answered().await, "nobody had looked");
    let first = w.value(&a.path).await.expect("the first check");
    w.call_agent(&a, "하나 해 주세요").await;
    for tool in ["oort_ping", "oort_inbox_read"] {
        w.tool(&a.credential, tool, json!({})).await;
    }
    let claimed = w.said(&a.credential, "oort_jobs_claim", json!({})).await;
    let given = json!({"job": claimed["jobs"][0]});
    assert_eq!(w.finish(&a, &given).await["next"], Value::Null);
    assert!(!answered().await, "none of them is b");
    assert_eq!(w.value(&a.path).await, Some(first));

    let confirmed = || async { w.to_manager(&a.made).await["wake"]["confirmed"].clone() };
    w.ask_for_work(&a).await;
    assert!(answered().await);
    assert_eq!(w.value(&a.path).await, None);
    assert_eq!(confirmed().await, json!(false), "a hand may have looked");
    for (after, yes) in [(60, false), (61, true)] {
        w.address(
            &a.made,
            &format!("confirmed_at = first_seen_at, last_seen_at = first_seen_at + interval '{after} seconds'"),
        )
        .await;
        assert_eq!(confirmed().await, json!(yes), "{after}");
    }
    // Once is once: asking again does not begin it anew.
    let when = format!(
        "SELECT confirmed_at::text FROM hosted_agent_wake_address WHERE connection_id = '{}'",
        a.made.connection
    );
    let before = w.text(&when).await;
    w.ask_for_work(&a).await;
    assert_eq!(w.text(&when).await, before);
}

/// W3a. "돌려놓고 24시간 뒤 실행이 끝남."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_job_put_back_ends_a_day_later() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let a = w.seated().await;
    let notifier = momo_notifier_pool().await;
    // The rule goes through every workspace of this database: what other tests left is settled first.
    let others = format!(
        "UPDATE agent_run SET status = 'cancelled', finished_at = now() \
          WHERE status IN ('queued', 'running') AND workspace_id <> '{}'",
        w.ws
    );
    run(&w.su, &others).await;
    let sweep = || async {
        let policy = momo_outbox::StallPolicy::default();
        let swept = momo_notifier::run_stall_sweep::sweep_stalled_runs(&notifier, policy, 50).await;
        swept.expect("a sweep").unclaimed_expired
    };
    let eyes = format!(
        "SELECT count(*) FROM reaction WHERE workspace_id = '{}' AND member_id = '{}'",
        w.ws, a.made.agent
    );

    w.call_agent(&a, "돌려놓을 일이에요").await;
    let the_run = w.run_of("돌려놓을").await;
    let given = w.ask_for_work(&a).await;
    assert_eq!(w.run_status(the_run).await, "running");
    assert_eq!(w.count(&eyes).await, 1, "somebody has it");
    let handle = json!({"leaseHandle": lease_of(&given)});
    let back = w
        .said(&a.credential, "oort_job_release", handle.clone())
        .await;
    assert_eq!(back["status"], "released");
    assert_eq!(
        w.run_status(the_run).await,
        "queued",
        "nobody is at work on it"
    );
    assert_eq!(w.count(&eyes).await, 0);
    let older = |by: &'static str| {
        let sql = format!(
            "UPDATE agent_run SET created_at = created_at - interval '{by}', \
                    updated_at = updated_at - interval '{by}' WHERE id = '{the_run}'"
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    older("23 hours 58 minutes").await;
    assert_eq!(sweep().await, 0, "less than a day");
    assert_eq!(w.run_status(the_run).await, "queued");
    older("3 minutes").await;
    assert_eq!(sweep().await, 1);
    let ended = w.run_status(the_run).await;
    assert!(
        ended.starts_with("timed_out") || ended.starts_with("failed"),
        "{ended}"
    );
    // It is over for the agent too.
    assert_eq!(w.ask_for_work(&a).await["job"], Value::Null);

    // One that was put back can be taken again, and is at work again. What a person has stopped or is asked about stays so.
    w.call_agent(&a, "다시 가져갈 일이에요").await;
    let the_run = w.run_of("다시 가져갈").await;
    let given = w.ask_for_work(&a).await;
    let handle = json!({"leaseHandle": lease_of(&given)});
    w.said(&a.credential, "oort_job_release", handle).await;
    let given = w.ask_for_work(&a).await;
    assert_eq!(w.run_status(the_run).await, "running");
    assert_eq!(w.finish(&a, &given).await["next"], Value::Null);
    assert_eq!(w.run_status(the_run).await, "succeeded");
}

/// W6. "멤버의 답에 본 때 0글자. 두 시간 부름이 없어도 「응답 없음」 0. 본 지 3분이 지나면 조용함. 주소를 본 적 없이 잘 답하는 비서는
/// 조용함이 아님. 자격이 죽으면 연결 끊김."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_is_said_of_an_agent_that_looks_at_its_address() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let shut = w.shut().await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let a = w.seated().await;
    let word = || async { w.word(&member, &a.made).await };

    // It answers well and has never looked: its words are the ones it had.
    w.call_agent(&a, "잘 답하나요").await;
    let given = w.ask_for_work(&a).await;
    w.finish(&a, &given).await;
    let told = w.to_member(&member, &a.made).await;
    assert_eq!(
        (&told["state"], told.get("wake")),
        (&json!("responsive"), None)
    );
    assert_eq!(w.to_manager(&a.made).await.get("wake"), None);

    assert_eq!(w.look(&a.path).await.0, 200);
    assert_eq!(word().await, "ready look");
    let looked = |ago: &'static str| {
        let (w, a) = (&w, &a);
        async move {
            w.address(
                &a.made,
                &format!("last_seen_at = clock_timestamp() - interval '{ago}'"),
            )
            .await
        }
    };
    w.address(&a.made, "first_seen_at = first_seen_at - interval '3 days'")
        .await;
    looked("170 seconds").await;
    assert_eq!(word().await, "ready look");
    looked("181 seconds").await;
    assert_eq!(word().await, "quiet look");

    // When it looked is for whoever manages the connection.
    looked("26 hours").await;
    let (_, last) = w.seen(&a.made).await;
    let last = last.expect("a look").timestamp_millis();
    let manager = w.to_manager(&a.made).await;
    assert_eq!(
        manager["wake"],
        json!({"state": "quiet", "by": "look", "lastLookAtMs": last, "confirmed": false})
    );
    let told = w.to_member(&member, &a.made).await;
    assert_eq!(told["wake"], json!({"state": "quiet", "by": "look"}));
    assert!(!told.to_string().contains(&last.to_string()), "{told}");
    assert_ne!(told["lastSignalAtMs"], json!(last));

    // Nobody called it for two hours, and before that it came every quarter of an hour.
    w.force(&format!(
        "UPDATE hosted_agent_liveness SET last_claim_at = now() - interval '2 hours', \
                last_run_event_at = now() - interval '2 hours', last_inbox_read_at = NULL, last_ping_at = NULL, \
                last_tool_call_at = now() - interval '2 hours' WHERE connection_id = '{}'; \
         UPDATE hosted_agent_connection SET created_at = now() - interval '48 hours' WHERE id = '{}'; \
         INSERT INTO audit_log (workspace_id, actor_member_id, action, target_type, via_token_id, detail, created_at) \
         SELECT workspace_id, actor_member_id, action, target_type, via_token_id, detail, \
                now() - interval '2 hours' - n * interval '15 minutes' \
           FROM (SELECT * FROM audit_log WHERE actor_member_id = '{}' AND action = 'auth.agent_bearer.used' LIMIT 1) call, \
                generate_series(0, 9) n",
        a.made.connection, a.made.connection, a.made.agent
    ))
    .await;
    for (server, state, beat) in [(&w, "quiet", "unknown"), (&shut, "unresponsive", "routine")] {
        let told = server.to_member(&member, &a.made).await;
        assert_eq!(
            (&told["state"], &told["cadence"]["kind"]),
            (&json!(state), &json!(beat)),
            "{told}"
        );
        let told = server.to_manager(&a.made).await;
        assert_eq!(
            (&told["state"], &told["cadence"]["kind"]),
            (&json!(state), &json!(beat)),
            "{told}"
        );
    }
    // A server whose switch is off has none of it, though the rows are there.
    assert_eq!(shut.to_member(&member, &a.made).await.get("wake"), None);
    assert_eq!(shut.to_manager(&a.made).await.get("wake"), None);

    // The script still looks at the address before this one: that wakes nobody any more.
    looked("5 seconds").await;
    assert_eq!(word().await, "ready look");
    let next = w.set_up(&a.credential).await.expect("another address");
    assert_eq!(word().await, "quiet look");
    assert!(w.to_manager(&a.made).await["wake"]["lastLookAtMs"].is_i64());
    assert_eq!(w.look(&next).await.0, 200);
    assert_eq!(word().await, "ready look");

    // Its credential is dead, and then the connection is over: however lately it looked.
    let token = |change: &'static str| {
        let sql = format!(
            "UPDATE token SET {change} WHERE hosted_connection_id = '{}'",
            a.made.connection
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    token("revoked_at = now()").await;
    assert_eq!(word().await, "ended look");
    token("revoked_at = NULL").await;
    assert_eq!(word().await, "ready look");
    // Suspended, it is refused at every door, and the one of its address says that the connection ended.
    for (status, said) in [("suspended", "ended look"), ("active", "ready look")] {
        let sql = format!(
            "UPDATE member SET status = '{status}' WHERE id = '{}'",
            a.made.agent
        );
        w.force(&sql).await;
        assert_eq!(word().await, said);
        assert_eq!(w.look(&next).await.0 == 410, status == "suspended");
    }
    let disconnect = format!("/hosted-agent-connections/{}/disconnect", a.made.connection);
    assert_eq!(w.post(&w.admin.token, &disconnect).await.0, 200);
    let told = w.to_manager(&a.made).await;
    assert_eq!(
        (&told["state"], &told["wake"]["state"]),
        (&json!("inactive"), &json!("ended"))
    );

    // One that has not come in yet is not over: it is not there yet.
    let made = w.invite().await;
    let (_, path) = w.redeemed(&made).await;
    assert_eq!(w.look(&path).await.0, 200);
    assert_eq!(w.to_manager(&made).await.get("wake"), None);
}

/// W6, for the agents oort sends a signal: "밀어 주는 길은 마지막 울림을 상대가 받았거나 아직 울린 적이 없어요."
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_is_said_of_an_agent_that_is_sent_signals() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let member = w.person("member").await;
    seat(&w.su, w.ws, w.channel, member.id, "member").await;
    let (bell, dots) = (w.seated().await, w.seated().await);
    assert_eq!(w.word(&member, &bell.made).await, "- -");
    w.force(&format!(
        "INSERT INTO hosted_agent_doorbell (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_by) \
         VALUES ('{ws}', '{bell}', 'https://hook.example/doorbell', decode(repeat('00', 32), 'hex'), '****1234', '{admin}'); \
         INSERT INTO agent_port_event_subscription \
                (workspace_id, connection_id, subscription_id, callback_url, callback_host, secret_sealed, expires_at) \
         VALUES ('{ws}', '{dots}', 'sub_' || md5(gen_random_uuid()::text), 'https://hook.example/events', 'hook.example', \
                 decode(repeat('00', 32), 'hex'), now() + interval '1 day')",
        ws = w.ws,
        bell = bell.made.connection,
        dots = dots.made.connection,
        admin = w.admin.id
    ))
    .await;
    let on = |table: &'static str, made: &Made, change: &str| {
        let sql = format!(
            "UPDATE {table} SET {change} WHERE connection_id = '{}'",
            made.connection
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    for (change, word) in [
        ("last_status = NULL", "ready signal"),
        (
            "last_fired_at = now() - interval '3 days', last_status = 'ok_200'",
            "ready signal",
        ),
        ("last_status = 'http_502'", "quiet signal"),
        ("last_status = 'timeout'", "quiet signal"),
        ("last_status = 'ok_204'", "ready signal"),
    ] {
        on("hosted_agent_doorbell", &bell.made, change).await;
        assert_eq!(w.word(&member, &bell.made).await, word, "{change}");
    }
    for (change, word) in [
        ("consecutive_failures = 0", "ready signal"),
        (
            "last_sent_at = now() - interval '9 hours', last_result = 'ok_200'",
            "ready signal",
        ),
        (
            "consecutive_failures = 1, last_result = 'timeout'",
            "quiet signal",
        ),
        (
            "consecutive_failures = 5, suspended_at = now()",
            "quiet signal stopped",
        ),
        (
            "consecutive_failures = 0, suspended_at = NULL",
            "ready signal",
        ),
    ] {
        on("agent_port_event_subscription", &dots.made, change).await;
        assert_eq!(w.word(&member, &dots.made).await, word, "{change}");
    }
    // Neither has a look to speak of.
    let told = w.to_manager(&dots.made).await;
    assert_eq!(told["wake"], json!({"state": "ready", "by": "signal"}));
    // It had an address before, and what wakes it now is what is said.
    assert_eq!(w.look(&dots.path).await.0, 200);
    assert_eq!(w.word(&member, &dots.made).await, "ready signal");

    // Nobody has called for hours. It signed in, and the access token of a sign-in ends every half an hour and is renewed when
    // the agent next comes.
    on(
        "hosted_agent_liveness",
        &dots.made,
        "last_tool_call_at = now() - interval '5 hours'",
    )
    .await;
    w.force(&format!(
        "UPDATE hosted_agent_connection SET auth_mode = 'oauth', entry_path = 'pairing' WHERE id = '{dots}'; \
         UPDATE token SET credential_class = 'hosted_oauth_access', oauth_client_id = 'dots', oauth_request_id = gen_random_uuid(), \
                expires_at = now() - interval '4 hours' WHERE hosted_connection_id = '{dots}'; \
         INSERT INTO token SELECT (jsonb_populate_record(t, jsonb_build_object('id', gen_random_uuid(), \
                'token_hash', '\\x' || md5(t.id::text) || md5('refresh'), 'credential_class', 'hosted_oauth_refresh', \
                'expires_at', now() + interval '29 days'))).* FROM token t WHERE t.hosted_connection_id = '{dots}'",
        dots = dots.made.connection
    ))
    .await;
    assert_eq!(
        w.word(&member, &dots.made).await,
        "ready signal",
        "it rests"
    );
    assert_ne!(
        w.to_member(&member, &dots.made).await["state"],
        "unresponsive"
    );
    w.force(&format!(
        "UPDATE token SET expires_at = now() - interval '1 minute' \
          WHERE hosted_connection_id = '{}' AND credential_class = 'hosted_oauth_refresh'",
        dots.made.connection
    ))
    .await;
    assert_eq!(
        w.word(&member, &dots.made).await,
        "ended signal",
        "nothing renews it"
    );

    // A subscription that ran out wakes nobody. This one had looked at its address, so that is what is left to say.
    on(
        "agent_port_event_subscription",
        &dots.made,
        "expires_at = now()",
    )
    .await;
    assert_eq!(w.word(&member, &dots.made).await, "ended look");
}

/// W6. "첫 일을 쥔 동안 온 둘째 부름의 까닭은 「앞의 일」", and who is told.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn why_a_call_nobody_took_may_still_wait() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let (owner, member) = (w.person("owner").await, w.person("member").await);
    for person in [&owner, &member] {
        seat(&w.su, w.ws, w.channel, person.id, "member").await;
    }
    let a = w.seated().await;
    w.call_agent(&a, "첫째 부탁이에요").await;
    assert_eq!(w.guess(&w.admin, "첫째").await, None, "nothing wakes it");

    assert_eq!(w.look(&a.path).await.0, 200);
    for (who, told) in [
        (&w.admin, Some("asking")),
        (&owner, Some("asking")),
        (&member, None),
    ] {
        assert_eq!(w.guess(who, "첫째").await.as_deref(), told);
    }
    let given = w.ask_for_work(&a).await;
    assert_eq!(w.guess(&w.admin, "첫째").await, None, "it has it");
    w.call_agent(&a, "둘째 부탁이에요").await;
    assert_eq!(
        w.guess(&w.admin, "둘째").await.as_deref(),
        Some("earlier_work")
    );
    assert_eq!(w.guess(&member, "둘째").await, None);
    assert_eq!(w.guess(&w.admin, "첫째").await, None, "it has that one");
    // It does not look now, and that is said first.
    w.address(
        &a.made,
        "first_seen_at = now() - interval '1 hour', last_seen_at = now() - interval '4 minutes'",
    )
    .await;
    assert_eq!(w.guess(&w.admin, "둘째").await.as_deref(), Some("resting"));
    assert_eq!(w.look(&a.path).await.0, 200);
    w.finish(&a, &given).await;
    for tries in 0.. {
        // The look is noted after its answer.
        if w.guess(&w.admin, "둘째").await.as_deref() == Some("asking") {
            break;
        }
        assert!(tries < 100, "{:?}", w.guess(&w.admin, "둘째").await);
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    // A lease that ran out is no job in hand.
    let given = w.ask_for_work(&a).await;
    assert_eq!(given["next"], "oort_run_complete");
    w.call_agent(&a, "셋째 부탁이에요").await;
    assert_eq!(
        w.guess(&w.admin, "셋째").await.as_deref(),
        Some("earlier_work")
    );
    w.force(&format!(
        "UPDATE outbox SET lease_acquired_at = now() - interval '31 minutes', lease_expires_at = now() - interval '1 minute' \
          WHERE workspace_id = '{}' AND kind = 'agent_job' AND lease_owner IS NOT NULL",
        w.ws
    ))
    .await;
    assert_eq!(w.guess(&w.admin, "셋째").await.as_deref(), Some("asking"));

    // Somebody paused it, and it is plain why its calls wait.
    let paused = |yes: bool| {
        let sql = format!(
            "UPDATE agent_profile SET paused = {yes} WHERE agent_member_id = '{}'",
            a.made.agent
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    paused(true).await;
    assert_eq!(w.guess(&w.admin, "셋째").await, None);
    paused(false).await;
    assert_eq!(w.guess(&w.admin, "셋째").await.as_deref(), Some("asking"));
    let shut = w.shut().await;
    let off = shut.guess(&w.admin, "셋째").await;
    assert_eq!(off, None, "the switch is off");

    // Somebody's own agent: its owner alone, not even an administrator.
    let b = w.seated().await;
    w.make_personal(&b.made, &member).await;
    assert_eq!(w.look(&b.path).await.0, 200);
    let text = format!("@{} 내 부탁이에요", b.made.handle);
    assert_eq!(w.say(&member, w.channel, None, &text).await.0, 201);
    assert_eq!(w.guess(&member, "내 부탁").await.as_deref(), Some("asking"));
    for person in [&w.admin, &owner] {
        assert_eq!(w.guess(person, "내 부탁").await, None);
    }
    // Its connection is over: that is said of the agent, and nothing is guessed beside it.
    w.force(&format!(
        "UPDATE token SET revoked_at = now() WHERE hosted_connection_id = '{}'",
        b.made.connection
    ))
    .await;
    assert_eq!(w.guess(&member, "내 부탁").await, None);
}

/// `script` in a shell of this machine, with `input`: what it printed. The server runs on this very thread, so the shell waits
/// on another one.
async fn shell(script: String, input: String) -> String {
    let ran = tokio::task::spawn_blocking(move || {
        use std::io::Write as _;
        use std::process::{Command, Stdio};
        let mut shell = Command::new("sh")
            .args(["-c", &script])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("sh");
        let mut stdin = shell.stdin.take().expect("its input");
        stdin.write_all(input.as_bytes()).expect("the input");
        drop(stdin);
        shell.wait_with_output().expect("its output")
    });
    let ran = ran.await.expect("the shell");
    String::from_utf8(ran.stdout).expect("text")
}

/// Every key of `answer`, at any depth.
fn all_keys(answer: &Value, into: &mut BTreeSet<String>) {
    match answer {
        Value::Object(object) => {
            for (key, value) in object {
                into.insert(key.clone());
                all_keys(value, into);
            }
        }
        Value::Array(items) => items.iter().for_each(|item| all_keys(item, into)),
        _ => {}
    }
}

/// W4. "글의 명령과 요청 넷을 그대로 돌리면 `200`. 적은 도구와 칸 이름이 실제와 같음."
///
/// What runs is what the page says, with the words in capitals and in angle brackets filled in.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_text_works_to_the_letter() {
    let _guard = test_lock().await;
    let (w, _) = World::awake().await;
    let made = w.invite_with_everything().await;
    let address = format!("{}/v1/agent-invites/{}", w.base, made.id);
    let page = w
        .http
        .get(&address)
        .send()
        .await
        .unwrap()
        .text()
        .await
        .unwrap();
    let dir = std::env::temp_dir().join(format!("oort-text-{}", Uuid::new_v4()));
    std::fs::create_dir(&dir).unwrap();
    let here = dir.to_str().unwrap().to_string();
    let lines: Vec<&str> = page.lines().collect();
    let from = |start: &str| {
        let found = lines
            .iter()
            .position(|line| line.trim_start().starts_with(start));
        found.unwrap_or_else(|| panic!("no line {start}"))
    };
    let mut keys_seen = BTreeSet::new();

    // 1. A body that got lost on the way is a 400 and uses nothing up, as the page says. Then the command as it stands.
    let command = lines[from("f=$(mktemp")..=from("JSON")]
        .iter()
        .map(|line| line.trim_start())
        .collect::<Vec<_>>()
        .join("\n")
        .replace("DIR", &here)
        .replace("ADDRESS", &address);
    let code = "{\"code\":\"CODE\"}";
    assert!(command.contains(code), "{command}");
    let saved_at = |printed: String| {
        printed
            .trim()
            .strip_prefix("saved: ")
            .expect("where")
            .to_string()
    };
    let lost = saved_at(shell(command.replace(code, ""), String::new()).await);
    let lost = std::fs::read_to_string(lost).unwrap();
    assert!(lost.contains("invalid_request"), "{lost}");
    assert_eq!(w.status(&made).await, "pending");
    let file = saved_at(shell(command.replace("CODE", &made.code), String::new()).await);
    assert!(file.starts_with(&format!("{here}/")), "{file}");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt as _;
        assert_eq!(
            std::fs::metadata(&file).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }
    let joined: Value = serde_json::from_str(&std::fs::read_to_string(&file).unwrap()).unwrap();
    all_keys(&joined, &mut keys_seen);
    let word = |key: &str| {
        joined[key]
            .as_str()
            .unwrap_or_else(|| panic!("{key}"))
            .to_string()
    };
    // A folder that is not there stops before the code is sent.
    let other = w.invite().await;
    let nowhere = command
        .replace(&here, "/no-such-folder-8092")
        .replace(
            &address,
            &format!("{}/v1/agent-invites/{}", w.base, other.id),
        )
        .replace("CODE", &other.code);
    assert_eq!(shell(nowhere, String::new()).await.trim(), "saved:");
    assert_eq!(w.status(&other).await, "pending", "the code was not sent");

    // 3. The four lines, and a call of each kind.
    let headers = format!("{here}/HEADERS");
    let four: Vec<&str> = lines[from("Authorization: Bearer <credential>")..][..4]
        .iter()
        .map(|line| line.trim())
        .collect();
    std::fs::write(
        &headers,
        four.join("\n").replace("<credential>", &word("credential")) + "\n",
    )
    .unwrap();
    let curl = lines[from("curl -sS -H @HEADERS")]
        .trim()
        .replace("HEADERS", &headers);
    let curl = curl.replace("PORT", &format!("{}{}", w.base, word("agentPortPath")));
    let meta = lines[from("{\"io.modelcontextprotocol")].trim();
    let given = |start: &str| {
        lines[from(start)]
            .trim()
            .strip_prefix(start)
            .unwrap()
            .replace("META", meta)
    };
    let (a, b) = (given("a. "), given("b. "));
    let call = |body: String| {
        let request: Value =
            serde_json::from_str(&body).unwrap_or_else(|error| panic!("{error}: {body}"));
        let method = request["method"].as_str().unwrap();
        let script = match request["params"]["name"].as_str() {
            Some(name) => curl.replace("NAME", name),
            None => curl.replace(" -H 'Mcp-Name: NAME'", ""),
        };
        let script = script.replace("METHOD", method) + " -w '\\n%{http_code}'";
        async move {
            let printed = shell(script, body.clone()).await;
            let (answer, status) = printed.trim_end().rsplit_once('\n').expect("a status");
            assert_eq!(status, "200", "{body}: {answer}");
            let answer: Value = serde_json::from_str(answer).expect("JSON");
            assert_eq!(answer.get("error"), None, "{body}: {answer}");
            answer["result"].clone()
        }
    };
    // "like b": another name and other arguments.
    let like_b = |words: String| {
        let changed: Value =
            serde_json::from_str(&words).unwrap_or_else(|error| panic!("{error}: {words}"));
        let mut request: Value = serde_json::from_str(&b).unwrap();
        for key in ["name", "arguments"] {
            request["params"][key] = changed[key].clone();
        }
        request.to_string()
    };
    let list = call(a).await;
    let tools: Vec<&str> = list["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|tool| tool["name"].as_str())
        .collect();
    let named = page
        .split(|c: char| !c.is_ascii_lowercase() && c != '_')
        .filter(|word| word.starts_with("oort_"));
    for name in named.collect::<BTreeSet<_>>() {
        assert!(tools.contains(&name), "{name}: {tools:?}");
    }
    let hello = format!("{{{}}}", given("d. like b, "))
        .replace("<from step 2>", &word("channelId"))
        .replace("<a new UUID>", &Uuid::new_v4().to_string());
    call(like_b(hello)).await;
    let said = |words: &str| {
        let sql = format!(
            "SELECT count(*) FROM message WHERE channel_id = '{}' AND author_member_id = '{}' AND body = '{words}'",
            w.channel, made.agent
        );
        let w = &w;
        async move { w.count(&sql).await }
    };
    assert_eq!(said("<one line>").await, 1);

    // 4. The GET of the hook.
    let look = format!("curl -sS \"{}{}\"", w.base, word("wakePath"));
    let looked: Value = serde_json::from_str(&shell(look.clone(), String::new()).await).unwrap();
    assert!(
        looked["v"].is_string(),
        "the very first one counts: {looked}"
    );
    all_keys(&looked, &mut keys_seen);

    // 5. b, and c for the job it gave.
    let structured = |result: Value| result["structuredContent"].clone();
    assert_eq!(structured(call(b.clone()).await)["next"], Value::Null);
    let seated = Seated {
        made: made.clone(),
        credential: word("credential"),
        path: word("wakePath"),
    };
    w.call_agent(&seated, "초대 링크를 만들어 주세요").await;
    let job = structured(call(b.clone()).await);
    all_keys(&job, &mut keys_seen);
    assert_eq!(job["next"], "oort_run_complete");
    assert!(job["job"]["work"]["prompt"]
        .as_str()
        .unwrap()
        .contains("초대 링크를"));
    assert!(job["job"]["work"]["recentMessages"].is_array(), "{job}");
    let lease = lease_of(&job);
    let renew = json!({"name": "oort_job_renew", "arguments": {"leaseHandle": lease}});
    call(like_b(renew.to_string())).await;
    let done = format!("{{{}}}", given("c. like b, ")).replace("<from b>", &lease);
    let done = structured(call(like_b(done)).await);
    assert_eq!(done["next"], Value::Null, "{done}");
    assert_eq!(said("<your answer>").await, 1);
    // A person decides what it proposes, and it reads how that went.
    w.call_agent(&seated, "하나 더 부탁해요").await;
    let job = structured(call(b.clone()).await);
    let propose = json!({"name": "oort_action_propose", "arguments":
        {"handle": lease_of(&job), "actionId": "invite.create", "args": {"role": "member"}}});
    let asked = structured(call(like_b(propose.to_string())).await);
    let approval = find(&asked, "approvalId").unwrap_or_else(|| panic!("{asked}"));
    let decision =
        json!({"approval_id": approval, "approve": true, "client_decision_id": Uuid::new_v4()});
    let path = format!("/approvals/{approval}/decision");
    assert_eq!(
        w.call(Method::POST, &w.admin.token, &path, Some(decision))
            .await
            .0,
        200
    );
    let news = structured(call(b.clone()).await);
    all_keys(&news, &mut keys_seen);
    assert_eq!(news["next"], "oort_conversation_read", "{news}");
    let read = json!({"name": news["next"], "arguments": {"channelId": news["nextChannelId"]}});
    all_keys(
        &structured(call(like_b(read.to_string())).await),
        &mut keys_seen,
    );

    // 7. Its address is over.
    assert_eq!(w.end_address(&w.admin.token, made.connection).await, 204);
    let ended: Value = serde_json::from_str(&shell(look, String::new()).await).unwrap();
    all_keys(&ended, &mut keys_seen);

    // What the page calls by name is there under that name. `work.askedByInviter` is W3b's (`one_persons_request_8092`).
    for key in [
        "credential",
        "agentPortPath",
        "channelId",
        "connectBeforeMs",
        "wakePath",
        "v",
        "connectionEnded",
        "next",
        "nextChannelId",
        "work",
        "prompt",
        "recentMessages",
        "conversation",
        "origin",
        "external",
        "leaseHandle",
    ] {
        assert!(page.contains(key), "{key} is not on the page");
        assert!(
            keys_seen.contains(key),
            "{key} is in no answer: {keys_seen:?}"
        );
    }
    std::fs::remove_dir_all(&dir).unwrap();
}

#[path = "invite_scope_8092.rs"]
mod invite_scope;

/// A person calls the agent again (증보 26).
#[path = "agent_recall_8092.rs"]
mod recall;
