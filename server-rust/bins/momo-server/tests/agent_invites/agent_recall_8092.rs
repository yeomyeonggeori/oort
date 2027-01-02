//! #8092 — ADR-0162 증보 27: a person calls an outside agent again, through the real router as `momo_app`.
//!
//! When a value is given is tested where it is pure (`momo_agent::wake_value`), and so is the count of turns
//! (`momo_webhook::doorbell`); here is what the database makes of them.
//!
//! | test | proves |
//! |---|---|
//! | `calling_again_gives_a_value_nobody_was_given_and_nothing_else` | another value at once; of every table and sequence only the request and its audit row are new; the second within a minute is 429; once it is taken, 409, and what the address says does not move |
//! | `only_who_called_and_who_manages_may_call_again` | the person who called and an administrator in the room; nobody else's call, another workspace, somebody who left, a guest, an agent's or a developer's key; one's own agent is its owner's; `canRecall` says the same |
//! | `nothing_reaches_an_agent_that_is_stopped_or_over` | paused, archived, no address, one nobody looked at, one that may not answer, a dead credential, the switch off: 409 and no button |
//! | `the_two_buttons_share_one_count` | a doorbell: this button and 「다시 깨우기」 in turn, one a minute and five an hour, also after the doorbell gave way to an address |
//! | `a_subscription_is_sent_once_more` | an event subscription: also between two access tokens; not one that stopped, not past its caps |
//! | `what_the_sender_does_meanwhile_comes_first` | a press that meets the sender at its caps, or a subscription that stops, ends or is cut off at that moment, waits for it and then says so: no turn, no signal, no audit row |
//! | `two_at_once_are_one_and_a_call_being_taken_is_taken` | the locks: two presses, a press while the agent takes the job, a press while the run changes |
//! | `the_button_costs_no_query_per_run` | `recallAtMs` before three minutes, `canRecall` after; as many statements for fifty runs as for one, and nothing read of the connection for whoever may not press |

use super::*;

/// What an outside agent is and how it looks, chosen by a person, and whether it is asleep (증보 28 · 30).
#[path = "outside_agents_8092.rs"]
mod outside;

/// What the door answered.
#[derive(Debug)]
struct Pressed {
    status: u16,
    retry_after: Option<i64>,
    body: Value,
}

impl Pressed {
    fn code(&self) -> (u16, &str) {
        let code = self.body["error"]["code"].as_str().unwrap_or("-");
        (self.status, code)
    }

    /// A 409, and the phase it names.
    fn refused(&self) -> (u16, &str, &str) {
        let (status, code) = self.code();
        (status, code, self.body["phase"].as_str().unwrap_or("-"))
    }

    /// The seconds of a 429, which the header and the body both say.
    fn too_soon(&self) -> i64 {
        assert_eq!(self.code(), (429, "recall_too_soon"), "{self:?}");
        let seconds = self.retry_after.expect("Retry-After");
        assert_eq!(self.body["retryAfterSeconds"], json!(seconds));
        seconds
    }
}

/// A server with everything open that can wake an agent.
async fn awake() -> World {
    ensure_schema_and_roles();
    let door = momo_app_pool_with_max(WAKE_DOOR_CONNECTIONS).await;
    World::boot_with(|state| {
        let mut state = with_door(state, door, Duration::ZERO);
        Arc::make_mut(&mut state.webhook).doorbell_enabled = true;
        state
    })
    .await
}

impl World {
    /// Press 「다시 부르기」 on `run`.
    async fn press(&self, token: &str, run: Uuid) -> Pressed {
        self.press_in(self.ws, token, run).await
    }

    async fn press_in(&self, ws: Uuid, token: &str, run: Uuid) -> Pressed {
        let path = format!("{}/v1/workspaces/{ws}/agent-runs/{run}/recall", self.base);
        let response = self.http.post(path).bearer_auth(token).send().await;
        let response = response.expect("an answer");
        Pressed {
            status: response.status().as_u16(),
            retry_after: header(&response, "retry-after").parse().ok(),
            body: response.json().await.unwrap_or(Value::Null),
        }
    }

    /// `who` calls the agent, and it was that many minutes ago. The run.
    async fn called(&self, who: &Person, made: &Made, words: &str, minutes: i64) -> Uuid {
        let text = format!("@{} {words}", made.handle);
        let (status, body) = self.say(who, self.channel, None, &text).await;
        assert_eq!(status, 201, "{body}");
        let run = self.run_of(words).await;
        self.force(&format!(
            "UPDATE outbox SET created_at = created_at - interval '{minutes} minutes', \
                    available_at = available_at - interval '{minutes} minutes' \
              WHERE workspace_id = '{ws}' AND kind = 'agent_job' AND lower(payload->>'run_id') = '{run}'; \
             UPDATE agent_run_event SET created_at = created_at - interval '{minutes} minutes' WHERE run_id = '{run}'; \
             UPDATE agent_run SET created_at = created_at - interval '{minutes} minutes' WHERE id = '{run}'",
            ws = self.ws
        ))
        .await;
        run
    }

    /// Whoever pressed did so that much longer ago.
    async fn pass(&self, made: &Made, seconds: i64) {
        self.force(&format!(
            "UPDATE hosted_agent_doorbell_ring SET requested_at = requested_at - interval '{seconds} seconds' \
              WHERE connection_id = '{}'",
            made.connection
        ))
        .await;
    }

    async fn presses(&self, made: &Made) -> i64 {
        self.count(&format!(
            "SELECT count(*) FROM hosted_agent_doorbell_ring WHERE connection_id = '{}'",
            made.connection
        ))
        .await
    }

    /// What `who` reads beside `run`, in the channel and among all that is going on: `now`, `later` or `-`.
    async fn button(&self, who: &Person, run: Uuid) -> &'static str {
        let (can, at) = self.button_read(who, run).await;
        match (can, at) {
            (Some(true), None) => "now",
            (None, Some(_)) => "later",
            (None, None) => "-",
            other => panic!("{other:?}"),
        }
    }

    async fn button_read(&self, who: &Person, run: Uuid) -> (Option<bool>, Option<i64>) {
        let mut read = Vec::new();
        for path in [
            format!("/channels/{}/agent-runs/progress?limit=50", self.channel),
            "/agent-runs?state=active&limit=50".to_string(),
        ] {
            let (status, _, page) = self.get(&who.token, &path).await;
            assert_eq!(status, 200, "{page}");
            let mut runs = page["runs"].as_array().expect("runs").iter();
            let row = runs
                .find(|row| row["id"] == json!(run))
                .unwrap_or_else(|| panic!("no {run} in {page}"));
            read.push((row["canRecall"].as_bool(), row["recallAtMs"].as_i64()));
        }
        assert_eq!(read[0], read[1]);
        read.remove(0)
    }

    /// An agent in the room whose script looks at its address and that has nothing to do.
    async fn looking(&self) -> Seated {
        let seated = self.seated().await;
        assert!(self.value(&seated.path).await.is_some(), "the first check");
        assert_eq!(self.ask_for_work(&seated).await["next"], Value::Null);
        assert_eq!(self.value(&seated.path).await, None);
        seated
    }

    async fn doorbell(&self, made: &Made) {
        self.force(&format!(
            "INSERT INTO hosted_agent_doorbell (workspace_id, connection_id, url, secret_sealed, secret_masked, registered_by, \
                                                last_fired_at, last_status, window_started_at) \
             VALUES ('{}', '{}', 'https://hook.example/doorbell', decode(repeat('00', 32), 'hex'), '****1234', '{}', \
                     now(), 'ok_200', now())",
            self.ws, made.connection, self.admin.id
        ))
        .await;
    }

    async fn subscription(&self, made: &Made) {
        self.force(&format!(
            "INSERT INTO agent_port_event_subscription \
                    (workspace_id, connection_id, subscription_id, callback_url, callback_host, secret_sealed, expires_at, \
                     window_started_at) \
             VALUES ('{}', '{}', 'sub_' || md5(gen_random_uuid()::text), 'https://hook.example/events', 'hook.example', \
                     decode(repeat('00', 32), 'hex'), now() + interval '1 day', now())",
            self.ws, made.connection
        ))
        .await;
    }

    /// Is the sender to send at its next drain, whatever window is open?
    async fn armed(&self, table: &str, made: &Made) -> bool {
        self.count(&format!(
            "SELECT count(*) FROM {table} WHERE connection_id = '{}' AND pending_trailing AND window_started_at IS NULL",
            made.connection
        ))
        .await
            == 1
    }

    async fn ring(&self, made: &Made) -> u16 {
        let path = format!(
            "/hosted-agent-connections/{}/doorbell/ring",
            made.connection
        );
        self.post(&self.admin.token, &path).await.0
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn calling_again_gives_a_value_nobody_was_given_and_nothing_else() {
    let _guard = test_lock().await;
    let w = awake().await;
    let mate = w.person("member").await;
    seat(&w.su, w.ws, w.channel, mate.id, "member").await;
    let a = w.looking().await;
    let run = w.called(&mate, &a.made, "아직 못 본 부탁", 5).await;
    assert_eq!(w.button(&mate, run).await, "now");
    let before = w.value(&a.path).await.expect("a call waits");
    assert_eq!(w.value(&a.path).await.as_ref(), Some(&before));

    let all = w.everything().await;
    let pressed = w.press(&mate.token, run).await;
    let changed = w.everything().await;
    assert_eq!(pressed.status, 202, "{pressed:?}");
    assert_eq!(keys(&pressed.body), ["nextAllowedAtMs", "requestedAtMs"]);
    let at = |key: &str| pressed.body[key].as_i64().expect("a moment");
    assert_eq!(at("nextAllowedAtMs") - at("requestedAtMs"), 60_000);
    let changed: Vec<&str> = all
        .iter()
        .zip(&changed)
        .filter(|(was, is)| was != is)
        .map(|(was, _)| was.0.as_str())
        .collect();
    assert_eq!(changed, ["audit_log", "hosted_agent_doorbell_ring"]);
    let told = w
        .text(&format!(
            "SELECT string_agg(concat_ws(' ', action, actor_member_id, target_type, target_id, detail), '|') \
               FROM audit_log WHERE workspace_id = '{}' AND action LIKE '%recall%'",
            w.ws
        ))
        .await;
    let line = format!(
        "hosted_agent.recall_requested {} hosted_agent_connection {} \
         {{\"way\": \"look\", \"schema\": \"momo.hosted_agent.recall_requested.v1\"}}",
        mate.id, a.made.connection
    );
    assert_eq!(told.as_deref(), Some(line.as_str()));

    let after = w.value(&a.path).await.expect("it still waits");
    assert_ne!(after, before);
    let wait = w.press(&mate.token, run).await.too_soon();
    assert!((1..=60).contains(&wait), "{wait}");
    let wait = w.press(&w.admin.token, run).await.too_soon();
    assert!((1..=60).contains(&wait), "the count is the connection's");
    assert_eq!(w.value(&a.path).await, Some(after), "it is the same one");
    let (can, from) = w.button_read(&mate, run).await;
    assert_eq!((can, from), (None, Some(at("nextAllowedAtMs"))));

    w.pass(&a.made, 60).await;
    assert_eq!(w.button(&mate, run).await, "now");
    let before = w.value(&a.path).await;
    assert_eq!(w.press(&mate.token, run).await.status, 202);
    let after = w.value(&a.path).await;
    assert!(after.is_some() && after != before);

    // It is taken. Another call that waits has a value of its own, and pressing on the first moves nothing.
    let given = w.ask_for_work(&a).await;
    w.called(&mate, &a.made, "그다음 부탁", 4).await;
    w.pass(&a.made, 600).await;
    w.a_minute_later(&a.made).await;
    let before = w.value(&a.path).await.expect("the other call");
    let taken = w.press(&mate.token, run).await;
    assert_eq!(taken.refused(), (409, "run_not_waiting", "running"));
    assert_eq!(w.value(&a.path).await, Some(before));
    assert_eq!(w.presses(&a.made).await, 2);
    assert_eq!(w.button(&mate, run).await, "-");
    w.finish(&a, &given).await;
    let over = w.press(&mate.token, run).await;
    assert_eq!(over.refused(), (409, "run_not_waiting", "succeeded"));

    // The other one is taken as well: that somebody called again is over with the calls it was for.
    let given = w.ask_for_work(&a).await;
    assert_eq!(w.finish(&a, &given).await["next"], Value::Null);
    assert_eq!(w.value(&a.path).await, None);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_who_called_and_who_manages_may_call_again() {
    let _guard = test_lock().await;
    let w = awake().await;
    let (caller, other, guest) = (
        w.person("member").await,
        w.person("member").await,
        w.person("member").await,
    );
    let (inside, outside) = (w.admin_here().await, w.person("admin").await);
    for person in [&caller, &other, &guest] {
        seat(&w.su, w.ws, w.channel, person.id, "member").await;
    }
    let a = w.looking().await;
    let run = w.called(&caller, &a.made, "누구의 부탁", 5).await;
    let guests = w.called(&guest, &a.made, "손님의 부탁", 5).await;
    w.force(&format!(
        "UPDATE workspace_membership SET role = 'guest' WHERE member_id = '{0}'; \
         UPDATE membership SET role = 'guest' WHERE member_id = '{0}'",
        guest.id
    ))
    .await;

    for (who, may) in [
        (&caller, true),
        (&inside, true),
        (&w.admin, true),
        (&other, false),
        (&guest, false),
    ] {
        w.pass(&a.made, 3_600).await;
        assert_eq!(w.button(who, run).await, if may { "now" } else { "-" });
        let pressed = w.press(&who.token, run).await;
        assert_eq!(pressed.status, if may { 202 } else { 403 }, "{pressed:?}");
    }
    assert_eq!(w.button(&guest, guests).await, "-", "not even their own");
    assert_eq!(w.press(&guest.token, guests).await.status, 403);
    let made = w.presses(&a.made).await;

    // An administrator who is not in the room does not see the call.
    assert_eq!(w.press(&outside.token, run).await.status, 404);
    // Another workspace, by its own number and by this one's.
    let there = World::boot().await;
    assert_eq!(
        w.press_in(there.ws, &there.admin.token, run).await.status,
        404
    );
    assert_eq!(w.press(&there.admin.token, run).await.status, 403);
    assert_eq!(w.press(&caller.token, Uuid::new_v4()).await.status, 404);
    // The agent itself, and a person's developer token.
    assert_eq!(w.press(&a.credential, run).await.status, 403);
    let (ws, who) = (w.ws, caller.id);
    let card = momo_db::with_tenant_tx(&momo_app_pool().await, ws, move |conn| {
        Box::pin(async move {
            let card = momo_auth::NewDevCard {
                label: "recall".to_string(),
                tool: momo_auth::DevTool::Cli,
                scopes: momo_auth::DEV_SCOPES.map(String::from).to_vec(),
                channel_ids: None,
                expires_in_days: 7,
            };
            let policy = momo_auth::WorkspaceDevAccessPolicy::default_unconfigured();
            let card =
                momo_auth::issue_dev_card_with_policy_in_tx(conn, ws, who, &card, &policy).await?;
            Ok(card.unwrap_or_else(|refusal| panic!("{refusal:?}")).secret)
        })
    })
    .await
    .expect("a developer token");
    let refused = w.press(&card, run).await;
    assert_eq!(refused.code(), (403, "dev_route_not_allowed"));
    // Somebody who left the conversation.
    w.force(&format!(
        "UPDATE membership SET left_at = now() WHERE member_id = '{}'",
        caller.id
    ))
    .await;
    assert_eq!(w.press(&caller.token, run).await.status, 404);
    assert_eq!(w.presses(&a.made).await, made, "none of them was counted");

    // Somebody's own agent: its owner, and not an administrator. (Nobody is invited where a guest sits.)
    w.force(&format!(
        "UPDATE membership SET left_at = now() WHERE member_id = '{}'",
        guest.id
    ))
    .await;
    let own = w.looking().await;
    w.make_personal(&own.made, &other).await;
    let run = w.called(&other, &own.made, "내 비서의 일", 5).await;
    for person in [&w.admin, &inside] {
        assert_eq!(w.button(person, run).await, "-");
        assert_eq!(w.press(&person.token, run).await.status, 403);
    }
    assert_eq!(w.button(&other, run).await, "now");
    assert_eq!(w.press(&other.token, run).await.status, 202);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_reaches_an_agent_that_is_stopped_or_over() {
    let _guard = test_lock().await;
    let w = awake().await;
    let a = w.looking().await;
    let run = w.called(&w.admin, &a.made, "닿지 않는 부탁", 5).await;
    let id = a.made.connection;
    let reached = |what: &'static str, yes: bool| {
        let w = &w;
        async move {
            let button = w.button(&w.admin, run).await;
            assert_eq!(button, if yes { "now" } else { "-" }, "{what}");
            if !yes {
                let pressed = w.press(&w.admin.token, run).await;
                let nothing = (409, "agent_not_reachable", "queued");
                assert_eq!(pressed.refused(), nothing, "{what}");
            }
        }
    };
    reached("as it is", true).await;
    for (what, stop, go) in [
        (
            "paused",
            format!("UPDATE agent_profile SET paused = true WHERE agent_member_id = '{}'", a.made.agent),
            format!("UPDATE agent_profile SET paused = false WHERE agent_member_id = '{}'", a.made.agent),
        ),
        (
            "it may not answer",
            format!("UPDATE token SET scopes = array_remove(scopes, 'agent:runs:callback') WHERE hosted_connection_id = '{id}'"),
            format!("UPDATE token SET scopes = array_append(scopes, 'agent:runs:callback') WHERE hosted_connection_id = '{id}'"),
        ),
        (
            "its credential is dead",
            format!("UPDATE token SET revoked_at = now() WHERE hosted_connection_id = '{id}'"),
            format!("UPDATE token SET revoked_at = NULL WHERE hosted_connection_id = '{id}'"),
        ),
        (
            "nobody looked at its address",
            format!("UPDATE hosted_agent_wake_address SET first_seen_at = NULL, last_seen_at = NULL, confirmed_at = NULL WHERE connection_id = '{id}'"),
            format!("UPDATE hosted_agent_wake_address SET first_seen_at = now(), last_seen_at = now(), confirmed_at = now() WHERE connection_id = '{id}'"),
        ),
        (
            "it was taken out of the room",
            format!("UPDATE hosted_agent_connection SET approved_channel_ids = '{{}}' WHERE id = '{id}'"),
            format!("UPDATE hosted_agent_connection SET approved_channel_ids = ARRAY['{}']::uuid[] WHERE id = '{id}'", w.channel),
        ),
    ] {
        w.force(&stop).await;
        reached(what, false).await;
        w.force(&go).await;
        reached("and back", true).await;
    }
    // A server whose switch is off.
    let shut = w.shut().await;
    assert_eq!(shut.button(&w.admin, run).await, "-");
    let pressed = shut.press(&w.admin.token, run).await;
    assert_eq!(pressed.code(), (409, "agent_not_reachable"));
    // Nobody's agent any more.
    assert_eq!(w.end_address(&w.admin.token, id).await, 204);
    reached("its address is over", false).await;
    let b = w.looking().await;
    let run = w.called(&w.admin, &b.made, "보관된 비서", 5).await;
    let path = format!("/agents/{}/archive", b.made.agent);
    assert_eq!(w.post(&w.admin.token, &path).await.0, 200);
    let archived = w.press(&w.admin.token, run).await;
    assert_eq!(archived.status, 409, "{archived:?}");
    let c = w.looking().await;
    let run = w.called(&w.admin, &c.made, "끊긴 비서", 5).await;
    w.force(&format!(
        "UPDATE hosted_agent_connection SET status = 'cleanup_pending' WHERE id = '{}'",
        c.made.connection
    ))
    .await;
    assert_eq!(w.button(&w.admin, run).await, "-");
    let over = w.press(&w.admin.token, run).await;
    assert_eq!(over.refused(), (409, "agent_not_reachable", "queued"));
    for made in [&a.made, &b.made, &c.made] {
        assert_eq!(w.presses(made).await, 0);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_two_buttons_share_one_count() {
    let _guard = test_lock().await;
    let w = awake().await;
    let mate = w.person("member").await;
    seat(&w.su, w.ws, w.channel, mate.id, "member").await;
    let a = w.looking().await;
    let run = w.called(&mate, &a.made, "초인종 부탁", 5).await;
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    w.doorbell(&a.made).await;
    let armed = || w.armed("hosted_agent_doorbell", &a.made);
    assert!(!armed().await);

    // In turn, each from where the other left it.
    assert_eq!(w.press(&mate.token, run).await.status, 202);
    assert!(armed().await, "the sender sends it once more");
    assert_eq!(w.ring(&a.made).await, 429);
    w.pass(&a.made, 60).await;
    assert_eq!(w.ring(&a.made).await, 202);
    let wait = w.press(&mate.token, run).await.too_soon();
    assert!((1..=60).contains(&wait), "{wait}");
    // The third and the fourth, and what the fifth says of the next.
    for _ in 0..2 {
        w.pass(&a.made, 60).await;
        assert_eq!(w.press(&mate.token, run).await.status, 202);
    }
    w.pass(&a.made, 60).await;
    let fifth = w.press(&mate.token, run).await;
    assert_eq!(fifth.status, 202, "{fifth:?}");
    let at = |key: &str| fifth.body[key].as_i64().expect("a moment");
    let wait = at("nextAllowedAtMs") - at("requestedAtMs");
    assert!((3_300_000..=3_360_000).contains(&wait), "{wait}");
    w.pass(&a.made, 60).await;
    assert_eq!(w.ring(&a.made).await, 429, "five an hour");
    let wait = w.press(&mate.token, run).await.too_soon();
    assert!((3_200..=3_300).contains(&wait), "{wait}");
    assert_eq!(w.presses(&a.made).await, 5);

    // The doorbell gives way to an address: the hour is still the same one.
    w.force(&format!(
        "DELETE FROM hosted_agent_doorbell WHERE connection_id = '{}'",
        a.made.connection
    ))
    .await;
    let path = w.set_up(&a.credential).await.expect("an address");
    assert!(w.value(&path).await.is_some());
    assert_eq!(w.button(&mate, run).await, "later");
    w.press(&mate.token, run).await.too_soon();
    w.pass(&a.made, 3_600).await;
    assert_eq!(w.button(&mate, run).await, "now");
    assert_eq!(w.press(&mate.token, run).await.status, 202);

    // The operator closed the doorbells: this one is not reached, and nothing is counted.
    let b = w.seated().await;
    let run = w.called(&mate, &b.made, "닫힌 초인종", 5).await;
    assert_eq!(w.end_address(&w.admin.token, b.made.connection).await, 204);
    w.doorbell(&b.made).await;
    let shut = w.shut().await;
    assert_eq!(shut.press(&mate.token, run).await.status, 409);
    assert_eq!(w.presses(&b.made).await, 0);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_subscription_is_sent_once_more() {
    let _guard = test_lock().await;
    let w = awake().await;
    let a = w.seated().await;
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    let run = w.called(&w.admin, &a.made, "구독 부탁", 5).await;
    assert_eq!(w.button(&w.admin, run).await, "-", "nothing wakes it");
    w.subscription(&a.made).await;
    // It signed in and rests: its access token is over and is renewed when it next comes.
    w.force(&format!(
        "UPDATE hosted_agent_connection SET auth_mode = 'oauth', entry_path = 'pairing' WHERE id = '{dots}'; \
         UPDATE token SET credential_class = 'hosted_oauth_access', oauth_client_id = 'dots', oauth_request_id = gen_random_uuid(), \
                expires_at = now() - interval '4 hours' WHERE hosted_connection_id = '{dots}'; \
         INSERT INTO token SELECT (jsonb_populate_record(t, jsonb_build_object('id', gen_random_uuid(), \
                'token_hash', '\\x' || md5(t.id::text) || md5('refresh'), 'credential_class', 'hosted_oauth_refresh', \
                'expires_at', now() + interval '29 days'))).* FROM token t WHERE t.hosted_connection_id = '{dots}'",
        dots = a.made.connection
    ))
    .await;
    let armed = || w.armed("agent_port_event_subscription", &a.made);
    assert_eq!(w.button(&w.admin, run).await, "now");
    assert!(!armed().await);
    assert_eq!(w.press(&w.admin.token, run).await.status, 202);
    assert!(armed().await);
    w.press(&w.admin.token, run).await.too_soon();
    w.pass(&a.made, 3_600).await;

    let subscription = |change: &'static str| {
        let sql = format!(
            "UPDATE agent_port_event_subscription SET {change} WHERE connection_id = '{}'",
            a.made.connection
        );
        let w = &w;
        async move { w.force(&sql).await }
    };
    subscription(
        "pending_trailing = false, recent_sent_at = \
         ARRAY(SELECT now() - n * interval '2 minutes' FROM generate_series(1, 25) n)",
    )
    .await;
    assert_eq!(w.button(&w.admin, run).await, "later");
    let wait = w.press(&w.admin.token, run).await.too_soon();
    assert!((590..=601).contains(&wait), "{wait}");
    assert!(!armed().await, "the sender would have dropped it");
    // Its hour of presses is full as well, and longer: the button and the door name the later of the two.
    let later_of = |sent: &'static str| {
        let sql = format!(
            "DELETE FROM hosted_agent_doorbell_ring WHERE connection_id = '{id}'; \
             INSERT INTO hosted_agent_doorbell_ring (workspace_id, connection_id, requested_by, requested_at) \
             SELECT '{ws}', '{id}', '{by}', now() - at FROM unnest(ARRAY['10 minutes', '4 minutes', '3 minutes', '2 minutes', \
                    '10 seconds']::interval[]) at; \
             UPDATE agent_port_event_subscription SET recent_sent_at = \
             ARRAY(SELECT now() - interval '{sent}' FROM generate_series(1, 25)) WHERE connection_id = '{id}'",
            id = a.made.connection,
            ws = w.ws,
            by = w.admin.id,
        );
        let (w, a) = (&w, &a);
        async move {
            w.force(&sql).await;
            let from = w.button_read(&w.admin, run).await.1.expect("a moment");
            let wait = w.press(&w.admin.token, run).await.too_soon();
            assert_eq!(w.presses(&a.made).await, 5);
            let now = chrono::Utc::now().timestamp_millis();
            let off = from - now - wait * 1_000;
            assert!(off.abs() < 3_000, "{from} is not {wait} seconds from now");
            wait
        }
    };
    let wait = later_of("50 minutes").await;
    assert!((2_980..=3_000).contains(&wait), "the presses: {wait}");
    let wait = later_of("5 minutes").await;
    assert!((3_280..=3_300).contains(&wait), "the signals: {wait}");
    w.pass(&a.made, 7_200).await;

    // The signal this press asks for is the hour's last: what it says of the next is not a minute.
    subscription(
        "pending_trailing = false, recent_sent_at = ARRAY(SELECT now() - interval '20 minutes' FROM generate_series(1, 24))",
    )
    .await;
    let last = w.press(&w.admin.token, run).await;
    assert_eq!(last.status, 202, "{last:?}");
    let at = |key: &str| last.body[key].as_i64().expect("a moment");
    let wait = at("nextAllowedAtMs") - at("requestedAtMs");
    assert!((2_380_000..=2_400_000).contains(&wait), "{wait}");
    w.force(&format!(
        "DELETE FROM hosted_agent_doorbell_ring WHERE connection_id = '{}'",
        a.made.connection
    ))
    .await;
    subscription("recent_sent_at = '{}', suspended_at = now()").await;
    assert_eq!(w.button(&w.admin, run).await, "-");
    let stopped = w.press(&w.admin.token, run).await;
    assert_eq!(stopped.refused(), (409, "agent_not_reachable", "queued"));
    subscription("suspended_at = NULL, expires_at = now() - interval '1 second'").await;
    assert_eq!(w.press(&w.admin.token, run).await.status, 409, "ran out");
    assert_eq!(w.presses(&a.made).await, 0);
}

/// The sender writes on the subscription without holding the connection. Here it is about to, and has not finished, when a
/// person presses.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_the_sender_does_meanwhile_comes_first() {
    let _guard = test_lock().await;
    let w = awake().await;
    let a = w.seated().await;
    assert_eq!(w.end_address(&w.admin.token, a.made.connection).await, 204);
    let run = w.called(&w.admin, &a.made, "보내는 중에 부탁", 5).await;
    w.subscription(&a.made).await;
    let its = format!("WHERE connection_id = '{}'", a.made.connection);
    let audits =
        || w.count("SELECT count(*) FROM audit_log WHERE action = 'hosted_agent.recall_requested'");
    let before = audits().await;
    let almost = "UPDATE agent_port_event_subscription SET suspended_at = NULL, pending_trailing = false, \
                  recent_sent_at = ARRAY(SELECT now() - interval '10 minutes' FROM generate_series(1, 24))";
    for (meanwhile, code) in [
        // As `consume_for_send_in_tx` has it: the hour's last signal.
        (
            "UPDATE agent_port_event_subscription SET pending_trailing = false, window_started_at = now(), \
                    recent_sent_at = array_append(recent_sent_at, now())",
            (429, "recall_too_soon"),
        ),
        // `record_event_delivery`: the fifth failure in a row.
        (
            "UPDATE agent_port_event_subscription SET suspended_at = now()",
            (409, "agent_not_reachable"),
        ),
        // `410`, 「그만 받기」 and the switch of the workspace.
        (
            "DELETE FROM agent_port_event_subscription",
            (409, "agent_not_reachable"),
        ),
    ] {
        w.force(&format!("{almost} {its}")).await;
        assert_eq!(w.button(&w.admin, run).await, "now");
        let mut sender = w.su.begin().await.unwrap();
        let sql = format!("{meanwhile} {its}");
        sqlx::raw_sql(&sql).execute(&mut *sender).await.unwrap();
        let (pressed, ()) = tokio::join!(w.press(&w.admin.token, run), async {
            for tries in 0.. {
                if waiting(&w.su, "agent_port_event_subscription").await == 1 {
                    break;
                }
                assert!(tries < 500, "the press does not wait for the sender");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            sender.commit().await.unwrap();
        });
        assert_eq!(pressed.code(), code, "{meanwhile}: {pressed:?}");
        assert_eq!(w.presses(&a.made).await, 0, "{meanwhile}");
        let armed = format!(
            "SELECT count(*) FROM agent_port_event_subscription {its} AND pending_trailing"
        );
        assert_eq!(w.count(&armed).await, 0, "{meanwhile}");
    }
    assert_eq!(audits().await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn two_at_once_are_one_and_a_call_being_taken_is_taken() {
    let _guard = test_lock().await;
    let w = awake().await;
    let a = w.looking().await;
    let run = w.called(&w.admin, &a.made, "동시에 부른 일", 5).await;
    for round in 1..=3 {
        let (one, two) = tokio::join!(w.press(&w.admin.token, run), w.press(&w.admin.token, run));
        let mut both = [one.status, two.status];
        both.sort_unstable();
        assert_eq!(both, [202, 429], "{one:?} {two:?}");
        assert_eq!(w.presses(&a.made).await, round);
        w.pass(&a.made, 60).await;
    }

    // Both of two presses at the very same moment: they wait for one lock.
    let hold = |sql: String| {
        let su = w.su.clone();
        async move {
            let mut hold = su.begin().await.unwrap();
            sqlx::raw_sql(&sql).execute(&mut *hold).await.unwrap();
            hold
        }
    };
    let queued = |n: i64| {
        let w = &w;
        async move {
            for tries in 0.. {
                if waiting(&w.su, "FROM hosted_agent_connection").await >= n {
                    break;
                }
                assert!(tries < 500, "nobody waits for the connection");
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }
    };
    let the_connection = format!(
        "SELECT 1 FROM hosted_agent_connection WHERE id = '{}' FOR SHARE",
        a.made.connection
    );
    let held = hold(the_connection.clone()).await;
    let (one, two, ()) = tokio::join!(
        w.press(&w.admin.token, run),
        w.press(&w.admin.token, run),
        async {
            queued(2).await;
            held.commit().await.unwrap();
        }
    );
    let mut both = [one.status, two.status];
    both.sort_unstable();
    assert_eq!(both, [202, 429], "{one:?} {two:?}");
    w.pass(&a.made, 3_600).await;

    // The run is being changed at this moment: nobody queues for it.
    let held = hold(format!(
        "SELECT 1 FROM agent_run WHERE id = '{run}' FOR NO KEY UPDATE"
    ))
    .await;
    let busy = w.press(&w.admin.token, run).await;
    assert_eq!((busy.status, busy.retry_after), (503, Some(1)), "{busy:?}");
    held.rollback().await.unwrap();

    // The agent is taking the job, and has not finished doing so: it was first.
    let before = w.presses(&a.made).await;
    let taking = hold(format!(
        "{the_connection}; UPDATE outbox SET lease_owner = gen_random_uuid(), lease_acquired_at = now(), \
                lease_expires_at = now() + interval '30 minutes' \
          WHERE workspace_id = '{}' AND kind = 'agent_job' AND lower(payload->>'run_id') = '{run}'",
        w.ws
    ))
    .await;
    let (pressed, ()) = tokio::join!(w.press(&w.admin.token, run), async {
        queued(1).await;
        taking.commit().await.unwrap();
    });
    assert_eq!(pressed.refused(), (409, "run_not_waiting", "claimed"));
    assert_eq!(w.presses(&a.made).await, before);
}

/// Keeps the statements sqlx runs on this thread (it logs each one under `sqlx::query`): the server under test runs on the
/// test's own current-thread runtime.
#[derive(Clone, Default)]
struct SqlCount(Arc<std::sync::Mutex<Vec<String>>>);

impl SqlCount {
    /// Those since the last time.
    fn take(&self) -> Vec<String> {
        std::mem::take(&mut *self.0.lock().unwrap())
    }
}

impl<S: tracing::Subscriber> tracing_subscriber::Layer<S> for SqlCount {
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
async fn the_button_costs_no_query_per_run() {
    use tracing_subscriber::layer::SubscriberExt;

    let _guard = test_lock().await;
    let w = awake().await;
    let mate = w.person("member").await;
    seat(&w.su, w.ws, w.channel, mate.id, "member").await;
    let onlooker = w.person("member").await;
    seat(&w.su, w.ws, w.channel, onlooker.id, "member").await;
    let a = w.looking().await;

    // It says from when. Pressing sooner is no mistake: the minute between two values is what holds.
    let run = w.called(&mate, &a.made, "일 0번", 2).await;
    let (can, from) = w.button_read(&mate, run).await;
    let queued = w
        .count(&format!(
            "SELECT (extract(epoch FROM GREATEST(created_at, available_at)) * 1000)::bigint FROM outbox \
              WHERE workspace_id = '{}' AND lower(payload->>'run_id') = '{run}'",
            w.ws
        ))
        .await;
    assert_eq!(can, None);
    let off = from.expect("a moment") - (queued + 180_000);
    assert!(off.abs() <= 1, "{off}");
    assert_eq!(w.press(&mate.token, run).await.status, 202);
    w.pass(&a.made, 3_600).await;

    let count = SqlCount::default();
    let mut costs = Vec::new();
    for runs in [1usize, 50] {
        for n in 1..runs {
            // As many calls of the one agent, written as the first one was.
            w.force(&format!(
                "WITH made AS (INSERT INTO agent_run SELECT (jsonb_populate_record(r, jsonb_build_object( \
                       'id', gen_random_uuid(), 'idempotency_key', 'recall-{n}-' || r.id))).* \
                       FROM agent_run r WHERE r.id = '{run}' RETURNING id) \
                 INSERT INTO outbox (workspace_id, kind, method, partition_key, payload, status, created_at, available_at) \
                 SELECT o.workspace_id, o.kind, o.method, o.partition_key, \
                        jsonb_set(o.payload, '{{run_id}}', to_jsonb(made.id::text)), o.status, o.created_at, o.available_at \
                   FROM outbox o, made \
                  WHERE o.workspace_id = '{}' AND o.kind = 'agent_job' AND lower(o.payload->>'run_id') = '{run}'",
                w.ws
            ))
            .await;
        }
        w.force(&format!(
            "UPDATE outbox SET created_at = now() - interval '5 minutes', available_at = now() - interval '5 minutes' \
              WHERE workspace_id = '{}' AND kind = 'agent_job'",
            w.ws
        ))
        .await;
        for (who, may) in [(&mate, true), (&w.admin, true), (&onlooker, false)] {
            for include in ["", "&include=waiting"] {
                let path = format!(
                    "/channels/{}/agent-runs/progress?limit=50{include}",
                    w.channel
                );
                // Not `set_default` of `tracing_subscriber`: that one takes the process's logger too, which another test sets.
                let counting = tracing_subscriber::registry().with(count.clone());
                let capture = tracing::subscriber::set_default(counting);
                count.take();
                let (status, _, page) = w.get(&who.token, &path).await;
                let ran = count.take();
                drop(capture);
                assert_eq!(status, 200, "{page}");
                let rows = page["runs"].as_array().expect("runs");
                assert_eq!(rows.len(), runs);
                let says =
                    |row: &Value| (row["canRecall"] == json!(true), row["recallAtMs"].is_null());
                assert!(rows.iter().all(|row| says(row) == (may, true)), "{page}");
                let times = |part: &str| ran.iter().filter(|sql| sql.contains(part)).count();
                // Who the viewer is is read once, whoever else on the page wants to know it. The viewer who may not press has
                // cost nothing beyond that.
                assert_eq!(times("a.co_managing_owner_id FROM agent a"), 1);
                assert_eq!(times("wm.role::text AS role FROM member m"), 1);
                assert!(times("r.id = ANY($4)") <= 1);
                for of_the_connection in [
                    "DISTINCT ON (hc.agent_member_id)",
                    "looks.live_look_at",
                    "AS who(run_id, agent_id, connection_id)",
                    "hosted_agent_doorbell_ring",
                ] {
                    assert_eq!(
                        times(of_the_connection),
                        usize::from(may),
                        "{of_the_connection}"
                    );
                }
                costs.push(ran.len());
            }
        }
    }
    let (one, fifty) = costs.split_at(costs.len() / 2);
    assert!(one[0] > 0, "the server's statements are counted: {costs:?}");
    assert_eq!(one, fifty, "one run, then fifty");
}
