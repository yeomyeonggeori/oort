//! ADR-0190 D3-q (#8080), the shell's side. A made-up `oort` and a made-up `claude` write down what they were given, call by
//! call. The page's side is `clients/web/src/features/projects/repoAttach/`; the source checks are in `shell_contract.rs`.

use super::*;
use crate::bundled_oort;
use serde_json::{json, Value};
use std::collections::BTreeMap;

const SERVER: &str = "https://oort.example";
const WS: &str = "6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b";
const ME: &str = "22222222-2222-4222-8222-222222222222";
const SOMEONE: &str = "55555555-5555-4555-8555-555555555555";
const PROJECT: &str = "33333333-3333-4333-8333-333333333333";
const OTHER_PROJECT: &str = "44444444-4444-4444-8444-444444444444";
const NEW: &str = "aaaaaaaa-0000-4000-8000-000000000001";
const OLD: &str = "aaaaaaaa-0000-4000-8000-000000000002";
const THIRD: &str = "aaaaaaaa-0000-4000-8000-000000000003";
const VALUE: &str =
    "momo_dev_v1.6f1c2b0e-3a4d-4e5f-8a9b-0c1d2e3f4a5b.TESTvalueTESTvalueTESTvalueTESTvalue1234567";

const LOGIN: &str = "login --server https://oort.example --with-token --here";
const REMOVE: &str = "mcp remove --scope user oort";

// ---- a made-up Mac -----------------------------------------------------------------------------

struct Mac {
    root: PathBuf,
    home: PathBuf,
    oort: Result<PathBuf, Refusal>,
    search_path: OsString,
    server: Box<dyn Fn() -> Option<String> + Sync>,
    limits: Limits,
    env: Vec<(OsString, OsString)>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
struct Call {
    argv: Vec<u8>,
    env: BTreeMap<String, String>,
    folder: String,
    stdin: Vec<u8>,
    /// Of its processes: the app starts every program as the first of a group.
    group: i32,
}

impl Call {
    fn words(&self) -> Vec<String> {
        self.argv
            .split(|byte| *byte == 0)
            .map(|word| String::from_utf8(word.to_vec()).unwrap())
            .collect()
    }
}

impl Mac {
    fn new(name: &str) -> Self {
        let root = std::env::temp_dir().join(format!("oort-8080-na-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        for folder in ["home", "bin", "calls", "act"] {
            std::fs::create_dir_all(root.join(folder)).unwrap();
        }
        // The path rule wants the real path, and the temp folder is behind a link.
        let root = root.canonicalize().unwrap();
        let home = root.join("home");
        let mut mac = Mac {
            oort: Err(Refusal::Missing),
            search_path: root.join("bin").into_os_string(),
            server: Box::new(|| Some(SERVER.into())),
            limits: Limits {
                oort: Duration::from_secs(20),
                claude: Duration::from_secs(20),
                list: Duration::from_secs(20),
            },
            env: [
                ("HOME", home.to_str().unwrap()),
                ("LANG", "ko_KR.UTF-8"),
                ("PATH", "/nowhere"),
                ("OORT_TOKEN", "from-the-environment"),
                ("OORT_SERVER", "https://elsewhere.example"),
                ("GIT_DIR", "/elsewhere"),
                ("CLAUDE_CONFIG_DIR", "/elsewhere"),
                ("CODEX_HOME", "/elsewhere"),
                ("ANTHROPIC_API_KEY", "from-the-environment"),
            ]
            .map(|(key, value)| (key.into(), value.into()))
            .to_vec(),
            home,
            root,
        };
        mac.oort = mac.app("Applications");
        mac.program(&mac.root.join("bin/claude"), "claude");
        mac.stands(&[]);
        mac.old_entry_is_cleaned();
        mac
    }

    /// An `oort.app` in `folder` with the made-up tool in the place the real one has.
    fn app(&self, folder: &str) -> Result<PathBuf, Refusal> {
        let exe = self
            .root
            .join(folder)
            .join("oort.app/Contents/MacOS/momo-desktop");
        std::fs::create_dir_all(exe.parent().unwrap()).unwrap();
        std::fs::write(&exe, "").unwrap();
        self.program(&bundled_oort::path_for(&exe).unwrap(), "oort");
        // SAFETY: `getuid` takes nothing and cannot fail.
        bundled_oort::locate_from(&exe, unsafe { libc::getuid() }, |_| false)
    }

    fn program(&self, path: &Path, name: &str) {
        let text = format!(
            r#"#!/bin/sh
calls='{calls}' act='{act}'
n=$(/bin/ls "$calls" | /usr/bin/grep -c 'argv$')
f="$calls/$(/usr/bin/printf '%03d' "$n")"
echo $$ > "$f.group"
/usr/bin/env > "$f.env"
/bin/pwd -P > "$f.folder"
/bin/cat > "$f.stdin"
/usr/bin/printf '%s\0' '{name}' "$@" > "$f.part"
/bin/mv "$f.part" "$f.argv"
step="$1"
[ "$step" = mcp ] && step="$2"
[ -f "$act/says-$step" ] && /bin/cat "$act/says-$step" && /bin/cat "$act/says-$step" >&2
[ -f "$act/slow-$step" ] && /bin/sleep 60
[ -f "$act/after-$step" ] && /bin/cp "$act/after-$step" "$act/list"
[ "$step" = attached ] && /bin/cat "$act/list"
exit "$(/bin/cat "$act/exit-$step" 2>/dev/null || echo 0)"
"#,
            calls = self.root.join("calls").display(),
            act = self.root.join("act").display(),
        );
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, text).unwrap();
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn act(&self, file: &str, text: &str) {
        std::fs::write(self.root.join("act").join(file), text).unwrap();
    }

    fn no_act(&self, file: &str) {
        std::fs::remove_file(self.root.join("act").join(file)).unwrap();
    }

    fn exits(&self, step: &str, code: i32) {
        self.act(&format!("exit-{step}"), &code.to_string());
    }

    /// What `oort attached --json` prints now.
    fn stands(&self, rows: &[Value]) {
        self.act("list", &document(rows).to_string());
    }

    /// What it prints once this step has run.
    fn stands_after(&self, step: &str, rows: &[Value]) {
        self.act(&format!("after-{step}"), &document(rows).to_string());
    }

    fn old_entry_is_cleaned(&self) {
        let store = agent_port::Store::under_home(&self.home);
        std::fs::create_dir_all(store.dir()).unwrap();
        std::fs::write(store.dir().join("legacy-retired-v1"), "done").unwrap();
        assert!(store.is_legacy_retired());
    }

    fn repository(&self, name: &str) -> String {
        let folder = self.home.join(name);
        std::fs::create_dir_all(folder.join(".git")).unwrap();
        folder.to_str().unwrap().to_string()
    }

    fn machine(&self) -> Machine<'_> {
        Machine {
            home: &self.home,
            env: &self.env,
            search_path: &self.search_path,
            oort: self.oort.clone(),
            server: &*self.server,
            limits: self.limits,
        }
    }

    fn calls(&self) -> Vec<Call> {
        let folder = self.root.join("calls");
        let mut names: Vec<String> = std::fs::read_dir(&folder)
            .unwrap()
            .filter_map(|file| file.unwrap().file_name().into_string().ok())
            .filter_map(|name| name.strip_suffix(".argv").map(str::to_string))
            .collect();
        names.sort();
        let read = |name: &str, kind: &str| std::fs::read(folder.join(format!("{name}.{kind}")));
        let text = |name: &str, kind: &str| String::from_utf8(read(name, kind).unwrap()).unwrap();
        names
            .iter()
            .map(|name| Call {
                argv: read(name, "argv")
                    .unwrap()
                    .strip_suffix(b"\0")
                    .unwrap()
                    .to_vec(),
                env: text(name, "env")
                    .lines()
                    .filter_map(|line| line.split_once('='))
                    .map(|(key, value)| (key.to_string(), value.to_string()))
                    .collect(),
                folder: text(name, "folder").trim_end().to_string(),
                stdin: read(name, "stdin").unwrap(),
                group: text(name, "group").trim().parse().unwrap(),
            })
            .collect()
    }

    /// The four, in the order they ran, without the read.
    fn ran(&self) -> Vec<String> {
        self.calls()
            .iter()
            .map(|call| call.words()[1..].join(" "))
            .filter(|words| words != "attached --json")
            .collect()
    }

    /// What ran since the last time this was asked.
    fn ran_now(&self) -> Vec<String> {
        let ran = self.ran();
        for file in std::fs::read_dir(self.root.join("calls")).unwrap() {
            std::fs::remove_file(file.unwrap().path()).unwrap();
        }
        ran
    }

    fn add(&self) -> String {
        let oort = self.oort.clone().unwrap();
        format!(
            "mcp add --scope user oort -- {} mcp --tool claude_code",
            oort.display()
        )
    }

    fn notes(&self) -> Notes {
        self.machine().notes().read().unwrap()
    }

    fn to_end(&self) -> Vec<String> {
        let notes = self.notes();
        notes
            .to_end
            .into_iter()
            .map(|one| one.connection_id)
            .collect()
    }

    fn prepare(&self, desk: &RepoAttach, tool: Tool, folder: &str) -> PrepareAnswer {
        let request = PrepareRequest {
            tool,
            folder: folder.into(),
            project_id: PROJECT.into(),
        };
        prepare(&request, &self.machine(), desk)
    }

    /// The number of the preparation, and the connections that stand in the folder.
    fn ready(&self, desk: &RepoAttach, tool: Tool, folder: &str) -> (String, Vec<String>) {
        match self.prepare(desk, tool, folder) {
            PrepareAnswer::Ready { prepared, rows, .. } => {
                let stands = |row: &Attached| row.state == Standing::On;
                let rows = rows.into_iter().filter(stands);
                (prepared, rows.map(|row| row.connection_id).collect())
            }
            PrepareAnswer::Blocked { reason } => panic!("blocked: {reason:?}"),
        }
    }

    fn hold(&self, desk: &RepoAttach, prepared: &str, number: &str) -> bool {
        hold(entrusted(prepared, number), &self.machine(), desk)
    }

    fn run(&self, desk: &RepoAttach, prepared: &str) -> Answer {
        let request = RunRequest {
            prepared: prepared.into(),
        };
        run(&request, &self.machine(), desk, &|_| {})
    }

    /// The whole way: prepared, a connection made and entrusted, run.
    fn attach(
        &self,
        desk: &RepoAttach,
        tool: Tool,
        folder: &str,
        number: &str,
    ) -> (String, Answer) {
        let (prepared, _) = self.ready(desk, tool, folder);
        assert!(self.hold(desk, &prepared, number));
        let answer = self.run(desk, &prepared);
        (prepared, answer)
    }

    fn detach(&self, desk: &RepoAttach, number: &str) -> Answer {
        let request = ConnectionRequest {
            connection_id: number.into(),
        };
        detach(&request, &self.machine(), desk)
    }

    fn leftovers(&self, desk: &RepoAttach) -> Vec<String> {
        let found = leftovers(&self.machine(), desk);
        found.into_iter().map(|one| one.connection_id).collect()
    }
}

impl Drop for Mac {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn document(rows: &[Value]) -> Value {
    json!({ "schema": "oort.cli.attached.v1", "attached": rows, "changing": [] })
}

fn row(folder: &str, tool: &str, number: &str) -> Value {
    json!({
        "folder": folder,
        "tool": tool,
        "server": SERVER,
        "workspaceId": WS,
        "memberId": ME,
        "projectId": PROJECT,
        "connectionId": number,
        "attachedAtMs": 1_798_000_000_000_i64,
        "state": "on",
    })
}

fn with(mut row: Value, key: &str, value: &str) -> Value {
    row[key] = value.into();
    row
}

fn entrusted(prepared: &str, number: &str) -> HoldRequest {
    HoldRequest {
        prepared: prepared.into(),
        connection_id: number.into(),
        workspace_id: WS.into(),
        member_id: ME.into(),
        value: VALUE.into(),
    }
}

fn text_of(answer: &impl Serialize) -> String {
    serde_json::to_string(answer).unwrap()
}

/// A connected folder, with the entry in Claude Code put in by this app.
fn attached_mac(name: &str) -> (Mac, RepoAttach, String) {
    let (mac, desk) = (Mac::new(name), RepoAttach::default());
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    assert_eq!(answer.outcome, Outcome::Attached);
    assert_eq!(mac.ran_now(), [LOGIN.to_string(), mac.add()]);
    mac.no_act("after-login");
    (mac, desk, repo)
}

// ---- 1 -----------------------------------------------------------------------------------------

fn spelled(args: &[Arg]) -> String {
    let word = |arg: &Arg| match arg {
        Word(word) => word.to_string(),
        Arg::Oort => "<oort>".into(),
        Arg::Server => "<server>".into(),
        Arg::Connection => "<connection>".into(),
    };
    args.iter().map(word).collect::<Vec<_>>().join(" ")
}

#[test]
fn d3q_1_the_commands_are_these_four_and_one_read() {
    let four = COMMANDS
        .iter()
        .map(|row| (row.step, row.runs, spelled(row.args)))
        .collect::<Vec<_>>();
    let is = |step, runs, words: &str| (step, runs, words.to_string());
    assert_eq!(
        four,
        [
            is(
                Step::Attach,
                Runs::Oort,
                "login --server <server> --with-token --here"
            ),
            is(
                Step::Add,
                Runs::Claude,
                "mcp add --scope user oort -- <oort> mcp --tool claude_code"
            ),
            is(Step::Detach, Runs::Oort, "logout --connection <connection>"),
            is(Step::Remove, Runs::Claude, "mcp remove --scope user oort"),
        ]
    );
    assert_eq!(spelled(LIST), "attached --json");
    for (_, _, words) in &four {
        assert_ne!(*words, spelled(LIST), "the two lists are counted apart");
        for never in ["codex", "grok", "agy", "plugin"] {
            assert!(!words.contains(never), "{words}");
        }
    }

    // What the page shows is the same command with the programs' paths cut down to their names.
    assert_eq!(
        COMMANDS.each_ref().map(|row| shown(row.step, SERVER)),
        [
            "oort login --server https://oort.example --with-token --here",
            "claude mcp add --scope user oort -- oort mcp --tool claude_code",
            "oort logout --connection ",
            "claude mcp remove --scope user oort",
        ]
    );
}

#[test]
fn d3q_1_what_runs_is_what_the_table_says() {
    let (mac, desk) = (Mac::new("table"), RepoAttach::default());
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    mac.stands_after("logout", &[]);
    mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    mac.detach(&desk, NEW);
    let oort = mac.oort.clone().unwrap().to_str().unwrap().to_string();
    let home = mac.home.to_str().unwrap();
    let calls = mac.calls();
    let told: Vec<(String, &str, usize)> = calls
        .iter()
        .map(|call| {
            (
                call.words().join(" "),
                call.folder.as_str(),
                call.stdin.len(),
            )
        })
        .filter(|(words, ..)| words != "oort attached --json")
        .collect();
    let line = VALUE.len() + 1;
    assert_eq!(
        told,
        [
            (format!("oort {LOGIN}"), repo.as_str(), line),
            (
                format!("claude mcp add --scope user oort -- {oort} mcp --tool claude_code"),
                home,
                0
            ),
            (format!("oort logout --connection {NEW}"), home, 0),
            (format!("claude {REMOVE}"), home, 0),
        ]
    );
}

// ---- 2 -----------------------------------------------------------------------------------------

/// The page's three buttons are `repoAttach.test.tsx`; who may name this module is `shell_contract.rs`.
#[test]
fn d3q_2_only_run_and_detach_start_a_command() {
    let (mac, desk) = (Mac::new("presses"), RepoAttach::default());
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);

    list(&mac.machine(), &desk);
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    mac.hold(&desk, &prepared, NEW);
    list(&mac.machine(), &desk);
    leftovers(&mac.machine(), &desk);
    codex_placed(&mac.machine());
    retire_me_values(&mac.home);
    desk.stop();
    assert_eq!(mac.ran(), [""; 0]);

    mac.run(&desk, &prepared);
    assert_eq!(mac.ran_now(), [LOGIN.to_string(), mac.add()]);

    // Cancelled: prepared, and nothing after it.
    mac.ready(&desk, Tool::Codex, &repo);
    desk.forget();
    let ended_one = ConnectionRequest {
        connection_id: NEW.into(),
    };
    ended(&ended_one, &mac.home);
    assert_eq!(mac.ran(), [""; 0]);
}

#[test]
fn d3q_2_one_at_a_time_and_a_closed_pane_ends_it() {
    let (mac, desk) = (Mac::new("stop"), RepoAttach::default());
    let repo = mac.repository("oort");
    mac.act("slow-login", "");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    mac.hold(&desk, &prepared, NEW);

    let started = Instant::now();
    std::thread::scope(|scope| {
        let running = scope.spawn(|| mac.run(&desk, &prepared).outcome);
        while mac.ran().is_empty() {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::Busy);
        assert_eq!(mac.detach(&desk, NEW).outcome, Outcome::Busy);
        desk.stop();
        assert_eq!(running.join().unwrap(), Outcome::NotAttached);
    });
    assert!(
        started.elapsed() < Duration::from_secs(20),
        "it was ended, not waited for"
    );
    assert_eq!(
        mac.ran_now(),
        [LOGIN],
        "nothing after the one that was ended"
    );

    // The value stayed: 「다시」 asks for no password.
    mac.no_act("slow-login");
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::Attached);
    assert_eq!(mac.ran(), [LOGIN.to_string(), mac.add()]);
}

#[test]
fn d3q_2_after_a_stop_nothing_more_is_started() {
    let (mut mac, desk, repo) = attached_mac("stopped");
    // The pane is closed at the very moment the step begins.
    let stopped_at = |mac: &Mac, step: Step, prepared: String| {
        let request = RunRequest { prepared };
        let answer = run(&request, &mac.machine(), &desk, &|said| {
            if (said.step, said.state) == (step, Going::Running) {
                desk.stop();
            }
        });
        (answer.outcome, mac.ran_now())
    };
    let second = mac.repository("second");
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &second);
    mac.hold(&desk, &prepared, OLD);
    let nothing = Vec::<String>::new;
    let end = stopped_at(&mac, Step::Attach, prepared);
    assert_eq!(end, (Outcome::NotAttached, nothing()));

    // The app moved: C4 and then C2.
    mac.oort = mac.app("Moved");
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    let end = stopped_at(&mac, Step::Remove, prepared.clone());
    assert_eq!(end, (Outcome::ToolFailed, nothing()));
    let end = stopped_at(&mac, Step::Add, prepared.clone());
    assert_eq!(end, (Outcome::ToolFailed, vec![REMOVE.to_string()]));
    // And a stop is over with the turn it stopped.
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::Attached);
    assert_eq!(mac.ran(), [mac.add()]);
}

#[test]
fn d3q_2_a_command_that_never_ends_is_ended_with_everything_it_started() {
    let (mut mac, desk) = (Mac::new("late"), RepoAttach::default());
    mac.limits.oort = Duration::from_millis(1500);
    let repo = mac.repository("oort");
    mac.act("slow-login", "");
    let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    assert_eq!((answer.outcome, answer.exit), (Outcome::NotAttached, None));
    assert_eq!(mac.ran(), [LOGIN]);
    // The made-up tool started a `sleep` of a minute. Signal 0 asks whether anybody of the group is left.
    let calls = mac.calls();
    let login = calls.iter().find(|call| call.words()[1] == "login");
    let group = login.unwrap().group;
    let deadline = Instant::now() + Duration::from_secs(5);
    // SAFETY: a plain call, and signal 0 changes nothing.
    while unsafe { libc::kill(-group, 0) } == 0 {
        assert!(Instant::now() < deadline, "what it started still runs");
        std::thread::sleep(Duration::from_millis(20));
    }
}

// ---- 3 -----------------------------------------------------------------------------------------

#[test]
fn d3q_3_the_page_cannot_put_anything_else_into_a_request() {
    let prepare = json!({ "tool": "claude_code", "folder": "/x", "projectId": PROJECT });
    let hold = json!({
        "prepared": NEW, "connectionId": NEW, "workspaceId": WS, "memberId": ME, "value": VALUE,
    });
    let run = json!({ "prepared": NEW });
    let connection = json!({ "connectionId": NEW });
    let refused = |request: &Value, extra: Option<&str>| {
        let mut request = request.clone();
        if let Some(extra) = extra {
            request[extra] = "x".into();
        }
        [
            serde_json::from_value::<PrepareRequest>(request.clone()).is_err(),
            serde_json::from_value::<HoldRequest>(request.clone()).is_err(),
            serde_json::from_value::<RunRequest>(request.clone()).is_err(),
            serde_json::from_value::<ConnectionRequest>(request).is_err(),
        ]
    };
    // Each fits its own request and no other.
    assert_eq!(refused(&prepare, None), [false, true, true, true]);
    assert_eq!(refused(&hold, None), [true, false, true, true]);
    assert_eq!(refused(&run, None), [true, true, false, true]);
    assert_eq!(refused(&connection, None), [true, true, true, false]);
    for extra in [
        "program", "path", "command", "args", "argv", "env", "cwd", "server", "origin", "url",
    ] {
        for request in [&prepare, &hold, &run, &connection] {
            assert_eq!(refused(request, Some(extra)), [true; 4], "{extra}");
        }
    }
    for tool in ["cli", "other", "grok_build", "antigravity", "claude", ""] {
        let request = with(prepare.clone(), "tool", tool);
        assert!(
            serde_json::from_value::<PrepareRequest>(request).is_err(),
            "{tool}"
        );
    }
}

/// Over the page's own way in, without a window. Only what ends before the keychain or the person's notes would be read.
#[test]
fn d3q_3_the_commands_take_one_request_and_nothing_beside_it() {
    use tauri::ipc::{CallbackFn, InvokeBody};
    let app = tauri::test::mock_builder()
        .manage(RepoAttach::default())
        .invoke_handler(tauri::generate_handler![
            repo_attach_prepare,
            repo_attach_run
        ])
        .build(tauri::test::mock_context(tauri::test::noop_assets()))
        .unwrap();
    let page = tauri::WebviewWindowBuilder::new(&app, "main", Default::default())
        .build()
        .unwrap();
    let ask = |cmd: &str, body: Value| {
        let request = tauri::webview::InvokeRequest {
            cmd: cmd.into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            url: "tauri://localhost".parse().unwrap(),
            body: InvokeBody::Json(body),
            headers: Default::default(),
            invoke_key: tauri::test::INVOKE_KEY.to_string(),
        };
        tauri::test::get_ipc_response(&page, request)
            .map(|body| body.deserialize::<Value>().unwrap())
    };
    let steps = "__CHANNEL__:7";
    let run = json!({ "request": { "prepared": "none" }, "onStep": steps });
    assert_eq!(
        ask("repo_attach_run", run),
        Ok(json!({ "outcome": "unknown" }))
    );
    // This test's own program carries no `oort`.
    let prepare = json!({ "tool": "codex", "folder": "/", "projectId": PROJECT });
    let blocked = json!({ "outcome": "blocked", "reason": "no_tool" });
    assert_eq!(
        ask("repo_attach_prepare", json!({ "request": prepare })),
        Ok(blocked)
    );

    let more = json!({ "request": { "prepared": "none", "args": ["--x"] }, "onStep": steps });
    let refused = ask("repo_attach_run", more).unwrap_err().to_string();
    assert!(refused.contains("unknown field `args`"), "{refused}");
    assert!(
        ask("repo_attach_prepare", prepare).is_err(),
        "not without its name"
    );
}

#[test]
fn d3q_3_a_number_that_is_no_number_goes_nowhere() {
    let (mac, desk, repo) = attached_mac("numbers");
    for bad in [
        "",
        "--here",
        "-x",
        "aaaa",
        "aaaaaaaa-0000-4000-8000-00000000000g",
    ] {
        assert_eq!(mac.detach(&desk, bad).outcome, Outcome::Unknown, "{bad}");
        let (prepared, _) = mac.ready(&desk, Tool::Codex, &repo);
        assert!(!mac.hold(&desk, &prepared, bad), "{bad}");
        assert_eq!(mac.run(&desk, bad).outcome, Outcome::Unknown, "{bad}");
    }
    // And no value that is not one: a second line would be a second answer to the tool.
    for bad in [
        "",
        "short",
        "momo_dev_v1.two\nlines-of-it",
        "momo_dev_v1.with a space",
    ] {
        let (prepared, _) = mac.ready(&desk, Tool::Codex, &repo);
        let request = HoldRequest {
            value: bad.into(),
            ..entrusted(&prepared, THIRD)
        };
        assert!(!hold(request, &mac.machine(), &desk));
        assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::NeedsValue);
    }
    assert_eq!(mac.ran(), [""; 0]);
    // As the server may spell it.
    assert_eq!(
        mac.detach(&desk, &NEW.to_uppercase()).outcome,
        Outcome::NotDetached
    );
    assert_eq!(mac.ran(), [format!("logout --connection {NEW}")]);
}

#[test]
fn d3q_3_attached_is_what_the_list_says_and_not_what_the_exit_code_says() {
    let (mac, desk) = (Mac::new("says"), RepoAttach::default());
    let (repo, elsewhere) = (mac.repository("oort"), mac.repository("other"));
    let right = row(&repo, "claude_code", NEW);
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    mac.hold(&desk, &prepared, NEW);
    for (what, wrong) in [
        ("another number", with(right.clone(), "connectionId", OLD)),
        (
            "another workspace",
            with(right.clone(), "workspaceId", SOMEONE),
        ),
        ("another member", with(right.clone(), "memberId", SOMEONE)),
        (
            "another server",
            with(right.clone(), "server", "https://b.example"),
        ),
        (
            "another project",
            with(right.clone(), "projectId", OTHER_PROJECT),
        ),
        ("another tool", with(right.clone(), "tool", "codex")),
        ("another folder", with(right.clone(), "folder", &elsewhere)),
        ("ended already", with(right.clone(), "state", "ended")),
    ] {
        mac.stands(&[]);
        mac.stands_after("login", &[wrong]);
        let answer = mac.run(&desk, &prepared);
        assert_eq!(answer.outcome, Outcome::NotAttached, "{what}");
        assert_eq!(answer.exit, Some(0), "{what}");
        assert_eq!(mac.ran_now(), [LOGIN], "{what}");
        assert!(mac.to_end().contains(&NEW.to_string()), "{what}");
    }
    mac.stands(&[]);
    mac.stands_after("login", &[right]);
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::Attached);
}

// ---- 4 · 5 -------------------------------------------------------------------------------------

fn files_with(folder: &Path, needle: &str, found: &mut Vec<String>) {
    for file in std::fs::read_dir(folder).unwrap() {
        let path = file.unwrap().path();
        if path.is_dir() {
            files_with(&path, needle, found);
        } else if String::from_utf8_lossy(&std::fs::read(&path).unwrap()).contains(needle) {
            found.push(path.file_name().unwrap().to_string_lossy().into_owned());
        }
    }
}

#[test]
fn d3q_4_the_value_goes_to_the_standard_input_of_oort_and_nowhere_else() {
    let (mac, desk) = (Mac::new("value"), RepoAttach::default());
    let repo = mac.repository("oort");
    let secret = VALUE.rsplit('.').next().unwrap();
    let mut told = String::new();

    // Failed, tried again, attached, detached: every answer the page gets on the way.
    mac.exits("login", 7);
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    assert!(mac.hold(&desk, &prepared, NEW));
    let failed = mac.run(&desk, &prepared);
    assert_eq!(
        (failed.outcome, failed.exit),
        (Outcome::NotAttached, Some(7))
    );
    told += &text_of(&failed);
    told += &text_of(&list(&mac.machine(), &desk));
    assert!(told.contains(NEW), "the attempt that waits is told");
    mac.exits("login", 0);
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    mac.stands_after("logout", &[]);
    told += &text_of(&mac.run(&desk, &prepared));
    told += &text_of(&mac.prepare(&desk, Tool::Codex, &repo));
    told += &text_of(&mac.detach(&desk, NEW));
    assert!(!told.contains(secret));

    let mut found = Vec::new();
    files_with(&mac.root, secret, &mut found);
    let calls = mac.calls();
    let logins: Vec<&Call> = calls
        .iter()
        .filter(|call| call.words()[1] == "login")
        .collect();
    assert_eq!(logins.len(), 2);
    for login in logins {
        assert_eq!(
            login.stdin,
            format!("{VALUE}\n").as_bytes(),
            "one line, then closed"
        );
    }
    assert_eq!(
        found.len(),
        2,
        "in the two standard inputs and in no other file: {found:?}"
    );
    assert!(
        found.iter().all(|name| name.ends_with(".stdin")),
        "{found:?}"
    );
}

#[test]
fn d3q_4_nothing_of_the_environment_leads_a_command_elsewhere() {
    let (mac, desk, _) = attached_mac("environment");
    mac.stands_after("logout", &[]);
    mac.detach(&desk, NEW);
    list(&mac.machine(), &desk);
    let calls = mac.calls();
    assert_eq!(mac.ran().len(), 2);
    for call in &calls {
        let led = call.env.keys().filter(|key| {
            key.starts_with("OORT_")
                || key.starts_with("GIT_")
                || ["CLAUDE_CONFIG_DIR", "CODEX_HOME"].contains(&key.as_str())
                || harness_path::STRIPPED_ENV.contains(&key.as_str())
        });
        assert_eq!(led.count(), 0, "{:?}", call.words());
        assert_eq!(call.env["HOME"], mac.home.to_str().unwrap());
        assert_eq!(call.env["LANG"], "ko_KR.UTF-8");
        assert_eq!(OsString::from(&call.env["PATH"]), mac.search_path);
    }
}

/// True for a type that can be printed with `{:?}`: the inherent constant wins over the trait's.
struct Prints<T>(std::marker::PhantomData<T>);
trait Silent {
    const IT_DOES: bool = false;
}
impl<T> Silent for T {}
impl<T: std::fmt::Debug> Prints<T> {
    const IT_DOES: bool = true;
}

#[test]
fn d3q_4_nothing_that_has_the_value_can_be_printed() {
    const {
        assert!(Prints::<RunRequest>::IT_DOES, "the check itself works");
        assert!(!Prints::<HoldRequest>::IT_DOES);
        assert!(!Prints::<Held>::IT_DOES);
        assert!(!Prints::<Attempt>::IT_DOES);
        assert!(!Prints::<RepoAttach>::IT_DOES);
    }
}

#[test]
fn d3q_4_the_value_is_gone_once_it_has_nothing_left_to_do() {
    let (mac, desk) = (Mac::new("gone"), RepoAttach::default());
    let repo = mac.repository("oort");
    let held = |desk: &RepoAttach| desk.waiting().len();
    let failed = || {
        mac.exits("login", 7);
        let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
        assert_eq!(answer.outcome, Outcome::NotAttached);
        assert_eq!(held(&desk), 1, "for 「다시」");
    };
    failed();
    desk.stop();
    assert_eq!(held(&desk), 1, "closing the pane keeps it");
    desk.forget();
    assert_eq!(
        held(&desk),
        0,
        "signed out, another account, the page again"
    );
    failed();
    let detached = mac.detach(&desk, NEW);
    assert_eq!(detached.outcome, Outcome::Detached);
    assert_eq!(held(&desk), 0, "detached");
    assert!(
        !mac.ran().iter().any(|words| words.starts_with("logout")),
        "it never was a row: there is nothing to run"
    );
    assert_eq!(detached.list.unwrap().leftovers[0].connection_id, NEW);
    failed();
    // Another attaching of the same folder and tool takes its place.
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    mac.hold(&desk, &prepared, OLD);
    assert_eq!(desk.waiting()[0].connection_id, OLD);
    assert_eq!(held(&desk), 1);
    // Attached, although Claude Code did not take its entry.
    mac.exits("login", 0);
    mac.exits("add", 1);
    mac.stands_after("login", &[row(&repo, "claude_code", OLD)]);
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::ToolFailed);
    assert_eq!(held(&desk), 0);
}

// ---- 6 -----------------------------------------------------------------------------------------

#[test]
fn d3q_6_what_a_program_prints_reaches_nobody() {
    let (mac, desk) = (Mac::new("prints"), RepoAttach::default());
    let repo = mac.repository("oort");
    let printed = "momo_dev_v1.PRINTED\u{1b}[2J\u{1b}]0;PRINTED\u{7}\n";
    for step in ["login", "add", "logout", "remove"] {
        mac.act(&format!("says-{step}"), printed);
    }
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    mac.stands_after("logout", &[]);
    let (_, attached) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    let detached = mac.detach(&desk, NEW);
    assert_eq!(mac.ran().len(), 4);
    for answer in [attached, detached] {
        let text = text_of(&answer);
        assert!(
            !text.contains("PRINTED") && !text.contains("\\u001b"),
            "{text}"
        );
    }
}

#[test]
fn d3q_6_of_the_list_only_the_named_fields_are_taken() {
    let (mac, desk) = (Mac::new("fields"), RepoAttach::default());
    let repo = mac.repository("oort");
    let good = row(&repo, "claude_code", NEW);
    let read = |document: &str| {
        mac.act("list", document);
        list(&mac.machine(), &desk)
    };
    let mut more = document(&[with(good.clone(), "token", "momo_dev_v1.EXTRA")]);
    more["note"] = "EXTRA".into();
    let listed = read(&more.to_string());
    assert!(listed.readable);
    assert_eq!(listed.rows.len(), 1);
    assert!(!text_of(&listed).contains("EXTRA"));

    // One thing wrong and nothing of it is taken: a row left out could look like the last one gone.
    let two = |wrong: Value| document(&[good.clone(), wrong]).to_string();
    for (what, wrong) in [
        (
            "a control character",
            two(with(good.clone(), "folder", "/x\u{1b}[2J")),
        ),
        (
            "a turned path",
            two(with(good.clone(), "folder", "/x\u{202e}y")),
        ),
        (
            "no path",
            two(with(good.clone(), "folder", "momo_dev_v1.x")),
        ),
        (
            "an unknown tool",
            two(with(good.clone(), "tool", "momo_dev_v1.x")),
        ),
        (
            "an unknown state",
            two(with(good.clone(), "state", "momo_dev_v1.x")),
        ),
        (
            "no number",
            two(with(good.clone(), "connectionId", "momo_dev_v1.x")),
        ),
        (
            "no server",
            two(with(good.clone(), "server", "http://oort.example")),
        ),
        (
            "another document",
            document(&[]).to_string().replace(".v1", ".v2"),
        ),
        ("no document", "momo_dev_v1.x".into()),
        ("nothing", String::new()),
        (
            "too much",
            format!("{}{}", document(&[]), " ".repeat(LIST_MAX)),
        ),
    ] {
        let listed = read(&wrong);
        assert!(!listed.readable, "{what}");
        assert_eq!(listed.rows, [], "{what}");
        assert!(!text_of(&listed).contains("momo_dev"), "{what}");
    }
    // To the last byte it may have, and an exit code that says it failed.
    let short = document(std::slice::from_ref(&good)).to_string();
    let full = format!("{short}{}", " ".repeat(LIST_MAX - short.len()));
    assert!(read(&full).readable);
    mac.exits("attached", 1);
    assert!(!read(&full).readable);
}

// ---- 7 -----------------------------------------------------------------------------------------

#[test]
fn d3q_7_a_failed_attaching_puts_nothing_into_the_tool() {
    let (mac, desk) = (Mac::new("order"), RepoAttach::default());
    let repo = mac.repository("oort");
    for exit in [1, 2, 3, 4, 6, 7] {
        desk.forget();
        mac.exits("login", exit);
        let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
        assert_eq!(
            (answer.outcome, answer.exit),
            (Outcome::NotAttached, Some(exit))
        );
        assert_eq!(mac.ran_now(), [LOGIN]);
    }
}

#[test]
fn d3q_7_a_connection_the_server_does_not_know_is_not_tried_for_ever() {
    let (mac, desk) = (Mac::new("over"), RepoAttach::default());
    let repo = mac.repository("oort");
    for exit in [1, 2, 4, 6, 7] {
        mac.exits("login", exit);
        mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
        assert_eq!(desk.waiting().len(), 1, "{exit}: may work the next time");
    }
    mac.exits("login", 3);
    let (prepared, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, OLD);
    let listed = answer.list.unwrap();
    assert_eq!(listed.waiting, []);
    assert_eq!(listed.leftovers.len(), 2, "both are ended by the page");
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::NeedsValue);
}

#[test]
fn d3q_7_when_only_the_tool_failed_again_does_only_the_tool() {
    let (mac, desk) = (Mac::new("only"), RepoAttach::default());
    let repo = mac.repository("oort");
    mac.exits("add", 1);
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    let (prepared, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    assert_eq!(
        (answer.outcome, answer.exit),
        (Outcome::ToolFailed, Some(1))
    );
    assert_eq!(
        mac.ran_now(),
        [LOGIN.to_string(), mac.add()],
        "and no removing by itself"
    );
    let by_hand = format!("claude {REMOVE}");
    assert_eq!(answer.by_hand, Some(by_hand), "it is told instead");

    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::ToolFailed);
    assert_eq!(mac.ran_now(), [mac.add()]);

    // The same after the app was closed, without a password.
    let desk = RepoAttach::default();
    let (prepared, stands) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    assert_eq!(stands, [NEW]);
    mac.exits("add", 0);
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::Attached);
    assert_eq!(mac.ran_now(), [mac.add()]);
}

#[test]
fn d3q_7_the_entry_is_put_in_once_for_every_folder() {
    let (mac, desk, repo) = attached_mac("once");
    let second = mac.repository("second");
    let rows = [
        row(&repo, "claude_code", NEW),
        row(&second, "claude_code", OLD),
    ];
    mac.stands_after("login", &rows);
    let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &second, OLD);
    assert_eq!(answer.outcome, Outcome::Attached);
    assert_eq!(answer.list.unwrap().claude, Entry::Here);
    assert_eq!(mac.ran_now(), [LOGIN]);

    // And Codex has no entry that a command puts in.
    let third = mac.repository("third");
    mac.stands_after("login", &[row(&third, "codex", THIRD)]);
    let (_, answer) = mac.attach(&desk, Tool::Codex, &third, THIRD);
    assert_eq!(answer.outcome, Outcome::Attached);
    assert_eq!(mac.ran_now(), [LOGIN]);
}

#[test]
fn d3q_7_the_entry_is_taken_out_only_after_the_last_row_of_anybody() {
    let (mac, desk, repo) = attached_mac("last");
    let mine = row(&repo, "claude_code", NEW);
    let second = mac.repository("second");
    let someone = with(row(&second, "claude_code", OLD), "memberId", SOMEONE);
    let logout = format!("logout --connection {NEW}");
    let logout = logout.as_str();
    let detached = |left: &[Value]| {
        let before = [std::slice::from_ref(&mine), left].concat();
        mac.stands(&before);
        mac.stands_after("logout", left);
        assert_eq!(mac.detach(&desk, NEW).outcome, Outcome::Detached);
        mac.ran_now()
    };
    assert_eq!(detached(std::slice::from_ref(&someone)), [logout]);
    let gone = with(someone.clone(), "state", "missing");
    assert_eq!(
        detached(&[gone]),
        [logout],
        "a row that is of no use is a row"
    );
    let elsewhere = with(someone, "server", "https://b.example");
    assert_eq!(detached(&[elsewhere]), [logout], "of another server too");
    assert_eq!(
        mac.notes().claude,
        Some(mac.oort.clone().unwrap().display().to_string())
    );

    let codex = row(&second, "codex", OLD);
    assert_eq!(detached(std::slice::from_ref(&codex)), [logout, REMOVE]);
    assert_eq!(mac.notes().claude, None);
    // No note: the entry that may be there is the person's own.
    assert_eq!(detached(&[codex]), [logout]);

    // The list cannot be read afterwards: nobody knows whether that was the last one.
    mac.machine()
        .notes()
        .update(|notes| notes.claude = Some("/x/oort".into()));
    mac.stands(&[mine]);
    mac.act("after-logout", "not a list");
    assert_eq!(mac.detach(&desk, NEW).outcome, Outcome::NotDetached);
    assert_eq!(mac.ran_now(), [logout]);
}

#[test]
fn d3q_7_a_removing_that_failed_does_not_keep_the_entry_out_for_ever() {
    let (mac, desk, repo) = attached_mac("failed-remove");
    mac.exits("remove", 1);
    mac.stands_after("logout", &[]);
    mac.detach(&desk, NEW);
    assert_eq!(
        mac.ran_now(),
        [format!("logout --connection {NEW}"), REMOVE.into()]
    );
    assert_eq!(list(&mac.machine(), &desk).claude, Entry::None);
    mac.stands_after("login", &[row(&repo, "claude_code", OLD)]);
    mac.attach(&desk, Tool::ClaudeCode, &repo, OLD);
    assert_eq!(mac.ran_now(), [LOGIN.to_string(), mac.add()]);
}

#[test]
fn d3q_7_no_claude_to_remove_with_keeps_the_note() {
    let (mut mac, desk, _) = attached_mac("no-claude");
    mac.search_path = mac.root.join("empty").into_os_string();
    mac.stands_after("logout", &[]);
    assert_eq!(mac.detach(&desk, NEW).outcome, Outcome::Detached);
    assert_eq!(mac.ran_now(), [format!("logout --connection {NEW}")]);
    assert_eq!(list(&mac.machine(), &desk).claude, Entry::Here);
}

#[test]
fn d3q_7_an_app_that_moved_is_mended_by_one_press_and_not_by_itself() {
    let (mut mac, desk, repo) = attached_mac("moved");
    mac.oort = mac.app("Moved");
    let listed = list(&mac.machine(), &desk);
    assert_eq!(listed.claude, Entry::Elsewhere);
    assert_eq!(mac.ran(), [""; 0]);
    let (prepared, stands) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    assert_eq!(stands, [NEW]);
    let steps = Mutex::new(Vec::new());
    let request = RunRequest { prepared };
    let answer = run(&request, &mac.machine(), &desk, &|said| {
        assert_eq!(said.line, shown(said.step, SERVER));
        steps.lock().unwrap().push((said.step, said.state));
    });
    assert_eq!(answer.outcome, Outcome::Attached);
    assert_eq!(answer.list.unwrap().claude, Entry::Here);
    assert_eq!(mac.ran(), [REMOVE.to_string(), mac.add()]);
    assert_eq!(
        *steps.lock().unwrap(),
        [
            (Step::Remove, Going::Running),
            (Step::Remove, Going::Done),
            (Step::Add, Going::Running),
            (Step::Add, Going::Done),
        ]
    );
}

#[test]
fn d3q_7_the_lines_for_codex_are_remembered_with_the_path_in_them() {
    let (mut mac, desk) = (Mac::new("codex"), RepoAttach::default());
    let codex = |mac: &Mac, desk: &RepoAttach| list(&mac.machine(), desk).codex;
    // No command puts them in, and Claude Code gets nothing either.
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "codex", NEW)]);
    let (_, answer) = mac.attach(&desk, Tool::Codex, &repo, NEW);
    assert_eq!(answer.outcome, Outcome::Attached);
    assert_eq!(mac.ran_now(), [LOGIN]);
    assert_eq!(codex(&mac, &desk), Entry::None);
    assert!(codex_placed(&mac.machine()));
    assert_eq!(
        codex(&mac, &RepoAttach::default()),
        Entry::Here,
        "after the app was closed"
    );
    mac.oort = mac.app("Moved");
    assert_eq!(codex(&mac, &desk), Entry::Elsewhere);
    mac.oort = Err(Refusal::TemporaryPlace);
    assert!(
        !codex_placed(&mac.machine()),
        "a path that is gone after the app closes"
    );
}

// ---- 8 -----------------------------------------------------------------------------------------

/// The page asks the server for a connection only after `ready`: `repoAttach.test.tsx`.
#[test]
fn d3q_8_what_stands_in_the_way_is_told_before_anything_is_made() {
    let mut mac = Mac::new("blocked");
    let desk = RepoAttach::default();
    let repo = mac.repository("oort");
    let why = |mac: &Mac, tool: Tool, folder: &str| {
        let answer = mac.prepare(&desk, tool, folder);
        assert_eq!(mac.ran(), [""; 0]);
        match answer {
            PrepareAnswer::Ready { .. } => None,
            PrepareAnswer::Blocked { reason } => Some(reason),
        }
    };
    let both = |mac: &Mac, folder: &str| {
        let [claude, codex] = [Tool::ClaudeCode, Tool::Codex].map(|tool| why(mac, tool, folder));
        assert_eq!(claude, codex);
        claude
    };
    assert_eq!(both(&mac, &repo), None);

    let oort = mac.oort.clone();
    for (refusal, reason) in [
        (Refusal::Missing, Blocked::NoTool),
        (Refusal::PathNotAllowed, Blocked::MoveApp),
        (Refusal::TemporaryPlace, Blocked::MoveApp),
        (Refusal::AppMoved, Blocked::ReopenApp),
    ] {
        mac.ran_now();
        mac.oort = Err(refusal);
        assert_eq!(both(&mac, &repo), Some(reason));
        assert_eq!(mac.calls(), [], "not even the read");
        assert_eq!(list(&mac.machine(), &desk).blocked, Some(reason));
    }
    // The rule itself, on real folders.
    assert_eq!(mac.app("My Apps"), Err(Refusal::PathNotAllowed));
    assert_eq!(mac.app("AppTranslocation"), Err(Refusal::TemporaryPlace));
    mac.oort = oort;

    let search_path = std::mem::replace(&mut mac.search_path, mac.root.join("empty").into());
    assert_eq!(why(&mac, Tool::ClaudeCode, &repo), Some(Blocked::NoClaude));
    assert_eq!(
        why(&mac, Tool::Codex, &repo),
        None,
        "Codex needs no command"
    );
    mac.search_path = search_path;

    for server in [
        None,
        Some("http://oort.example"),
        Some("http://192.168.0.2:8080"),
        Some("https://me:secret@oort.example"),
        Some("https://oort.example/path"),
        Some("ftp://oort.example"),
        Some("--here"),
    ] {
        mac.server = Box::new(move || server.map(str::to_string));
        assert_eq!(both(&mac, &repo), Some(Blocked::Server), "{server:?}");
    }
    for server in [
        "http://127.0.0.1:28000",
        "http://localhost:28000",
        "http://[::1]:1",
    ] {
        mac.server = Box::new(move || Some(server.to_string()));
        assert_eq!(both(&mac, &repo), None, "{server}");
    }
    mac.server = Box::new(|| Some(SERVER.into()));

    let home = mac.home.to_str().unwrap().to_string();
    let outside = mac.root.join("bin").to_str().unwrap().to_string();
    let file = format!("{home}/a-file");
    std::fs::write(&file, "").unwrap();
    for (folder, reason) in [
        (home.clone(), Blocked::FolderIsHome),
        (outside, Blocked::FolderOutsideHome),
        (format!("{home}/.."), Blocked::FolderUnusable),
        (format!("{home}/nowhere"), Blocked::FolderUnusable),
        (file, Blocked::FolderUnusable),
        ("oort".into(), Blocked::FolderUnusable),
        (mac.repository("two\nlines"), Blocked::FolderName),
        (mac.repository("turned\u{202e}"), Blocked::FolderName),
        (mac.repository("marked\u{200f}"), Blocked::FolderName),
        (mac.repository("bell\u{7}"), Blocked::FolderName),
    ] {
        assert_eq!(both(&mac, &folder), Some(reason), "{folder:?}");
    }

    let of_another = |state: &str| {
        let row = with(row(&repo, "codex", OLD), "projectId", OTHER_PROJECT);
        [with(row, "state", state)]
    };
    mac.stands(&of_another("on"));
    assert_eq!(both(&mac, &repo), Some(Blocked::OtherProject));
    mac.stands(&of_another("ended"));
    assert_eq!(
        both(&mac, &repo),
        None,
        "a row that is of no use holds nothing"
    );
    let other_server = with(row(&repo, "codex", OLD), "server", "https://b.example");
    mac.stands(&[other_server]);
    assert_eq!(both(&mac, &repo), Some(Blocked::OtherProject));
    mac.stands(&[row(&repo, "codex", OLD)]);
    assert_eq!(both(&mac, &repo), None, "another tool of the same project");
    // A preparation does not say who asks. The page is given the row and tells (`repoAttach.test.tsx`).
    mac.stands(&[with(row(&repo, "codex", OLD), "memberId", SOMEONE)]);
    assert_eq!(mac.ready(&desk, Tool::ClaudeCode, &repo).1, [OLD]);

    mac.act("list", "not a list");
    assert_eq!(both(&mac, &repo), Some(Blocked::ListUnreadable));
    mac.stands(&[]);

    let marker = agent_port::Store::under_home(&mac.home)
        .dir()
        .join("legacy-retired-v1");
    std::fs::remove_file(marker).unwrap();
    assert_eq!(both(&mac, &repo), Some(Blocked::OldEntry));
    mac.old_entry_is_cleaned();

    let notes = mac.machine().notes().path();
    std::fs::write(&notes, "not notes").unwrap();
    assert_eq!(both(&mac, &repo), Some(Blocked::NotesUnwritable));
    std::fs::remove_file(notes).unwrap();
    assert_eq!(both(&mac, &repo), None);
}

#[test]
fn d3q_8_what_changed_since_is_looked_at_again_before_the_first_command() {
    let mut mac = Mac::new("again");
    let desk = RepoAttach::default();
    let repo = mac.repository("oort");
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    assert!(mac.hold(&desk, &prepared, NEW));
    let refused = |mac: &Mac, reason| {
        let answer = mac.run(&desk, &prepared);
        assert_eq!(
            (answer.outcome, answer.reason),
            (Outcome::Blocked, Some(reason))
        );
        assert_eq!(mac.ran(), [""; 0]);
    };
    // Another folder is where the chosen one was.
    let away = format!("{repo}-away");
    std::fs::rename(&repo, &away).unwrap();
    refused(&mac, Blocked::FolderUnusable);
    mac.repository("oort");
    refused(&mac, Blocked::FolderUnusable);
    std::fs::rename(&repo, format!("{repo}-other")).unwrap();
    std::fs::rename(&away, &repo).unwrap();
    // Signed in to another server.
    mac.server = Box::new(|| Some("https://b.example".into()));
    refused(&mac, Blocked::Server);
    mac.server = Box::new(|| Some(SERVER.into()));
    mac.stands(&[with(row(&repo, "codex", OLD), "projectId", OTHER_PROJECT)]);
    refused(&mac, Blocked::OtherProject);
    // Attached by another account meanwhile: `oort` would refuse it with every press.
    for (whose, id) in [("memberId", SOMEONE), ("workspaceId", OTHER_PROJECT)] {
        for tool in ["claude_code", "codex"] {
            let theirs = with(row(&repo, tool, OLD), whose, id);
            mac.stands(std::slice::from_ref(&theirs));
            refused(&mac, Blocked::OtherAccount);
            mac.stands(&[with(theirs, "state", "ended")]);
        }
    }
    // And one that is of no use holds nothing.
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    assert_eq!(
        mac.run(&desk, &prepared).outcome,
        Outcome::Attached,
        "the value was kept"
    );
}

// ---- 9 -----------------------------------------------------------------------------------------

#[test]
fn d3q_9_the_name_of_a_folder_is_in_no_command() {
    let commands = |name: &str| {
        let (mac, desk) = (Mac::new("names"), RepoAttach::default());
        let repo = mac.repository(name);
        mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
        mac.stands_after("logout", &[]);
        let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
        assert_eq!(answer.outcome, Outcome::Attached, "{name}");
        mac.detach(&desk, NEW);
        let calls = mac.calls();
        let login = calls
            .iter()
            .find(|call| call.words()[1] == "login")
            .unwrap();
        assert_eq!(login.folder, repo, "it is only where the command runs");
        calls.into_iter().map(|call| call.argv).collect::<Vec<_>>()
    };
    let plain = commands("plain");
    assert_eq!(plain.len(), 9, "four, and the read five times");
    for name in [
        "it's",
        "a \"b\"",
        "$(touch made)",
        "x; touch made",
        "-rf",
        "`made`",
        "$HOME",
        "한글 폴더",
        "--here",
    ] {
        assert_eq!(commands(name), plain, "{name}");
    }
}

#[test]
fn d3q_9_the_window_is_told_where_the_connection_is_used() {
    let (mac, desk) = (Mac::new("reach"), RepoAttach::default());
    let reach = |folder: &str| match mac.prepare(&desk, Tool::Codex, folder) {
        PrepareAnswer::Ready { reach, .. } => reach,
        PrepareAnswer::Blocked { reason } => panic!("{folder}: {reason:?}"),
    };
    let repo = mac.repository("oort");
    assert_eq!(reach(&repo), Reach::Repository);
    let make = |path: &str, dot_git: Option<&str>| {
        let folder = mac.home.join(path);
        std::fs::create_dir_all(&folder).unwrap();
        if let Some(text) = dot_git {
            std::fs::write(folder.join(".git"), text).unwrap();
        }
        folder.to_str().unwrap().to_string()
    };
    assert_eq!(reach(&make("oort/clients/web", None)), Reach::Below);
    assert_eq!(reach(&make("no-repository/inside", None)), Reach::Plain);
    let of = |kind: &str| format!("gitdir: {repo}/.git/{kind}/tree\n");
    assert_eq!(
        reach(&make("tree", Some(&of("worktrees")))),
        Reach::Worktree
    );
    assert_eq!(reach(&make("tree/below", None)), Reach::Below);
    assert_eq!(
        reach(&make("module", Some(&of("modules")))),
        Reach::Repository
    );
    // A repository that is the home itself is no border.
    std::fs::create_dir(mac.home.join(".git")).unwrap();
    assert_eq!(reach(&make("no-repository", None)), Reach::Plain);
}

// ---- 10 ----------------------------------------------------------------------------------------

/// The path against `tauri.conf.json` is `shell_contract.rs`; the signed bundle is `test_oort_cli_helper.sh`.
#[test]
fn d3q_10_an_oort_on_the_path_is_never_called() {
    let (mut mac, desk) = (Mac::new("path"), RepoAttach::default());
    let front = mac.root.join("front");
    mac.program(&front.join("oort"), "another-oort");
    mac.search_path = std::env::join_paths([front, mac.root.join("bin")]).unwrap();
    mac.env.push(("OORT_BIN".into(), "/elsewhere/oort".into()));
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    mac.stands_after("logout", &[]);
    let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    assert_eq!(answer.outcome, Outcome::Attached);
    mac.detach(&desk, NEW);
    let calls = mac.calls();
    let count = |name: &str| calls.iter().filter(|call| call.words()[0] == name).count();
    assert_eq!(
        [count("another-oort"), count("oort"), count("claude")],
        [0, 7, 2]
    );
    let ours = mac.oort.clone().unwrap();
    assert!(ours.ends_with("oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort"));
}

// ---- 11 ----------------------------------------------------------------------------------------

fn test_build_left(mac: &Mac, added: bool) -> PathBuf {
    let folder = mac.home.join("Library/Application Support/oort/dev-mcp-me");
    std::fs::create_dir_all(&folder).unwrap();
    let entry = json!({
        "origin": SERVER, "workspace_id": WS, "member_id": ME, "credential": VALUE,
        "added_by_app": added,
    });
    std::fs::write(folder.join(format!("{OLD}.entry")), entry.to_string()).unwrap();
    let mut staged = entry;
    staged["connection_id"] = THIRD.into();
    let name = format!("staged-{SOMEONE}.entry");
    std::fs::write(folder.join(name), staged.to_string()).unwrap();
    std::fs::write(folder.join("oort-me-active"), OLD).unwrap();
    folder
}

#[test]
fn d3q_11_the_values_of_a_test_build_go_when_the_app_starts() {
    let (mac, desk) = (Mac::new("me"), RepoAttach::default());
    let folder = test_build_left(&mac, true);
    retire_me_values(&mac.home);
    assert!(!folder.exists());
    let mut found = Vec::new();
    files_with(&mac.home, VALUE, &mut found);
    assert_eq!(found, [""; 0]);
    let mut to_end = mac.to_end();
    to_end.sort();
    assert_eq!(to_end, [OLD, THIRD]);
    assert_eq!(mac.calls(), []);
    retire_me_values(&mac.home);
    assert_eq!(mac.to_end().len(), 2, "once");

    // Its entry goes with the next press, and only then.
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    mac.hold(&desk, &prepared, NEW);
    assert_eq!(mac.ran(), [""; 0]);
    mac.run(&desk, &prepared);
    assert_eq!(mac.ran_now(), [LOGIN.to_string(), REMOVE.into(), mac.add()]);
    assert!(!mac.notes().me);
}

#[test]
fn d3q_11_an_entry_the_test_build_did_not_put_in_is_left_alone() {
    let (mac, desk) = (Mac::new("me-not"), RepoAttach::default());
    let folder = test_build_left(&mac, false);
    retire_me_values(&mac.home);
    assert!(!folder.exists());
    let repo = mac.repository("oort");
    mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
    mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
    assert_eq!(mac.ran_now(), [LOGIN.to_string(), mac.add()]);
}

#[test]
fn d3q_11_nothing_is_deleted_that_could_not_be_written_down() {
    let mac = Mac::new("me-kept");
    let folder = test_build_left(&mac, true);
    let notes = mac.machine().notes().path();
    std::fs::create_dir_all(notes.parent().unwrap()).unwrap();
    std::fs::write(&notes, "not notes").unwrap();
    retire_me_values(&mac.home);
    assert!(folder.exists(), "the next start tries again");
    std::fs::remove_file(notes).unwrap();
    retire_me_values(&mac.home);
    assert!(!folder.exists());
}

// ---- 12 ----------------------------------------------------------------------------------------

/// Whose session ends it is the page's side: `repoAttach.test.tsx`.
#[test]
fn d3q_12_a_connection_that_never_became_a_row_is_left_over() {
    let (mac, desk) = (Mac::new("left"), RepoAttach::default());
    let repo = mac.repository("oort");
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    assert!(mac.hold(&desk, &prepared, NEW));
    assert_eq!(mac.to_end(), [NEW], "written before the first command");
    assert_eq!(mac.leftovers(&desk), [""; 0], "it waits for 「다시」");

    // The app was closed: the value is gone, the number is not.
    let after = RepoAttach::default();
    let left = leftovers(&mac.machine(), &after);
    assert_eq!(
        left,
        [Leftover {
            workspace_id: WS.into(),
            member_id: ME.into(),
            connection_id: NEW.into(),
        }]
    );
    assert_eq!(list(&mac.machine(), &after).leftovers, left);
    // The page loads again.
    desk.forget();
    assert_eq!(mac.leftovers(&desk), [NEW]);

    mac.act("list", "not a list");
    assert_eq!(
        mac.leftovers(&desk),
        [""; 0],
        "nobody knows whether it is in use"
    );
    mac.stands(&[row(&repo, "claude_code", NEW)]);
    assert_eq!(mac.leftovers(&desk), [""; 0], "it is a row after all");
    mac.stands(&[]);
    assert_eq!(mac.leftovers(&desk), [NEW]);

    let mut elsewhere = mac.machine();
    let other_server = || Some("https://b.example".to_string());
    elsewhere.server = &other_server;
    assert_eq!(leftovers(&elsewhere, &desk), []);

    let request = ConnectionRequest {
        connection_id: NEW.into(),
    };
    assert!(ended(&request, &mac.home));
    assert_eq!(mac.leftovers(&desk), [""; 0]);
    assert_eq!(mac.ran(), [""; 0]);
}

/// The list and the notes were read, and only then the whole attaching ran: the page would have ended what was just attached.
#[test]
fn d3q_12_one_attached_while_the_list_was_read_is_not_left_over() {
    let (mac, desk) = (Mac::new("meanwhile"), RepoAttach::default());
    let repo = mac.repository("oort");
    let (prepared, _) = mac.ready(&desk, Tool::Codex, &repo);
    assert!(mac.hold(&desk, &prepared, NEW));
    mac.stands_after("login", &[row(&repo, "codex", NEW)]);
    // The server is asked for after both reads.
    let asked = Mutex::new(0);
    let attach_now = || {
        *asked.lock().unwrap() += 1;
        assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::Attached);
        Some(SERVER.to_string())
    };
    let mut machine = mac.machine();
    machine.server = &attach_now;
    assert_eq!(leftovers(&machine, &desk), []);
    assert_eq!(*asked.lock().unwrap(), 1);
}

/// Whoever looks for leftovers sees a new number together with its value, or neither.
#[test]
fn d3q_12_a_number_is_not_written_down_before_its_value_can_be_seen() {
    let (mac, desk) = (Mac::new("together"), RepoAttach::default());
    let repo = mac.repository("oort");
    let (prepared, _) = mac.ready(&desk, Tool::Codex, &repo);
    std::thread::scope(|scope| {
        let looking = desk.attempts();
        let holding = scope.spawn(|| mac.hold(&desk, &prepared, NEW));
        std::thread::sleep(Duration::from_millis(300));
        assert_eq!(mac.to_end(), [""; 0]);
        drop(looking);
        assert!(holding.join().unwrap());
    });
    assert_eq!(mac.to_end(), [NEW]);
}

#[test]
fn d3q_12_nothing_is_run_where_nothing_is_written_down() {
    let (mac, desk) = (Mac::new("quiet"), RepoAttach::default());
    assert_eq!(mac.leftovers(&desk), [""; 0]);
    assert_eq!(mac.calls(), []);
}

#[test]
fn d3q_12_an_attached_one_is_not_left_over_and_the_one_it_replaced_is() {
    let (mac, desk, repo) = attached_mac("replaced");
    assert_eq!(mac.to_end(), [""; 0]);

    // Ended on the server: 「다시」 makes a new one.
    mac.stands(&[with(row(&repo, "claude_code", NEW), "state", "ended")]);
    mac.exits("login", 7);
    let (prepared, stands) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    assert_eq!(stands, [""; 0]);
    assert_eq!(mac.run(&desk, &prepared).outcome, Outcome::NeedsValue);
    assert!(mac.hold(&desk, &prepared, OLD));
    mac.run(&desk, &prepared);
    assert_eq!(
        mac.to_end(),
        [OLD],
        "the row still stands, so its number is not to be ended"
    );
    mac.exits("login", 0);
    mac.stands_after("login", &[row(&repo, "claude_code", OLD)]);
    let answer = mac.run(&desk, &prepared);
    assert_eq!(answer.outcome, Outcome::Attached);
    let left = answer.list.unwrap().leftovers;
    assert_eq!(left.len(), 1);
    assert_eq!(left[0].connection_id, NEW);
}

#[test]
fn d3q_12_a_replaced_connection_of_somebody_else_is_left_for_that_person() {
    // `oort` puts out only what is of no use: this tool's, and another tool's that is not of this very account.
    for (tool, state) in [
        ("claude_code", "ended"),
        ("claude_code", "changed"),
        ("codex", "changed"),
    ] {
        let (mac, desk) = (Mac::new("somebody"), RepoAttach::default());
        let repo = mac.repository("oort");
        let theirs = with(row(&repo, tool, OLD), "memberId", SOMEONE);
        mac.stands(&[with(theirs, "state", state)]);
        mac.stands_after("login", &[row(&repo, "claude_code", NEW)]);
        let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &repo, NEW);
        assert_eq!(answer.outcome, Outcome::Attached);
        let left = answer.list.unwrap().leftovers;
        assert_eq!(left.len(), 1, "{tool} {state}");
        assert_eq!(
            (left[0].member_id.as_str(), left[0].connection_id.as_str()),
            (SOMEONE, OLD)
        );
    }
}

/// `oort` knows a moved repository by its mark and takes the old row out. When it could not end that connection the number is
/// all that is left of it.
#[test]
fn d3q_12_the_old_number_of_a_repository_that_was_moved_is_left_over() {
    for state in ["missing", "changed"] {
        let (mac, desk) = (Mac::new("moved-away"), RepoAttach::default());
        let new_place = mac.repository("new-place");
        let away = |name: &str, tool: &str, number: &str| {
            let folder = format!("{}/{name}", mac.home.display());
            with(row(&folder, tool, number), "state", state)
        };
        let other = away("unplugged", "claude_code", THIRD);
        mac.stands(&[away("old-place", "claude_code", OLD), other.clone()]);
        let new = row(&new_place, "claude_code", NEW);
        mac.stands_after("login", &[new, other]);
        let (_, answer) = mac.attach(&desk, Tool::ClaudeCode, &new_place, NEW);
        assert_eq!(answer.outcome, Outcome::Attached);
        let left = answer.list.unwrap().leftovers;
        let left: Vec<_> = left.iter().map(|one| one.connection_id.as_str()).collect();
        assert_eq!(left, [OLD], "{state}");
        assert_eq!(
            mac.to_end(),
            [OLD],
            "a row that still stands was not put out"
        );
    }
}

#[test]
fn d3q_12_the_old_number_is_written_before_the_command_that_replaces_it() {
    let (mac, desk, repo) = attached_mac("before");
    let second = mac.repository("second");
    mac.stands(&[
        row(&repo, "claude_code", NEW),
        row(&second, "claude_code", THIRD),
    ]);
    mac.act("slow-login", "");
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    mac.hold(&desk, &prepared, OLD);
    std::thread::scope(|scope| {
        scope.spawn(|| mac.run(&desk, &prepared));
        while mac.ran().is_empty() {
            std::thread::sleep(Duration::from_millis(10));
        }
        assert_eq!(mac.to_end(), [OLD, NEW], "had the app died here");
        // Meanwhile nobody is told to end anything.
        assert_eq!(leftovers(&mac.machine(), &desk), []);
        mac.stands(&[]);
        assert_eq!(list(&mac.machine(), &desk).leftovers, []);
        desk.stop();
    });
}

#[test]
fn d3q_12_detaching_writes_down_what_the_server_was_not_told() {
    let (mac, desk, repo) = attached_mac("detach");
    let stands = [row(&repo, "claude_code", NEW)];
    let detached = |exit: i32, left: &[Value]| {
        mac.stands(&stands);
        mac.exits("logout", exit);
        mac.stands_after("logout", left);
        let answer = mac.detach(&desk, NEW);
        assert_eq!(answer.exit, Some(exit));
        let left = answer.list.unwrap().leftovers;
        (answer.outcome, mac.to_end(), left.len())
    };
    let new = || vec![NEW.to_string()];
    assert_eq!(detached(7, &[]), (Outcome::Detached, new(), 1));
    assert_eq!(detached(0, &[]), (Outcome::Detached, vec![], 0));
    assert_eq!(detached(1, &stands), (Outcome::NotDetached, vec![], 0));
    assert_eq!(detached(0, &stands), (Outcome::NotDetached, vec![], 0));
}

#[test]
fn d3q_12_what_a_cut_off_attaching_left_can_be_detached() {
    let (mac, desk) = (Mac::new("changing"), RepoAttach::default());
    let mut cut = document(&[]);
    cut["changing"] = json!([NEW]);
    mac.act("list", &cut.to_string());
    mac.stands_after("logout", &[]);
    assert_eq!(list(&mac.machine(), &desk).changing, [NEW]);
    assert_eq!(mac.detach(&desk, NEW).outcome, Outcome::Detached);
    assert_eq!(mac.ran_now(), [format!("logout --connection {NEW}")]);
    assert_eq!(mac.detach(&desk, NEW).outcome, Outcome::Unknown);
    assert_eq!(mac.ran(), [""; 0]);
}

#[test]
fn the_notes_are_the_persons_own_file_and_have_no_value() {
    let (mac, _, _) = attached_mac("notes");
    let path = mac.machine().notes().path();
    let mode = |path: &Path| std::fs::metadata(path).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode(&path), 0o600);
    assert_eq!(mode(path.parent().unwrap()), 0o700);
    let kept: Value = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
    let mut keys: Vec<&String> = kept.as_object().unwrap().keys().collect();
    keys.sort();
    assert_eq!(keys, ["claude", "codex", "me", "toEnd"]);
    let left: Vec<_> = std::fs::read_dir(path.parent().unwrap()).unwrap().collect();
    assert_eq!(left.len(), 1, "no half-written file");
}

// ---- the words between the shell and the page ---------------------------------------------------

/// The names in `pub enum <name>` as serde writes them.
fn words_of(name: &str) -> Vec<String> {
    let source = include_str!("mod.rs");
    let from = source.find(&format!("pub enum {name} {{")).unwrap();
    let body = source[from..]
        .split_once('{')
        .unwrap()
        .1
        .split_once("\n}")
        .unwrap()
        .0;
    let is_name = |line: &&str| line.starts_with(|c: char| c.is_ascii_uppercase());
    let snake = |name: &str| {
        let mut out = String::new();
        for c in name.trim_end_matches(',').chars() {
            if c.is_ascii_uppercase() && !out.is_empty() {
                out.push('_');
            }
            out.push(c.to_ascii_lowercase());
        }
        out
    };
    body.lines()
        .map(str::trim)
        .filter(is_name)
        .map(snake)
        .collect()
}

/// The same file is read by `clients/web/src/lib/tauriRepoAttach.test.ts`.
#[test]
fn the_page_and_the_shell_use_the_same_words() {
    let page: Value =
        serde_json::from_str(include_str!("../../tests/fixtures/repo_attach.json")).unwrap();
    for (words, name) in [
        ("tools", "Tool"),
        ("blocks", "Blocked"),
        ("reaches", "Reach"),
        ("outcomes", "Outcome"),
        ("steps", "Step"),
        ("states", "Going"),
        ("entries", "Entry"),
        ("rowTools", "RowTool"),
        ("standings", "Standing"),
    ] {
        assert_eq!(page[words], json!(words_of(name)), "{name}");
    }

    let requests = &page["requests"];
    let prepare: PrepareRequest = serde_json::from_value(requests["prepare"].clone()).unwrap();
    assert_eq!(
        (prepare.tool, prepare.project_id.as_str()),
        (Tool::Codex, PROJECT)
    );
    let hold: HoldRequest = serde_json::from_value(requests["hold"].clone()).unwrap();
    assert_eq!(
        [&hold.connection_id, &hold.workspace_id, &hold.member_id],
        [NEW, WS, ME]
    );
    let run: RunRequest = serde_json::from_value(requests["run"].clone()).unwrap();
    assert_eq!(run.prepared, "p");
    let one: ConnectionRequest = serde_json::from_value(requests["connection"].clone()).unwrap();
    assert_eq!(one.connection_id, NEW);

    let attached: Attached = serde_json::from_value(page["ready"]["rows"][0].clone()).unwrap();
    let ready = PrepareAnswer::Ready {
        prepared: "p".into(),
        reach: Reach::Below,
        rows: vec![attached.clone()],
    };
    assert_eq!(json!(ready), page["ready"]);
    let reason = Blocked::NoTool;
    assert_eq!(json!(PrepareAnswer::Blocked { reason }), page["blocked"]);
    let said = Said {
        step: Step::Attach,
        state: Going::Running,
        line: shown(Step::Attach, SERVER),
    };
    assert_eq!(json!(said), page["step"]);
    let list = Listed {
        oort: Some(
            "/Applications/oort.app/Contents/Helpers/oort-cli.app/Contents/MacOS/oort".into(),
        ),
        blocked: Some(Blocked::MoveApp),
        readable: true,
        rows: vec![attached],
        changing: vec![OLD.into()],
        claude: Entry::Here,
        codex: Entry::Elsewhere,
        waiting: vec![Waiting {
            prepared: "p".into(),
            tool: Tool::Codex,
            folder: "/Users/x/oort".into(),
            project_id: PROJECT.into(),
            workspace_id: WS.into(),
            member_id: ME.into(),
            connection_id: OLD.into(),
        }],
        leftovers: vec![Leftover {
            workspace_id: WS.into(),
            member_id: ME.into(),
            connection_id: THIRD.into(),
        }],
    };
    let answer = Answer {
        reason: Some(Blocked::NoClaude),
        exit: Some(1),
        by_hand: Some(shown(Step::Remove, "")),
        list: Some(list),
        ..Answer::bare(Outcome::ToolFailed)
    };
    assert_eq!(json!(answer), page["answer"]);
    // What is not there is left out: the page reads `undefined`, not `null`.
    assert_eq!(
        json!(Answer::bare(Outcome::Busy)),
        json!({ "outcome": "busy" })
    );
}

// ---- the real tool -----------------------------------------------------------------------------

/// The two doors `oort` knocks at while attaching and detaching, for as many connections as there are values. What was asked
/// goes to `asked`, without the value.
struct StandIn {
    origin: String,
    asked: Arc<Mutex<Vec<String>>>,
    /// The server is there and does not end anything.
    stuck: Arc<Mutex<bool>>,
}

const FOURTH: &str = "aaaaaaaa-0000-4000-8000-000000000004";
const FIFTH: &str = "aaaaaaaa-0000-4000-8000-000000000005";

fn value_of(number: &str) -> String {
    format!("momo_dev_v1.{WS}.{:0<43}", number.replace('-', "x"))
}

impl StandIn {
    fn start() -> Self {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let origin = format!("http://{}", listener.local_addr().unwrap());
        let (asked, stuck) = (Arc::default(), Arc::new(Mutex::new(false)));
        let door = StandIn {
            origin,
            asked: Arc::clone(&asked),
            stuck: Arc::clone(&stuck),
        };
        std::thread::spawn(move || {
            let path = format!("/v1/workspaces/{WS}/dev-access/self");
            let mut ended: Vec<&str> = Vec::new();
            for stream in listener.incoming() {
                let mut stream = stream.unwrap();
                let mut head = Vec::new();
                let mut byte = [0];
                while !head.ends_with(b"\r\n\r\n") && stream.read(&mut byte).unwrap_or(0) == 1 {
                    head.push(byte[0]);
                }
                let head = String::from_utf8_lossy(&head).into_owned();
                let mut first = head.split(' ');
                let (method, at) = (first.next().unwrap(), first.next().unwrap_or(""));
                let known = [NEW, OLD, THIRD, FOURTH, FIFTH]
                    .into_iter()
                    .find(|number| head.contains(&format!("Bearer {}\r\n", value_of(number))));
                let known = known.filter(|number| at == path && !ended.contains(number));
                let (status, body) = match (known, method) {
                    (Some(_), "DELETE") if *stuck.lock().unwrap() => (503, json!({})),
                    (Some(number), "DELETE") => {
                        ended.push(number);
                        (200, json!({ "revokedNow": true }))
                    }
                    (Some(number), _) => (
                        200,
                        json!({
                            "id": number, "kind": "card", "name": "Claude Code", "tool": "claude_code",
                            "workspaceId": WS, "memberId": ME, "projectId": PROJECT,
                            "scopes": ["dev:identity", "dev:work:read"], "channelRestricted": false,
                            "createdAtMs": 1_793_179_800_000_i64, "expiresAtMs": 4_000_000_000_000_i64,
                        }),
                    ),
                    (None, _) => (401, json!({ "error": { "message": "invalid token" } })),
                };
                let whose = known.unwrap_or("nobody");
                asked
                    .lock()
                    .unwrap()
                    .push(format!("{method} {whose} {status}"));
                let body = body.to_string();
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status} x\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
                    body.len()
                );
            }
        });
        door
    }

    fn asked(&self) -> Vec<String> {
        std::mem::take(&mut self.asked.lock().unwrap())
    }
}

/// Attached, listed, attached anew and detached with the `oort` of this tree and a server that stands in for ours. Only one built
/// for tests can be used: the other keeps its list in the home of the account and its credential in the keychain.
///
/// `cargo build -p oort-cli --features test-places` in `server-rust`, and its path in `OORT_ATTACH_TEST_TOOL`.
#[test]
#[ignore = "needs an oort built with --features test-places"]
fn the_real_oort_attaches_lists_and_detaches() {
    let tool = std::env::var("OORT_ATTACH_TEST_TOOL").expect("OORT_ATTACH_TEST_TOOL");
    let (mut mac, desk) = (Mac::new("real"), RepoAttach::default());
    let door = StandIn::start();
    let origin = door.origin.clone();
    mac.server = Box::new(move || Some(origin.clone()));
    // Where the tool of this test keeps things is the only word the app's command does not have.
    let wrapper = format!(
        "#!/bin/sh\n[ \"$1\" = login ] && set -- \"$@\" --storage file\n[ -f '{act}/stop' ] && export OORT_TEST_STOP_AT=\"$(/bin/cat '{act}/stop')\"\nOORT_TEST_ACCOUNT_HOME='{}' exec '{tool}' \"$@\"\n",
        mac.home.display(),
        act = mac.root.join("act").display(),
    );
    std::fs::write(mac.oort.clone().unwrap(), wrapper).unwrap();
    let repo = mac.repository("it's \"quoted\" $(x)");
    let attach = |desk: &RepoAttach, number: &str| {
        let (prepared, _) = mac.ready(desk, Tool::ClaudeCode, &repo);
        let request = HoldRequest {
            value: value_of(number),
            ..entrusted(&prepared, number)
        };
        assert!(hold(request, &mac.machine(), desk));
        (prepared.clone(), mac.run(desk, &prepared))
    };

    let listed = list(&mac.machine(), &desk);
    assert!(listed.readable && listed.rows.is_empty(), "{listed:?}");

    let (_, answer) = attach(&desk, NEW);
    assert_eq!((answer.outcome, answer.exit), (Outcome::Attached, None));
    let listed = answer.list.unwrap();
    assert_eq!(listed.rows.len(), 1);
    let row = &listed.rows[0];
    assert_eq!(
        (row.folder.as_str(), row.tool, row.state),
        (repo.as_str(), RowTool::ClaudeCode, Standing::On)
    );
    assert_eq!(
        [
            &row.connection_id,
            &row.project_id,
            &row.member_id,
            &row.server
        ],
        [NEW, PROJECT, ME, &door.origin]
    );
    assert_eq!((listed.claude, listed.leftovers.len()), (Entry::Here, 0));
    assert_eq!(door.asked(), [format!("GET {NEW} 200")]);
    assert_eq!(
        mac.ran_now(),
        [mac.add()],
        "the made-up claude; the real oort writes nothing down"
    );

    // Attached anew: `oort` ends the old one itself, and until the page has looked its number stays written down.
    let (_, answer) = attach(&desk, OLD);
    assert_eq!(answer.outcome, Outcome::Attached);
    let listed = answer.list.unwrap();
    assert_eq!(listed.rows[0].connection_id, OLD);
    assert_eq!(listed.leftovers[0].connection_id, NEW);
    assert_eq!(
        door.asked(),
        [format!("GET {OLD} 200"), format!("DELETE {NEW} 200")]
    );
    assert_eq!(mac.ran_now(), [""; 0], "once for every folder");

    // A value the server does not know (any more): nothing changes.
    let (_, answer) = attach(&desk, NEW);
    assert_eq!(
        (answer.outcome, answer.exit),
        (Outcome::NotAttached, Some(3))
    );
    let listed = answer.list.unwrap();
    assert_eq!(listed.rows[0].connection_id, OLD);
    assert_eq!(listed.waiting, [], "it would fail for ever");
    assert_eq!(door.asked(), ["GET nobody 401"]);

    // Detached while the server ends nothing: the row goes, the number stays for the page.
    *door.stuck.lock().unwrap() = true;
    let answer = mac.detach(&desk, OLD);
    assert_eq!((answer.outcome, answer.exit), (Outcome::Detached, Some(7)));
    let listed = answer.list.unwrap();
    assert_eq!((listed.rows.len(), listed.claude), (0, Entry::None));
    let left = |listed: &Listed| {
        let mut left: Vec<_> = listed
            .leftovers
            .iter()
            .map(|one| one.connection_id.clone())
            .collect();
        left.sort();
        left
    };
    assert_eq!(left(&listed), [NEW, OLD]);
    assert_eq!(mac.ran_now(), [REMOVE]);

    // And once more, all the way.
    *door.stuck.lock().unwrap() = false;
    door.asked();
    let (_, answer) = attach(&desk, THIRD);
    assert_eq!(answer.outcome, Outcome::Attached);
    let answer = mac.detach(&desk, THIRD);
    assert_eq!((answer.outcome, answer.exit), (Outcome::Detached, Some(0)));
    assert_eq!(left(&answer.list.unwrap()), [NEW, OLD]);
    assert!(door.asked().contains(&format!("DELETE {THIRD} 200")));
    assert_eq!(mac.ran_now(), [mac.add(), REMOVE.into()]);

    // Cut off when the credential is kept and the row is not written. `oort` does not end a card it was given, so 「다시」 goes
    // on with the same value.
    mac.limits.oort = Duration::from_secs(3);
    mac.act("stop", "saved");
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &repo);
    let request = HoldRequest {
        value: value_of(FOURTH),
        ..entrusted(&prepared, FOURTH)
    };
    assert!(hold(request, &mac.machine(), &desk));
    let answer = mac.run(&desk, &prepared);
    assert_eq!((answer.outcome, answer.exit), (Outcome::NotAttached, None));
    let listed = answer.list.unwrap();
    assert_eq!(
        (listed.rows.len(), listed.changing, listed.waiting.len()),
        (0, vec![FOURTH.to_string()], 1)
    );
    mac.no_act("stop");
    assert_eq!(door.asked(), [format!("GET {FOURTH} 200")]);
    let answer = mac.run(&desk, &prepared);
    assert_eq!(answer.outcome, Outcome::Attached);
    assert_eq!(door.asked(), [format!("GET {FOURTH} 200")]);
    let listed = answer.list.unwrap();
    assert_eq!((listed.rows.len(), listed.changing.len()), (1, 0));

    // Another account of the same project, with either tool: `oort` would refuse it, so it is not asked.
    for tool in [Tool::ClaudeCode, Tool::Codex] {
        let (prepared, stands) = mac.ready(&desk, tool, &repo);
        assert_eq!(stands, [FOURTH]);
        let request = HoldRequest {
            member_id: SOMEONE.into(),
            value: value_of(FIFTH),
            ..entrusted(&prepared, FIFTH)
        };
        assert!(hold(request, &mac.machine(), &desk));
        let answer = mac.run(&desk, &prepared);
        assert_eq!(answer.reason, Some(Blocked::OtherAccount));
        desk.forget();
    }
    assert_eq!(door.asked(), [""; 0]);

    // Moved, and attached at its new place while the server ends nothing: `oort` takes the old row out all the same.
    *door.stuck.lock().unwrap() = true;
    let moved = format!("{repo}-moved");
    std::fs::rename(&repo, &moved).unwrap();
    let (prepared, _) = mac.ready(&desk, Tool::ClaudeCode, &moved);
    let request = HoldRequest {
        value: value_of(FIFTH),
        ..entrusted(&prepared, FIFTH)
    };
    assert!(hold(request, &mac.machine(), &desk));
    let answer = mac.run(&desk, &prepared);
    assert_eq!(answer.outcome, Outcome::Attached);
    let listed = answer.list.unwrap();
    assert_eq!(listed.rows.len(), 1);
    assert_eq!(left(&listed), [NEW, OLD, FOURTH]);

    // The value went to the tool's own place and to none of ours.
    let mut found = Vec::new();
    files_with(&mac.home.join("Library"), "momo_dev_v1", &mut found);
    assert_eq!(found, [""; 0]);
}
