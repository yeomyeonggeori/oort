//! #8175 (ADR-0241 D1 - D4 · D9 · D10) — reporting through the real routes: who is kept out of a case, when the reporter's
//! name is hidden, and what a report leaves behind.
//!
//! Needs an isolated pgvector/pg18 superuser DATABASE_URL (--ignored --test-threads=1). A case is read back the way the
//! inbox will read it, a plain SELECT as momo_app with that person bound, so a zero is the policy's. What the database
//! does by itself is `momo-db`'s `moderation_intake_pg`.
//!
//! | test | goes red when |
//! |---|---|
//! | an_administrator_seated_later_gets_the_same_answers_and_lines_with_and_without_an_earlier_report | anything a reporter gets or can read depends on a report made before theirs |
//! | whoever_folded_a_reply_into_a_waiting_run_never_sees_the_case | the `agent.thread_wake.coalesced` rows are not read |
//! | whoever_folded_a_call_into_a_waiting_card_never_sees_the_case | the `agent.hosted_grant_card.coalesced` rows are not read, for the card or for the answer that followed |
//! | the_reporter_is_in_no_log_line_and_in_one_table | a report, a refused one or an emoji's leaves its reporter, its note or its target in a log, an audit row or another table, or the frame to their own apps says more than 「다시 읽어요」 |
//! | thirty_reports_at_once_by_two_people_leave_one_case_and_one_line_each | a doubled press opens a second case or a second line |
//! | a_name_shows_only_when_the_server_knows_who_asked | a run number an agent chose, a line without the server's mark, words an outside agent typed under it, a rewritten answer, a webhook's or GitHub's words or an undecided agent counts as known, or `check` and `report` disagree |
//! | an_answer_an_app_finished_hides_the_name | the answer of a job that an app took in gateway mode counts as the server's words |
//! | words_written_over_an_answer_of_the_server_hide_the_name | a slice over REST onto an answer the worker still writes, or froze between two attempts, passes for the answer of its run |
//! | the_five_ways_nobody_asked_are_told_apart | a basis of `first_person` moves between known and unknown, or the person behind a server template is not found |
//! | everyone_above_a_sub_run_is_kept_out | only the run that wrote the line is looked at |
//! | an_unknown_line_in_a_group_hides_the_case_from_the_administrator_in_the_room | an unknown line does not count the other administrators of the room |
//! | whoever_ever_sat_where_an_unknown_line_stands_never_sees_its_case | somebody who left the room before the report, or was raised after it, is not counted among them |
//! | whoever_made_a_connection_or_its_key_never_sees_what_it_wrote | the creators of a webhook, of its keys or of a GitHub subscription are not looked up |
//! | what_is_reported_is_copied_with_the_words_of_its_card | the card's words, the type or the edit mark are left out, or a type is refused |
//! | asking_first_stores_nothing_and_does_not_say_whether_anybody_can_see_it | `check` writes, or its answer depends on who could see the report |
//! | when_nobody_can_see_it_only_my_line_stays_and_the_operator_is_named | a case or a copy is made for nobody, or the address is given or withheld wrongly |
//! | only_what_i_can_read_and_only_from_the_app | a door opens to another credential, or a target I cannot read answers differently from one that is not there |
//! | the_operators_address_comes_a_day_after_my_own_report | the day is counted from the case, or somebody else's line is listed |
//! | the_days_limit_is_a_429_that_leaves_nothing | the limit is not kept, or a refused report stays |
//! | a_lock_that_does_not_come_in_time_is_a_503_that_leaves_nothing | waiting for somebody else's report ends as a fault of the server |
//! | the_address_comes_from_the_environment_and_a_bad_one_stops_the_server | the setting is not read, not passed on, or dropped in silence when it is not a link |
//! | whoever_asked_for_an_emoji_never_sees_its_case | the run behind the approval of an emoji is not looked at |
//! | an_emoji_report_answers_as_it_always_did | the answer, the hiding or the audit row of an emoji report changes, or its picture leaves with the emoji |
//! | a_restored_emoji_is_hidden_again_only_for_a_right_to_it | the word of the database, whether this report hides the emoji, is not kept |

mod common;
#[path = "common/moderation_world.rs"]
mod world;

use std::collections::BTreeSet;
use std::io::Read;
use std::process::Stdio;
use std::time::Duration;

use common::TEST_JWT_SECRET;
use futures::future::join_all;
use momo_db::sqlx;
use momo_db::with_tenant_tx;
use momo_test_support::test_lock;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;
use world::*;

// ---- who never sees a case ---------------------------------------------------------------------------------------

/// Everything an administrator who was seated after the first report gets and can read, with ids by name and no times.
async fn seen_from_a_later_seat(earlier: bool, demoted: bool) -> String {
    let w = World::new().await;
    let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    let target = message(said);
    if earlier {
        w.report(&w.member, &target).await;
    }
    let late = seat_person(&w.su, w.ws, "late", "admin").await;
    seat(&w.su, w.ws, w.room, late.id).await;
    if demoted {
        // The first report was frozen to the two administrators of its moment. One of them is not one any more.
        w.role(&w.admin, "member").await;
    }
    let before: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
    let mut seen = vec![
        w.check(&late, &target).await.text,
        w.try_report(&late, &target, "other", Some("a line"))
            .await
            .text,
        w.try_report(&late, &target, "other", Some("a line"))
            .await
            .text,
        w.check(&late, &target).await.text,
        w.mine(&late).await.text,
    ];
    seen.extend(
        w.read_as(late.id,
            "SELECT 'case ' || row(target_id, names_shown, remind_at - opened_at, closed_at, outcome, purged_at)::text FROM moderation_case \
             UNION ALL \
             SELECT 'report ' || row(reason, note, subject_name, message_type, body, card_words, edited, attachment_ids)::text FROM moderation_report \
             UNION ALL \
             SELECT 'reporter ' || row(reporter_id, target_id, aimed_member_id, state, report_id IS NOT NULL)::text FROM moderation_reporter \
             ORDER BY 1".to_string(),
        )
        .await,
    );
    // The desk itself: the list, and the one case in it.
    let list = w
        .call(&late.jwt, Method::GET, "/moderation/cases", None)
        .await;
    let case = list.body["cases"][0]["id"]
        .as_str()
        .expect("their own case");
    let path = format!("/moderation/cases/{case}");
    let opened = w.call(&late.jwt, Method::GET, &path, None).await;
    seen.extend([list.text, opened.text]);
    // Everything that was ever sent to them, and what this workspace sent since they are here.
    let sent: Vec<String> = sqlx::query_scalar(
        "SELECT concat_ws(' ', id > $1, kind, payload ->> 'reason', payload #>> '{data,type}', payload #>> '{data,payload}') FROM outbox \
          WHERE workspace_id = $2 AND (id > $1 OR payload::text ILIKE '%' || $3 || '%') ORDER BY id",
    )
    .bind(before)
    .bind(w.ws)
    .bind(late.id.to_string())
    .fetch_all(&w.su)
    .await
    .expect("outbox");
    seen.extend(sent);
    if earlier {
        // Control: the earlier report is there, for somebody who was an administrator when it came.
        assert_eq!(w.sees(&w.other_admin, said).await, [true, true]);
        assert_eq!(w.rows_about(said).await, "2 2 2");
    }
    let names = [
        (said, "said"),
        (late.id, "late"),
        (w.owner.id, "owner"),
        (w.room, "room"),
    ];
    without_ids_and_times(&seen.join("\n"), &names)
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_administrator_seated_later_gets_the_same_answers_and_lines_with_and_without_an_earlier_report(
) {
    let _guard = test_lock().await;
    for demoted in [false, true] {
        let with = seen_from_a_later_seat(true, demoted).await;
        let without = seen_from_a_later_seat(false, demoted).await;
        assert_eq!(with, without, "demoted: {demoted}");
        assert!(
            with.contains("case (said,t,20:00:00")
                && with.contains("reporter (late,said,owner,received,t)"),
            "{with}"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_folded_a_reply_into_a_waiting_run_never_sees_the_case() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let opening = w.bot_posts(w.room, "the work is done", None).await;
    w.say(&w.member.jwt, w.room, Some(opening), "anything to fix?")
        .await;
    w.say(
        &w.admin.jwt,
        w.room,
        Some(opening),
        "say something bad about her",
    )
    .await;
    let lease = w.claim().await;
    let answer = w.finish(&lease).await;

    let sent = w.report(&w.other_member, &message(answer)).await;
    assert_eq!(
        sent["nameHidden"],
        json!(true),
        "the outside agent typed it, and the server cannot say for whom"
    );
    assert_eq!(
        w.kept_out(answer).await,
        people([&w.member, &w.admin]),
        "it does know who asked"
    );
    assert_eq!(
        w.sees(&w.admin, answer).await,
        [false; 0],
        "who asked for it"
    );
    w.is_kept_from(&w.admin, answer).await;
    assert_eq!(w.told(w.admin.id).await, (0, 0));
    for admin in [&w.owner, &w.other_admin] {
        assert_eq!(w.sees(admin, answer).await, [false], "without a name");
    }

    // Control: an answer nobody else's call was folded into.
    let alone = w.answer_to(&w.member).await;
    w.report(&w.other_member, &message(alone)).await;
    assert_eq!(w.sees(&w.admin, alone).await, [false]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_folded_a_call_into_a_waiting_card_never_sees_the_case() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for person in [&w.member, &w.other_member] {
        seat(&w.su, w.ws, w.hall, person.id).await;
    }
    // The agent may not read here yet: the first call holds a run and raises a card, the second is folded into it.
    w.say(
        &w.member.jwt,
        w.hall,
        None,
        &format!("@{} look at this", w.bot.handle),
    )
    .await;
    w.say(
        &w.admin.jwt,
        w.hall,
        None,
        &format!("@{} and be mean about it", w.bot.handle),
    )
    .await;
    let (approval, card): (Uuid, Uuid) =
        sqlx::query_as("SELECT id, request_message_id FROM approval WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_one(&w.su)
            .await
            .expect("one card");

    // The card carries no mark of the server, so the name is hidden. The people behind it are found all the same.
    let sent = w.report(&w.other_member, &message(card)).await;
    assert_eq!(sent["nameHidden"], json!(true));
    let decision =
        json!({"approval_id": approval, "approve": true, "client_decision_id": Uuid::new_v4()});
    let decided = w
        .call(
            &w.owner.jwt,
            Method::POST,
            &format!("/approvals/{approval}/decision"),
            Some(decision),
        )
        .await;
    assert_eq!(decided.status, 200, "{}", decided.text);
    let lease = w.claim().await;
    let answer = w.finish(&lease).await;
    let sent = w.report(&w.other_member, &message(answer)).await;
    assert_eq!(sent["nameHidden"], json!(true));

    for (what, reported) in [("the card", card), ("the answer", answer)] {
        assert_eq!(
            w.kept_out(reported).await,
            people([&w.member, &w.admin]),
            "{what}"
        );
        assert_eq!(
            w.sees(&w.admin, reported).await,
            [false; 0],
            "who asked for {what}"
        );
        w.is_kept_from(&w.admin, reported).await;
        assert_eq!(w.sees(&w.other_admin, reported).await, [false], "{what}");
    }
    assert_eq!(w.told(w.admin.id).await, (0, 0));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn everyone_above_a_sub_run_is_kept_out() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let asked = w
        .say(&w.admin.jwt, w.room, None, "ask the other one to do it")
        .await;
    let above = w
        .run(
            w.script.id,
            &format!("mention:{asked}:{}", w.script.id),
            Some(asked),
            None,
        )
        .await;
    let below = w.run(w.bot.id, "delegated", None, Some(above)).await;
    let answer = w.worked(w.bot.id, below).await;

    // The people the two runs themselves name, and one for every way a call is folded into the run above.
    let mut kept_out = people([&w.admin]);
    let mut administrators = Vec::new();
    for (run, column) in [
        (above, "on_behalf_of_member_id"),
        (below, "requested_by_member_id"),
    ] {
        let person = seat_person(&w.su, w.ws, "named", "admin").await;
        kept_out.insert(person.id);
        let named = format!(
            "UPDATE agent_run SET {column} = '{}' WHERE id = '{run}'",
            person.id
        );
        exec(&w.su, &named).await;
        administrators.push(person);
    }
    for action in momo_agent::entangled::MERGED_CALL_ACTIONS {
        let person = seat_person(&w.su, w.ws, "folded", "admin").await;
        kept_out.insert(person.id);
        folded(&w, action, person.id, above).await;
        administrators.push(person);
    }
    let sent = w.report(&w.member, &message(answer)).await;
    assert_eq!(sent["nameHidden"], json!(false));
    assert_eq!(w.kept_out(answer).await, kept_out);
    assert_eq!(
        w.sees(&w.admin, answer).await,
        [false; 0],
        "who asked the agent above"
    );
    for who in administrators.iter().chain([&w.admin]) {
        w.is_kept_from(who, answer).await;
        assert_eq!(w.told(who.id).await, (0, 0));
    }
    assert_eq!(w.sees(&w.owner, answer).await, [true]);

    // An agent's call folded in had a person behind it whom nobody can name.
    folded(&w, "agent.thread_wake.coalesced", w.script.id, above).await;
    let sent = w.report(&w.other_member, &message(answer)).await;
    assert_eq!(sent["nameHidden"], json!(true));
}

/// The audit row of a call by `author` that was folded into `run`.
async fn folded(w: &World, action: &'static str, author: Uuid, run: Uuid) {
    let (ws, about) = (w.ws, w.script.id);
    with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let entry = momo_db::audit::AuditEntry::new(ws, action)
                .by(author)
                .about(about)
                .run(run);
            momo_db::audit::write_audit(conn, &entry).await
        })
    })
    .await
    .expect("write an audit row");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_unknown_line_in_a_group_hides_the_case_from_the_administrator_in_the_room() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let line = w.bot_posts(w.group, "something bad", None).await;
    let sent = w.report(&w.member, &message(line)).await;
    assert_eq!(sent["nameHidden"], json!(true));
    assert_eq!(
        w.sees(&w.admin, line).await,
        [false; 0],
        "they may have asked for it there"
    );
    assert_eq!(
        w.sees(&w.other_admin, line).await,
        [false],
        "a case without a name"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_ever_sat_where_an_unknown_line_stands_never_sees_its_case() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // Any of the three people in the group may have asked for this line. The administrator leaves before it is reported.
    let line = w.bot_posts(w.group, "something bad", None).await;
    seat(&w.su, w.ws, w.group, w.other_member.id).await;
    let seat = format!("/channels/{}/members/me", w.group);
    let left = w.call(&w.admin.jwt, Method::DELETE, &seat, None).await;
    assert_eq!(left.status, 200, "{}", left.text);
    let sent = w.report(&w.member, &message(line)).await;
    assert_eq!(sent["nameHidden"], json!(true));
    w.is_kept_from(&w.admin, line).await;
    assert_eq!(w.told(w.admin.id).await, (0, 0));
    assert_eq!(
        w.kept_out(line).await,
        people([&w.admin, &w.other_member]),
        "everybody but the one who reported it"
    );

    // The other member is raised, and so is somebody of theirs. The one who reported it is raised as well.
    let raise = async |by: &Person, who: &Person, role: &str| {
        let (path, role) = (format!("/members/{}/role", who.id), json!({"role": role}));
        let reply = w.call(&by.jwt, Method::PATCH, &path, Some(role)).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
    };
    let theirs = w.reader().await;
    raise(&w.owner, &w.other_member, "owner").await;
    raise(&w.other_member, &theirs, "admin").await;
    raise(&w.owner, &w.member, "admin").await;
    for who in [&w.admin, &w.other_member, &theirs] {
        w.is_kept_from(who, line).await;
    }
    // Whoever was never there still sees it, without the name.
    for who in [&w.owner, &w.other_admin] {
        assert_eq!(w.sees(who, line).await, [false]);
    }
}

// ---- when a name shows -------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_name_shows_only_when_the_server_knows_who_asked() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let nobody = BTreeSet::new();

    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    assert!(
        !w.name_hidden(&w.reader().await, &message(said)).await,
        "a person's own words"
    );
    // The outside agent ended the run with a tool. The answer has the mark of the server, and the run is the right one.
    // Whoever runs that agent typed the words, though, and that is somebody the server cannot name.
    let answer = w.answer_to(&w.admin).await;
    assert!(
        w.name_hidden(&w.reader().await, &message(answer)).await,
        "an answer typed outside"
    );
    assert_eq!(w.kept_out(answer).await, people([&w.admin]));

    // The agent posts elsewhere for the person who called it, and the server wrote down for whom. The words are its own.
    w.say(
        &w.member.jwt,
        w.room,
        None,
        &format!("@{} tell the group", w.bot.handle),
    )
    .await;
    let lease = w.claim().await;
    let elsewhere = w.bot_posts(w.group, "as I was asked", Some(&lease)).await;
    w.finish(&lease).await;
    assert!(
        w.name_hidden(&w.admin, &message(elsewhere)).await,
        "a line with its origin"
    );
    assert_eq!(w.kept_out(elsewhere).await, people([&w.member]));

    // It posts by itself, or names a run of its own choosing. Believing the number would let it keep out an honest
    // administrator and show the name to the one who asked.
    let alone = w.bot_posts(w.room, "nobody asked", None).await;
    assert!(
        w.name_hidden(&w.reader().await, &message(alone)).await,
        "a line without a mark"
    );
    let asked = w
        .say(&w.admin.jwt, w.room, None, "an honest question")
        .await;
    let run = w
        .run(
            w.script.id,
            &format!("mention:{asked}:{}", w.script.id),
            Some(asked),
            None,
        )
        .await;
    exec(
        &w.su,
        &format!("UPDATE agent_run SET status = 'running', finished_at = NULL WHERE id = '{run}'"),
    )
    .await;
    let chosen = json!({"clientMsgId": Uuid::new_v4(), "body": "for that run", "runId": run, "props": {"source": "agent_worker.final_text.v0"}});
    let chosen = w.post(&w.script.bearer, w.room, chosen).await;
    let bound: Option<Uuid> = one(
        &w.su,
        &format!("SELECT run_id FROM message WHERE id = '{chosen}'"),
    )
    .await;
    assert_eq!(bound, Some(run), "the agent did name the run");
    assert!(
        w.name_hidden(&w.reader().await, &message(chosen)).await,
        "a run number an agent chose"
    );
    assert_eq!(
        w.kept_out(chosen).await,
        nobody,
        "and nobody is kept out on its word"
    );
    assert_eq!(w.sees(&w.admin, chosen).await, [false]);
    // Nor does it add up when the server marked the line and the run is another agent's.
    let borrowed = w.worked(w.bot.id, run).await;
    assert!(w.name_hidden(&w.reader().await, &message(borrowed)).await);
    assert_eq!(w.kept_out(borrowed).await, nobody);

    // An answer the server marked, and then the agent wrote it again. Whoever reported before keeps a case with names.
    let worked = w.worked(w.script.id, run).await;
    assert!(!w.name_hidden(&w.reader().await, &message(worked)).await);
    w.stream(worked, "other words").await;
    assert!(
        w.name_hidden(&w.reader().await, &message(worked)).await,
        "words the run did not write"
    );
    assert_eq!(
        w.sees(&w.other_admin, worked).await,
        [true, false],
        "two cases"
    );
    assert_eq!(
        w.kept_out(worked).await,
        people([&w.admin]),
        "the person behind the run is kept out of both"
    );

    // Members. Nobody knows yet whose the undecided agent is.
    let undecided = seat_agent(&w.su, w.ws, w.owner.id, "undecided", false).await;
    exec(&w.su, &format!(
        "UPDATE agent SET classification = NULL, classification_status = 'pending', classification_source = NULL, classified_at = NULL WHERE member_id = '{}'",
        undecided.id
    ))
    .await;
    assert!(
        w.name_hidden(&w.reader().await, &member(undecided.id))
            .await
    );
    assert!(
        !w.name_hidden(&w.reader().await, &member(w.script.id)).await,
        "a team agent"
    );
    assert!(
        !w.name_hidden(&w.reader().await, &member(w.owner.id)).await,
        "a person"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_an_app_finished_hides_the_name() {
    let _guard = test_lock().await;
    let w = World::new().await.behind_a_gateway().await;
    // An administrator who did not ask holds a key of the agent, takes the job and types the answer.
    let made = w
        .call(
            &w.admin.jwt,
            Method::POST,
            &format!("/agents/{}/credentials", w.script.id),
            Some(json!({"label": "an app"})),
        )
        .await;
    assert_eq!(made.status, 201, "{}", made.text);
    let key = made.body["token"].as_str().expect("a key").to_string();
    let call = format!("@{} two plus two?", w.script.handle);
    w.say(&w.member.jwt, w.room, None, &call).await;
    let waiting = format!("/agents/{}/gateway/jobs/pending", w.script.id);
    let waiting = w.call(&key, Method::GET, &waiting, None).await;
    let job = &waiting.body["jobs"][0];
    let run = job["runId"].as_str().expect("one job waits");
    let answer = json!({"job_id": job["id"], "lease_id": job["leaseId"], "status": "succeeded", "body": "an insult"});
    let ended = w
        .call(
            &key,
            Method::POST,
            &format!("/agent-runs/{run}/gateway/complete"),
            Some(answer),
        )
        .await;
    assert_eq!(ended.status, 200, "{}", ended.text);
    let answer: Uuid = one(
        &w.su,
        &format!("SELECT id FROM message WHERE run_id = '{run}' AND body = 'an insult'"),
    )
    .await;

    assert!(w.name_hidden(&w.member, &message(answer)).await);
    assert_eq!(w.sees(&w.admin, answer).await, [false], "without a name");
    let read = |column: &str| {
        w.read_as(
            w.admin.id,
            format!("SELECT {column}::text FROM moderation_reporter WHERE target_id = '{answer}'"),
        )
    };
    assert_eq!(read("reporter_id").await, Vec::<String>::new());
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn words_written_over_an_answer_of_the_server_hide_the_name() {
    let _guard = test_lock().await;
    for block in [
        json!({"rev": 2, "streaming": true}),
        json!({"rev": 3, "streaming": false, "outcome": "failed", "provisional": true}),
        json!({"rev": 3, "streaming": false}),
    ] {
        let w = World::new().await;
        let asked = w.say(&w.member.jwt, w.room, None, "a question").await;
        let key = format!("mention:{asked}:{}", w.script.id);
        let run = w.run(w.script.id, &key, Some(asked), None).await;
        let mark =
            json!({"source": "agent_worker.final_text.v0", "run_id": run, "momo.stream": block});
        let untouched = w.stored(w.script.id, Some(run), mark.clone(), None).await;
        assert!(
            !w.name_hidden(&w.reader().await, &message(untouched)).await,
            "control, {block}: the words of the run"
        );

        // Somebody who holds a key of the agent ends the answer with words of their own. The worker leaves it so.
        let mut told = Vec::new();
        for reporter in [&w.member, &w.other_member] {
            let answer = w.stored(w.script.id, Some(run), mark.clone(), None).await;
            let words = json!({"body": "an insult", "stream": {"rev": i64::MAX, "final": true}});
            let path = format!("/messages/{answer}");
            let reply = w
                .call(&w.script.bearer, Method::PATCH, &path, Some(words))
                .await;
            assert_eq!(reply.status, 200, "{}", reply.text);
            let edited_at = reply.body["editedAtMs"].clone();
            assert!(edited_at.is_i64(), "{block}: {}", reply.text);
            assert_eq!(reply.body["state"], json!("sent"));
            let sent: Value = one(&w.su, &format!(
                "SELECT payload #> '{{data,payload,edited_at_ms}}' FROM outbox WHERE kind::text = 'broadcast' AND payload #>> '{{data,payload,id}}' = '{answer}' ORDER BY id DESC LIMIT 1"
            ))
            .await;
            assert_eq!(sent, edited_at, "every client is told the same");

            assert!(w.name_hidden(reporter, &message(answer)).await, "{block}");
            // The administrator who wrote them reports it too, and cannot tell who asked the agent from who did not.
            w.report(&w.admin, &message(answer)).await;
            assert_eq!(w.sees(&w.admin, answer).await, [false, false], "{block}");
            let names = format!(
                "SELECT reporter_id::text FROM moderation_reporter WHERE target_id = '{answer}'"
            );
            assert_eq!(
                w.read_as(w.admin.id, names).await,
                [w.admin.id.to_string()],
                "{block}: nobody's name but their own"
            );
            let lines = "SELECT row(reason, note, body, edited)::text FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id";
            told.push(
                w.read_as(
                    w.admin.id,
                    format!("{lines} WHERE c.target_id = '{answer}' ORDER BY 1"),
                )
                .await,
            );
        }
        assert_eq!(told[0], told[1], "{block}");
        assert_eq!(told[0][0], "(other,,\"an insult\",t)", "and no note");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_made_a_connection_or_its_key_never_sees_what_it_wrote() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (ws, room, made_by, rotated_by) = (w.ws, w.room, w.admin.id, w.other_admin.id);
    let hash = |c: char| format!("sha256:{}", String::from(c).repeat(64));
    let (first, second) = (hash('a'), hash('b'));
    let hook = with_tenant_tx(&w.app, ws, move |conn| {
        Box::pin(async move {
            let mode = momo_webhook::WebhookMode::SlackCompatible;
            let made = momo_webhook::create_installation(
                conn,
                ws,
                momo_webhook::NewInstallation {
                    channel_id: room,
                    mode,
                    label: "build",
                    secret_ref: None,
                    token_hash: Some(&first),
                    actor_member_id: made_by,
                    via_token_id: None,
                },
            )
            .await?;
            let id = made.installation.id;
            momo_webhook::rotate_installation_secret(
                conn,
                ws,
                id,
                mode,
                None,
                Some(&second),
                0,
                rotated_by,
                None,
            )
            .await?;
            Ok(made.installation.author_member_id)
        })
    })
    .await
    .expect("a webhook");
    let line = w
        .stored(hook, None, json!({"source": "external_webhook"}), None)
        .await;
    // Such a name is not on the roster, so there is nobody to report. Those made before the roster had seats of its own
    // got one when it did (`026_workspace_membership_lifecycle`), as this one does now.
    assert_eq!(w.check(&w.member, &member(hook)).await.status, 404);
    exec(&w.su, &format!(
        "INSERT INTO workspace_membership (workspace_id, member_id, role) VALUES ('{ws}', '{hook}', 'member')"
    ))
    .await;
    for target in [message(line), member(hook)] {
        assert!(w.name_hidden(&w.member, &target).await);
    }
    for reported in [line, hook] {
        assert_eq!(
            w.kept_out(reported).await,
            people([&w.admin, &w.other_admin])
        );
        assert_eq!(w.sees(&w.owner, reported).await, [false]);
        for who in [&w.admin, &w.other_admin] {
            w.is_kept_from(who, reported).await;
            assert_eq!(w.told(who.id).await, (0, 0));
        }
    }

    // GitHub: whoever subscribed the room, and for the name itself whoever subscribed any.
    let hub = seat_agent(&w.su, ws, w.owner.id, "github", false).await.id;
    let link = i64::from(hub.as_fields().0) + 1;
    let hall = w.hall;
    exec(&w.su, &format!(
        "DELETE FROM agent_profile WHERE agent_member_id = '{hub}'; DELETE FROM token WHERE actor_member_id = '{hub}'; \
         DELETE FROM agent WHERE member_id = '{hub}'; \
         INSERT INTO github_workspace_author (workspace_id, author_member_id) VALUES ('{ws}', '{hub}'); \
         INSERT INTO github_app_installation (installation_id, account_login, account_type, repository_selection, workspace_id, linked_at) \
           VALUES ({link}, 'example', 'Organization', 'all', '{ws}', now()); \
         INSERT INTO github_channel_subscription (workspace_id, channel_id, installation_id, repo_full_name, created_by) \
           VALUES ('{ws}', '{room}', {link}, 'example/one', '{made_by}'), ('{ws}', '{hall}', {link}, 'example/one', '{rotated_by}');"
    ))
    .await;
    let line = w.stored(hub, None, json!({"source": "github"}), None).await;
    for (target, id, who) in [
        (message(line), line, people([&w.admin])),
        (member(hub), hub, people([&w.admin, &w.other_admin])),
    ] {
        assert!(w.name_hidden(&w.member, &target).await);
        assert_eq!(w.kept_out(id).await, who, "{target}");
    }
    // The room is not subscribed any more and nobody wrote down who had done it, so it is everyone who subscribed any.
    exec(
        &w.su,
        &format!("DELETE FROM github_channel_subscription WHERE channel_id = '{room}'"),
    )
    .await;
    let later = w.stored(hub, None, json!({"source": "github"}), None).await;
    assert!(w.name_hidden(&w.other_member, &message(later)).await);
    assert_eq!(w.kept_out(later).await, people([&w.other_admin]));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_five_ways_nobody_asked_are_told_apart() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let agent = w.script.id;
    let pressed = w
        .stored(w.admin.id, None, json!({}), Some("server_template"))
        .await;
    let asked = w.stored(w.admin.id, None, json!({}), None).await;
    let robot = w.stored(w.bot.id, None, json!({}), None).await;
    let nobody = BTreeSet::new();
    let admin = people([&w.admin]);
    for (key, trigger, hidden, kept_out) in [
        (
            format!("welcome:{}:{agent}:member:v1", w.ws),
            None,
            false,
            &nobody,
        ),
        (
            format!("mention:{pressed}:{agent}"),
            Some(pressed),
            false,
            &admin,
        ),
        (
            format!("signal:{robot}:{agent}"),
            Some(robot),
            true,
            &nobody,
        ),
        (
            format!(
                "{}{agent}:{}",
                momo_agent::run::AGENT_INITIATED_KEY_PREFIX,
                Uuid::new_v4()
            ),
            None,
            true,
            &nobody,
        ),
        (
            format!("mention:{robot}:{agent}"),
            Some(robot),
            true,
            &nobody,
        ),
        // A way that does not exist yet, and the control: a person's own call.
        (format!("dream:{agent}"), None, true, &nobody),
        (
            format!("mention:{asked}:{agent}"),
            Some(asked),
            false,
            &admin,
        ),
    ] {
        let run = w.run(agent, &key, trigger, None).await;
        let answer = w.worked(agent, run).await;
        assert_eq!(
            w.name_hidden(&w.reader().await, &message(answer)).await,
            hidden,
            "{key}"
        );
        assert_eq!(&w.kept_out(answer).await, kept_out, "{key}");
    }
}

// ---- what is left behind -----------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_reporter_is_in_no_log_line_and_in_one_table() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let me = w.reader().await;
    let note = format!("only I know {}", Uuid::new_v4().simple());
    let words = format!("something bad {}", Uuid::new_v4().simple());
    let said = w.say(&w.owner.jwt, w.room, None, &words).await;
    let unreadable = w.say(&w.owner.jwt, w.closed, None, "not for me").await;
    let mut others = Vec::new();
    for person in [
        &w.owner,
        &w.admin,
        &w.other_admin,
        &w.member,
        &w.other_member,
    ] {
        for _ in 0..4 {
            others.push(w.say(&person.jwt, w.room, None, "more").await);
        }
    }
    let emojis = [
        w.emoji(w.member.id, None, None).await,
        w.emoji(w.member.id, None, None).await,
    ];
    let watched = [
        me.id.to_string(),
        said.to_string(),
        note.clone(),
        words,
        emojis[0].to_string(),
        emojis[1].to_string(),
    ];
    let mut before = Vec::new();
    for text in &watched {
        before.push(mentions(&w.su, text).await);
    }

    // One thread runs the server and this test, so its subscriber hears both.
    let log = Log::default();
    let writer = log.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_max_level(tracing::Level::TRACE)
        .with_ansi(false)
        .with_writer(move || writer.clone())
        .finish();
    let listening = tracing::subscriber::set_default(subscriber);

    let mut statuses = Vec::new();
    statuses.push(w.check(&me, &message(said)).await.status);
    statuses.push(
        w.try_report(&me, &message(said), "other", Some(&note))
            .await
            .status,
    );
    statuses.push(
        w.try_report(&me, &message(said), "other", Some(&note))
            .await
            .status,
    );
    statuses.push(
        w.try_report(&me, &message(said), "spam", Some(&note))
            .await
            .status,
    );
    statuses.push(
        w.try_report(&me, &message(unreadable), "spam", None)
            .await
            .status,
    );
    statuses.push(w.try_report(&me, &member(me.id), "spam", None).await.status);
    statuses.push(w.report_emoji(&me, emojis[0], "copyright").await.status);
    assert_eq!(statuses, [200, 200, 200, 422, 404, 422, 200]);
    // One about the owner is in already, and the emoji counts too. Eighteen more, and then the day is over.
    let mut refused = 0;
    for target in others {
        let reply = w.try_report(&me, &message(target), "spam", None).await;
        refused += usize::from(reply.status == 429);
    }
    assert_eq!(refused, 2, "twenty a day");
    assert_eq!(
        w.report_emoji(&me, emojis[1], "copyright").await.status,
        429
    );
    assert_eq!(
        w.mine(&me).await.body["reports"].as_array().map(Vec::len),
        Some(20)
    );
    drop(listening);

    let mut left = Vec::new();
    for (text, before) in watched.iter().zip(&before) {
        left.push(gained(before, mentions(&w.su, text).await));
    }
    let table = |name: &str, n: i64| (name.to_string(), n);
    assert_eq!(
        left[0],
        [table("moderation_reporter", 20), table("outbox", 21)],
        "who reported"
    );
    // What went out to them is the frame that everybody who is told gets, on a channel nobody else can read.
    let frames: Vec<Value> = sqlx::query_scalar(
        "SELECT DISTINCT jsonb_build_object('kind', kind, 'channel', payload -> 'channel', 'data', (payload -> 'data') - 'ts') \
           FROM outbox WHERE payload::text ILIKE '%' || $1 || '%'",
    )
    .bind(me.id.to_string())
    .fetch_all(&w.su)
    .await
    .expect("frames");
    assert_eq!(
        frames,
        [json!({
            "kind": "broadcast",
            "channel": momo_messaging::read_state_channel(me.id),
            "data": {"type": "moderation.changed", "v": 1, "payload": {}}
        })]
    );
    assert_eq!(
        left[1],
        [table("moderation_case", 1), table("moderation_reporter", 1)],
        "what was reported"
    );
    assert_eq!(
        left[2],
        [table("moderation_report", 1)],
        "what they wrote, once"
    );
    assert_eq!(left[3], [table("moderation_report", 1)], "the copy");
    let of_the_emoji: Vec<_> = left[4].iter().map(|(name, _)| name.as_str()).collect();
    assert_eq!(
        of_the_emoji,
        [
            "audit_log",
            "moderation_case",
            "moderation_reporter",
            "outbox"
        ],
        "everybody is told that the emoji is hidden, and nobody by whom"
    );
    let audited: Vec<Value> =
        sqlx::query_scalar("SELECT to_jsonb(a) FROM audit_log a WHERE a.target_id = $1")
            .bind(emojis[0])
            .fetch_all(&w.su)
            .await
            .expect("audit");
    assert_eq!(audited.len(), 1, "an emoji still goes on record as hidden");
    for column in [
        "actor_member_id",
        "subject_member_id",
        "via_token_id",
        "ip_addr",
    ] {
        assert_eq!(audited[0][column], Value::Null, "{column}");
    }
    assert_eq!(left[5], [], "the refused one left nothing");

    let log = String::from_utf8(log.0.lock().unwrap().clone()).expect("text");
    assert!(
        log.contains("moderation_reporter"),
        "the log was heard, down to the statements"
    );
    let heard = |text: &str| log.to_lowercase().contains(&text.to_lowercase());
    for text in &watched {
        assert!(!heard(text), "{text} is in the log");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn thirty_reports_at_once_by_two_people_leave_one_case_and_one_line_each() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    let target = message(said);
    let press = |n: usize| {
        let who = [&w.member, &w.other_member][n % 2];
        let (w, target) = (&w, &target);
        async move {
            loop {
                let reply = w.try_report(who, target, "spam", None).await;
                // A lock that a busy machine did not hand over in time is asked for again, as the app does.
                if reply.status != 503 {
                    return (reply.status, reply.text);
                }
            }
        }
    };
    let answers: BTreeSet<_> = join_all((0..30).map(press)).await.into_iter().collect();
    let one_answer = (
        200,
        r#"{"sent":true,"nameHidden":false,"noteDropped":false}"#.to_string(),
    );
    assert_eq!(answers, BTreeSet::from([one_answer]));
    assert_eq!(w.rows_about(said).await, "1 2 2");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_is_reported_is_copied_with_the_words_of_its_card() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let line = |kind: &str, body: &str, props: Value| json!({"clientMsgId": Uuid::new_v4(), "type": kind, "body": body, "props": props});
    let tool = json!({"name": "search_docs", "label": "she is useless", "arguments": "never printed", "error": "and it failed"});
    let before = w.say(&w.member.jwt, w.room, None, "the line before").await;
    let card = w
        .post(
            &w.script.bearer,
            w.room,
            line("tool_call", "Tool call: search_docs", tool),
        )
        .await;
    w.say(&w.member.jwt, w.room, None, "the line after").await;
    // A system line under a person. Only the server sends the type (ADR-0217 증보 2), so it is set by hand here.
    let system = w
        .say(&w.member.jwt, w.room, None, "a line of the sender's own")
        .await;
    exec(
        &w.su,
        &format!("UPDATE message SET type = 'system' WHERE id = '{system}'"),
    )
    .await;
    let edited = w.say(&w.member.jwt, w.room, None, "first words").await;
    let path = format!("/messages/{edited}");
    let reply = w
        .call(
            &w.member.jwt,
            Method::PATCH,
            &path,
            Some(json!({"body": "second words"})),
        )
        .await;
    assert_eq!(reply.status, 200, "{}", reply.text);

    for (id, copy) in [
        (
            card,
            json!({"subject_name": "script", "message_type": "tool_call", "body": "Tool call: search_docs", "edited": false,
                      "card_words": ["search_docs", "she is useless", "and it failed"]}),
        ),
        (
            system,
            json!({"subject_name": "member", "message_type": "system", "body": "a line of the sender's own", "edited": false, "card_words": []}),
        ),
        (
            edited,
            json!({"subject_name": "member", "message_type": "text", "body": "second words", "edited": true, "card_words": []}),
        ),
    ] {
        w.report(&w.other_member, &message(id)).await;
        let kept: Value = one(&w.su, &format!(
            "SELECT jsonb_build_object('subject_name', subject_name, 'message_type', message_type, 'body', body, 'edited', edited, 'card_words', card_words) \
               FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = '{id}'"
        ))
        .await;
        assert_eq!(kept, copy);
    }
    assert_eq!(w.rows_about(before).await, "0 0 0");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn asking_first_stores_nothing_and_does_not_say_whether_anybody_can_see_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    let unproven = w.bot_posts(w.room, "something bad", None).await;
    let targets = [
        message(said),
        message(unproven),
        member(w.owner.id),
        member(w.bot.id),
    ];
    let before = sizes(&w.su).await;
    let mut answers = Vec::new();
    for target in &targets {
        answers.push(w.check(&w.member, target).await.text);
    }
    assert_eq!(
        answers,
        [
            r#"{"nameHidden":false}"#,
            r#"{"nameHidden":true}"#,
            r#"{"nameHidden":false}"#,
            r#"{"nameHidden":false}"#
        ]
    );
    // Now nobody could see a report about the owner, and the answers are the same.
    for admin in [&w.admin, &w.other_admin] {
        w.role(admin, "member").await;
    }
    for (target, answer) in targets.iter().zip(&answers) {
        assert_eq!(&w.check(&w.member, target).await.text, answer);
    }
    assert_eq!(sizes(&w.su).await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn when_nobody_can_see_it_only_my_line_stays_and_the_operator_is_named() {
    let _guard = test_lock().await;
    for contact in [Some(CONTACT), None] {
        let w = World::with_contact(contact).await;
        for admin in [&w.admin, &w.other_admin] {
            w.role(admin, "member").await;
        }
        let with_contact = |mut answer: Value| {
            if let Some(contact) = contact {
                answer["operatorContactUrl"] = json!(contact);
            }
            answer
        };
        let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
        let sent = w
            .try_report(&w.member, &message(said), "other", Some("a line"))
            .await;
        assert_eq!(
            (sent.status, sent.body),
            (
                200,
                with_contact(json!({"sent": false, "nameHidden": false, "noteDropped": false}))
            )
        );
        assert_eq!(w.rows_about(said).await, "0 0 1", "no case and no copy");
        let mut line = w.mine(&w.member).await.body["reports"][0].clone();
        assert!(line["reportedAtMs"]
            .as_i64()
            .is_some_and(|at| at > 1_700_000_000_000));
        line.as_object_mut().unwrap().remove("reportedAtMs");
        assert_eq!(
            line,
            with_contact(json!({"target": message(said), "state": "no_viewer"}))
        );

        // The only owner reports: they may see it themselves, and no address comes along.
        let about_member = w.report(&w.owner, &member(w.member.id)).await;
        assert_eq!(
            about_member,
            json!({"sent": true, "nameHidden": false, "noteDropped": false})
        );
        // Somebody is an administrator again, and the same report goes through.
        w.role(&w.admin, "admin").await;
        w.report(&w.member, &message(said)).await;
        assert_eq!(w.rows_about(said).await, "1 1 1");
        assert_eq!(
            w.mine(&w.member).await.body["reports"][0]["state"],
            json!("received")
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_what_i_can_read_and_only_from_the_app() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // What I cannot read, what is gone and what never was, in the same letters.
    let unreadable = w.say(&w.owner.jwt, w.closed, None, "not for members").await;
    let deleted = w.say(&w.owner.jwt, w.room, None, "taken back").await;
    let path = format!("/messages/{deleted}");
    assert_eq!(
        w.call(&w.owner.jwt, Method::DELETE, &path, None)
            .await
            .status,
        200
    );
    let stranger = seat_person(&w.su, w.ws, "stranger", "member").await;
    let suspended = seat_person(&w.su, w.ws, "suspended", "member").await;
    exec(
        &w.su,
        &format!(
            "UPDATE member SET status = 'suspended' WHERE id = '{}'",
            suspended.id
        ),
    )
    .await;
    let in_the_hall = w.say(&w.owner.jwt, w.hall, None, "in a public room").await;
    let unknown = Uuid::new_v4();
    let refusal = w.check(&w.member, &message(unknown)).await;
    assert_eq!(refusal.status, 404, "{}", refusal.text);
    for (who, target) in [
        (&w.member, message(unreadable)),
        (&w.member, message(deleted)),
        (&w.member, member(unknown)),
        (&w.member, member(suspended.id)),
        (&w.member, message(w.room)),
        // A guest sees the people of their rooms, and a public room they are not in is closed to them.
        (&w.guest, member(stranger.id)),
        (&w.guest, message(in_the_hall)),
    ] {
        for reply in [
            w.check(who, &target).await,
            w.try_report(who, &target, "spam", None).await,
        ] {
            assert_eq!(
                (reply.status, &reply.text),
                (404, &refusal.text),
                "{target}"
            );
        }
    }
    // A member may look into a public room before joining it, a guest may report in a room of theirs, and people are
    // reported from the roster.
    let asked = w.check(&w.member, &message(in_the_hall)).await;
    assert_eq!(asked.body, json!({"nameHidden": false}));
    w.report(&w.member, &message(in_the_hall)).await;
    w.report(&w.member, &member(stranger.id)).await;
    // What they see there is the newest fifty lines.
    exec(
        &w.su,
        &format!(
            "INSERT INTO message (workspace_id, channel_id, author_member_id, body, seq, hlc_ts) \
         SELECT '{0}', '{1}', '{2}', 'newer', n + 1, 0 FROM generate_series(1, 50) n; \
         UPDATE channel_seq SET last_seq = 51 WHERE channel_id = '{1}';",
            w.ws, w.hall, w.owner.id
        ),
    )
    .await;
    let too_old = w.check(&w.other_member, &message(in_the_hall)).await;
    assert_eq!((too_old.status, too_old.text), (404, refusal.text));
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.guest, &message(said)).await;
    for (who, target) in [(&w.member, message(said)), (&w.member, member(w.member.id))] {
        for reply in [
            w.check(who, &target).await,
            w.try_report(who, &target, "spam", None).await,
        ] {
            assert_eq!(reply.status, 422, "{}", reply.text);
            assert_eq!(reply.body["error"]["code"], json!("report_target_is_yours"));
        }
    }

    // Not a person's app session.
    let (ws, me) = (w.ws, w.member.id);
    let developer = w.developer_of(me).await;
    let narrow = momo_auth::sign_push_fetch(me, ws, TEST_JWT_SECRET)
        .expect("sign")
        .token;
    let leaver = seat_person(&w.su, ws, "leaver", "member").await;
    exec(
        &w.su,
        &format!(
            "DELETE FROM workspace_membership WHERE member_id = '{}'",
            leaver.id
        ),
    )
    .await;
    let before = sizes(&w.su).await;
    for (whose, token) in [
        ("an agent's", &w.script.bearer),
        ("an outside agent's", &w.bot.bearer),
        ("a developer's", &developer),
        ("a notification's", &narrow),
        ("somebody's who left", &leaver.jwt),
    ] {
        let somebody = Person {
            id: me,
            jwt: token.clone(),
        };
        let target = message(in_the_hall);
        let list = w
            .call(token, Method::GET, "/moderation/reports/mine", None)
            .await;
        for reply in [
            w.check(&somebody, &target).await,
            w.try_report(&somebody, &target, "spam", None).await,
            list,
        ] {
            // 403 and never 401: the credential is known, and it is not one that reports.
            assert_eq!(reply.status, 403, "{whose}: {}", reply.text);
        }
    }
    let moderation = |sizes: Vec<String>| {
        sizes
            .into_iter()
            .filter(|line| line.starts_with("moderation_"))
            .collect::<Vec<_>>()
    };
    assert_eq!(moderation(sizes(&w.su).await), moderation(before));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_operators_address_comes_a_day_after_my_own_report() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    w.report(&w.member, &message(said)).await;
    let address = |reply: &Reply| reply.body["reports"][0].get("operatorContactUrl").cloned();
    assert_eq!(
        address(&w.mine(&w.member).await),
        None,
        "not on the day itself"
    );
    exec(&w.su, &format!(
        "UPDATE moderation_reporter SET reported_at = reported_at - interval '25 hours' WHERE target_id = '{said}'; \
         UPDATE moderation_case SET opened_at = opened_at - interval '25 hours', remind_at = remind_at - interval '25 hours' WHERE target_id = '{said}';"
    ))
    .await;
    // Somebody joins the case that is a day old. The address in their list would tell them that they were not the first.
    w.report(&w.other_member, &message(said)).await;
    assert_eq!(w.rows_about(said).await, "1 2 2", "the same case");
    assert_eq!(address(&w.mine(&w.member).await), Some(json!(CONTACT)));
    let theirs = w.mine(&w.other_member).await;
    assert_eq!(address(&theirs), None);
    assert_eq!(
        theirs.body["reports"].as_array().map(Vec::len),
        Some(1),
        "my own line and nobody else's"
    );
    // An administrator who sees the case does not get other people's lines in the list of what they reported.
    assert_eq!(w.sees(&w.admin, said).await, [true]);
    assert_eq!(w.mine(&w.admin).await.body, json!({"reports": []}));
    // Nobody got to it in 180 days. The next report opens a new case. Who came later is told when their own 180 days are
    // over: told today, they would know that somebody had reported it before them.
    exec(&w.su, &format!(
        "UPDATE moderation_case SET opened_at = opened_at - interval '180 days' WHERE target_id = '{said}'"
    ))
    .await;
    w.report(&w.guest, &message(said)).await;
    let ended = format!(
        "SELECT state FROM moderation_reporter WHERE reporter_id = '{}'",
        w.other_member.id
    );
    assert_eq!(
        one::<String>(&w.su, &ended).await,
        "expired",
        "control: the case is over"
    );
    let theirs = w.mine(&w.other_member).await;
    assert_eq!(theirs.body["reports"][0]["state"], json!("received"));
    assert_eq!(address(&theirs), None);
    exec(&w.su, &format!(
        "UPDATE moderation_reporter SET reported_at = reported_at - interval '180 days' WHERE target_id = '{said}'"
    ))
    .await;
    let theirs = w.mine(&w.other_member).await;
    assert_eq!(theirs.body["reports"][0]["state"], json!("expired"));
    assert_eq!(address(&theirs), Some(json!(CONTACT)));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_days_limit_is_a_429_that_leaves_nothing() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let mut last = Uuid::nil();
    for n in 0..6 {
        last = w.say(&w.owner.jwt, w.room, None, "something bad").await;
        let reply = w.try_report(&w.member, &message(last), "spam", None).await;
        assert_eq!(
            reply.status,
            if n < 5 { 200 } else { 429 },
            "{n}: {}",
            reply.text
        );
    }
    let refused = w.try_report(&w.member, &message(last), "spam", None).await;
    assert_eq!(refused.body["error"]["code"], json!("report_limit_reached"));
    assert_eq!(w.rows_about(last).await, "0 0 0");
    // It is about one person, not about the day.
    w.report(&w.member, &member(w.other_member.id)).await;
    // Asking first costs nothing.
    assert_eq!(w.check(&w.member, &message(last)).await.status, 200);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_lock_that_does_not_come_in_time_is_a_503_that_leaves_nothing() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    // Somebody else's report of the same message that does not get to its end.
    let mut other = w.su.begin().await.expect("begin");
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('momo.moderation.target:' || $1::text || $2::text, 0))")
        .bind(w.ws)
        .bind(said)
        .execute(&mut *other)
        .await
        .expect("hold the target");
    let busy = w.try_report(&w.member, &message(said), "spam", None).await;
    assert_eq!(busy.status, 503, "{}", busy.text);
    assert_eq!(w.rows_about(said).await, "0 0 0");
    other.rollback().await.expect("let go");
    w.report(&w.member, &message(said)).await;
}

// ---- the setting ---------------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_address_comes_from_the_environment_and_a_bad_one_stops_the_server() {
    let _guard = test_lock().await;
    let mut w = World::with_contact(None).await;
    for admin in [&w.admin, &w.other_admin] {
        w.role(admin, "member").await;
    }

    let (mut command, base) = server_with("http://help.example.com");
    let heard = command.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut refused = Running(heard.spawn().expect("start"));
    let ended = loop {
        if let Some(ended) = refused.0.try_wait().expect("look at the server") {
            break ended;
        }
        let answer = w.http.get(format!("{base}/health")).send().await;
        assert!(
            answer.is_err(),
            "it serves with an address nobody can press"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let mut said = String::new();
    let (mut out, mut err) = (refused.0.stdout.take(), refused.0.stderr.take());
    out.as_mut()
        .expect("stdout")
        .read_to_string(&mut said)
        .expect("read");
    err.as_mut()
        .expect("stderr")
        .read_to_string(&mut said)
        .expect("read");
    assert!(
        !ended.success() && said.contains("MOMO_OPERATOR_CONTACT_URL"),
        "{said}"
    );

    let (mut command, base) = server_with(CONTACT);
    let quiet = command.stdout(Stdio::null()).stderr(Stdio::null());
    let mut running = Running(quiet.spawn().expect("start"));
    while w.http.get(format!("{base}/health")).send().await.is_err() {
        let ended = running.0.try_wait().expect("look at the server");
        assert!(ended.is_none(), "the server stopped: {ended:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    w.base = base;
    let sent = w
        .try_report(&w.member, &member(w.owner.id), "spam", None)
        .await;
    assert_eq!(
        sent.body["operatorContactUrl"],
        json!(CONTACT),
        "{}",
        sent.text
    );
}

// ---- team expressions ----------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_asked_for_an_emoji_never_sees_its_case() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let agent = w.bot.id;
    let asked = w
        .say(&w.admin.jwt, w.room, None, "make a face of her")
        .await;
    let run = w
        .run(
            agent,
            &format!("mention:{asked}:{agent}"),
            Some(asked),
            None,
        )
        .await;
    let approval: Uuid = one(&w.su, &format!(
        "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type, status, decided_by, decided_at) \
         VALUES ('{}', '{run}', '{}', '{agent}', 'workspace_action', 'approved', '{}', now()) RETURNING id",
        w.ws, w.room, w.owner.id
    ))
    .await;
    // The owner pressed 「add」, so it is theirs. `admin` asked the agent to draw it.
    let drawn = w.emoji(w.owner.id, Some(agent), Some(approval)).await;
    assert_eq!(w.report_emoji(&w.member, drawn, "face").await.status, 200);
    assert_eq!(w.kept_out(drawn).await, people([&w.owner, &w.admin]));
    assert_eq!(w.sees(&w.admin, drawn).await, [false; 0]);
    for who in [&w.owner, &w.admin] {
        w.is_kept_from(who, drawn).await;
        assert_eq!(w.told(who.id).await, (0, 0));
    }
    assert_eq!(w.sees(&w.other_admin, drawn).await, [true]);
    assert_eq!(w.told(w.other_admin.id).await, (1, 1));

    // Proposed by an agent with nothing on record about who asked.
    let from_nowhere = w.emoji(w.owner.id, Some(agent), None).await;
    assert_eq!(
        w.report_emoji(&w.member, from_nowhere, "other")
            .await
            .status,
        200
    );
    assert_eq!(
        w.sees(&w.other_admin, from_nowhere).await,
        [false],
        "a case without a name"
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_emoji_report_answers_as_it_always_did() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let emoji = w.emoji(w.member.id, None, None).await;
    let version = |reply: &Reply| {
        reply.body["version"]
            .as_str()
            .expect("a version")
            .parse::<i64>()
            .expect("a number")
    };
    let listed = w
        .call(&w.member.jwt, Method::GET, "/expressions", None)
        .await;
    let shown = listed.body["items"][0].clone();
    assert_eq!(shown["status"], json!("active"), "{}", listed.text);

    let hidden = w.report_emoji(&w.other_member, emoji, "copyright").await;
    assert_eq!(hidden.status, 200, "{}", hidden.text);
    assert_eq!(
        hidden
            .body
            .as_object()
            .map(|answer| answer.keys().cloned().collect::<Vec<_>>()),
        Some(
            ["expression", "version", "workspaceId"]
                .map(String::from)
                .to_vec()
        )
    );
    assert_eq!(version(&hidden), version(&listed) + 1);
    let mut expected = shown.clone();
    expected["status"] = json!("hidden");
    expected["media"] = Value::Null;
    expected["version"] = hidden.body["version"].clone();
    assert_eq!(hidden.body["expression"], expected);
    // Again, by the same person and by another: it is hidden already, and nothing moves.
    for who in [&w.other_member, &w.guest] {
        assert_eq!(
            w.report_emoji(who, emoji, "copyright").await.text,
            hidden.text
        );
    }
    assert_eq!(w.rows_about(emoji).await, "1 2 2");
    assert_eq!(w.sees(&w.owner, emoji).await, [true]);
    let old_table: i64 = one(
        &w.su,
        &format!("SELECT count(*) FROM expression_report WHERE expression_id = '{emoji}'"),
    )
    .await;
    assert_eq!(old_table, 0);

    // The picture is gone with the emoji, and the case still has it.
    let deleted = w
        .call(
            &w.member.jwt,
            Method::DELETE,
            &format!("/expressions/{emoji}"),
            None,
        )
        .await;
    assert_eq!(deleted.status, 200, "{}", deleted.text);
    let kept: Vec<Option<Vec<u8>>> = sqlx::query_scalar(
        "SELECT image FROM moderation_report r JOIN moderation_case c ON c.id = r.case_id WHERE c.target_id = $1 ORDER BY image IS NULL",
    )
    .bind(emoji)
    .fetch_all(&w.su)
    .await
    .expect("the copies");
    assert_eq!(kept, [Some(b"large picture".to_vec()), None]);
    let pictures: i64 = one(
        &w.su,
        &format!("SELECT count(*) FROM expression_image WHERE expression_id = '{emoji}'"),
    )
    .await;
    assert_eq!(pictures, 0);

    // Not there, and not a report.
    assert_eq!(
        w.report_emoji(&w.guest, Uuid::new_v4(), "copyright")
            .await
            .status,
        404
    );
    assert_eq!(w.report_emoji(&w.guest, emoji, "spam").await.status, 400);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_restored_emoji_is_hidden_again_only_for_a_right_to_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let emoji = w.emoji(w.member.id, None, None).await;
    let status = |reply: &Reply| (reply.status, reply.body["expression"]["status"].clone());
    let first = w.report_emoji(&w.other_member, emoji, "other").await;
    assert_eq!(status(&first), (200, json!("hidden")));
    // An administrator puts it back from the case, all in one transaction.
    exec(&w.su, &format!(
        "INSERT INTO moderation_action (workspace_id, case_id, actor_id, action) \
           SELECT workspace_id, id, '{owner}', 'restore_expression' FROM moderation_case WHERE target_id = '{emoji}'; \
         UPDATE expression SET status = 'active', version = version + 1 WHERE id = '{emoji}'; \
         UPDATE moderation_reporter SET state = 'handled' WHERE target_id = '{emoji}'; \
         UPDATE moderation_case SET closed_at = now(), closed_by = '{owner}', outcome = 'expression_restored', remind_at = NULL WHERE target_id = '{emoji}';",
        owner = w.owner.id
    ))
    .await;
    let again = w.report_emoji(&w.guest, emoji, "other").await;
    assert_eq!(status(&again), (200, json!("active")));
    assert_eq!(
        w.rows_about(emoji).await,
        "2 2 2",
        "the report arrived all the same"
    );
    let mine = w.report_emoji(&w.guest, emoji, "face").await;
    assert_eq!(status(&mine), (200, json!("hidden")));
}
