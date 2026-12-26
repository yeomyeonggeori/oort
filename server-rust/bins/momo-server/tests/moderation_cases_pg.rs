//! #8175 (ADR-0241 D3 · D4 · D7) — reading the reports desk through its real routes, and whom the server tells about it.
//!
//! Needs an isolated pgvector/pg18 superuser DATABASE_URL (--ignored --test-threads=1). Who is kept out of a case is settled
//! where the ways into it are built (`moderation_reports_pg`, `moderation_desk_pg`): each of them asks `World::is_kept_from`.
//! What the notifier does with a push is `momo-notifier`'s `push_system_conformance_pg`.
//!
//! | test | goes red when |
//! |---|---|
//! | a_list_has_no_word_in_it_and_a_case_has_them_all | the list carries a name or a word, or the case leaves something of the copy out |
//! | whoever_wrote_it_owns_it_or_came_after_finds_nothing | the author, the owner of a personal agent, whoever woke an agent in a thread or somebody the reported administrator seated finds a case, hears of one, or gets other letters than for one that is not there |
//! | to_open_a_case_is_written_down_once | a list is written down, two devices leave two lines, a refusal leaves one, or a line says what the case says |
//! | a_case_without_names_reads_alike_whoever_reported_it | the name, the note or `takeDown` tells who reported it |
//! | what_became_of_it_is_told_and_its_new_words_are_not | the later words are in the answer, or a message in a room the desk is not in looks gone |
//! | the_copy_stays_what_it_was | the name, the photo or the picture of today is shown instead of the one that was reported |
//! | a_file_opens_only_from_the_case_that_holds_it | a file of another case opens, one of a deleted message does not, ranges are lost, or a confidential room gives one up |
//! | what_can_still_be_done_is_said_beforehand | `takeDown` or `removal` disagrees with what the button then answers |
//! | the_list_goes_on_where_it_stopped | a page repeats or skips a case, the order is wrong, or an emptied case is listed |
//! | only_a_person_who_runs_the_workspace_reads_the_desk | a door opens to another credential, or a member learns that a case is there |
//! | whoever_may_see_it_is_told_and_nobody_else | a push or a frame goes to somebody else, says something, goes to a room, or is left out |
//! | a_case_that_waits_is_announced_once_more | two servers announce it twice, a closed one is announced, one that fails takes the others with it, or a new report starts no new day |
//! | the_server_reminds_when_it_starts | nobody starts the loop |
//! | the_operators_address_is_in_the_settings | `GET /v1/workspaces/{ws}` leaves it out, or says something when there is none |

mod common;
#[path = "common/moderation_world.rs"]
mod world;

use std::collections::BTreeSet;
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::{serve_state_with_connect_info, TEST_JWT_SECRET};
use futures::future::join_all;
use momo_db::sqlx;
use momo_drive::{DriveArchive, StubDriveArchive};
use momo_server::moderation_notice::{remind_once, Reminded};
use momo_test_support::test_lock;
use reqwest::Method;
use serde_json::{json, Value};
use uuid::Uuid;
use world::*;

// ---- what there is to read -------------------------------------------------------------------------------------------

/// A word that is nowhere else.
fn word(of: &str) -> String {
    format!("zq{of}{}", &Uuid::new_v4().simple().to_string()[..14])
}

fn keys(value: &Value) -> BTreeSet<&str> {
    let object = value.as_object().expect("an object");
    object.keys().map(String::as_str).collect()
}

fn id(value: &Value) -> Uuid {
    serde_json::from_value(value.clone()).expect("an id")
}

fn seen(action: &str) -> Value {
    json!({"action": action, "seen": "open"})
}

impl World {
    /// The same workspace behind a server with an archive.
    async fn with_archive(mut self, drive: &Arc<dyn DriveArchive>) -> World {
        let state = state_over(&self.app, Some(CONTACT)).with_drive(drive.clone());
        self.base = serve_state_with_connect_info(state).await;
        self
    }

    /// A file on a line, really in the archive.
    async fn file_on(
        &self,
        drive: &dyn DriveArchive,
        (room, line, by): (Uuid, Uuid, Uuid),
        bytes: &[u8],
    ) -> Uuid {
        let object = drive
            .put_object(room, "a.png", "image/png", bytes.to_vec())
            .await
            .expect("put a file");
        one(&self.su, &format!(
            "INSERT INTO attachment (workspace_id, channel_id, uploader_member_id, message_id, drive_file_id, name, mime, size_bytes, status) \
               VALUES ('{}', '{room}', '{by}', '{line}', '{}', 'a.png', 'image/png', {}, 'complete') RETURNING id",
            self.ws, object.drive_file_id, bytes.len()
        ))
        .await
    }

    async fn press(&self, who: &Person, case: Uuid, body: Value) -> Reply {
        let path = format!("/moderation/cases/{case}/actions");
        self.call(&who.jwt, Method::POST, &path, Some(body)).await
    }

    async fn case(&self, target: Uuid) -> Uuid {
        let cases = self.cases_about(target).await;
        assert_eq!(cases.len(), 1, "one case");
        cases[0]
    }

    /// Who opened a case, and what the line says.
    async fn openings(&self, case: Uuid) -> Vec<(Option<Uuid>, Value)> {
        sqlx::query_as(
            "SELECT actor_member_id, detail FROM audit_log \
              WHERE workspace_id = $1 AND action = 'moderation.case_opened' AND target_id = $2 ORDER BY id",
        )
        .bind(self.ws)
        .bind(case)
        .fetch_all(&self.su)
        .await
        .expect("audit")
    }

    async fn change_role(&self, by: &Person, who: &Person, role: &str) {
        let path = format!("/members/{}/role", who.id);
        let body = Some(json!({"role": role}));
        let reply = self.call(&by.jwt, Method::PATCH, &path, body).await;
        assert_eq!(reply.status, 200, "{}", reply.text);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_list_has_no_word_in_it_and_a_case_has_them_all() {
    let _guard = test_lock().await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    let w = World::new().await.with_archive(&drive).await;
    let (body, first, second) = (word("body"), word("first"), word("second"));
    let said = w.say(&w.member.jwt, w.room, None, &body).await;
    let file = w
        .file_on(&*drive, (w.room, said, w.member.id), b"0123456789")
        .await;
    for (who, note) in [(&w.guest, &first), (&w.owner, &second)] {
        let sent = w.try_report(who, &message(said), "other", Some(note)).await;
        assert_eq!(sent.body["sent"], json!(true), "{}", sent.text);
    }
    w.report(&w.other_member, &member(w.guest.id)).await;

    let list = w.get(&w.admin, "/moderation/cases").await;
    assert_eq!(list.status, 200, "{}", list.text);
    assert_eq!(keys(&list.body), BTreeSet::from(["cases", "openCount"]));
    assert_eq!(list.body["openCount"], json!(2));
    let kinds: Vec<&Value> = list.body["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .collect();
    for case in &kinds {
        let only = BTreeSet::from(["id", "kind", "openedAtMs", "outcome"]);
        assert_eq!(keys(case), only, "{case}");
        assert_eq!(case["outcome"], Value::Null);
    }
    assert_eq!(kinds[0]["kind"], json!("message"), "the oldest first");
    assert_eq!(kinds[1]["kind"], json!("member"));
    for text in [
        &body,
        &first,
        &second,
        &said.to_string(),
        &w.member.id.to_string(),
    ] {
        assert!(!list.text.contains(text.as_str()), "{text}: {}", list.text);
    }

    let names = [
        (said, "said"),
        (file, "file"),
        (w.member.id, "member"),
        (w.guest.id, "guest"),
        (w.owner.id, "owner"),
        (w.room, "room"),
    ];
    let case = w.opens(&w.admin, said).await;
    let plain = without_ids_and_times(&case.to_string(), &names).replace("\"time\"", "0");
    let plain: Value = serde_json::from_str(&plain.replace(":time", ":0")).expect("json");
    let copy = json!({
        "name": "member", "messageType": "text", "body": body, "cardWords": [], "edited": false,
        "files": [{"id": "file", "name": "a.png", "mime": "image/png", "sizeBytes": 10}],
    });
    let report = |by: &str, note: &str| {
        json!({
            "id": "id", "reason": "other", "note": note, "reportedAtMs": 0, "changed": false,
            "by": {"memberId": by, "name": by}, "copy": copy,
        })
    };
    assert_eq!(
        plain,
        json!({
            "id": "id", "target": {"kind": "message", "id": "said"}, "openedAtMs": 0, "outcome": null,
            "nameHidden": false, "gone": false,
            "whose": {"memberId": "member", "name": "member", "kind": "human"},
            "place": {"kind": "public", "channelId": "room", "name": "room"},
            "reports": [report("guest", &first), report("owner", &second)],
            "takeDown": "you", "removal": "allowed", "history": [],
        })
    );
    assert_eq!(w.opens(&w.owner, said).await["takeDown"], json!("another"));

    // Of somebody who was reported by name there is no message, no room and nothing to take down.
    let case = w.opens(&w.admin, w.guest.id).await;
    let parts = [
        "gone",
        "history",
        "id",
        "nameHidden",
        "openedAtMs",
        "outcome",
        "removal",
        "reports",
        "target",
        "whose",
    ];
    assert_eq!(keys(&case), BTreeSet::from(parts));
    assert_eq!(
        case["reports"][0]["copy"],
        json!({"name": "guest", "cardWords": [], "edited": false, "files": []})
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_wrote_it_owns_it_or_came_after_finds_nothing() {
    let _guard = test_lock().await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    let w = World::new().await.with_archive(&drive).await;
    // An administrator's own line with a file, one of their personal agent, and an answer they woke an agent for in a
    // thread.
    let own = w.say(&w.admin.jwt, w.room, None, "something bad").await;
    w.file_on(&*drive, (w.room, own, w.admin.id), b"0123456789")
        .await;
    let theirs = seat_agent(&w.su, w.ws, w.admin.id, "personal", false).await;
    exec(&w.su, &format!(
        "UPDATE agent SET classification = 'personal', classification_source = 'self_registration' WHERE member_id = '{}'",
        theirs.id
    ))
    .await;
    seat(&w.su, w.ws, w.room, theirs.id).await;
    let by_the_agent = w.say(&theirs.bearer, w.room, None, "something bad").await;
    let opening = w.bot_posts(w.room, "the work is done", None).await;
    w.say(&w.admin.jwt, w.room, Some(opening), "now say something bad")
        .await;
    let lease = w.claim().await;
    let woken = w.finish(&lease).await;

    for target in [
        message(own),
        member(w.admin.id),
        message(by_the_agent),
        member(theirs.id),
        message(woken),
    ] {
        w.report(&w.member, &target).await;
    }
    for target in [own, w.admin.id, by_the_agent, theirs.id, woken] {
        w.is_kept_from(&w.admin, target).await;
        // Control: whoever else runs the workspace opens it.
        w.opens(&w.owner, target).await;
    }
    assert_eq!(w.told(w.admin.id).await, (0, 0));
    assert_eq!(w.desk(&w.admin, "open").await, (vec![], 0));
    for who in [&w.owner, &w.other_admin] {
        assert_eq!(w.told(who.id).await, (5, 5));
        assert_eq!(w.desk(who, "open").await.1, 5);
    }
    // Ended, it is not there for them either.
    let case = w.case(own).await;
    assert_eq!(w.press(&w.owner, case, seen("keep")).await.status, 200);
    w.is_kept_from(&w.admin, own).await;
    assert_eq!(w.told(w.admin.id).await, (0, 0));

    // The owner is reported, seats somebody and says nothing of why. Neither of them ever finds it.
    let by_the_owner = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    let before = w.told(w.owner.id).await;
    w.report(&w.member, &message(by_the_owner)).await;
    let follower = w.reader().await;
    w.change_role(&w.owner, &follower, "admin").await;
    let done = async |body: Value| {
        let first = w.cases_about(by_the_owner).await[0];
        let done = w.press(&w.other_admin, first, body).await;
        assert_eq!(done.status, 200, "{}", done.text);
    };
    done(json!({"action": "note", "note": "careful"})).await;
    for who in [&w.owner, &follower] {
        w.is_kept_from(who, by_the_owner).await;
    }
    done(seen("delete_message")).await;
    for who in [&w.owner, &follower] {
        w.is_kept_from(who, by_the_owner).await;
    }
    assert_eq!(w.told(w.owner.id).await, before);
    assert_eq!(w.told(follower.id).await, (0, 0));
    // What is reported from now on reaches them like anybody who runs the workspace, or they could find out that there was
    // something before.
    let later = w.say(&w.owner.jwt, w.room, None, "something bad").await;
    w.report(&w.guest, &message(later)).await;
    w.opens(&follower, later).await;
    assert_eq!(w.told(follower.id).await, (1, 1));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn to_open_a_case_is_written_down_once() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let text = word("body");
    let said = w.say(&w.member.jwt, w.room, None, &text).await;
    w.report(&w.other_member, &message(said)).await;
    let case = w.case(said).await;
    for half in ["open", "ended"] {
        w.desk(&w.admin, half).await;
    }
    assert_eq!(w.openings(case).await, [], "a list opens nothing");
    let path = format!("/moderation/cases/{case}");
    let missing = format!("{path}/files/{}", Uuid::new_v4());
    assert_eq!(w.get(&w.member, &path).await.status, 404);
    // A file that is not there undoes what was written with it.
    assert_eq!(w.get(&w.admin, &missing).await.status, 404);
    assert_eq!(w.openings(case).await, [], "a refusal opens nothing");

    let devices = join_all((0..12).map(|_| w.get(&w.admin, &path))).await;
    assert!(devices.iter().all(|reply| reply.status == 200));
    w.opens(&w.admin, said).await;
    w.opens(&w.other_admin, said).await;
    let lines = w.openings(case).await;
    let who: Vec<Option<Uuid>> = lines.iter().map(|line| line.0).collect();
    assert_eq!(who, [Some(w.admin.id), Some(w.other_admin.id)]);
    for (_, detail) in lines {
        assert_eq!(detail, json!({"schema": "momo.moderation.case_opened.v1"}));
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_case_without_names_reads_alike_whoever_reported_it() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // Nobody knows who asked for these two lines. A member reports one, an administrator the other.
    let mut read = Vec::new();
    for reporter in [&w.member, &w.admin] {
        let said = w.bot_posts(w.room, "something bad", None).await;
        assert!(w.name_hidden(reporter, &message(said)).await);
        for reader in [&w.owner, &w.other_admin] {
            let case = w.opens(reader, said).await;
            assert_eq!(case["nameHidden"], json!(true));
            assert_eq!(case["reports"].as_array().map(Vec::len), Some(1));
            let known = [(said, "said"), (w.bot.id, "bot"), (w.room, "room")];
            read.push(without_ids_and_times(&case.to_string(), &known));
        }
        // Even the reporter reads no name. Only what they can do tells them that it was them, and they know that.
        if reporter.id == w.admin.id {
            let own = w.opens(&w.admin, said).await;
            assert_eq!(own["takeDown"], json!("another"));
            assert!(own["reports"][0].get("by").is_none(), "{own}");
        }
    }
    assert!(read[0].contains("\"takeDown\":\"you\""), "{}", read[0]);
    assert!(
        !read[0].contains("\"by\"") && !read[0].contains("note"),
        "{}",
        read[0]
    );
    assert!(read.iter().all(|one| *one == read[0]), "{read:#?}");
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_became_of_it_is_told_and_its_new_words_are_not() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let desk = &w.other_admin;
    // Between two others, in a room that is not the desk's, in a group the desk has left, and where everybody is.
    let between = channel(&w.su, w.ws, "dm", &[w.member.id, w.guest.id]).await;
    exec(&w.su, &format!(
        "INSERT INTO membership (workspace_id, channel_id, member_id, left_at, history_from_seq) VALUES ('{}', '{}', '{}', now(), 1000000)",
        w.ws, w.group, desk.id
    ))
    .await;
    let name = |room: Uuid| format!("c-{}", room.simple());
    exec(
        &w.su,
        &format!(
            "UPDATE channel SET name = '{}' WHERE id = '{}'",
            name(w.hall),
            w.hall
        ),
    )
    .await;
    for (room, author, reporter, place) in [
        (between, &w.member, &w.guest, json!({"kind": "direct"})),
        (w.group, &w.member, &w.admin, json!({"kind": "group"})),
        (w.closed, &w.admin, &w.owner, json!({"kind": "private"})),
        (
            w.hall,
            &w.admin,
            &w.owner,
            json!({"kind": "public", "channelId": w.hall, "name": name(w.hall)}),
        ),
    ] {
        let (before, after) = (word("before"), word("after"));
        let line = w.say(&author.jwt, room, None, &before).await;
        w.report(reporter, &message(line)).await;
        let case = w.opens(desk, line).await;
        assert_eq!(case["place"], place);
        let state = |case: &Value| (case["gone"].clone(), case["reports"][0]["changed"].clone());
        assert_eq!(state(&case), (json!(false), json!(false)), "{case}");

        let path = format!("/messages/{line}");
        let edit = Some(json!({"body": after}));
        let edited = w.call(&author.jwt, Method::PATCH, &path, edit).await;
        assert_eq!(edited.status, 200, "{}", edited.text);
        let case = w.opens(desk, line).await;
        assert_eq!(state(&case), (json!(false), json!(true)), "{case}");
        assert_eq!(case["reports"][0]["copy"]["body"], json!(before));
        assert!(!case.to_string().contains(&after), "{case}");

        let deleted = w.call(&author.jwt, Method::DELETE, &path, None).await;
        assert_eq!(deleted.status, 200, "{}", deleted.text);
        let case = w.opens(desk, line).await;
        assert_eq!(state(&case), (json!(true), json!(false)), "{case}");
        assert_eq!(case["reports"][0]["copy"]["body"], json!(before));
    }
    // Somebody who sits there reads where it is.
    let line = w.say(&w.owner.jwt, w.closed, None, "something bad").await;
    w.report(&w.admin, &message(line)).await;
    let place = w.opens(&w.admin, line).await["place"].clone();
    assert_eq!(id(&place["channelId"]), w.closed);
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_copy_stays_what_it_was() {
    let _guard = test_lock().await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    let w = World::new().await.with_archive(&drive).await;
    let photo = async |bytes: &[u8]| -> Uuid {
        let object = drive
            .put_object(w.room, "me.png", "image/png", bytes.to_vec())
            .await
            .expect("put a photo");
        let made: Uuid = one(&w.su, &format!(
            "INSERT INTO member_avatar_media (workspace_id, member_id, drive_file_id, name, mime, size_bytes, status) \
               VALUES ('{}', '{}', '{}', 'me.png', 'image/png', {}, 'complete') RETURNING id",
            w.ws, w.member.id, object.drive_file_id, bytes.len()
        ))
        .await;
        exec(
            &w.su,
            &format!(
                "UPDATE member SET avatar_media_id = '{made}' WHERE id = '{}'",
                w.member.id
            ),
        )
        .await;
        made
    };
    let then = photo(b"the photo of then").await;
    w.report(&w.other_member, &member(w.member.id)).await;
    photo(b"a nicer one").await;
    exec(
        &w.su,
        &format!(
            "UPDATE member SET display_name = 'somebody nicer' WHERE id = '{}'",
            w.member.id
        ),
    )
    .await;
    let case = w.opens(&w.admin, w.member.id).await;
    let copy = &case["reports"][0]["copy"];
    assert_eq!(
        (&copy["name"], &case["whose"]["name"]),
        (&json!("member"), &json!("member"))
    );
    assert_eq!(id(&copy["pictureId"]), then);
    let path = format!(
        "/moderation/cases/{}/files/{then}",
        w.case(w.member.id).await
    );
    let bytes = w.get(&w.admin, &path).await;
    assert_eq!(
        (bytes.status, bytes.text.as_str()),
        (200, "the photo of then")
    );

    // The picture of a face is in the copy itself, and outlives the face.
    let drawn = w.emoji(w.member.id, None, None).await;
    assert_eq!(
        w.report_emoji(&w.other_member, drawn, "other").await.status,
        200
    );
    assert_eq!(w.opens(&w.admin, drawn).await["gone"], json!(false));
    let path = format!("/expressions/{drawn}");
    let deleted = w.call(&w.member.jwt, Method::DELETE, &path, None).await;
    assert_eq!(deleted.status, 200, "{}", deleted.text);
    let case = w.opens(&w.admin, drawn).await;
    assert_eq!(case["gone"], json!(true));
    assert_eq!(
        case["whose"],
        json!({"memberId": w.member.id, "name": "somebody nicer", "kind": "human"})
    );
    let copy = &case["reports"][0]["copy"];
    assert_eq!(copy["name"], json!("a face"));
    let picture = id(&copy["pictureId"]);
    let path = format!("/moderation/cases/{}/files/{picture}", w.case(drawn).await);
    let bytes = w.get(&w.admin, &path).await;
    assert_eq!((bytes.status, bytes.text.as_str()), (200, "large picture"));
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_file_opens_only_from_the_case_that_holds_it() {
    let _guard = test_lock().await;
    let drive: Arc<dyn DriveArchive> = Arc::new(StubDriveArchive::new(""));
    let w = World::new().await.with_archive(&drive).await;
    let desk = &w.other_admin;
    // Two cases about one line, because nobody knows who asked for it, and one about another line.
    let line = w.bot_posts(w.room, "look at this", None).await;
    let file = w
        .file_on(&*drive, (w.room, line, w.bot.id), b"0123456789")
        .await;
    for reporter in [&w.member, &w.other_member] {
        w.report(reporter, &message(line)).await;
    }
    let shared = w.cases_about(line).await;
    assert_eq!(shared.len(), 2);
    let other = w
        .say(
            &w.member.jwt,
            w.closed_to(&w.member).await,
            None,
            "and this",
        )
        .await;
    let room: Uuid = one(
        &w.su,
        &format!("SELECT channel_id FROM message WHERE id = '{other}'"),
    )
    .await;
    let hidden = w
        .file_on(&*drive, (room, other, w.member.id), b"abcdef")
        .await;
    w.report(&w.guest, &message(other)).await;
    let its_case = w.case(other).await;

    // The message goes. In the room its file is gone with it.
    let done = w.press(desk, shared[0], seen("delete_message")).await;
    assert_eq!(done.status, 200, "{}", done.text);
    let gone = w
        .get(
            desk,
            &format!("/channels/{}/attachments/{file}/content", w.room),
        )
        .await;
    assert_eq!(gone.status, 404, "{}", gone.text);
    let path = |case: Uuid, file: Uuid| format!("/moderation/cases/{case}/files/{file}");
    let missing = w.get(desk, &path(Uuid::new_v4(), file)).await;
    for (case, held, bytes) in [
        (shared[0], file, Some("0123456789")),
        (shared[1], file, Some("0123456789")),
        (its_case, hidden, Some("abcdef")),
        (its_case, file, None),
        (shared[0], hidden, None),
        (shared[0], Uuid::new_v4(), None),
    ] {
        let reply = w.get(desk, &path(case, held)).await;
        match bytes {
            Some(bytes) => assert_eq!((reply.status, reply.text.as_str()), (200, bytes)),
            None => assert_eq!((reply.status, &reply.text), (404, &missing.text)),
        }
    }

    // As a download, a range at a time, and kept by nobody on the way.
    let url = format!("{}/v1/workspaces/{}{}", w.base, w.ws, path(shared[0], file));
    let ask = |method: Method| w.http.request(method, &url).bearer_auth(&desk.jwt);
    let part = ask(Method::GET)
        .header("range", "bytes=2-4")
        .send()
        .await
        .expect("a part");
    let header = |name: &str| {
        part.headers()
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    assert_eq!(part.status(), 206);
    assert_eq!(header("content-range"), "bytes 2-4/10");
    assert_eq!(header("cache-control"), "private, no-store, no-transform");
    assert_eq!(header("content-disposition"), "attachment");
    assert_eq!(header("x-content-type-options"), "nosniff");
    assert_eq!(part.text().await.expect("bytes"), "234");
    let head = ask(Method::HEAD).send().await.expect("a head");
    assert_eq!(head.status(), 200);
    assert_eq!(
        head.headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok()),
        Some("10")
    );

    // A room that became confidential gives up nothing, not even that there was a file.
    exec(&w.su, &format!(
        "INSERT INTO channel_file_policy (workspace_id, channel_id, is_confidential, export_scope, content_read_ceiling, organize_mode) \
         VALUES ('{}', '{room}', true, 'channel_only', 'none', 'off')",
        w.ws
    ))
    .await;
    let reply = w.get(desk, &path(its_case, hidden)).await;
    assert_eq!((reply.status, &reply.text), (404, &missing.text));
    assert_eq!(
        w.opens(desk, other).await["reports"][0]["copy"]["files"],
        json!([])
    );

    // When its time is over the case is not there, and neither is what it held.
    exec(&w.su, &format!("UPDATE moderation_case SET closed_at = closed_at - interval '31 days', opened_at = opened_at - interval '31 days' WHERE id = '{}'", shared[0])).await;
    for rest in [String::new(), format!("/files/{file}")] {
        let reply = w
            .get(desk, &format!("/moderation/cases/{}{rest}", shared[0]))
            .await;
        assert_eq!((reply.status, &reply.text), (404, &missing.text), "{rest}");
    }
    assert_eq!(
        w.get(desk, &path(shared[1], file)).await.status,
        200,
        "the other case still holds it"
    );
}

impl World {
    /// A private room of this person and the guest.
    async fn closed_to(&self, who: &Person) -> Uuid {
        channel(&self.su, self.ws, "private", &[who.id, self.guest.id]).await
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn what_can_still_be_done_is_said_beforehand() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let another_owner = seat_person(&w.su, w.ws, "second-owner", "owner").await;
    seat(&w.su, w.ws, w.room, another_owner.id).await;
    let remove = json!({"action": "remove_member", "seen": "open", "deleteMessage": false});
    let gone = w.reader().await;
    for (author, reader, removal, status) in [
        (&w.other_admin, &w.admin, "rank", 403),
        (&another_owner, &w.owner, "owner", 403),
        (&w.other_admin, &w.owner, "allowed", 200),
        (&w.member, &w.admin, "allowed", 200),
        (&gone, &w.admin, "left", 200),
    ] {
        let said = w.say(&author.jwt, w.room, None, "something bad").await;
        w.report(&w.other_member, &message(said)).await;
        if removal == "left" {
            let path = format!("/members/{}", author.id);
            let left = w.call(&w.owner.jwt, Method::DELETE, &path, None).await;
            assert!(left.status < 300, "{}", left.text);
        }
        let case = w.opens(reader, said).await;
        assert_eq!(case["removal"], json!(removal), "{}", author.id);
        let pressed = w.press(reader, w.case(said).await, remove.clone()).await;
        assert_eq!(pressed.status, status, "{removal}: {}", pressed.text);
    }

    // Reported by an administrator: somebody else takes it down, or, when they are alone with it, only if whoever wrote it
    // ranks below them.
    let small = World::new().await;
    for who in [&small.admin, &small.other_admin] {
        small.role(who, "member").await;
    }
    let by_a_member = small
        .say(&small.member.jwt, small.room, None, "something bad")
        .await;
    small.report(&small.owner, &message(by_a_member)).await;
    assert_eq!(
        small.opens(&small.owner, by_a_member).await["takeDown"],
        json!("you")
    );
    let case = small.case(by_a_member).await;
    assert_eq!(
        small
            .press(&small.owner, case, seen("delete_message"))
            .await
            .status,
        200
    );

    // An administrator alone with what the owner wrote.
    let tiny = World::new().await;
    tiny.role(&tiny.other_admin, "member").await;
    let by_the_owner = tiny
        .say(&tiny.owner.jwt, tiny.room, None, "something bad")
        .await;
    tiny.report(&tiny.admin, &message(by_the_owner)).await;
    assert_eq!(
        tiny.opens(&tiny.admin, by_the_owner).await["takeDown"],
        json!("nobody")
    );
    let case = tiny.case(by_the_owner).await;
    assert_eq!(
        tiny.press(&tiny.admin, case, seen("delete_message"))
            .await
            .status,
        403
    );

    // What was done is told: a note, and then the end, by whom.
    let said = small
        .say(&small.other_member.jwt, small.room, None, "something bad")
        .await;
    small.report(&small.guest, &message(said)).await;
    let case = small.case(said).await;
    let note = json!({"action": "note", "note": "asked them first"});
    for body in [
        note,
        json!({"action": "remove_member", "seen": "open", "deleteMessage": true}),
    ] {
        let pressed = small.press(&small.owner, case, body).await;
        assert_eq!(pressed.status, 200, "{}", pressed.text);
    }
    let read = small.opens(&small.owner, said).await;
    assert_eq!(read["outcome"], json!("message_deleted_member_removed"));
    let by = json!({"memberId": small.owner.id, "name": "owner"});
    let mut history = read["history"].clone();
    for line in history.as_array_mut().expect("history") {
        assert!(line["atMs"]
            .take()
            .as_i64()
            .is_some_and(|at| at > 1_700_000_000_000));
    }
    assert_eq!(
        history,
        json!([
            {"action": "note", "by": by, "atMs": null, "messageDeleted": false, "note": "asked them first"},
            {"action": "remove_member", "by": by, "atMs": null, "messageDeleted": true},
        ])
    );
    assert_eq!(
        (&read["gone"], &read["removal"]),
        (&json!(true), &json!("left"))
    );
    assert_eq!(
        small.desk(&small.owner, "ended").await.0.first(),
        Some(&case)
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_list_goes_on_where_it_stopped() {
    let _guard = test_lock().await;
    let w = World::new().await;
    // 120 open and 60 ended, four of a kind at the same moment, and one of each that is not there any more.
    let (ws, who, by) = (w.ws, w.member.id, w.owner.id);
    exec(&w.su, &format!(
        "INSERT INTO moderation_case (workspace_id, member_id, hidden_from, names_shown, opened_at, closed_at, outcome, closed_by) \
           SELECT '{ws}', '{who}', ARRAY['{who}']::uuid[], false, now() - interval '20 days' + (n / 4) * interval '1 minute', \
                  CASE WHEN n > 120 THEN now() - interval '10 days' + (n / 4) * interval '1 minute' END, \
                  CASE WHEN n > 120 THEN 'kept' END, CASE WHEN n > 120 THEN '{by}'::uuid END \
             FROM generate_series(1, 180) AS n; \
         INSERT INTO moderation_case (workspace_id, member_id, hidden_from, names_shown, opened_at, closed_at, outcome, closed_by) VALUES \
           ('{ws}', '{who}', '{{}}', false, now() - interval '181 days', NULL, NULL, NULL), \
           ('{ws}', '{who}', '{{}}', false, now() - interval '40 days', now() - interval '31 days', 'kept', '{by}');"
    ))
    .await;
    for (half, order, there) in [
        ("open", "closed_at IS NULL ORDER BY opened_at, id", 120),
        (
            "ended",
            "closed_at IS NOT NULL ORDER BY closed_at DESC, id DESC",
            60,
        ),
    ] {
        let mut read = Vec::new();
        let mut cursor = String::new();
        let mut pages = 0;
        loop {
            let page = w
                .get(&w.admin, &format!("/moderation/cases?list={half}{cursor}"))
                .await;
            assert_eq!(page.status, 200, "{}", page.text);
            assert_eq!(page.body["openCount"], json!(120));
            let cases = page.body["cases"].as_array().expect("cases");
            assert!(cases.len() <= 50);
            read.extend(cases.iter().map(|case| id(&case["id"])));
            pages += 1;
            match page.body.get("nextCursor") {
                Some(next) => cursor = format!("&cursor={}", next.as_str().expect("a cursor")),
                None => break,
            }
        }
        let all: Vec<Uuid> = sqlx::query_scalar(&format!(
            "SELECT id FROM moderation_case WHERE workspace_id = $1 AND opened_at > now() - interval '30 days' AND {order}"
        ))
        .bind(ws)
        .fetch_all(&w.su)
        .await
        .expect("cases");
        assert_eq!((read.len(), pages), (there, there / 50 + 1), "{half}");
        assert_eq!(read, all, "{half}");
    }
    for bad in [
        "?list=all",
        "?cursor=1",
        "?cursor=1_2",
        "?list=open&cursor=",
    ] {
        let refused = w.get(&w.admin, &format!("/moderation/cases{bad}")).await;
        assert_eq!(refused.status, 400, "{bad}: {}", refused.text);
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn only_a_person_who_runs_the_workspace_reads_the_desk() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.member.jwt, w.room, None, "something bad").await;
    w.report(&w.other_member, &message(said)).await;
    let case = w.case(said).await;
    let report: Uuid = one(
        &w.su,
        &format!("SELECT id FROM moderation_report WHERE case_id = '{case}'"),
    )
    .await;
    let developer = w.developer_of(w.admin.id).await;
    let narrow = momo_auth::sign_push_fetch(w.admin.id, w.ws, TEST_JWT_SECRET)
        .expect("sign")
        .token;
    let paths = |case: Uuid| {
        [
            "/moderation/cases".to_string(),
            format!("/moderation/cases/{case}"),
            format!("/moderation/cases/{case}/files/{report}"),
        ]
    };
    for bearer in [&w.script.bearer, &w.bot.bearer, &developer, &narrow] {
        for path in paths(case) {
            let refused = w.call(bearer, Method::GET, &path, None).await;
            assert_eq!(refused.status, 403, "{path}: {}", refused.text);
        }
    }
    let nothing = paths(Uuid::new_v4());
    for who in [&w.member, &w.other_member, &w.guest] {
        for (path, missing) in paths(case).iter().zip(&nothing).skip(1) {
            let (theirs, missing) = (w.get(who, path).await, w.get(who, missing).await);
            assert_eq!(
                (theirs.status, &theirs.text),
                (404, &missing.text),
                "{path}"
            );
        }
        assert_eq!(w.get(who, "/moderation/cases").await.status, 403);
    }
    for bad in ["not-a-case".to_string(), format!("{case}/files/not-a-file")] {
        let refused = w.get(&w.admin, &format!("/moderation/cases/{bad}")).await;
        assert_eq!(refused.status, 400, "{bad}: {}", refused.text);
    }
    // An administrator of another workspace.
    let other = World::new().await;
    let path = format!("{}/v1/workspaces/{}/moderation/cases/{case}", w.base, w.ws);
    let refused = w
        .http
        .get(path)
        .bearer_auth(&other.admin.jwt)
        .send()
        .await
        .expect("an answer");
    assert_eq!(refused.status(), 403);
    assert_eq!(w.openings(case).await, []);
    // Control.
    w.opens(&w.admin, said).await;
}

// ---- who is told -----------------------------------------------------------------------------------------------------

/// Everything about reports that was sent out since `after`: the kind, the channel or the person, and the rest of it.
async fn sent_since(w: &World, after: i64) -> Vec<Value> {
    sqlx::query_scalar(
        "SELECT jsonb_build_object('kind', kind, 'payload', payload) FROM outbox \
          WHERE workspace_id = $1 AND id > $2 AND (kind = 'push_system' OR payload #>> '{data,type}' LIKE 'moderation%') ORDER BY id",
    )
    .bind(w.ws)
    .bind(after)
    .fetch_all(&w.su)
    .await
    .expect("outbox")
}

async fn last(w: &World) -> i64 {
    one(&w.su, "SELECT coalesce(max(id), 0) FROM outbox").await
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn whoever_may_see_it_is_told_and_nobody_else() {
    let _guard = test_lock().await;
    let w = World::new().await;
    let said = w.say(&w.admin.jwt, w.room, None, "something bad").await;
    let drawn = w.emoji(w.admin.id, None, None).await;
    // How many pushes and frames each of them got so far.
    let count = async || {
        let mut counts = Vec::new();
        for who in [
            &w.owner,
            &w.other_admin,
            &w.admin,
            &w.member,
            &w.other_member,
        ] {
            counts.push(w.told(who.id).await);
        }
        counts
    };
    let (none, mut before) = ((0, 0), last(&w).await);
    let step = async |what: &str, before: &mut i64| {
        let sent = sent_since(&w, *before).await;
        *before = last(&w).await;
        for row in &sent {
            let text = row.to_string().to_lowercase();
            for secret in [said, drawn, w.room] {
                assert!(!text.contains(&secret.to_string()), "{what}: {row}");
            }
            for case in [w.cases_about(said).await, w.cases_about(drawn).await].concat() {
                assert!(!text.contains(&case.to_string()), "{what}: {row}");
            }
            if row["kind"] == json!("push_system") {
                let keys = keys(&row["payload"]);
                assert!(
                    !keys.contains("channel_id") && !keys.contains("case_id"),
                    "{row}"
                );
            } else {
                assert_eq!(row["payload"]["data"]["payload"], json!({}), "{row}");
            }
        }
        sent.len()
    };

    w.report(&w.member, &message(said)).await;
    assert_eq!(count().await, [(1, 1), (1, 1), none, (0, 1), none]);
    assert_eq!(step("a report", &mut before).await, 5);
    // The same report again reaches only the apps of whoever sent it.
    w.report(&w.member, &message(said)).await;
    assert_eq!(count().await, [(1, 1), (1, 1), none, (0, 2), none]);
    assert_eq!(step("again", &mut before).await, 1);
    // Another one of the same line, by one of those who see it.
    w.report(&w.owner, &message(said)).await;
    assert_eq!(count().await, [(2, 2), (2, 2), none, (0, 2), none]);
    assert_eq!(step("one more", &mut before).await, 4);
    assert_eq!(
        w.report_emoji(&w.other_member, drawn, "face").await.status,
        200
    );
    assert_eq!(count().await, [(3, 3), (3, 3), none, (0, 2), (0, 1)]);
    assert_eq!(step("a face", &mut before).await, 5);
    // A refused one.
    let refused = w
        .try_report(&w.member, &message(Uuid::new_v4()), "spam", None)
        .await;
    assert_eq!(
        (refused.status, step("refused", &mut before).await),
        (404, 0)
    );

    // To open it tells nobody. To end it tells those who see it and those who reported it, and rings nowhere.
    w.opens(&w.owner, said).await;
    assert_eq!(step("opened", &mut before).await, 0);
    let done = w
        .press(&w.other_admin, w.case(said).await, seen("delete_message"))
        .await;
    assert_eq!(done.status, 200, "{}", done.text);
    assert_eq!(count().await, [(3, 4), (3, 4), none, (0, 3), (0, 1)]);
    assert_eq!(step("handled", &mut before).await, 3);

    // Nobody can see it: whoever sent it reads again, and nothing rings.
    let alone = World::new().await;
    for who in [&alone.admin, &alone.other_admin] {
        alone.role(who, "member").await;
    }
    let sent = alone
        .try_report(&alone.member, &member(alone.owner.id), "spam", None)
        .await;
    assert_eq!(sent.body["sent"], json!(false), "{}", sent.text);
    assert_eq!(alone.told(alone.owner.id).await, (0, 0));
    assert_eq!(alone.told(alone.member.id).await, (0, 1));
}

/// Nothing that an earlier test left open is due.
async fn nothing_is_due(w: &World) {
    exec(
        &w.su,
        "UPDATE moderation_case SET remind_at = NULL WHERE remind_at IS NOT NULL",
    )
    .await;
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn a_case_that_waits_is_announced_once_more() {
    let _guard = test_lock().await;
    let (w, other) = (World::new().await, World::new().await);
    nothing_is_due(&w).await;
    let mut lines = Vec::new();
    for world in [&w, &other] {
        for _ in 0..3 {
            let said = world
                .say(&world.admin.jwt, world.room, None, "something bad")
                .await;
            world.report(&world.member, &message(said)).await;
            lines.push(said);
        }
    }
    let pass = async || remind_once(&w.app).await.expect("a pass");
    assert_eq!(
        pass().await,
        Some(Reminded::default()),
        "not on the same day"
    );
    let first = format!(
        "'{}'",
        lines
            .iter()
            .map(Uuid::to_string)
            .collect::<Vec<_>>()
            .join("','")
    );
    let hours: Vec<i64> = sqlx::query_scalar(&format!(
        "SELECT DISTINCT (extract(epoch FROM remind_at - opened_at) / 3600)::bigint FROM moderation_case WHERE target_id IN ({first})"
    ))
    .fetch_all(&w.su)
    .await
    .expect("hours");
    assert_eq!(hours, [20]);

    // Twenty hours later. One was ended meanwhile, and one the database does not get through.
    let done = w
        .press(&w.owner, w.case(lines[0]).await, seen("keep"))
        .await;
    assert_eq!(done.status, 200, "{}", done.text);
    let late = |ids: String| {
        format!("UPDATE moderation_case SET opened_at = opened_at - interval '20 hours', remind_at = remind_at - interval '20 hours' WHERE target_id IN ({ids})")
    };
    exec(&w.su, &late(first)).await;
    let stuck = w.case(lines[1]).await;
    exec(&w.su, &format!(
        "CREATE FUNCTION public.t_stuck() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stuck'; END $$; \
         CREATE TRIGGER t_stuck BEFORE UPDATE ON moderation_case FOR EACH ROW WHEN (OLD.id = '{stuck}') EXECUTE FUNCTION public.t_stuck();"
    ))
    .await;
    let told = async || (w.told(w.owner.id).await, other.told(other.owner.id).await);
    let before = told().await;
    let passes = join_all((0..4).map(|_| remind_once(&w.app))).await;
    let mut all = Reminded::default();
    for pass in passes.into_iter().filter_map(|pass| pass.expect("a pass")) {
        all.cases += pass.cases;
        all.failed = all.failed.max(pass.failed);
    }
    exec(
        &w.su,
        "DROP TRIGGER t_stuck ON moderation_case; DROP FUNCTION public.t_stuck();",
    )
    .await;
    assert_eq!(
        all,
        Reminded {
            cases: 4,
            failed: 1
        },
        "each once"
    );
    let after = told().await;
    assert_eq!(
        (after.0 .0 - before.0 .0, after.1 .0 - before.1 .0),
        (1, 3),
        "pushes"
    );
    assert_eq!(
        (after.0 .1, after.1 .1),
        (before.0 .1, before.1 .1),
        "no frame: nothing changed"
    );
    assert_eq!(w.told(w.admin.id).await, (0, 0), "whoever wrote it");
    assert_eq!(
        pass().await,
        Some(Reminded {
            cases: 1,
            failed: 0
        }),
        "the one that was stuck"
    );
    assert_eq!(pass().await, Some(Reminded::default()), "and that was all");

    // Somebody else reports it as well, and its day starts again.
    w.report(&w.other_member, &message(lines[2])).await;
    assert_eq!(pass().await, Some(Reminded::default()));
    exec(&w.su, &late(format!("'{}'", lines[2]))).await;
    assert_eq!(
        pass().await,
        Some(Reminded {
            cases: 1,
            failed: 0
        })
    );
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_server_reminds_when_it_starts() {
    let _guard = test_lock().await;
    let w = World::new().await;
    nothing_is_due(&w).await;
    let said = w.say(&w.admin.jwt, w.room, None, "something bad").await;
    w.report(&w.member, &message(said)).await;
    exec(
        &w.su,
        &format!("UPDATE moderation_case SET remind_at = now() WHERE target_id = '{said}'"),
    )
    .await;
    let (mut command, base) = server_with(CONTACT);
    let quiet = command.stdout(Stdio::null()).stderr(Stdio::null());
    let mut running = Running(quiet.spawn().expect("start"));
    while w.http.get(format!("{base}/health")).send().await.is_err() {
        let ended = running.0.try_wait().expect("look at the server");
        assert!(ended.is_none(), "the server stopped: {ended:?}");
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let started = Instant::now();
    while w.told(w.owner.id).await.0 < 2 {
        assert!(
            started.elapsed() < Duration::from_secs(30),
            "nobody was reminded"
        );
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

#[tokio::test]
#[ignore = "needs DATABASE_URL to an isolated pgvector/pg18 DB"]
async fn the_operators_address_is_in_the_settings() {
    let _guard = test_lock().await;
    let (w, without) = (World::new().await, World::with_contact(None).await);
    for who in [&w.owner, &w.member, &w.guest] {
        let read = w.get(who, "").await;
        assert_eq!(
            read.body["workspace"]["operatorContactUrl"],
            json!(CONTACT),
            "{}",
            read.text
        );
    }
    let read = without.get(&without.member, "").await;
    assert_eq!(read.status, 200, "{}", read.text);
    assert!(
        read.body["workspace"].get("operatorContactUrl").is_none(),
        "{}",
        read.text
    );
}
