//! What becomes of an attached folder (ADR-0216 증보 2026-12-25 D36 · D37): attaching, attaching again and detaching, an
//! end that comes from the server, a process killed halfway, and an `oort mcp` that is open all the while. As in
//! `attach.rs`: the real binary in real folders, and what happened is read from what the stand-in server received and from
//! the files, never from `oort`'s own words.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `r45_*` | a folder that cannot be attached reads no token and asks nobody; a terminal's token is left unread; what is not one project's is not attached, and what is one project's is not the one login; a browser's login that is not kept after all is ended once, and a card never | the folder is looked at later, a refusal saves, what was refused is not ended |
//! | `r46_*` | detaching ends one connection and forgets it, whatever the server says; attaching again ends the old one only when the new one is in; killed at any of five places, the next command leaves as many credentials as rows, and an old connection is ended once if its row was gone; a credential that is not found keeps its row where another `HOME` is why, and is never said to be removed | a credential stays because the server did not answer, the old one is ended first, the note is not written, half a write is left lying or one still going on is taken for that |
//! | `r47_*` | only the door's own word, asked for twice, ends a card here; a login whose refresh is refused is closed for now; one tool's end is not another's; what was attached in the meantime stays | the first 401 or a refused refresh forgets, the row goes too, one ended row closes the folder |
//! | `r48_*` | an open `oort mcp` sends nothing once its folder answers something else, stays, and says so; a folder a branch takes away and brings back goes on | the folder is not asked again, only the own row is looked at, the process ends, the working folder is asked for anew |
//! | `r49_*` | nothing the server is sent says where a folder is; no secret and no control character in anything shown | a connection is named after its folder, a path is printed as it is |
//! | `the_one_login_*` | (#4752 M3) the one login done again ends the login before it, after the new one is in, and never a card | the old one is ended first, or not at all |

mod common;

use std::cell::RefCell;
use std::fs;
use std::io::{BufRead, BufReader, Write};
use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Command, Output, Stdio};
use std::time::Duration;

use common::desk::*;
use common::*;
use serde_json::{json, Value};

fn chmod(path: &Path, mode: u32) {
    fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod");
}

/// The list and every credential of an attached folder, byte for byte.
type Everything = (Option<Vec<u8>>, Vec<(PathBuf, Vec<u8>)>);

fn everything(desk: &Desk) -> Everything {
    let read = |file: PathBuf| {
        let bytes = fs::read(&file).expect("read");
        (file, bytes)
    };
    (
        desk.list_bytes(),
        desk.kept().into_iter().map(read).collect(),
    )
}

fn state_of(desk: &Desk, card: &Card) -> Value {
    let rows = desk.rows();
    let row = rows
        .iter()
        .find(|row| row["connectionId"] == card.id.as_str());
    row.expect("its row")["state"].clone()
}

// ---------------------------------------------------------------------------------------------------
// R45
// ---------------------------------------------------------------------------------------------------

/// `oort login --here --with-token` in a shell that prints its exit code and then whatever it left of the input.
fn login_and_the_rest(desk: &Desk, folder: &Path, input: &str) -> Output {
    let login = desk.card_login(folder);
    let mut shell = Command::new("/bin/sh");
    shell
        .current_dir(folder)
        .env_clear()
        .envs(
            login
                .get_envs()
                .filter_map(|(name, value)| Some((name, value?))),
        )
        .args(["-c", "\"$0\" \"$@\"; echo \"exit $?\"; /bin/cat"])
        .arg(login.get_program())
        .args(login.get_args())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    desk.feed(&mut shell, input)
}

#[test]
fn r45_a_folder_that_cannot_be_attached_reads_no_token_and_asks_nobody() {
    let desk = Desk::new();
    let card = desk.issue(Some(1), Some(CLAUDE));
    let token = format!("{}\n", card.token);
    let (app, broken) = (desk.repo("app"), desk.repo("line\nbreak"));
    let home = fs::canonicalize(desk.home.account()).expect("the account's home");
    let above = home.parent().expect("a parent").to_path_buf();
    let refused = |folder: &Path, exit: i32| {
        let (out, requests) = desk.watch(|| login_and_the_rest(&desk, folder, &token));
        assert_eq!(
            stdout(&out),
            format!("exit {exit}\n{token}"),
            "{}",
            stderr(&out)
        );
        assert!(requests.is_empty(), "{requests:?}");
        // Nor is a browser asked for.
        let mut browser = desk.browser_login(folder, &["--here"]);
        let (out, requests) = desk.watch(|| browser.output().expect("run oort"));
        assert_eq!((code(&out), requests.len()), (exit, 0), "{}", stderr(&out));
        assert!(!stderr(&out).contains("http"), "{}", stderr(&out));
    };
    for folder in [&home, &above, &broken] {
        refused(folder, 2);
    }
    assert!(desk.list_bytes().is_none() && desk.kept().is_empty());
    // The pair: where it can be attached the token is read, and nothing is left of it.
    let out = login_and_the_rest(&desk, &app, &token);
    assert!(stdout(&out).ends_with("\nexit 0\n"), "{}", stderr(&out));
    assert_eq!(desk.both(&app, None), both(&card));
    // With a list that cannot be read no folder can be attached either.
    fs::write(desk.list_path(), "{").expect("damage it");
    refused(&desk.repo("other"), 1);
}

#[test]
fn r45_a_token_is_not_taken_from_a_terminal() {
    use rustix::pty::{grantpt, openpt, ptsname, unlockpt, OpenptFlags};
    let desk = Desk::new();
    let repo = desk.repo("app");
    let card = desk.issue(Some(1), Some(CLAUDE));
    let person = openpt(OpenptFlags::RDWR | OpenptFlags::NOCTTY).expect("a terminal");
    grantpt(&person).expect("grant");
    unlockpt(&person).expect("unlock");
    let name = ptsname(&person, Vec::new()).expect("its name");
    let terminal = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .custom_flags(OpenptFlags::NOCTTY.bits() as i32)
        .open(name.to_str().expect("a path"))
        .expect("open it");
    // The person has typed it already.
    let mut person = fs::File::from(person);
    writeln!(person, "{}", card.token).expect("type");

    let stdin = terminal.try_clone().expect("the same terminal");
    let mut login = desk.card_login(&repo);
    login.arg("--json").stdin(stdin);
    let (out, requests) = desk.watch(|| login.output().expect("run oort"));
    assert_eq!(refusal(&out), "token_terminal");
    assert_eq!((code(&out), requests.len()), (2, 0));
    assert!(desk.list_bytes().is_none() && desk.kept().is_empty());
    let mut line = String::new();
    BufReader::new(terminal).read_line(&mut line).expect("read");
    assert_eq!(line.trim_end(), card.token, "nobody took it");
}

#[test]
fn r45_a_card_goes_where_it_belongs_or_nowhere() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let login = desk.one_login();
    let logins = || {
        let mut files = vec![desk.home.oort_dir().join("current.json")];
        let folder = desk.home.oort_dir().join("credentials");
        files.extend(
            fs::read_dir(folder)
                .expect("credentials")
                .map(|entry| entry.expect("entry").path()),
        );
        files
            .into_iter()
            .map(|file| fs::read(file).expect("read"))
            .collect::<Vec<_>>()
    };
    let before = logins();

    let wide = desk.issue(None, Some(CLAUDE));
    let mut here = desk.card_login(&repo);
    let out = desk.feed(here.arg("--json"), &format!("{}\n", wide.token));
    assert_eq!((refusal(&out).as_str(), code(&out)), ("not_one_project", 2));
    assert!(desk.list_bytes().is_none() && desk.kept().is_empty());

    let narrow = desk.issue(Some(1), Some(CLAUDE));
    let origin = desk.mock.origin();
    let args = [
        "login",
        "--with-token",
        "--server",
        &origin,
        "--storage",
        "file",
        "--json",
    ];
    let out = desk.feed(desk.oort(&repo).args(args), &format!("{}\n", narrow.token));
    assert_eq!(
        (refusal(&out).as_str(), code(&out)),
        ("login_needs_here", 2)
    );
    assert!(
        stderr(&out).contains("oort login --here"),
        "{}",
        stderr(&out)
    );
    assert_eq!(logins(), before, "the one login is what it was");
    // Neither card was ended: it is shown once, and the person will want it now.
    assert!(desk.ends().is_empty());
    // One that is over is of no use anywhere, and another login is not the way out.
    let over = desk.issue(Some(1), Some(CLAUDE));
    desk.end_in_the_app(&over);
    let out = desk.try_attach(&repo, &over);
    assert_eq!(code(&out), 3, "{}", stderr(&out));
    assert!(
        stderr(&out).contains("앱에서 연결을 새로"),
        "{}",
        stderr(&out)
    );
    assert!(desk.list_bytes().is_none() && desk.kept().is_empty());
    assert_eq!(code(&desk.try_attach(&repo, &narrow)), 0);
    assert_eq!(desk.both(&repo, None), both(&narrow));
    assert!(!desk.is_ended(&login));
}

#[test]
fn r45_a_browsers_login_is_the_folders_connection_or_is_ended() {
    let desk = Desk::new();
    let (repo, taken) = (desk.repo("app"), desk.repo("taken"));
    let there = desk.attach(&taken, 5, CLAUDE);
    let before = everything(&desk);
    let nothing_kept = |what: &str, out: &Output, login: &Card, ends: usize| {
        assert_eq!(
            desk.ends().len(),
            ends,
            "{what}: ended, and once: {}",
            stderr(out)
        );
        assert_eq!(desk.ends()[ends - 1].id, login.id, "{what}");
        assert!(!desk.home.oort_dir().exists(), "{what}: no login is kept");
    };

    // ④ refuses, there is no place to keep it, or the server does not say what it is.
    let keychain = |folder: &Path| {
        let mut command = desk.oort(folder);
        command.args([
            "login",
            "--no-browser",
            "--here",
            "--server",
            &desk.mock.origin(),
        ]);
        command.args(["--storage", "keychain"]);
        command
    };
    let here: &[&str] = &["--here"];
    let ways: [(&str, Command, Option<u32>, &str); 4] = [
        (
            "not one project's",
            desk.browser_login(&repo, here),
            None,
            "not_one_project",
        ),
        (
            "another project's folder",
            desk.browser_login(&taken, here),
            Some(6),
            "folder_attached_elsewhere",
        ),
        (
            "no keychain",
            keychain(&repo),
            Some(1),
            "keychain_unavailable",
        ),
        (
            "without --here",
            desk.browser_login(&repo, &[]),
            Some(1),
            "login_needs_here",
        ),
    ];
    let mut ends = 0;
    for (what, mut command, project, refused) in ways {
        let login = desk.login(project, Some(CLAUDE));
        let out = desk.approve(command.arg("--json"), &login, || {});
        ends += 1;
        assert_eq!(refusal(&out), refused, "{what}");
        nothing_kept(what, &out, &login, ends);
        assert_eq!(everything(&desk), before, "{what}");
    }
    for more in [here, &[]] {
        let login = desk.login(Some(1), Some(CLAUDE));
        desk.instead("GET", "/dev-access/self", Response::json(500, &json!({})));
        let out = desk.approve(desk.browser_login(&repo, more).arg("--json"), &login, || {});
        desk.as_usual();
        ends += 1;
        assert_eq!(code(&out), 7, "{more:?}: {}", stderr(&out));
        nothing_kept("no answer", &out, &login, ends);
        assert_eq!(everything(&desk), before);
    }

    // ⑤ looks again: the folder was attached to another project while the page was open.
    let (login, other) = (
        desk.login(Some(1), Some(CLAUDE)),
        desk.issue(Some(9), Some(CODEX)),
    );
    let out = desk.approve(
        desk.browser_login(&repo, here).arg("--json"),
        &login,
        || {
            assert_eq!(code(&desk.try_attach(&repo, &other)), 0);
        },
    );
    ends += 1;
    assert_eq!(refusal(&out), "folder_attached_elsewhere");
    nothing_kept("meanwhile", &out, &login, ends);
    assert_eq!(desk.both(&repo, None), both(&other));
    assert_eq!((desk.rows().len(), desk.kept().len()), (2, 2));

    // And the way it is meant.
    assert_eq!(code(&desk.run(&repo, &["logout", "--here"])), 0);
    let login = desk.login(Some(1), Some(CLAUDE));
    let out = desk.approve(desk.browser_login(&repo, here).arg("--json"), &login, || {});
    let made = json_of(&stdout(&out));
    assert_eq!(
        (code(&out), &made["method"]),
        (0, &json!("browser")),
        "{}",
        stderr(&out)
    );
    assert_eq!(made["attached"]["connectionId"], login.id.as_str());
    assert_eq!(desk.both(&repo, Some(CLAUDE)), both(&login));
    assert_eq!(desk.both(&taken, None), both(&there));
    assert!(!desk.is_ended(&login) && !desk.home.oort_dir().exists());
}

// ---------------------------------------------------------------------------------------------------
// R46
// ---------------------------------------------------------------------------------------------------

#[test]
fn r46_detaching_ends_one_connection_and_leaves_the_rest() {
    let desk = Desk::new();
    desk.one_login();
    let (app, other) = (desk.repo("app"), desk.repo("other"));
    let (claude, codex) = (desk.attach(&app, 1, CLAUDE), desk.attach(&app, 1, CODEX));
    let far = desk.attach(&other, 2, CLAUDE);
    let (rows, (_, kept)) = (desk.rows(), everything(&desk));

    let out = desk.run(&app, &["logout", "--connection", &claude.id, "--json"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.logout.v1", "server": desk.mock.origin(), "workspaceId": WS,
               "connectionId": claude.id, "localRemoved": true, "serverRevocation": "revoked"})
    );
    let ends = desk.ends();
    assert_eq!(desk.ended_ids(), [claude.id.as_str()]);
    assert!(
        ends[0].list.contains(&claude.id),
        "the server first, and then the row"
    );
    assert_eq!(desk.rows(), rows[1..], "the other rows are what they were");
    let (_, after) = everything(&desk);
    assert_eq!(after.len(), 2);
    assert!(after.iter().all(|file| kept.contains(file)));
    assert_eq!(desk.both(&app, None), both(&codex));
    assert_eq!(desk.both(&other, None), both(&far));

    let out = desk.run(&other, &["logout", "--here"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(
        stdout(&out).contains("새로 열어 주세요"),
        "{}",
        stdout(&out)
    );
    assert_eq!(desk.ended_ids(), [claude.id, far.id]);
}

#[test]
fn r46_what_the_server_does_not_end_is_forgotten_here_all_the_same() {
    let error = |message: &str| json!({"error": {"message": message}});
    let nearly = json!({"error": {"message": "invalid or expired token", "code": "x"}});
    let ways: [(&str, Option<Response>); 7] = [
        ("cannot be reached", None),
        ("hangs up", Some(Response::hang_up())),
        ("not allowed", Some(Response::json(403, &error("no")))),
        (
            "a proxy's 401",
            Some(Response::json(401, &error("Unauthorized"))),
        ),
        ("nearly the door's", Some(Response::json(401, &nearly))),
        ("a 401 of nothing", Some(Response::empty(401))),
        ("in trouble", Some(Response::json(503, &error("later")))),
    ];
    for (what, answer) in ways {
        let desk = Desk::new();
        let login = desk.one_login();
        let repo = desk.repo("app");
        let card = desk.attach(&repo, 1, CLAUDE);
        match answer {
            Some(answer) => desk.instead("DELETE", "/dev-access/self", answer),
            None => desk.away(),
        }
        let out = desk.run(&repo, &["logout", "--here", "--json"]);
        assert_eq!(
            (refusal(&out).as_str(), code(&out)),
            ("server_revocation_failed", 7),
            "{what}"
        );
        assert!(stderr(&out).contains(&card.id), "{what}: {}", stderr(&out));
        let said = json_of(&stdout(&out));
        assert_eq!(said["serverRevocation"], "unreachable", "{what}");
        assert_eq!(said["localRemoved"], true, "{what}");
        assert!(stderr(&out).contains("이 컴퓨터에서는 지웠지만"), "{what}");
        assert!(desk.rows().is_empty() && desk.kept().is_empty(), "{what}");
        // The server would still take it. Nothing here has it any more.
        desk.as_usual();
        assert!(!desk.is_ended(&card));
        assert_eq!(
            desk.both(&repo, None),
            (Used::Quiet, Used::by(&login)),
            "{what}"
        );
    }
}

#[test]
fn r46_whether_it_is_over_is_the_servers_to_say() {
    // Over already, by the row's own word or by the door's: done, and there is no number to go after.
    for known in [true, false] {
        let desk = Desk::new();
        let repo = desk.repo("app");
        let card = desk.attach(&repo, 1, CLAUDE);
        desk.end_in_the_app(&card);
        if known {
            mark_ended(&desk, &card);
        }
        let (out, requests) = desk.watch(|| desk.run(&repo, &["logout", "--here", "--json"]));
        assert_eq!((code(&out), stderr(&out).as_str()), (0, ""));
        assert_eq!(json_of(&stdout(&out))["serverRevocation"], "already_ended");
        assert_eq!(requests.len(), usize::from(!known));
        assert!(desk.rows().is_empty() && desk.kept().is_empty());
    }
    // So is a login that was ended in the app while its access half had time left: the door says so, whatever comes of the
    // refresh.
    let desk = Desk::new();
    let repo = desk.repo("app");
    let login = desk.login(Some(1), Some(CLAUDE));
    let mut browser = desk.browser_login(&repo, &["--here"]);
    assert_eq!(code(&desk.approve(&mut browser, &login, || {})), 0);
    desk.end_in_the_app(&login);
    let out = desk.run(&repo, &["logout", "--here", "--json"]);
    assert_eq!((code(&out), stderr(&out).as_str()), (0, ""));
    assert_eq!(json_of(&stdout(&out))["serverRevocation"], "already_ended");
    assert!(desk.rows().is_empty() && desk.kept().is_empty());
    // One whose access half has lapsed and whose refresh is refused cannot even ask, and that says nothing about its end.
    let desk = Desk::new();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CLAUDE);
    desk.make_session(&card, &desk.kept()[0]);
    desk.is_out(true);
    let (out, requests) = desk.watch(|| desk.run(&repo, &["logout", "--here", "--json"]));
    assert_eq!(
        (refusal(&out).as_str(), code(&out)),
        ("server_revocation_failed", 7)
    );
    assert!(stderr(&out).contains(&card.id), "{}", stderr(&out));
    assert!(
        requests.iter().all(|request| request.method == "POST"),
        "{requests:?}"
    );
    assert!(desk.rows().is_empty() && desk.kept().is_empty());
}

#[test]
fn r46_a_credential_that_cannot_be_removed_keeps_its_row() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CLAUDE);
    let folder = desk.kept()[0].parent().expect("a folder").to_path_buf();
    chmod(&folder, 0o500);
    let out = desk.run(&repo, &["logout", "--here"]);
    chmod(&folder, 0o700);
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert_eq!(
        (row_ids(&desk), desk.kept().len()),
        (vec![card.id.clone()], 1)
    );
    // The row is how it is found again.
    let out = desk.run(&repo, &["logout", "--here", "--json"]);
    assert_eq!(json_of(&stdout(&out))["serverRevocation"], "already_ended");
    assert!(desk.rows().is_empty() && desk.kept().is_empty());
}

#[test]
fn r46_an_inner_folder_says_whose_connection_it_uses_from_now_on() {
    let desk = Desk::new();
    let main = committed(&desk, "main");
    let web = main.join("apps/web");
    let tree = worktree(&desk, &main, "tree", false);
    let whole = desk.attach(&main, 1, CLAUDE);
    let says = "이제 이 폴더는";
    for (folder, project, tool, whose) in [
        (&web, 2, CLAUDE, Some("바깥 폴더의")),
        (&tree, 2, CLAUDE, Some("본 작업 폴더의")),
        // Another tool's never stands in.
        (&web, 1, CODEX, None),
    ] {
        let inner = desk.attach(folder, project, tool);
        assert_eq!(desk.both(folder, Some(tool)), both(&inner));
        let out = desk.run(folder, &["logout", "--here"]);
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        let said = stderr(&out);
        match whose {
            Some(whose) => {
                assert!(
                    said.contains(&format!("{says} {whose} 연결을 써요")),
                    "{said}"
                );
                assert!(said.contains(&*main.to_string_lossy()), "{said}");
                assert_eq!(desk.both(folder, Some(tool)), both(&whole));
            }
            None => assert!(!said.contains(says), "{said}"),
        }
    }
    let out = desk.run(&main, &["logout", "--here"]);
    assert!(
        code(&out) == 0 && !stderr(&out).contains(says),
        "{}",
        stderr(&out)
    );
}

#[test]
fn r46_attaching_again_ends_the_old_connection_when_the_new_one_is_in() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let (old, new) = (
        desk.attach(&repo, 1, CLAUDE),
        desk.issue(Some(1), Some(CLAUDE)),
    );
    let out = desk.try_attach(&repo, &new);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let ends = desk.ends();
    assert_eq!(desk.ended_ids(), [old.id.as_str()]);
    let then: Value = serde_json::from_str(&ends[0].list).expect("a list");
    assert_eq!(
        then["attachments"][0]["connectionId"],
        new.id.as_str(),
        "the new one was in"
    );
    assert_eq!(
        then["changing"][0]["old"][0]["connectionId"],
        old.id.as_str()
    );
    assert_eq!((desk.rows().len(), desk.kept().len()), (1, 1));
    assert_eq!(desk.list()["changing"], json!([]));
    assert_eq!(desk.both(&repo, None), both(&new));
    for words in ["oort work take <번호> --takeover", "새로 열어 주세요"] {
        assert!(stderr(&out).contains(words), "{}", stderr(&out));
    }
    // The same connection, however often: nothing to end, nothing to forget, and no work left behind.
    for _ in 0..2 {
        let out = desk.try_attach(&repo, &new);
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        assert!(!stderr(&out).contains("--takeover"), "{}", stderr(&out));
        assert_eq!(desk.ends().len(), 1);
        assert_eq!((desk.rows().len(), desk.kept().len()), (1, 1));
        assert_eq!(desk.both(&repo, None), both(&new));
    }
}

#[test]
fn r46_an_attaching_that_fails_leaves_the_old_connection_working() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let old = desk.attach(&repo, 1, CLAUDE);
    let before = everything(&desk);
    let new = desk.issue(Some(1), Some(CLAUDE));
    // The credential cannot be saved.
    let folder = desk.kept()[0].parent().expect("a folder").to_path_buf();
    chmod(&folder, 0o500);
    let out = desk.try_attach(&repo, &new);
    chmod(&folder, 0o700);
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert_eq!(everything(&desk), before);
    assert_eq!(desk.both(&repo, None), both(&old));
    // It is saved, and then the row cannot be written.
    let root = desk.list_path().parent().expect("a folder").to_path_buf();
    let mut command = desk.card_login(&repo);
    command.env(oort_cli::account::TEST_STOP_VAR, "saved");
    let mut running = Running::start(&mut command, &format!("{}\n", new.token));
    running.until("standing still at saved");
    chmod(&root, 0o500);
    let go_on = desk.home.account().join(oort_cli::account::TEST_GO_ON);
    fs::write(&go_on, "").expect("go on");
    let out = running.finish();
    chmod(&root, 0o700);
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert_eq!(
        (row_ids(&desk), desk.kept().len()),
        (vec![old.id.clone()], 1)
    );
    assert_eq!(desk.both(&repo, None), both(&old));
    assert!(desk.ends().is_empty());
}

/// Where an attaching is killed, and whether its row was in by then.
const PLACES: [(&str, bool); 5] = [
    ("noted", false),
    // The credential's file is whole, and has not got its name yet.
    ("written", false),
    ("saved", false),
    ("attached", true),
    ("ended", true),
];

#[derive(Debug, Clone, Copy, PartialEq)]
enum Next {
    Again,
    Elsewhere,
    Detach,
}

#[test]
fn r46_killed_at_any_of_five_places_the_next_command_finishes_it() {
    for (place, is_in) in PLACES {
        for browser in [false, true] {
            for next in [Next::Again, Next::Elsewhere, Next::Detach] {
                let what = format!("{place}, browser: {browser}, then {next:?}");
                let desk = Desk::new();
                let (repo, other) = (desk.repo("app"), desk.repo("other"));
                let old = if browser {
                    let old = desk.login(Some(1), Some(CLAUDE));
                    let mut command = desk.browser_login(&repo, &["--here"]);
                    assert_eq!(code(&desk.approve(&mut command, &old, || {})), 0);
                    old
                } else {
                    desk.attach(&repo, 1, CLAUDE)
                };
                let new = if browser {
                    let new = desk.login(Some(1), Some(CLAUDE));
                    desk.kill_at(
                        place,
                        &mut desk.browser_login(&repo, &["--here"]),
                        "",
                        Some(&new),
                    );
                    new
                } else {
                    let new = desk.issue(Some(1), Some(CLAUDE));
                    desk.kill_at(
                        place,
                        &mut desk.card_login(&repo),
                        &format!("{}\n", new.token),
                        None,
                    );
                    new
                };
                // What was cut off stops nobody, and says so.
                let speaks = if is_in { &new } else { &old };
                assert_eq!(desk.both(&repo, None), both(speaks), "{what}");
                let left = if is_in { &old } else { &new };
                assert_eq!(desk.changing(), [left.id.as_str()], "{what}");

                let out = match next {
                    Next::Again if browser => {
                        let login = desk.login(Some(1), Some(CLAUDE));
                        desk.approve(&mut desk.browser_login(&repo, &["--here"]), &login, || {})
                    }
                    Next::Again => desk.try_attach(&repo, &new),
                    Next::Elsewhere => desk.try_attach(&other, &desk.issue(Some(2), Some(CODEX))),
                    Next::Detach => desk.run(&repo, &["logout", "--here"]),
                };
                assert_eq!(code(&out), 0, "{what}: {}", stderr(&out));

                // Whoever has no row is over, once; a card that never had one is the person's to use again.
                let mut over = Vec::new();
                if is_in || next != Next::Elsewhere {
                    over.push(old.id.clone());
                }
                if (is_in && (next == Next::Detach || next == Next::Again && browser))
                    || (place == "saved" && browser)
                {
                    over.push(new.id.clone());
                }
                let mut ended = desk.ended_ids();
                over.sort();
                ended.sort();
                assert_eq!(ended, over, "{what}");
                assert_eq!(desk.kept().len(), desk.rows().len(), "{what}");
                // A login that was approved and never saved: nobody here can end it, so its number stays to be seen.
                if browser && matches!(place, "noted" | "written") {
                    assert_eq!(desk.changing(), [new.id.as_str()], "{what}");
                    let out = desk.run(&other, &["logout", "--connection", &new.id]);
                    assert_eq!(code(&out), 7, "{what}: {}", stderr(&out));
                    assert!(stderr(&out).contains(&new.id), "{what}");
                }
                assert_eq!(desk.changing(), [""; 0], "{what}");
                assert_eq!(desk.list()["changing"], json!([]), "{what}");
            }
        }
    }
}

#[test]
fn r46_a_first_attaching_that_was_killed_leaves_nothing_either() {
    for (place, is_in) in PLACES.into_iter().filter(|(place, _)| *place != "ended") {
        let desk = Desk::new();
        let (repo, other) = (desk.repo("app"), desk.repo("other"));
        let card = desk.issue(Some(1), Some(CLAUDE));
        desk.kill_at(
            place,
            &mut desk.card_login(&repo),
            &format!("{}\n", card.token),
            None,
        );
        let used = if is_in { Used::by(&card) } else { Used::Quiet };
        assert_eq!(desk.mcp(&repo, &[]), used, "{place}");
        // Even a command that finds nothing to detach tidies up first.
        let out = desk.run(&other, &["logout", "--here", "--json"]);
        assert_eq!(refusal(&out), "not_attached");
        assert_eq!(desk.rows().len(), usize::from(is_in), "{place}");
        assert_eq!(desk.kept().len(), usize::from(is_in), "{place}");
        assert_eq!(desk.list()["changing"], json!([]), "{place}");
        assert!(desk.ends().is_empty(), "{place}");
    }
}

#[test]
fn r46_a_refresh_that_was_killed_leaves_no_credential_beside_the_rows() {
    let desk = Desk::new();
    let (repo, other) = (desk.repo("app"), desk.repo("other"));
    let card = desk.attach(&repo, 1, CLAUDE);
    desk.make_session(&card, &desk.kept()[0]);
    let mut command = desk.oort(&repo);
    desk.kill_at("written", command.args(["work", "list"]), "", None);
    assert_eq!((desk.rotations(), desk.kept().len()), (1, 2));
    let out = desk.run(&other, &["logout", "--here", "--json"]);
    assert_eq!(refusal(&out), "not_attached");
    assert_eq!((row_ids(&desk), desk.kept().len()), (vec![card.id], 1));
}

#[test]
fn r46_a_credential_that_is_still_being_written_is_not_taken_for_a_leftover() {
    let desk = Desk::new();
    let (repo, other) = (desk.repo("app"), desk.repo("other"));
    let (first, second) = (
        desk.issue(Some(1), Some(CLAUDE)),
        desk.issue(Some(2), Some(CLAUDE)),
    );
    let mut command = desk.card_login(&repo);
    command.env(oort_cli::account::TEST_STOP_VAR, "written");
    let mut writing = Running::start(&mut command, &format!("{}\n", first.token));
    writing.until("standing still at written");
    let mut waiting = Running::start(&mut desk.card_login(&other), &format!("{}\n", second.token));
    std::thread::sleep(Duration::from_millis(700));
    assert!(waiting.child.try_wait().expect("its state").is_none());
    assert_eq!(desk.kept().len(), 1, "it is still there");
    let go_on = desk.home.account().join(oort_cli::account::TEST_GO_ON);
    fs::write(&go_on, "").expect("go on");
    for running in [writing, waiting] {
        let out = running.finish();
        assert_eq!(code(&out), 0, "{}", stderr(&out));
    }
    assert_eq!(desk.both(&repo, None), both(&first));
    assert_eq!(desk.both(&other, None), both(&second));
    assert_eq!(desk.kept().len(), 2);
}

#[test]
fn r46_a_credential_that_is_not_there_is_not_said_to_be_removed() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CLAUDE);
    fs::remove_file(&desk.kept()[0]).expect("remove");
    let (out, requests) = desk.watch(|| desk.run(&repo, &["logout", "--here", "--json"]));
    assert_eq!(
        (refusal(&out).as_str(), code(&out), requests.len()),
        ("server_revocation_failed", 7, 0)
    );
    assert_eq!(json_of(&stdout(&out))["localRemoved"], false);
    let said = stderr(&out);
    assert!(said.contains(&card.id), "{said}");
    assert!(
        said.contains("자격을 찾지 못했") && !said.contains("지웠"),
        "{said}"
    );
    // It is lost, and its row would lead nowhere.
    assert!(desk.rows().is_empty());
}

/// The list is the account's whatever `HOME` says, and the system finds the keychain through `HOME`.
#[cfg(target_os = "macos")]
#[test]
fn r46_a_credential_in_another_homes_keychain_keeps_its_row() {
    let desk = Desk::new();
    let here = desk.home.home();
    let elsewhere = desk.home.dir.path().join("elsewhere");
    let account = desk.home.account();
    let mine = keychain::Keychain::new(&desk);
    let _other = keychain::Keychain::under(elsewhere.clone());
    let own = keychain::Keychain::under(account.clone());
    let repo = desk.repo("app");
    let origin = desk.mock.origin();
    let attach = |home: &Path| {
        let card = desk.issue(Some(1), Some(CLAUDE));
        let mut command = desk.oort(&repo);
        command.env("HOME", home).args(["login", "--here"]);
        command.args(["--with-token", "--storage", "keychain", "--server", &origin]);
        let out = desk.feed(&mut command, &format!("{}\n", card.token));
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        card
    };
    let detach = |home: &Path, which: &[&str]| {
        let mut command = desk.oort(&repo);
        command.env("HOME", home).args(["logout", "--json"]);
        desk.watch(|| command.args(which).output().expect("run oort"))
    };

    let card = attach(&here);
    let list = desk.list_bytes();
    for which in [&["--here"][..], &["--connection", &card.id]] {
        let (out, requests) = detach(&elsewhere, which);
        assert_eq!(
            (refusal(&out).as_str(), code(&out), requests.len()),
            ("keychain_elsewhere", 1, 0)
        );
        assert!(stderr(&out).contains("HOME"), "{}", stderr(&out));
        assert_eq!(stdout(&out), "");
        assert_eq!((desk.list_bytes(), mine.items()), (list.clone(), 1));
    }
    // From where it was attached it goes as ever, whatever the account's own home is.
    let (out, _) = detach(&here, &["--here"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(desk.is_ended(&card) && desk.rows().is_empty());
    assert_eq!(mine.items(), 0);

    // An ended connection has no credential anywhere, and nothing to go back for.
    let card = attach(&here);
    mine.empty();
    mark_ended(&desk, &card);
    let (out, _) = detach(&elsewhere, &["--here"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(desk.rows().is_empty());

    // In the account's own home there is no other keychain to go to: it is lost, and its row is not kept for ever.
    let card = attach(&account);
    assert_eq!(own.items(), 1);
    own.empty();
    let (out, _) = detach(&account, &["--here"]);
    assert_eq!(
        (refusal(&out).as_str(), code(&out)),
        ("server_revocation_failed", 7)
    );
    assert!(stderr(&out).contains(&card.id), "{}", stderr(&out));
    assert!(desk.rows().is_empty());
}

#[test]
fn r46_what_could_not_be_ended_stays_in_the_list_until_it_is() {
    for by_number in [false, true] {
        let desk = Desk::new();
        let (repo, other) = (desk.repo("app"), desk.repo("other"));
        let (old, new) = (
            desk.attach(&repo, 1, CLAUDE),
            desk.issue(Some(1), Some(CLAUDE)),
        );
        desk.instead(
            "DELETE",
            "/dev-access/self",
            Response::json(503, &json!({})),
        );
        let out = desk.try_attach(&repo, &new);
        assert_eq!(code(&out), 0, "it is attached: {}", stderr(&out));
        assert!(stderr(&out).contains(&old.id), "{}", stderr(&out));
        assert_eq!(desk.both(&repo, None), both(&new));
        assert_eq!(
            (desk.changing(), desk.kept().len()),
            (vec![old.id.clone()], 2)
        );
        let shown = stdout(&desk.run(&repo, &["attached"]));
        assert!(
            shown.contains(&format!("oort logout --connection {}", old.id)),
            "{shown}"
        );

        // The new one goes too before the server is back. The old one is still to be ended.
        let out = desk.run(&repo, &["logout", "--here"]);
        assert_eq!(code(&out), 7, "{}", stderr(&out));
        assert!(stderr(&out).contains(&new.id), "{}", stderr(&out));
        assert_eq!(
            (desk.changing(), desk.kept().len()),
            (vec![old.id.clone()], 1)
        );
        assert!(desk.rows().is_empty() && desk.ends().is_empty());

        desk.as_usual();
        if by_number {
            let out = desk.run(&other, &["logout", "--connection", &old.id, "--json"]);
            assert_eq!(code(&out), 0, "{}", stderr(&out));
            assert_eq!(json_of(&stdout(&out))["serverRevocation"], "revoked");
        } else {
            desk.attach(&other, 2, CODEX);
        }
        assert_eq!(desk.ended_ids(), [old.id.as_str()]);
        assert_eq!(desk.kept().len(), desk.rows().len());
        assert_eq!(desk.changing(), [""; 0]);
    }
}

/// Another command tidied up while this one was still at it: that is done, and nothing is said to be left.
#[test]
fn r46_what_another_command_did_in_the_meantime_is_done() {
    let desk = Desk::new();
    let (repo, other) = (desk.repo("app"), desk.repo("other"));
    let (old, new) = (
        desk.attach(&repo, 1, CLAUDE),
        desk.issue(Some(1), Some(CLAUDE)),
    );
    let mut command = desk.card_login(&repo);
    command.env(oort_cli::account::TEST_STOP_VAR, "attached");
    let mut running = Running::start(&mut command, &format!("{}\n", new.token));
    running.until("standing still at attached");
    desk.attach(&other, 2, CLAUDE);
    assert_eq!(desk.ended_ids(), [old.id.as_str()], "by the other one");
    let go_on = desk.home.account().join(oort_cli::account::TEST_GO_ON);
    fs::write(&go_on, "").expect("go on");
    let out = running.finish();
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(!stderr(&out).contains(&old.id), "{}", stderr(&out));
    assert_eq!(desk.changing(), [""; 0]);
    assert_eq!((desk.rows().len(), desk.kept().len()), (2, 2));
    assert_eq!(desk.ends().len(), 1);
}

/// The keychain first and a file after that, or the other way round: one connection, one copy.
#[cfg(target_os = "macos")]
#[test]
fn r46_the_same_connection_kept_elsewhere_is_not_ended_and_leaves_no_copy() {
    let desk = Desk::new();
    let keychain = keychain::Keychain::new(&desk);
    let repo = desk.repo("app");
    let card = desk.issue(Some(1), Some(CLAUDE));
    let attach = |storage: &str| {
        let mut command = desk.oort(&repo);
        command.args([
            "login",
            "--here",
            "--with-token",
            "--server",
            &desk.mock.origin(),
        ]);
        command.args(["--storage", storage]);
        command
    };
    let token = format!("{}\n", card.token);
    for (storage, items) in [("keychain", 1), ("file", 0), ("keychain", 1)] {
        let out = desk.feed(&mut attach(storage), &token);
        assert_eq!(code(&out), 0, "{storage}: {}", stderr(&out));
        assert_eq!(
            (keychain.items(), desk.kept().len()),
            (items, 1 - items),
            "{storage}"
        );
        assert_eq!(desk.both(&repo, None), both(&card), "{storage}");
    }
    for (place, is_in) in PLACES.into_iter().filter(|(place, _)| *place != "ended") {
        desk.kill_at(place, &mut attach("file"), &token, None);
        assert_eq!(desk.both(&repo, None), both(&card), "{place}");
        assert_eq!(desk.changing(), [""; 0], "{place}: it has a row");
        let out = desk.run(&desk.folder("plain"), &["logout", "--here"]);
        assert_eq!(code(&out), 5, "{place}: {}", stderr(&out));
        let items = usize::from(!is_in);
        assert_eq!(
            (keychain.items(), desk.kept().len()),
            (items, 1 - items),
            "{place}"
        );
        assert_eq!(desk.both(&repo, None), both(&card), "{place}");
        assert_eq!(code(&desk.feed(&mut attach("keychain"), &token)), 0);
    }
    assert!(desk.ends().is_empty());
}

// ---------------------------------------------------------------------------------------------------
// #4752 M3
// ---------------------------------------------------------------------------------------------------

#[test]
fn the_one_login_done_again_ends_the_login_before_it_and_never_a_card() {
    let desk = Desk::new();
    let plain = desk.folder("plain");
    let browser = |login: &Card| {
        let out = desk.approve(&mut desk.browser_login(&plain, &[]), login, || {});
        (code(&out), stderr(&out))
    };
    let by_card = |card: &Card| {
        let origin = desk.mock.origin();
        let args = [
            "login",
            "--with-token",
            "--server",
            &origin,
            "--storage",
            "file",
        ];
        let out = desk.feed(desk.oort(&plain).args(args), &format!("{}\n", card.token));
        assert_eq!(code(&out), 0, "{}", stderr(&out));
    };
    let is_the_login = |card: &Card| {
        let out = desk.run(&plain, &["whoami", "--json"]);
        assert_eq!(json_of(&stdout(&out))["credential"]["id"], card.id.as_str());
    };
    let logins: Vec<Card> = (0..3).map(|_| desk.login(None, None)).collect();
    assert_eq!(browser(&logins[0]).0, 0);
    assert!(desk.ends().is_empty());
    let (exit, said) = browser(&logins[1]);
    assert_eq!(exit, 0, "{said}");
    assert_eq!(desk.ended_ids(), [logins[0].id.as_str()]);
    assert!(
        desk.ends()[0].login.contains(&desk.token_of(&logins[1])),
        "the new one was in when the old one was ended"
    );
    is_the_login(&logins[1]);

    // One that cannot be kept is ended itself, and the one before it goes on.
    let folder = desk.home.oort_dir().join("credentials");
    chmod(&folder, 0o500);
    let (exit, said) = browser(&logins[2]);
    chmod(&folder, 0o700);
    assert_eq!(exit, 1, "{said}");
    assert_eq!(desk.ended_ids()[1..], [logins[2].id.as_str()]);
    is_the_login(&logins[1]);

    // A server that does not answer to that: the new login holds, and the person is told.
    desk.instead("POST", "/v1/oauth/revoke", Response::empty(503));
    let fourth = desk.login(None, None);
    let (exit, said) = browser(&fourth);
    assert!(
        exit == 0 && said.contains("서버에서 끊지 못했어요"),
        "{said}"
    );
    desk.as_usual();
    is_the_login(&fourth);

    // A card in place of a login ends it too. A card in place of a card does not: it may be in use elsewhere.
    let cards = [desk.issue(None, None), desk.issue(None, None)];
    by_card(&cards[0]);
    assert_eq!(desk.ended_ids()[2..], [fourth.id.as_str()]);
    by_card(&cards[1]);
    assert_eq!(desk.ends().len(), 3);
    is_the_login(&cards[1]);
}

// ---------------------------------------------------------------------------------------------------
// R47
// ---------------------------------------------------------------------------------------------------

#[test]
fn r47_a_card_the_server_ended_is_forgotten_and_its_row_says_so() {
    for by_mcp in [false, true] {
        let desk = Desk::new();
        desk.one_login();
        let repo = desk.repo("app");
        let (claude, codex) = (desk.attach(&repo, 1, CLAUDE), desk.attach(&repo, 1, CODEX));
        let mut mcp = desk.oort(&repo);
        let (mut open, _) = Open::start(mcp.args(["mcp", "--tool", CLAUDE, "--anywhere"]));
        desk.end_in_the_app(&claude);
        let ((), requests) = desk.watch(|| {
            if by_mcp {
                let answer = open.ask(&rpc(2, "tools/list", json!({})));
                assert_eq!(answer["error"]["code"], -32001, "{answer}");
                let said = answer["error"]["message"].as_str().expect("why");
                assert!(said.contains("oort login --here"), "{said}");
            } else {
                let out = desk.run(&repo, &["work", "--tool", CLAUDE, "list", "--json"]);
                assert_eq!(
                    (refusal(&out).as_str(), code(&out)),
                    ("attachment_ended", 3)
                );
            }
        });
        // Asked twice, both times by the connection itself, and believed then.
        assert_eq!(requests.len(), 2, "{requests:?}");
        assert!(requests[1].path.ends_with("/dev-access/self") && requests[1].method == "GET");
        assert_eq!(desk.sender(&requests), Some(claude.id.clone()));
        assert_eq!(state_of(&desk, &claude), "ended");
        assert_eq!(state_of(&desk, &codex), "on");
        assert_eq!(desk.kept().len(), 1);

        let (used, requests) = desk.watch(|| {
            let answer = open.ask(&rpc(3, "tools/list", json!({})));
            assert!(answer["error"].is_object() && open.is_running(), "{answer}");
            assert_eq!(
                desk.mcp(&repo, &["--tool", CLAUDE, "--anywhere"]),
                Used::Closed
            );
            desk.both(&repo, Some(CLAUDE))
        });
        assert_eq!(
            (used, requests.len()),
            (CLOSED, 0),
            "and nobody else in its place"
        );
        assert_eq!(
            desk.both(&repo, Some(CODEX)),
            both(&codex),
            "the other tool goes on"
        );
        open.close();

        // Attached again, it speaks again. What is over is not ended once more.
        let again = desk.attach(&repo, 1, CLAUDE);
        assert_eq!(desk.both(&repo, Some(CLAUDE)), both(&again));
        assert_eq!(
            (
                desk.mock.count_of("DELETE", &self_path()),
                desk.changing().len()
            ),
            (0, 0)
        );
    }
}

#[test]
fn r47_only_the_doors_own_word_ends_a_card_here() {
    let desk = Desk::new();
    desk.one_login();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CLAUDE);
    let before = everything(&desk);
    let error = |message: &str| json!({"error": {"message": message}});
    let nearly = json!({"error": {"message": "invalid or expired token", "code": "x"}});
    // The work is refused as if it was over, and the question that follows is answered so:
    for (what, whoami) in [
        ("it is not over", None),
        ("a 403", Some(Response::json(403, &error("no")))),
        ("trouble", Some(Response::json(500, &error("later")))),
        (
            "a proxy's 401",
            Some(Response::json(401, &error("Unauthorized"))),
        ),
        ("nearly the door's", Some(Response::json(401, &nearly))),
        ("a 401 of nothing", Some(Response::empty(401))),
        ("nothing", Some(Response::hang_up())),
    ] {
        desk.instead("GET", "/work-items", over());
        if let Some(whoami) = whoami {
            desk.instead("GET", "/dev-access/self", whoami);
        }
        let work = || desk.run(&repo, &["work", "list", "--json"]);
        let (out, requests) = desk.watch(work);
        desk.as_usual();
        assert_eq!(
            (refusal(&out).as_str(), code(&out)),
            ("attachment_refused", 3),
            "{what}"
        );
        let said = stderr(&out);
        assert!(said.contains("oort login --here"), "{what}: {said}");
        assert_eq!(requests.len(), 2, "{what}: {requests:?}");
        assert_eq!(everything(&desk), before, "{what}");
        assert_eq!(desk.both(&repo, None), both(&card), "{what}");
    }
    // A refusal of another kind is not even asked about.
    for (status, exit) in [(403, 5), (404, 5), (500, 7), (503, 7)] {
        desk.instead("GET", "/work-items", Response::json(status, &error("no")));
        let (out, requests) = desk.watch(|| desk.run(&repo, &["work", "list"]));
        desk.as_usual();
        assert_eq!(
            (code(&out), requests.len()),
            (exit, 1),
            "{status}: {}",
            stderr(&out)
        );
        assert_eq!(everything(&desk), before, "{status}");
    }
}

#[test]
fn r47_a_login_whose_refresh_is_refused_is_closed_for_now_and_kept() {
    let desk = Desk::new();
    desk.one_login();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CLAUDE);
    desk.make_session(&card, &desk.kept()[0]);
    let before = everything(&desk);
    desk.is_out(true);
    let ((), requests) = desk.watch(|| {
        let out = desk.run(&repo, &["work", "list", "--json"]);
        assert_eq!((refusal(&out).as_str(), code(&out)), ("login_expired", 3));
        assert!(
            stderr(&out).contains("지금 이 프로젝트에 없어요"),
            "{}",
            stderr(&out)
        );
        let (mut open, hello) = Open::start(desk.oort(&repo).arg("mcp"));
        for answer in [hello, open.ask(&rpc(2, "tools/list", json!({})))] {
            assert_eq!(answer["error"]["code"], -32001, "{answer}");
        }
    });
    assert_eq!(requests.len(), 3);
    assert!(
        requests
            .iter()
            .all(|request| request.path == "/v1/oauth/token"),
        "{requests:?}"
    );
    assert_eq!(everything(&desk), before);
    // Back in the project, it is what it was.
    desk.is_out(false);
    assert_eq!(code(&desk.run(&repo, &["work", "list"])), 0);
    assert_eq!(desk.both(&repo, None), both(&card));
    assert_eq!((desk.rotations(), state_of(&desk, &card)), (1, json!("on")));
}

#[test]
fn r47_what_was_attached_in_the_meantime_is_not_forgotten() {
    let slow = || over().delayed(Duration::from_millis(1500));
    // The folder was attached again while the old connection was being refused; the same connection got another secret.
    for again in [true, false] {
        let desk = Desk::new();
        let repo = desk.repo("app");
        let card = desk.attach(&repo, 1, CLAUDE);
        desk.instead("GET", "/work-items", slow());
        let work = format!("/v1/workspaces/{WS}/work-items");
        let running = Running::start(desk.oort(&repo).args(["work", "list", "--json"]), "");
        while desk.mock.count_of("GET", &work) == 0 {
            std::thread::sleep(Duration::from_millis(10));
        }
        let now = if again {
            desk.attach(&repo, 1, CLAUDE)
        } else {
            desk.another_secret(&card, &desk.kept()[0]);
            card
        };
        let before = everything(&desk);
        let out = running.finish();
        desk.as_usual();
        assert_eq!(code(&out), 3, "{}", stderr(&out));
        assert_eq!(everything(&desk), before, "again: {again}");
        assert_eq!(state_of(&desk, &now), "on");
        assert_eq!(desk.both(&repo, None), both(&now));
    }
}

// ---------------------------------------------------------------------------------------------------
// R48
// ---------------------------------------------------------------------------------------------------

/// Nothing more goes out of `open`, in either era, and it stays and says why to every request.
fn is_over(desk: &Desk, open: &mut Open) {
    let ((), requests) = desk.watch(|| {
        let call = json!({"name": "oort_me_whoami", "arguments": {}});
        for line in [
            rpc(11, "tools/list", json!({})),
            rpc(12, "tools/call", call.clone()),
            rpc(13, "ping", json!({})),
            modern(14, "tools/list", json!({})),
            modern(15, "tools/call", call),
        ] {
            open.tell(&json!({"jsonrpc": "2.0", "method": "notifications/progress"}).to_string());
            let asked: Value = serde_json::from_str(&line).expect("JSON");
            let answer = open.ask(&line);
            assert_eq!(answer["id"], asked["id"]);
            assert_eq!(answer["error"]["code"], -32001, "{answer}");
            let said = answer["error"]["message"].as_str().expect("why");
            assert!(said.contains("도구를 새로 열어 주세요"), "{said}");
        }
    });
    assert!(requests.is_empty(), "{requests:?}");
    assert!(open.is_running());
}

/// A request that is answered, and who asked for it.
fn asked_by(desk: &Desk, open: &mut Open) -> Option<String> {
    let (answer, requests) = desk.watch(|| open.ask(&rpc(7, "tools/list", json!({}))));
    assert!(answer["result"].is_object(), "{answer}");
    desk.sender(&requests)
}

#[test]
fn r48_an_open_mcp_is_over_when_its_connection_is_taken_out_or_replaced() {
    for way in ["detached", "detached while the server was away", "replaced"] {
        for more in [&["--tool", CLAUDE][..], &["--anywhere"]] {
            let desk = Desk::new();
            desk.one_login();
            let repo = desk.repo("app");
            let old = desk.attach(&repo, 1, CLAUDE);
            let (mut open, hello) = Open::start(desk.oort(&repo).arg("mcp").args(more));
            assert!(
                hello["result"]["capabilities"]["tools"].is_object(),
                "{hello}"
            );
            assert_eq!(asked_by(&desk, &mut open), Some(old.id.clone()), "{way}");
            match way {
                "replaced" => assert!(!desk.is_ended(&desk.attach(&repo, 1, CLAUDE))),
                "detached" => assert_eq!(code(&desk.run(&repo, &["logout", "--here"])), 0),
                _ => {
                    // The server would still take the old one: only this process stands in the way.
                    desk.away();
                    assert_eq!(code(&desk.run(&repo, &["logout", "--here"])), 7);
                    desk.as_usual();
                    assert!(!desk.is_ended(&old));
                }
            }
            is_over(&desk, &mut open);
            // Whatever is attached after that.
            if way != "replaced" {
                desk.attach(&repo, 2, CLAUDE);
                is_over(&desk, &mut open);
            }
            let now = desk.rows()[0]["connectionId"]
                .as_str()
                .expect("id")
                .to_string();
            assert_eq!(desk.mcp(&repo, more), Used::Card(now), "a tool opened anew");
            let said = open.close();
            assert_eq!(
                said.matches("새로 열어 주세요").count(),
                1,
                "said once: {said}"
            );
        }
    }
}

#[test]
fn r48_the_same_connection_attached_once_more_goes_on() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CLAUDE);
    let (mut open, _) = Open::start(desk.oort(&repo).arg("mcp"));
    let first = desk.rows()[0]["attachedAtMs"].clone();
    assert_eq!(code(&desk.try_attach(&repo, &card)), 0);
    assert_ne!(desk.rows()[0]["attachedAtMs"], first);
    assert_eq!(asked_by(&desk, &mut open), Some(card.id.clone()));
    // A list that cannot be looked at stops the one request that needed it.
    chmod(&desk.list_path(), 0o644);
    let (answer, requests) = desk.watch(|| open.ask(&rpc(8, "tools/list", json!({}))));
    assert!(
        answer["error"].is_object() && requests.is_empty(),
        "{answer}"
    );
    chmod(&desk.list_path(), 0o600);
    assert_eq!(asked_by(&desk, &mut open), Some(card.id));
}

#[test]
fn r48_a_folder_attached_after_the_start_is_not_spoken_for() {
    let desk = Desk::new();
    let login = desk.one_login();
    let (repo, web) = (desk.repo("app"), desk.folder("app/apps/web"));
    let outer = desk.attach(&repo, 1, CLAUDE);
    let mcp = |folder: &Path, more: &[&str]| Open::start(desk.oort(folder).arg("mcp").args(more)).0;

    // Started with the row further out, and then the inner folder gets its own.
    let (mut inside, mut outside) = (mcp(&web, &[]), mcp(&repo, &[]));
    assert_eq!(asked_by(&desk, &mut inside), Some(outer.id.clone()));
    desk.attach(&web, 2, CLAUDE);
    is_over(&desk, &mut inside);
    assert_eq!(
        asked_by(&desk, &mut outside),
        Some(outer.id),
        "nothing changed out here"
    );

    // Started with the one login where nothing was attached.
    let plain = desk.repo("plain");
    let mut anywhere = mcp(&plain, &["--anywhere"]);
    assert_eq!(asked_by(&desk, &mut anywhere), Some(login.id));
    desk.attach(&plain, 3, CLAUDE);
    is_over(&desk, &mut anywhere);

    // Started quiet. Another tool's row changes nothing for this one.
    let quiet = desk.repo("quiet");
    let mut silent = mcp(&quiet, &["--tool", CLAUDE]);
    for _ in 0..2 {
        let (answer, requests) = desk.watch(|| silent.ask(&rpc(2, "tools/list", json!({}))));
        assert_eq!(
            (&answer["result"]["tools"], requests.len()),
            (&json!([]), 0)
        );
        if row_ids(&desk).len() == 3 {
            desk.attach(&quiet, 4, CODEX);
        }
    }
    desk.attach(&quiet, 4, CLAUDE);
    is_over(&desk, &mut silent);
}

#[test]
fn r48_a_folder_a_branch_takes_away_and_brings_back_goes_on() {
    for below in [false, true] {
        let desk = Desk::new();
        desk.one_login();
        let main = committed(&desk, "main");
        let web = main.join("apps/web");
        let card = desk.attach(if below { &web } else { &main }, 1, CLAUDE);
        let (mut open, _) = Open::start(desk.oort(&web).args(["mcp", "--anywhere"]));
        assert_eq!(asked_by(&desk, &mut open), Some(card.id.clone()));

        desk.git(&main, &["checkout", "-q", "-b", "without"]);
        desk.git(&main, &["rm", "-q", "-r", "apps"]);
        desk.git(&main, &["commit", "-q", "-m", "gone"]);
        assert!(!web.exists());
        let (answer, requests) = desk.watch(|| open.ask(&rpc(2, "tools/list", json!({}))));
        assert!(
            answer["error"].is_object() && requests.is_empty(),
            "{answer}"
        );
        // Something else takes the old number before the folder is back.
        desk.folder("main/other/web");
        desk.git(&main, &["checkout", "-q", "main"]);
        assert_eq!(asked_by(&desk, &mut open), Some(card.id), "below: {below}");
    }
}

/// A disk that is out for a moment is no other answer: only what was asked meanwhile is refused.
#[test]
fn r48_a_worktree_whose_repository_is_away_for_a_moment_goes_on() {
    let desk = Desk::new();
    desk.one_login();
    let main = committed(&desk, "main");
    let (tree, near) = (
        worktree(&desk, &main, "tree", false),
        worktree(&desk, &main, "near", false),
    );
    let (claude, codex) = (desk.attach(&main, 1, CLAUDE), desk.attach(&main, 1, CODEX));
    // One of them has a row of its own for the other tool.
    desk.attach(&near, 1, CLAUDE);
    let mcp =
        |folder: &Path, tool: &str| Open::start(desk.oort(folder).args(["mcp", "--tool", tool])).0;
    let mut open = [
        (mcp(&main, CLAUDE), &claude),
        (mcp(&tree, CLAUDE), &claude),
        (mcp(&near, CODEX), &codex),
    ];
    for (mcp, card) in &mut open {
        assert_eq!(asked_by(&desk, mcp), Some(card.id.clone()));
    }
    chmod(&main, 0);
    for (mcp, _) in &mut open {
        for line in [
            rpc(2, "tools/list", json!({})),
            modern(3, "tools/list", json!({})),
        ] {
            let (answer, requests) = desk.watch(|| mcp.ask(&line));
            assert!(
                answer["error"].is_object() && requests.is_empty(),
                "{answer}"
            );
        }
    }
    chmod(&main, 0o755);
    for (mcp, card) in &mut open {
        assert_eq!(asked_by(&desk, mcp), Some(card.id.clone()));
    }
    for (mcp, _) in open {
        assert_eq!(mcp.close(), "");
    }
}

// ---------------------------------------------------------------------------------------------------
// R49
// ---------------------------------------------------------------------------------------------------

#[test]
fn r49_nothing_the_server_is_sent_says_where_a_folder_is() {
    let desk = Desk::new();
    let remote = "git@forge.example:people/secret-name.git";
    let main = committed(&desk, "secret-name");
    desk.git(&main, &["remote", "add", "origin", remote]);
    let tree = worktree(&desk, &main, "secret-tree", false);

    // A browser's login: what it is called is said on the approval page, and that address is sent too.
    let login = desk.login(Some(1), Some(CLAUDE));
    let out = desk.approve(&mut desk.browser_login(&main, &["--here"]), &login, || {});
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let shown = stderr(&out);
    let address = shown
        .lines()
        .find(|line| line.starts_with("http"))
        .expect("an address");
    let asked = decode_pairs(address.split_once('?').expect("a query").1);
    let system = if cfg!(target_os = "macos") {
        "macOS"
    } else {
        "Linux"
    };
    assert_eq!(asked["device_name"], format!("oort CLI · {system}"));

    // The rest of its life: both tools, the worktree, a second attaching, an end from the server, the last goodbye.
    let codex = desk.attach(&main, 1, CODEX);
    for folder in [&main, &tree, &main.join("apps/web")] {
        assert_eq!(desk.both(folder, Some(CLAUDE)), both(&login));
        for args in [&["get", "2"][..], &["report", "2", "한 줄"], &["take"]] {
            let mut work = desk.oort(folder);
            let out = desk.feed(work.args(["work", "--tool", CODEX]).args(args), "");
            assert_eq!(code(&out), 0, "{}", stderr(&out));
        }
    }
    desk.attach(&main, 1, CLAUDE);
    desk.end_in_the_app(&codex);
    assert_eq!(
        code(&desk.run(&tree, &["work", "--tool", CODEX, "list"])),
        3
    );
    assert_eq!(
        code(&desk.run(&main, &["logout", "--connection", &codex.id])),
        0
    );
    assert_eq!(code(&desk.run(&main, &["logout", "--here"])), 0);

    let requests = desk.mock.requests();
    assert!(requests.len() > 30, "{}", requests.len());
    let mut sent = vec![address.to_string()];
    sent.extend(requests.iter().map(|request| {
        let body = String::from_utf8_lossy(&request.body);
        format!(
            "{} {} {:?} {body}",
            request.path, request.query, request.headers
        )
    }));
    for text in sent {
        for word in ["secret", "account/w", "apps", "forge.example"] {
            assert!(!text.contains(word), "{word}: {text}");
        }
    }
}

#[test]
fn r49_no_secret_and_no_control_character_is_ever_shown() {
    let desk = Desk::new();
    let (main, other) = (committed(&desk, "main"), desk.repo("other"));
    let shown = RefCell::new(Vec::new());
    let keep = |out: Output| {
        shown.borrow_mut().extend([stdout(&out), stderr(&out)]);
        code(&out)
    };
    // Attached with a card and with a browser, again, refused, ended, killed halfway and tidied.
    let login = desk.login(Some(1), Some(CLAUDE));
    assert_eq!(
        keep(desk.approve(&mut desk.browser_login(&main, &["--here"]), &login, || {})),
        0
    );
    let cards = [1, 2, 9].map(|project| desk.issue(Some(project), Some(CODEX)));
    assert_eq!(keep(desk.try_attach(&main, &cards[0])), 0);
    assert_eq!(keep(desk.try_attach(&main, &cards[1])), 2);
    assert_eq!(keep(desk.try_attach(&other, &cards[2])), 0);
    let late = desk.login(Some(9), Some(CODEX));
    desk.kill_at(
        "attached",
        &mut desk.browser_login(&other, &["--here"]),
        "",
        Some(&late),
    );

    // A worktree may be called anything. With a line break its two sides do not find each other, and it is closed.
    let names = ["wt\ttab\u{1b}[2J\u{202e}txt\u{7}", "wt\nline"];
    for name in names {
        let at = desk.home.account().join("w").join(name);
        desk.git(
            &main,
            &["worktree", "add", "-q", "--detach", &at.to_string_lossy()],
        );
        let at = fs::canonicalize(at).expect("the worktree");
        let inherits = !name.contains('\n');
        let mut inside = Vec::new();
        for json in [false, true] {
            let mut work = desk.oort(&at);
            work.args(["work", "--tool", CLAUDE, "list"])
                .args(json.then_some("--json"));
            let out = work.output().expect("run oort");
            assert_eq!(code(&out) == 0, inherits, "{name:?}: {}", stderr(&out));
            if json && inherits {
                let named = json_of(&stdout(&out))["attached"]["folder"].clone();
                inside.push(named.as_str().expect("a name").to_string());
            }
            keep(out);
        }
        let (open, hello) = Open::start(desk.oort(&at).args(["mcp", "--tool", CLAUDE]));
        assert_eq!(hello["result"].is_object(), inherits, "{hello}");
        let said = &hello["result"]["instructions"];
        inside.extend(
            said.as_str()
                .or(hello["error"]["message"].as_str())
                .map(str::to_string),
        );
        // Its own row it cannot have.
        assert_eq!(
            keep(desk.try_attach(&at, &desk.issue(Some(1), Some(CLAUDE)))),
            2
        );
        // Nor is it shown as it is when it cannot be looked at: a tool is open in there, and the way in is shut.
        let web = at.join("apps/web");
        let (mut below, _) = Open::start(desk.oort(&web).args(["mcp", "--tool", CLAUDE]));
        chmod(&at.join("apps"), 0o000);
        let answer = below.ask(&rpc(2, "tools/list", json!({})));
        chmod(&at.join("apps"), 0o755);
        let said = answer["error"]["message"].as_str().expect("why");
        assert!(said.contains("apps/web"), "it names the folder: {said}");
        inside.extend([said.to_string(), open.close(), below.close()]);
        for text in &inside {
            assert!(
                !text.trim_end().chars().any(char::is_control),
                "{name:?}: {text:?}"
            );
            assert!(!text.contains('\u{202e}'), "{name:?}: {text:?}");
        }
        shown.borrow_mut().extend(inside);
    }
    keep(desk.run(&main, &["attached"]));
    keep(desk.run(&main, &["attached", "--json"]));
    keep(desk.run(&main, &["logout", "--connection", &login.id]));
    desk.away();
    assert_eq!(keep(desk.run(&main, &["logout", "--here"])), 7);
    desk.as_usual();
    keep(desk.run(&other, &["work", "list"]));
    let mut shown = shown.into_inner();
    shown.push(String::from_utf8(desk.list_bytes().expect("a list")).expect("text"));

    let secrets = desk.secrets();
    assert!(secrets.len() >= 9, "{}", secrets.len());
    for text in &shown {
        for secret in &secrets {
            assert_no_leak("what was shown", text, &leak_needles(secret));
        }
        for line in text.lines() {
            // A tab is ours, between the columns of a list; one of a name is not.
            let odd = |c: char| c == '\u{202e}' || c.is_control() && c != '\t';
            assert!(!line.contains(odd) && !line.contains("\ttab"), "{line:?}");
            assert!(
                !line.starts_with("line"),
                "a name was broken over two lines: {text:?}"
            );
        }
    }
}
