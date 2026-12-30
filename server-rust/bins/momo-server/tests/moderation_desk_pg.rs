//! #8175 (ADR-0241 D2 · D3 · D7) — the reports desk through its real route: who ends a case, what happens with it in one
//! transaction, and what is left of a message that was taken down.
//!
//! Needs an isolated pgvector/pg18 superuser DATABASE_URL (--ignored --test-threads=1). What the database decides by itself
//! is `momo-db`'s `moderation_intake_pg`; the reports are `moderation_reports_pg`.
//!
//! | test | goes red when |
//! |---|---|
//! | thirty_presses_end_a_case_once | the case is not locked, or a second press deletes or writes again |
//! | whoever_may_not_see_a_case_gets_the_letters_of_one_that_is_not_there | an entangled administrator, one seated later or a member is told anything else, or waits for somebody else's lock |
//! | a_message_that_cannot_be_deleted_leaves_everything_as_it_was | the refusal commits: the case ends or the reporter is told while the message stays |
//! | a_removal_the_ranks_refuse_deletes_nothing | the message goes although the person stays |
//! | removing_somebody_is_the_removal_of_the_member_list | the desk's removal leaves out a step, bans, or carries a reason |
//! | nobody_takes_down_alone_what_they_reported | the route lets an administrator delete what they reported themselves |
//! | the_server_looks_by_itself_who_reported_it | the server leaves that question to `close_case` alone |
//! | nothing_answers_with_the_words_of_a_message_that_was_taken_down | a copy stays in a table or an answer |
//! | a_card_that_was_taken_down_cannot_be_pressed_and_stays_hidden | its approval can still be decided, or an outsider gets to see it |
//! | what_the_message_called_stops_without_a_word_in_the_room | the run goes on, or the room or its record says why |
//! | an_agent_that_was_being_asked_in_stays_out | the request into a conversation outlives the call or the card behind it |
//! | an_answer_that_ends_after_its_message_is_gone_leaves_no_words | the worker, an app in gateway mode or an outside agent writes the words again, or goes on writing an answer to a call that is gone |
//! | a_call_that_is_just_being_made_is_stopped_too | the delete does not look again once it has the message |
//! | nothing_writes_into_a_message_that_is_gone | one of the writers of `props` does not look whether the message was deleted |
//! | a_link_that_is_still_being_read_gets_no_card | the worker adds the card of a message that was deleted meanwhile |
//! | what_the_author_deleted_first_is_emptied_and_the_case_ends | the copies or the card stay, or the message is deleted twice |
//! | a_message_looks_the_same_whoever_deleted_it | the author's delete leaves the words of a card, or anything else tells the two apart |
//! | a_line_in_a_room_the_desk_is_not_in_goes_too | the desk needs a seat, or their own view of the conversation decides |
//! | another_case_about_the_same_message_stays_open | one end closes the case of somebody else |
//! | what_was_kept_can_be_taken_down_until_it_is_emptied | the second thought is refused, or accepted after the copy is gone |
//! | only_a_person_or_what_they_wrote_leads_to_a_removal | an agent, a webhook or an emoji can be removed from the desk |
//! | whoever_left_already_is_not_removed_again | the press is refused, or the record says something that was not done |
//! | an_emoji_comes_back_or_goes_for_everybody | the catalogue is not told, or the picture stays |
//! | what_was_reported_for_a_right_or_a_face_never_comes_back | the desk asks the reports that are still there, and not what the emoji remembers |
//! | a_note_ends_nothing_and_is_nowhere_else | a note closes the case, or is in the audit trail or a log |
//! | only_a_person_in_the_app_presses | a door opens to another credential, or a half-read request does something |
//! | whoever_is_raised_is_followed_by_nobody | a role change leaves the roster of an earlier report open, or says there was one |
//! | an_author_who_deletes_a_call_stops_what_it_called | the author's delete leaves the copies or the run |
//! | nobody_stops_a_run_with_a_message_that_is_not_theirs | a refused delete ends a run |
//! | the_number_of_somebody_elses_run_on_a_line_stops_nothing | a line counts as the answer of the run whose number it carries, whoever wrote it, or an agent's answer under that number does not |
//! | what_was_deleted_earlier_is_finished_once | a copy of a message that was deleted earlier stays, one that was not deleted loses something, a workspace nobody named is touched, or a second pass writes |
//! | whatever_is_left_of_a_message_is_reason_enough | one kind of copy is found only when there is another one beside it |
//! | one_that_does_not_work_holds_up_no_other | the pass ends with the first failure or the first page, waits for a lock without a limit, or two servers do it at once |
//! | a_server_finishes_them_only_where_it_is_told_to | the switch is on by itself, a value that is no list of ids starts it, or nobody starts the pass |
//! | what_is_due_is_emptied_in_every_workspace_and_its_files_leave | a due case or a file stays, or a file leaves before its time |
//! | a_file_that_two_cases_hold_leaves_with_the_second | the file leaves with the first case, or never |
//! | an_archive_that_does_not_answer_keeps_no_copy_and_is_asked_again | the copies wait for the archive, or the file is forgotten |
//! | files_that_never_go_hold_up_no_other | what the archive keeps refusing or failing is asked for first every time, or before what is new |
//! | only_one_server_empties_at_a_time | the lock is not taken, or is kept |
//! | the_server_empties_when_it_starts | nobody starts the loop |

mod common;
#[path = "common/moderation_world.rs"]
mod world;

use std::collections::BTreeSet;
use std::process::Stdio;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use common::TEST_JWT_SECRET;
use futures::future::join_all;
use momo_agent_worker::provider::{
    ChatCompletion, ChatProvider, ChatRequest, DeltaSink, ProviderEndpoint, ProviderError,
    ProviderToolCall,
};
use momo_agent_worker::{AgentWorker, WorkerConfig};
use momo_db::sqlx;
use momo_db::PgPool;
use momo_drive::{
    DriveArchive, DriveContent, DriveError, DriveFile, DriveUploadSession, LocalDriveArchive,
    StubDriveArchive, UnavailableDriveArchive,
};
use momo_server::message_delete_backfill::{backfill_once, Backfill, PAGE};
use momo_server::moderation_purge::{purge_once, Purge};
use momo_test_support::{database_url, momo_worker_pool, test_lock};
use momo_unfurl::{FetchError, FetchKind, Fetched, UnfurlConfig, UnfurlHttp, UnfurlWorker};
use reqwest::Method;
use serde_json::{json, Value};
use tokio::sync::Notify;
use uuid::Uuid;
use world::*;

// ---- the desk ------------------------------------------------------------------------------------------------------

fn button(action: &str) -> Value {
    json!({"action": action, "seen": "open"})
}

fn remove(delete_message: bool) -> Value {
    json!({"action": "remove_member", "seen": "open", "deleteMessage": delete_message})
}

/// The status, and the code of a refusal.
fn answer(reply: &Reply) -> (u16, &str) {
    (
        reply.status,
        reply.body["error"]["code"].as_str().unwrap_or(""),
    )
}

/// A word that is nowhere else.
fn word(of: &str) -> String {
    format!("zq{of}{}", &Uuid::new_v4().simple().to_string()[..14])
}

impl World {
    /// The open case about `target`.
    async fn case(&self, target: Uuid) -> Uuid {
        one(
            &self.su,
            &format!(
                "SELECT id FROM moderation_case WHERE target_id = '{target}' AND closed_at IS NULL"
            ),
        )
        .await
    }

    async fn press(&self, who: &Person, case: Uuid, body: Value) -> Reply {
        let path = format!("/moderation/cases/{case}/actions");
        self.call(&who.jwt, Method::POST, &path, Some(body)).await
    }

    /// Reported by somebody who has nothing to do with it, and taken down by an administrator who has not either.
    async fn take_down(&self, target: Uuid) {
        let reporter = self.reader().await;
        self.report(&reporter, &message(target)).await;
        let case = self.case(target).await;
        let reply = self
            .press(&self.other_admin, case, button("delete_message"))
            .await;
        assert_eq!(
            (reply.status, &reply.body),
            (200, &json!({"outcome": "message_deleted"})),
            "{}",
            reply.text
        );
    }

    async fn delete(&self, token: &str, id: Uuid) -> Reply {
        self.call(token, Method::DELETE, &format!("/messages/{id}"), None)
            .await
    }

    /// Say yes to an approval.
    async fn approve(&self, who: &Person, approval: Uuid) -> Reply {
        let yes =
            json!({"approval_id": approval, "approve": true, "client_decision_id": Uuid::new_v4()});
        let path = format!("/approvals/{approval}/decision");
        self.call(&who.jwt, Method::POST, &path, Some(yes)).await
    }

    /// Somebody who may decide it says yes: it was cancelled, it stays so, and nothing is queued for it.
    async fn cannot_be_approved(&self, who: &Person, approval: Uuid) {
        let pressed = self.approve(who, approval).await;
        assert_eq!(
            (pressed.status, &pressed.body["status"]),
            (200, &json!("cancelled")),
            "{}",
            pressed.text
        );
        let now: String = one(&self.su, &format!(
            "SELECT concat_ws(' ', status, decided_by, (SELECT count(*) FROM approval_decision WHERE approval_id = '{approval}'), \
                              (SELECT count(*) FROM outbox WHERE workspace_id = '{}' AND kind = 'agent_job' AND status IN ('pending', 'processing'))) \
               FROM approval WHERE id = '{approval}'",
            self.ws
        ))
        .await;
        assert_eq!(now, "cancelled 0 0");
    }

    /// The case, the reporters' states, the record, the message and the seat of whoever is named: all that one press may
    /// change.
    async fn standing(&self, target: Uuid, person: Uuid) -> String {
        one(&self.su, &format!(
            "SELECT concat_ws(' / ', \
               (SELECT string_agg(concat_ws(' ', outcome, closed_by, closed_at IS NOT NULL, remind_at), ',' ORDER BY id) FROM moderation_case WHERE target_id = '{target}'), \
               (SELECT string_agg(state, ',' ORDER BY id) FROM moderation_reporter WHERE target_id = '{target}'), \
               (SELECT count(*) FROM moderation_action a JOIN moderation_case c ON c.id = a.case_id WHERE c.target_id = '{target}'), \
               (SELECT concat_ws(' ', state, body, props, deleted_at) FROM message WHERE id = '{target}'), \
               (SELECT role::text FROM workspace_membership WHERE member_id = '{person}'), \
               (SELECT status::text FROM member WHERE id = '{person}'))"
        ))
        .await
    }

    /// The audit rows of one action about one thing: who, and the detail.
    async fn audits(&self, action: &str, target: Uuid) -> Vec<(Option<Uuid>, Value)> {
        sqlx::query_as(
            "SELECT actor_member_id, detail FROM audit_log WHERE workspace_id = $1 AND action = $2 AND target_id = $3 ORDER BY id",
        )
        .bind(self.ws)
        .bind(action)
        .bind(target)
        .fetch_all(&self.su)
        .await
        .expect("audit")
    }

    /// Status, output and error of a run.
    async fn ended(&self, run: Uuid) -> (String, Value, Value) {
        sqlx::query_as(
            "SELECT status::text, coalesce(output, 'null'), coalesce(error, 'null') FROM agent_run WHERE id = $1",
        )
        .bind(run)
        .fetch_one(&self.su)
        .await
        .expect("a run")
    }

    /// The answer of a run, as soon as it says `words`.
    async fn growing(&self, run: Uuid, words: &str) -> Uuid {
        loop {
            let open: Option<Uuid> = sqlx::query_scalar(
                "SELECT id FROM message WHERE run_id = $1 AND props #>> '{momo.stream,streaming}' = 'true' AND body LIKE '%' || $2 || '%'",
            )
            .bind(run)
            .bind(words)
            .fetch_optional(&self.su)
            .await
            .expect("look for the answer");
            match open {
                Some(id) => return id,
                None => tokio::time::sleep(Duration::from_millis(50)).await,
            }
        }
    }

    /// Until so many wait for a lock that somebody else holds.
    async fn waiting(&self, how_many: i64) {
        let started = Instant::now();
        while one::<i64>(
            &self.su,
            "SELECT count(*) FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
        )
        .await
            < how_many
        {
            assert!(started.elapsed() < Duration::from_secs(4), "nobody waits");
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    async fn run_called_by(&self, call: Uuid) -> Uuid {
        one(
            &self.su,
            &format!("SELECT id FROM agent_run WHERE trigger_message_id = '{call}'"),
        )
        .await
    }

    async fn lines_in(&self, channel: Uuid) -> i64 {
        one(
            &self.su,
            &format!("SELECT count(*) FROM message WHERE channel_id = '{channel}'"),
        )
        .await
    }
}

// ---- the worker ------------------------------------------------------------------------------------------------------

/// A model that says what the test tells it to. Before its first words, or between them and the end, it can wait to be let
/// go.
#[derive(Default)]
struct Model {
    says: String,
    asks_for: Option<String>,
    silent: Option<Arc<Notify>>,
    halfway: Option<Arc<Notify>>,
    /// What it says after it was let go.
    rest: String,
}

impl Model {
    fn that_says(text: &str) -> Arc<Model> {
        Arc::new(Model {
            says: text.to_string(),
            ..Model::default()
        })
    }
}

#[async_trait::async_trait]
impl ChatProvider for Model {
    async fn complete(
        &self,
        _endpoint: &ProviderEndpoint,
        _request: &ChatRequest,
    ) -> Result<ChatCompletion, ProviderError> {
        let tool_calls = self.asks_for.iter().map(|arguments| ProviderToolCall {
            id: format!("call_{}", Uuid::new_v4().simple()),
            name: "work.session.end".to_string(),
            arguments: arguments.clone(),
        });
        Ok(ChatCompletion {
            text: format!("{}{}", self.says, self.rest),
            usage: None,
            tool_calls: tool_calls.collect(),
            web_search_requests: 0,
        })
    }

    async fn complete_streaming(
        &self,
        endpoint: &ProviderEndpoint,
        request: &ChatRequest,
        sink: &dyn DeltaSink,
    ) -> Result<ChatCompletion, ProviderError> {
        if let Some(go) = &self.silent {
            go.notified().await;
        }
        if !self.says.is_empty() {
            sink.text_delta(&self.says);
        }
        if let Some(go) = &self.halfway {
            go.notified().await;
        }
        if !self.rest.is_empty() {
            sink.text_delta(&self.rest);
        }
        self.complete(endpoint, request).await
    }
}

/// Jobs that another test left behind are not this test's.
async fn no_jobs_wait(su: &PgPool) {
    exec(su, "UPDATE outbox SET status = 'done', processed_at = now() WHERE kind = 'agent_job' AND status IN ('pending', 'processing')").await;
}

/// The real worker takes every job that waits.
async fn work(model: Arc<Model>) {
    let config = WorkerConfig::for_target(database_url()).with_env_bearer("not-a-key");
    AgentWorker::new(momo_worker_pool().await, model, config)
        .drain_once()
        .await
        .expect("drain");
}

// ---- one press, one transaction ------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn thirty_presses_end_a_case_once() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for mixed in [false, true] {
        let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
        w.report(&w.other_member, &message(said)).await;
        let case = w.case(said).await;
        let desk = [&w.owner, &w.admin, &w.other_admin];
        let presses = (0..30).map(|n| {
            let body = match (mixed, n % 4) {
                (false, _) | (true, 0) => button("delete_message"),
                (true, 1) => button("keep"),
                (true, 2) => remove(false),
                (true, _) => remove(true),
            };
            w.press(desk[n % 3], case, body)
        });
        let replies = join_all(presses).await;
        let won = replies.iter().filter(|reply| reply.status == 200).count();
        assert_eq!(won, 1, "mixed: {mixed}");
        for reply in replies.iter().filter(|reply| reply.status != 200) {
            assert_eq!(answer(reply), (409, "case_closed"), "{}", reply.text);
        }
        let left: String = one(&w.su, &format!(
            "SELECT concat_ws(' ', (SELECT count(*) FROM moderation_action WHERE case_id = '{case}'), \
                                   (SELECT count(*) FROM audit_log WHERE action = 'moderation.case_handled' AND target_id = '{case}'), \
                                   (SELECT state FROM moderation_reporter WHERE target_id = '{said}'), \
                                   (SELECT count(*) <= 1 FROM audit_log WHERE action = 'message.deleted' AND target_id = '{said}'), \
                                   (SELECT count(*) <= 1 FROM outbox WHERE payload #>> '{{data,type}}' = 'message.deleted' AND payload::text ILIKE '%{said}%'))"
        ))
        .await;
        assert_eq!(left, "1 1 handled t t", "mixed: {mixed}");
        if !mixed {
            let who: Option<Uuid> = one(
                &w.su,
                &format!("SELECT closed_by FROM moderation_case WHERE id = '{case}'"),
            )
            .await;
            assert_eq!(
                w.audits("message.deleted", said).await[0].0,
                who,
                "whoever handled it"
            );
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_may_not_see_a_case_gets_the_letters_of_one_that_is_not_there() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let mut buttons = vec![
        remove(true),
        remove(false),
        json!({"action": "note", "note": "who said this?"}),
    ];
    for action in [
        "keep",
        "delete_message",
        "restore_expression",
        "delete_expression",
    ] {
        buttons.push(button(action));
        buttons.push(json!({"action": action, "seen": "kept"}));
    }
    // The owner wrote one line. They are kept out, and so is every administrator they seat from now on. An administrator
    // wrote another, asked an agent for a third and drew a face.
    let by_the_owner = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    let by_an_admin = w.say(&w.admin.jwt, w.room, None, "something bad").await;
    let asked_for = w.answer_to(&w.admin).await;
    for said in [by_the_owner, by_an_admin, asked_for] {
        w.report(&w.member, &message(said)).await;
    }
    let drawn = w.emoji(w.admin.id, None, None).await;
    let reported = w.report_emoji(&w.member, drawn, "other").await;
    assert_eq!(reported.status, 200, "{}", reported.text);
    let late = seat_person(&w.su, w.ws, "late", "admin").await;

    for (target, kept_out) in [
        (by_the_owner, [&w.owner, &late]),
        (by_an_admin, [&w.admin, &late]),
        (asked_for, [&w.admin, &late]),
        (drawn, [&w.admin, &late]),
    ] {
        let case = w.case(target).await;
        let before = w.standing(target, w.member.id).await;
        // Somebody who may see it is at it and has not finished. Whoever may not does not wait for them.
        let mut other = w.su.begin().await.expect("begin");
        sqlx::query("SELECT 1 FROM moderation_case WHERE id = $1 FOR UPDATE")
            .bind(case)
            .execute(&mut *other)
            .await
            .expect("hold the case");
        for who in kept_out.into_iter().chain([&w.member, &w.guest]) {
            for body in &buttons {
                let missing = w.press(who, Uuid::new_v4(), body.clone()).await;
                let started = Instant::now();
                let theirs = w.press(who, case, body.clone()).await;
                assert!(started.elapsed() < Duration::from_secs(4), "{body}");
                assert_eq!(
                    (theirs.status, &theirs.text),
                    (missing.status, &missing.text),
                    "{body}"
                );
                assert_eq!(theirs.status, 404, "{body}: {}", theirs.text);
            }
        }
        for who in kept_out {
            w.is_kept_from(who, target).await;
        }
        other.rollback().await.expect("let go");
        assert_eq!(w.standing(target, w.member.id).await, before);
        assert_eq!(w.audits("moderation.case_handled", case).await, []);
        // Control: it is there, for whoever was an administrator when the report came.
        let kept = w.press(&w.other_admin, case, button("keep")).await;
        assert_eq!(
            kept.body,
            json!({"outcome": "kept"}),
            "{target}: {}",
            kept.text
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_message_that_cannot_be_deleted_leaves_everything_as_it_was() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    // It called an agent, so that there is more to undo than the message.
    let call = format!("@{} say something bad", w.script.handle);
    let said = w.say(&w.member.jwt, w.room, None, &call).await;
    let run = w.run_called_by(said).await;
    w.report(&w.other_member, &message(said)).await;
    let case = w.case(said).await;
    let before = w.standing(said, w.member.id).await;
    let run_before = w.ended(run).await;
    let gone = |table: &str, id: Uuid| {
        format!("CREATE FUNCTION no_tombstone() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$; \
                 CREATE TRIGGER no_tombstone BEFORE UPDATE ON {table} FOR EACH ROW WHEN (NEW.id = '{id}') EXECUTE FUNCTION no_tombstone()")
    };
    let desk = [button("delete_message"), remove(true)];

    // Somebody holds the message for longer than a press waits.
    let mut other = w.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM message WHERE id = $1 FOR UPDATE")
        .bind(said)
        .execute(&mut *other)
        .await
        .expect("hold the message");
    for body in &desk {
        let busy = w.press(&w.admin, case, body.clone()).await;
        assert_eq!(busy.status, 503, "{body}: {}", busy.text);
        assert_eq!(w.standing(said, w.member.id).await, before, "{body}");
        assert_eq!(w.ended(run).await, run_before, "{body}");
    }
    other.rollback().await.expect("let go");

    // The database refuses the tombstone, and then the end of the run it called.
    for (table, id) in [("message", said), ("agent_run", run)] {
        exec(&w.su, &gone(table, id)).await;
        for body in &desk {
            let failed = w.press(&w.admin, case, body.clone()).await;
            assert_eq!(failed.status, 500, "{table}, {body}: {}", failed.text);
            assert_eq!(
                w.standing(said, w.member.id).await,
                before,
                "{table}, {body}"
            );
            assert_eq!(w.ended(run).await, run_before, "{table}, {body}");
        }
        exec(&w.su, "DROP FUNCTION no_tombstone CASCADE").await;
    }
    assert_eq!(w.audits("moderation.case_handled", case).await, []);
    let mine = w.mine(&w.other_member).await;
    assert_eq!(mine.body["reports"][0]["state"], json!("received"));

    let done = w.press(&w.admin, case, button("delete_message")).await;
    assert_eq!(done.status, 200, "{}", done.text);
    assert_eq!(w.ended(run).await.0, "cancelled");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_removal_the_ranks_refuse_deletes_nothing() {
    let _guard = test_lock().await;
    let w = World::new().await;
    for target in [&w.other_admin, &w.owner] {
        let said = w.say(&target.jwt, w.room, None, "something bad").await;
        w.report(&w.member, &message(said)).await;
        let case = w.case(said).await;
        let before = w.standing(said, target.id).await;
        let path = format!("/members/{}", target.id);
        let from_the_list = w.call(&w.admin.jwt, Method::DELETE, &path, None).await;
        assert!(
            [403, 409].contains(&from_the_list.status),
            "{}",
            from_the_list.text
        );
        for with_the_message in [true, false] {
            let from_the_desk = w.press(&w.admin, case, remove(with_the_message)).await;
            assert_eq!(
                (from_the_desk.status, &from_the_desk.text),
                (from_the_list.status, &from_the_list.text)
            );
            assert_eq!(w.standing(said, target.id).await, before);
        }
        assert_eq!(w.audits("moderation.case_handled", case).await, []);
        // The case is as open as it was, and the message may go by itself.
        let done = w.press(&w.admin, case, button("delete_message")).await;
        assert_eq!(done.status, 200, "{}", done.text);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn removing_somebody_is_the_removal_of_the_member_list() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // What is written about somebody who leaves.
    let told = async |who: &Person| -> Vec<String> {
        let about: Vec<String> = sqlx::query_scalar(
            "SELECT action || ' ' || coalesce(detail::text, '') || ' ' || (actor_member_id = $3) FROM audit_log \
              WHERE workspace_id = $1 AND audit_log::text ILIKE '%' || $2::text || '%' \
                AND action NOT LIKE 'message.%' ORDER BY id",
        )
        .bind(w.ws)
        .bind(who.id)
        .bind(w.admin.id)
        .fetch_all(&w.su)
        .await
        .expect("audit");
        about
            .into_iter()
            .map(|line| line.replace(&who.id.to_string(), "them"))
            .collect()
    };
    let gone = async |who: &Person| -> String {
        let id = who.id;
        one(&w.su, &format!(
            "SELECT concat_ws(' ', (SELECT status::text FROM member WHERE id = '{id}'), \
                                   (SELECT count(*) FROM workspace_membership WHERE member_id = '{id}'), \
                                   (SELECT count(*) FROM membership WHERE member_id = '{id}' AND left_at IS NULL), \
                                   (SELECT count(*) FROM token WHERE actor_member_id = '{id}' AND revoked_at IS NULL), \
                                   (SELECT count(*) FROM workspace_ban WHERE workspace_id = '{}'))",
            w.ws
        ))
        .await
    };
    let (listed, reported, spoke) = (w.reader().await, w.reader().await, w.reader().await);
    let path = format!("/members/{}", listed.id);
    let by_list = w.call(&w.admin.jwt, Method::DELETE, &path, None).await;
    assert_eq!(by_list.status, 200, "{}", by_list.text);

    w.report(&w.member, &member(reported.id)).await;
    let case = w.case(reported.id).await;
    let reply = w.press(&w.admin, case, remove(false)).await;
    assert_eq!(reply.body, json!({"outcome": "member_removed"}));

    let said = w.say(&spoke.jwt, w.room, None, "something bad").await;
    w.report(&w.member, &message(said)).await;
    let both = w.case(said).await;
    let reply = w.press(&w.admin, both, remove(true)).await;
    assert_eq!(
        reply.body,
        json!({"outcome": "message_deleted_member_removed"})
    );
    let state: String = one(
        &w.su,
        &format!("SELECT state::text FROM message WHERE id = '{said}'"),
    )
    .await;
    assert_eq!(state, "deleted");

    let of_the_list = told(&listed).await;
    assert!(
        of_the_list
            .iter()
            .any(|line| line.starts_with("member.removed") && line.ends_with("true")),
        "{of_the_list:?}"
    );
    for person in [&reported, &spoke] {
        assert_eq!(told(person).await, of_the_list);
        assert_eq!(gone(person).await, gone(&listed).await);
    }
    assert!(gone(&listed).await.ends_with(" 0 0 0 0"));
    // The trail of the desk itself: who, which case, what was done, and no more.
    for (case, outcome) in [
        (case, "member_removed"),
        (both, "message_deleted_member_removed"),
    ] {
        let handled = w.audits("moderation.case_handled", case).await;
        assert_eq!(
            handled,
            [(
                Some(w.admin.id),
                json!({"schema": "momo.moderation.case_handled.v1", "outcome": outcome})
            )],
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_takes_down_alone_what_they_reported() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.admin, &message(said)).await;
    let case = w.case(said).await;
    let before = w.standing(said, w.member.id).await;
    for body in [button("delete_message"), remove(true)] {
        let refused = w.press(&w.admin, case, body.clone()).await;
        assert_eq!(answer(&refused), (403, "case_reported_by_you"), "{body}");
        assert_eq!(w.standing(said, w.member.id).await, before, "{body}");
    }
    // Somebody else may.
    let reply = w
        .press(&w.other_admin, case, button("delete_message"))
        .await;
    assert_eq!(reply.status, 200, "{}", reply.text);

    // One owner and one administrator, who reports the owner: nobody else can look, and still they may not.
    w.role(&w.other_admin, "member").await;
    let said = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    w.report(&w.admin, &message(said)).await;
    let case = w.case(said).await;
    let before = w.standing(said, w.owner.id).await;
    let refused = w.press(&w.admin, case, button("delete_message")).await;
    assert_eq!(answer(&refused), (403, "case_reported_by_you"));
    assert_eq!(w.standing(said, w.owner.id).await, before);

    // An owner who is the only one that could look may.
    w.role(&w.admin, "member").await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.owner, &message(said)).await;
    let case = w.case(said).await;
    let reply = w.press(&w.owner, case, button("delete_message")).await;
    assert_eq!(
        reply.body,
        json!({"outcome": "message_deleted"}),
        "{}",
        reply.text
    );
}

/// The condition stands in two places. Here `close_case` has lost it.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_server_looks_by_itself_who_reported_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.admin, &message(said)).await;
    let drawn = w.emoji(w.member.id, None, None).await;
    let reported = w.report_emoji(&w.admin, drawn, "other").await;
    assert_eq!(reported.status, 200, "{}", reported.text);
    let (about_it, about_the_face) = (w.case(said).await, w.case(drawn).await);
    let presses = [
        (said, about_it, button("delete_message")),
        (said, about_it, remove(true)),
        (drawn, about_the_face, button("restore_expression")),
    ];
    let mut before = Vec::new();
    for (target, _, _) in &presses {
        before.push(w.standing(*target, w.member.id).await);
    }

    let whole: String = one(
        &w.su,
        "SELECT pg_get_functiondef('momo_moderation_private.close_case'::regproc)",
    )
    .await;
    let looks =
        "momo_moderation_private.own_report_allows(p_workspace_id, p_case_id, v_me) IS NOT TRUE";
    assert_eq!(whole.matches(looks).count(), 1);
    // Nothing is judged before the function is whole again: the tests after this one use the same database.
    exec(&w.su, &whole.replace(looks, "false")).await;
    let mut refused = Vec::new();
    for (_, case, body) in &presses {
        refused.push(w.press(&w.admin, *case, body.clone()).await);
    }
    // Control: the function alone would have let them.
    let mut tx = w.app.begin().await.expect("begin");
    sqlx::query("SELECT set_config('app.workspace_id', $1, true), set_config('app.requester_member_id', $2, true)")
        .bind(w.ws.to_string())
        .bind(w.admin.id.to_string())
        .execute(&mut *tx)
        .await
        .expect("bind");
    let alone: String = sqlx::query_scalar(
        "SELECT result FROM momo_moderation_private.close_case($1, $2, 'delete_message', 'open', false, NULL)",
    )
    .bind(w.ws)
    .bind(about_it)
    .fetch_one(&mut *tx)
    .await
    .expect("press");
    tx.rollback().await.expect("roll back");
    exec(&w.su, &whole).await;

    for ((target, _, body), (refused, before)) in presses.iter().zip(refused.iter().zip(before)) {
        assert_eq!(answer(refused), (403, "case_reported_by_you"), "{body}");
        assert_eq!(w.standing(*target, w.member.id).await, before, "{body}");
    }
    let hidden: String = one(
        &w.su,
        &format!("SELECT status FROM expression WHERE id = '{drawn}'"),
    )
    .await;
    assert_eq!(hidden, "hidden");
    assert_eq!(alone, "done", "so it was the server that refused");
}

// ---- what is left of a message ---------------------------------------------------------------------------------------

/// The words that stand in a path when it asks for what is about this workspace.
const ASKS: [(&str, &str); 4] = [
    ("/approvals", "?status=all"),
    ("/channels/{ch}/messages", "?limit=200"),
    ("/work-items", "?limit=100"),
    ("/work-sessions/shared", "?include=jobs"),
];

impl World {
    /// Every answer a person can get: each GET route of the server under the workspace, with what there is put in for its
    /// ids. A route that wants something else (a picture, a login) is left out.
    async fn everything(
        &self,
        who: &Person,
        calls: &[Uuid],
        words: &[&String],
    ) -> Vec<(String, String)> {
        let ids = async |sql: &str| -> Vec<String> {
            sqlx::query_scalar(sql)
                .bind(self.ws)
                .fetch_all(&self.su)
                .await
                .expect("ids")
        };
        let known: Vec<(&str, Vec<String>)> = vec![
            ("{ch}", vec![self.room.to_string()]),
            ("{channel}", vec![self.room.to_string()]),
            ("{message}", calls.iter().map(Uuid::to_string).collect()),
            ("{root}", calls.iter().map(Uuid::to_string).collect()),
            (
                "{agent}",
                vec![self.script.id.to_string(), self.bot.id.to_string()],
            ),
            ("{member}", vec![self.member.id.to_string()]),
            (
                "{run}",
                ids("SELECT id::text FROM agent_run WHERE workspace_id = $1").await,
            ),
            (
                "{approval}",
                ids("SELECT id::text FROM approval WHERE workspace_id = $1").await,
            ),
            (
                "{number}",
                ids("SELECT number::text FROM work_item WHERE workspace_id = $1").await,
            ),
            (
                "{connection}",
                ids("SELECT id::text FROM hosted_agent_connection WHERE workspace_id = $1").await,
            ),
        ];
        let mut paths = Vec::new();
        for line in include_str!("../route_inventory.tsv").lines() {
            let mut columns = line.split('\t');
            let (Some("GET"), Some(route)) = (columns.next(), columns.next()) else {
                continue;
            };
            let Some(route) = route.strip_prefix("/v1/workspaces/{ws}/") else {
                continue;
            };
            let route = format!("/{route}").replace("/messages/{id}", "/messages/{message}");
            let asks = ASKS.iter().find(|(path, _)| *path == route);
            let mut found = vec![route.clone() + asks.map_or("", |(_, query)| query)];
            for (name, values) in &known {
                found = found
                    .into_iter()
                    .flat_map(|path| match path.contains(name) {
                        true => values.iter().map(|id| path.replace(name, id)).collect(),
                        false => vec![path],
                    })
                    .collect();
            }
            paths.extend(found.into_iter().filter(|path| !path.contains('{')));
        }
        paths.extend(
            words
                .iter()
                .map(|word| format!("/search/messages?q={word}")),
        );
        assert!(paths.len() > 120, "every route is asked: {}", paths.len());
        let mut answers = Vec::new();
        for path in paths {
            let asked = self.call(&who.jwt, Method::GET, &path, None);
            let reply = tokio::time::timeout(Duration::from_secs(20), asked)
                .await
                .unwrap_or_else(|_| panic!("{path} never ends"));
            answers.push((path, reply.text));
        }
        answers
    }

    /// Which of them say which of the words. The numbers in the paths are left out.
    async fn saying(
        &self,
        who: &Person,
        calls: &[Uuid],
        words: &[&String],
    ) -> BTreeSet<(String, String)> {
        let nameless = |path: &str| {
            let path = path.split('?').next().unwrap_or_default().to_string();
            path.split('/')
                .map(|part| match Uuid::parse_str(part) {
                    Ok(_) => "*",
                    Err(_) if part.parse::<i64>().is_ok() => "*",
                    Err(_) => part,
                })
                .collect::<Vec<_>>()
                .join("/")
        };
        let answers = self.everything(who, calls, words).await;
        let mut said = BTreeSet::new();
        for (path, text) in answers {
            for word in words.iter().filter(|word| text.contains(word.as_str())) {
                said.insert((nameless(&path), word.to_string()));
            }
        }
        said
    }
}

/// Where the words may still be: what the desk itself keeps for 30 days, and what ADR-0241 §10 names (the mailbox of the
/// other processes and the audit trail).
const MAY_KEEP: [&str; 3] = ["audit_log", "moderation_report", "outbox"];

const NOWHERE: [&str; 0] = [];

/// The rows anywhere else that hold the word, each with the name of its table in front.
async fn left_in(w: &World, word: &str) -> Vec<String> {
    let mut rows = Vec::new();
    for (table, _) in mentions(&w.su, word).await {
        if MAY_KEEP.contains(&table.as_str()) {
            continue;
        }
        let found: Vec<String> = sqlx::query_scalar(&format!(
            "SELECT '{table} ' || t::text FROM {table} t WHERE t::text ILIKE '%{word}%'"
        ))
        .fetch_all(&w.su)
        .await
        .expect("the rows");
        rows.extend(found);
    }
    rows
}

/// What was said in a room, and copied out of it to wherever the server copies.
struct Said {
    /// A call that also names a person, with a link and a file. An agent answered it and a piece of work is named after it.
    call: Uuid,
    reply: Uuid,
    link: Uuid,
    file: Uuid,
    /// A second call. The agent wants to do something and asked for it with a card, which nobody has decided.
    second: Uuid,
    waiting: Uuid,
    approval: Uuid,
    card: Uuid,
    asked: String,
    answered: String,
    linked: String,
    named: String,
    wanted: String,
    carded: String,
}

impl Said {
    fn words(&self) -> [&String; 5] {
        [
            &self.asked,
            &self.answered,
            &self.carded,
            &self.linked,
            &self.wanted,
        ]
    }
}

async fn said(w: &World) -> Said {
    let (asked, answered, carded, linked, wanted) = (
        word("asked"),
        word("answered"),
        word("carded"),
        word("linked"),
        word("wanted"),
    );
    let body = format!(
        "@{} <@{}> {asked} https://example.com/{linked}",
        w.script.handle, w.admin.id
    );
    let call = w.say(&w.member.jwt, w.room, None, &body).await;
    let run = w.run_called_by(call).await;
    exec(&w.su, &format!(
        "SELECT agent_run_event_append('{0}', '{run}', kind, stage, NULL, NULL, NULL) \
           FROM (VALUES (1, 'claimed', NULL), (2, 'stage', 'one'), (3, 'stage', 'two')) AS e(n, kind, stage) ORDER BY n; \
         UPDATE agent_run SET status = 'running', started_at = now() WHERE id = '{run}';",
        w.ws
    ))
    .await;
    momo_server::work_item_follow::follow_once(&w.app)
        .await
        .expect("follow");
    exec(
        &w.su,
        &format!("UPDATE agent_run SET status = 'queued', started_at = NULL WHERE id = '{run}'"),
    )
    .await;
    work(Model::that_says(&format!("so {answered} it is"))).await;
    let reply: Uuid = one(
        &w.su,
        &format!("SELECT id FROM message WHERE run_id = '{run}' AND body LIKE '%{answered}%'"),
    )
    .await;
    let (ws, room) = (w.ws, w.room);
    exec(&w.su, &format!(
        "INSERT INTO message_unfurl (workspace_id, channel_id, message_id, url_key, source_url, status, title, description, domain, image_proxy_key, image_url, fetched_at) \
           VALUES ('{ws}', '{room}', '{call}', 'https://example.com/{linked}', 'https://example.com/{linked}', 'ok', '{linked}', '{linked}', 'example.com', 'k', 'https://example.com/{linked}.png', now()) \
         ON CONFLICT (message_id, url_key) DO UPDATE SET status = 'ok', title = EXCLUDED.title, image_proxy_key = 'k', image_url = EXCLUDED.image_url;"
    ))
    .await;
    let link: Uuid = one(
        &w.su,
        &format!("SELECT id FROM message_unfurl WHERE message_id = '{call}'"),
    )
    .await;
    // And a file with a name of its own.
    let named = word("named");
    let drive = StubDriveArchive::new("");
    let (file, _) = w.file_on(&drive, call, w.member.id).await;
    exec(
        &w.su,
        &format!("UPDATE attachment SET name = '{named}.png' WHERE id = '{file}'"),
    )
    .await;
    for token in [&w.member.jwt, &w.admin.jwt] {
        let pin = format!("/messages/{call}/pin");
        w.call(token, Method::PUT, &pin, None).await;
    }
    exec(&w.su, &format!(
        "UPDATE agent_profile SET enabled_tools = '[\"work.session.end\"]' WHERE agent_member_id = '{}'",
        w.script.id
    ))
    .await;
    let second = w
        .say(
            &w.member.jwt,
            w.room,
            None,
            &format!("@{} {wanted}", w.script.handle),
        )
        .await;
    work(Arc::new(Model {
        asks_for: Some(json!({"session_id": Uuid::new_v4(), "why": carded}).to_string()),
        ..Model::default()
    }))
    .await;
    let waiting = w.run_called_by(second).await;
    let (approval, card): (Uuid, Uuid) =
        sqlx::query_as("SELECT id, request_message_id FROM approval WHERE run_id = $1")
            .bind(waiting)
            .fetch_one(&w.su)
            .await
            .expect("a card");
    // A card can ask for work on somebody's computer as well. What it asks for stands in that ledger too.
    let ledger = Uuid::new_v4();
    w.fill_in(CAME_IN, call, Uuid::new_v4(), &asked).await;
    exec(&w.su, &format!(
        "INSERT INTO work_host (id, workspace_id, scope, owner_member_id, type, display_name, public_key) \
           VALUES ('{ledger}', '{ws}', 'workspace', '{0}', 'workd', 'computer', encode(sha256('{ledger}'), 'base64')); \
         INSERT INTO work_control (id, workspace_id, channel_id, requester_member_id, target_host_id, kind, payload, status, approval_message_id) \
           VALUES ('{ledger}', '{ws}', '{room}', '{1}', '{ledger}', 'spawn', '{{\"tool\": \"claude\", \"label\": \"{carded}\"}}', 'pending_approval', '{card}');",
        w.owner.id, w.script.id
    ))
    .await;
    Said {
        call,
        reply,
        link,
        file,
        second,
        waiting,
        approval,
        card,
        asked,
        answered,
        linked,
        named,
        wanted,
        carded,
    }
}

/// The message `{m}` came in from another service, which had `{w}` to say. `{r}` is the id of every row of it.
const CAME_IN: &str =
    "INSERT INTO member (id, workspace_id, kind, display_name, handle) VALUES ('{r}', '{ws}', 'agent', 'hook', 'hook-{r}'); \
     INSERT INTO audit_log (id, workspace_id, actor_member_id, action) VALUES ('{r}', '{ws}', '{who}', 'webhook.issued'); \
     INSERT INTO workspace_plugin_install (id, workspace_id, plugin_id, installed_by, installed_audit_id) \
       VALUES ('{r}', '{ws}', 'external_webhook', '{who}', '{r}'); \
     INSERT INTO webhook_installation (id, workspace_id, channel_id, plugin_install_id, author_member_id, mode, label, created_by, created_audit_id) \
       VALUES ('{r}', '{ws}', '{room}', '{r}', '{r}', 'raw_json', 'hook', '{who}', '{r}'); \
     INSERT INTO webhook_receipt (id, workspace_id, installation_id, mode, body_sha256, dedupe_window_start, client_msg_id, message_id, message_seq) \
       SELECT '{r}', '{ws}', '{r}', 'raw_json', 'sha256:' || encode(sha256('{r}'), 'hex'), now(), client_msg_id, id, seq FROM message WHERE id = '{m}'; \
     INSERT INTO webhook_raw_payload (workspace_id, channel_id, installation_id, receipt_id, message_id, payload_json, payload_bytes, expires_at) \
       VALUES ('{ws}', '{room}', '{r}', '{r}', '{m}', '{\"text\": \"{w}\"}', 9, now() + interval '30 days')";

impl World {
    /// Run `sql` with its names filled in: `{m}` is a message, `{r}` an id and `{w}` a word.
    async fn fill_in(&self, sql: &str, message: Uuid, id: Uuid, word: &str) {
        let names = [
            ("{m}", message),
            ("{r}", id),
            ("{ws}", self.ws),
            ("{room}", self.room),
            ("{agent}", self.script.id),
            ("{who}", self.member.id),
        ];
        let sql = names
            .iter()
            .fold(sql.replace("{w}", word), |sql, (name, id)| {
                sql.replace(name, &id.to_string())
            });
        exec(&self.su, &sql).await;
    }

    /// The agent wrote what it wants to do into the room as well, in a line of its own.
    async fn beside(&self, run: Uuid) -> Uuid {
        one(
            &self.su,
            &format!("SELECT id FROM message WHERE run_id = '{run}' AND type = 'tool_call'"),
        )
        .await
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_answers_with_the_words_of_a_message_that_was_taken_down() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let said = said(&w).await;
    let Said {
        call,
        reply,
        link,
        file,
        second,
        waiting,
        approval,
        card,
        ref carded,
        ..
    } = said;
    let room = w.room;

    // Control: every one of these is said somewhere now.
    let calls = [call, second, reply, card];
    let words = said.words();
    let and_the_file: Vec<&String> = words.into_iter().chain([&said.named]).collect();
    let mut heard = BTreeSet::new();
    for who in [&w.member, &w.admin] {
        heard.extend(w.saying(who, &calls, &and_the_file).await);
    }
    let places: BTreeSet<&str> = heard.iter().map(|(path, _)| path.as_str()).collect();
    for expected in [
        "/channels/*/messages",
        "/channels/*/pins",
        "/channels/*/preview",
        "/agents/*/runs",
        "/agent-runs",
        "/agent-runs/*",
        "/approvals",
        "/conversations/latest",
        "/inbox",
        "/search/messages",
        "/work-items",
        "/work-items/*",
        "/work-sessions/shared",
        "/messages/*/unfurls",
    ] {
        assert!(
            places.contains(expected),
            "{expected} says nothing: {places:?}"
        );
    }
    for word in &and_the_file {
        assert!(heard.iter().any(|(_, heard)| heard == *word), "{word}");
    }
    let image = format!("/unfurls/{link}/image");
    for word in words {
        assert!(!left_in(&w, word).await.is_empty(), "{word}");
    }

    let lines = w.lines_in(w.room).await;
    let last: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
    w.take_down(card).await;
    // The line beside it stays until somebody reports it too: a case is about one message.
    let beside = w.beside(waiting).await;
    let left = left_in(&w, carded).await;
    assert!(
        left.len() == 1 && left[0].contains(&beside.to_string()),
        "{left:?}"
    );
    for target in [beside, call, second, reply] {
        w.take_down(target).await;
    }

    for word in words {
        assert_eq!(left_in(&w, word).await, NOWHERE, "{word}");
        // Nothing that was sent out about it quotes it once more.
        let sent: Vec<String> = sqlx::query_scalar(
            "SELECT payload::text FROM outbox WHERE id > $1 AND payload::text LIKE '%' || $2 || '%'",
        )
        .bind(last)
        .bind(word)
        .fetch_all(&w.su)
        .await
        .expect("what went out");
        assert_eq!(sent, NOWHERE, "{word}");
    }
    // The file itself stays for as long as a case holds it. Nobody can open it or read its name.
    for who in [&w.member, &w.admin, &w.owner] {
        assert_eq!(w.saying(who, &calls, &and_the_file).await, BTreeSet::new());
        let open = format!("/channels/{room}/attachments/{file}/content");
        let opened = w.call(&who.jwt, Method::GET, &open, None).await;
        assert_eq!(opened.status, 404, "{}", opened.text);
    }
    assert_eq!(w.lines_in(w.room).await, lines, "no new line in the room");
    assert_eq!(
        w.call(&w.member.jwt, Method::GET, &image, None)
            .await
            .status,
        404
    );
    let titles: Vec<String> =
        sqlx::query_scalar("SELECT title_source FROM work_item WHERE workspace_id = $1")
            .bind(w.ws)
            .fetch_all(&w.su)
            .await
            .expect("titles");
    assert_eq!(titles, ["removed"]);

    // Nothing goes on because of the card that is gone.
    w.cannot_be_approved(&w.owner, approval).await;
    assert_eq!(w.ended(waiting).await.0, "cancelled");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_card_that_was_taken_down_cannot_be_pressed_and_stays_hidden() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // The agent may not read here yet, so the call raises a card that only the people of the room may see.
    let call = format!("@{} look at this", w.bot.handle);
    w.say(&w.admin.jwt, w.hall, None, &call).await;
    let (approval, card, waiting): (Uuid, Uuid, Uuid) = sqlx::query_as(
        "SELECT id, request_message_id, run_id FROM approval WHERE workspace_id = $1",
    )
    .bind(w.ws)
    .fetch_one(&w.su)
    .await
    .expect("one card");
    let inside = [&w.owner, &w.admin, &w.other_admin];
    let outside = [&w.member, &w.other_member, &w.guest];
    let shown = async |who: &Person| {
        let list = w
            .call(&who.jwt, Method::GET, "/approvals?status=all", None)
            .await;
        list.text.contains(&approval.to_string())
    };

    let letters = async |who: &Person| {
        let missing = Uuid::new_v4();
        let said = |mut reply: Reply| {
            reply.body["approvalId"] = json!("*");
            reply.body["decidedAtMs"] = json!(0);
            (reply.status, reply.body)
        };
        let theirs = said(w.approve(who, approval).await);
        assert_eq!(theirs, said(w.approve(who, missing).await));
        theirs.0
    };
    for who in inside {
        assert!(shown(who).await);
    }
    for who in outside {
        assert!(!shown(who).await);
        assert_eq!(letters(who).await, 404);
    }

    w.report(&w.other_admin, &message(card)).await;
    let case = w.case(card).await;
    let done = w.press(&w.owner, case, button("delete_message")).await;
    assert_eq!(done.status, 200, "{}", done.text);

    // The call is still there. What waited for the card does not wait any longer.
    let (status, _, error) = w.ended(waiting).await;
    assert_eq!(
        (status.as_str(), error),
        ("cancelled", json!({"code": "message_deleted"}))
    );
    for who in inside {
        assert!(shown(who).await);
        w.cannot_be_approved(who, approval).await;
    }
    for who in outside {
        assert!(!shown(who).await, "a card nobody outside could see");
        assert_eq!(letters(who).await, 404);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_the_message_called_stops_without_a_word_in_the_room() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    // One waits for the worker, one waits for the agent that runs outside, one is on it already.
    let mut calls = Vec::new();
    for (handle, taken) in [
        (&w.script.handle, false),
        (&w.bot.handle, false),
        (&w.bot.handle, true),
    ] {
        let call = w
            .say(&w.member.jwt, w.room, None, &format!("@{handle} help"))
            .await;
        if taken {
            // Two jobs of the agent wait. Both are taken, and the first one is given up again below.
            w.tool("oort_jobs_claim", json!({"limit": 10})).await;
        }
        calls.push((call, w.run_called_by(call).await));
    }
    let lines = w.lines_in(w.room).await;
    for (call, run) in calls {
        let last: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
        let seen: chrono::DateTime<chrono::Utc> = one(&w.su, "SELECT clock_timestamp()").await;
        w.take_down(call).await;
        let (status, _, error) = w.ended(run).await;
        assert_eq!(
            (status.as_str(), error),
            ("cancelled", json!({"code": "message_deleted"}))
        );
        // Nothing that is sent out or written down about the run says that somebody reported something. What the desk and the
        // reporter are told is `moderation_cases_pg`'s.
        let about: Vec<String> = sqlx::query_scalar(
            "SELECT payload::text FROM outbox WHERE id > $1 AND workspace_id = $3 \
                AND kind <> 'push_system' AND payload #>> '{data,type}' IS DISTINCT FROM 'moderation.changed' \
             UNION ALL \
             SELECT concat_ws(' ', action, detail) FROM audit_log WHERE created_at >= $2 AND workspace_id = $3 AND action NOT LIKE 'moderation.%'",
        )
        .bind(last)
        .bind(seen)
        .bind(w.ws)
        .fetch_all(&w.su)
        .await
        .expect("what went out");
        assert!(!about.is_empty());
        for line in about {
            let line = line.to_lowercase();
            for word in ["moderation", "report", "신고", "desk"] {
                assert!(!line.contains(word), "{word}: {line}");
            }
        }
    }
    work(Model::that_says("an answer nobody asked for")).await;
    let claimed = w.tool("oort_jobs_claim", json!({"limit": 10})).await;
    assert_eq!(claimed["jobs"], json!([]), "{claimed}");
    assert_eq!(w.lines_in(w.room).await, lines);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_agent_that_was_being_asked_in_stays_out() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let third = w.reader().await;
    let people = [w.member.id, w.other_member.id, third.id];
    // The call that asked for it goes, or one of the two cards, or (it is no call) the line that says a new group invited it.
    for what in ["the call", "a card", "the line"] {
        let words = word("come");
        if what == "the line" {
            let group = json!({"memberIds": [people[1], people[2], w.script.id], "clientRequestId": Uuid::new_v4()});
            let made = w
                .call(&w.member.jwt, Method::POST, "/dms/groups", Some(group))
                .await;
            assert!(made.status < 300, "{}", made.text);
        } else {
            let room = channel(&w.su, w.ws, "dm", &people).await;
            let call = format!("@{} {words}", w.script.handle);
            w.say(&w.member.jwt, room, None, &call).await;
        }
        let (request, trigger): (Uuid, Uuid) = sqlx::query_as(
            "SELECT id, trigger_message_id FROM dm_agent_admission WHERE workspace_id = $1 AND admitted_at IS NULL AND revoked_at IS NULL",
        )
        .bind(w.ws)
        .fetch_one(&w.su)
        .await
        .expect("one request");
        let cards: Vec<(Uuid, Uuid, Uuid, Uuid)> = sqlx::query_as(
            "SELECT id, request_message_id, run_id, (payload #>> '{action,pins,target}')::uuid FROM approval \
              WHERE payload ->> 'dm_admission_id' = $1 ORDER BY id",
        )
        .bind(request.to_string())
        .fetch_all(&w.su)
        .await
        .expect("cards");
        assert_eq!(cards.len(), 2, "{what}");
        let target = if what == "a card" {
            cards[0].1
        } else {
            trigger
        };
        w.report(&w.other_member, &message(target)).await;
        let case = w.case(target).await;
        let done = w
            .press(&w.other_admin, case, button("delete_message"))
            .await;
        assert_eq!(done.status, 200, "{what}: {}", done.text);

        let run = cards[0].2;
        if what == "the line" {
            // Nobody took the invitation back.
            assert_eq!(w.ended(run).await.0, "awaiting_approval");
            continue;
        }
        let (status, _, error) = w.ended(run).await;
        assert_eq!(
            (status.as_str(), error),
            ("cancelled", json!({"code": "message_deleted"})),
            "{what}"
        );
        let open: bool = one(
            &w.su,
            &format!("SELECT revoked_at IS NULL FROM dm_agent_admission WHERE id = '{request}'"),
        )
        .await;
        assert!(!open, "{what}");
        for (approval, card, _, asked) in cards {
            let who = if asked == third.id {
                &third
            } else {
                &w.other_member
            };
            w.cannot_be_approved(who, approval).await;
            let shown: Option<String> = one(
                &w.su,
                &format!("SELECT props ->> 'status' FROM message WHERE id = '{card}'"),
            )
            .await;
            let expected = (card != target).then_some("cancelled");
            assert_eq!(shown.as_deref(), expected, "{what}");
        }
        let seated: i64 = one(&w.su, &format!(
            "SELECT count(*) FROM membership m JOIN dm_agent_admission d ON d.channel_id = m.channel_id WHERE d.id = '{request}' AND m.member_id = '{}'",
            w.script.id
        ))
        .await;
        assert_eq!(seated, 0);
        if what == "the call" {
            assert_eq!(left_in(&w, &words).await, NOWHERE);
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_answer_that_ends_after_its_message_is_gone_leaves_no_words() {
    let _guard = test_lock().await;
    let nothing = json!({"code": "message_deleted"});

    // The worker: the model has said half of it when the message goes, and says the rest afterwards.
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let words = word("late");
    let go = Arc::new(Notify::new());
    let call = format!("@{} think about it", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &call).await;
    let run = w.run_called_by(call).await;
    let turn = tokio::spawn(work(Arc::new(Model {
        says: format!("this is {words}"),
        halfway: Some(Arc::clone(&go)),
        ..Model::default()
    })));
    let growing = w.growing(run, &words).await;
    w.take_down(growing).await;
    let props = async || -> Value {
        one(
            &w.su,
            &format!("SELECT props FROM message WHERE id = '{growing}'"),
        )
        .await
    };
    let then = props().await;
    go.notify_one();
    turn.await.expect("the turn ends");
    let (status, output, error) = w.ended(run).await;
    assert_eq!((status.as_str(), &error), ("cancelled", &nothing));
    assert!(!output.to_string().contains(&words), "{output}");
    assert_eq!(left_in(&w, &words).await, NOWHERE);
    assert_eq!(
        props().await,
        then,
        "nothing was written into it afterwards"
    );

    // The call goes while its answer is half written. What is there stays, for it is a line of its own. The rest does not come.
    let (half, rest) = (word("half"), word("rest"));
    let go = Arc::new(Notify::new());
    let call = format!("@{} go on", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &call).await;
    let run = w.run_called_by(call).await;
    let turn = tokio::spawn(work(Arc::new(Model {
        says: format!("this is {half}"),
        halfway: Some(Arc::clone(&go)),
        rest: format!(" and {rest}"),
        ..Model::default()
    })));
    let growing = w.growing(run, &half).await;
    w.take_down(call).await;
    go.notify_one();
    turn.await.expect("the turn ends");
    let stays: String = one(&w.su, &format!(
        "SELECT concat_ws(' / ', body, props #>> '{{momo.stream,streaming}}', props #>> '{{momo.stream,outcome}}') FROM message WHERE id = '{growing}'"
    ))
    .await;
    assert_eq!(stays, format!("this is {half} / false / cancelled"));
    assert_eq!(left_in(&w, &rest).await, NOWHERE);

    // The model has not said a word when the call goes. Then it answers, or wants to do something. Neither reaches the room:
    // a message of the agent would quote the call.
    exec(&w.su, &format!(
        "UPDATE agent_profile SET enabled_tools = '[\"work.session.end\"]' WHERE agent_member_id = '{}'",
        w.script.id
    ))
    .await;
    for when in ["answers", "asks", "answers while it goes"] {
        let asks = when == "asks";
        let (asked, words) = (word("call"), word("first"));
        let go = Arc::new(Notify::new());
        let call = format!("@{} {asked}", w.script.handle);
        let call = w.say(&w.member.jwt, w.room, None, &call).await;
        let run = w.run_called_by(call).await;
        let lines = w.lines_in(w.room).await;
        let turn = tokio::spawn(work(Arc::new(Model {
            says: if asks {
                String::new()
            } else {
                format!("this is {words}")
            },
            asks_for: asks.then(|| json!({"session_id": Uuid::new_v4(), "why": words}).to_string()),
            silent: Some(Arc::clone(&go)),
            ..Model::default()
        })));
        while w.ended(run).await.0 != "running" {
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        if when == "answers while it goes" {
            // The delete has the run and the message and waits for one more row. Now the worker wants to write.
            exec(&w.su, &format!(
                "INSERT INTO message_unfurl (workspace_id, channel_id, message_id, url_key, source_url, status, fetched_at) \
                   VALUES ('{}', '{}', '{call}', 'https://example.com', 'https://example.com', 'failed', now())",
                w.ws, w.room
            ))
            .await;
            let mut other = w.su.begin().await.expect("begin");
            sqlx::query("SELECT 1 FROM message_unfurl WHERE message_id = $1 FOR UPDATE")
                .bind(call)
                .execute(&mut *other)
                .await
                .expect("hold the card");
            let meanwhile = async {
                w.waiting(1).await;
                go.notify_one();
                w.waiting(2).await;
                other.rollback().await.expect("let go");
            };
            tokio::join!(w.take_down(call), meanwhile);
        } else {
            w.take_down(call).await;
            go.notify_one();
        }
        turn.await.expect("the turn ends");
        assert_eq!(w.ended(run).await.2, nothing, "{when}");
        assert_eq!(w.lines_in(w.room).await, lines, "{when}");
        for word in [&asked, &words] {
            assert_eq!(left_in(&w, word).await, NOWHERE, "{when}");
        }
    }

    // An agent that runs outside: the call is taken down while it works.
    let words = word("outside");
    let call = w
        .say(
            &w.member.jwt,
            w.room,
            None,
            &format!("@{} help", w.bot.handle),
        )
        .await;
    let run = w.run_called_by(call).await;
    let lease = w.claim().await;
    w.take_down(call).await;
    let lines = w.lines_in(w.room).await;
    let body = format!("this is {words}");
    for (tool, arguments) in [
        (
            "oort_message_post",
            json!({"channelId": w.room, "clientMsgId": Uuid::new_v4(), "body": body, "leaseHandle": lease}),
        ),
        (
            "oort_run_complete",
            json!({"leaseHandle": lease, "status": "succeeded", "body": body}),
        ),
        (
            "oort_run_complete",
            json!({"leaseHandle": lease, "status": "failed", "body": body}),
        ),
    ] {
        let said = w.try_tool(tool, arguments).await;
        assert!(
            said.get("error").is_some() || said["result"]["isError"] == json!(true),
            "{tool}: {said}"
        );
    }
    assert_eq!(w.ended(run).await.2, nothing);
    assert_eq!(w.lines_in(w.room).await, lines);
    assert_eq!(left_in(&w, &words).await, NOWHERE);

    // An app that took the job in gateway mode.
    let w = World::new().await.behind_a_gateway().await;
    let words = word("app");
    let made = w
        .call(
            &w.owner.jwt,
            Method::POST,
            &format!("/agents/{}/credentials", w.script.id),
            Some(json!({"label": "an app"})),
        )
        .await;
    assert_eq!(made.status, 201, "{}", made.text);
    let key = made.body["token"].as_str().expect("a key").to_string();
    let call = w
        .say(
            &w.member.jwt,
            w.room,
            None,
            &format!("@{} help", w.script.handle),
        )
        .await;
    let run = w.run_called_by(call).await;
    let waiting = format!("/agents/{}/gateway/jobs/pending", w.script.id);
    let waiting = w.call(&key, Method::GET, &waiting, None).await;
    let job = waiting.body["jobs"][0].clone();
    w.take_down(call).await;
    let lines = w.lines_in(w.room).await;
    for status in ["succeeded", "failed"] {
        let report = json!({"job_id": job["id"], "lease_id": job["leaseId"], "status": status,
                            "body": format!("this is {words}"), "error": {"code": "x", "message": words}});
        let path = format!("/agent-runs/{run}/gateway/complete");
        let ended = w.call(&key, Method::POST, &path, Some(report)).await;
        assert!(ended.status >= 400, "{status}: {}", ended.text);
    }
    assert_eq!(w.ended(run).await.2, nothing);
    assert_eq!(w.lines_in(w.room).await, lines);
    assert_eq!(left_in(&w, &words).await, NOWHERE);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_call_that_is_just_being_made_is_stopped_too() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let words = word("asked");
    let call = format!("@{} {words}", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &call).await;
    // Another agent is being called with the same message, and that is not finished when the delete begins.
    let mut other = w.su.begin().await.expect("begin");
    let late: Uuid = sqlx::query_scalar(
        "INSERT INTO agent_run (workspace_id, agent_member_id, channel_id, trigger_message_id, idempotency_key, status, depth, input) \
           VALUES ($1, $2, $3, $4, $5, 'queued', 0, jsonb_build_object('prompt', $6::text)) RETURNING id",
    )
    .bind(w.ws)
    .bind(w.bot.id)
    .bind(w.room)
    .bind(call)
    .bind(format!("mention:{call}:{}", w.bot.id))
    .bind(&words)
    .fetch_one(&mut *other)
    .await
    .expect("one more run");
    let finish = async {
        w.waiting(1).await;
        other.commit().await.expect("commit");
    };
    tokio::join!(w.take_down(call), finish);
    let (status, _, error) = w.ended(late).await;
    assert_eq!(
        (status.as_str(), error),
        ("cancelled", json!({"code": "message_deleted"}))
    );
    assert_eq!(left_in(&w, &words).await, NOWHERE);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nothing_writes_into_a_message_that_is_gone() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (gone, here) = (
        w.say(&w.member.jwt, w.room, None, "one").await,
        w.say(&w.member.jwt, w.room, None, "two").await,
    );
    w.take_down(gone).await;
    let ws = w.ws;
    let words = word("later");
    let props = async |id: Uuid| -> Value {
        one(
            &w.su,
            &format!("SELECT props FROM message WHERE id = '{id}'"),
        )
        .await
    };
    let before = props(gone).await;
    for id in [gone, here] {
        let patch = json!({"title": words});
        let card = patch.to_string();
        let (patched, pruned, told) = momo_db::with_tenant_tx(&w.app, ws, move |conn| {
            Box::pin(async move {
                let patched =
                    momo_messaging::patch_message_props_in_tx(conn, ws, id, &patch).await?;
                let pruned = momo_messaging::patch_and_prune_message_props_in_tx(
                    conn,
                    ws,
                    id,
                    &patch,
                    &["status"],
                )
                .await?;
                momo_t3::update_session_card_props_in_tx(conn, ws, id, &card)
                    .await
                    .expect("the card of a session");
                let told = momo_messaging::emit_message_edited_in_tx(
                    conn,
                    ws,
                    id,
                    momo_messaging::EditedFrameRefs::OmitForNonAppRole,
                )
                .await?;
                Ok((patched, pruned, told))
            })
        })
        .await
        .expect("write");
        let live = id == here;
        assert_eq!((patched, pruned, told), (live, live, live));
    }
    assert_eq!(props(gone).await, before);
    assert_eq!(props(here).await, json!({"title": words}));
}

/// A page that is read slowly.
struct Slow {
    asked: Notify,
    go: Notify,
    title: String,
}

#[async_trait::async_trait]
impl UnfurlHttp for Slow {
    async fn fetch(&self, url: &str, _kind: FetchKind) -> Result<Fetched, FetchError> {
        self.asked.notify_one();
        self.go.notified().await;
        Ok(Fetched {
            final_url: url.to_string(),
            content_type: "text/html".into(),
            body: format!("<meta property=\"og:title\" content=\"{}\">", self.title).into_bytes(),
        })
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_link_that_is_still_being_read_gets_no_card() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let cards = async |id: Uuid| -> i64 {
        one(
            &w.su,
            &format!("SELECT count(*) FROM message_unfurl WHERE message_id = '{id}'"),
        )
        .await
    };
    // The page comes back when the message is gone, while it is going, and (control) when it is still there.
    for when in ["gone", "going", "here"] {
        exec(
            &w.su,
            "UPDATE unfurl_job SET status = 'skipped' WHERE status IN ('pending', 'processing')",
        )
        .await;
        let title = word("page");
        let page = Arc::new(Slow {
            asked: Notify::new(),
            go: Notify::new(),
            title: title.clone(),
        });
        let line = format!("https://example.com/{title}");
        let line = w.say(&w.member.jwt, w.room, None, &line).await;
        let worker = UnfurlWorker::new(
            w.su.clone(),
            Arc::clone(&page),
            UnfurlConfig::for_tests(database_url(), true),
        );
        let reading = tokio::spawn(async move { worker.drain_once().await });
        page.asked.notified().await;
        match when {
            "gone" => w.take_down(line).await,
            "going" => {
                let (ws, by) = (w.ws, w.other_admin.id);
                let (held, finish) = (Arc::new(Notify::new()), Arc::new(Notify::new()));
                let (is_held, may_finish) = (Arc::clone(&held), Arc::clone(&finish));
                let app = w.app.clone();
                let deleting = tokio::spawn(async move {
                    momo_db::with_tenant_tx(&app, ws, move |conn| {
                        Box::pin(async move {
                            momo_messaging::lock_message_in_tx(conn, line).await?;
                            momo_unfurl::forget_cards_in_tx(conn, ws, line, by).await?;
                            momo_messaging::take_down_message_in_tx(conn, ws, line).await?;
                            is_held.notify_one();
                            may_finish.notified().await;
                            Ok(())
                        })
                    })
                    .await
                });
                held.notified().await;
                page.go.notify_one();
                w.waiting(1).await;
                finish.notify_one();
                deleting.await.expect("the delete").expect("the delete");
            }
            _ => {}
        }
        page.go.notify_one();
        let stats = reading.await.expect("the worker").expect("the worker");
        assert_eq!((stats.claimed, stats.failed), (1, 0), "{when}");
        assert_eq!(cards(line).await, i64::from(when == "here"), "{when}");
        let ended: String = one(
            &w.su,
            &format!("SELECT concat_ws(' ', status, last_error) FROM unfurl_job WHERE message_id = '{line}'"),
        )
        .await;
        let expected = if when == "here" {
            "done"
        } else {
            "skipped tombstone"
        };
        assert_eq!(ended, expected, "{when}");
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_the_author_deleted_first_is_emptied_and_the_case_ends() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let words = word("card");
    let card = json!({"clientMsgId": Uuid::new_v4(), "type": "tool_call", "body": "Tool call: search",
                      "props": {"name": "search", "label": words, "arguments": words}});
    let card = w.post(&w.member.jwt, w.room, card).await;
    w.report(&w.other_member, &message(card)).await;
    let gone = w.delete(&w.member.jwt, card).await;
    assert_eq!(gone.status, 200, "{}", gone.text);
    assert_eq!(
        left_in(&w, &words).await,
        NOWHERE,
        "an author takes the words of a card along"
    );
    // One that was deleted when a delete still left them there.
    exec(
        &w.su,
        &format!("UPDATE message SET props = '{{\"label\": \"{words}\"}}' WHERE id = '{card}'"),
    )
    .await;
    assert_ne!(left_in(&w, &words).await, NOWHERE);

    let case = w.case(card).await;
    let done = w.press(&w.admin, case, button("delete_message")).await;
    assert_eq!(done.body, json!({"outcome": "message_deleted"}));
    assert_eq!(left_in(&w, &words).await, NOWHERE);
    // It was deleted once, by its author.
    let deleted = w.audits("message.deleted", card).await;
    assert_eq!(deleted.len(), 1);
    assert_eq!(deleted[0].0, Some(w.member.id));
    let told: i64 = one(&w.su, &format!(
        "SELECT count(*) FROM outbox WHERE payload #>> '{{data,type}}' = 'message.deleted' AND payload::text ILIKE '%{card}%'"
    ))
    .await;
    assert_eq!(told, 1);
}

/// ADR-0217 protects system lines from their attributed authors. The desk still
/// removes reported lines, including agent notices accepted as ordinary text.
#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_desk_can_take_down_a_system_line_and_an_adapters_notice() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let system = w
        .say(&w.member.jwt, w.room, None, "the agent was called")
        .await;
    exec(
        &w.su,
        &format!("UPDATE message SET type = 'system' WHERE id = '{system}'"),
    )
    .await;
    assert_eq!(w.delete(&w.member.jwt, system).await.status, 403);
    let notice = w
        .post(
            &w.script.bearer,
            w.room,
            json!({"clientMsgId": Uuid::new_v4(), "type": "system", "body": "a notice"}),
        )
        .await;
    for (id, kind) in [(system, "system"), (notice, "text")] {
        w.take_down(id).await;
        let row = format!("SELECT type::text FROM message WHERE id = '{id}' AND state = 'deleted' AND body IS NULL");
        assert_eq!(one::<String>(&w.su, &row).await, kind);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_message_looks_the_same_whoever_deleted_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let words = word("card");
    let card = json!({"type": "tool_call", "body": "Tool call: search",
                      "props": {"name": "search", "label": words, "arguments": words}});
    let call = json!({"body": format!("<@{}> {words}", w.guest.id)});
    for (post, props) in [
        (card, json!({})),
        (
            call,
            json!({"mention_member_ids": [w.guest.id.to_string().to_uppercase()]}),
        ),
    ] {
        let mut left = Vec::new();
        for by_the_desk in [false, true] {
            let mut post = post.clone();
            post["clientMsgId"] = json!(Uuid::new_v4());
            let line = w.post(&w.member.jwt, w.room, post).await;
            if by_the_desk {
                w.take_down(line).await;
            } else {
                let gone = w.delete(&w.member.jwt, line).await;
                assert_eq!(gone.status, 200, "{}", gone.text);
            }
            let row: Value = one(&w.su, &format!(
                "SELECT to_jsonb(m) - ARRAY['id', 'seq', 'hlc_ts', 'hlc_count', 'client_msg_id', 'created_at', 'updated_at', 'edited_at', 'deleted_at'] \
                   FROM message m WHERE id = '{line}'"
            ))
            .await;
            left.push(row);
        }
        assert_eq!(left[0], left[1]);
        assert_eq!(left[0]["props"], props, "the closed list and nothing else");
        assert_eq!(left_in(&w, &words).await, NOWHERE);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_line_in_a_room_the_desk_is_not_in_goes_too() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    // Whoever handles it never sat in the private channel, and has left the group: for them it starts after all of this.
    let desk = &w.other_admin;
    exec(
        &w.su,
        &format!(
            "INSERT INTO membership (workspace_id, channel_id, member_id, left_at, history_from_seq) VALUES ('{}', '{}', '{}', now(), 1000000)",
            w.ws, w.group, desk.id
        ),
    )
    .await;
    let (private, between) = (word("private"), word("between"));
    let in_private = w.say(&w.admin.jwt, w.closed, None, &private).await;
    let call = format!("@{} {between}", w.bot.handle);
    let in_the_group = w.say(&w.member.jwt, w.group, None, &call).await;
    let run = w.run_called_by(in_the_group).await;
    for (line, room, reporter) in [
        (in_private, w.closed, &w.owner),
        (in_the_group, w.group, &w.admin),
    ] {
        w.report(reporter, &message(line)).await;
        let theirs = format!("SELECT id::text FROM message WHERE id = '{line}'");
        if room == w.group {
            assert_eq!(w.read_as(desk.id, theirs).await, NOWHERE);
        }
        let read = format!("/channels/{room}/messages");
        let read = w.call(&desk.jwt, Method::GET, &read, None).await;
        assert!(read.status >= 400, "they cannot read there: {}", read.text);

        let case = w.case(line).await;
        let done = w.press(desk, case, button("delete_message")).await;
        assert_eq!(
            done.body,
            json!({"outcome": "message_deleted"}),
            "{}",
            done.text
        );
        let state: String = one(
            &w.su,
            &format!("SELECT concat_ws(' ', state, body) FROM message WHERE id = '{line}'"),
        )
        .await;
        assert_eq!(state, "deleted");
        assert_eq!(
            w.audits("message.deleted", line).await[0].0,
            Some(desk.id),
            "whoever handled it, not whoever wrote it"
        );
    }
    assert_eq!(w.ended(run).await.0, "cancelled");
    for words in [&private, &between] {
        assert_eq!(left_in(&w, words).await, NOWHERE);
    }
}

// ---- which cases, and when -------------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn another_case_about_the_same_message_stays_open() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // Nobody knows who asked for this line, so every report of it is a case of its own.
    let said = w.bot_posts(w.room, "something bad", None).await;
    for reporter in [&w.member, &w.other_member] {
        assert!(w.name_hidden(reporter, &message(said)).await);
    }
    let cases: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM moderation_case WHERE target_id = $1")
            .bind(said)
            .fetch_all(&w.su)
            .await
            .expect("cases");
    assert_eq!(cases.len(), 2);
    let first = w.press(&w.admin, cases[0], button("delete_message")).await;
    assert_eq!(first.status, 200, "{}", first.text);
    let open: Vec<Uuid> = sqlx::query_scalar(
        "SELECT id FROM moderation_case WHERE target_id = $1 AND closed_at IS NULL",
    )
    .bind(said)
    .fetch_all(&w.su)
    .await
    .expect("cases");
    assert_eq!(open, [cases[1]]);
    let states: Vec<String> = sqlx::query_scalar(
        "SELECT state FROM moderation_reporter WHERE target_id = $1 ORDER BY state",
    )
    .bind(said)
    .fetch_all(&w.su)
    .await
    .expect("states");
    assert_eq!(states, ["handled", "received"]);
    // The message is gone already. Whoever has the other case ends it all the same.
    let second = w
        .press(&w.other_admin, cases[1], button("delete_message"))
        .await;
    assert_eq!(second.body, json!({"outcome": "message_deleted"}));
    assert_eq!(w.audits("message.deleted", said).await.len(), 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_was_kept_can_be_taken_down_until_it_is_emptied() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let kept = |action: &str| json!({"action": action, "seen": "kept"});
    let mut cases = Vec::new();
    for text in ["one", "two"] {
        let said = w.say(&w.member.jwt, w.room, None, text).await;
        w.report(&w.other_member, &message(said)).await;
        let case = w.case(said).await;
        let reply = w.press(&w.admin, case, button("keep")).await;
        assert_eq!(reply.body, json!({"outcome": "kept"}));
        cases.push((said, case));
    }
    let [(first, case), (second, other)] = cases[..] else {
        panic!("two cases")
    };
    // Whoever still sees it open reads it again, and it is not kept twice.
    for body in [button("delete_message"), button("keep"), kept("keep")] {
        let late = w.press(&w.owner, case, body.clone()).await;
        assert_eq!(answer(&late), (409, "case_closed"), "{body}");
    }
    let done = w.press(&w.owner, case, kept("delete_message")).await;
    assert_eq!(done.body, json!({"outcome": "message_deleted"}));
    let again = w.press(&w.owner, case, kept("delete_message")).await;
    assert_eq!(answer(&again), (409, "case_closed"));

    exec(
        &w.su,
        &format!("UPDATE moderation_case SET opened_at = opened_at - interval '31 days', closed_at = closed_at - interval '31 days' WHERE id = '{other}'"),
    )
    .await;
    let drive: Arc<dyn DriveArchive> = Arc::new(UnavailableDriveArchive);
    purge_once(&w.app, &drive).await.expect("a pass");
    let note = json!({"action": "note", "note": "too late"});
    for body in [kept("delete_message"), button("delete_message"), note] {
        let late = w.press(&w.owner, other, body.clone()).await;
        assert_eq!(answer(&late), (409, "case_closed"), "{body}");
    }
    let states: Vec<String> =
        sqlx::query_scalar("SELECT state::text FROM message WHERE id IN ($1, $2) ORDER BY seq")
            .bind(first)
            .bind(second)
            .fetch_all(&w.su)
            .await
            .expect("messages");
    assert_eq!(states, ["deleted", "sent"]);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_a_person_or_what_they_wrote_leads_to_a_removal() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let answered = w.answer_to(&w.member).await;
    let hooked = {
        // The name a webhook writes under is nobody.
        let hook = seat_agent(&w.su, w.ws, w.owner.id, "hook", false).await.id;
        exec(&w.su, &format!("DELETE FROM agent_profile WHERE agent_member_id = '{hook}'; DELETE FROM token WHERE actor_member_id = '{hook}'; DELETE FROM agent WHERE member_id = '{hook}'")).await;
        w.stored(hook, None, json!({"source": "external_webhook"}), None)
            .await
    };
    for target in [message(answered), message(hooked), member(w.script.id)] {
        w.report(&w.other_member, &target).await;
    }
    let face = w.emoji(w.member.id, None, None).await;
    w.report_emoji(&w.other_member, face, "other").await;
    for target in [answered, hooked, w.script.id, face] {
        let case = w.case(target).await;
        let members: i64 = one(&w.su, "SELECT count(*) FROM workspace_membership").await;
        for with_the_message in [true, false] {
            let refused = w
                .press(&w.other_admin, case, remove(with_the_message))
                .await;
            assert_eq!(answer(&refused), (422, "case_wrong_target"), "{target}");
        }
        assert_eq!(
            one::<i64>(&w.su, "SELECT count(*) FROM workspace_membership").await,
            members
        );
        assert_eq!(w.case(target).await, case, "still open");
    }
    // And what is about a message cannot be done to a person, or to a face.
    w.report(&w.other_member, &member(w.guest.id)).await;
    for (target, actions) in [
        (
            w.guest.id,
            &["delete_message", "restore_expression", "delete_expression"][..],
        ),
        (face, &["delete_message"][..]),
        (answered, &["restore_expression", "delete_expression"][..]),
    ] {
        let case = w.case(target).await;
        for action in actions {
            let refused = w.press(&w.other_admin, case, button(action)).await;
            assert_eq!(answer(&refused), (422, "case_wrong_target"), "{action}");
        }
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_left_already_is_not_removed_again() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let (spoke, quiet, both) = (w.reader().await, w.reader().await, w.reader().await);
    let said = w.say(&spoke.jwt, w.room, None, "something bad").await;
    let left = w.say(&both.jwt, w.room, None, "something else").await;
    for target in [message(said), message(left), member(quiet.id)] {
        w.report(&w.other_member, &target).await;
    }
    for person in [&spoke, &quiet, &both] {
        let path = format!("/members/{}", person.id);
        let gone = w.call(&w.admin.jwt, Method::DELETE, &path, None).await;
        assert_eq!(gone.status, 200, "{}", gone.text);
    }
    // What is written down is what was done.
    for (target, body, outcome, action) in [
        (said, remove(true), "message_deleted", "delete_message"),
        (left, remove(false), "kept", "keep"),
        (quiet.id, remove(false), "kept", "keep"),
    ] {
        let case = w.case(target).await;
        let reply = w.press(&w.other_admin, case, body).await;
        assert_eq!(reply.body, json!({"outcome": outcome}), "{}", reply.text);
        let done: String = one(
            &w.su,
            &format!("SELECT concat(action, message_deleted) FROM moderation_action WHERE case_id = '{case}'"),
        )
        .await;
        assert_eq!(done, format!("{action}f"));
    }
    for (id, state) in [(said, "deleted"), (left, "sent")] {
        let now: String = one(
            &w.su,
            &format!("SELECT state::text FROM message WHERE id = '{id}'"),
        )
        .await;
        assert_eq!(now, state);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_emoji_comes_back_or_goes_for_everybody() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let catalogue = async |who: &Person| {
        let reply = w.call(&who.jwt, Method::GET, "/expressions", None).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let ids: BTreeSet<String> = reply.body["items"]
            .as_array()
            .expect("items")
            .iter()
            .map(|item| item["id"].as_str().expect("an id").to_string())
            .collect();
        (
            ids,
            reply.body["version"]
                .as_str()
                .expect("a version")
                .parse::<i64>()
                .expect("a number"),
        )
    };
    let notices = async |after: i64| -> Vec<Value> {
        sqlx::query_scalar(
            "SELECT payload -> 'data' FROM outbox WHERE id > $1 AND workspace_id = $2 AND payload::text LIKE '%expression.changed%' ORDER BY id",
        )
        .bind(after)
        .bind(w.ws)
        .fetch_all(&w.su)
        .await
        .expect("notices")
    };
    let (back, away, rights) = (
        w.emoji(w.member.id, None, None).await,
        w.emoji(w.member.id, None, None).await,
        w.emoji(w.member.id, None, None).await,
    );
    for (face, reason) in [(back, "other"), (away, "other"), (rights, "copyright")] {
        let reported = w.report_emoji(&w.other_member, face, reason).await;
        assert_eq!(reported.status, 200, "{}", reported.text);
        assert!(!catalogue(&w.member).await.0.contains(&face.to_string()));
    }
    for (face, action, outcome, notice) in [
        (back, "restore_expression", "expression_restored", "edited"),
        (away, "delete_expression", "expression_deleted", "deleted"),
    ] {
        let (_, version) = catalogue(&w.member).await;
        let last: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
        let case = w.case(face).await;
        let reply = w.press(&w.admin, case, button(action)).await;
        assert_eq!(reply.body, json!({"outcome": outcome}), "{}", reply.text);
        let (ids, now) = catalogue(&w.member).await;
        assert_eq!(ids.contains(&face.to_string()), face == back);
        assert_eq!(now, version + 1, "one change");
        let sent = notices(last).await;
        assert_eq!(sent.len(), 2, "{sent:?}");
        assert_eq!(sent[0]["action"], json!(notice));
        assert_eq!(sent[0]["expressionIds"], json!([face]));
        assert_eq!(
            sent[1],
            json!({"type": "expression.changed", "workspaceId": w.ws, "version": now.to_string()})
        );
        let again = w.press(&w.owner, case, button(action)).await;
        assert_eq!(answer(&again), (409, "case_closed"));
    }
    let small: Vec<String> = sqlx::query_scalar(
        "SELECT expression_id::text FROM expression_image WHERE workspace_id = $1 GROUP BY 1",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .expect("pictures");
    assert!(!small.contains(&away.to_string()) && small.contains(&back.to_string()));
    for (face, action) in [(back, "expression.restored"), (away, "expression.deleted")] {
        let by = w.audits(action, face).await;
        assert_eq!(by.len(), 1);
        assert_eq!(by[0].0, Some(w.admin.id));
    }

    // Somebody says it is theirs: it does not come back, and it can stay hidden.
    let case = w.case(rights).await;
    let refused = w.press(&w.admin, case, button("restore_expression")).await;
    assert_eq!(answer(&refused), (422, "case_other_reasons"));
    let kept = w.press(&w.admin, case, button("keep")).await;
    assert_eq!(kept.body, json!({"outcome": "kept"}));
    assert!(!catalogue(&w.member).await.0.contains(&rights.to_string()));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_was_reported_for_a_right_or_a_face_never_comes_back() {
    let _guard = test_lock().await;
    let status = async |w: &World, face: Uuid| -> String {
        let sql = format!("SELECT status FROM expression WHERE id = '{face}'");
        one(&w.su, &sql).await
    };
    // Kept hidden, and the report emptied a month later. Then it is reported once more, for another reason.
    let w = World::new().await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    for (first, comes_back) in [("copyright", false), ("face", false), ("other", true)] {
        let face = w.emoji(w.member.id, None, None).await;
        w.report_emoji(&w.other_member, face, first).await;
        let case = w.case(face).await;
        assert_eq!(w.press(&w.admin, case, button("keep")).await.status, 200);
        w.days_later(face, 31).await;
        purge_once(&w.app, &drive).await.expect("a pass");
        assert_eq!(w.rows_about(face).await, "1 0 1", "no reason is left");
        w.report_emoji(&w.guest, face, "other").await;
        let case = w.case(face).await;
        let back = w.press(&w.admin, case, button("restore_expression")).await;
        if comes_back {
            assert_eq!(back.body, json!({"outcome": "expression_restored"}));
            assert_eq!(status(&w, face).await, "active");
        } else {
            assert_eq!(answer(&back), (422, "case_other_reasons"), "{first}");
            assert_eq!(status(&w, face).await, "hidden");
        }
    }
    // One report too many for a day leaves nothing, not even that.
    let busy = w.reader().await;
    exec(&w.su, &format!(
        "INSERT INTO moderation_reporter (workspace_id, reporter_id, member_id, state, reported_at) \
           SELECT '{}', '{}', '{}', 'handled', now() FROM generate_series(1, 20)",
        w.ws, busy.id, w.member.id
    ))
    .await;
    let face = w.emoji(w.member.id, None, None).await;
    assert_eq!(w.report_emoji(&busy, face, "face").await.status, 429);
    let now =
        format!("SELECT concat_ws(' ', status, stays_hidden) FROM expression WHERE id = '{face}'");
    assert_eq!(one::<String>(&w.su, &now).await, "active f");

    // The one person at the desk drew it, so nobody could see the first report and nothing says what it was about.
    let w = World::new().await;
    for person in [&w.admin, &w.other_admin] {
        w.role(person, "member").await;
    }
    let face = w.emoji(w.owner.id, None, None).await;
    assert_eq!(w.report_emoji(&w.member, face, "face").await.status, 200);
    assert_eq!(w.rows_about(face).await, "0 0 1");
    assert_eq!(w.report_emoji(&w.owner, face, "other").await.status, 200);
    let case = w.case(face).await;
    let back = w.press(&w.owner, case, button("restore_expression")).await;
    assert_eq!(answer(&back), (422, "case_other_reasons"));
    assert_eq!(status(&w, face).await, "hidden");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_note_ends_nothing_and_is_nowhere_else() {
    let _guard = test_lock().await;
    let log = Log::default();
    let into = log.clone();
    let subscriber = tracing_subscriber::fmt()
        .with_writer(move || into.clone())
        .with_max_level(tracing::Level::TRACE)
        .finish();
    let _logging = tracing::subscriber::set_default(subscriber);
    let w = World::new().await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.other_member, &message(said)).await;
    let case = w.case(said).await;
    let before = w.standing(said, w.member.id).await;
    let words = word("note");
    let note = |text: &str| json!({"action": "note", "note": text});
    let reply = w.press(&w.admin, case, note(&format!("  {words}  "))).await;
    let printed = String::from_utf8_lossy(&log.0.lock().unwrap()).into_owned();
    assert!(
        !printed.is_empty() && !printed.contains(&words),
        "{printed}"
    );
    assert_eq!(
        (reply.status, reply.body),
        (200, json!({"outcome": null})),
        "the case is still open"
    );
    // One more line in the record is all there is.
    assert_eq!(
        w.standing(said, w.member.id).await,
        before.replacen(" / 0 / ", " / 1 / ", 1)
    );
    let kept: String = one(
        &w.su,
        &format!("SELECT note FROM moderation_action WHERE case_id = '{case}'"),
    )
    .await;
    assert_eq!(kept, words);
    assert_eq!(
        mentions(&w.su, &words).await,
        [("moderation_action".to_string(), 1)]
    );
    assert_eq!(w.audits("moderation.case_handled", case).await, []);

    for bad in ["", "  \n ", &"가".repeat(501), "a\0b"] {
        let refused = w.press(&w.admin, case, note(bad)).await;
        assert_eq!(refused.status, 400, "{bad:?}: {}", refused.text);
    }
    assert_eq!(
        w.press(&w.admin, case, note(&"가".repeat(500)))
            .await
            .status,
        200
    );
    let done = w.press(&w.admin, case, button("keep")).await;
    assert_eq!(done.status, 200, "{}", done.text);
    let after = w.press(&w.owner, case, note("one more")).await;
    assert_eq!(after.body, json!({"outcome": "kept"}));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_a_person_in_the_app_presses() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.other_member, &message(said)).await;
    let case = w.case(said).await;
    let before = w.standing(said, w.member.id).await;
    // An administrator's own credentials that are narrower than the app, and those of agents.
    let developer = w.developer_of(w.admin.id).await;
    let narrow = momo_auth::sign_push_fetch(w.admin.id, w.ws, TEST_JWT_SECRET)
        .expect("sign")
        .token;
    for bearer in [&w.script.bearer, &w.bot.bearer, &developer, &narrow] {
        for action in ["keep", "delete_message"] {
            let path = format!("/moderation/cases/{case}/actions");
            let body = Some(button(action));
            let refused = w.call(bearer, Method::POST, &path, body).await;
            assert_eq!(refused.status, 403, "{}", refused.text);
        }
    }
    // A request that says less, or more, than one press.
    for bad in [
        json!({}),
        json!({"action": "keep"}),
        json!({"action": "keep", "seen": "closed"}),
        json!({"action": "keep", "seen": "open", "note": "and a word"}),
        json!({"action": "keep", "seen": "open", "deleteMessage": true}),
        json!({"action": "remove_member", "seen": "open"}),
        json!({"action": "remove_member", "seen": "open", "deleteMessage": "yes"}),
        json!({"action": "remove_member", "seen": "open", "deleteMessage": true, "ban": true}),
        json!({"action": "reopen", "seen": "open"}),
        json!({"action": "note"}),
        json!([button("keep")]),
    ] {
        let refused = w.press(&w.admin, case, bad.clone()).await;
        assert_eq!(refused.status, 400, "{bad}: {}", refused.text);
    }
    let path = "/moderation/cases/not-a-case/actions";
    let refused = w
        .call(&w.admin.jwt, Method::POST, path, Some(button("keep")))
        .await;
    assert_eq!(refused.status, 400, "{}", refused.text);
    assert_eq!(w.standing(said, w.member.id).await, before);
}

// ---- who runs the workspace now --------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_is_raised_is_followed_by_nobody() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // One member is reported twice, for a line and by name, and another never.
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.other_member, &message(said)).await;
    w.report(&w.other_member, &member(w.member.id)).await;
    let cases = [w.case(said).await, w.case(w.member.id).await];
    let calm = w.reader().await;
    let raise = async |by: &Person, who: &Person, role: &str| {
        let path = format!("/members/{}/role", who.id);
        let body = json!({"role": role});
        let before: chrono::DateTime<chrono::Utc> = one(&w.su, "SELECT clock_timestamp()").await;
        let reply = w.call(&by.jwt, Method::PATCH, &path, Some(body)).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
        let written: Vec<String> = sqlx::query_scalar(
            "SELECT concat_ws(' ', action, target_type, detail) FROM audit_log \
              WHERE workspace_id = $1 AND created_at >= $2 ORDER BY created_at, id",
        )
        .bind(w.ws)
        .bind(before)
        .fetch_all(&w.su)
        .await
        .expect("audit");
        let sent: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
        (
            reply.text.replace(&who.id.to_string(), "them"),
            written.join("\n").replace(&who.id.to_string(), "them"),
            sent,
        )
    };
    for role in ["admin", "owner"] {
        let quiet: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;
        let theirs = raise(&w.owner, &w.member, role).await;
        let others = raise(&w.owner, &calm, role).await;
        assert!(theirs.1.starts_with("role.changed"), "{theirs:?}");
        assert_eq!(theirs, others, "{role}: nothing tells the two apart");
        assert_eq!(theirs.2, quiet, "and nothing is sent");
        // From this moment on nobody who becomes an administrator sees what was reported before.
        let next = seat_person(&w.su, w.ws, "next", "admin").await;
        for target in [said, w.member.id] {
            assert_eq!(w.sees(&next, target).await, [false; 0], "{role}");
            assert_eq!(w.sees(&w.admin, target).await, [true], "{role}");
        }
    }
    // Now they seat somebody of their own, and so does whoever was never reported.
    let follower = w.reader().await;
    raise(&w.member, &follower, "admin").await;
    for case in cases {
        for who in [&w.member, &follower] {
            let missing = w.press(who, Uuid::new_v4(), button("keep")).await;
            let theirs = w.press(who, case, button("keep")).await;
            assert_eq!((theirs.status, theirs.text), (404, missing.text));
        }
    }
    for target in [said, w.member.id] {
        w.is_kept_from(&w.member, target).await;
        w.is_kept_from(&follower, target).await;
        assert_eq!(w.sees(&follower, target).await, [false; 0]);
        assert_eq!(w.sees(&w.admin, target).await, [true]);
    }
    // Whoever could see it when they were raised still can, and ends it.
    let done = w.press(&w.admin, cases[0], button("delete_message")).await;
    assert_eq!(done.status, 200, "{}", done.text);

    // Whoever is raised after the report but was never in it sees what is still open, like any administrator.
    let line = w.say(&w.other_member.jwt, w.room, None, "one more").await;
    w.report(&w.guest, &message(line)).await;
    let newcomer = w.reader().await;
    raise(&w.owner, &newcomer, "admin").await;
    assert_eq!(w.sees(&newcomer, line).await, [true]);
}

// ---- the author's own delete -----------------------------------------------------------------------------------------

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_author_who_deletes_a_call_stops_what_it_called() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let (early, late) = (word("early"), word("late"));
    let ask = async |words: &str| {
        let body = format!("@{} {words}", w.script.handle);
        let call = w.say(&w.member.jwt, w.room, None, &body).await;
        (call, w.run_called_by(call).await)
    };
    // One was answered before it is deleted, one was not.
    let (first, answered) = ask(&early).await;
    work(Model::that_says("here you are")).await;
    let (second, waiting) = ask(&late).await;
    let lines = w.lines_in(w.room).await;
    for call in [first, second] {
        let gone = w.delete(&w.member.jwt, call).await;
        assert_eq!(gone.status, 200, "{}", gone.text);
    }
    assert_eq!(w.ended(answered).await.0, "succeeded", "its answer stays");
    let (status, _, error) = w.ended(waiting).await;
    assert_eq!(
        (status.as_str(), error),
        ("cancelled", json!({"code": "message_deleted"}))
    );
    for words in [&early, &late] {
        assert_eq!(left_in(&w, words).await, NOWHERE);
    }
    work(Model::that_says("an answer nobody asked for")).await;
    assert_eq!(w.lines_in(w.room).await, lines);
    // Once more is a success that changes nothing.
    let again = w.delete(&w.member.jwt, second).await;
    assert_eq!(again.status, 200, "{}", again.text);
    assert_eq!(w.audits("message.deleted", second).await.len(), 1);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn nobody_stops_a_run_with_a_message_that_is_not_theirs() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let words = word("asked");
    let body = format!("@{} {words}", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &body).await;
    let run = w.run_called_by(call).await;
    let before = (w.ended(run).await, left_in(&w, &words).await);
    // Nor do they wait for whoever is at the run: they are told before anything is touched.
    let mut other = w.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM agent_run WHERE id = $1 FOR UPDATE")
        .bind(run)
        .execute(&mut *other)
        .await
        .expect("hold the run");
    for (who, status) in [
        (&w.other_member.jwt, 403),
        (&w.owner.jwt, 403),
        (&w.script.bearer, 403),
    ] {
        let refused = tokio::time::timeout(Duration::from_secs(4), w.delete(who, call));
        let refused = refused.await.expect("an answer at once");
        assert_eq!(refused.status, status, "{}", refused.text);
        assert_eq!((w.ended(run).await, left_in(&w, &words).await), before);
    }
    other.rollback().await.expect("let go");
    // Whoever wrote it and is not in the room any more cannot either.
    exec(
        &w.su,
        &format!(
            "UPDATE membership SET left_at = now() WHERE channel_id = '{}' AND member_id = '{}'",
            w.room, w.member.id
        ),
    )
    .await;
    let refused = w.delete(&w.member.jwt, call).await;
    assert!(refused.status >= 400, "{}", refused.text);
    assert_eq!((w.ended(run).await, left_in(&w, &words).await), before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_number_of_somebody_elses_run_on_a_line_stops_nothing() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let under = |run: Uuid| json!({"clientMsgId": run, "body": "hello"});
    // A run in a room the guest is not in. They write a line of their own under its number, somewhere else, and delete it.
    seat(&w.su, w.ws, w.closed, w.script.id).await;
    let body = format!("@{} please", w.script.handle);
    let call = w.say(&w.owner.jwt, w.closed, None, &body).await;
    let run = w.run_called_by(call).await;
    let before = w.ended(run).await;
    let line = w.post(&w.guest.jwt, w.room, under(run)).await;
    let gone = w.delete(&w.guest.jwt, line).await;
    assert_eq!(gone.status, 200, "{}", gone.text);
    assert_eq!(w.ended(run).await, before);
    work(Model::that_says("here you are")).await;
    assert_eq!(w.ended(run).await.0, "succeeded", "and it is answered");
    // Another agent does the same, and its line is taken down at the desk.
    let body = format!("@{} please", w.bot.handle);
    let call = w.say(&w.member.jwt, w.room, None, &body).await;
    let run = w.run_called_by(call).await;
    let before = w.ended(run).await;
    let line = w.post(&w.script.bearer, w.room, under(run)).await;
    w.take_down(line).await;
    assert_eq!(w.ended(run).await, before);
    // Under the number of its own run it is the answer, so that one stops.
    let body = format!("@{} please", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &body).await;
    let run = w.run_called_by(call).await;
    let line = w.post(&w.script.bearer, w.room, under(run)).await;
    w.take_down(line).await;
    assert_eq!(w.ended(run).await.0, "cancelled");
}

// ---- what was deleted earlier ------------------------------------------------------------------------------------------

impl World {
    /// As a delete left it when it took nothing along.
    async fn deleted_earlier(&self, message: Uuid) {
        exec(&self.su, &format!(
            "UPDATE message SET state = 'deleted', body = NULL, deleted_at = now() - interval '9 days' WHERE id = '{message}'"
        ))
        .await;
    }

    /// Which versions of its rows the workspace has. Whatever writes to one changes it.
    async fn versions(&self) -> String {
        one(&self.su, &format!(
            "SELECT string_agg(row, ' ' ORDER BY row) FROM ( \
               SELECT id || ':' || xmin AS row FROM message WHERE workspace_id = '{0}' \
               UNION ALL SELECT id || ':' || xmin FROM agent_run WHERE workspace_id = '{0}' \
               UNION ALL SELECT id || ':' || xmin FROM approval WHERE workspace_id = '{0}' \
               UNION ALL SELECT id || ':' || xmin FROM work_control WHERE workspace_id = '{0}' \
               UNION ALL SELECT id || ':' || xmin FROM work_item WHERE workspace_id = '{0}' \
               UNION ALL SELECT message_id || ':' || xmin FROM message_unfurl_tombstone WHERE workspace_id = '{0}') v",
            self.ws
        ))
        .await
    }
}

/// Go through what was deleted earlier in these workspaces.
async fn finish_earlier(w: &World, workspaces: &[Uuid]) -> Option<Backfill> {
    backfill_once(&w.app, workspaces, true)
        .await
        .expect("a pass")
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_was_deleted_earlier_is_finished_once() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let said = said(&w).await;
    // An app that takes its jobs itself leaves the answer in the run as well.
    let run = w.run_called_by(said.call).await;
    exec(&w.su, &format!(
        "UPDATE agent_run SET output = output || '{{\"body\": \"{0}\"}}', error = '{{\"code\": \"late\", \"message\": \"{0}\"}}' \
          WHERE id = '{run}' AND (output ->> 'message_id')::uuid = '{1}'",
        said.answered, said.reply
    ))
    .await;
    let earlier = [
        said.call,
        said.second,
        said.reply,
        said.card,
        w.beside(said.waiting).await,
    ];
    for message in earlier {
        w.deleted_earlier(message).await;
    }
    let stays = word("stays");
    let body = format!("@{} {stays}", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &body).await;
    let its_run = w.run_called_by(call).await;
    let its_rows = left_in(&w, &stays).await;
    assert!(its_rows.len() > 1, "the call and what was copied out of it");
    let lines = w.lines_in(w.room).await;
    let last: i64 = one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await;

    // Nobody named this workspace.
    let before = w.versions().await;
    let elsewhere = World::new().await;
    let pass = finish_earlier(&w, &[elsewhere.ws]).await;
    assert_eq!(pass, Some(Backfill::default()));
    assert_eq!(w.versions().await, before);
    for word in said.words() {
        assert_ne!(left_in(&w, word).await, NOWHERE, "{word}");
    }

    let pass = finish_earlier(&w, &[elsewhere.ws, w.ws]).await;
    let all = Backfill {
        deleted: 5,
        finished: 5,
        failed: 0,
    };
    assert_eq!(pass, Some(all));
    for word in said.words() {
        assert_eq!(left_in(&w, word).await, NOWHERE, "{word}");
    }
    assert_eq!(w.ended(run).await.2, json!({"code": "late"}));
    // What still went on because of them is over. The room hears nothing, and each was deleted once.
    let (status, _, error) = w.ended(said.waiting).await;
    assert_eq!(
        (status.as_str(), error),
        ("cancelled", json!({"code": "message_deleted"}))
    );
    let jobs: Vec<String> = sqlx::query_scalar(
        "SELECT lower(payload ->> 'run_id') FROM outbox WHERE workspace_id = $1 AND kind = 'agent_job' AND status IN ('pending', 'processing')",
    )
    .bind(w.ws)
    .fetch_all(&w.su)
    .await
    .expect("jobs");
    assert_eq!(jobs, [its_run.to_string()], "none was queued");
    no_jobs_wait(&w.su).await;
    w.cannot_be_approved(&w.owner, said.approval).await;
    assert_eq!(w.lines_in(w.room).await, lines);
    for message in earlier {
        assert_eq!(w.audits("message.deleted", message).await, []);
    }
    let told: i64 = one(&w.su, &format!(
        "SELECT count(*) FROM outbox WHERE id > {last} AND workspace_id = '{}' AND payload #>> '{{data,type}}' = 'message.deleted'",
        w.ws
    ))
    .await;
    assert_eq!(told, 0);
    // The one that was not deleted keeps everything.
    assert_eq!(w.ended(its_run).await.0, "queued");
    assert_eq!(left_in(&w, &stays).await, its_rows);

    // Once more: there is nothing left, and nothing is written.
    let before = w.versions().await;
    let again = finish_earlier(&w, &[w.ws]).await;
    assert_eq!(again, Some(Backfill { finished: 0, ..all }));
    assert_eq!(w.versions().await, before);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whatever_is_left_of_a_message_is_reason_enough() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    let words = word("left");
    // Each of them by itself: `{m}` is a message that was deleted earlier, `{r}` a run that is over.
    let left = [
        "UPDATE agent_run SET trigger_message_id = '{m}', input = '{\"prompt\": \"{w}\"}' WHERE id = '{r}'",
        "UPDATE agent_run SET trigger_message_id = '{m}', input = '{\"source\": {\"excerpt\": \"{w}\"}}' WHERE id = '{r}'",
        "UPDATE agent_run SET trigger_message_id = '{m}', status = 'running' WHERE id = '{r}'",
        "UPDATE agent_run SET trigger_message_id = '{m}' WHERE id = '{r}'; \
         INSERT INTO message (workspace_id, channel_id, author_member_id, type, run_id, body, props, seq, hlc_ts, hlc_count, client_msg_id) \
           VALUES ('{ws}', '{room}', '{agent}', 'text', '{r}', 'an answer', '{\"source_attribution\": {\"excerpt\": \"{w}\"}}', 200000, 1, 0, '{r}')",
        "UPDATE message SET run_id = '{r}' WHERE id = '{m}'; \
         UPDATE agent_run SET output = '{\"message_id\": \"{m}\", \"body\": \"{w}\"}' WHERE id = '{r}'",
        "UPDATE message SET run_id = '{r}' WHERE id = '{m}'; \
         UPDATE agent_run SET output = '{\"message_id\": \"{m}\"}', error = '{\"code\": \"late\", \"message\": \"{w}\"}' WHERE id = '{r}'",
        "INSERT INTO approval (workspace_id, run_id, channel_id, requested_by, action_type, request_message_id, payload) \
           VALUES ('{ws}', '{r}', '{room}', '{agent}', 'tool_call', '{m}', '{\"tool_call\": \"{w}\"}')",
        "INSERT INTO message_unfurl (workspace_id, channel_id, message_id, url_key, source_url, status, title) \
           VALUES ('{ws}', '{room}', '{m}', 'https://example.com/{w}', 'https://example.com/{w}', 'ok', '{w}')",
        "INSERT INTO work_item (workspace_id, number, created_via, title, title_source, title_message_id, title_message_seq, assignee_member_id, \
                                requested_by_member_id, on_behalf_of_member_id, created_by_member_id, home_channel_id) \
           VALUES ('{ws}', 1, 'run', '{w}', 'message', '{m}', 1, '{who}', '{who}', '{who}', '{who}', '{room}')",
        "UPDATE message SET props = '{\"label\": \"{w}\"}' WHERE id = '{m}'",
        CAME_IN,
    ];
    for sql in left {
        let message = w.say(&w.member.jwt, w.room, None, "hello").await;
        w.deleted_earlier(message).await;
        let run = Uuid::new_v4();
        exec(&w.su, &format!(
            "INSERT INTO agent_run (id, workspace_id, agent_member_id, channel_id, status) VALUES ('{run}', '{}', '{}', '{}', 'succeeded')",
            w.ws, w.script.id, w.room
        ))
        .await;
        w.fill_in(sql, message, run, &words).await;
        for finished in [1, 0] {
            let pass = finish_earlier(&w, &[w.ws]).await.expect("its turn");
            assert_eq!((pass.finished, pass.failed), (finished, 0), "{sql}");
            assert_eq!(left_in(&w, &words).await, NOWHERE, "{sql}");
        }
    }
    let going: i64 = one(
        &w.su,
        &format!(
        "SELECT (SELECT count(*) FROM agent_run WHERE workspace_id = '{0}' AND status = 'running') \
              + (SELECT count(*) FROM approval WHERE workspace_id = '{0}' AND status = 'pending')",
        w.ws
    ),
    )
    .await;
    assert_eq!(going, 0, "and nothing goes on because of them");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn one_that_does_not_work_holds_up_no_other() {
    let _guard = test_lock().await;
    let w = World::new().await;
    no_jobs_wait(&w.su).await;
    // More than are looked at together, and one of them comes first.
    let words = word("card");
    exec(&w.su, &format!(
        "INSERT INTO message (id, workspace_id, channel_id, author_member_id, type, state, props, seq, hlc_ts, hlc_count, client_msg_id, deleted_at) \
           SELECT gen_random_uuid(), '{}', '{}', '{}', 'text', 'deleted', '{{\"label\": \"{words}\"}}', 100000 + n, n, 0, gen_random_uuid(), now() \
             FROM generate_series(1, {PAGE}) AS n",
        w.ws, w.room, w.member.id
    ))
    .await;
    let body = format!("@{} {words}", w.script.handle);
    let call = w.say(&w.member.jwt, w.room, None, &body).await;
    let run = w.run_called_by(call).await;
    w.deleted_earlier(call).await;
    let all = PAGE as u64 + 1;

    let mut other = w.su.begin().await.expect("begin");
    sqlx::query("SELECT 1 FROM agent_run WHERE id = $1 FOR UPDATE")
        .bind(run)
        .execute(&mut *other)
        .await
        .expect("hold the run");
    let started = Instant::now();
    let pass = finish_earlier(&w, &[w.ws]).await;
    assert!(started.elapsed() < Duration::from_secs(40), "it gives way");
    other.rollback().await.expect("let go");
    let most = Backfill {
        deleted: all,
        finished: all - 1,
        failed: 1,
    };
    assert_eq!(pass, Some(most));
    let left = left_in(&w, &words).await;
    assert!(
        left.len() == 1 && left[0].starts_with("agent_run "),
        "{left:?}"
    );

    // Another server is at it. Then the turn is free, and is given back.
    let mut other = w.su.begin().await.expect("begin");
    sqlx::query(
        "SELECT pg_advisory_xact_lock(hashtextextended('momo.message_delete.backfill', 0))",
    )
    .execute(&mut *other)
    .await
    .expect("another server is at it");
    assert_eq!(finish_earlier(&w, &[w.ws]).await, None);
    other.rollback().await.expect("it is done");
    for finished in [1, 0] {
        let pass = finish_earlier(&w, &[w.ws]).await;
        let rest = Backfill {
            deleted: all,
            finished,
            failed: 0,
        };
        assert_eq!(pass, Some(rest));
        assert_eq!(left_in(&w, &words).await, NOWHERE);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_server_finishes_them_only_where_it_is_told_to() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let words = word("card");
    let card = json!({"clientMsgId": Uuid::new_v4(), "type": "tool_call", "body": "Tool call: search",
                      "props": {"name": "search", "label": words}});
    let card = w.post(&w.member.jwt, w.room, card).await;
    w.deleted_earlier(card).await;
    // Not told, told something that is no list of ids, and told.
    for (told, finishes) in [
        (None, false),
        (Some(format!("{}, all", w.ws)), false),
        (Some(format!(" {} ,", w.ws)), true),
    ] {
        let (mut command, base) = server_with(CONTACT);
        if let Some(told) = &told {
            command.env("MOMO_MESSAGE_DELETE_BACKFILL_WORKSPACES", told);
        }
        let quiet = command.stdout(Stdio::null()).stderr(Stdio::null());
        let mut running = Running(quiet.spawn().expect("start"));
        while w.http.get(format!("{base}/health")).send().await.is_err() {
            let ended = running.0.try_wait().expect("look at the server");
            assert!(ended.is_none(), "the server stopped: {ended:?}");
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        let started = Instant::now();
        let within = Duration::from_secs(if finishes { 30 } else { 4 });
        while left_in(&w, &words).await != NOWHERE && started.elapsed() < within {
            tokio::time::sleep(Duration::from_millis(200)).await;
        }
        let finished = left_in(&w, &words).await == NOWHERE;
        assert_eq!(finished, finishes, "{told:?}");
    }
}

// ---- when the time has come ------------------------------------------------------------------------------------------

impl World {
    /// A line with a file, which is really in the archive.
    async fn line_with_a_file(
        &self,
        drive: &dyn DriveArchive,
        author: &Person,
        text: &str,
    ) -> (Uuid, Uuid, String) {
        let line = self.say(&author.jwt, self.room, None, text).await;
        let (file, id) = self.file_on(drive, line, author.id).await;
        (line, file, id)
    }

    async fn file_on(&self, drive: &dyn DriveArchive, line: Uuid, by: Uuid) -> (Uuid, String) {
        let bytes = Uuid::new_v4().as_bytes().to_vec();
        let object = drive
            .put_object(self.room, "a.png", "image/png", bytes)
            .await
            .expect("put a file");
        let file: Uuid = one(&self.su, &format!(
            "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, drive_file_id, name, mime, size_bytes, status) \
               VALUES ('{}', '{}', '{by}', '{line}', '{}', 'a.png', 'image/png', 16, 'complete') RETURNING id",
            self.ws, self.room, object.drive_file_id
        ))
        .await;
        (file, object.drive_file_id)
    }

    async fn is_there(&self, drive: &dyn DriveArchive, file: Uuid, object: &str) -> (bool, bool) {
        let row = one(
            &self.su,
            &format!("SELECT EXISTS (SELECT 1 FROM attachment WHERE id = '{file}')"),
        )
        .await;
        (row, drive.file_metadata(object).await.is_ok())
    }

    /// As if this many days had passed since the case was opened, and ended.
    async fn days_later(&self, target: Uuid, days: i32) {
        exec(&self.su, &format!(
            "UPDATE moderation_case SET opened_at = opened_at - interval '{days} days', closed_at = closed_at - interval '{days} days' WHERE target_id = '{target}'"
        ))
        .await;
    }
}

/// What earlier tests of this binary left due, so that the numbers below are this test's.
async fn nothing_is_due(w: &World) {
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    purge_once(&w.app, &drive).await.expect("a pass");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_is_due_is_emptied_in_every_workspace_and_its_files_leave() {
    let _guard = test_lock().await;
    let (w, other) = (World::new().await, World::new().await);
    nothing_is_due(&w).await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    // Taken down at the desk, taken back by its author, and still open after half a year.
    let (desk, by_desk, desk_object) = w
        .line_with_a_file(&*drive, &w.member, &format!("one {}", word("desk")))
        .await;
    let (mine, by_author, author_object) = w
        .line_with_a_file(&*drive, &w.member, &format!("two {}", word("mine")))
        .await;
    let (open, still_open, open_object) = w
        .line_with_a_file(&*drive, &w.member, &format!("three {}", word("open")))
        .await;
    for line in [mine, open] {
        w.report(&w.other_member, &message(line)).await;
    }
    w.take_down(desk).await;
    assert_eq!(w.delete(&w.member.jwt, mine).await.status, 200);
    let case = w.case(mine).await;
    assert_eq!(w.press(&w.admin, case, button("keep")).await.status, 200);
    // Not yet: 29 days after the end, 179 days after the report.
    w.days_later(desk, 29).await;
    w.days_later(mine, 29).await;
    w.days_later(open, 179).await;
    // More than the database names of one workspace at a time.
    let who = other.member.id;
    exec(&other.su, &format!(
        "WITH c AS (INSERT INTO moderation_case (workspace_id, member_id, hidden_from, names_shown, opened_at, closed_at, outcome) \
                    SELECT '{0}', '{who}', '{{}}', false, now() - interval '40 days', now() - interval '31 days', 'expired' FROM generate_series(1, 60) RETURNING id) \
         INSERT INTO moderation_report (workspace_id, case_id, reason, subject_name, reported_at) SELECT '{0}', id, 'other', 'somebody', now() - interval '40 days' FROM c",
        other.ws
    ))
    .await;

    let first = purge_once(&w.app, &drive).await.expect("a pass");
    assert_eq!(
        first,
        Some(Purge {
            emptied: 60,
            ..Purge::default()
        })
    );
    for (file, object) in [
        (by_desk, &desk_object),
        (by_author, &author_object),
        (still_open, &open_object),
    ] {
        assert_eq!(w.is_there(&*drive, file, object).await, (true, true));
    }

    for line in [desk, mine, open] {
        w.days_later(line, 2).await;
    }
    let second = purge_once(&w.app, &drive).await.expect("a pass");
    assert_eq!(
        second,
        Some(Purge {
            emptied: 3,
            files_deleted: 1,
            ..Purge::default()
        })
    );
    assert_eq!(
        w.is_there(&*drive, by_desk, &desk_object).await,
        (false, false)
    );
    // Only what the desk took down. A file whose author deleted the message stays as it always did.
    assert_eq!(
        w.is_there(&*drive, by_author, &author_object).await,
        (true, true)
    );
    assert_eq!(
        w.is_there(&*drive, still_open, &open_object).await,
        (true, true)
    );
    let left: i64 = one(
        &w.su,
        &format!(
            "SELECT count(*) FROM moderation_report WHERE workspace_id IN ('{}', '{}')",
            w.ws, other.ws
        ),
    )
    .await;
    assert_eq!(left, 0, "no copy");
    let outcome: String = one(
        &w.su,
        &format!("SELECT outcome FROM moderation_case WHERE target_id = '{open}'"),
    )
    .await;
    assert_eq!(outcome, "expired");
    let written = w.audits("attachment.expired", by_desk).await;
    assert_eq!(written.len(), 1);
    assert_eq!(written[0].0, None, "the clock is nobody");
    assert_eq!(written[0].1["reason"], json!("message_deleted"));

    let third = purge_once(&w.app, &drive).await.expect("a pass");
    assert_eq!(third, Some(Purge::default()), "nothing is done twice");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_file_that_two_cases_hold_leaves_with_the_second() {
    let _guard = test_lock().await;
    let w = World::new().await;
    nothing_is_due(&w).await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    let line = w.bot_posts(w.room, "look at this", None).await;
    let (file, object) = w.file_on(&*drive, line, w.bot.id).await;
    for reporter in [&w.member, &w.other_member] {
        w.report(reporter, &message(line)).await;
    }
    let cases: Vec<Uuid> =
        sqlx::query_scalar("SELECT id FROM moderation_case WHERE target_id = $1")
            .bind(line)
            .fetch_all(&w.su)
            .await
            .expect("cases");
    assert_eq!(cases.len(), 2, "nobody knows who asked for it");
    let later = async |case: Uuid| {
        exec(&w.su, &format!(
            "UPDATE moderation_case SET opened_at = opened_at - interval '31 days', closed_at = closed_at - interval '31 days' WHERE id = '{case}'"
        ))
        .await;
        purge_once(&w.app, &drive).await.expect("a pass")
    };
    let reply = w.press(&w.admin, cases[0], button("delete_message")).await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    assert_eq!(
        later(cases[0]).await,
        Some(Purge {
            emptied: 1,
            ..Purge::default()
        })
    );
    assert_eq!(w.is_there(&*drive, file, &object).await, (true, true));
    // The other case only kept it. It was taken down all the same.
    let reply = w.press(&w.admin, cases[1], button("keep")).await;
    assert_eq!(reply.status, 200, "{}", reply.text);
    assert_eq!(
        later(cases[1]).await,
        Some(Purge {
            emptied: 1,
            files_deleted: 1,
            ..Purge::default()
        })
    );
    assert_eq!(w.is_there(&*drive, file, &object).await, (false, false));
}

/// An archive that takes files and does not delete them when it is asked to.
#[derive(Debug)]
struct Stubborn {
    inner: StubDriveArchive,
    asked: AtomicUsize,
    /// What it says instead.
    says: fn() -> DriveError,
    /// The files it never lets go of. `None`: all of them.
    keeps: Mutex<Option<BTreeSet<String>>>,
}

impl Stubborn {
    fn that_says(says: fn() -> DriveError) -> Arc<Stubborn> {
        Arc::new(Stubborn {
            inner: StubDriveArchive::new(""),
            asked: AtomicUsize::new(0),
            says,
            keeps: Mutex::new(None),
        })
    }
}

#[async_trait::async_trait]
impl DriveArchive for Stubborn {
    async fn create_resumable_upload(
        &self,
        channel: Uuid,
        name: &str,
        mime: &str,
        size: i64,
    ) -> Result<DriveUploadSession, DriveError> {
        self.inner
            .create_resumable_upload(channel, name, mime, size)
            .await
    }

    async fn file_metadata(&self, file: &str) -> Result<DriveFile, DriveError> {
        self.inner.file_metadata(file).await
    }

    async fn file_content(&self, file: &str, max: i64) -> Result<DriveContent, DriveError> {
        self.inner.file_content(file, max).await
    }

    async fn delete_file(&self, file: &str) -> Result<(), DriveError> {
        self.asked.fetch_add(1, Ordering::SeqCst);
        let keeps = self.keeps.lock().unwrap().clone();
        if keeps.is_none_or(|these| these.contains(file)) {
            return Err((self.says)());
        }
        self.inner.delete_file(file).await
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn an_archive_that_does_not_answer_keeps_no_copy_and_is_asked_again() {
    let _guard = test_lock().await;
    let w = World::new().await;
    nothing_is_due(&w).await;
    let silent = Stubborn::that_says(|| DriveError::UpstreamFailure);
    // Five lines, each with a file, all taken down 31 days ago.
    let words = word("seen");
    let mut files = Vec::new();
    for _ in 0..5 {
        let (line, file, object) = w
            .line_with_a_file(&silent.inner, &w.member, &format!("look at {words}"))
            .await;
        w.take_down(line).await;
        w.days_later(line, 31).await;
        files.push((file, object));
    }
    let drive: Arc<dyn DriveArchive> = Arc::clone(&silent) as Arc<dyn DriveArchive>;
    for asked in [3, 6] {
        let pass = purge_once(&w.app, &drive).await.expect("a pass");
        assert_eq!(
            pass,
            Some(Purge {
                emptied: if asked == 3 { 5 } else { 0 },
                files_left: 5,
                ..Purge::default()
            })
        );
        assert_eq!(
            silent.asked.load(Ordering::SeqCst),
            asked,
            "it is not asked for every file while it is down"
        );
        let copies: i64 = one(
            &w.su,
            &format!(
                "SELECT count(*) FROM moderation_report WHERE workspace_id = '{}'",
                w.ws
            ),
        )
        .await;
        assert_eq!(copies, 0, "the copies do not wait for it");
        for (file, object) in &files {
            assert_eq!(w.is_there(&silent.inner, *file, object).await, (true, true));
        }
    }
    // It answers again: here, that it does not know them any more, which is as good as deleted.
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    let pass = purge_once(&w.app, &drive).await.expect("a pass");
    assert_eq!(
        pass,
        Some(Purge {
            files_deleted: 5,
            ..Purge::default()
        })
    );
    let rows: i64 = one(
        &w.su,
        &format!(
            "SELECT count(*) FROM attachment WHERE workspace_id = '{}'",
            w.ws
        ),
    )
    .await;
    assert_eq!(rows, 0);
    let pass = purge_once(&w.app, &drive).await.expect("a pass");
    assert_eq!(pass, Some(Purge::default()));
}

impl World {
    /// A line with so many files, taken down at the desk more than 30 days ago. The files in the order they are asked for.
    async fn long_gone(&self, drive: &dyn DriveArchive, files: usize) -> Vec<(Uuid, String)> {
        let line = self.bot_posts(self.room, "look at this", None).await;
        let mut held = Vec::new();
        for _ in 0..files {
            held.push(self.file_on(drive, line, self.bot.id).await);
        }
        held.sort();
        exec(&self.su, &format!(
            "WITH c AS (INSERT INTO moderation_case (workspace_id, message_id, hidden_from, names_shown, opened_at, closed_at, outcome, closed_by) \
                        VALUES ('{ws}', '{line}', '{{}}', false, now() - interval '40 days', now() - interval '31 days', 'message_deleted', '{by}') RETURNING id) \
             INSERT INTO moderation_action (workspace_id, case_id, actor_id, action) SELECT '{ws}', id, '{by}', 'delete_message' FROM c; \
             UPDATE message SET state = 'deleted', deleted_at = now(), body = NULL WHERE id = '{line}'",
            ws = self.ws,
            by = self.admin.id
        ))
        .await;
        held
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn files_that_never_go_hold_up_no_other() {
    let _guard = test_lock().await;
    let cases: [(fn() -> DriveError, usize); 2] = [
        (|| DriveError::AccessDenied, 26),
        (|| DriveError::UpstreamFailure, 4),
    ];
    for (says, stuck) in cases {
        let w = World::new().await;
        nothing_is_due(&w).await;
        let archive = Stubborn::that_says(says);
        let drive: Arc<dyn DriveArchive> = Arc::clone(&archive) as Arc<dyn DriveArchive>;
        let pass = async || {
            let done = purge_once(&w.app, &drive).await.expect("a pass");
            done.expect("nobody else is at it")
        };
        // Every file stays at first: those the archive never lets go of, and behind them two that it only cannot delete today.
        let mut files = Vec::new();
        for _ in 0..stuck + 2 {
            files.extend(w.long_gone(&archive.inner, 1).await);
        }
        assert_eq!(pass().await.files_deleted, 0);
        let never = files.drain(..stuck).map(|(_, object)| object).collect();
        *archive.keeps.lock().unwrap() = Some(never);
        let mut deleted = 0;
        for _ in 0..3 {
            deleted += pass().await.files_deleted;
        }
        assert_eq!(deleted, 2, "{:?}", says());
        for (file, object) in &files {
            assert_eq!(
                w.is_there(&archive.inner, *file, object).await,
                (false, false)
            );
        }
        // What is due for the first time comes before all of them, and the last file of a message is asked for although the
        // ones before it stay.
        let new = w.long_gone(&archive.inner, 4).await;
        let mut keeps = archive.keeps.lock().unwrap().clone().expect("some");
        keeps.extend(new[..3].iter().map(|(_, object)| object.clone()));
        *archive.keeps.lock().unwrap() = Some(keeps);
        let first = pass().await;
        assert_eq!((first.emptied, first.files_deleted), (1, 1));
        let (file, object) = &new[3];
        assert_eq!(
            w.is_there(&archive.inner, *file, object).await,
            (false, false)
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_one_server_empties_at_a_time() {
    let _guard = test_lock().await;
    let w = World::new().await;
    nothing_is_due(&w).await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.other_member, &message(said)).await;
    w.days_later(said, 180).await;
    let drive: Arc<dyn DriveArchive> = Arc::new(UnavailableDriveArchive);
    let mut other = w.su.begin().await.expect("begin");
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended('momo.moderation.purge', 0))")
        .execute(&mut *other)
        .await
        .expect("another server is at it");
    assert_eq!(purge_once(&w.app, &drive).await.expect("a pass"), None);
    w.case(said).await;
    other.rollback().await.expect("it is done");
    for emptied in [1, 0] {
        let pass = purge_once(&w.app, &drive).await.expect("a pass");
        assert_eq!(
            pass,
            Some(Purge {
                emptied,
                ..Purge::default()
            }),
            "the turn is given back"
        );
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_server_empties_when_it_starts() {
    let _guard = test_lock().await;
    let w = World::new().await;
    nothing_is_due(&w).await;
    // The archive a server has by default is a folder that only its own process opens.
    let folder = std::env::temp_dir().join(format!("reports-{}", Uuid::new_v4().simple()));
    std::fs::create_dir_all(&folder).expect("a folder");
    let path = folder.to_str().expect("a path");
    let archive = LocalDriveArchive::open(Some(path), "").expect("open");
    let (line, file, object) = w.line_with_a_file(&archive, &w.member, "look").await;
    w.take_down(line).await;
    w.days_later(line, 31).await;
    assert_eq!(w.is_there(&archive, file, &object).await, (true, true));
    drop(archive);

    let (mut command, base) = server_with(CONTACT);
    command
        .env("MOMO_DRIVE_BACKEND", "local")
        .env("MOMO_DRIVE_LOCAL_DIR", path);
    let quiet = command.stdout(Stdio::null()).stderr(Stdio::null());
    let mut running = Running(quiet.spawn().expect("start"));
    while w.http.get(format!("{base}/health")).send().await.is_err() {
        let ended = running.0.try_wait().expect("look at the server");
        assert!(ended.is_none(), "the server stopped: {ended:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let started = Instant::now();
    loop {
        let waits: bool = one(&w.su, &format!(
            "SELECT EXISTS (SELECT 1 FROM moderation_case WHERE target_id = '{line}' AND (purged_at IS NULL OR files_named_at IS NOT NULL))"
        ))
        .await;
        if !waits {
            break;
        }
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "nobody emptied it"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    drop(running);
    let archive = LocalDriveArchive::open(Some(path), "").expect("open");
    assert_eq!(w.is_there(&archive, file, &object).await, (false, false));
    drop(archive);
    std::fs::remove_dir_all(&folder).expect("clean up");
}
