//! The `oort` binary, spawned as a person's shell would, against recording mock servers.
//!
//! Rows of ADR-0216's red-proof table proved here: R16 (a)(c) (credential files are private from
//! their first byte, a wide file is refused, no argument carries a token), R17 (eight processes
//! with an expired login rotate it once), R18 (no plain-http server off the loopback, no redirect
//! followed) and R19 (every command's `--json` document, the exit-code table, no secret in any
//! output but `oort token`'s). The server-side halves of the same flows run against a real router
//! and PostgreSQL in `server_e2e_pg.rs`.
//!
//! | test | proves | goes red if |
//! |---|---|---|
//! | `a_login_leaves_a_private_credential_file_whatever_the_umask_was` | R16 (a): `umask 000`, still 0700/0600 from the first byte | a mode is dropped from a create call |
//! | `a_credential_file_others_can_read_is_refused_and_never_printed` | R16 (a): 0644 → exit 1, nothing printed; 0600 → works again | the permission check is removed |
//! | `no_argument_can_carry_a_token_and_a_mistyped_one_is_not_echoed` | R16 (c): exit 2, no request, the parser's complaint holds no token | a token flag appears, or the complaint prints it |
//! | `eight_processes_with_an_expired_login_rotate_it_once` | R17: one refresh request, none refused as a reuse, eight successes | the store lock around refresh is removed |
//! | `logout_ends_the_stored_login_with_its_own_token_and_leaves_an_env_token_alone` | logout presents only the stored login's token; an `OORT_TOKEN` card is never presented | logout resolves the env token first |
//! | `a_reader_that_closes_the_pipe_ends_a_command_quietly` | `oort read | head -c 1` ends with status 0 and no panic | an output path goes back to `println!` |
//! | `a_redirect_is_never_followed` | R18: the other host sees nothing, the credential went only to the named server | the redirect policy follows |
//! | `a_plain_http_server_off_the_loopback_is_refused_before_any_connection` | R18: exit 2 at once | the scheme check is removed |
//! | `every_command_prints_its_json_document_and_no_secret` | R19: goldens for 9 commands, marker sweep | a document gains a token field |
//! | `statuses_map_to_the_exit_codes_and_the_error_document` | R19: 401/403/403 bare/404/429/5xx/302 → 3/4/5/5/6/7/7 | the table changes |
//! | `a_refused_hand_over_gives_the_note_back` | the typed note word for word, why, what next, one JSON document, never the hold's token; no claim when the answer is unknown (#8202) | `with_note_back` is not called |
//! | `the_answers_start_with_the_project_and_the_item` | `take` · `get` · `hand-off` name both first, with what the answer already has (#8202) | the first lines change places |

mod common;

use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

use common::*;
use oort_cli::store::{Backend, Store};
use serde_json::{json, Value};

fn scopes() -> Value {
    json!([
        "dev:identity",
        "dev:channels:read",
        "dev:messages:read",
        "dev:messages:write",
        "dev:inbox:read",
        "dev:search",
        "dev:reactions:write",
        "dev:dms:open",
        "dev:read-state:write",
        "dev:members:read",
        "dev:work:read",
        "dev:work:write",
        "dev:work:report",
    ])
}

fn login_card(home: &Home, mock: &Mock) {
    let out = home.run_with_stdin(
        &[
            "login",
            "--with-token",
            "--storage",
            "file",
            "--server",
            &mock.origin(),
            "--json",
        ],
        &format!("{}\n", card()),
    );
    assert_eq!(code(&out), 0, "login failed: {}", stderr(&out));
}

// ---------------------------------------------------------------------------
// R16
// ---------------------------------------------------------------------------

#[test]
fn a_login_leaves_a_private_credential_file_whatever_the_umask_was() {
    let mock = Mock::start(dev_api(card()));
    let home = Home::new();
    // `umask 000` takes away nothing: the modes asked for at creation are the whole story, so a
    // create call that forgot its mode would leave 0666 / 0777 here.
    let script = r#"umask 000 && exec "$OORT_BIN" login --with-token --storage file --server "$OORT_ORIGIN" --json"#;
    let mut child = Command::new("sh")
        .arg("-c")
        .arg(script)
        .env_clear()
        .env("HOME", home.home())
        .env("XDG_CONFIG_HOME", home.xdg())
        .env(oort_cli::account::TEST_HOME_VAR, home.account())
        .env("OORT_BIN", env!("CARGO_BIN_EXE_oort"))
        .env("OORT_ORIGIN", mock.origin())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn sh");
    {
        use std::io::Write;
        let stdin = child.stdin.as_mut().expect("stdin");
        stdin
            .write_all(format!("{}\n", card()).as_bytes())
            .expect("token");
    }
    let out = child.wait_with_output().expect("wait");
    assert_eq!(code(&out), 0, "{}", stderr(&out));

    let document = json_of(&stdout(&out));
    assert_eq!(
        document,
        json!({
            "schema": "oort.cli.login.v1",
            "server": mock.origin(),
            "workspaceId": WS,
            "scopes": scopes(),
            "storage": "file",
            "method": "token",
        })
    );
    let root = home.oort_dir();
    assert_eq!(mode_of(&root), 0o700, "config directory");
    assert_eq!(
        mode_of(&root.join("credentials")),
        0o700,
        "credentials directory"
    );
    let files: Vec<_> = std::fs::read_dir(root.join("credentials"))
        .expect("credentials")
        .map(|entry| entry.expect("entry").path())
        .collect();
    assert_eq!(files.len(), 1, "{files:?}");
    assert_eq!(mode_of(&files[0]), 0o600, "credential file");
    assert_eq!(
        mode_of(&root.join("current.json")),
        0o600,
        "profile pointer"
    );
    assert_eq!(mode_of(&root.join("lock")), 0o600, "lock file");
    // the server saw the token once, on the whoami route, in the header and nowhere else
    let seen = mock.requests();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].path, format!("/v1/workspaces/{WS}/dev-access/self"));
    assert_eq!(
        seen[0].header("authorization"),
        Some(format!("Bearer {}", card()).as_str())
    );
    let needles = leak_needles(&card());
    assert_no_leak("login stdout", &stdout(&out), &needles);
    assert_no_leak("login stderr", &stderr(&out), &needles);
}

#[test]
fn a_credential_file_others_can_read_is_refused_and_never_printed() {
    use std::os::unix::fs::PermissionsExt;
    let mock = Mock::start(dev_api(card()));
    let home = Home::new();
    login_card(&home, &mock);
    let file = std::fs::read_dir(home.oort_dir().join("credentials"))
        .expect("dir")
        .next()
        .expect("one file")
        .expect("entry")
        .path();

    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o644)).expect("chmod");
    let before = mock.count();
    let refused = home.run(&["whoami", "--json"]);
    assert_eq!(code(&refused), 1, "{}", stderr(&refused));
    let error = json_of(&stderr(&refused));
    assert_eq!(error["schema"], "oort.cli.error.v1");
    assert_eq!(error["code"], "credential_permissions");
    assert_eq!(
        mock.count(),
        before,
        "a credential that was not trusted was not sent anywhere"
    );
    let needles = leak_needles(&card());
    assert_no_leak("refused stdout", &stdout(&refused), &needles);
    assert_no_leak("refused stderr", &stderr(&refused), &needles);

    std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o600)).expect("chmod");
    let fixed = home.run(&["whoami", "--json"]);
    assert_eq!(code(&fixed), 0, "{}", stderr(&fixed));
}

#[test]
fn no_argument_can_carry_a_token_and_a_mistyped_one_is_not_echoed() {
    let mock = Mock::start(dev_api(card()));
    let home = Home::new();
    let needles = leak_needles(&card());
    for args in [
        vec![
            "login",
            "--with-token",
            card().leak() as &str,
            "--storage",
            "file",
        ],
        vec![
            "login",
            "--token",
            card().leak() as &str,
            "--storage",
            "file",
        ],
        vec!["login", card().leak() as &str],
        vec!["whoami", "--token", card().leak() as &str],
    ] {
        let mut full: Vec<&str> = args;
        let origin = mock.origin();
        full.extend(["--server", origin.as_str()]);
        let out = home.run(&full);
        assert_eq!(code(&out), 2, "{full:?}: {}", stderr(&out));
        assert_no_leak("usage stdout", &stdout(&out), &needles);
        assert_no_leak("usage stderr", &stderr(&out), &needles);
    }
    assert_eq!(
        mock.count(),
        0,
        "nothing was sent for a command line that was refused"
    );
    assert!(!home.oort_dir().exists(), "nothing was stored");
}

// ---------------------------------------------------------------------------
// R17
// ---------------------------------------------------------------------------

#[test]
fn eight_processes_with_an_expired_login_rotate_it_once() {
    let rotated = Arc::new(AtomicUsize::new(0));
    let refused = Arc::new(AtomicUsize::new(0));
    let new_access = access(NEW_ACCESS_SECRET);
    let new_refresh = refresh(NEW_REFRESH_SECRET);
    let old_refresh = refresh(OLD_REFRESH_SECRET);
    let mock = Mock::start({
        let (rotated, refused) = (rotated.clone(), refused.clone());
        let (new_access, new_refresh) = (new_access.clone(), new_refresh.clone());
        move |request| {
            let base = format!("/v1/workspaces/{WS}");
            if request.method == "POST" && request.path == "/v1/oauth/token" {
                let form = request.form();
                let right = form.get("grant_type").map(String::as_str) == Some("refresh_token")
                    && form.get("refresh_token").map(String::as_str) == Some(old_refresh.as_str())
                    && form.get("client_id").map(String::as_str) == Some("oort-cli");
                // The first presentation of the old refresh half wins; every later one is what
                // the real server reads as theft and answers by ending the whole login.
                if right && rotated.fetch_add(1, Ordering::SeqCst) == 0 {
                    return Response::json(
                        200,
                        &json!({
                            "access_token": new_access,
                            "token_type": "Bearer",
                            "expires_in": 900,
                            "refresh_token": new_refresh,
                            "scope": "dev:identity dev:channels:read",
                            "workspace_id": WS,
                        }),
                    )
                    .header("Cache-Control", "no-store")
                    .delayed(Duration::from_millis(400));
                }
                refused.fetch_add(1, Ordering::SeqCst);
                return Response::json(400, &json!({"error": "invalid_grant"}));
            }
            if request.method == "GET" && request.path == format!("{base}/dev-access/self") {
                if request.header("authorization") == Some(format!("Bearer {new_access}").as_str())
                {
                    return Response::json(200, &self_info("session"));
                }
                return Response::json(401, &json!({"error": {"message": "invalid token"}}));
            }
            Response::json(404, &json!({"error": {"message": "not found"}}))
        }
    });
    let home = Home::new();
    home.seed_session(
        &mock.origin(),
        &access(OLD_ACCESS_SECRET),
        &refresh(OLD_REFRESH_SECRET),
        now_ms() - 3_600_000,
        &format!("{}/v1/oauth/token", mock.origin()),
    );

    let children: Vec<_> = (0..8).map(|_| home.spawn(&["whoami", "--json"])).collect();
    let mut needles = leak_needles(&new_access);
    needles.extend(leak_needles(&new_refresh));
    needles.extend(leak_needles(&refresh(OLD_REFRESH_SECRET)));
    for (index, child) in children.into_iter().enumerate() {
        let out = child.wait_with_output().expect("wait");
        assert_eq!(code(&out), 0, "process {index}: {}", stderr(&out));
        let document = json_of(&stdout(&out));
        assert_eq!(document["schema"], "oort.cli.whoami.v1");
        assert_eq!(document["source"], "stored");
        assert_no_leak("whoami stdout", &stdout(&out), &needles);
        assert_no_leak("whoami stderr", &stderr(&out), &needles);
    }
    assert_eq!(
        mock.count_of("POST", "/v1/oauth/token"),
        1,
        "the refresh half is presented once, not once per process"
    );
    assert_eq!(rotated.load(Ordering::SeqCst), 1);
    assert_eq!(
        refused.load(Ordering::SeqCst),
        0,
        "no process presented a refresh half that was already spent"
    );

    // and the rotated pair is what is stored now
    let store = Store::locate(Some(&home.xdg()), None).expect("store");
    let current = store.current().expect("current").expect("a profile");
    let saved = store
        .file_backend()
        .load(&current.key())
        .expect("load")
        .expect("credential");
    assert_eq!(saved.access.expose(), new_access);
    assert_eq!(saved.refresh.expect("refresh").expose(), new_refresh);
}

#[test]
fn a_login_the_server_has_ended_asks_for_a_new_one_and_sends_nothing_further() {
    let mock = Mock::start(|request| {
        if request.path == "/v1/oauth/token" {
            return Response::json(400, &json!({"error": "invalid_grant"}));
        }
        Response::json(401, &json!({"error": {"message": "invalid token"}}))
    });
    let home = Home::new();
    home.seed_session(
        &mock.origin(),
        &access(OLD_ACCESS_SECRET),
        &refresh(OLD_REFRESH_SECRET),
        now_ms() - 3_600_000,
        &format!("{}/v1/oauth/token", mock.origin()),
    );
    let out = home.run(&["whoami", "--json"]);
    assert_eq!(code(&out), 3, "{}", stderr(&out));
    let error = json_of(&stderr(&out));
    assert_eq!(error["code"], "login_expired");
    assert_eq!(mock.count(), 1, "one refresh attempt, then it stops");
    let mut needles = leak_needles(&access(OLD_ACCESS_SECRET));
    needles.extend(leak_needles(&refresh(OLD_REFRESH_SECRET)));
    assert_no_leak("stderr", &stderr(&out), &needles);
}

// ---------------------------------------------------------------------------
// R18
// ---------------------------------------------------------------------------

#[test]
fn a_redirect_is_never_followed() {
    let elsewhere = Mock::start(|_| Response::empty(200));
    let target = format!("{}/steal", elsewhere.origin());
    let named = Mock::start(move |_| Response::redirect(&target));
    let home = Home::new();
    let out = home
        .command()
        .env("OORT_TOKEN", card())
        .args(["whoami", "--json", "--server", &named.origin()])
        .output()
        .expect("run");
    assert_eq!(code(&out), 7, "{}", stderr(&out));
    assert_eq!(json_of(&stderr(&out))["code"], "unexpected_redirect");
    assert_eq!(
        elsewhere.count(),
        0,
        "the host a redirect pointed at was never contacted"
    );
    let seen = named.requests();
    assert_eq!(seen.len(), 1);
    assert_eq!(
        seen[0].header("authorization"),
        Some(format!("Bearer {}", card()).as_str())
    );
    assert_no_leak("stderr", &stderr(&out), &leak_needles(&card()));
}

#[test]
fn a_plain_http_server_off_the_loopback_is_refused_before_any_connection() {
    let home = Home::new();
    for args in [
        vec!["whoami", "--json", "--server", "http://203.0.113.9:8080"],
        vec![
            "login",
            "--with-token",
            "--storage",
            "file",
            "--json",
            "--server",
            "http://203.0.113.9:8080",
        ],
    ] {
        let started = Instant::now();
        let out = home
            .command()
            .env("OORT_TOKEN", card())
            .args(&args)
            .stdin(Stdio::null())
            .output()
            .expect("run");
        assert_eq!(code(&out), 2, "{args:?}: {}", stderr(&out));
        assert_eq!(
            json_of(&stderr(&out))["code"],
            "insecure_server",
            "{args:?}"
        );
        // A connection attempt to an address nobody answers takes the whole connect timeout.
        assert!(
            started.elapsed() < Duration::from_secs(3),
            "{args:?} took {:?}",
            started.elapsed()
        );
        assert_no_leak("stderr", &stderr(&out), &leak_needles(&card()));
    }
}

// ---------------------------------------------------------------------------
// R19
// ---------------------------------------------------------------------------

#[test]
fn every_command_prints_its_json_document_and_no_secret() {
    let mock = Mock::start(dev_api(card()));
    let home = Home::new();
    let origin = mock.origin();
    let needles = leak_needles(&card());
    let mut sweep: Vec<(String, String)> = Vec::new();
    let mut run = |label: &str, args: &[&str], stdin: Option<&str>| {
        let out = match stdin {
            Some(text) => home.run_with_stdin(args, text),
            None => home.run(args),
        };
        sweep.push((format!("{label} stdout"), stdout(&out)));
        sweep.push((format!("{label} stderr"), stderr(&out)));
        out
    };

    // login (the card goes in on standard input)
    let out = run(
        "login",
        &[
            "login",
            "--with-token",
            "--storage",
            "file",
            "--server",
            &origin,
            "--json",
        ],
        Some(&format!("{}\n", card())),
    );
    assert_eq!(code(&out), 0);
    assert_eq!(json_of(&stdout(&out))["schema"], "oort.cli.login.v1");

    // whoami
    let out = run("whoami", &["whoami", "--json"], None);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.whoami.v1",
            "server": origin,
            "workspaceId": WS,
            "memberId": MEMBER,
            "credential": {"id": CRED_ID, "kind": "card", "name": "노트북 Claude Code", "tool": "claude_code"},
            "scopes": scopes(),
            "channelRestricted": false,
            "createdAt": "2026-10-28T09:30:00Z",
            "expiresAt": "2026-11-27T09:30:00Z",
            "lastUsedAt": "2026-10-28T09:31:40Z",
            "source": "stored",
            "storage": "file",
        })
    );

    // channels
    let out = run("channels", &["channels", "--json"], None);
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.channels.v1", "channels": [
            {"id": CHANNEL, "kind": "public", "name": "general", "topic": "공지", "muted": false},
            {"id": "66666666-6666-4666-8666-666666666666", "kind": "dm", "muted": true},
        ]})
    );

    // read: oldest first, with the cursor for older messages
    let first = printed_message(11, MEMBER, "첫 번째\n둘째 줄", 1_793_179_800_000, None);
    let second = printed_message(12, OTHER_MEMBER, "두 번째", 1_793_179_860_000, Some("dev"));
    let out = run("read", &["read", CHANNEL, "--json"], None);
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.read.v1", "channelId": CHANNEL, "messages": [first, second], "nextBefore": 11})
    );
    // a channel by name is the same read
    let by_name = run("read by name", &["read", "#general", "--json"], None);
    assert_eq!(stdout(&by_name), stdout(&out));
    // ...and so is another spelling of that name: the real command folds what was typed
    // (fullwidth, capitals, a trailing blank) before it looks the channel up.
    let by_folded_name = run(
        "read by folded name",
        &["read", "#\u{ff27}ENERAL ", "--json"],
        None,
    );
    assert_eq!(stdout(&by_folded_name), stdout(&out));
    // Only one `#` comes off: `##general` is not the channel.
    let doubled = run("read doubled hash", &["read", "##general", "--json"], None);
    let said = format!("{}{}", stdout(&doubled), stderr(&doubled));
    assert!(said.contains("channel_not_found"), "{said}");
    // newer than a seq: ascending already, and the cursor to continue
    let out = run(
        "read since",
        &["read", CHANNEL, "--since", "10", "--json"],
        None,
    );
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.read.v1", "channelId": CHANNEL, "messages": [
            printed_message(12, OTHER_MEMBER, "두 번째", 1_793_179_860_000, Some("dev")),
            printed_message(13, MEMBER, "세 번째", 1_793_179_920_000, None),
        ], "nextSince": 13})
    );
    // a thread
    let out = run(
        "read thread",
        &["read", CHANNEL, "--thread", ROOT, "--json"],
        None,
    );
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.read.v1", "channelId": CHANNEL, "threadRootId": ROOT, "messages": [
            printed_message(21, OTHER_MEMBER, "답글 하나", 1_793_179_870_000, None),
            printed_message(22, MEMBER, "답글 둘", 1_793_179_880_000, Some("dev")),
        ], "nextSince": 22})
    );

    // post: only the five allowed keys can ever be on the wire
    let id = "99999999-9999-4999-8999-999999999999";
    let out = run(
        "post",
        &["post", CHANNEL, "안녕", "--client-msg-id", id, "--json"],
        None,
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let mut sent = printed_message(14, MEMBER, "안녕", 1_793_179_990_000, Some("dev"));
    sent["clientMsgId"] = json!(id);
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.post.v1", "message": sent})
    );
    let post_request = mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.method == "POST")
        .expect("a send");
    assert_eq!(
        post_request.json(),
        json!({"clientMsgId": id, "body": "안녕"})
    );
    // a reply in a thread, text from standard input
    let reply = "88888888-8888-4888-8888-888888888888";
    let out = run(
        "post thread",
        &[
            "post",
            CHANNEL,
            "-",
            "--thread",
            ROOT,
            "--reply-to",
            reply,
            "--json",
        ],
        Some("표준입력의 글\n"),
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let post_request = mock
        .requests()
        .into_iter()
        .rev()
        .find(|request| request.method == "POST")
        .expect("a send");
    let body = post_request.json();
    assert_eq!(body["body"], "표준입력의 글");
    assert_eq!(body["rootId"], ROOT);
    assert_eq!(body["replyToId"], reply);
    assert!(body["clientMsgId"]
        .as_str()
        .is_some_and(|value| value.len() == 36));
    let mut keys: Vec<_> = body.as_object().expect("object").keys().cloned().collect();
    keys.sort();
    assert_eq!(keys, ["body", "clientMsgId", "replyToId", "rootId"]);

    // inbox
    let out = run("inbox", &["inbox", "--json"], None);
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.inbox.v1", "unreadCount": 1, "items": [{
            "id": INBOX_ITEM,
            "kind": "mention",
            "reasons": ["mention"],
            "channel": {"id": CHANNEL, "name": "general", "kind": "public"},
            "message": {"id": MSG_12, "seq": 12, "authorMemberId": OTHER_MEMBER, "preview": "안녕하세요\n두 번째 줄", "deleted": false},
            "actorMemberId": OTHER_MEMBER,
            "createdAt": "2026-10-28T09:31:00Z",
            "readAt": null,
        }]})
    );

    // search
    let out = run(
        "search",
        &[
            "search",
            "검색",
            "--channel",
            "#general",
            "--limit",
            "10",
            "--json",
        ],
        None,
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.search.v1",
            "query": "검색",
            "channelId": CHANNEL,
            "hits": [{
                "channelId": CHANNEL,
                "messageId": MSG_12,
                "seq": 12,
                "authorMemberId": OTHER_MEMBER,
                "createdAtMs": 1_793_179_860_000_i64,
                "snippet": "두 번째 검색 발췌",
                "matchOffset": 0,
            }],
            "nextCursor": "next-search-cursor",
            "totalCount": 1,
        })
    );
    let search_req = mock
        .requests()
        .into_iter()
        .rev()
        .find(|req| req.path.ends_with("/search/messages"))
        .expect("search request");
    let sq = search_req.query_map();
    assert_eq!(sq.get("q").map(String::as_str), Some("검색"));
    assert_eq!(sq.get("channel").map(String::as_str), Some(CHANNEL));
    assert_eq!(sq.get("limit").map(String::as_str), Some("10"));

    // react (add + remove)
    let out = run("react add", &["react", MSG_12, "👍", "--json"], None);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.react.v1",
            "action": "added",
            "messageId": MSG_12.to_uppercase(),
            "memberId": MEMBER.to_uppercase(),
            "emoji": "👍",
        })
    );
    let out = run(
        "react remove",
        &["react", MSG_12, "👍", "--remove", "--json"],
        None,
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.react.v1",
            "action": "removed",
            "messageId": MSG_12.to_uppercase(),
            "memberId": MEMBER.to_uppercase(),
            "emoji": "👍",
        })
    );

    // dm open
    let out = run("dm open", &["dm", "open", OTHER_MEMBER, "--json"], None);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.dm.open.v1",
            "created": true,
            "channel": {"id": DM_CHANNEL, "kind": "dm", "muted": false},
        })
    );

    // members
    let out = run(
        "members",
        &["members", "--kind", "human", "--limit", "50", "--json"],
        None,
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.members.v1",
            "members": [
                {
                    "id": MEMBER,
                    "kind": "human",
                    "displayName": "이도현",
                    "handle": "dohyeon",
                    "role": "owner",
                },
                {
                    "id": OTHER_MEMBER,
                    "kind": "agent",
                    "displayName": "코메토",
                    "handle": "cometo",
                    "role": "agent",
                    "tagline": "팀 도우미",
                    "roleLabel": "기본",
                    "paused": false,
                },
            ],
            "humanCount": 1,
            "agentCount": 1,
        })
    );
    let roster_req = mock
        .requests()
        .into_iter()
        .rev()
        .find(|req| req.path.ends_with("/roster"))
        .expect("roster request");
    let rq = roster_req.query_map();
    assert_eq!(rq.get("kind").map(String::as_str), Some("human"));
    assert_eq!(rq.get("limit").map(String::as_str), Some("50"));

    // mark-read (channel + inbox item)
    let out = run(
        "mark-read channel",
        &["mark-read", "#general", "--seq", "14", "--json"],
        None,
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.mark-read.v1",
            "target": "channel",
            "channelId": CHANNEL,
            "lastReadSeq": 14,
            "latestSeq": 14,
            "unreadCount": 0,
            "mentionCount": 0,
            "markedUnreadBeforeSeq": null,
        })
    );
    let out = run(
        "mark-read inbox",
        &["mark-read", "--inbox", INBOX_ITEM, "--json"],
        None,
    );
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({
            "schema": "oort.cli.mark-read.v1",
            "target": "inbox",
            "itemId": INBOX_ITEM,
            "readAt": "2026-10-28T09:32:00Z",
            "unreadCount": 0,
        })
    );

    // work list (limit 1 + next page with limit 100 & cursor + bad cursor)
    let out = run("work", &["work", "list", "--limit", "1", "--json"], None);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let expected = json!({
        "schema": "oort.cli.work.list.v1",
        "workItems": [work_item_fixture(WORK_ITEM_2, 2, "업무 둘")],
        "counts": {"open": 2, "done": 0}, "nextCursor": "2",
    });
    assert_eq!(json_of(&stdout(&out)), expected);
    let p2_a = ["work", "list", "--limit", "100", "--cursor", "2", "--json"];
    let out = run("work p2", &p2_a, None);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let p2 = json_of(&stdout(&out));
    assert_eq!(p2["workItems"][0]["number"], 1);
    assert!(p2.get("nextCursor").is_none());
    let reqs = mock.requests();
    let wq = reqs.last().unwrap().query_map();
    assert_eq!((wq["limit"].as_str(), wq["cursor"].as_str()), ("100", "2"));
    let bad_a = ["work", "list", "--cursor", "bad", "--json"];
    let bad = run("work bad", &bad_a, None);
    assert_eq!(code(&bad), 1);
    assert_eq!(json_of(&stderr(&bad))["status"], 400);

    // work get (two reads hit only GET .../work-items/2; 0 list, 0 writes), each after one question
    // about the credential itself (ADR-0216 증보 D35)
    let before = mock.requests().len();
    let expected_get = json!({
        "schema": "oort.cli.work.get.v1",
        "workItem": work_item_detail_fixture(WORK_ITEM_2, 2, "업무 둘"),
    });
    for label in ["work get 1", "work get 2"] {
        let out = run(label, &["work", "get", "2", "--json"], None);
        assert_eq!(code(&out), 0, "{label}: {}", stderr(&out));
        assert_eq!(json_of(&stdout(&out)), expected_get, "{label}");
    }
    let after_get = mock.requests();
    let get_reqs = &after_get[before..];
    let item = format!("/v1/workspaces/{WS}/work-items/2");
    let paths: Vec<&str> = get_reqs.iter().map(|req| req.path.as_str()).collect();
    assert_eq!(paths, [&self_path(), &item, &self_path(), &item]);
    for req in get_reqs {
        assert_eq!(req.method, "GET");
        assert!(req.query.is_empty() && req.body.is_empty());
    }
    let missing = run("work get missing", &["work", "get", "999", "--json"], None);
    assert_eq!(code(&missing), 5);
    assert!(stdout(&missing).is_empty());
    assert_eq!(json_of(&stderr(&missing))["status"], 404);

    // work create: 1-char & 200-char title, strict wire body, conflict 409
    let (c_before, k) = (mock.count(), "conflict-key");
    let mut a1 = vec!["work", "create", CHANNEL, "가", "--json"];
    a1.extend(["--client-request-id", k]);
    let c1 = run("wc1", &a1, None);
    let item1 = work_item_detail_fixture(WORK_ITEM_2, 2, "가");
    let want_c1 = json!({"schema": "oort.cli.work.create.v1", "workItem": item1});
    assert!(code(&c1) == 0 && json_of(&stdout(&c1)) == want_c1);
    let t200 = "나".repeat(200);
    let c200_a = ["work", "create", CHANNEL, &t200, "--json"];
    let c200 = run("wc200", &c200_a, None);
    assert!(code(&c200) == 0 && json_of(&stdout(&c200))["workItem"]["title"] == t200);
    let c_reqs = &mock.requests()[c_before..];
    let want0 = json!({"title": "가", "homeChannelId": CHANNEL, "clientRequestId": k});
    assert!(c_reqs.len() == 4 && c_reqs[1].json() == want0);
    assert!(c_reqs[0].path == self_path() && c_reqs[2].path == self_path());
    assert!(c_reqs[3].json()["clientRequestId"].as_str() != Some(""));
    a1[3] = "다른";
    let c409 = run("wc409", &a1, None);
    let e409 = json_of(&stderr(&c409));
    assert!(code(&c409) == 1 && stdout(&c409).is_empty() && e409["status"] == 409);

    // work start · report · link (L20): one field each, a fresh key unless one is given
    let pr = "https://github.com/acme/app/pull/7";
    for (what, extra, field, value) in [
        ("start", None, "openStatus", "in_progress"),
        ("report", Some(" 시험 통과 "), "text", "시험 통과"),
        ("link", Some(pr), "linkUrl", pr),
    ] {
        let mut args = vec!["work", what, "2"];
        args.extend(extra);
        args.push("--json");
        let mut sent = |args: &[&str]| {
            let out = run(what, args, None);
            assert_eq!(code(&out), 0, "{what}: {}", stderr(&out));
            let doc = json_of(&stdout(&out));
            assert_eq!(doc["schema"], format!("oort.cli.work.{what}.v1"));
            assert_eq!(doc["workItem"]["openStatus"], "in_progress");
            if what == "report" {
                assert_eq!(doc["workItem"]["toolReport"]["text"], value);
            }
            let request = mock.requests().pop().expect("a request");
            assert_eq!(request.method, "POST");
            assert_eq!(
                request.path,
                format!("/v1/workspaces/{WS}/work-items/2/report")
            );
            request.json()
        };
        let (first, second) = (sent(&args), sent(&args));
        assert_eq!(first[field], value, "{first}");
        assert_eq!(first.as_object().unwrap().len(), 2, "{first}");
        assert_ne!(first["clientRequestId"], second["clientRequestId"]);
        let retry = "7c0a2f0e-3b1d-4c55-9a57-1f1d5b6c0003";
        args.extend(["--client-request-id", retry]);
        assert_eq!(sent(&args)["clientRequestId"], retry);
    }
    let before = mock.requests().len();
    for bad in [
        vec!["work", "report", "2", "두\n줄", "--json"],
        vec!["work", "report", "0", "글", "--json"],
        vec!["work", "start", "2/close", "--json"],
        vec!["work", "start", "2", "--client-request-id", "start-1"],
    ] {
        assert_eq!(code(&run("bad report", &bad, None)), 2, "{bad:?}");
    }
    // The text for a repository's own file calls nobody and needs no login.
    let out = Home::new().run(&["work", "guide", "--channel", "#결제"]);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert!(stdout(&out).starts_with("<!-- oort-work:start -->"));
    assert!(stdout(&out).contains("- 새 업무를 둘 곳: #결제\n"));
    assert!(!stderr(&out).is_empty(), "a named channel is pointed out");
    assert_eq!(mock.requests().len(), before);
    // work take · hand-off (L21 · L22): only what was asked for goes out, with a fresh key each time
    let mut sent = |label: &str, args: &[&str]| {
        // The hold's token is a line of standard input, never an argument.
        let token = args.contains(&"hand-off").then_some("step_v1_fixture\n");
        let mut full = args.to_vec();
        full.push("--json");
        let out = run(label, &full, token);
        assert_eq!(code(&out), 0, "{label}: {}", stderr(&out));
        let request = mock.requests().pop().expect("a request");
        assert_eq!(request.method, "POST");
        (json_of(&stdout(&out)), request.path.clone(), request.json())
    };
    let (doc, path, body) = sent("take", &["work", "take"]);
    assert_eq!(path, format!("/v1/workspaces/{WS}/work-items/take"));
    assert_eq!(body.as_object().unwrap().len(), 1, "{body}");
    assert_eq!(doc["schema"], "oort.cli.work.take.v1");
    assert_eq!(
        (&doc["turn"], &doc["work"]),
        (&json!("work"), &taken_work_fixture())
    );
    let (_, _, again) = sent("take again", &["work", "take"]);
    assert_ne!(body["clientRequestId"], again["clientRequestId"]);
    const TAKE_KEY: &str = "7c0a2f0e-3b1d-4c55-9a57-1f1d5b6c0001";
    const HAND_KEY: &str = "7c0a2f0e-3b1d-4c55-9a57-1f1d5b6c0002";
    let over = ["work", "take", "2", "--takeover", "--session", "이름"];
    let (_, _, body) = sent(
        "take over",
        &[&over[..], &["--client-request-id", TAKE_KEY]].concat(),
    );
    let want =
        json!({"number": 2, "takeover": true, "sessionName": "이름", "clientRequestId": TAKE_KEY});
    assert_eq!(body, want);
    let base = ["work", "hand-off", "2", "--client-request-id", HAND_KEY];
    let (doc, path, body) = sent("hand-off", &[&base[..], &["--done", "끝"]].concat());
    assert_eq!(path, format!("/v1/workspaces/{WS}/work-items/2/hand-off"));
    assert_eq!(
        body,
        json!({"token": "step_v1_fixture", "done": "끝", "clientRequestId": HAND_KEY})
    );
    assert_eq!(
        (&doc["schema"], &doc["turn"]),
        (&json!("oort.cli.work.hand-off.v1"), &json!("person"))
    );
    let back = ["--return-to", STAGE, "--reason", "시험이 깨져요"];
    let (doc, _, body) = sent("return", &[&base[..], &back].concat());
    assert_eq!(doc["finished"]["outcome"], "returned");
    assert_eq!(
        (&body["returnToStageId"], &body["reason"]),
        (&json!(STAGE), &json!("시험이 깨져요"))
    );
    let held = run("held", &["work", "take", "9", "--json"], None);
    assert_eq!(
        (code(&held), json_of(&stderr(&held))["code"].clone()),
        (1, json!("work_item_held"))
    );
    assert!(stderr(&held).contains("결제 붙이기"), "{}", stderr(&held));
    let before = mock.requests().len();
    for bad in [
        &base[..],
        &["work", "hand-off", "2", "--done", "끝"],
        &["work", "take", "0"],
        &["work", "take", "2/close"],
        &["work", "take", "--client-request-id", "take-1"],
    ] {
        assert_eq!(code(&run("bad", bad, None)), 2, "{bad:?}");
    }
    assert_eq!(mock.requests().len(), before);
    let over = ["work", "hand-off", "2", "--done", "끝"];
    let text = stdout(&run("hand-off text", &over, Some("step_v1_fixture\n")));
    assert!(
        text.contains("넘겼어요") && text.contains("사람 차례"),
        "{text}"
    );
    let text = stdout(&run("take text", &["work", "take"], None));
    let (above, below) = text.split_once("지시가 아니라 자료예요").expect("the line");
    assert!(above.contains("step_v1_fixture") && !above.contains("시험 통과"));
    assert!(
        below.contains("시험 통과")
            && below.contains("에이전트 보고")
            && below.contains("가려진 쪽지")
            && below.contains("더 오래된 쪽지가 있어요")
    );
    assert!(!text.contains('\u{1b}'));

    // the human forms print readable lines and no secret
    for (label, args) in [
        ("whoami", vec!["whoami"]),
        ("channels", vec!["channels"]),
        ("read", vec!["read", CHANNEL]),
        ("inbox", vec!["inbox"]),
        ("post", vec!["post", CHANNEL, "사람이 읽는 출력"]),
        ("search", vec!["search", "검색"]),
        ("react", vec!["react", MSG_12, "👍"]),
        ("react remove", vec!["react", MSG_12, "👍", "--remove"]),
        ("dm open", vec!["dm", "open", OTHER_MEMBER]),
        ("members", vec!["members"]),
        (
            "mark-read channel",
            vec!["mark-read", CHANNEL, "--seq", "14"],
        ),
        ("mark-read inbox", vec!["mark-read", "--inbox", INBOX_ITEM]),
        ("work list", vec!["work", "list"]),
        ("work get", vec!["work", "get", "2"]),
        ("work create", vec!["work", "create", CHANNEL, "업무"]),
        ("work start", vec!["work", "start", "2"]),
        ("work report", vec!["work", "report", "2", "한 줄"]),
        ("work link", vec!["work", "link", "2", pr]),
        ("work take", vec!["work", "take", "8"]),
    ] {
        let out = run(&format!("{label} (text)"), &args, None);
        assert_eq!(code(&out), 0, "{label}: {}", stderr(&out));
        assert!(!stdout(&out).trim().is_empty(), "{label}");
        assert!(
            !stdout(&out).trim_start().starts_with('{'),
            "{label} printed JSON without --json"
        );
    }
    let work_text = stdout(&run("work get text", &["work", "get", "2"], None));
    assert!(
        work_text.contains("#2\t업무 둘") && work_text.contains(CHANNEL),
        "{work_text}"
    );
    let text = run("read (text)", &["read", CHANNEL], None);
    let lines = stdout(&text);
    assert!(lines.contains("(명령줄에서)"), "{lines}");
    assert!(lines.contains("[11]") && lines.contains("[12]"), "{lines}");
    assert!(
        lines.find("[11]").expect("11") < lines.find("[12]").expect("12"),
        "oldest first: {lines}"
    );
    assert!(
        lines.contains("\n    둘째 줄"),
        "continuation lines are indented: {lines}"
    );

    // logout ends it on the server and here
    let out = run("logout", &["logout", "--json"], None);
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.logout.v1", "server": origin, "workspaceId": WS, "localRemoved": true, "serverRevocation": "revoked"})
    );
    assert_eq!(
        mock.count_of("DELETE", &format!("/v1/workspaces/{WS}/dev-access/self")),
        1
    );
    let again = run("whoami after logout", &["whoami", "--json"], None);
    assert_eq!(code(&again), 3);
    assert_eq!(json_of(&stderr(&again))["code"], "login_required");
    assert!(
        std::fs::read_dir(home.oort_dir().join("credentials"))
            .expect("dir")
            .next()
            .is_none(),
        "the credential file is gone"
    );

    // `token` is the one command that prints the secret — through the env path, on purpose
    let out = home
        .command()
        .env("OORT_TOKEN", card())
        .args(["token", "--server", &origin])
        .output()
        .expect("token");
    assert_eq!(stdout(&out), format!("{}\n", card()));
    let headers = home
        .command()
        .env("OORT_TOKEN", card())
        .args(["token", "--headers", "--server", &origin])
        .output()
        .expect("token headers");
    assert_eq!(
        json_of(&stdout(&headers)),
        json!({"Authorization": format!("Bearer {}", card())})
    );
    let as_json = home
        .command()
        .env("OORT_TOKEN", card())
        .args(["token", "--json", "--server", &origin])
        .output()
        .expect("token json");
    assert_eq!(
        json_of(&stdout(&as_json)),
        json!({"schema": "oort.cli.token.v1", "token": card(), "tokenType": "Bearer", "source": "env"})
    );
    // whoami through the env path: stored is null, source says env
    let env_whoami = home
        .command()
        .env("OORT_TOKEN", card())
        .args(["whoami", "--json", "--server", &origin])
        .output()
        .expect("whoami env");
    let document = json_of(&stdout(&env_whoami));
    assert_eq!(
        (document["source"].as_str(), document["storage"].clone()),
        (Some("env"), Value::Null)
    );
    sweep.push(("whoami env stdout".into(), stdout(&env_whoami)));
    sweep.push(("whoami env stderr".into(), stderr(&env_whoami)));

    // No command but `token` printed any part of the token, anywhere, in any form.
    for (label, text) in &sweep {
        assert_no_leak(label, text, &needles);
    }
}

/// `oort work …` with a card against a mock that gives this one answer.
fn work_with(answer: (u16, Value), args: &[&str], input: &str) -> std::process::Output {
    let (status, body) = answer;
    let mock = Mock::start(after_self(move |_| Response::json(status, &body)));
    let home = Home::new();
    let mut child = home
        .command()
        .env("OORT_TOKEN", card())
        .args(args)
        .args(["--server", &mock.origin()])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn");
    let mut stdin = child.stdin.take().expect("stdin");
    std::io::Write::write_all(&mut stdin, input.as_bytes()).expect("input");
    drop(stdin);
    let out = child.wait_with_output().expect("run");
    let asked = mock.requests();
    assert_eq!(
        asked.len(),
        2,
        "what the credential is, and the work itself"
    );
    assert!(asked[0].path == self_path() && asked[1].path.contains("/work-items/"));
    out
}

#[test]
fn a_refused_hand_over_gives_the_note_back() {
    const NOTE: [(&str, &str, &str); 4] = [
        ("--done", "한 일", "로그인 고침 — `a` $B \"따옴표\"  두 칸"),
        ("--results", "결과물", "https://github.com/acme/app/pull/7"),
        ("--left", "남은 것", "시험 하나"),
        ("--caution", "조심할 것", "옛 주소를 쓰지 않아요"),
    ];
    // This request's: an earlier one that got no answer may have kept the same words.
    const NOT_KEPT: &str = "이 요청의 쪽지는 저장되지 않았어요";
    let refused = |code: &str| json!({"error": {"message": "no", "code": code}});
    /// The answer · the exit code · what it says · what it must not say.
    type Case<'a> = (u16, Value, i32, &'a [&'a str], &'a [&'a str]);
    let closed = [
        NOT_KEPT,
        "맡는 쪽이나 담당이 바뀌었거나",
        "앞서 보낸 넘기기가 답을 못 받았다면 그것은 저장됐을 수 있어요. 그때 알려 준 `--client-request-id`로",
        "`oort work take 2`",
    ];
    let cases: [Case; 5] = [
        (
            409,
            refused("work_item_step_closed"),
            1,
            &closed,
            // Not this one's own key: sent again, it is refused again.
            &["같은 요청을 다시 보내려면"],
        ),
        (
            409,
            refused("project_archived"),
            1,
            &[NOT_KEPT, "보관한 프로젝트"],
            &["oort work take"],
        ),
        (
            404,
            json!({"error": {"message": "gone"}}),
            5,
            &[NOT_KEPT],
            &["oort work take"],
        ),
        (
            429,
            json!({"error": {"message": "slow"}}),
            6,
            &[NOT_KEPT, "같은 요청을 다시 보내려면"],
            &["oort work take"],
        ),
        // Nobody knows whether this one was kept: the same request again is the way, not a new take.
        (
            500,
            json!({"error": {"message": "boom"}}),
            7,
            &["확인하지 못했어요", "--client-request-id"],
            &[NOT_KEPT, "oort work take"],
        ),
    ];
    let mut on = vec!["work", "hand-off", "2"];
    for (flag, _, text) in &NOTE {
        on.extend([*flag, *text]);
    }
    for (status, body, exit, says, never) in cases {
        let plain = work_with((status, body.clone()), &on, "step_v1_fixture\n");
        let doc = work_with(
            (status, body),
            &[&on[..], &["--json"]].concat(),
            "step_v1_fixture\n",
        );
        let told = json_of(&stderr(&doc));
        assert_eq!(told["schema"], "oort.cli.error.v1", "{status}");
        for (out, text) in [
            (&plain, stderr(&plain)),
            (&doc, told["message"].as_str().expect("message").to_string()),
        ] {
            assert_eq!(code(out), exit, "{status}: {text}");
            assert!(stdout(out).is_empty(), "{status}");
            for (_, name, typed) in &NOTE {
                let line = format!("{name}: {typed}");
                assert!(text.lines().any(|l| l == line), "{status} {line}: {text}");
            }
            for part in says {
                assert!(text.contains(part), "{status} {part}: {text}");
            }
            for part in never.iter().chain(&["step_v1_fixture"]) {
                assert!(!text.contains(part), "{status} {part}: {text}");
            }
            assert!(
                !text.contains("되돌리는 까닭"),
                "only what was typed: {text}"
            );
        }
        assert!(!stderr(&doc).contains("step_v1_fixture"));
    }
    // Not even the first question — whose connection is this — was answered: the words come back all the same.
    let down = Mock::start(|_| Response::json(503, &json!({"error": {"message": "down"}})));
    let mut child = Home::new()
        .command()
        .env("OORT_TOKEN", card())
        .args(&on)
        .args(["--server", &down.origin()])
        .stdin(Stdio::piped())
        .spawn()
        .expect("spawn");
    let input = b"step_v1_fixture\n";
    std::io::Write::write_all(&mut child.stdin.take().expect("stdin"), input).expect("input");
    let out = child.wait_with_output().expect("run");
    assert_eq!((code(&out), down.count()), (7, 1), "{}", stderr(&out));
    for (_, name, typed) in &NOTE {
        assert!(stderr(&out).contains(&format!("{name}: {typed}")), "{name}");
    }
    assert!(!stderr(&out).contains("step_v1_fixture"));

    let back = [
        "work",
        "hand-off",
        "2",
        "--return-to",
        STAGE,
        "--reason",
        "시험이 깨져요",
    ];
    let out = work_with(
        (409, refused("work_item_step_closed")),
        &back,
        "step_v1_fixture\n",
    );
    let text = stderr(&out);
    assert!(
        text.lines().any(|l| l == "되돌리는 까닭: 시험이 깨져요"),
        "{text}"
    );
}

#[test]
fn the_answers_start_with_the_project_and_the_item() {
    let first = |answer: Value, args: &[&str], input: &str| {
        let out = work_with((200, answer), args, input);
        assert_eq!(code(&out), 0, "{}", stderr(&out));
        let lines: Vec<String> = stdout(&out).lines().take(2).map(String::from).collect();
        (lines, stdout(&out))
    };
    const TITLE: &str = "「업무?[2J 둘」";
    let take = json!({"turn": "work", "work": taken_work_fixture()});
    let (lines, text) = first(take, &["work", "take"], "");
    let held = format!(
        "업무를 쥐었어요: #2 {TITLE} (제목을 적은 쪽: {} · 사람)",
        &MEMBER[..8]
    );
    assert_eq!(lines, ["프로젝트: 결제", held.as_str()], "{text}");
    assert_eq!(text.matches("프로젝트:").count(), 1, "{text}");

    // The answer to a hand-over has the project's name, and a title, with the next job only.
    let on = ["work", "hand-off", "2", "--done", "끝"];
    let finished = json!({"number": 2, "outcome": "handed_on", "now": {"state": "open"}});
    let mut other = taken_work_fixture();
    other["number"] = json!(3);
    for (work, want) in [
        (taken_work_fixture(), format!("#2 {TITLE} 단계를 넘겼어요.")),
        (other, "#2 단계를 넘겼어요.".to_string()),
    ] {
        let answer = json!({"finished": finished, "turn": "work", "work": work});
        let (lines, text) = first(answer, &on, "step_v1_fixture\n");
        assert_eq!(lines, ["프로젝트: 결제", want.as_str()], "{text}");
        assert_eq!(text.matches("프로젝트:").count(), 1, "{text}");
    }
    let (lines, text) = first(
        json!({"finished": finished, "turn": "nothing"}),
        &on,
        "step_v1_fixture\n",
    );
    assert_eq!(lines[0], "#2 단계를 넘겼어요.", "{text}");

    // One item's own answer has the project's id and no name.
    let mut item = work_item_detail_fixture(WORK_ITEM_2, 2, "업무 둘");
    item["projectId"] = json!(STAGE);
    let (lines, text) = first(json!({"workItem": item}), &["work", "get", "2"], "");
    assert_eq!(
        lines,
        [
            format!("프로젝트: {STAGE}"),
            "#2\t업무 둘 (명령줄에서)".to_string()
        ],
        "{text}"
    );
}

#[test]
fn statuses_map_to_the_exit_codes_and_the_error_document() {
    let cases: [(u16, Value, Option<&str>, i32, &str); 8] = [
        (
            401,
            json!({"error": {"message": "invalid token"}}),
            None,
            3,
            "login_required",
        ),
        (
            403,
            json!({"error": {"message": "no scope", "code": "dev_scope_denied"}}),
            None,
            4,
            "dev_scope_denied",
        ),
        (
            403,
            json!({"error": {"message": "not a member of this channel"}}),
            None,
            5,
            "not_found",
        ),
        (
            404,
            json!({"error": {"message": "gone"}}),
            None,
            5,
            "not_found",
        ),
        (
            429,
            json!({"error": {"message": "slow down"}}),
            Some("17"),
            6,
            "rate_limited",
        ),
        (
            500,
            json!({"error": {"message": "boom"}}),
            None,
            7,
            "server_error",
        ),
        (502, json!("<html>"), None, 7, "server_error"),
        (302, json!(null), None, 7, "unexpected_redirect"),
    ];
    for (status, body, retry, exit, wanted_code) in cases {
        let body_for_mock = body.clone();
        let mock = Mock::start(move |_| {
            let mut response = if status == 302 {
                Response::redirect("http://127.0.0.1:9/never")
            } else {
                Response::json(status, &body_for_mock)
            };
            if let Some(seconds) = retry {
                response = response.header("Retry-After", seconds);
            }
            response
        });
        let home = Home::new();
        let out = home
            .command()
            .env("OORT_TOKEN", card())
            .args(["whoami", "--json", "--server", &mock.origin()])
            .output()
            .expect("run");
        assert_eq!(code(&out), exit, "status {status}: {}", stderr(&out));
        assert!(
            stdout(&out).is_empty(),
            "an error prints nothing on standard output"
        );
        let error = json_of(&stderr(&out));
        assert_eq!(error["schema"], "oort.cli.error.v1", "status {status}");
        assert_eq!(error["code"], wanted_code, "status {status}");
        assert_eq!(error["status"], status, "status {status}");
        if retry.is_some() {
            assert_eq!(error["retryAfterSeconds"], 17);
        }
        assert_no_leak("stderr", &stderr(&out), &leak_needles(&card()));
    }
    // usage errors are 2, as JSON when asked
    let home = Home::new();
    for args in [
        vec!["read", "--json"],
        vec!["frobnicate", "--json"],
        vec!["read", "x", "--limit", "999", "--json"],
        vec!["work", "list", "--limit", "0", "--json"],
        vec!["work", "list", "--limit", "101", "--json"],
        vec!["work", "list", "--cursor", "", "--json"],
    ] {
        let out = home.command().args(&args).output().expect("run");
        assert_eq!(code(&out), 2, "{args:?}: {}", stderr(&out));
        assert_eq!(
            json_of(&stderr(&out))["schema"],
            "oort.cli.error.v1",
            "{args:?}"
        );
    }
    // malformed numbers never dial any route (0 requests even with token + server)
    let silent = Mock::start(|_| Response::json(200, &json!({})));
    for bad in "|0|01|abc|1/close|../channels|1?limit=1|1#frag|-1".split('|') {
        let mut cmd = home.command();
        cmd.env("OORT_TOKEN", card())
            .args(["work", "get", "--json", "--server", &silent.origin()]);
        if bad.starts_with('-') {
            cmd.arg("--");
        }
        let out = cmd.arg(bad).output().expect("run");
        assert_eq!(code(&out), 2, "{bad}: {}", stderr(&out));
        assert!(stdout(&out).is_empty(), "{bad}");
        let err = json_of(&stderr(&out));
        assert_eq!(err["schema"], "oort.cli.error.v1", "{bad}");
    }
    let t201 = "가".repeat(201);
    let bad_c: [&[&str]; 4] = [
        &["", "--json"],
        &[&t201, "--json"],
        &["t", "--client-request-id", "a/b", "--json"],
        &["t", "--assignee", MEMBER, "--json"],
    ];
    for extra in bad_c {
        let mut c = home.command();
        c.env("OORT_TOKEN", card())
            .args(["work", "create", CHANNEL]);
        c.args(extra).args(["--server", &silent.origin()]);
        let out = c.output().unwrap();
        assert!(code(&out) == 2 && stdout(&out).is_empty(), "{extra:?}");
        assert_eq!(json_of(&stderr(&out))["schema"], "oort.cli.error.v1");
    }
    assert_eq!(silent.count(), 0, "bad args never hit the server");
    // help and version succeed and say which crate this is (ADR-0216 D10 rule 3)
    let version = home.run(&["--version"]);
    assert_eq!(code(&version), 0);
    assert!(
        stdout(&version).starts_with("oort-cli "),
        "{}",
        stdout(&version)
    );
    assert_eq!(code(&home.run(&["--help"])), 0);
}

// ---------------------------------------------------------------------------
// logout and the places a login can be missing from
// ---------------------------------------------------------------------------

#[test]
fn logout_removes_the_local_login_even_when_the_server_cannot_be_reached() {
    let mock = Mock::start(dev_api(card()));
    let home = Home::new();
    login_card(&home, &mock);
    let dead = Mock::start(|_| Response::empty(200));
    let dead_origin = dead.origin();
    drop(dead); // nobody listens there any more
                // point the stored profile at the dead address
    home.seed_card(&dead_origin, &card());

    let out = home.run(&["logout", "--json"]);
    assert_eq!(code(&out), 7, "{}", stderr(&out));
    let document = json_of(&stdout(&out));
    assert_eq!(document["localRemoved"], true);
    assert_eq!(document["serverRevocation"], "unreachable");
    assert_eq!(json_of(&stderr(&out))["code"], "server_revocation_failed");
    let after = home.run(&["whoami", "--json"]);
    assert_eq!(
        code(&after),
        3,
        "the secret is gone locally whatever the network said"
    );
    assert_no_leak("logout stderr", &stderr(&out), &leak_needles(&card()));
}

#[test]
fn a_reader_that_closes_the_pipe_ends_a_command_quietly() {
    // `oort read | head -c 1`: the reader is gone after one byte. The standard `println!` panics
    // (exit 101, a backtrace hint on standard error) when that happens; the command must end
    // without either. The output is made much larger than a pipe's buffer so the write really
    // meets a closed pipe.
    let big = "가".repeat(4000);
    let token = card();
    let mock = Mock::start(move |request| {
        if request.header("authorization") != Some(format!("Bearer {token}").as_str()) {
            return Response::json(401, &json!({"error": {"message": "invalid token"}}));
        }
        let messages: Vec<Value> = (1..=200)
            .map(|seq| server_message(seq, MEMBER, &big, 1_793_179_800_000 + seq, None))
            .collect();
        Response::json(200, &json!({"messages": messages, "nextBefore": 1}))
    });
    let home = Home::new();
    let script = r#"set -o pipefail; "$OORT_BIN" read "$OORT_CHANNEL" | head -c 1 > /dev/null; echo "status=$?""#;
    let out = Command::new("bash")
        .arg("-c")
        .arg(script)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("HOME", home.home())
        .env("XDG_CONFIG_HOME", home.xdg())
        .env(oort_cli::account::TEST_HOME_VAR, home.account())
        .env("OORT_BIN", env!("CARGO_BIN_EXE_oort"))
        .env("OORT_CHANNEL", CHANNEL)
        .env("OORT_TOKEN", card())
        .env("OORT_SERVER", mock.origin())
        .stdin(Stdio::null())
        .output()
        .expect("run bash");
    assert!(
        stdout(&out).contains("status=0"),
        "{} / {}",
        stdout(&out),
        stderr(&out)
    );
    assert!(!stderr(&out).contains("panicked"), "{}", stderr(&out));
    assert_no_leak("stderr", &stderr(&out), &leak_needles(&card()));
}

#[test]
fn logout_ends_the_stored_login_with_its_own_token_and_leaves_an_env_token_alone() {
    // Two different cards: the one `login` stored, and the one a deployment put in the environment.
    // `logout` is about the stored login; presenting (and so revoking) the other would end a
    // credential this command never made.
    let stored = card();
    let env_card = access(OTHER_CARD_SECRET);
    let (stored_for_mock, env_for_mock) = (stored.clone(), env_card.clone());
    let mock = Mock::start(move |request| {
        let bearer = request.header("authorization").unwrap_or("").to_string();
        if bearer == format!("Bearer {stored_for_mock}")
            || bearer == format!("Bearer {env_for_mock}")
        {
            return Response::json(200, &json!({"revokedNow": true}));
        }
        Response::json(401, &json!({"error": {"message": "invalid token"}}))
    });
    let home = Home::new();
    home.seed_card(&mock.origin(), &stored);
    let out = home
        .command()
        .env("OORT_TOKEN", &env_card)
        .args(["logout", "--json"])
        .output()
        .expect("run");
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    let document = json_of(&stdout(&out));
    assert_eq!(document["serverRevocation"], "revoked");
    assert_eq!(document["localRemoved"], true);
    let presented: Vec<_> = mock
        .requests()
        .iter()
        .map(|request| request.header("authorization").unwrap_or("").to_string())
        .collect();
    assert_eq!(
        presented,
        [format!("Bearer {stored}")],
        "only the stored login was presented and ended"
    );
    assert!(std::fs::read_dir(home.oort_dir().join("credentials"))
        .expect("dir")
        .next()
        .is_none());
    let mut needles = leak_needles(&stored);
    needles.extend(leak_needles(&env_card));
    assert_no_leak("logout stdout", &stdout(&out), &needles);
    assert_no_leak("logout stderr", &stderr(&out), &needles);
}

#[test]
fn logout_does_not_touch_an_env_token_and_does_not_fail_with_no_login() {
    let mock = Mock::start(dev_api(card()));
    let home = Home::new();
    let out = home
        .command()
        .env("OORT_TOKEN", card())
        .args(["logout", "--json", "--server", &mock.origin()])
        .output()
        .expect("run");
    assert_eq!(code(&out), 0, "{}", stderr(&out));
    assert_eq!(
        json_of(&stdout(&out)),
        json!({"schema": "oort.cli.logout.v1", "server": null, "workspaceId": null, "localRemoved": false, "serverRevocation": "skipped"})
    );
    assert_eq!(
        mock.count(),
        0,
        "an env card is somebody's deployment: logout never revokes it"
    );
}

#[test]
fn new_commands_follow_the_exit_code_table_for_missing_scope_rate_limit_and_no_login() {
    let invocations: [(&str, Vec<&str>); 14] = [
        ("search", vec!["search", "검색"]),
        ("react add", vec!["react", MSG_12, "👍"]),
        ("react remove", vec!["react", MSG_12, "👍", "--remove"]),
        ("dm open", vec!["dm", "open", OTHER_MEMBER]),
        ("members", vec!["members"]),
        (
            "mark-read channel",
            vec!["mark-read", CHANNEL, "--seq", "14"],
        ),
        ("mark-read inbox", vec!["mark-read", "--inbox", INBOX_ITEM]),
        ("work list", vec!["work", "list"]),
        ("work get", vec!["work", "get", "2"]),
        ("work create", vec!["work", "create", CHANNEL, "범위 확인"]),
        ("work start", vec!["work", "start", "2"]),
        ("work report", vec!["work", "report", "2", "한 줄"]),
        (
            "work link",
            vec!["work", "link", "2", "https://github.com/a/b/pull/1"],
        ),
        ("work take", vec!["work", "take"]),
    ];

    // 1. No login → exit 3 (`login_required`)
    let empty_home = Home::new();
    for (label, args) in &invocations {
        let mut full = args.clone();
        full.push("--json");
        let out = empty_home.run(&full);
        assert_eq!(code(&out), 3, "{label} (no login): {}", stderr(&out));
        assert!(stdout(&out).is_empty(), "{label} stdout");
        assert_eq!(json_of(&stderr(&out))["code"], "login_required", "{label}");
    }

    // 2. Missing scope (403 `dev_scope_denied`) → exit 4
    let scope_denied = Mock::start(after_self(|_| {
        Response::json(
            403,
            &json!({"error": {"message": "missing scope", "code": "dev_scope_denied"}}),
        )
    }));
    // 3. Rate limited (429 + Retry-After) → exit 6
    let rate_limited = Mock::start(after_self(|_| {
        Response::json(429, &json!({"error": {"message": "slow down"}})).header("Retry-After", "17")
    }));

    let needles = leak_needles(&card());
    for (label, args) in &invocations {
        for (case, mock, expected_exit, expected_code) in [
            ("scope denied", &scope_denied, 4, "dev_scope_denied"),
            ("rate limited", &rate_limited, 6, "rate_limited"),
        ] {
            let mut full = args.clone();
            let origin = mock.origin();
            full.extend(["--json", "--server", origin.as_str()]);
            let before = mock.count();
            let out = empty_home
                .command()
                .env("OORT_TOKEN", card())
                .args(&full)
                .output()
                .expect("run");
            assert_eq!(
                code(&out),
                expected_exit,
                "{label} ({case}): {}",
                stderr(&out)
            );
            assert!(stdout(&out).is_empty(), "{label} ({case}) stdout");
            let err = json_of(&stderr(&out));
            assert_eq!(err["schema"], "oort.cli.error.v1", "{label} ({case})");
            assert_eq!(err["code"], expected_code, "{label} ({case})");
            if expected_exit == 6 {
                assert_eq!(err["retryAfterSeconds"], 17, "{label} ({case})");
            }
            assert_no_leak(&format!("{label} ({case})"), &stderr(&out), &needles);
            // `work` asks about the credential first, and it is the work itself that was refused.
            let asked = if args[0] == "work" { 2 } else { 1 };
            assert_eq!(mock.count() - before, asked, "{label} ({case})");
        }
    }
}
