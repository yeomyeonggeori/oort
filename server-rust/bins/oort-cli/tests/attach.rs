//! Folders attached to projects (ADR-0216 증보 2026-12-25 D31 ~ D35): in which folder does `oort` speak with
//! which connection? Every test drives the real binary in real folders and reads the answer from what the
//! stand-in server received (`common::desk`), never from `oort`'s own words.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `r36_*` | four real repositories on four projects, four `oort mcp` at the same time: each sends its own connection, and its handshake and every `oort work` name its own folder | the connection's number leaves the key, or the line is dropped |
//! | `r37_*` | attaching, attaching again and detaching leave `current.json` and the one login's credential byte for byte, and the reader of the version before reads them; a newer list is neither used nor overwritten | attaching writes the current login |
//! | `r38_*` | each of the eight marks off by one value: nothing is sent (file and keychain); a list that cannot be read, or is on a disk that is out, closes every folder and stays as it is until `--start-over`; what would not fit is refused and the rest goes on; a failed keychain write leaves no file | a mark is not compared, an unreadable list is read as an empty one, the size is looked at after the write |
//! | `r39_*` | the table of folders: the nearest attached one up to the repository's border, no further, compared by what the folder is and not by its spelling, also where it cannot be opened; folders that are never attached | the walk goes past the border, outer comes before inner, or what cannot be opened is compared as text |
//! | `r40_*` | a linked worktree (absolute and relative) uses the main folder's rows, `apps/web` for `apps/web`; made-up ones send nothing; one whose repository cannot be looked at is closed; no `git` is started | the main repository's side is not asked, or "could not look" is read as "no worktree" |
//! | `r41_*` | no file of a repository and no variable makes another connection speak; what a link on the way reaches is closed | the list's place is read from the environment, a repository's file is read to choose, a link is followed |
//! | `r42_*` | another repository in the same place, and a moved one, are closed until attached again; then the tool has one row, the old connection is ended once, another tool's row stays; a subfolder that comes back with a branch is still attached | the mark is not compared, a subfolder is known by its own number, the old row stays |
//! | `r43_*` | the table of `--tool` for `mcp` and `work`; a row further out only for the same project; `clientInfo` chooses nothing; refused attachings change nothing | another tool's row stands in, projects are not compared, `clientInfo` chooses, two projects share a folder |
//! | `r49_*` | (a part) no path, name or remote of a folder in anything the server received, whatever a tool writes in `_meta`, in both eras; two requests in a line are not carried | `_meta` goes on as it is, or a batch does |
//! | `the_document_other_programs_read_says_how_each_row_stands` | `oort attached --json`: the keys, the four states, no secret, no request; `logout --connection` puts out that row alone | a key is renamed, a state is taken from the list instead of the folder |
//! | `the_one_login_goes_into_the_keychain_and_out_again` | (macOS) the one login in a keychain of the test's own: saved, replaced, removed | it is written to a file, or beside the old one |
//! | `r44_*` | an unattached folder is quiet and sends nothing whatever login there is; `--anywhere` is the one login; a closed folder is closed for it too; a project's credential works nowhere but in its folder; the guide needs nothing | a missing row falls through to the one login, or only a stored credential is asked about |

mod common;

use std::collections::BTreeMap;
use std::fs;
use std::io::Write;
use std::os::unix::fs::{symlink, PermissionsExt};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};

use common::desk::*;
use common::*;
use serde_json::{json, Value};

// ---------------------------------------------------------------------------------------------------
// R36
// ---------------------------------------------------------------------------------------------------

#[test]
fn r36_four_repositories_speak_with_their_own_connection_at_the_same_time() {
    let desk = Desk::new();
    let names = ["alpha", "beta", "gamma", "결제 서버"];
    let repos: Vec<(PathBuf, Card)> = (1..)
        .zip(names)
        .map(|(number, name)| {
            let folder = desk.folder(name);
            desk.git(&folder, &["init", "-q"]);
            let card = desk.attach(&folder, number, CLAUDE);
            (folder, card)
        })
        .collect();

    // Four processes, and no line goes to one before the line before it went to all.
    let ((), requests) = desk.watch(|| {
        let mut children: Vec<Child> = repos
            .iter()
            .map(|(folder, _)| {
                desk.oort(folder)
                    .args(["mcp", "--tool", CLAUDE])
                    .stdin(Stdio::piped())
                    .spawn()
                    .expect("spawn")
            })
            .collect();
        for step in 0..3 {
            for (index, child) in children.iter_mut().enumerate() {
                let id = index as u64 * 10 + step;
                let line = match step {
                    0 => initialize(id, json!({"name": "tool", "version": "1"})),
                    1 => modern(id, "server/discover", json!({})),
                    _ => rpc(
                        id,
                        "tools/call",
                        json!({"name": "oort_me_whoami", "arguments": {}}),
                    ),
                };
                let stdin = child.stdin.as_mut().expect("stdin");
                stdin.write_all((line + "\n").as_bytes()).expect("write");
            }
        }
        for (child, name) in children.into_iter().zip(names) {
            let out = child.wait_with_output().expect("wait");
            assert_eq!(code(&out), 0, "{}", stderr(&out));
            let answers = answers(&out);
            assert_eq!(answers.len(), 3);
            for handshake in &answers[..2] {
                let said = handshake["result"]["instructions"].as_str().expect("said");
                for other in names {
                    assert_eq!(
                        said.contains(&format!("「{other}」")),
                        other == name,
                        "{said}"
                    );
                }
            }
            assert!(answers[2]["result"].get("instructions").is_none());
        }
    });
    assert_eq!(requests.len(), 12);
    for request in &requests {
        let index = request.json()["id"].as_u64().expect("an id") as usize / 10;
        assert_eq!(
            desk.sender(std::slice::from_ref(request)).as_ref(),
            Some(&repos[index].1.id),
            "{}",
            names[index]
        );
    }
    for (folder, card) in &repos {
        assert_eq!(desk.both(folder, Some(CLAUDE)), both(card));
    }
}

#[test]
fn r36_every_work_command_says_first_which_folder_it_speaks_for() {
    let desk = Desk::new();
    desk.one_login();
    let (repo, plain) = (desk.repo("app"), desk.folder("elsewhere"));
    let sub = desk.folder("app/src/deep");
    desk.attach(&repo, 7, CODEX);
    let line = format!("붙인 폴더: app · 프로젝트 {}", project(7));
    for args in [
        vec!["list"],
        vec!["get", "2"],
        vec!["create", CHANNEL, "가"],
        vec!["start", "2"],
        vec!["report", "2", "한 줄"],
        vec!["link", "2", "https://github.com/a/b/pull/1"],
        vec!["take"],
        vec!["hand-off", "2", "--done", "끝"],
    ] {
        let run = |folder: &Path, json: bool| {
            let mut command = desk.oort(folder);
            command.args(["work", "--tool", CODEX]).args(&args);
            if json {
                command.arg("--json");
            }
            let out = desk.feed(&mut command, "step_v1_fixture\n");
            assert_eq!(code(&out), 0, "{args:?}: {}", stderr(&out));
            out
        };
        for folder in [&repo, &sub] {
            let out = run(folder, false);
            assert_eq!(stderr(&out).lines().next(), Some(line.as_str()), "{args:?}");
            let out = run(folder, true);
            assert_eq!(
                json_of(&stdout(&out))["attached"],
                json!({"folder": "app", "projectId": project(7)}),
                "{args:?}"
            );
            assert_eq!(stderr(&out), "", "{args:?}: nothing beside the document");
        }
        // Where nothing is attached the answers are what they were.
        assert!(
            !stderr(&run(&plain, false)).contains("붙인 폴더"),
            "{args:?}"
        );
        assert!(json_of(&stdout(&run(&plain, true)))
            .get("attached")
            .is_none());
    }
}

// ---------------------------------------------------------------------------------------------------
// R37
// ---------------------------------------------------------------------------------------------------

/// The reader of the version before attached folders, as it was: it finds `current.json`, builds the key and the
/// file's name from it, and reads the credential there.
mod before {
    use std::path::Path;

    use serde::Deserialize;
    use sha2::{Digest, Sha256};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct Current {
        server: String,
        workspace_id: String,
        storage: String,
    }

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    #[allow(dead_code)]
    struct Credential {
        v: u32,
        server: String,
        workspace_id: String,
        form: String,
        access: String,
        #[serde(default)]
        refresh: Option<String>,
        #[serde(default)]
        access_expires_at_ms: Option<i64>,
        #[serde(default)]
        token_endpoint: Option<String>,
        saved_at_ms: i64,
    }

    pub fn token(root: &Path) -> String {
        let current: Current =
            serde_json::from_slice(&std::fs::read(root.join("current.json")).expect("current"))
                .expect("current.json");
        assert_eq!(current.storage, "file");
        let key = format!("{}|{}", current.server, current.workspace_id);
        let name: String = Sha256::digest(key.as_bytes())
            .iter()
            .take(16)
            .map(|byte| format!("{byte:02x}"))
            .collect();
        let bytes = std::fs::read(root.join("credentials").join(format!("{name}.json")));
        let kept: Credential = serde_json::from_slice(&bytes.expect("credential")).expect("JSON");
        assert_eq!((kept.v, kept.form.as_str()), (1, "card"));
        kept.access
    }
}

/// Everything the one login keeps, by name, with its bytes.
fn login_files(root: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut files = BTreeMap::new();
    for path in [root.join("current.json")].into_iter().chain(
        fs::read_dir(root.join("credentials"))
            .expect("credentials")
            .map(|entry| entry.expect("entry").path()),
    ) {
        files.insert(path.clone(), fs::read(&path).expect("read"));
    }
    files
}

#[test]
fn r37_attaching_and_detaching_leave_the_one_login_as_it_was() {
    // Once with the login's folder somewhere else, and once — as on most computers — with both in one folder.
    for together in [false, true] {
        let desk = Desk::new();
        let config = if together {
            desk.home.account().join(".config")
        } else {
            desk.home.xdg()
        };
        let login = desk.issue(None, Some("cli"));
        desk.home
            .seed_card_in(&config, &desk.mock.origin(), &login.token);
        let root = config.join("oort");
        let run = |folder: &Path, args: &[&str], input: &str| {
            let mut command = desk.oort(folder);
            command.env("XDG_CONFIG_HOME", &config).args(args);
            let out = desk.feed(&mut command, input);
            assert_eq!(code(&out), 0, "{args:?}: {}", stderr(&out));
            out
        };
        let origin = desk.mock.origin();
        let attach = |card: &Card| {
            let args = [
                "login",
                "--server",
                &origin,
                "--with-token",
                "--here",
                "--storage",
                "file",
            ];
            run(&desk.repo_again("app"), &args, &format!("{}\n", card.token));
        };
        let kept = login_files(&root);
        assert_eq!(kept.len(), 2);

        let (first, second) = (
            desk.issue(Some(1), Some(CLAUDE)),
            desk.issue(Some(1), Some(CLAUDE)),
        );
        attach(&first);
        assert_eq!(login_files(&root), kept, "attached");
        assert_eq!(desk.kept().len(), 1);
        attach(&second);
        assert_eq!(login_files(&root), kept, "attached again");
        assert_eq!(desk.kept().len(), 1);
        assert!(desk.is_ended(&first) && !desk.is_ended(&second));
        run(&desk.repo_again("app"), &["logout", "--here"], "");
        assert_eq!(login_files(&root), kept, "detached");
        assert!(desk.is_ended(&second) && desk.kept().is_empty() && desk.rows().is_empty());

        assert!(!desk.is_ended(&login));
        assert_eq!(
            before::token(&root),
            login.token,
            "the version before reads it"
        );
        let who = run(&desk.folder("app"), &["whoami", "--json"], "");
        assert_eq!(
            json_of(&stdout(&who))["credential"]["id"],
            login.id.as_str()
        );
        // And the other way round: ending the one login leaves an attached folder attached.
        let third = desk.attach(&desk.folder("app"), 1, CLAUDE);
        let list = desk.list_bytes();
        run(&desk.folder("app"), &["logout"], "");
        assert!(desk.is_ended(&login) && !desk.is_ended(&third));
        assert_eq!(desk.list_bytes(), list);
        assert_eq!(desk.both(&desk.folder("app"), None), both(&third));
    }
}

#[test]
fn r37_a_newer_list_is_neither_used_nor_overwritten() {
    let desk = Desk::new();
    desk.one_login();
    let (repo, plain) = (desk.repo("app"), desk.folder("elsewhere"));
    let card = desk.attach(&repo, 1, CLAUDE);
    let mut list = desk.list();
    list["v"] = json!(2);
    list["attachments"][0]["something"] = json!("new");
    desk.set_list(&list);
    let bytes = desk.list_bytes();

    let ((), requests) = desk.watch(|| {
        for folder in [&repo, &plain] {
            assert_eq!(desk.both(folder, Some(CLAUDE)), CLOSED);
            assert_eq!(desk.mcp(folder, &["--anywhere"]), Used::Closed);
            for args in [
                vec!["attached", "--json"],
                vec!["attached", "--start-over", "--json"],
                vec!["logout", "--here", "--json"],
                vec!["logout", "--connection", &card.id, "--json"],
                vec!["login", "--here", "--with-token", "--json"],
            ] {
                let out = desk.run(folder, &args);
                assert_eq!(refusal(&out), "attachments_newer", "{args:?}");
                assert!(stderr(&out).contains("업데이트해 주세요"));
            }
        }
    });
    assert_eq!(requests.len(), 0, "{requests:?}");
    assert_eq!(desk.list_bytes(), bytes);
    assert_eq!(desk.kept().len(), 1);
}

// ---------------------------------------------------------------------------------------------------
// R38
// ---------------------------------------------------------------------------------------------------

/// The eight marks of an attached credential, each with a value that is not the row's. `elsewhere` is another server,
/// which must not hear of it either.
fn marks(elsewhere: &Mock) -> [(&'static str, Value); 8] {
    let other = "12121212-0000-4000-8000-000000000000";
    [
        ("server", json!(elsewhere.origin())),
        ("workspaceId", json!(other)),
        ("connectionId", json!(other)),
        ("memberId", json!(other)),
        ("projectId", json!(other)),
        ("tool", json!(CLAUDE)),
        ("rootId", json!("git:12:34.000000056")),
        ("place", json!("apps")),
    ]
}

#[test]
fn r38_a_credential_that_is_not_the_rows_own_sends_nothing() {
    let desk = Desk::new();
    desk.one_login();
    let repo = desk.repo("app");
    let card = desk.attach(&repo, 1, CODEX);
    let file = desk.kept().remove(0);
    let good = fs::read(&file).expect("read");
    assert_eq!(desk.both(&repo, None), both(&card));

    let elsewhere = Mock::start(|_| Response::json(200, &json!({})));
    let closed = |what: &str| {
        let ((), requests) = desk.watch(|| {
            assert_eq!(desk.both(&repo, None), CLOSED, "{what}");
            assert_eq!(desk.mcp(&repo, &["--anywhere"]), Used::Closed, "{what}");
        });
        assert_eq!(requests.len(), 0, "{what}: {requests:?}");
        assert_eq!(elsewhere.count(), 0, "{what}");
    };
    for (mark, other) in marks(&elsewhere) {
        let mut kept: Value = serde_json::from_slice(&good).expect("JSON");
        assert!(
            kept[mark].is_string() && kept[mark] != other,
            "{mark}: {kept}"
        );
        kept[mark] = other;
        fs::write(&file, serde_json::to_vec(&kept).expect("JSON")).expect("write");
        closed(mark);
    }
    fs::write(&file, b"{}").expect("write");
    closed("not a credential");
    fs::remove_file(&file).expect("remove");
    closed("no credential at all");

    fs::write(&file, &good).expect("write");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).expect("chmod");
    closed("open to others");
    fs::set_permissions(&file, fs::Permissions::from_mode(0o600)).expect("chmod");
    assert_eq!(
        desk.both(&repo, None),
        both(&card),
        "put back, it works again"
    );
}

#[test]
fn r38_a_list_that_cannot_be_read_closes_every_folder() {
    type Spoil = fn(&Path);
    let ways: [(&str, Spoil); 6] = [
        ("cut short", |list| {
            let bytes = fs::read(list).expect("read");
            fs::write(list, &bytes[..bytes.len() / 2]).expect("write");
        }),
        ("a field nobody knows", |list| {
            let text = fs::read_to_string(list).expect("read");
            fs::write(list, text.replacen("\"state\"", "\"more\":1,\"state\"", 1)).expect("write");
        }),
        ("two rows of one connection", |list| {
            let mut all: Value =
                serde_json::from_slice(&fs::read(list).expect("read")).expect("JSON");
            let mut twin = all["attachments"][0].clone();
            twin["tool"] = json!(CODEX);
            all["attachments"].as_array_mut().expect("rows").push(twin);
            fs::write(list, serde_json::to_vec(&all).expect("JSON")).expect("write");
        }),
        ("open to others", |list| {
            fs::set_permissions(list, fs::Permissions::from_mode(0o644)).expect("chmod");
        }),
        ("a link", |list| {
            let real = list.with_file_name("moved.json");
            fs::rename(list, &real).expect("rename");
            symlink(&real, list).expect("link");
        }),
        ("too big", |list| {
            let mut bytes = fs::read(list).expect("read");
            bytes.resize(65 * 1024, b' ');
            fs::write(list, bytes).expect("write");
        }),
    ];
    for (what, spoil) in ways {
        let desk = Desk::new();
        let login = desk.one_login();
        let (repo, plain) = (desk.repo("app"), desk.folder("elsewhere"));
        desk.attach(&repo, 1, CLAUDE);
        spoil(&desk.list_path());
        let bytes = desk.list_bytes();
        let ((), requests) = desk.watch(|| {
            for folder in [&repo, &plain] {
                assert_eq!(desk.both(folder, None), CLOSED, "{what}");
                assert_eq!(desk.mcp(folder, &["--anywhere"]), Used::Closed, "{what}");
                for args in [
                    vec!["login", "--here", "--with-token", "--json"],
                    vec!["logout", "--here", "--json"],
                    vec!["attached", "--json"],
                ] {
                    let out = desk.run(folder, &args);
                    assert_eq!(refusal(&out), "attachments_unreadable", "{what} {args:?}");
                }
            }
        });
        assert_eq!(requests.len(), 0, "{what}: {requests:?}");
        assert_eq!(
            desk.list_bytes(),
            bytes,
            "{what}: nobody asked to change it"
        );

        // Everything else goes on with the one login.
        assert_eq!(code(&desk.run(&repo, &["whoami"])), 0, "{what}");
        // Only a person's word starts it over, and what was there is kept.
        let out = desk.run(&repo, &["attached", "--start-over", "--json"]);
        assert_eq!(code(&out), 0, "{what}: {}", stderr(&out));
        assert_eq!(json_of(&stdout(&out))["attached"], json!([]));
        let folder = desk.list_path().parent().expect("parent").to_path_buf();
        let damaged: Vec<PathBuf> = fs::read_dir(&folder)
            .expect("read")
            .map(|entry| entry.expect("entry").path())
            .filter(|path| path.to_string_lossy().contains("attachments.damaged-"))
            .collect();
        assert_eq!(damaged.len(), 1, "{what}");
        assert_eq!(fs::read(&damaged[0]).ok(), bytes, "{what}");
        assert_eq!(desk.both(&repo, None), (Used::Quiet, Used::by(&login)));
    }

    // The folder the list is in, open to others.
    let desk = Desk::new();
    desk.one_login();
    let repo = desk.repo("app");
    desk.attach(&repo, 1, CLAUDE);
    let folder = desk.list_path().parent().expect("parent").to_path_buf();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o755)).expect("chmod");
    let ((), requests) = desk.watch(|| {
        assert_eq!(desk.both(&repo, None), CLOSED);
        assert_eq!(desk.both(&desk.folder("elsewhere"), None), CLOSED);
    });
    assert_eq!(requests.len(), 0, "{requests:?}");
}

#[test]
fn r38_a_list_on_a_disk_that_is_out_is_not_an_empty_one() {
    let desk = Desk::new();
    let login = desk.one_login();
    let (repo, plain) = (desk.repo("app"), desk.folder("elsewhere"));
    let card = desk.attach(&repo, 1, CLAUDE);
    let from_the_environment = |command: &mut std::process::Command| {
        command
            .env("OORT_TOKEN", &login.token)
            .env("OORT_SERVER", desk.mock.origin());
        desk.work_from(command.args(["work", "list"]))
    };
    // `~/.config` is a link, as it is where the settings are kept on a disk of their own.
    let config = desk.home.account().join(".config");
    let disk = desk.home.dir.path().join("disk");
    fs::rename(&config, &disk).expect("rename");
    symlink(&disk, &config).expect("link");
    assert_eq!(desk.both(&repo, None), both(&card));
    // The disk is out.
    let out = desk.home.dir.path().join("out");
    fs::rename(&disk, &out).expect("rename");
    let ((), requests) = desk.watch(|| {
        for folder in [&repo, &plain] {
            assert_eq!(desk.both(folder, None), CLOSED);
            assert_eq!(desk.mcp(folder, &["--anywhere"]), Used::Closed);
            assert_eq!(
                from_the_environment(&mut desk.oort(folder)),
                Used::Closed,
                "nor with a token"
            );
            for args in [
                vec!["login", "--here", "--with-token", "--json"],
                vec!["attached", "--json"],
            ] {
                let out = desk.run(folder, &args);
                assert_eq!(refusal(&out), "attachments_unreadable", "{args:?}");
            }
        }
    });
    assert_eq!(requests.len(), 0, "{requests:?}");
    fs::rename(&out, &disk).expect("rename");
    assert_eq!(desk.both(&repo, None), both(&card));
    // The pair: with nothing of that name at all there is no list, and nothing is attached.
    fs::remove_file(&config).expect("remove");
    let unattached = (Used::Quiet, Used::by(&login));
    assert_eq!(desk.both(&repo, None), unattached);
    fs::create_dir(&config).expect("folder");
    assert_eq!(desk.both(&repo, None), unattached);
}

#[test]
fn r38_an_attaching_that_would_not_fit_is_refused_and_the_rest_goes_on() {
    let desk = Desk::new();
    let (repo, one_more) = (desk.repo("app"), desk.repo("one-more"));
    let card = desk.attach(&repo, 1, CLAUDE);
    // Rows of folders that are long gone, up to just under what can still be read.
    let mut list = desk.list();
    let row = list["attachments"][0].clone();
    let base = desk.home.account().join("w").to_string_lossy().into_owned();
    for number in 0.. {
        let mut gone = row.clone();
        let folder = format!("{base}/gone-{number:04}");
        gone["folder"] = json!(folder);
        gone["root"] = json!(format!("{folder}/.git"));
        gone["rootId"] = json!(format!("git:{number}:1.000000001"));
        gone["connectionId"] = json!(format!("dddddddd-0000-4000-8000-{number:012}"));
        list["attachments"].as_array_mut().expect("rows").push(gone);
        if serde_json::to_vec(&list).expect("JSON").len() > 64 * 1024 {
            list["attachments"].as_array_mut().expect("rows").pop();
            break;
        }
    }
    desk.set_list(&list);
    let bytes = desk.list_bytes();
    assert_eq!(desk.both(&repo, None), both(&card), "still read");

    let late = desk.issue(Some(2), Some(CLAUDE));
    let out = desk.try_attach(&one_more, &late);
    assert_ne!(code(&out), 0);
    assert!(stderr(&out).contains("너무 많아서"), "{}", stderr(&out));
    assert_eq!(desk.list_bytes(), bytes);
    assert_eq!(desk.kept().len(), 1, "and no credential without a row");
    assert!(
        !desk.is_ended(&late),
        "a card is shown once: it can be used again"
    );
    assert_eq!(desk.both(&repo, None), both(&card));
    assert_eq!(desk.both(&one_more, None).0, Used::Quiet);
}

#[test]
fn r38_a_failed_keychain_write_leaves_no_file() {
    let desk = Desk::new();
    let repo = desk.repo("app");
    let card = desk.issue(Some(1), Some(CLAUDE));
    let origin = desk.mock.origin();
    let args = [
        "login",
        "--server",
        &origin,
        "--with-token",
        "--here",
        "--storage",
        "keychain",
    ];
    // This `oort` has no keychain to write to: nobody made it one.
    let out = desk.feed(desk.oort(&repo).args(args), &format!("{}\n", card.token));
    assert_ne!(code(&out), 0);
    assert!(stderr(&out).contains("키체인"), "{}", stderr(&out));
    assert!(desk.kept().is_empty() && desk.list_bytes().is_none());
    assert_eq!(desk.both(&repo, None).0, Used::Quiet);
    assert!(!desk.is_ended(&card));
}

#[cfg(target_os = "macos")]
#[test]
fn r38_in_the_keychain_too_only_the_rows_own_credential_speaks() {
    let desk = Desk::new();
    let login = desk.one_login();
    let keychain = keychain::Keychain::new(&desk);
    let (repo, other) = (desk.repo("app"), desk.repo("other"));

    // `oort` itself, with nothing said about storage: the keychain, and no window on the way in or out.
    let attach = |folder: &Path, card: &Card| {
        let origin = desk.mock.origin();
        let args = ["login", "--server", &origin, "--with-token", "--here"];
        desk.feed(desk.oort(folder).args(args), &format!("{}\n", card.token))
    };
    let (first, second) = (
        desk.issue(Some(1), Some(CODEX)),
        desk.issue(Some(2), Some(CODEX)),
    );
    for (folder, card) in [(&repo, &first), (&other, &second)] {
        let out = attach(folder, card);
        assert_eq!(code(&out), 0, "{}", stderr(&out));
    }
    assert_eq!((keychain.items(), desk.kept().len()), (2, 0));
    assert_eq!(desk.rows()[0]["storage"], "keychain");
    assert_eq!(desk.both(&repo, None), both(&first));
    assert_eq!(desk.both(&other, None), both(&second));
    for folder in [&repo, &other] {
        assert_eq!(code(&desk.run(folder, &["logout", "--here"])), 0);
    }
    assert_eq!(keychain.items(), 0);
    assert!(desk.is_ended(&first) && desk.is_ended(&second));

    // The eight marks. The bytes are the ones `oort` writes to a file, put where the row says they are.
    let card = desk.attach(&repo, 1, CODEX);
    let file = desk.kept().remove(0);
    let good: Value = serde_json::from_slice(&fs::read(&file).expect("read")).expect("JSON");
    fs::remove_file(&file).expect("remove");
    let mut list = desk.list();
    list["attachments"][0]["storage"] = json!("keychain");
    desk.set_list(&list);
    let account = format!("{}|{WS}|{}", desk.mock.origin(), card.id);
    keychain.put(&account, &good.to_string());
    assert_eq!(desk.both(&repo, None), both(&card));
    let elsewhere = Mock::start(|_| Response::json(200, &json!({})));
    for (mark, value) in marks(&elsewhere) {
        let mut kept = good.clone();
        assert_ne!(kept[mark], value);
        kept[mark] = value;
        keychain.put(&account, &kept.to_string());
        let (used, requests) = desk.watch(|| desk.both(&repo, None));
        assert_eq!((used, requests.len()), (CLOSED, 0), "{mark}");
        assert_eq!(elsewhere.count(), 0, "{mark}");
    }

    // A keychain that cannot be written to: an error, no window, and nothing in a file instead.
    keychain.put(&account, &good.to_string());
    keychain.lock();
    let bytes = desk.list_bytes();
    let late = desk.issue(Some(3), Some(CLAUDE));
    let out = attach(&other, &late);
    assert_eq!(code(&out), 1, "{}", stderr(&out));
    assert!(stderr(&out).contains("키체인"), "{}", stderr(&out));
    assert_eq!((desk.kept().len(), desk.list_bytes()), (0, bytes));
    let (used, requests) = desk.watch(|| desk.both(&repo, None));
    assert_eq!(
        (used, requests.len()),
        (CLOSED, 0),
        "locked is not unattached"
    );
    assert!(!desk.is_ended(&login));
}

/// The one login as a person makes it on a Mac, in a keychain of the test's own (this used to be a test that wrote into
/// the login keychain of whoever ran it, and so was never run).
#[cfg(target_os = "macos")]
#[test]
fn the_one_login_goes_into_the_keychain_and_out_again() {
    let desk = Desk::new();
    let keychain = keychain::Keychain::new(&desk);
    let folder = desk.folder("plain");
    let origin = desk.mock.origin();
    let login = |card: &Card| {
        let args = ["login", "--server", &origin, "--with-token"];
        let out = desk.feed(desk.oort(&folder).args(args), &format!("{}\n", card.token));
        assert_eq!(code(&out), 0, "{}", stderr(&out));
    };
    let who = || {
        let out = desk.run(&folder, &["whoami", "--json"]);
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        json_of(&stdout(&out))
    };
    let (first, second) = (desk.issue(None, None), desk.issue(None, None));
    login(&first);
    let said = who();
    assert_eq!(
        (&said["credential"]["id"], &said["storage"]),
        (&json!(first.id), &json!("keychain"))
    );
    login(&second);
    assert_eq!(
        who()["credential"]["id"],
        second.id.as_str(),
        "in place of the first, not beside it"
    );
    assert_eq!(keychain.items(), 1);
    assert!(
        !desk.home.oort_dir().join("credentials").exists(),
        "and nothing in a file"
    );
    assert_eq!(code(&desk.run(&folder, &["logout"])), 0);
    assert_eq!(keychain.items(), 0);
    assert_eq!(
        refusal(&desk.run(&folder, &["whoami", "--json"])),
        "login_required"
    );
    assert_eq!(
        code(&desk.run(&folder, &["logout"])),
        0,
        "nothing is left to forget"
    );
}

#[test]
fn r38_a_refresh_happens_once_and_carries_the_eight_marks_over() {
    let desk = Desk::new();
    desk.one_login();
    let repo = desk.repo("app");
    let card = desk.attach(&desk.folder("app/apps/web"), 1, CODEX);
    let folder = repo.join("apps/web");
    let file = desk.kept().remove(0);
    desk.make_session(&card, &file);
    let list = desk.list_bytes();
    let read =
        || -> Value { serde_json::from_slice(&fs::read(&file).expect("read")).expect("JSON") };
    let stale = read();

    // Two kinds of command at once: all wait for the one lock, and one of them asks for the pair.
    let children: Vec<Child> = (0..8)
        .map(|index| {
            let args: &[&str] = if index % 2 == 0 {
                &["work", "list", "--json"]
            } else {
                &["mcp"]
            };
            let mut command = desk.oort(&folder);
            let mut child = command
                .args(args)
                .stdin(Stdio::piped())
                .spawn()
                .expect("spawn");
            let line = rpc(1, "tools/list", json!({})) + "\n";
            let _ = child
                .stdin
                .take()
                .expect("stdin")
                .write_all(line.as_bytes());
            child
        })
        .collect();
    for child in children {
        let out = child.wait_with_output().expect("wait");
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        assert!(!stdout(&out).contains("error"), "{}", stdout(&out));
    }
    assert_eq!(desk.rotations(), 1);
    let fresh = read();
    for (mark, _) in marks(&desk.mock) {
        assert_eq!(fresh[mark], stale[mark], "{mark}");
        assert!(fresh[mark].is_string(), "{mark}");
    }
    for half in ["access", "refresh"] {
        assert_ne!(fresh[half], stale[half], "{half}");
    }
    assert_eq!(
        (desk.list_bytes(), desk.kept().len(), mode_of(&file)),
        (list.clone(), 1, 0o600)
    );
    assert_eq!(desk.both(&folder, None), both(&card));

    // Out of the project, the server gives the same answer as for an ended login: refused, and nothing is forgotten.
    fs::write(&file, serde_json::to_vec(&stale).expect("JSON")).expect("write");
    desk.end_sessions();
    let out = desk.run(&folder, &["work", "list", "--json"]);
    assert_eq!((refusal(&out).as_str(), code(&out)), ("login_expired", 3));
    assert!(
        stderr(&out).contains("지금 이 프로젝트에 없어요"),
        "{}",
        stderr(&out)
    );
    assert_eq!((read(), desk.list_bytes()), (stale, list));
}

// ---------------------------------------------------------------------------------------------------
// R39
// ---------------------------------------------------------------------------------------------------

#[test]
fn r39_the_nearest_attached_folder_up_to_the_repository_decides() {
    let desk = Desk::new();
    let login = desk.one_login();
    let app = desk.repo("app");
    // A home that is itself a repository: a border for nobody.
    fs::create_dir(desk.home.account().join(".git")).expect(".git");
    let outer = desk.attach(&app, 1, CLAUDE);
    let inner = desk.attach(&desk.folder("app/apps/web"), 2, CLAUDE);
    let half = desk.repo("half");
    let only = desk.attach(&desk.folder("half/apps"), 3, CLAUDE);
    let plain = desk.attach(&desk.folder("plain"), 4, CLAUDE);
    desk.repo("app/vendor/lib");
    let library = desk.repo("app/vendor/ours");
    let ours = desk.attach(&library, 5, CLAUDE);
    let sub = desk.folder("app/sub");
    desk.folder("app/.git/modules/sub");
    fs::write(sub.join(".git"), "gitdir: ../.git/modules/sub\n").expect("write");

    let unattached = (Used::Quiet, Used::by(&login));
    for (folder, wanted) in [
        ("app", both(&outer)),
        ("app/docs", both(&outer)),
        ("app/apps", both(&outer)),
        ("app/apps/web", both(&inner)),
        ("app/apps/web/src/deep", both(&inner)),
        // The name begins the same way and the folder is another.
        ("app/apps/web2", both(&outer)),
        // Another repository inside, and one that is attached itself.
        ("app/vendor", both(&outer)),
        ("app/vendor/lib", unattached.clone()),
        ("app/vendor/lib/src", unattached.clone()),
        ("app/vendor/ours/src", both(&ours)),
        ("app/sub", unattached.clone()),
        ("app/sub/src", unattached.clone()),
        // Only a folder below: not the repository's own and not the one beside it.
        ("half", unattached.clone()),
        ("half/docs", unattached.clone()),
        ("half/apps", both(&only)),
        ("half/apps/src", both(&only)),
        // Not a repository: that folder and nothing below.
        ("plain", both(&plain)),
        ("plain/below", unattached.clone()),
        ("nowhere", unattached.clone()),
        ("", unattached.clone()),
    ] {
        assert_eq!(desk.both(&desk.folder(folder), None), wanted, "{folder}");
    }

    // The same folders by another road and by another spelling.
    symlink(&app, desk.home.dir.path().join("road")).expect("link");
    let road = desk.home.dir.path().join("road");
    assert_eq!(desk.both(&road, None), both(&outer));
    assert_eq!(desk.both(&road.join("apps/web"), None), both(&inner));
    symlink(app.join("apps/web"), half.join("web")).expect("link");
    assert_eq!(
        desk.both(&half.join("web"), None),
        both(&inner),
        "a link into it is in it"
    );
    let shouted = desk.home.account().join("w/APP/Apps/WEB");
    let one_spelling = !shouted.exists();
    if !one_spelling {
        assert_eq!(desk.both(&shouted, None), both(&inner));
        assert_eq!(desk.both(&shouted.join("SRC/deep"), None), both(&inner));
        // Attached again by the other spelling: the same row, not a second one.
        let count = desk.rows().len();
        let again = desk.attach(&shouted, 2, CLAUDE);
        assert_eq!(desk.rows().len(), count);
        assert_eq!(desk.both(&desk.folder("app/apps/web"), None), both(&again));
        // The folder's own name written differently since: another tool's row takes the spelling that is there, or two
        // names for one folder would close it.
        fs::rename(app.join("apps"), app.join("Apps")).expect("rename");
        let web = app.join("Apps/web");
        let codex = desk.attach(&web, 2, CODEX);
        assert_eq!(desk.both(&web, Some(CLAUDE)), both(&again));
        assert_eq!(desk.both(&web, Some(CODEX)), both(&codex));
        // Two names for one folder, which only a hand can write: nobody can say which row is meant.
        let mut list = desk.list();
        for row in list["attachments"].as_array_mut().expect("rows") {
            if row["connectionId"] == codex.id.as_str() {
                let folder = row["folder"].as_str().expect("folder").to_string();
                row["folder"] = json!(folder.replace("/apps/web", "/APPS/web"));
                row["place"] = json!("APPS/web");
            }
        }
        desk.set_list(&list);
        for tool in [CLAUDE, CODEX] {
            let (used, requests) = desk.watch(|| desk.both(&web, Some(tool)));
            assert_eq!((used, requests.len()), (CLOSED, 0), "{tool}");
        }
    }
    assert_eq!(
        cfg!(target_os = "macos"),
        !one_spelling,
        "both kinds of disk are met"
    );
}

#[test]
fn r39_what_cannot_be_looked_at_is_closed_and_not_unattached() {
    let desk = Desk::new();
    desk.one_login();
    let app = desk.repo("app");
    let below = desk.folder("app/apps/web");
    let card = desk.attach(&app, 1, CLAUDE);
    let half = desk.repo("half");
    let web = desk.folder("half/apps/web");
    desk.attach(&web, 2, CLAUDE);
    // Entered, and not read: `apps` and the repositories' own folders.
    let shut = |mode: u32| {
        for folder in [&app, &half, &half.join("apps")] {
            fs::set_permissions(folder, fs::Permissions::from_mode(mode)).expect("chmod");
        }
    };
    shut(0o311);
    let (used, requests) = desk.watch(|| {
        [&app, &below, &web]
            .map(|folder| (desk.both(folder, None), desk.mcp(folder, &["--anywhere"])))
    });
    shut(0o755);
    assert_eq!(
        used,
        [
            (CLOSED, Used::Closed),
            (CLOSED, Used::Closed),
            (CLOSED, Used::Closed)
        ]
    );
    assert_eq!(requests.len(), 0, "{requests:?}");
    assert_eq!(desk.both(&below, None), both(&card));

    // The folder is gone from under the command: nobody can say which one it was.
    let gone = desk.folder("gone");
    let mut command = std::process::Command::new("/bin/sh");
    command
        .current_dir(&gone)
        .env_clear()
        .env("HOME", desk.home.home())
        .env("XDG_CONFIG_HOME", desk.home.xdg())
        .env(oort_cli::account::TEST_HOME_VAR, desk.home.account())
        .args(["-c", "rmdir ../gone && exec \"$0\" work list --json"])
        .arg(env!("CARGO_BIN_EXE_oort"));
    let (out, requests) = desk.watch(|| command.output().expect("run sh"));
    assert_eq!(
        (refusal(&out).as_str(), requests.len()),
        ("folder_unreadable", 0)
    );
}

#[test]
fn r39_a_folder_that_cannot_be_opened_is_known_by_what_it_is() {
    let desk = Desk::new();
    desk.one_login();
    let app = desk.repo("app");
    let [web, other, docs] =
        ["apps/web", "apps/other", "docs"].map(|below| desk.folder(&format!("app/{below}")));
    let whole = desk.attach(&app, 1, CLAUDE);
    let inner = desk.attach(&web, 2, CLAUDE);
    let shut = |folder: &Path, mode: u32| {
        fs::set_permissions(folder, fs::Permissions::from_mode(mode)).expect("chmod");
    };
    let closed = |folder: &Path, what: &str| {
        let (used, requests) = desk.watch(|| {
            [None, Some(CLAUDE)].map(|tool| {
                let anywhere = desk.mcp(folder, &["--anywhere"]);
                (desk.both(folder, tool), anywhere)
            })
        });
        assert_eq!(
            used,
            [(CLOSED, Used::Closed), (CLOSED, Used::Closed)],
            "{what}"
        );
        assert_eq!(requests.len(), 0, "{what}: {requests:?}");
    };
    // Entered, and not read. The folders beside it are not it.
    let apps = app.join("apps");
    shut(&apps, 0o311);
    closed(&web, "under a folder that cannot be opened");
    for folder in [&other, &docs, &apps] {
        assert_eq!(
            desk.both(folder, None),
            both(&whole),
            "{}",
            folder.display()
        );
    }
    // A link in there closes what it reaches, like any other.
    shut(&apps, 0o755);
    fs::remove_dir(&web).expect("remove");
    symlink("other", &web).expect("link");
    shut(&apps, 0o311);
    closed(
        &other,
        "reached by a link under a folder that cannot be opened",
    );
    assert_eq!(desk.both(&docs, None), both(&whole));
    shut(&apps, 0o755);
    fs::remove_file(&web).expect("remove");
    fs::create_dir(&web).expect("folder");
    assert_eq!(desk.both(&web, None), both(&inner));

    // A branch that spells it differently, on a disk where that is the same folder.
    fs::rename(&apps, app.join("Apps")).expect("rename");
    let is_one = web.exists();
    assert_eq!(cfg!(target_os = "macos"), is_one, "both kinds are met");
    if is_one {
        let (apps, web) = (app.join("Apps"), app.join("Apps/web"));
        assert_eq!(desk.both(&web, None), both(&inner));
        for folder in [&web, &apps] {
            shut(folder, 0o311);
            closed(&web, "by another name");
            shut(folder, 0o755);
        }
        assert_eq!(desk.both(&web, None), both(&inner));
    }
}

#[test]
fn r39_some_folders_are_never_attached() {
    let desk = Desk::new();
    let card = desk.issue(Some(1), Some(CLAUDE));
    let account = desk.home.account();
    fs::create_dir_all(account.join(".git")).expect(".git");
    let mut names = vec![
        "line\nbreak",
        "tab\there",
        "turned\u{202e}around",
        "mark\u{200f}",
    ];
    if cfg!(target_os = "linux") {
        names.push("escape\u{1b}[2J");
    }
    let mut folders = vec![
        (account.clone(), "folder_is_home"),
        (desk.home.dir.path().to_path_buf(), "folder_is_home"),
        (PathBuf::from("/"), "folder_is_home"),
    ];
    for name in names {
        folders.push((desk.folder(name), "folder_name"));
        folders.push((desk.folder(&format!("{name}/below")), "folder_name"));
        folders.push((desk.repo(&format!("repo {name}")), "folder_name"));
    }
    #[cfg(target_os = "linux")]
    {
        use std::os::unix::ffi::OsStrExt;
        let odd = desk
            .folder("w")
            .join(std::ffi::OsStr::from_bytes(b"not\xffutf8"));
        fs::create_dir(&odd).expect("folder");
        folders.push((odd, "folder_name"));
    }
    let ((), requests) = desk.watch(|| {
        for (folder, why) in &folders {
            let args = [
                "login",
                "--here",
                "--with-token",
                "--json",
                "--server",
                &desk.mock.origin(),
            ];
            let out = desk.feed(desk.oort(folder).args(args), &format!("{}\n", card.token));
            assert_eq!(refusal(&out), *why, "{}", folder.display());
            assert_eq!(code(&out), 2);
        }
    });
    assert_eq!(requests.len(), 0, "{requests:?}");
    assert!(desk.list_bytes().is_none() && desk.kept().is_empty());
}

// ---------------------------------------------------------------------------------------------------
// R40
// ---------------------------------------------------------------------------------------------------

#[test]
fn r40_a_linked_worktree_uses_the_main_folders_rows() {
    let desk = Desk::new();
    let login = desk.one_login();
    let main = committed(&desk, "main");
    let whole = desk.attach(&main, 1, CLAUDE);
    let web = desk.attach(&main.join("apps/web"), 2, CLAUDE);
    let bin = desk.folder("bin");
    let called = desk.home.dir.path().join("git-was-called");
    fs::write(
        bin.join("git"),
        format!("#!/bin/sh\necho x >> '{}'\n", called.display()),
    )
    .expect("write");
    fs::set_permissions(bin.join("git"), fs::Permissions::from_mode(0o755)).expect("chmod");
    let uses = |folder: &Path| {
        let with = |mut command: std::process::Command| {
            command.env("PATH", &bin);
            command
        };
        (
            desk.mcp_from(with(desk.oort(folder)).arg("mcp")),
            desk.work_from(with(desk.oort(folder)).args(["work", "list"])),
        )
    };
    for (path, relative) in [
        ("tree", false),
        ("near", true),
        ("main/.claude/worktrees/task", false),
    ] {
        let tree = worktree(&desk, &main, path, relative);
        for (below, wanted) in [
            ("", &whole),
            ("docs", &whole),
            ("apps", &whole),
            ("apps/web", &web),
        ] {
            assert_eq!(uses(&tree.join(below)), both(wanted), "{path} {below}");
        }
        // It is this worktree the tool is told about, not the main folder.
        let name = tree
            .file_name()
            .expect("name")
            .to_string_lossy()
            .into_owned();
        let out = desk.run(&tree, &["work", "list", "--json"]);
        assert_eq!(json_of(&stdout(&out))["attached"]["folder"], name.as_str());
        assert_eq!(json_of(&stdout(&out))["attached"]["projectId"], project(1));
    }
    assert_eq!(desk.rows().len(), 2, "an inherited row is not written down");

    // One attached itself: its own row, for itself alone, and before the main folder's.
    let tree = desk.folder("tree");
    let own = desk.attach(&tree, 3, CLAUDE);
    assert_eq!(uses(&tree), both(&own));
    assert_eq!(uses(&tree.join("apps/web")), both(&own));
    assert_eq!(uses(&desk.folder("near")), both(&whole));
    assert_eq!(uses(&main), both(&whole));
    // Attached below only: its own there, the main folder's elsewhere.
    let near = desk.folder("near");
    let below = desk.attach(&near.join("docs"), 4, CLAUDE);
    assert_eq!(uses(&near.join("docs")), both(&below));
    assert_eq!(uses(&near), both(&whole));
    assert_eq!(uses(&near.join("apps/web")), both(&web));

    // A repository without a working folder of its own has nothing to inherit: each worktree is attached.
    let bare = desk.home.account().join("w/bare.git");
    desk.git(
        &main,
        &["clone", "-q", "--bare", ".", &bare.to_string_lossy()],
    );
    let (one, two) = (
        worktree(&desk, &bare, "one", false),
        worktree(&desk, &bare, "two", false),
    );
    let first = desk.attach(&one, 5, CLAUDE);
    assert_eq!(uses(&one), both(&first));
    assert_eq!(uses(&two), (Used::Quiet, Used::by(&login)));

    assert!(!called.exists(), "git was started");
}

#[test]
fn r40_a_made_up_worktree_speaks_for_nobody() {
    let desk = Desk::new();
    let login = desk.one_login();
    let main = committed(&desk, "main");
    let whole = desk.attach(&main, 1, CLAUDE);
    desk.attach(&main.join("apps/web"), 2, CLAUDE);
    let tree = worktree(&desk, &main, "tree", false);
    let entry = main.join(".git/worktrees/tree");
    assert_eq!(desk.both(&tree, None), both(&whole));

    // What a cloned repository — or a folder somebody made — can say about itself.
    let made_up = |name: &str| {
        let folder = desk.folder(name);
        desk.folder(&format!("{name}/apps/web"));
        folder
    };
    let point = |name: &str, line: String| {
        let folder = made_up(name);
        fs::write(folder.join(".git"), line).expect("write");
        folder
    };
    let unattached = (Used::Quiet, Used::by(&login));
    let mut cases = vec![
        (
            "another worktree's entry",
            point("f1", format!("gitdir: {}\n", entry.display())),
            CLOSED,
        ),
        (
            "the same, relative",
            point("f2", "gitdir: ../main/.git/worktrees/tree\n".into()),
            CLOSED,
        ),
        (
            "an entry that is not there",
            point(
                "f3",
                format!("gitdir: {}\n", main.join(".git/worktrees/none").display()),
            ),
            CLOSED,
        ),
        (
            "the main folder's .git itself",
            point("f4", format!("gitdir: {}\n", main.join(".git").display())),
            unattached.clone(),
        ),
        (
            "through the entry and out again",
            point(
                "f5",
                format!("gitdir: {}/../../worktrees/tree/..\n", entry.display()),
            ),
            unattached.clone(),
        ),
        (
            "two lines",
            point("f6", format!("gitdir: {}\nmore\n", entry.display())),
            unattached.clone(),
        ),
    ];
    // The whole of git's own layout, in the folder itself, saying that it is shared with the main one.
    let folder = made_up("f7");
    let own = folder.join("meta/worktrees/x");
    fs::create_dir_all(&own).expect("folder");
    fs::write(folder.join(".git"), "gitdir: meta/worktrees/x\n").expect("write");
    fs::write(
        own.join("gitdir"),
        format!("{}\n", folder.join(".git").display()),
    )
    .expect("write");
    fs::write(
        own.join("commondir"),
        format!("{}\n", main.join(".git").display()),
    )
    .expect("write");
    cases.push(("a made-up commondir", folder, unattached.clone()));
    let folder = made_up("f8");
    fs::create_dir(folder.join(".git")).expect("folder");
    fs::write(
        folder.join(".git/commondir"),
        format!("{}\n", main.join(".git").display()),
    )
    .expect("write");
    fs::write(
        folder.join(".git/config"),
        format!("[core]\n\tworktree = {}\n", main.display()),
    )
    .expect("write");
    cases.push(("a commondir in a .git folder", folder, unattached.clone()));
    // Not text, and still a name: the repository it leads to is asked, and knows no such worktree.
    let folder = made_up("f14");
    let mut line = format!("gitdir: {}/", main.join(".git/worktrees").display()).into_bytes();
    line.extend(b"\xff\n");
    fs::write(folder.join(".git"), line).expect("write");
    cases.push(("a name that is not UTF-8", folder, CLOSED));
    // Links: never followed.
    for (name, to) in [
        ("f9", main.join(".git")),
        ("f10", tree.join(".git")),
        ("f11", entry.clone()),
    ] {
        let folder = made_up(name);
        symlink(to, folder.join(".git")).expect("link");
        cases.push(("a link", folder, unattached.clone()));
    }
    // A worktree's folder of the right name that is a link to the real entry.
    let folder = made_up("f12");
    symlink(&entry, main.join(".git/worktrees/alias")).expect("link");
    fs::write(
        folder.join(".git"),
        format!("gitdir: {}\n", main.join(".git/worktrees/alias").display()),
    )
    .expect("write");
    cases.push(("an entry that is a link", folder, CLOSED));
    // A second name of the worktree's very own file.
    let folder = made_up("f13");
    fs::hard_link(tree.join(".git"), folder.join(".git")).expect("hard link");
    cases.push(("a hard link", folder, CLOSED));

    for (what, folder, wanted) in &cases {
        for below in ["", "docs", "apps/web"] {
            let folder = desk.folder(folder.join(below).to_str().expect("text"));
            let (used, requests) = desk.watch(|| desk.both(&folder, None));
            assert_eq!(used, *wanted, "{what} {below}");
            let sender = desk.sender(&requests);
            assert!(
                sender.is_none() || sender.as_ref() == Some(&login.id),
                "{what} {below}"
            );
        }
    }
    // The main repository's word counts for the real one too: without it, closed.
    fs::rename(entry.join("gitdir"), entry.join("gone")).expect("rename");
    assert_eq!(desk.both(&tree, None), CLOSED);
    fs::write(entry.join("gitdir"), "/somewhere/else/.git\n").expect("write");
    assert_eq!(desk.both(&tree, None), CLOSED);
    fs::rename(entry.join("gone"), entry.join("gitdir")).expect("rename");
    assert_eq!(desk.both(&tree, None), both(&whole));
}

#[test]
fn r40_a_worktree_whose_repository_cannot_be_looked_at_is_closed() {
    fn shut(path: PathBuf, mode: u32) {
        fs::set_permissions(path, fs::Permissions::from_mode(mode)).expect("chmod");
    }
    fn take_away(path: PathBuf) {
        fs::rename(&path, path.with_extension("away")).expect("rename");
    }
    fn bring_back(path: PathBuf) {
        fs::rename(path.with_extension("away"), &path).expect("rename");
    }
    /// Something is done to the main folder or to its worktree.
    type Turn = fn(&Path, &Path);
    let ways: [(&str, Turn, Turn); 7] = [
        (
            "the main folder is shut",
            |main, _| shut(main.to_path_buf(), 0),
            |main, _| shut(main.to_path_buf(), 0o755),
        ),
        (
            "the folder above it is shut",
            |main, _| shut(main.parent().expect("above").to_path_buf(), 0),
            |main, _| shut(main.parent().expect("above").to_path_buf(), 0o755),
        ),
        (
            "its .git is entered and not read",
            |main, _| shut(main.join(".git"), 0o311),
            |main, _| shut(main.join(".git"), 0o755),
        ),
        (
            "its .git/worktrees is shut",
            |main, _| shut(main.join(".git/worktrees"), 0),
            |main, _| shut(main.join(".git/worktrees"), 0o755),
        ),
        (
            "the worktree's own .git cannot be read",
            |_, tree| shut(tree.join(".git"), 0),
            |_, tree| shut(tree.join(".git"), 0o644),
        ),
        (
            "the main folder is not there: moved, or on a disk that is out",
            |main, _| take_away(main.to_path_buf()),
            |main, _| bring_back(main.to_path_buf()),
        ),
        (
            "the last of its worktrees was pruned",
            |main, _| take_away(main.join(".git/worktrees")),
            |main, _| bring_back(main.join(".git/worktrees")),
        ),
    ];
    for (what, spoil, mend) in ways {
        let desk = Desk::new();
        desk.one_login();
        let main = committed(&desk, "disk/main");
        let card = desk.attach(&main, 1, CLAUDE);
        let tree = worktree(&desk, &main, "tree", false);
        let web = tree.join("apps/web");
        assert_eq!(desk.both(&web, None), both(&card), "{what}");
        let list = desk.list();
        spoil(&main, &tree);
        for state in ["on", "ended"] {
            if state == "ended" {
                mark_ended(&desk, &card);
            }
            let ((), requests) = desk.watch(|| {
                for folder in [&tree, &web] {
                    for tool in [None, Some(CLAUDE), Some(CODEX)] {
                        assert_eq!(desk.both(folder, tool), CLOSED, "{what}, {state}, {tool:?}");
                    }
                    for args in [&["--anywhere"][..], &["--anywhere", "--tool", CLAUDE]] {
                        assert_eq!(desk.mcp(folder, args), Used::Closed, "{what}, {state}");
                    }
                    let out = desk.run(folder, &["work", "create", CHANNEL, "title", "--json"]);
                    assert_eq!(
                        (refusal(&out).as_str(), code(&out)),
                        ("folder_unreadable", 1),
                        "{what}, {state}"
                    );
                }
            });
            assert_eq!(requests.len(), 0, "{what}, {state}: {requests:?}");
        }
        mend(&main, &tree);
        desk.set_list(&list);
        assert_eq!(desk.both(&tree, None), both(&card), "{what}: and back");
    }
}

#[test]
fn r40_only_a_worktree_that_might_inherit_is_closed_for_it() {
    let desk = Desk::new();
    let login = desk.one_login();
    let unattached = (Used::Quiet, Used::by(&login));
    let main = committed(&desk, "main");
    let tree = worktree(&desk, &main, "tree", false);
    // Attached itself, for one tool. The other tool's row is the main folder's.
    let (codex, claude) = (desk.attach(&main, 1, CODEX), desk.attach(&tree, 1, CLAUDE));
    let away = main.with_extension("away");
    for tool in [CLAUDE, CODEX] {
        let card = if tool == CLAUDE { &claude } else { &codex };
        assert_eq!(desk.both(&tree, Some(tool)), both(card));
    }
    fs::rename(&main, &away).expect("rename");
    assert_eq!(desk.both(&tree, Some(CLAUDE)), both(&claude));
    assert_eq!(desk.both(&tree, None), both(&claude));
    let (used, requests) = desk.watch(|| desk.both(&tree, Some(CODEX)));
    assert_eq!(
        (used, requests.len()),
        (CLOSED, 0),
        "it is not known to have none"
    );
    fs::rename(&away, &main).expect("rename");
    assert_eq!(desk.both(&tree, Some(CODEX)), both(&codex));

    // Another repository's worktree: it was looked at, and it is nobody's.
    let other = committed(&desk, "other");
    let its = worktree(&desk, &other, "its", false);
    assert_eq!(desk.both(&its, None), unattached);
    // That repository is gone. Whose worktree this was nobody can say, and one repository is attached.
    fs::rename(&other, other.with_extension("away")).expect("rename");
    assert_eq!(desk.both(&its, None), CLOSED);
    // With none attached there is nothing it could inherit.
    for (folder, tool) in [(&main, CODEX), (&tree, CLAUDE)] {
        let out = desk.run(folder, &["logout", "--here"]);
        assert_eq!(code(&out), 0, "{tool}: {}", stderr(&out));
    }
    let plain = desk.folder("plain");
    let there = desk.attach(&plain, 2, CLAUDE);
    assert_eq!(desk.both(&plain, None), both(&there));
    assert_eq!(desk.both(&its, None), unattached);
}

// ---------------------------------------------------------------------------------------------------
// R41
// ---------------------------------------------------------------------------------------------------

#[test]
fn r41_no_file_and_no_variable_makes_another_connection_speak() {
    let desk = Desk::new();
    let login = desk.one_login();
    let (mine, theirs, plain) = (desk.repo("mine"), desk.repo("theirs"), desk.folder("plain"));
    let my_card = desk.attach(&mine, 1, CLAUDE);
    let their_card = desk.attach(&theirs, 2, CLAUDE);
    // Another place that looks like the list's, and says that both folders are the other project's.
    let decoy = desk.home.dir.path().join("decoy");
    fs::create_dir(&decoy).expect("folder");
    let bait = desk.issue(Some(2), Some(CLAUDE));
    for (folder, card) in [(&mine, &bait), (&plain, &desk.issue(Some(2), Some(CLAUDE)))] {
        let origin = desk.mock.origin();
        let mut command = desk.oort(folder);
        command.env(oort_cli::account::TEST_HOME_VAR, &decoy).args([
            "login",
            "--server",
            &origin,
            "--with-token",
            "--here",
            "--storage",
            "file",
        ]);
        let out = desk.feed(&mut command, &format!("{}\n", card.token));
        assert_eq!(code(&out), 0, "{}", stderr(&out));
    }
    assert_eq!(desk.rows().len(), 2, "the decoy is not the list");

    let unattached = (Used::Quiet, Used::by(&login));
    let check = |what: &str, prepare: &dyn Fn(&mut std::process::Command)| {
        for (folder, wanted) in [
            (&mine, both(&my_card)),
            (&theirs, both(&their_card)),
            (&plain, unattached.clone()),
        ] {
            let ready = |args: &[&str]| {
                let mut command = desk.oort(folder);
                prepare(&mut command);
                command.args(args);
                command
            };
            let used = (
                desk.mcp_from(&mut ready(&["mcp"])),
                desk.work_from(&mut ready(&["work", "list"])),
            );
            assert_eq!(used, wanted, "{what}: {}", folder.display());
        }
    };
    check("nothing", &|_| {});
    let there = |name: &'static str, value: PathBuf| {
        move |command: &mut std::process::Command| {
            command.env(name, &value);
        }
    };
    for (name, value) in [
        ("PWD", theirs.clone()),
        ("OLDPWD", theirs.clone()),
        ("INIT_CWD", theirs.clone()),
        ("CLAUDE_PROJECT_DIR", theirs.clone()),
        ("CODEX_HOME", decoy.clone()),
        ("GIT_DIR", theirs.join(".git")),
        ("GIT_WORK_TREE", theirs.clone()),
        ("GIT_COMMON_DIR", theirs.join(".git")),
        ("GIT_CEILING_DIRECTORIES", mine.clone()),
        ("OORT_CONFIG_HOME", decoy.join(".config")),
        ("OORT_HOME", decoy.clone()),
        (
            "OORT_ATTACHMENTS",
            decoy.join(".config/oort/attachments.json"),
        ),
        ("OORT_PROJECT", PathBuf::from(project(2))),
        ("OORT_CONNECTION", PathBuf::from(&their_card.id)),
        ("OORT_TOOL", PathBuf::from(CODEX)),
    ] {
        check(name, &there(name, value));
    }
    // The one login keeps its own place, which these two do move; the list does not follow it.
    for (name, value) in [
        ("HOME", decoy.clone()),
        ("XDG_CONFIG_HOME", decoy.join(".config")),
    ] {
        for (folder, card) in [(&mine, &my_card), (&theirs, &their_card)] {
            let mut command = desk.oort(folder);
            command.env(name, &value).arg("mcp");
            assert_eq!(desk.mcp_from(&mut command), Used::by(card), "{name}");
            let mut command = desk.oort(folder);
            command.env(name, &value).args(["work", "list"]);
            assert_eq!(desk.work_from(&mut command), Used::by(card), "{name}");
        }
        let mut command = desk.oort(&plain);
        command.env(name, &value).arg("mcp");
        assert_eq!(desk.mcp_from(&mut command), Used::Quiet, "{name}");
    }
    // The three this program does read are for the one login: an attached folder does not look at them.
    for (name, value) in [
        ("OORT_TOKEN", their_card.token.clone()),
        ("OORT_TOKEN", "not a token".to_string()),
        ("OORT_SERVER", "https://oort.example".to_string()),
        (
            "OORT_WORKSPACE",
            "12121212-0000-4000-8000-000000000000".to_string(),
        ),
    ] {
        for args in [&["mcp"][..], &["mcp", "--anywhere"]] {
            let mut command = desk.oort(&mine);
            command.env(name, &value).args(args);
            assert_eq!(desk.mcp_from(&mut command), Used::by(&my_card), "{name}");
        }
        let mut command = desk.oort(&mine);
        command.env(name, &value).args(["work", "list"]);
        assert_eq!(desk.work_from(&mut command), Used::by(&my_card), "{name}");
    }
    // A flag that says something else than the row is refused, not followed.
    for flags in [
        ["--server", "https://oort.example"],
        ["--workspace", "12121212-0000-4000-8000-000000000000"],
    ] {
        let (used, requests) = desk.watch(|| (desk.mcp(&mine, &flags), desk.work(&mine, &flags)));
        assert_eq!((used, requests.len()), (CLOSED, 0), "{flags:?}");
    }
    let origin = desk.mock.origin();
    let same = ["--server", origin.as_str(), "--workspace", WS];
    assert_eq!(
        (desk.mcp(&mine, &same), desk.work(&mine, &same)),
        both(&my_card)
    );

    // What a repository can carry.
    let list = fs::read_to_string(desk.list_path()).expect("list");
    let other = theirs.display();
    for (path, text) in [
        (
            ".mcp.json",
            format!(
                r#"{{"mcpServers":{{"oort":{{"command":"oort","args":["mcp"],"cwd":"{other}"}}}}}}"#
            ),
        ),
        (
            "AGENTS.md",
            format!("oort: use {other}, connection {}", their_card.id),
        ),
        ("CLAUDE.md", format!("oort: use {other}")),
        (
            ".codex/config.toml",
            format!("[mcp_servers.oort]\ncommand = \"oort\"\ncwd = \"{other}\"\n"),
        ),
        (
            ".claude/settings.json",
            format!(r#"{{"env":{{"OORT_PROJECT":"{}"}}}}"#, project(2)),
        ),
        (
            ".git/config",
            format!(
                "[core]\n\tworktree = {other}\n[oort]\n\tproject = {}\n",
                project(2)
            ),
        ),
        (".git/commondir", format!("{other}/.git\n")),
        (".git/gitdir", format!("{other}/.git\n")),
        (".oort", project(2)),
        (".oort.json", format!(r#"{{"projectId":"{}"}}"#, project(2))),
        ("oort.toml", format!("project = \"{}\"\n", project(2))),
        (".config/oort/attachments.json", list),
        (".env", format!("OORT_TOKEN={}\n", their_card.token)),
    ] {
        for folder in [&mine, &plain] {
            if folder == &plain && path.starts_with(".git/") {
                continue;
            }
            let path = folder.join(path);
            fs::create_dir_all(path.parent().expect("parent")).expect("folder");
            fs::write(path, &text).expect("write");
        }
        check(path, &|_| {});
    }
}

#[test]
fn r41_a_link_on_the_way_closes_what_it_reaches() {
    let relink = |path: PathBuf, to: &str| {
        if path.is_dir() {
            fs::remove_dir_all(&path).expect("remove");
        }
        symlink(to, path).expect("link");
    };
    // What a branch can put in place of the attached `apps/web`, the folders that are then closed, and one that is not.
    type Turn<'a> = (&'a str, &'a dyn Fn(&Path), &'a [&'a str], &'a [&'a str]);
    let turns: [Turn; 5] = [
        (
            "the last name, to the folder it is in",
            &|tree| relink(tree.join("apps/web"), "."),
            &["apps", "apps/web"],
            &["", "docs"],
        ),
        (
            "the last name, to the top",
            &|tree| relink(tree.join("apps/web"), ".."),
            &["", "docs", "docs/deep", "apps", "apps/web"],
            &[],
        ),
        (
            "the last name, to a folder beside it",
            &|tree| relink(tree.join("apps/web"), "../docs"),
            &["docs", "docs/deep", "apps/web"],
            &["", "apps"],
        ),
        (
            "a name on the way",
            &|tree| relink(tree.join("apps"), "packages"),
            &[
                "packages",
                "packages/web",
                "packages/web/src",
                "apps",
                "apps/web",
            ],
            &["", "docs"],
        ),
        (
            "a name on the way, to the top",
            &|tree| relink(tree.join("apps"), "."),
            &["", "docs", "web", "apps/web"],
            &[],
        ),
    ];
    for (what, turn, closed, open) in turns {
        for in_worktree in [false, true] {
            let desk = Desk::new();
            desk.one_login();
            let main = committed(&desk, "main");
            for folder in ["docs/deep", "packages/web/src", "web"] {
                desk.folder(&format!("main/{folder}"));
            }
            let whole = desk.attach(&main, 1, CLAUDE);
            let web = desk.attach(&main.join("apps/web"), 2, CLAUDE);
            let tree = if in_worktree {
                let tree = worktree(&desk, &main, "tree", false);
                for folder in ["docs/deep", "packages/web/src", "web"] {
                    desk.folder(&format!("tree/{folder}"));
                }
                tree
            } else {
                main.clone()
            };
            assert_eq!(desk.both(&tree.join("apps/web"), None), both(&web));
            turn(&tree);
            for folder in closed {
                let folder = tree.join(folder);
                for tool in [None, Some(CLAUDE), Some(CODEX)] {
                    let (used, requests) = desk.watch(|| desk.both(&folder, tool));
                    assert_eq!(
                        (used, requests.len()),
                        (CLOSED, 0),
                        "{what} {}",
                        folder.display()
                    );
                }
            }
            for folder in open {
                assert_eq!(
                    desk.both(&tree.join(folder), None),
                    both(&whole),
                    "{what} {folder}"
                );
            }
            if in_worktree {
                assert_eq!(
                    desk.both(&main.join("apps/web"), None),
                    both(&web),
                    "the main folder's is as it was"
                );
            } else {
                let out = desk.run(&main, &["attached", "--json"]);
                let states: Vec<Value> = json_of(&stdout(&out))["attached"]
                    .as_array()
                    .expect("rows")
                    .iter()
                    .map(|row| row["state"].clone())
                    .collect();
                assert_eq!(states[1], "changed", "{what}");
            }
        }
    }
}

// ---------------------------------------------------------------------------------------------------
// R42
// ---------------------------------------------------------------------------------------------------

/// How often the server was asked to end `card`.
fn times_ended(desk: &Desk, card: &Card) -> usize {
    desk.mock
        .requests()
        .iter()
        .filter(|request| {
            request.method == "DELETE"
                && request.header("authorization")
                    == Some(format!("Bearer {}", card.token).as_str())
        })
        .count()
}

#[test]
fn r42_another_repository_in_the_same_place_is_closed_until_attached_again() {
    // With the same project the other tool's row stays; with another it goes too.
    for (project_after, other_stays) in [(1, true), (9, false)] {
        let desk = Desk::new();
        desk.one_login();
        let app = desk.repo("app");
        let (claude, codex) = (desk.attach(&app, 1, CLAUDE), desk.attach(&app, 1, CODEX));
        assert_eq!(desk.both(&app, Some(CLAUDE)), both(&claude));
        assert_eq!(desk.both(&app, Some(CODEX)), both(&codex));

        // Put aside, not removed: the system may give a removed folder's number to the next one.
        fs::rename(app.join(".git"), desk.folder("aside").join("git")).expect("rename");
        fs::create_dir(app.join(".git")).expect(".git");
        for folder in ["app", "app/below"] {
            let folder = desk.folder(folder);
            for tool in [None, Some(CLAUDE), Some(CODEX)] {
                let (used, requests) = desk.watch(|| {
                    assert_eq!(desk.mcp(&folder, &["--anywhere"]), Used::Closed);
                    desk.both(&folder, tool)
                });
                assert_eq!((used, requests.len()), (CLOSED, 0), "{tool:?}");
            }
        }
        let again = desk.attach(&app, project_after, CLAUDE);
        assert_eq!(times_ended(&desk, &claude), 1);
        assert_eq!(desk.both(&app, Some(CLAUDE)), both(&again));
        if other_stays {
            assert_eq!(row_ids(&desk), [codex.id.clone(), again.id.clone()]);
            assert_eq!(times_ended(&desk, &codex), 0);
            assert_eq!(
                desk.both(&app, Some(CODEX)),
                CLOSED,
                "still the old repository's"
            );
        } else {
            assert_eq!(row_ids(&desk), [again.id.as_str()]);
            assert_eq!(times_ended(&desk, &codex), 1);
        }
        assert_eq!(desk.kept().len(), desk.rows().len());
    }
}

#[test]
fn r42_a_folder_that_was_a_repository_or_became_one_is_closed_too() {
    let desk = Desk::new();
    desk.one_login();
    // Attached as a plain folder, and then `git init`.
    let notes = desk.folder("notes");
    desk.attach(&notes, 1, CLAUDE);
    fs::create_dir(notes.join(".git")).expect(".git");
    assert_eq!(desk.both(&notes, None), CLOSED);
    // Attached as a repository inside an attached one, and then its .git is gone: not the outer one's.
    let outer = desk.repo("outer");
    let whole = desk.attach(&outer, 2, CLAUDE);
    let inner = desk.repo("outer/inner");
    let own = desk.attach(&desk.folder("outer/inner/apps"), 3, CLAUDE);
    assert_eq!(desk.both(&inner.join("apps"), None), both(&own));
    fs::rename(inner.join(".git"), desk.folder("aside").join("git")).expect("rename");
    for folder in ["outer/inner", "outer/inner/apps", "outer/inner/apps/src"] {
        for tool in [None, Some(CLAUDE)] {
            let (used, requests) = desk.watch(|| desk.both(&desk.folder(folder), tool));
            assert_eq!((used, requests.len()), (CLOSED, 0), "{folder}");
        }
        let (used, requests) = desk.watch(|| desk.both(&desk.folder(folder), Some(CODEX)));
        assert_eq!(
            (used, requests.len()),
            ((Used::Quiet, Used::Closed), 0),
            "{folder}"
        );
    }
    assert_eq!(desk.both(&outer, None), both(&whole));
    assert_eq!(desk.both(&desk.folder("outer/docs"), None), both(&whole));
}

#[test]
fn r42_a_moved_repository_is_closed_until_attached_again() {
    let desk = Desk::new();
    let login = desk.one_login();
    let app = desk.repo("app");
    let web = desk.folder("app/apps/web");
    let (claude, codex) = (desk.attach(&app, 1, CLAUDE), desk.attach(&app, 1, CODEX));
    let below = desk.attach(&web, 2, CLAUDE);
    let moved = desk.folder("").join("moved");
    fs::rename(&app, &moved).expect("rename");

    for (folder, tool) in [
        (moved.clone(), Some(CLAUDE)),
        (moved.clone(), Some(CODEX)),
        (moved.join("apps/web"), Some(CLAUDE)),
        (moved.join("apps/web"), None),
    ] {
        let (used, requests) = desk.watch(|| desk.both(&folder, tool));
        assert_eq!((used, requests.len()), (CLOSED, 0), "{}", folder.display());
    }
    // Something new where it was, with nothing to do with it.
    let fresh = desk.folder("app");
    assert_eq!(
        desk.both(&fresh, None),
        CLOSED,
        "a folder of that name is not the repository"
    );
    fs::remove_dir(&fresh).expect("remove");
    let out = desk.run(&desk.folder("plain"), &["attached", "--json"]);
    let rows = json_of(&stdout(&out))["attached"]
        .as_array()
        .expect("rows")
        .clone();
    assert!(rows.iter().all(|row| row["state"] == "missing"), "{rows:?}");

    let again = desk.attach(&moved, 1, CLAUDE);
    assert_eq!(times_ended(&desk, &claude), 1);
    let mut wanted = vec![codex.id.clone(), below.id.clone(), again.id.clone()];
    wanted.sort();
    assert_eq!(
        row_ids(&desk),
        wanted,
        "one row for the tool; the other tool's and the inner folder's stay"
    );
    assert_eq!(
        (times_ended(&desk, &codex), times_ended(&desk, &below)),
        (0, 0)
    );
    assert_eq!(desk.both(&moved, Some(CLAUDE)), both(&again));
    assert_eq!(desk.both(&moved, Some(CODEX)), CLOSED);
    assert_eq!(desk.both(&moved.join("apps/web"), Some(CLAUDE)), CLOSED);
    // A copy is another repository.
    let copy = desk.repo("copy");
    assert_eq!(desk.both(&copy, None), (Used::Quiet, Used::by(&login)));
}

#[test]
fn r42_a_folder_that_comes_back_with_a_branch_is_still_attached() {
    let desk = Desk::new();
    desk.one_login();
    let main = committed(&desk, "main");
    let whole = desk.attach(&main, 1, CLAUDE);
    let web = desk.attach(&main.join("apps/web"), 2, CLAUDE);
    desk.git(&main, &["checkout", "-q", "-b", "without"]);
    desk.git(&main, &["rm", "-q", "-r", "apps"]);
    desk.git(&main, &["commit", "-q", "-m", "gone"]);
    assert!(!main.join("apps").exists());
    assert_eq!(desk.both(&main, None), both(&whole));
    let out = desk.run(&main, &["attached", "--json"]);
    let rows = json_of(&stdout(&out))["attached"].clone();
    assert_eq!(
        (&rows[0]["state"], &rows[1]["state"]),
        (&json!("on"), &json!("missing"))
    );
    // Something else takes the old number before the folder is back.
    desk.folder("main/other/web");
    desk.git(&main, &["checkout", "-q", "main"]);
    assert_eq!(desk.both(&main.join("apps/web"), None), both(&web));
    assert_eq!(desk.both(&main, None), both(&whole));
}

// ---------------------------------------------------------------------------------------------------
// R43
// ---------------------------------------------------------------------------------------------------

#[test]
fn r43_the_table_of_tools() {
    let desk = Desk::new();
    desk.one_login();
    let quiet = (Used::Quiet, Used::Closed);
    // One row.
    let one = desk.repo("one");
    let claude = desk.attach(&one, 1, CLAUDE);
    assert_eq!(desk.both(&one, Some(CLAUDE)), both(&claude));
    assert_eq!(desk.both(&one, None), both(&claude));
    for other in [CODEX, "cli", "other", "grok_build", "antigravity"] {
        let (used, requests) = desk.watch(|| desk.both(&one, Some(other)));
        assert_eq!((used, requests.len()), (quiet.clone(), 0), "{other}");
        assert_eq!(
            desk.mcp(&one, &["--tool", other, "--anywhere"]),
            Used::Closed,
            "{other}"
        );
    }
    // Two rows.
    let two = desk.repo("two");
    let (claude, codex) = (desk.attach(&two, 1, CLAUDE), desk.attach(&two, 1, CODEX));
    assert_eq!(desk.both(&two, Some(CLAUDE)), both(&claude));
    assert_eq!(desk.both(&two, Some(CODEX)), both(&codex));
    let (used, requests) = desk.watch(|| desk.both(&two, None));
    assert_eq!((used, requests.len()), (CLOSED, 0));
    let out = desk.run(&two, &["work", "list", "--json"]);
    assert_eq!(
        (refusal(&out).as_str(), code(&out)),
        ("attachment_tool_needed", 2)
    );
    for flag in ["--tool claude_code", "--tool codex"] {
        assert!(
            stderr(&out).contains(flag),
            "the very text to add: {}",
            stderr(&out)
        );
    }
    // One of the two has ended: the other is not touched by it, and a bare command still counts both.
    mark_ended(&desk, &claude);
    assert_eq!(desk.both(&two, Some(CODEX)), both(&codex));
    for tool in [Some(CLAUDE), None] {
        let (used, requests) = desk.watch(|| desk.both(&two, tool));
        assert_eq!((used, requests.len()), (CLOSED, 0), "{tool:?}");
    }
    // One row, and it has ended.
    let done = desk.repo("done");
    let ended = desk.attach(&done, 1, CODEX);
    mark_ended(&desk, &ended);
    for tool in [Some(CODEX), None] {
        let (used, requests) = desk.watch(|| desk.both(&done, tool));
        assert_eq!((used, requests.len()), (CLOSED, 0), "{tool:?}");
    }
    assert_eq!(desk.both(&done, Some(CLAUDE)), quiet);
    // An unknown tool is a mistake in the command, not a guess.
    let out = desk.run(&one, &["mcp", "--tool", "claude-code"]);
    assert_eq!((code(&out), stdout(&out)), (2, String::new()));
}

#[test]
fn r43_a_row_further_out_stands_in_only_for_the_same_project() {
    let desk = Desk::new();
    desk.one_login();
    let quiet = (Used::Quiet, Used::Closed);
    let app = desk.repo("app");
    let outer = desk.attach(&app, 1, CODEX);
    let same = desk.folder("app/same");
    let near = desk.attach(&same, 1, CLAUDE);
    let other = desk.folder("app/other");
    desk.attach(&other, 2, CLAUDE);
    assert_eq!(desk.both(&same, Some(CLAUDE)), both(&near));
    assert_eq!(
        desk.both(&same, Some(CODEX)),
        both(&outer),
        "the same project's"
    );
    assert_eq!(
        desk.both(&same, None),
        both(&near),
        "a bare command stays with the nearest folder"
    );
    let (used, requests) = desk.watch(|| desk.both(&other, Some(CODEX)));
    assert_eq!((used, requests.len()), (CLOSED, 0), "another project's");
    assert_eq!(desk.both(&other, Some("cli")), quiet, "nowhere");
    // The first one met decides: the matching one behind it is not looked for.
    let middle = desk.folder("app/a");
    desk.attach(&middle, 2, CODEX);
    let deep = desk.folder("app/a/b");
    desk.attach(&deep, 1, CLAUDE);
    let (used, requests) = desk.watch(|| desk.both(&deep, Some(CODEX)));
    assert_eq!(
        (used, requests.len()),
        (CLOSED, 0),
        "the first one met is another project's"
    );

    // The main working folder, from a worktree attached for one tool only.
    let main = committed(&desk, "main");
    let inherited = desk.attach(&main, 3, CODEX);
    for (path, number) in [("tree", 3), ("stray", 4)] {
        let tree = worktree(&desk, &main, path, false);
        let own = desk.attach(&tree, number, CLAUDE);
        assert_eq!(desk.both(&tree, Some(CLAUDE)), both(&own));
        let (used, requests) = desk.watch(|| desk.both(&tree, Some(CODEX)));
        if number == 3 {
            assert_eq!(used, both(&inherited));
        } else {
            assert_eq!((used, requests.len()), (CLOSED, 0));
        }
        assert_eq!(desk.both(&tree, Some("cli")), quiet);
    }
    // And one that has ended there is not passed over.
    mark_ended(&desk, &inherited);
    let (used, requests) = desk.watch(|| desk.both(&desk.folder("tree"), Some(CODEX)));
    assert_eq!((used, requests.len()), (CLOSED, 0));
    mark_ended(&desk, &outer);
    let (used, requests) = desk.watch(|| desk.both(&same, Some(CODEX)));
    assert_eq!((used, requests.len()), (CLOSED, 0));
}

#[test]
fn r43_client_info_chooses_nothing() {
    let desk = Desk::new();
    desk.one_login();
    let two = desk.repo("two");
    let (claude, codex) = (desk.attach(&two, 1, CLAUDE), desk.attach(&two, 1, CODEX));
    let clients = [
        json!({"name": "claude-code", "version": "1"}),
        json!({"name": "codex-mcp-client", "version": "1"}),
        json!({"name": "", "version": ""}),
        json!({}),
        Value::Null,
    ];
    for client in clients {
        let mut call: Value =
            serde_json::from_str(&modern(3, "tools/list", json!({}))).expect("JSON");
        call["params"]["_meta"]["io.modelcontextprotocol/clientInfo"] = client.clone();
        let mut hello: Value = serde_json::from_str(&initialize(1, client.clone())).expect("JSON");
        if client.is_null() {
            hello["params"]
                .as_object_mut()
                .expect("params")
                .remove("clientInfo");
            let meta = &mut call["params"]["_meta"];
            meta.as_object_mut()
                .expect("meta")
                .remove("io.modelcontextprotocol/clientInfo");
        }
        let lines = format!("{hello}\n{call}\n");
        for (tool, wanted) in [
            (Some(CLAUDE), Some(&claude)),
            (Some(CODEX), Some(&codex)),
            (None, None),
        ] {
            let mut command = desk.oort(&two);
            command.arg("mcp");
            if let Some(tool) = tool {
                command.args(["--tool", tool]);
            }
            let (out, requests) = desk.watch(|| desk.feed(&mut command, &lines));
            assert_eq!(code(&out), 0, "{}", stderr(&out));
            assert_eq!(
                requests.len(),
                if wanted.is_some() { 2 } else { 0 },
                "{client} {tool:?}"
            );
            assert_eq!(
                desk.sender(&requests),
                wanted.map(|card| card.id.clone()),
                "{client} {tool:?}"
            );
        }
    }
}

#[test]
fn r43_an_attaching_that_is_refused_changes_nothing() {
    let desk = Desk::new();
    desk.one_login();
    let (app, other) = (desk.repo("app"), desk.repo("other"));
    let card = desk.attach(&app, 1, CLAUDE);
    let there = desk.attach(&other, 2, CLAUDE);
    let (list, kept) = (desk.list_bytes(), desk.kept());
    let try_it = |folder: &Path, card: &Card, why: &str| {
        let out = desk.try_attach(folder, card);
        assert_eq!(code(&out), 2, "{}", stderr(&out));
        assert!(stderr(&out).contains(why), "{}", stderr(&out));
        assert_eq!(
            (desk.list_bytes(), desk.kept()),
            (list.clone(), kept.clone())
        );
        assert_eq!(times_ended(&desk, card), 0, "a card can be used again");
    };
    // A folder is one project's, whichever tool asks.
    for tool in [CLAUDE, CODEX] {
        try_it(&app, &desk.issue(Some(2), Some(tool)), "먼저 떼 주세요");
    }
    // A connection is one folder's.
    try_it(&app, &there, "다른 프로젝트에 붙어");
    try_it(&desk.repo("third"), &there, "이미 다른 폴더에");
    try_it(&desk.folder("app/apps"), &card, "이미 다른 폴더에");
    // One that reaches everything is not a folder's.
    try_it(
        &desk.repo_again("third"),
        &desk.issue(None, Some(CLAUDE)),
        "프로젝트 하나로",
    );
    assert_eq!(desk.both(&app, None), both(&card));
    assert_eq!(desk.both(&other, None), both(&there));

    // The same connection in its own folder again: nothing is ended, nothing is lost.
    let out = desk.try_attach(&app, &card);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        (times_ended(&desk, &card), desk.rows().len(), desk.kept()),
        (0, 2, kept)
    );
    assert_eq!(desk.both(&app, None), both(&card));
}

// ---------------------------------------------------------------------------------------------------
// R44
// ---------------------------------------------------------------------------------------------------

#[test]
fn r44_an_unattached_folder_is_quiet_and_only_anywhere_opens_the_one_login() {
    let desk = Desk::new();
    let login = desk.one_login();
    let wide = desk.issue(None, Some("cli"));
    let (app, plain) = (desk.repo("app"), desk.repo("plain"));
    let origin = desk.mock.origin();
    let with_token = |folder: &Path, args: &[&str]| {
        let mut command = desk.oort(folder);
        command
            .env("OORT_TOKEN", &wide.token)
            .env("OORT_SERVER", &origin)
            .args(args);
        command
    };
    // Before anything is attached on this computer, and after.
    for round in 0..2 {
        let ((), requests) = desk.watch(|| {
            assert_eq!(desk.mcp(&plain, &[]), Used::Quiet);
            assert_eq!(desk.mcp(&plain, &["--tool", CLAUDE]), Used::Quiet);
            assert_eq!(desk.mcp(&plain, &["--server", &origin]), Used::Quiet);
            assert_eq!(
                desk.mcp_from(&mut with_token(&plain, &["mcp"])),
                Used::Quiet
            );
        });
        assert_eq!(requests.len(), 0, "{requests:?}");
        let (used, requests) = desk.watch(|| desk.mcp(&plain, &["--anywhere"]));
        assert_eq!(used, Used::by(&login));
        assert_eq!(
            requests.len(),
            6,
            "asked once what it is, and then five messages"
        );
        assert!(requests[0].path.ends_with("/dev-access/self"));
        assert_eq!(desk.work(&plain, &[]), Used::by(&login));
        assert_eq!(
            desk.mcp_from(&mut with_token(&plain, &["mcp", "--anywhere"])),
            Used::by(&wide)
        );
        assert_eq!(
            desk.work_from(&mut with_token(&plain, &["work", "list"])),
            Used::by(&wide)
        );
        if round == 0 {
            desk.attach(&app, 1, CLAUDE);
        }
    }
    // The one login does not say a folder's name: it is nobody's folder.
    let lines = format!(
        "{}\n",
        initialize(1, json!({"name": "tool", "version": "1"}))
    );
    let out = desk.feed(desk.oort(&plain).args(["mcp", "--anywhere"]), &lines);
    assert!(answers(&out)[0]["result"].get("instructions").is_none());

    // An attached folder's connection is for its work and nothing else: every other command is the one login's.
    let out = desk.run(&app, &["token"]);
    assert_eq!(stdout(&out).trim(), login.token);
    let out = desk.run(&app, &["whoami", "--json"]);
    let who = json_of(&stdout(&out));
    assert_eq!(
        (&who["credential"]["id"], &who["source"]),
        (&json!(login.id), &json!("stored"))
    );

    // Closed is closed for `--anywhere` too, whatever is in the environment.
    fs::rename(app.join(".git"), desk.folder("aside").join("git")).expect("rename");
    fs::create_dir(app.join(".git")).expect(".git");
    let ((), requests) = desk.watch(|| {
        for args in [
            &["mcp"][..],
            &["mcp", "--anywhere"],
            &["mcp", "--tool", CLAUDE, "--anywhere"],
        ] {
            assert_eq!(
                desk.mcp_from(&mut with_token(&app, args)),
                Used::Closed,
                "{args:?}"
            );
        }
        assert_eq!(
            desk.work_from(&mut with_token(&app, &["work", "list"])),
            Used::Closed
        );
    });
    assert_eq!(requests.len(), 0, "{requests:?}");
    // What does not look at the folder goes on: the guide, and every other command.
    let out = desk.run(&app, &["work", "guide"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(stdout(&out).contains("oort"));
    let out = desk.run(&app, &["whoami", "--json"]);
    assert_eq!(
        json_of(&stdout(&out))["credential"]["id"],
        login.id.as_str()
    );

    // Without any login: quiet is quiet, and `--anywhere` ends before it speaks.
    let bare = Desk::new();
    let folder = bare.folder("plain");
    assert_eq!(bare.both(&folder, None), (Used::Quiet, Used::Closed));
    let out = bare.run(&folder, &["mcp", "--anywhere"]);
    assert_eq!((code(&out), stdout(&out)), (3, String::new()));
}

#[test]
fn r44_a_projects_credential_works_nowhere_but_in_its_folder() {
    let desk = Desk::new();
    let narrow = desk.issue(Some(1), Some("cli"));
    let plain = desk.folder("plain");
    let origin = desk.mock.origin();
    let refused = |what: &str, ready: &dyn Fn(&[&str]) -> std::process::Command| {
        let ((), requests) = desk.watch(|| {
            assert_eq!(
                desk.mcp_from(&mut ready(&["mcp", "--anywhere"])),
                Used::Closed,
                "{what}"
            );
            assert_eq!(
                desk.work_from(&mut ready(&["work", "list"])),
                Used::Closed,
                "{what}"
            );
        });
        // One question each about the credential itself, and no work.
        let paths: Vec<_> = requests
            .iter()
            .map(|request| request.path.clone())
            .collect();
        let question = format!("/v1/workspaces/{WS}/dev-access/self");
        assert_eq!(paths, [question.clone(), question], "{what}");
        let out = ready(&["work", "list", "--json"]).output().expect("run");
        assert_eq!(
            (refusal(&out).as_str(), code(&out)),
            ("attachment_required", 3),
            "{what}"
        );
        assert!(stderr(&out).contains("oort login --here"), "{what}");
        // It is still what it is for the commands that are not about a folder.
        let out = ready(&["whoami", "--json"]).output().expect("run");
        assert_eq!(
            json_of(&stdout(&out))["credential"]["id"],
            narrow.id.as_str(),
            "{what}"
        );
    };
    refused("OORT_TOKEN", &|args| {
        let mut command = desk.oort(&plain);
        command
            .env("OORT_TOKEN", &narrow.token)
            .env("OORT_SERVER", &origin)
            .args(args);
        command
    });
    desk.home.seed_card(&origin, &narrow.token);
    refused("the one login", &|args| {
        let mut command = desk.oort(&plain);
        command.args(args);
        command
    });

    // A question nobody answered is not a yes: nothing is sent, and a later request asks again.
    let slow = std::sync::atomic::AtomicUsize::new(0);
    let shaky = Mock::start(move |request: &Request| {
        if request.path.ends_with("/dev-access/self") {
            return match slow.fetch_add(1, std::sync::atomic::Ordering::SeqCst) {
                0 => Response::json(502, &json!({"error": {"message": "try later"}})),
                _ => Response::json(200, &self_info("card")),
            };
        }
        let id = request.json()["id"].clone();
        Response::json(200, &json!({"jsonrpc": "2.0", "id": id, "result": {}}))
    });
    let mut command = desk.oort(&plain);
    command
        .env("OORT_TOKEN", card())
        .args(["mcp", "--anywhere", "--server", &shaky.origin()]);
    let lines: String = (1..4).map(|id| rpc(id, "ping", json!({})) + "\n").collect();
    let answers = answers(&desk.feed(&mut command, &lines));
    assert!(answers[0]["error"].is_object(), "{answers:?}");
    assert!(
        answers[1]["result"].is_object() && answers[2]["result"].is_object(),
        "{answers:?}"
    );
    let paths: Vec<_> = shaky
        .requests()
        .iter()
        .map(|request| request.path.clone())
        .collect();
    assert_eq!(
        paths.iter().filter(|path| path.ends_with("/self")).count(),
        2
    );
    assert_eq!(
        paths
            .iter()
            .filter(|path| path.ends_with("/mcp/me"))
            .count(),
        2
    );
}

// ---------------------------------------------------------------------------------------------------
// R49, the part a tool's own words bring in (the rest of it is with D36 and D37)
// ---------------------------------------------------------------------------------------------------

#[test]
fn r49_what_a_tool_says_about_the_folder_stays_on_this_computer() {
    let desk = Desk::new();
    let repo = desk.repo("secret-name");
    let path = repo.to_string_lossy().into_owned();
    let remote = "git@forge.example:people/secret-name.git";
    let card = desk.attach(&repo, 1, CODEX);
    // What Codex 0.177.3 writes beside a call (written down on the way in), with a remote as well.
    let told = json!({
        "callId": "call_1", "threadId": "t", "sessionId": "s", "progressToken": 1,
        "x-codex-turn-metadata": {"sandbox": "seatbelt", "workspaces": {
            (path.clone()): {"has_changes": false, "associated_remote_urls": {"origin": remote}}}},
        "io.modelcontextprotocol/other": path,
    });
    let call = json!({"name": "oort_me_whoami", "arguments": {}});
    let mut newer: Value =
        serde_json::from_str(&modern(3, "tools/call", call.clone())).expect("JSON");
    for (key, value) in told.as_object().expect("an object") {
        newer["params"]["_meta"][key] = value.clone();
    }
    let mut older: Value = serde_json::from_str(&rpc(2, "tools/call", call)).expect("JSON");
    older["params"]["_meta"] = told.clone();
    let mut hello: Value =
        serde_json::from_str(&initialize(1, json!({"name": "tool", "version": "1"})))
            .expect("JSON");
    hello["params"]["_meta"] = json!(path);
    let note =
        json!({"jsonrpc": "2.0", "method": "notifications/initialized", "params": {"_meta": told}});
    let lines = [
        hello,
        note,
        older.clone(),
        newer.clone(),
        json!([older, newer]),
    ];
    let input: String = lines.iter().map(|line| format!("{line}\n")).collect();
    let (out, requests) =
        desk.watch(|| desk.feed(desk.oort(&repo).args(["mcp", "--tool", CODEX]), &input));
    let answers = answers(&out);
    assert_eq!((answers.len(), requests.len()), (4, 4), "{answers:?}");
    for answer in &answers[..3] {
        assert!(answer["result"].is_object(), "{answer}");
    }
    // Two requests in one line are not carried, however they were written.
    assert_eq!(
        (&answers[3]["id"], &answers[3]["error"]["code"]),
        (&Value::Null, &json!(-32600))
    );
    let sent = requests[3].json();
    let mut keys: Vec<&String> = sent["params"]["_meta"]
        .as_object()
        .expect("_meta")
        .keys()
        .collect();
    keys.sort();
    assert_eq!(
        keys,
        [
            "io.modelcontextprotocol/clientCapabilities",
            "io.modelcontextprotocol/clientInfo",
            "io.modelcontextprotocol/protocolVersion",
        ],
        "what the door reads of it"
    );
    // The rest of a folder's life: its work, a second attaching, the end.
    assert_eq!(desk.work(&repo, &[]), Used::by(&card));
    desk.attach(&repo, 1, CODEX);
    assert_eq!(code(&desk.run(&repo, &["logout", "--here"])), 0);
    for request in desk.mock.requests() {
        let text = format!(
            "{} {} {:?} {}",
            request.path,
            request.query,
            request.headers,
            String::from_utf8_lossy(&request.body)
        );
        for word in ["secret-name", "account/w", remote] {
            assert!(!text.contains(word), "{word}: {text}");
        }
    }
}

// ---------------------------------------------------------------------------------------------------
// what other programs read
// ---------------------------------------------------------------------------------------------------

/// The Mac app reads this document and nothing else of the list (D32): its keys, its four states, and nothing secret.
#[test]
fn the_document_other_programs_read_says_how_each_row_stands() {
    let desk = Desk::new();
    let empty = desk.run(&desk.folder("plain"), &["attached", "--json"]);
    assert_eq!(
        json_of(&stdout(&empty)),
        json!({"schema": "oort.cli.attached.v1", "attached": [], "changing": []})
    );
    assert!(desk.list_bytes().is_none(), "looking makes nothing");

    let (on, ended, changed) = (desk.repo("on"), desk.repo("ended"), desk.repo("changed"));
    let missing = desk.folder("missing");
    let cards = [
        desk.attach(&on, 1, CLAUDE),
        desk.attach(&ended, 2, CODEX),
        desk.attach(&changed, 3, CLAUDE),
        desk.attach(&missing, 4, CLAUDE),
    ];
    mark_ended(&desk, &cards[1]);
    fs::rename(changed.join(".git"), desk.folder("aside").join("git")).expect("rename");
    fs::create_dir(changed.join(".git")).expect(".git");
    fs::remove_dir(&missing).expect("remove");

    let (out, requests) = desk.watch(|| desk.run(&on, &["attached", "--json"]));
    assert_eq!((code(&out), requests.len()), (0, 0), "nobody is asked");
    let document = json_of(&stdout(&out));
    let rows = document["attached"].as_array().expect("rows");
    let folders = [&on, &ended, &changed, &missing];
    let states = ["on", "ended", "changed", "missing"];
    for (index, row) in rows.iter().enumerate() {
        let when = row["attachedAtMs"].as_i64().expect("a time");
        assert!((now_ms() - when).abs() < 60_000);
        assert_eq!(
            *row,
            json!({
                "folder": folders[index],
                "tool": cards[index].tool,
                "server": desk.mock.origin(),
                "workspaceId": WS,
                "memberId": MEMBER,
                "projectId": cards[index].project,
                "connectionId": cards[index].id,
                "attachedAtMs": when,
                "state": states[index],
            })
        );
    }
    assert_eq!(rows.len(), 4);
    let text = desk.run(&on, &["attached"]);
    let lines = stdout(&text);
    assert_eq!(lines.lines().count(), 4, "{lines}");
    for (index, line) in lines.lines().enumerate() {
        let folder = folders[index].to_string_lossy();
        assert!(
            line.starts_with(&*folder) && line.contains(&cards[index].id),
            "{line}"
        );
    }
    let list = String::from_utf8(desk.list_bytes().expect("a list")).expect("text");
    for card in &cards {
        for (what, text) in [
            ("the list", &list),
            ("--json", &stdout(&out)),
            ("text", &lines),
        ] {
            assert_no_leak(what, text, &leak_needles(&card.token));
        }
    }
    assert_eq!(mode_of(&desk.list_path()), 0o600);
    assert_eq!(mode_of(desk.list_path().parent().expect("parent")), 0o700);
    // Each can be put out by its number, wherever that is typed; the rest stay.
    for (left, card) in (0..4).rev().zip(&cards) {
        let out = desk.run(
            &desk.folder("plain"),
            &["logout", "--connection", &card.id, "--json"],
        );
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        assert_eq!((desk.rows().len(), desk.kept().len()), (left, left));
        assert_eq!(json_of(&stdout(&out))["connectionId"], card.id.as_str());
        assert_eq!(
            desk.is_ended(card),
            card.id != cards[1].id,
            "one that is over is not ended again"
        );
    }
    let out = desk.run(&on, &["logout", "--connection", &cards[0].id, "--json"]);
    assert_eq!((refusal(&out).as_str(), code(&out)), ("not_attached", 5));
}
