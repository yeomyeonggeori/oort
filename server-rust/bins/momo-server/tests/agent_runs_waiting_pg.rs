//! ADR-0245 CQ7 (#8097) — 「앞에 N건」: who is told that a run waits, and who is told how many are ahead.
//!
//! `?include=waiting` on the two progress reads, through the real router on a `momo_app` (NOBYPASSRLS)
//! pool. The jobs are the ones a real send wrote, and where the order matters the numbers are held against
//! the **real claim**, run as `momo_worker`.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `four_viewers_of_one_line` (CQ-A 14) | the asker, another person of the room, somebody outside it and a guest read the same line: only the asker gets `turnsAhead`, a guest gets none of the five numbers, nobody is told what is ahead | the asker check or the guest check is dropped, on either read |
//! | `a_rooms_old_guest_row_makes_nobody_a_guest` | a member of the workspace whose row in one room still says guest is told what every member is (ADR-0219 D1) | the check asks the role in the room |
//! | `an_app_that_does_not_ask_reads_what_it_read_before` (CQ-A 15) | without `include` both answers are what they were, key for key | the waiting runs or the number are added without being asked for |
//! | `the_numbers_are_the_order_the_worker_takes_them_in` | three people on a shared login, one job of a dead worker, one tried again: n is told to the asker whose job is taken after n others, each begun and finished in between | the count has an order or a "may be taken" of its own, or forgets that a turn moves its person back — and trying again does not |
//! | `what_is_ahead_is_counted_once` | running: one; taken over from a dead worker: one; waiting to be tried again, or over: none — and mine has no number while it is mine that waits | the running one is dropped or counted twice, or a wait is counted |
//! | `the_worker_keeps_to_the_numbers_it_gave` | A, B, B, A, A sent to an agent on the team's login: the worker starts A, B, A, B, A, and that is what each was told | the count takes the times of the last turns as they are now |
//! | `my_second_is_told_at_once_that_it_goes_behind_a_newcomer` | X, X, Y on a shared login: X's second is told two while X's first waits, is taken, and runs — when it may not be taken yet | the same; or a person's own running turn takes their next one out of the line, or a turn that is taken and has not begun does not count as had |
//! | `a_run_that_waits_for_my_turn_with_another_agent_has_no_place_in_line` | what waits for its person's turn elsewhere is told no number and is ahead of nobody | every running turn of the person is left out of the count of the login, not this agent's alone |
//! | `only_a_run_that_waits_for_our_worker_is_added` | taken but not begun: listed, 0 ahead; begun, an outside queue's, or nobody's: not listed, no number | the runs are chosen without asking the outbox |
//! | `every_agent_our_worker_runs_has_its_own_line` | another agent's run is listed too, and its number counts that agent's jobs alone | the count forgets the agent |
//! | `a_deleted_request_leaves_the_line` | a request deleted while it waits is in neither read, and neither are its words | deleting a message stops ending the runs it called |
//! | `an_unknown_include_is_refused` | a typo is a 400 on both reads | the value is read as "nothing extra" |
//!
//! Isolated database only:
//!
//! ```text
//! DATABASE_URL=postgres://momo:momo@127.0.0.1:<port>/momo PGHOST=127.0.0.1 PGPORT=<port> \
//!   PGUSER=momo PGPASSWORD=momo PGDATABASE=momo \
//!   cargo test -p momo-server --test agent_runs_waiting_pg -- --ignored --test-threads=1
//! ```

mod common;
#[path = "common/team_ai_world.rs"]
mod team_ai_world;

use momo_db::{sqlx, PgPool};
use momo_test_support::momo_worker_pool_with_max;
use serde_json::{json, Value};
use team_ai_world::{
    run_of, seed_agent, seed_channel, seed_hosted, seed_person, set_job, set_run, world, Person,
    World, TAKEN,
};
use uuid::Uuid;

const NUMBERS: [&str; 4] = ["turnsAhead", "queuePosition", "aheadTotal", "ahead"];

// ---------------------------------------------------------------------------
// reading
// ---------------------------------------------------------------------------

async fn channel_read(w: &World, who: &Person, channel: Uuid, query: &str) -> Value {
    let (status, body) = w
        .get(
            who,
            &format!("/channels/{channel}/agent-runs/progress{query}"),
        )
        .await;
    assert_eq!(status, 200, "{body}");
    body
}

async fn workspace_read(w: &World, who: &Person, query: &str) -> Value {
    let (status, body) = w.get(who, &format!("/agent-runs{query}")).await;
    assert_eq!(status, 200, "{body}");
    body
}

fn rows(page: &Value) -> &Vec<Value> {
    page["runs"]
        .as_array()
        .unwrap_or_else(|| panic!("runs in {page}"))
}

fn row(page: &Value, run: Uuid) -> Option<&Value> {
    rows(page)
        .iter()
        .find(|row| row["id"].as_str().map(str::to_lowercase) == Some(run.to_string()))
}

fn listed(page: &Value, run: Uuid) -> &Value {
    row(page, run).unwrap_or_else(|| panic!("{run} is listed in {page}"))
}

/// What a row tells about the queue, as its keys say it.
fn told(row: &Value) -> Vec<&'static str> {
    NUMBERS
        .into_iter()
        .filter(|key| row.get(key).is_some())
        .collect()
}

/// `who` calls the team AI in `channel`; the run it made.
async fn call(w: &World, who: &Person, channel: Uuid, words: &str) -> Uuid {
    let message = w
        .say(who, channel, None, &format!("@oort-helper {words}"))
        .await;
    run_of(w, message).await
}

const DIED: &str = "status = 'processing', lease_owner = uuidv7(), \
                    lease_acquired_at = now() - interval '10 minutes', \
                    lease_expires_at = now() - interval '5 minutes'";

/// The number `who` is told for `run` on the workspace read.
async fn turns_ahead(w: &World, who: &Person, run: Uuid) -> Option<i64> {
    let page = workspace_read(w, who, "?include=waiting&limit=100").await;
    listed(&page, run)
        .get("turnsAhead")
        .map(|n| n.as_i64().expect("a number"))
}

/// [`turns_ahead`] of a run the read may not list at all.
async fn turns_ahead_if_listed(w: &World, who: &Person, run: Uuid) -> Option<i64> {
    let page = workspace_read(w, who, "?include=waiting&limit=100").await;
    row(&page, run)?.get("turnsAhead")?.as_i64()
}

async fn make_guest(w: &World, who: &Person) {
    sqlx::query(
        "UPDATE workspace_membership SET role = 'guest' WHERE workspace_id = $1 AND member_id = $2",
    )
    .bind(w.workspace)
    .bind(who.id)
    .execute(&w.su)
    .await
    .expect("make a guest");
}

async fn join(w: &World, channel: Uuid, who: Uuid) {
    sqlx::query("INSERT INTO membership(workspace_id, channel_id, member_id) VALUES($1,$2,$3)")
        .bind(w.workspace)
        .bind(channel)
        .bind(who)
        .execute(&w.su)
        .await
        .expect("join a room");
}

// ---------------------------------------------------------------------------
// CQ-A 14: one line, four viewers
// ---------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn four_viewers_of_one_line() {
    let w = world().await;
    let guest = seed_person(&w.su, w.workspace, "손님", "member").await;
    join(&w, w.channel, guest.id).await;
    make_guest(&w, &guest).await;
    let outsider = seed_person(&w.su, w.workspace, "밖의 사람", "member").await;
    // The teammate called first, in a room only they share with the team AI.
    let elsewhere = seed_channel(&w.su, w.workspace, &[w.mate.id, w.helper]).await;
    let ahead = call(&w, &w.mate, elsewhere, "예산표를 봐 줘").await;
    let mine = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    let in_dm = run_of(&w, w.say(&w.me, w.dm, None, "표로 만들어 줘").await).await;
    // And two calls of an agent that dials in from outside, whose numbers are already told today.
    let grok = seed_hosted(&w, w.channel).await;
    let mut hosted = Vec::new();
    for words in ["하나", "둘"] {
        let message = w
            .say(&w.mate, w.channel, None, &format!("@{grok} {words}"))
            .await;
        hosted.push(run_of(&w, message).await);
    }

    // The room's own read.
    let read = |who| channel_read(&w, who, w.channel, "?state=active&include=waiting");
    let (as_me, as_mate, as_guest) = (read(&w.me).await, read(&w.mate).await, read(&guest).await);
    for page in [&as_me, &as_mate, &as_guest] {
        let waiting = listed(page, mine);
        assert_eq!(
            waiting["phase"],
            json!("queued"),
            "everybody in the room sees it wait"
        );
        assert_eq!(waiting["leaseState"], json!("none"));
        assert_eq!(
            rows(page).len(),
            3,
            "the room's runs and no other's: {page}"
        );
    }
    assert_eq!(
        listed(&as_me, mine)["turnsAhead"],
        json!(1),
        "one is ahead of mine"
    );
    assert_eq!(told(listed(&as_me, mine)), ["turnsAhead"]);
    assert!(
        told(listed(&as_mate, mine)).is_empty(),
        "not theirs, no number"
    );
    for page in [&as_me, &as_mate] {
        let second = listed(page, hosted[1]);
        assert_eq!(
            told(second),
            ["queuePosition", "aheadTotal", "ahead"],
            "as before"
        );
    }
    for run in [mine, hosted[0], hosted[1]] {
        assert!(
            told(listed(&as_guest, run)).is_empty(),
            "a guest: {as_guest}"
        );
    }
    let (status, refused) = w
        .get(
            &outsider,
            &format!(
                "/channels/{}/agent-runs/progress?include=waiting",
                w.channel
            ),
        )
        .await;
    assert_eq!(status, 403, "{refused}");

    // The workspace's read.
    let read = |who| workspace_read(&w, who, "?state=active&include=waiting");
    let (all_me, all_mate, all_guest) =
        (read(&w.me).await, read(&w.mate).await, read(&guest).await);
    assert_eq!(listed(&all_me, mine)["turnsAhead"], json!(1));
    assert_eq!(listed(&all_me, in_dm)["turnsAhead"], json!(2));
    assert!(row(&all_me, ahead).is_none());
    assert_eq!(
        listed(&all_mate, ahead)["turnsAhead"],
        json!(0),
        "first in line"
    );
    assert!(told(listed(&all_mate, mine)).is_empty());
    assert_eq!(rows(&all_guest).len(), 3);
    for run in rows(&all_guest) {
        assert!(told(run).is_empty(), "a guest: {run}");
    }
    for (page, total) in [(&all_me, true), (&all_mate, true), (&all_guest, false)] {
        for agent in page["agents"].as_array().expect("agents") {
            assert_eq!(agent.get("activeTotal").is_some(), total, "{agent}");
            assert!(agent["visible"]["queued"].is_i64(), "{agent}");
        }
    }
    assert_eq!(
        read(&outsider).await,
        json!({"runs": [], "agents": []}),
        "nothing visible, nothing named"
    );

    // What is ahead has no name, no room and no words, for anybody who is not in that room. A run that is listed says who asked
    // for it, to people of the workspace (ADR-0241 D5, #8175); a guest is not told.
    for (page, guest) in [
        (&as_me, false),
        (&as_guest, true),
        (&all_me, false),
        (&all_guest, true),
    ] {
        let mut page = page.clone();
        for run in page["runs"].as_array_mut().expect("runs") {
            let by = run
                .as_object_mut()
                .expect("a run")
                .remove("requestedByMemberId");
            assert_eq!(by.is_none(), guest, "{run}");
        }
        let body = page.to_string().to_lowercase();
        for hidden in [ahead, elsewhere, w.mate.id] {
            assert!(!body.contains(&hidden.to_string()), "{hidden} in {body}");
        }
        assert!(!body.contains("예산표"), "{body}");
    }
}

/// Whoever is a member of the workspace is no guest, whatever a room's old row says (ADR-0219 D1).
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_rooms_old_guest_row_makes_nobody_a_guest() {
    let w = world().await;
    let here = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    let numbers = |page: &Value| told(listed(page, here));
    let read = || async {
        [
            channel_read(&w, &w.me, w.channel, "?include=waiting").await,
            workspace_read(&w, &w.me, "?include=waiting").await,
        ]
    };
    let before = read().await;
    assert!(!numbers(&before[0]).is_empty(), "{}", before[0]);
    sqlx::query("UPDATE membership SET role = 'guest' WHERE channel_id = $1 AND member_id = $2")
        .bind(w.channel)
        .bind(w.me.id)
        .execute(&w.su)
        .await
        .expect("an old row");
    let after = read().await;
    for (then, now) in before.iter().zip(&after) {
        assert_eq!(numbers(then), numbers(now), "{now}");
    }
    assert!(
        after[1]["agents"][0]["activeTotal"].is_i64(),
        "{}",
        after[1]
    );
}

// ---------------------------------------------------------------------------
// CQ-A 15: an app that does not ask
// ---------------------------------------------------------------------------

/// The answer with every id and every time replaced by its kind: what is left is what the wire says.
fn shape(value: &Value) -> Value {
    match value {
        Value::String(text) if Uuid::parse_str(text).is_ok() => json!("<id>"),
        Value::Array(items) => Value::Array(items.iter().map(shape).collect()),
        Value::Object(fields) => Value::Object(
            fields
                .iter()
                .map(|(key, value)| {
                    let value = if key.ends_with("AtMs") {
                        json!("<ms>")
                    } else {
                        shape(value)
                    };
                    (key.clone(), value)
                })
                .collect(),
        ),
        other => other.clone(),
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn an_app_that_does_not_ask_reads_what_it_read_before() {
    let w = world().await;
    let grok = seed_hosted(&w, w.channel).await;
    for words in ["하나", "둘"] {
        w.say(&w.mate, w.channel, None, &format!("@{grok} {words}"))
            .await;
    }
    call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    let run = |words: &str, extra: Value| {
        let mut run = json!({
            "id": "<id>", "channelId": "<id>", "agentMemberId": "<id>", "triggerMessageId": "<id>",
            "triggerSummary": words, "status": "queued", "phase": "queued", "leaseState": "none",
            "stepCount": 0, "hasWorkItem": false, "createdAtMs": "<ms>", "updatedAtMs": "<ms>",
            "requestedByMemberId": "<id>",
        });
        for (key, value) in extra.as_object().expect("fields") {
            run[key] = value.clone();
        }
        run
    };
    // From when its agent counts as asleep is told to whoever asked for the call, whatever the app asks for (ADR-0162 증보 30).
    let second = run(
        &format!("@{grok} 둘"),
        json!({"queuePosition": 2, "aheadTotal": 1, "lastEventAtMs": "<ms>", "asleepAtMs": "<ms>",
               "ahead": [{"runId": "<id>", "channelId": "<id>"}]}),
    );
    let first = run(
        &format!("@{grok} 하나"),
        json!({"queuePosition": 1, "aheadTotal": 0, "lastEventAtMs": "<ms>", "asleepAtMs": "<ms>"}),
    );
    let mine = run("@oort-helper 회의록을 정리해 줘", json!({}));

    for query in ["", "?include=", "?state=active"] {
        let page = channel_read(&w, &w.me, w.channel, query).await;
        assert_eq!(shape(&page), json!({"runs": [second, first]}), "{query}");
    }
    for query in ["", "?include=", "?state=active"] {
        let page = shape(&workspace_read(&w, &w.me, query).await);
        assert_eq!(page["runs"], json!([mine, second, first]), "{query}");
        let mut agents = page["agents"].as_array().expect("agents").clone();
        agents.sort_by_key(|agent| agent["activeTotal"].as_i64());
        let counted = |n: i64| {
            json!({
                "agentMemberId": "<id>",
                "visible": {"queued": n, "claimed": 0, "running": 0, "awaitingApproval": 0, "paused": 0},
                "activeTotal": n,
            })
        };
        assert_eq!(agents, [counted(1), counted(2)], "{query}");
    }
}

// ---------------------------------------------------------------------------
// what is counted, and in what order
// ---------------------------------------------------------------------------

/// Put `run` on a shared login of `who`, waiting (or finished a minute ago).
async fn on_login(w: &World, run: Uuid, who: Uuid, status: &str) {
    sqlx::query(
        "INSERT INTO team_subscription_turn(workspace_id, run_id, agent_member_id, channel_id, \
                                            requester_member_id, login_key, status, started_at) \
         SELECT r.workspace_id, r.id, r.agent_member_id, r.channel_id, $2, 'operator_env:main', $3, \
                CASE WHEN $3 <> 'waiting' THEN now() - interval '1 minute' END \
           FROM agent_run r WHERE r.id = $1",
    )
    .bind(run)
    .bind(who)
    .bind(status)
    .execute(&w.su)
    .await
    .expect("a turn on the shared login");
}

/// What our worker takes next, by its own claim. One agent has a line here, so it takes one job.
async fn take_next(worker: &PgPool) -> Option<Uuid> {
    let batch = momo_outbox::claim_agent_job_batch(worker, 8, 300)
        .await
        .expect("the worker's own claim");
    assert!(batch.len() <= 1, "one at a time for one agent");
    let payload: Value = serde_json::from_str(&batch.first()?.payload).expect("payload");
    Some(Uuid::parse_str(payload["run_id"].as_str().expect("run")).expect("uuid"))
}

/// The worker has taken `run` and begun it, with its person's turn on the shared login. A turn that had
/// begun before keeps the time it first did, as the worker writes it.
async fn begin(w: &World, run: Uuid) {
    set_job(w, run, TAKEN).await;
    set_run(w, run, "running").await;
    sqlx::query(
        "UPDATE team_subscription_turn \
            SET status = 'running', started_at = COALESCE(started_at, now()) WHERE run_id = $1",
    )
    .bind(run)
    .execute(&w.su)
    .await
    .expect("the turn began");
}

/// `run` is answered: its job, the run and the turn on the login are over.
async fn finish(w: &World, run: Uuid) {
    set_job(w, run, "status = 'done'").await;
    set_run(w, run, "succeeded").await;
    sqlx::query("UPDATE team_subscription_turn SET status = 'completed' WHERE run_id = $1")
        .bind(run)
        .execute(&w.su)
        .await
        .expect("the turn is over");
}

/// Everything in the line of one agent, in the order the worker takes it: each is begun and finished before
/// the next is taken.
async fn run_the_line(w: &World, worker: &PgPool) -> Vec<Uuid> {
    let mut taken = Vec::new();
    while let Some(run) = take_next(worker).await {
        begin(w, run).await;
        finish(w, run).await;
        taken.push(run);
    }
    taken
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_numbers_are_the_order_the_worker_takes_them_in() {
    let w = world().await;
    let worker = momo_worker_pool_with_max(2).await;
    let third = seed_person(&w.su, w.workspace, "서연", "member").await;
    join(&w, w.channel, third.id).await;
    let (me, mate, third) = (&w.me, &w.mate, &third);
    // An earlier turn of hers is over, so on the shared login she goes behind who has had none.
    let earlier = call(&w, third, w.channel, "먼저 한 일").await;
    set_job(&w, earlier, "status = 'done'").await;
    set_run(&w, earlier, "succeeded").await;
    on_login(&w, earlier, third.id, "completed").await;
    let mut line = Vec::new();
    for (who, words) in [
        (third, "다1"),
        (mate, "가1"),
        (mate, "가2"),
        (me, "나1"),
        (me, "나2"),
        (mate, "가3"),
        (third, "다2"),
    ] {
        let run = call(&w, who, w.channel, words).await;
        on_login(&w, run, who.id, "waiting").await;
        line.push((who, run, words));
    }
    set_job(&w, line[1].1, DIED).await; // its worker died before it began: it is in line again
    set_run(&w, line[3].1, "failed").await; // began, failed, and may be tried again now
    sqlx::query(
        "UPDATE team_subscription_turn \
            SET status = 'running', started_at = now() - interval '2 minutes' WHERE run_id = $1",
    )
    .bind(line[3].1)
    .execute(&w.su)
    .await
    .expect("the turn that began");
    set_job(&w, line[5].1, "available_at = now() + interval '1 hour'").await; // waits to be tried again

    let mut told = Vec::new();
    for (who, run, words) in &line {
        // A run that began is told no number: it waits to go on, not for its turn.
        let number = match turns_ahead_if_listed(&w, who, *run).await {
            Some(number) => number,
            None => {
                assert!(["나1", "가3"].contains(words), "{words} has a number");
                continue;
            }
        };
        told.push((number, *words));
    }
    told.sort();

    let taken: Vec<&str> = run_the_line(&w, &worker)
        .await
        .iter()
        .map(|run| line.iter().find(|(_, r, _)| r == run).expect("ours").2)
        .collect();
    // A person whose turn begins goes behind the others — 가2 is behind 나2 and 다1. Trying 나1 again is no
    // new turn, so 나2 follows it at once.
    assert_eq!(taken, ["가1", "나1", "나2", "다1", "가2", "다2"]);
    let promised: Vec<(i64, &str)> = taken
        .iter()
        .enumerate()
        .map(|(nth, words)| (nth as i64, *words))
        .filter(|(_, words)| *words != "나1")
        .collect();
    assert_eq!(told, promised, "n were taken before the one told n");
}

/// The same with nothing written by hand: five calls of an agent on the team's login, and the worker itself.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn the_worker_keeps_to_the_numbers_it_gave() {
    let w = world().await;
    let agent = seed_agent(&w.su, w.workspace, "atlas", w.me.id).await;
    join(&w, w.channel, agent).await;
    for sql in [
        "UPDATE agent SET classification = 'team', classification_status = 'classified', \
                classification_source = 'team_registration', classified_at = now(), \
                registered_by_member_id = $3 WHERE member_id = $1 AND workspace_id = $2",
        "INSERT INTO agent_profile(agent_member_id, workspace_id, updated_by, paused) \
         VALUES($1,$2,$3,false)",
        "INSERT INTO agent_provider_pin(agent_member_id, workspace_id, kind, pinned_by, \
                                        model_provider, model_id) \
         VALUES($1,$2,'operator_env',$3,'openai-codex','a-model')",
    ] {
        sqlx::query(sql)
            .bind(agent)
            .bind(w.workspace)
            .bind(w.me.id)
            .execute(&w.su)
            .await
            .expect("an agent on the team's login");
    }
    let mut line = Vec::new();
    for (who, words) in [
        (&w.mate, "가1"),
        (&w.me, "나1"),
        (&w.me, "나2"),
        (&w.mate, "가2"),
        (&w.mate, "가3"),
    ] {
        let message = w
            .say(who, w.channel, None, &format!("@atlas {words}"))
            .await;
        line.push((who, run_of(&w, message).await, words));
    }
    let mut told = Vec::new();
    for (who, run, words) in &line {
        told.push((turns_ahead(&w, who, *run).await.expect("a number"), *words));
    }
    told.sort();
    w.drain().await;
    let taken: Vec<String> = sqlx::query_scalar(
        "SELECT right(m.body, 2) FROM agent_run r JOIN message m ON m.id = r.trigger_message_id \
          WHERE r.workspace_id = $1 AND r.agent_member_id = $2 AND r.started_at IS NOT NULL \
          ORDER BY r.started_at",
    )
    .bind(w.workspace)
    .bind(agent)
    .fetch_all(&w.su)
    .await
    .expect("the order of the starts");
    // 가2 came after 나2 and goes before it: whoever began first is the first to be behind the others.
    assert_eq!(taken, ["가1", "나1", "가2", "나2", "가3"]);
    let promised: Vec<(i64, &str)> = (0..).zip(taken.iter().map(String::as_str)).collect();
    assert_eq!(told, promised);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn what_is_ahead_is_counted_once() {
    let w = world().await;
    let ahead = call(&w, &w.mate, w.channel, "먼저 부탁한 일").await;
    let mine = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    for (state, assignments, count) in [
        ("waits", "status = 'pending'", 1),
        ("runs now", TAKEN, 1),
        ("its worker died", DIED, 1),
        (
            "waits to be tried again",
            "status = 'pending', lease_owner = NULL, lease_acquired_at = NULL, \
             lease_expires_at = NULL, available_at = now() + interval '1 minute'",
            0,
        ),
        ("may be tried again now", "available_at = now()", 1),
        ("is over", "status = 'done'", 0),
    ] {
        set_job(&w, ahead, assignments).await;
        assert_eq!(
            turns_ahead(&w, &w.me, mine).await,
            Some(count),
            "the one ahead {state}"
        );
    }
    // One runs and one waits before mine: two.
    let running = call(&w, &w.mate, w.channel, "도는 일").await;
    set_job(&w, running, TAKEN).await;
    set_job(&w, ahead, "status = 'pending'").await;
    assert_eq!(turns_ahead(&w, &w.me, mine).await, Some(2));
    // Mine waits to be tried again: it is in no line, and 0 would say it is next.
    set_job(&w, mine, "available_at = now() + interval '1 minute'").await;
    assert_eq!(turns_ahead(&w, &w.me, mine).await, None);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn my_second_is_told_at_once_that_it_goes_behind_a_newcomer() {
    let w = world().await;
    let worker = momo_worker_pool_with_max(2).await;
    let mut runs = Vec::new();
    for (who, words) in [(&w.me, "첫째"), (&w.me, "둘째"), (&w.mate, "다른 사람")] {
        let run = call(&w, who, w.channel, words).await;
        on_login(&w, run, who.id, "waiting").await;
        runs.push(run);
    }
    // My first will have been a turn on the login by the time my second could be taken, and the teammate's
    // none: the number says so before it happens, while my first is taken and has not begun, and once it
    // runs — when my second may not even be taken.
    for state in ["waits", "is taken", "runs"] {
        match state {
            "is taken" => set_job(&w, runs[0], TAKEN).await,
            "runs" => begin(&w, runs[0]).await,
            _ => {}
        }
        assert_eq!(
            turns_ahead(&w, &w.me, runs[1]).await,
            Some(2),
            "my first {state}"
        );
        assert_eq!(
            turns_ahead(&w, &w.mate, runs[2]).await,
            Some(1),
            "my first {state}"
        );
    }
    finish(&w, runs[0]).await;
    assert_eq!(run_the_line(&w, &worker).await, [runs[2], runs[1]]);
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_run_that_waits_for_my_turn_with_another_agent_has_no_place_in_line() {
    let w = world().await;
    let worker = momo_worker_pool_with_max(2).await;
    let atlas = seed_agent(&w.su, w.workspace, "atlas", w.me.id).await;
    join(&w, w.channel, atlas).await;
    let mut with_atlas = Vec::new();
    for words in ["이것 먼저", "다음은 이것"] {
        let message = w
            .say(&w.me, w.channel, None, &format!("@atlas {words}"))
            .await;
        with_atlas.push(run_of(&w, message).await);
    }
    let mine = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    let theirs = call(&w, &w.mate, w.channel, "예산표를 봐 줘").await;
    for run in [with_atlas[0], with_atlas[1], mine] {
        on_login(&w, run, w.me.id, "waiting").await;
    }
    on_login(&w, theirs, w.mate.id, "waiting").await;
    begin(&w, with_atlas[0]).await;
    // One turn at a time on the login. With atlas my next one follows the one that runs; when mine with
    // the other agent comes nobody can say, and it holds up nobody.
    assert_eq!(turns_ahead(&w, &w.me, with_atlas[1]).await, Some(1));
    assert_eq!(turns_ahead(&w, &w.me, mine).await, None);
    assert_eq!(turns_ahead(&w, &w.mate, theirs).await, Some(0));
    assert_eq!(take_next(&worker).await, Some(theirs));
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn only_a_run_that_waits_for_our_worker_is_added() {
    let w = world().await;
    let mine = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    set_job(&w, mine, TAKEN).await;
    let page = channel_read(&w, &w.me, w.channel, "?include=waiting").await;
    assert_eq!(
        listed(&page, mine)["turnsAhead"],
        json!(0),
        "taken, about to begin"
    );
    for (why, run, job) in [
        ("it has begun", "running", TAKEN),
        (
            "somebody else's to run",
            "queued",
            "method = 'gateway', status = 'pending', lease_owner = NULL, \
             lease_acquired_at = NULL, lease_expires_at = NULL",
        ),
        (
            "nobody will run it",
            "queued",
            "method = 'publish', status = 'done'",
        ),
    ] {
        set_run(&w, mine, run).await;
        set_job(&w, mine, job).await;
        let page = channel_read(&w, &w.me, w.channel, "?include=waiting").await;
        assert!(row(&page, mine).is_none(), "{why}: {page}");
        assert_eq!(turns_ahead(&w, &w.me, mine).await, None, "{why}");
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn every_agent_our_worker_runs_has_its_own_line() {
    let w = world().await;
    let atlas = seed_agent(&w.su, w.workspace, "atlas", w.me.id).await;
    join(&w, w.channel, atlas).await;
    call(&w, &w.mate, w.channel, "먼저 부탁한 일").await;
    let mine = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    let other = run_of(&w, w.say(&w.me, w.channel, None, "@atlas 이것도").await).await;
    let page = channel_read(&w, &w.me, w.channel, "?include=waiting").await;
    assert_eq!(listed(&page, mine)["turnsAhead"], json!(1), "{page}");
    assert_eq!(listed(&page, other)["turnsAhead"], json!(0), "{page}");
}

/// The line shows the words of the request (`triggerSummary`). When the message is deleted its run ends in the same
/// transaction, so the words go with it.
#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn a_deleted_request_leaves_the_line() {
    let w = world().await;
    let message = w
        .say(&w.me, w.channel, None, "@oort-helper 급여표 초안을 봐 줘")
        .await;
    let run = run_of(&w, message).await;
    let kept = call(&w, &w.me, w.channel, "회의록을 정리해 줘").await;
    for (deleted, seen) in [(false, true), (true, false)] {
        if deleted {
            w.delete(&w.me, message).await;
        }
        for who in [&w.me, &w.mate] {
            for page in [
                channel_read(&w, who, w.channel, "?state=active&include=waiting").await,
                workspace_read(&w, who, "?include=waiting&limit=100").await,
            ] {
                assert_eq!(row(&page, run).is_some(), seen, "{page}");
                assert_eq!(page.to_string().contains("급여표"), seen, "{page}");
                listed(&page, kept);
            }
        }
    }
}

#[tokio::test]
#[ignore = "needs an isolated PostgreSQL 18"]
async fn an_unknown_include_is_refused() {
    let w = world().await;
    for path in [
        format!("/channels/{}/agent-runs/progress?include=wating", w.channel),
        "/agent-runs?include=waiting,everything".to_string(),
    ] {
        let (status, body) = w.get(&w.me, &path).await;
        assert_eq!(status, 400, "{path}: {body}");
    }
}
